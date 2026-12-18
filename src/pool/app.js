// One app in the pool: a Durable Object holding its config, sealed gas key and SQLite index. It serves the indexer's
// routes (src/indexer/) over that index, and runs the indexer's `update` on an alarm instead of a cron: when the
// network's watcher wakes it (src/pool/watcher.js: a followed repo moved), when a run left work or failed (no
// sooner than RUN_EVERY ms, and later each time it fails again), and otherwise every BACKSTOP_EVERY ms in case the
// watcher missed a move.

import { DurableObject } from "cloudflare:workers";
import { indexer, update } from "../indexer/index.js";
import { SCHEMA } from "../search/d1.js";
import { d1OfSql } from "./sql.js";
import { embedCache } from "./embeds.js";
import { appEnv, configOf, newKey, openKey, sealerOf, RUN_EVERY } from "./tenant.js";
import { gasStation, publishes } from "./control.js";
import { networkOf, fangornOf } from "../indexer/env.js";
import { startWatcher, watcherOf } from "./watcher.js";
import { auditLog, backoff, isLogMismatch, LogGone, sharedRegistry, Waiting } from "./log.js";

const GAS_EVERY = 15 * 60_000;
/** How often an app with nothing to do runs anyway, in case the watcher missed a move (env BACKSTOP_EVERY: ms). */
export const BACKSTOP_EVERY = 6 * 60 * 60_000;
/** The longest wait between runs while they keep failing (a wake still runs the app at once). */
const MAX_BACKOFF = 30 * 60_000;
// The most blocks folded a run (about 46 days of Base): the log comes from the watcher (src/pool/log.js), so this bounds
// memory, not RPC calls.
const STEP = 20_000_000n;
// Runs in a row on a log that doesn't match the contract's before the watcher is asked to compare it with the chain.
// Sooner, it may only be missing the newest entries, which its next read brings.
const MISMATCHES = 3;
// Runs that failed in a row, those of them on a mismatch, and what the last one was waiting for.
const FAILURES = ["fails", "mismatches", "waiting"];
// A watcher that hasn't read the chain for this long is stuck: an app's check of it (every BACKSTOP_EVERY) fails.
const WATCHER_STALE = 30 * 60_000;

const routes = indexer();

// What an app has used since it was made, as running totals, so an operator can bill it for what it cost (fangorn.network
// bills the change since its last look). Measured where Cloudflare bills: requests to the app, alarm runs, texts sent to
// Workers AI (cache hits cost nothing and aren't counted), SQLite rows read and written by the index, the wall-clock
// milliseconds runs and requests kept the object busy (Durable Objects bill duration), and (in status) the database's
// size. Starts over when the app is removed and made again: `since` says when.
const blankUsage = () => ({ since: new Date().toISOString(), requests: 0, runs: 0, embeds: 0, embedChars: 0, rowsRead: 0, rowsWritten: 0, requestMs: 0, runMs: 0 });
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
/** The pool's shared embedding cache (embeds.js), when it's bound. */
export const embedsOf = (env) => env.EMBEDS?.get(env.EMBEDS.idFromName("embeds"));

