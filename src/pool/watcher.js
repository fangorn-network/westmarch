// The pool's chain watcher: one Durable Object per network that reads the whole registry's update log once a minute and
// wakes only the apps that follow a repo that moved (src/pool/directory.js followers). Without it every app reads the
// chain itself every minute (src/pool/app.js, RUN_EVERY), which costs RPC calls and Durable Object time per app, not
// per network.
//
// WATCH (a var) says how apps learn about the chain:
//   poll (default)  every app runs every RUN_EVERY ms, as before; no watcher runs.
//   shadow          the watcher runs and records which apps it would wake (status, logs); apps still poll. For
//                   checking it against what apps find themselves before switching.
//   shared          the watcher wakes apps; an app runs again only while it has work left, when woken, and every
//                   BACKSTOP_EVERY ms in case the watcher missed something (src/pool/app.js).
// Without the WATCHERS binding it's poll, whatever WATCH says.
//
// A watcher starts on the first admin call that makes, resumes or runs an app on its network, or POST /_pool/watch.
// Switched away from shared (to poll or shadow), its next run wakes every app on its network once, so each schedules
// itself as a poller again instead of waiting for its backstop. Set to poll, it then stops.

import { DurableObject } from "cloudflare:workers";
import { ChainRegistry } from "@fangorn-network/sdk";
import { createPublicClient, http } from "viem";
import { deployedNetwork } from "../core/network.js";

/** How often a watcher reads the log. */
export const WATCH_EVERY = 60_000;
// How far below the last block read the next read starts again: a load-balanced RPC's log backend can lag the one that
// answered the clock, leaving out the newest entries (as src/indexer/index.js's GATE_MARGIN). Entries seen twice
// are dropped by id.
const MARGIN = 30n;
// The most blocks one run reads (Base Sepolia: about 3 hours). Further behind (after an outage), it runs again in SOON.
const SPAN = 5_000n;
// The most apps one run wakes: each wake is a call to another Durable Object, and an invocation's calls are capped.
// The rest wait for the next run, in SOON.
const WAKE_PER_RUN = 500;
const SOON = 1_000;
// How many of the apps a shadow run would wake it keeps, for status.
const SAMPLE = 20;

/** How apps learn about the chain: "poll", "shadow" or "shared" (see above). */
export const watchMode = (env) => (env.WATCHERS && (env.WATCH === "shadow" || env.WATCH === "shared") ? env.WATCH : "poll");

/** The watcher for `network`. */
export const watcherOf = (env, network) => env.WATCHERS.get(env.WATCHERS.idFromName(network));

/** Starts the watcher for `network` when WATCH isn't poll; never throws (an app's admin call doesn't fail on it). */
export async function startWatcher(env, network) {
    if (watchMode(env) === "poll") return null;
    try { return await watcherOf(env, network).start(network); }
    catch (e) { console.error(`westmarch: watcher for ${network} didn't start: ${e?.message ?? e}`); return null; }
}

