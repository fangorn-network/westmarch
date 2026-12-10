// The pool's chain watcher: one Durable Object per network that reads the whole registry's update log once a minute and
// wakes only the apps that follow a repo that moved (src/pool/directory.js followers). An app runs only when woken,
// while it has work left, and on its BACKSTOP_EVERY backstop (src/pool/app.js), so an idle app doesn't poll the chain:
// it's read once a minute per network, not per app.
//
// A watcher is started by every run of an app on its network, by admin calls that put, resume or run one, and by
// POST /_pool/watch (startWatcher: a no-op while it's running). Apps' alarms outlive deploys, so their runs are what
// start it after the deploy that adds it, and what restart one that stopped.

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

/** The watcher for `network`. */
export const watcherOf = (env, network) => env.WATCHERS.get(env.WATCHERS.idFromName(network));

/** Starts the watcher for `network` if it isn't running; never throws (an app's run or admin call doesn't fail on it). */
export async function startWatcher(env, network) {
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

    /** Runs from now on, if it isn't already. → whether it was started now. */
    async start(network) {
        const had = await this.ctx.storage.get("network");
        if (had && had !== network) throw new Error(`this watcher is ${had}'s, not ${network}'s`);
        if (!had) await this.ctx.storage.put("network", network);
        if ((await this.ctx.storage.getAlarm()) != null) return false;
        await this.ctx.storage.setAlarm(Date.now());
        return true;
    }

    /** → { network, running, block, lastRun, lastError, last, queued, totals }, or null if it never started. */
    async status() {
        const s = await this.ctx.storage.get(["network", "cursor", "lastRun", "lastError", "last", "queue", "totals"]);
        if (!s.get("network")) return null;
        const alarm = await this.ctx.storage.getAlarm();
        return {
            network: s.get("network"), running: alarm != null, block: s.get("cursor") ?? null,
            lastRun: s.get("lastRun") ?? null, lastError: s.get("lastError") ?? null, last: s.get("last") ?? null,
            queued: (s.get("queue") ?? []).length, totals: s.get("totals") ?? { runs: 0, moved: 0, woken: 0, failed: 0 },
        };
    }

    /** Wakes the first WAKE_PER_RUN of `names` for a move seen at block `at` (counted in `totals`) → { rest, failed }. */
    async wakeSome(network, names, at, totals) {
        const batch = names.slice(0, WAKE_PER_RUN);
        const woke = await Promise.allSettled(batch.map((name) => this.env.APPS.get(this.env.APPS.idFromName(name)).wake(at)));
        const failed = batch.filter((_, i) => woke[i].status === "rejected");
        totals.woken += batch.length - failed.length;
        totals.failed += failed.length;
        if (failed.length) {
            const { reason } = woke.find((w) => w.status === "rejected");
            console.error(`westmarch watcher ${network}: ${failed.length} of ${batch.length} apps didn't wake: ${reason?.message ?? reason}`);
        }
        return { rest: names.slice(WAKE_PER_RUN), failed };
    }

    async alarm() {
        const network = await this.ctx.storage.get("network");
        if (!network) return;
        let next = Date.now() + WATCH_EVERY;
        try {
            const s = await this.ctx.storage.get(["cursor", "seen", "queue", "queueAt", "retry", "totals"]);
            const totals = s.get("totals") ?? { runs: 0, moved: 0, woken: 0, failed: 0 };
            totals.runs++;
            let queue = s.get("queue") ?? [], queueAt = s.get("queueAt") ?? null, retry = s.get("retry") ?? [];
            // Apps left from the last run are woken before the log is read again.
            if (!queue.length) {
                const registry = this.registry(network), head = await registry.clock();
                // A first run reads only the last 2 × MARGIN blocks: what came before is each app's own catch-up.
                const cursor = s.get("cursor") != null ? BigInt(s.get("cursor")) : head - MARGIN;
                const from = cursor > MARGIN ? cursor - MARGIN + 1n : 0n;
                const to = from + SPAN - 1n < head ? from + SPAN - 1n : head;
                if (to < head) next = Date.now() + SOON;
                const entries = to >= from ? await registry.log({}, from, to) : [];
                const seen = s.get("seen") ?? {};
                const moved = new Map();
                // queueAt: the latest block a move was seen at. A woken app's RPC must reach it to restitch with the move.
                // Kept while apps that didn't wake are tried again: it's the block they were woken for, or later.
                if (!retry.length) queueAt = null;
                for (const e of entries) {
                    if (seen[e.id]) continue;
                    moved.set(`${e.publisher.toLowerCase()}/${e.repo}`, { publisher: e.publisher, repo: e.repo });
                    if (queueAt == null || BigInt(e.t) > BigInt(queueAt)) queueAt = String(e.t);
                }
                const followers = moved.size ? await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).followers(network, [...moved.values()]) : [];
                // Apps whose wake failed (`retry`) go again with each read of the log, not in SOON: an app that keeps
                // failing never holds up the next read.
                queue = [...new Set([...followers, ...retry])];
                retry = [];
                // The next read starts MARGIN blocks back: remember what's in them.
                const keep = Object.fromEntries(entries.filter((e) => BigInt(e.t) > to - MARGIN).map((e) => [e.id, String(e.t)]));
                totals.moved += moved.size;
                // Saved with the cursor: a run stopped while waking them leaves the rest for the next.
                await this.ctx.storage.put({ cursor: to.toString(), seen: keep, queue, queueAt, retry, totals, last: { at: new Date().toISOString(), from: from.toString(), to: to.toString(), head: head.toString(), moved: moved.size, apps: queue.length } });
            }
            if (queue.length) {
                const { rest, failed } = await this.wakeSome(network, queue, queueAt, totals);
                queue = rest;
                retry = [...new Set([...retry, ...failed])];
                if (queue.length) next = Date.now() + SOON;
            }
            await this.ctx.storage.put({ queue, retry, totals, lastRun: new Date().toISOString() });
            await this.ctx.storage.delete("lastError");
        } catch (e) {
            console.error(`westmarch watcher ${network}: ${e?.stack ?? e}`);
            await this.ctx.storage.put({ lastRun: new Date().toISOString(), lastError: String(e?.message ?? e) });
        } finally {
            await this.ctx.storage.setAlarm(next);
        }
    }
}