/** One app: its config, sealed gas key and index, its routes, and its update on an alarm. */
export class App extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.db = d1OfSql(ctx.storage, (read, written) => { this.usage.rowsRead += read; this.usage.rowsWritten += written; });
        /** For tests: options src/indexer/index.js's update takes (a fangorn client, step sizes). */
        this.runOpts = undefined;
        this.usage = blankUsage();
        ctx.blockConcurrencyWhile(async () => {
            ctx.storage.sql.exec(SCHEMA);
            this.usage = { ...blankUsage(), ...(await ctx.storage.get("usage")) };
        });
    }

    /** Workers AI, counting the texts (and their characters) each embedding call sends. */
    meteredAI() {
        const ai = this.env.AI;
        return ai && {
            run: (model, input) => {
                const texts = Array.isArray(input?.text) ? input.text : input?.text != null ? [input.text] : [];
                this.usage.embeds += texts.length;
                this.usage.embedChars += texts.reduce((n, t) => n + String(t).length, 0);
                return ai.run(model, input);
            },
        };
    }

    /**
     * A sealed record or file that had a key here and still didn't open (src/core/seal.js): tampered, moved, or a bug.
     * Logged, counted, and the latest kept, for status (docs/SECURITY_AUDIT.md H4).
     */
    async openFailed(f) {
        console.error("westmarch: sealed record didn't open", JSON.stringify(f));
        const n = (await this.ctx.storage.get("openFailures")) ?? 0;
        await this.ctx.storage.put({ openFailures: n + 1, lastOpenFailure: { ...f, at: new Date().toISOString() } });
    }

    async saveUsage() { await this.ctx.storage.put("usage", this.usage); }

    /** The env index.js runs this app with, or null when it isn't configured. */
    async appEnv() {
        const [config, sealed, owner, name] = await Promise.all(["config", "key", "owner", "name"].map((k) => this.ctx.storage.get(k)));
        if (!config) return null;
        const store = embedsOf(this.env);
        // One sealer per object, so its repo keys are read once; a new config (private or not, what it follows) gets a
        // new one.
        const sealerFor = JSON.stringify(config);
        if (this.sealerFor !== sealerFor) {
            this.sealer = sealerOf(config, this.env.MASTER_KEY, name, this.ctx.storage, networkOf({ CONFIG: config, DEPLOYMENT: this.env.DEPLOYMENT }), { onFailure: (f) => this.openFailed(f) });
            this.sealerFor = sealerFor;
        }
        const { key, rewrapped } = await openKey(this.env.MASTER_KEY, name, sealed);
        if (rewrapped) await this.ctx.storage.put("key", rewrapped); // a legacy wrap, now v1
        const env = appEnv(this.env, { name, config, db: this.db, key, embedCache: store && ((o) => embedCache(store, o)), sealer: this.sealer, owner });
        return { ...env, AI: this.meteredAI() };
    }

    /**
     * Create or update. A new app gets a gas key and its first run now; a changed config re-indexes on the next run.
     * `owner` (the wallet the pool's directory has for it, src/pool/admin.js) is kept once set: a private app's one reader.
     */
    async configure(name, input, { owner } = {}) {
        const config = configOf(name, input);
        const had = await this.ctx.storage.get("owner"), who = had ?? owner?.toLowerCase();
        if (config.private && !who) throw new Error("config: a private app needs an owner (x-westmarch-owner): its only reader");
        if (owner && !had) {
            await this.ctx.storage.put("owner", who);
            // The keys a removed app left (remove keeps them, so its owner can make it again) are its owner's to read
            // with. Anyone else taking the name starts with none: otherwise following the same repos would read them.
            const keysOwner = await this.ctx.storage.get("keysOwner");
            if (keysOwner && keysOwner !== who) {
                const left = [...(await this.ctx.storage.list({ prefix: "repokey:" })).keys()];
                if (left.length) await this.ctx.storage.delete(left);
            }
            await this.ctx.storage.delete("keysOwner");
        }
        this.ctx.storage.sql.exec(SCHEMA); // again after a remove: deleteAll drops the tables
        if (!(await this.ctx.storage.get("usage"))) { this.usage = blankUsage(); await this.saveUsage(); }
        if (!(await this.ctx.storage.get("key"))) {
            const { address, sealed } = await newKey(this.env.MASTER_KEY, name);
            await this.ctx.storage.put({ key: sealed, address });
        }
        const before = await this.ctx.storage.get("config");
        await this.ctx.storage.put({ name, config });
        // A changed config runs now: no watcher wakes it for repos it newly follows that last moved before. Not a wake:
        // update() restitches anyway when the follow patterns change.
        const changed = before != null && JSON.stringify(before) !== JSON.stringify(config);
        if (changed) await this.ctx.storage.delete(FAILURES); // what failed was the old one
        if (!(await this.ctx.storage.get("paused")) && (changed || (await this.ctx.storage.getAlarm()) == null)) await this.ctx.storage.setAlarm(Date.now());
        return this.status();
    }

    /** Tops up its gas wallet if it publishes and it's low (src/pool/control.js). Never throws: the outcome is kept. */
    async fund() {
        const [config, address] = await Promise.all([this.ctx.storage.get("config"), this.ctx.storage.get("address")]);
        if (!config || !publishes(config)) return null;
        let gas;
        try { gas = await gasStation(this.env, this.env.GAS_CLIENTS) /* GAS_CLIENTS: tests only */.topUp(address, config.network); }
        catch (e) { gas = { error: String(e?.message ?? e) }; }
        await this.ctx.storage.put("gas", { ...gas, at: Date.now() });
        return gas;
    }

    /**
     * Runs now, unless removed or paused. A wake means a followed repo moved (the watcher saw it, or run() was called
     * after a publish), so runs pass `force` (restitch without asking the chain) until the wake is cleared. `at`: the
     * block the watcher saw the move at (`wokenAt` keeps the latest). `woken` counts wakes not yet cleared: a run
     * clears them only if it succeeded, its RPC reached `wokenAt`, and `woken` didn't change while it was out (a wake
     * that came mid-run would otherwise be lost). → whether it will run.
     */
    async wake(at) {
        if (!(await this.ctx.storage.get("config")) || (await this.ctx.storage.get("paused"))) return false;
        const had = await this.ctx.storage.get("wokenAt");
        await this.ctx.storage.put("woken", ((await this.ctx.storage.get("woken")) ?? 0) + 1);
        if (at != null && (had == null || BigInt(at) > BigInt(had))) await this.ctx.storage.put("wokenAt", String(at));
        const alarm = await this.ctx.storage.getAlarm();
        if (alarm == null || alarm > Date.now()) await this.ctx.storage.setAlarm(Date.now());
        return true;
    }

    /**
     * Runs now, unless paused (a wake), and has the network's watcher read the chain now: the run only sees the log the
     * watcher has, and a publish just made is past it. The watcher wakes the app again when it finds one.
     */
    async run() {
        const config = await this.ctx.storage.get("config");
        if (!config) return null;
        if (await this.wake()) await watcherOf(this.env, config.network).look().catch((e) => console.error(`westmarch: ${config.name}: ${e?.message ?? e}`));
        return this.status();
    }

    /**
     * When the next run is, after one that returned `ran` (src/indexer/index.js update: { next }, null if it failed).
     * A failed run (`fails` in a row; 0 for one that's waiting): in RUN_EVERY, doubling up to MAX_BACKOFF. Else at `ran.next`, kept between
     * RUN_EVERY and the backstop from now; with no `next`, on the backstop.
     */
    nextRun(ran, fails = 1) {
        const now = Date.now(), soon = now + RUN_EVERY;
        if (!ran) return now + backoff(fails, RUN_EVERY, MAX_BACKOFF);
        const backstop = now + (Number(this.env.BACKSTOP_EVERY) || BACKSTOP_EVERY);
        return ran.next == null ? backstop : Math.min(Math.max(ran.next, soon), backstop);
    }

    async setHostname(hostname) { hostname ? await this.ctx.storage.put("hostname", hostname) : await this.ctx.storage.delete("hostname"); }

    /** Stop running. Will still serve whatever is in storage */
    async pause() {
        if (!(await this.ctx.storage.get("config"))) return null;
        await this.ctx.storage.put("paused", true);
        await this.ctx.storage.deleteAlarm();
        return this.status();
    }

    /** Resume from the latest repo heads */
    async resume() {
        if (!(await this.ctx.storage.get("config"))) return null;
        await this.ctx.storage.delete(["paused", ...FAILURES]);
        await this.ctx.storage.setAlarm(Date.now());
        return this.status();
    }

    /**
     * Get the status of the app
     * @returns { name, owner, paused, stitch, records, embedCache, lastRun, gas }
     */
    async status() {
        const s = await this.ctx.storage.get(["name", "owner", "config", "address", "hostname", "paused", "lastRun", "lastError", "waiting", "gas", "openFailures", "lastOpenFailure"]);
        if (!s.get("config")) return null;
        const one = (q) => this.ctx.storage.sql.exec(q).toArray()[0];
        const meta = (k) => JSON.parse(one(`SELECT v FROM meta WHERE k = '${k}'`)?.v ?? "null");
        const stitch = meta("stitch"), alarm = await this.ctx.storage.getAlarm();
        return {
            name: s.get("name"), owner: s.get("owner") ?? null, config: s.get("config"), wallet: s.get("address"), hostname: s.get("hostname") ?? null,
            paused: Boolean(s.get("paused")), nextRun: alarm ? new Date(alarm).toISOString() : null,
            stitch: stitch && { root: stitch.root ?? null, block: stitch.t, caughtUp: stitch.caughtUp !== false },
            records: one("SELECT count(*) AS n FROM records").n, embedded: one("SELECT count(*) AS n FROM records WHERE vec IS NOT NULL").n,
            embedCache: meta("embedCache"),
            usage: { ...this.usage, dbBytes: this.ctx.storage.sql.databaseSize ?? null },
            lastRun: s.get("lastRun") ?? null, lastError: s.get("lastError") ?? null, ...(s.get("waiting") && { waiting: s.get("waiting") }),
            ...(s.get("config")?.private && { openFailures: s.get("openFailures") ?? 0, lastOpenFailure: s.get("lastOpenFailure") ?? null }),
            gas: s.get("gas") ? { ...s.get("gas"), at: new Date(s.get("gas").at).toISOString() } : null,
        };
    }

    // Removes all alarms and storage values, except a private app's repo keys and whose they were: without them what it
    // sealed never opens again, so the same owner making it again (a personal app is, at sign-in) reads it as before.
    // Someone else taking the name gets none of them (configure). The sealer goes too: it holds repo keys it has read, in
    // memory, so a new owner with the same config would otherwise open the old owner's records with it.
    async remove() {
        const keys = await this.ctx.storage.list({ prefix: "repokey:" }), owner = await this.ctx.storage.get("owner");
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        if (keys.size) await this.ctx.storage.put({ ...Object.fromEntries(keys), ...(owner && { keysOwner: owner }) });
        this.sealer = this.sealerFor = undefined;
        this.usage = blankUsage();
    }

    async fetch(req) {
        const env = await this.appEnv();
        if (!env) return json({ error: "no such app" }, 404);
        this.usage.requests++;
        const t0 = Date.now();
        try { return await routes.fetch(req, env); }
        finally { this.usage.requestMs += Date.now() - t0; await this.saveUsage(); }
    }

    /** The stitch the index is at, or null. */
    stitch() { return JSON.parse(this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'stitch'").toArray()[0]?.v ?? "null"); }

    /**
     * Every BACKSTOP_EVERY, the app's own check on the watcher it takes its log from: throws if the watcher has stopped
     * reading the chain, or if what it has since the app's stitch isn't the contract's log.
     */
    async audit(fangorn, watcher, name) {
        if (Date.now() - ((await this.ctx.storage.get("auditAt")) ?? 0) < (Number(this.env.BACKSTOP_EVERY) || BACKSTOP_EVERY) - RUN_EVERY) return;
        const readAt = (await watcher.status())?.log.readAt, stitch = this.stitch();
        if (readAt != null && Date.now() - readAt > WATCHER_STALE) throw new Error(`the network's watcher hasn't read the chain since ${new Date(readAt).toISOString()}`);
        try { if (stitch?.stitch) await auditLog(fangorn, stitch.stitch); }
        catch (e) {
            // An idle app's stitch can be older than the RPC's oldest log: nothing to check against, and nothing wrong.
            if (!(e instanceof LogGone)) throw e;
            console.log(`${name}: log not checked: ${e.message}`);
        }
        await this.ctx.storage.put("auditAt", Date.now());
    }

    /** One run of the app's update, then the next alarm. A removed or paused app stops here. */
    async alarm() {
        const env = await this.appEnv();
        if (!env || (await this.ctx.storage.get("paused"))) return;
        const name = await this.ctx.storage.get("name"), woken = await this.ctx.storage.get("woken"), wokenAt = await this.ctx.storage.get("wokenAt");
        await startWatcher(this.env, env.CONFIG.network); // a no-op while it's running; how a stopped or new one starts
        this.usage.runs++;
        const t0 = Date.now();
        let ran = null, fails = 0;
        try {
            const watcher = watcherOf(this.env, env.CONFIG.network);
            const opts = this.runOpts ?? { fangorn: fangornOf(env, { registry: sharedRegistry(fangornOf(env).getRegistry(), watcher, name) }), step: STEP };
            ran = await update(env, (m) => console.log(`${name}: ${m}`), { ...opts, ...(woken && { force: true, atLeast: wokenAt }) });
            // Done with the wake unless another came in while it ran or its RPC lags `wokenAt`. (A failed run keeps it
            // too: the next run is forced again.)
            if (woken && !ran.lagging && (await this.ctx.storage.get("woken")) === woken) await this.ctx.storage.delete(["woken", "wokenAt"]);
            await this.ctx.storage.put("lastRun", new Date().toISOString());

            const gas = await this.ctx.storage.get("gas");
            if (Date.now() - (gas?.at ?? 0) > (Number(this.env.GAS_EVERY) || GAS_EVERY)) await this.fund();

            // After what the run did is settled: a failed check fails the run, but doesn't undo it.
            await this.audit(opts.fangorn, watcher, name);
            await this.ctx.storage.delete(["lastError", ...FAILURES]);
        } catch (e) {
            ran = null;
            if (!(await this.ctx.storage.get("config"))) return; // removed while this run was out: nothing of it is kept
            if (e instanceof Waiting) {
                // The watcher wakes it when the log is there; RUN_EVERY is in case that doesn't arrive.
                console.log(`${name}: waiting: ${e.message}`);
                await this.ctx.storage.put({ lastRun: new Date().toISOString(), waiting: e.message });
                return;
            }
            console.error(`${name}: ${e?.stack ?? e}`);
            fails = ((await this.ctx.storage.get("fails")) ?? 0) + 1;
            await this.ctx.storage.put({ lastRun: new Date().toISOString(), lastError: String(e?.message ?? e), fails });
            await this.ctx.storage.delete("waiting");
            if (isLogMismatch(e)) {
                // The next run restitches whatever the gate says: it may have passed over the entry that's missing.
                if (!(await this.ctx.storage.get("woken"))) await this.ctx.storage.put("woken", 1);
                const mismatches = ((await this.ctx.storage.get("mismatches")) ?? 0) + 1, stitch = this.stitch();
                await this.ctx.storage.put("mismatches", mismatches);
                if (mismatches >= MISMATCHES)
                    await watcherOf(this.env, env.CONFIG.network).askRepair(name, stitch ? (BigInt(stitch.t) + 1n).toString() : null).catch((x) => console.error(`${name}: ${x?.message ?? x}`));
            }
        } finally {
            this.usage.runMs += Date.now() - t0;
            if (await this.ctx.storage.get("config")) await this.saveUsage();
            // not if it was removed or paused while this run was out
            if ((await this.ctx.storage.get("config"))
                && !(await this.ctx.storage.get("paused"))
            ) {
                // Inside a running alarm handler getAlarm() is null until something sets one, so an alarm here was set
                // while this run was out (a wake, a changed config, a resume): kept if it's sooner.
                const set = await this.ctx.storage.getAlarm(), next = this.nextRun(ran, fails);
                await this.ctx.storage.setAlarm(set != null ? Math.min(set, next) : next);
            }
        }
    }
}