export class Watcher extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        /** For tests: { fangorn } (its getRegistry() is read instead of the network's RPC). */
        this.runOpts = undefined;
    }

    registry(network) {
        if (this.runOpts?.fangorn) return this.runOpts.fangorn.getRegistry();
        if (!this._registry) {
            const net = deployedNetwork(network, this.env.DEPLOYMENT);
            this._registry = new ChainRegistry(net, createPublicClient({ chain: net.chain, transport: http(net.rpcUrl, net.rpcRetry) }));
        }
        return this._registry;
    }

    /** Runs from now on (the first run reads only the last MARGIN blocks: what came before is each app's own catch-up). */
    async start(network) {
        if (watchMode(this.env) === "poll") return null;
        const had = await this.ctx.storage.get("network");
        if (had && had !== network) throw new Error(`this watcher is ${had}'s, not ${network}'s`);
        if (!had) await this.ctx.storage.put("network", network);
        if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now());
        return this.status();
    }

    /** → { network, mode, running, block, lastRun, lastError, last, queued, totals }, or null if it never started. */
    async status() {
        const s = await this.ctx.storage.get(["network", "cursor", "lastRun", "lastError", "last", "queue", "totals"]);
        if (!s.get("network")) return null;
        const alarm = await this.ctx.storage.getAlarm();
        return {
            network: s.get("network"), mode: watchMode(this.env), running: alarm != null, block: s.get("cursor") ?? null,
            lastRun: s.get("lastRun") ?? null, lastError: s.get("lastError") ?? null, last: s.get("last") ?? null,
            queued: (s.get("queue") ?? []).length, totals: s.get("totals") ?? { runs: 0, moved: 0, woken: 0, failed: 0 },
        };
    }

    /** Wakes the first WAKE_PER_RUN of `names` (counted in `totals`) → the rest. */
    async wakeSome(network, names, totals) {
        const batch = names.slice(0, WAKE_PER_RUN);
        const woke = await Promise.allSettled(batch.map((name) => this.env.APPS.get(this.env.APPS.idFromName(name)).wake()));
        const failed = woke.filter((w) => w.status === "rejected");
        totals.woken += batch.length - failed.length;
        totals.failed += failed.length;
        // An app that didn't wake catches up on its next run: its backstop, or its next poll.
        if (failed.length) console.error(`westmarch watcher ${network}: ${failed.length} of ${batch.length} apps didn't wake: ${failed[0].reason?.message ?? failed[0].reason}`);
        return names.slice(WAKE_PER_RUN);
    }

    async alarm() {
        const mode = watchMode(this.env), network = await this.ctx.storage.get("network");
        if (!network) return;
        let next = Date.now() + WATCH_EVERY, stop = mode === "poll";
        try {
            const s = await this.ctx.storage.get(["cursor", "seen", "queue", "totals", "mode", "handback"]);
            const totals = s.get("totals") ?? { runs: 0, moved: 0, woken: 0, failed: 0 };
            totals.runs++;
            // Switched away from shared: apps were running only when woken. Wake every app on the network once, so each
            // runs and schedules itself as a poller again; then start over from the head (or stop, for poll).
            let handback = s.get("handback") ?? (s.get("mode") === "shared" && mode !== "shared"
                ? (await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).list())
                    .filter((r) => r.runtime === "pool" && !r.paused && (r.meta?.network ?? "baseSepolia") === network).map((r) => r.name)
                : null);
            if (handback) {
                handback = await this.wakeSome(network, handback, totals);
                if (handback.length) { next = Date.now() + SOON; stop = false; }
                await this.ctx.storage.put({ totals, mode, lastRun: new Date().toISOString(), ...(handback.length && { handback }) });
                if (!handback.length) { await this.ctx.storage.delete(["handback", "cursor", "seen", "queue"]); console.log(`westmarch watcher ${network}: apps handed back to ${mode}`); }
                return;
            }
            if (stop) { await this.ctx.storage.put({ mode, lastRun: new Date().toISOString() }); await this.ctx.storage.delete(["cursor", "seen", "queue"]); return; }
            let queue = s.get("queue") ?? [];
            // Apps left from the last run are woken before the log is read again.
            if (!queue.length) {
                const registry = this.registry(network), head = await registry.clock();
                const cursor = s.get("cursor") != null ? BigInt(s.get("cursor")) : head - MARGIN;
                const from = cursor > MARGIN ? cursor - MARGIN + 1n : 0n;
                const to = from + SPAN - 1n < head ? from + SPAN - 1n : head;
                if (to < head) next = Date.now() + SOON;
                const entries = to >= from ? await registry.log({}, from, to) : [];
                const seen = s.get("seen") ?? {};
                const moved = new Map();
                for (const e of entries) if (!seen[e.id]) moved.set(`${e.publisher.toLowerCase()}/${e.repo}`, { publisher: e.publisher, repo: e.repo });
                const names = moved.size ? await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).followers(network, [...moved.values()]) : [];
                // The next read starts MARGIN blocks back: remember what's in them.
                const keep = Object.fromEntries(entries.filter((e) => BigInt(e.t) > to - MARGIN).map((e) => [e.id, String(e.t)]));
                const last = { at: new Date().toISOString(), from: from.toString(), to: to.toString(), head: head.toString(), moved: moved.size, apps: names.length };
                totals.moved += moved.size;
                if (mode === "shadow") {
                    if (names.length) console.log(`westmarch watcher ${network}: would wake ${names.length} (${names.slice(0, SAMPLE).join(", ")})`);
                    last.wouldWake = names.slice(0, SAMPLE);
                } else queue = names;
                await this.ctx.storage.put({ cursor: to.toString(), seen: keep, last });
            }
            if (mode === "shared" && queue.length) {
                queue = await this.wakeSome(network, queue, totals);
                if (queue.length) next = Date.now() + SOON;
            }
            await this.ctx.storage.put({ queue, totals, mode, lastRun: new Date().toISOString() });
            await this.ctx.storage.delete("lastError");
        } catch (e) {
            console.error(`westmarch watcher ${network}: ${e?.stack ?? e}`);
            await this.ctx.storage.put({ lastRun: new Date().toISOString(), lastError: String(e?.message ?? e) });
        } finally {
            if (!stop) await this.ctx.storage.setAlarm(next);
        }
    }
}
