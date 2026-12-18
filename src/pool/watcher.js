// The pool's chain watcher: one Durable Object per network that reads the whole registry's update log once a minute,
// keeps it for the network's apps to read (src/pool/log.js), and wakes only the apps that follow a repo that moved
// (src/pool/directory.js followers). An app runs only when woken, while it has work left, and on its BACKSTOP_EVERY backstop (src/pool/app.js), so an idle app doesn't poll the chain:
// it's read once a minute per network, not per app.
//
// It keeps the log from some block (`from`) up to the last one read (`cursor`). An app that needs older entries is
// listed in `wants`, and the next runs read back to the oldest one wanted, a few windows each, saving every window (a
// rate limit partway costs one window, not the whole read), then wake the apps that now have what they wanted. An app
// whose fold doesn't match the contract's log root has its stretch compared with the chain again (`askRepair`).
//
// With the REGISTRY_RPC_URL secret, reads go through that RPC on its own chain's watcher (nothing else in the pool uses
// it); any other network's watcher uses the network's public one, and so does that one for OWN_RETRY after it fails.
//
// A watcher is started by every run of an app on its network, by admin calls that put, resume or run one, and by
// POST /_pool/watch (startWatcher: a no-op while it's running). Apps' alarms outlive deploys, so their runs are what
// start it after the deploy that adds it, and what restart one that stopped.

import { DurableObject } from "cloudflare:workers";
import { ChainRegistry } from "@fangorn-network/sdk";
import { createPublicClient, http } from "viem";
import { deployedNetwork } from "../core/network.js";
import { backoff } from "./log.js";

/** How often a watcher reads the log. */
export const WATCH_EVERY = 60_000;
// How far below the last block read the next read starts again: a load-balanced RPC's log backend can lag the one that
// answered the clock, leaving out the newest entries (as src/indexer/index.js's GATE_MARGIN). Entries seen twice
// are dropped by id. Two minutes, at Base's 0.2 s blocks: each entry is read again at least once.
const MARGIN = 600n;
// A kept entry the overlap's reads leave out for this long is gone from the chain (its block was replaced), not just
// missing from a lagging backend.
const GONE_AFTER = 30_000;
// How far below the last block read the overlap goes back for an entry that was left out once and not looked at since.
const MISSING_BACK = 10_000n;
// How long the public RPC is used after REGISTRY_RPC_URL's fails.
const OWN_RETRY = 10 * 60_000;
// The most blocks one run reads: one log window on Base (2.8 hours). Further behind (after an outage), it runs again in SOON.
const SPAN = 50_000n;
// Reading older entries, or comparing kept ones with the chain: windows a run (two RPC calls each), how soon the next
// run follows, and the first wait after an error.
const FILL_PER_RUN = 5;
const FILL_EVERY = 5_000;
const FILL_RETRY = 20_000;
// The longest wait between tries while the RPC keeps failing.
const MAX_BACKOFF = 10 * 60_000;
// An app asks for older entries again at least every minute or so (its failed runs: every 30). One that stopped asking
// was removed, paused or given another config.
const WANT_FOR = 2 * 60 * 60_000;
// How long the RPC's oldest block (`floor`) is believed: another RPC, with more, may have been set since.
const FLOOR_FOR = 6 * 60 * 60_000;
// Between two comparisons of kept entries with the chain for the same app: after one that found something wrong, and
// after one that didn't (the app's own stitch is what's wrong), doubling up to a day.
const REPAIR_EVERY = 5 * 60_000;
const CLEAN_EVERY = 60 * 60_000;
// After `look` (an app's "run now"): how many reads, LOOK_EVERY apart, in case the first reaches a lagging backend. Also
// the least time between a read and one a look asks for, so that a burst of publishes shares reads.
const LOOKS = 3;
const LOOK_EVERY = 10_000;
// Entries in one reply to an app: a Durable Object call carries at most 32 MiB.
const PAGE = 5_000;
// The most apps one run wakes: each wake is a call to another Durable Object, and an invocation's calls are capped.
// The rest wait for the next run, in SOON.
const WAKE_PER_RUN = 500;
const SOON = 1_000;

// ponytail: the log is kept for good (a few hundred bytes an entry); drop what's older than every app's stitch if it grows
const SCHEMA = `
CREATE TABLE IF NOT EXISTS log (id TEXT PRIMARY KEY, block INTEGER NOT NULL, at INTEGER NOT NULL, publisher TEXT NOT NULL, repo TEXT NOT NULL, entry TEXT NOT NULL, missing INTEGER);
CREATE INDEX IF NOT EXISTS log_block ON log (block, at);
CREATE TABLE IF NOT EXISTS span (k TEXT PRIMARY KEY, block INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wants (app TEXT PRIMARY KEY, block INTEGER, asked INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS repairs (app TEXT PRIMARY KEY, clean INTEGER NOT NULL, next INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS moved (publisher TEXT NOT NULL, repo TEXT NOT NULL, PRIMARY KEY (publisher, repo));`;
// An entry as JSON, its bigints (t, timestamp, index) kept as such.
const pack = (e) => JSON.stringify(e, (_, v) => (typeof v === "bigint" ? { $big: v.toString() } : v));
const unpack = (s) => JSON.parse(s, (_, v) => (v && typeof v === "object" && "$big" in v ? BigInt(v.$big) : v));

/** The first block an RPC that prunes old logs still has, going by its error; `unsaid` when it doesn't say. null: another error. */
function prunedAt(e, unsaid) {
    const text = String(e?.details ?? e?.message ?? e);
    return /pruned/i.test(text) ? BigInt(text.match(/earliest available:?\s*(\d+)/i)?.[1] ?? unsaid) : null;
}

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
        this.page = PAGE; // tests make it small
        ctx.storage.sql.exec(SCHEMA);
    }

    async registry(network) {
        if (this.runOpts?.fangorn) return this.runOpts.fangorn.getRegistry();
        if (this._registry) return this._registry;
        /** Which RPC is in use: "own" (REGISTRY_RPC_URL's), "public", or "fallback" (the public one while ours is down). */
        this.rpc = "public";
        const net = deployedNetwork(network, this.env.DEPLOYMENT), own = this.env.REGISTRY_RPC_URL?.trim();
        const on = (url) => new ChainRegistry(net, createPublicClient({ chain: net.chain, transport: http(url, net.rpcRetry) }));
        // A DEPLOYMENT with an rpcUrl is another chain, maybe with the same id (a local sandbox): only its RPC has it.
        if (!own || net.rpcUrl !== deployedNetwork(network).rpcUrl) return (this._registry = on(net.rpcUrl));
        if (Date.now() < (this.ownAfter ?? 0)) { this.rpc = "fallback"; return on(net.rpcUrl); }
        let id;
        try { id = await createPublicClient({ transport: http(own, { retryCount: 0, timeout: 5_000 }) }).getChainId(); }
        catch (e) {
            console.error(`westmarch watcher ${network}: REGISTRY_RPC_URL can't be reached, using the public RPC: ${this.textOf(e?.message ?? e)}`);
            this.rpc = "fallback";
            return on(net.rpcUrl); // not kept: asked again next run
        }
        if (id === net.chain.id) this.rpc = "own";
        return (this._registry = on(id === net.chain.id ? own : net.rpcUrl));
    }

    /** After a failure on REGISTRY_RPC_URL's RPC: the public one from the next run, for OWN_RETRY. → whether it was in use. */
    leaveOwn() {
        if (this.rpc !== "own") return false;
        this._registry = undefined;
        this.rpc = "fallback";
        this.ownAfter = Date.now() + OWN_RETRY;
        return true;
    }

    /** An error as text to log or show, with every URL cut to its origin: an RPC's error quotes its URL, which may hold a key. */
    textOf(text) {
        const own = this.env.REGISTRY_RPC_URL?.trim();
        return (own ? String(text).replaceAll(own, /^https?:/i.test(own) ? own : "REGISTRY_RPC_URL") : String(text))
            .replace(/(?:https?|wss?):\/\/[^\s"'<>)]+/gi, (u) => { try { return `${new URL(u).protocol}//${new URL(u).host}/…`; } catch { return "<url>"; } });
    }

    // The kept log. SQL calls are synchronous, so what's read and written between two awaits is one step.
    rows(query, ...args) { return this.ctx.storage.sql.exec(query, ...args).toArray(); }
    /**
     * A block kept by name, or null: `from` (the kept log's first), `floor` (the RPC's first), `repairFrom` and
     * `repairTo` (what's left to compare with the chain).
     */
    span(k) { const r = this.rows("SELECT block FROM span WHERE k = ?", k)[0]; return r ? BigInt(r.block) : null; }
    setSpan(k, block) {
        if (block == null) this.rows("DELETE FROM span WHERE k = ?", k);
        else this.rows("INSERT INTO span (k, block) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET block = excluded.block", k, Number(block));
    }
    keep(entries) {
        for (const e of entries) this.rows("INSERT OR REPLACE INTO log (id, block, at, publisher, repo, entry) VALUES (?, ?, ?, ?, ?, ?)",
            e.id, Number(e.t), Number(e.id.slice(e.id.lastIndexOf(":") + 1)) || 0, e.publisher.toLowerCase(), e.repo, pack(e));
    }
    has(e) { return this.rows("SELECT 1 FROM log WHERE id = ? AND block = ?", e.id, Number(e.t)).length > 0; }
    /** The ids kept in blocks from..to that `entries`, the chain's, don't have. */
    absent(from, to, entries) {
        const ids = new Set(entries.map((e) => e.id));
        return this.rows("SELECT id FROM log WHERE block >= ? AND block <= ?", Number(from), Number(to)).map((r) => r.id).filter((id) => !ids.has(id));
    }

    /** Lists `app` as waiting for the log from `block` (null: for the first read), and runs soon unless the RPC is failing. */
    async want(app, block) {
        this.rows("INSERT INTO wants (app, block, asked) VALUES (?, ?, ?) ON CONFLICT (app) DO UPDATE SET block = excluded.block, asked = excluded.asked", app, block == null ? null : Number(block), Date.now());
        await this.soon(["fillAt", "fails"], SOON);
        return null;
    }

    /** Runs within `ms`, unless one of `waits` (a backoff) is on. A run that's out keeps the alarm set here if it's sooner than its own. */
    async soon(waits, ms) {
        if ((await this.ctx.storage.get(waits)).size) return false;
        const alarm = await this.ctx.storage.getAlarm();
        if (alarm == null || alarm > Date.now() + ms) await this.ctx.storage.setAlarm(Date.now() + ms);
        return true;
    }

    /** The last block read, or null before the first read: `app` is then woken after it. */
    async logClock(app) {
        const at = await this.ctx.storage.get("cursor");
        return at == null ? this.want(app, null) : BigInt(at);
    }

    /**
     * A page of the log in blocks from..to, oldest first: { entries, after }, `after` to pass for the next page, null on
     * the last. null while the kept log doesn't go back to `from`: it's read next, and `app` woken once it does.
     * { floor } when it can't: the RPC has nothing before that block.
     */
    async readLog(app, { publisher, repo }, from, to, after) {
        const cursor = await this.ctx.storage.get("cursor"), start = this.span("from"), floor = this.span("floor");
        if (cursor == null || to > BigInt(cursor)) return this.want(app, null);
        if (start == null || from < start) return floor != null && from < floor ? { floor } : this.want(app, from);
        const where = ["block >= ?", "block <= ?"], args = [Number(from), Number(to)];
        if (publisher) { where.push("publisher = ?"); args.push(publisher.toLowerCase()); }
        if (repo) { where.push("repo = ?"); args.push(repo); }
        if (after) { where.push("(block, at) > (?, ?)"); args.push(...after); }
        const page = this.rows(`SELECT block, at, entry FROM log WHERE ${where.join(" AND ")} ORDER BY block, at LIMIT ?`, ...args, this.page), last = page.at(-1);
        return { entries: page.map((r) => unpack(r.entry)), after: page.length === this.page ? [last.block, last.at] : null };
    }

    /**
     * When an app's publish was just made ("run now"): reads the log now, not in a minute, and wakes the app if it moved.
     * No sooner than LOOK_EVERY after the last read: every publish through a front end ends in one of these.
     */
    async look() {
        await this.ctx.storage.put("looks", LOOKS);
        return this.soon(["fails"], Math.max(0, ((await this.ctx.storage.get("readAt")) ?? 0) + LOOK_EVERY - Date.now()));
    }

    /**
     * `app`'s fold of the log after block `from` keeps missing the contract's log root: compares what's kept from there
     * with the chain, a few windows a run, and puts right what differs. The kept log stays in use meanwhile: an app that
     * reads a wrong entry fails, and one that doesn't isn't held up. One at a time. → whether it will.
     */
    async askRepair(app, from) {
        const cursor = await this.ctx.storage.get("cursor"), start = this.span("from");
        if (cursor == null || start == null || this.span("repairTo") != null) return false;
        if (Date.now() < (this.rows("SELECT next FROM repairs WHERE app = ?", app)[0]?.next ?? 0)) return false;
        const first = from != null && BigInt(from) > start ? BigInt(from) : start, to = BigInt(cursor) - MARGIN; // after that, the next reads do it
        if (first > to) return false;
        this.setSpan("repairFrom", first);
        this.setSpan("repairTo", to);
        await this.ctx.storage.put({ repairFor: app, repaired: false });
        await this.soon(["repairAt", "fails"], SOON);
        return true;
    }

    /** The oldest block an app still wants and the RPC may have, or null. */
    wanted() {
        this.rows("DELETE FROM wants WHERE asked < ?", Date.now() - WANT_FOR);
        const r = this.rows("SELECT min(block) AS block FROM wants WHERE block >= ?", Number(this.span("floor") ?? 0n))[0];
        return r?.block == null ? null : BigInt(r.block);
    }

    /** Reads older entries, newest window first, until the log starts where it's wanted from or FILL_PER_RUN is up → whether there's more. */
    async fill(registry) {
        const window = registry.logWindow ?? SPAN;
        for (let i = 0; ; i++) {
            const start = this.span("from"), wanted = this.wanted();
            if (start == null || wanted == null || wanted >= start) return false;
            if (i === FILL_PER_RUN) return true;
            const from = start - window > wanted ? start - window : wanted;
            let entries;
            try { entries = await registry.log({}, from, start - 1n); }
            catch (e) {
                // The RPC prunes old logs: what it still has is read, and apps that need more are told (readLog). Not when
                // it's only standing in for ours, which may have them.
                const first = prunedAt(e, start);
                if (first == null || this.rpc === "fallback") throw e;
                const floor = first > from && first < start ? first : start;
                this.setSpan("floor", floor);
                if (floor < start) this.rows("UPDATE wants SET block = ? WHERE block >= ? AND block < ?", Number(floor), Number(from), Number(floor));
                await this.ctx.storage.put({ floorAt: Date.now(), floorOn: this.rpc });
                continue;
            }
            this.keep(entries);
            this.setSpan("from", from);
        }
    }

    /** Compares the kept entries in repairFrom..repairTo with the chain's, newest window first → whether there's more. What it changes is listed in `moved`, for the apps that follow it to be woken. */
    async repair(registry) {
        const window = registry.logWindow ?? SPAN;
        for (let i = 0; ; i++) {
            const first = this.span("repairFrom"), to = this.span("repairTo");
            if (first == null || to == null) return false;
            if (i === FILL_PER_RUN) return true;
            let from = to - window + 1n > first ? to - window + 1n : first, entries, wrong;
            try {
                entries = await registry.log({}, from, to);
                wrong = this.absent(from, to, entries);
                if (wrong.length) { // left out by one answer may be a lagging backend's fault: gone only if a second agrees
                    const again = await registry.log({}, from, to), ids = new Set(again.map((e) => e.id));
                    wrong = wrong.filter((id) => !ids.has(id));
                    entries = [...new Map([...entries, ...again].map((e) => [e.id, e])).values()];
                }
            } catch (e) {
                // What the RPC no longer has can't be compared: the window from there on is, then it's over.
                const oldest = prunedAt(e, to + 1n);
                if (oldest == null || this.rpc === "fallback") throw e;
                if (oldest > from && oldest <= to) { this.setSpan("repairFrom", oldest); continue; }
                await this.repairDone();
                return false;
            }
            const fresh = entries.filter((e) => !this.has(e));
            // One step, with no await: the entries, the repos to wake followers of, and how far it got.
            for (const id of wrong) this.rows("DELETE FROM log WHERE id = ?", id);
            this.keep(entries);
            for (const e of fresh) this.rows("INSERT OR IGNORE INTO moved (publisher, repo) VALUES (?, ?)", e.publisher, e.repo);
            if (from > first) this.setSpan("repairTo", from - 1n);
            if (wrong.length || fresh.length) await this.ctx.storage.put("repaired", true);
            if (from === first) await this.repairDone();
        }
    }

    /** Ends the repair that's on, and sets when the app that asked for it may ask again. */
    async repairDone() {
        const s = await this.ctx.storage.get(["repairFor", "repaired"]), app = s.get("repairFor");
        const clean = s.get("repaired") ? 0 : (this.rows("SELECT clean FROM repairs WHERE app = ?", app)[0]?.clean ?? 0) + 1;
        this.rows("INSERT OR REPLACE INTO repairs (app, clean, next) VALUES (?, ?, ?)", app, clean, Math.round(Date.now() + (clean ? backoff(clean, CLEAN_EVERY, 24 * CLEAN_EVERY) : REPAIR_EVERY)));
        this.setSpan("repairFrom", null);
        this.setSpan("repairTo", null);
    }

    /**
     * Runs `work` ("fill" or "repair"), each with its own wait after an error, so that one the RPC refuses doesn't hold
     * up the other → when it has to run again, or null.
     */
    async older(network, work, mark) {
        const [at, count, error] = [`${work}At`, `${work}Fails`, `${work}Error`], s = await this.ctx.storage.get([at, count]);
        if (Date.now() < (s.get(at) ?? 0)) return s.get(at);
        const before = this.span(mark);
        try {
            const more = await this[work](await this.registry(network));
            await this.ctx.storage.delete([at, count, error]);
            return more ? Date.now() + FILL_EVERY : null;
        } catch (e) {
            // An RPC that serves some windows and then refuses is getting there: the wait starts over.
            const fails = this.span(mark) === before ? (s.get(count) ?? 0) + 1 : 1, due = Date.now() + backoff(fails, FILL_RETRY, MAX_BACKOFF);
            if (fails >= 3) this.leaveOwn();
            console.error(`westmarch watcher ${network}: ${work === "fill" ? "reading older entries" : "comparing entries with the chain"}: ${this.textOf(e?.message ?? e)}`);
            await this.ctx.storage.put({ [at]: due, [count]: fails, [error]: this.textOf(e?.message ?? e) });
            return due;
        }
    }

    /** The apps waiting for log that's now kept, off the list. */
    ready() {
        const start = this.span("from");
        if (start == null) return [];
        const names = this.rows("SELECT app FROM wants WHERE block IS NULL OR block >= ?", Number(start)).map((r) => r.app);
        this.rows("DELETE FROM wants WHERE block IS NULL OR block >= ?", Number(start));
        return names;
    }

    /** The apps that follow any repo of `entries`. */
    async followersOf(network, entries) {
        const moved = new Map(entries.map((e) => [`${e.publisher.toLowerCase()}/${e.repo}`, { publisher: e.publisher, repo: e.repo }]));
        return moved.size ? this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).followers(network, [...moved.values()]) : [];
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

    /** → { network, running, block, log, lastRun, lastError, last, queued, totals }, or null if it never started.
     *  `log`: how many entries are kept, from which block, from which one apps want them, the RPC's first, how many apps
     *  wait, whether some are being compared with the chain, when the chain was last read, and the last error on older ones. */
    async status() {
        const s = await this.ctx.storage.get(["network", "cursor", "lastRun", "lastError", "readAt", "fillError", "repairError", "last", "queue", "totals"]);
        if (!s.get("network")) return null;
        const alarm = await this.ctx.storage.getAlarm();
        return {
            network: s.get("network"), running: alarm != null, block: s.get("cursor") ?? null,
            log: { entries: this.rows("SELECT count(*) AS n FROM log")[0].n, from: this.span("from")?.toString() ?? null, wanted: this.wanted()?.toString() ?? null, floor: this.span("floor")?.toString() ?? null, waiting: this.rows("SELECT count(*) AS n FROM wants")[0].n, repairing: this.span("repairTo") != null, readAt: s.get("readAt") ?? null, error: s.get("fillError") ?? s.get("repairError") ?? null },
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
        let next = Date.now() + WATCH_EVERY, failed = false;
        try {
            const s = await this.ctx.storage.get(["cursor", "queue", "queueAt", "retry", "totals", "floorAt", "floorOn", "looks"]);
            const totals = s.get("totals") ?? { runs: 0, moved: 0, woken: 0, failed: 0 };
            totals.runs++;
            let queue = s.get("queue") ?? [], queueAt = s.get("queueAt") ?? null, retry = s.get("retry") ?? [];
            // Apps left from the last run are woken before the log is read again.
            if (!queue.length) {
                const registry = await this.registry(network);
                if (s.get("looks")) {
                    await this.ctx.storage.put("looks", s.get("looks") - 1);
                    if (s.get("looks") > 1) next = Date.now() + LOOK_EVERY;
                }
                const head = await registry.clock();
                // A first run reads only the last 2 × MARGIN blocks: what came before is read when an app needs it.
                const cursor = s.get("cursor") != null ? BigInt(s.get("cursor")) : head - MARGIN;
                let from = cursor > MARGIN ? cursor - MARGIN + 1n : 0n;
                // An entry the last read left out is looked at again, however late this one is: it may be gone.
                const missing = this.rows("SELECT min(block) AS block FROM log WHERE missing IS NOT NULL AND block >= ?", Number(cursor - MISSING_BACK))[0].block;
                if (missing != null && BigInt(missing) < from) from = BigInt(missing);
                const to = from + SPAN - 1n < head ? from + SPAN - 1n : head;
                if (to < head) next = Date.now() + SOON;
                const entries = to >= from ? await registry.log({}, from, to) : [];
                const fresh = entries.filter((e) => !this.has(e)); // the rest were read before, within MARGIN
                // queueAt: the latest block a move was seen at. A woken app's RPC must reach it to restitch with the move.
                // Kept while apps that didn't wake are tried again: it's the block they were woken for, or later.
                if (!retry.length) queueAt = null;
                for (const e of fresh) if (queueAt == null || BigInt(e.t) > BigInt(queueAt)) queueAt = String(e.t);
                const followers = await this.followersOf(network, fresh);
                // Apps whose wake failed (`retry`) go again with each read of the log, not in SOON: an app that keeps
                // failing never holds up the next read.
                queue = [...new Set([...followers, ...retry])];
                retry = [];
                const moved = new Set(fresh.map((e) => `${e.publisher.toLowerCase()}/${e.repo}`)).size;
                totals.moved += moved;
                // Saved with the cursor: a run stopped while waking them leaves the rest for the next. No await between
                // these writes, so the entries and the apps to wake for them land together or not at all.
                for (const id of this.absent(from, to, entries)) {
                    this.rows("UPDATE log SET missing = coalesce(missing, ?) WHERE id = ?", Date.now(), id);
                    this.rows("DELETE FROM log WHERE id = ? AND missing <= ?", id, Date.now() - GONE_AFTER);
                }
                this.keep(entries);
                if (this.span("from") == null) this.setSpan("from", from);
                await this.ctx.storage.put({ cursor: to.toString(), readAt: Date.now(), queue, queueAt, retry, totals, last: { at: new Date().toISOString(), from: from.toString(), to: to.toString(), head: head.toString(), moved, apps: queue.length } });
            }
            if (queue.length) {
                const { rest, failed: unwoken } = await this.wakeSome(network, queue, queueAt, totals);
                queue = rest;
                retry = [...new Set([...retry, ...unwoken])];
                if (queue.length) next = Date.now() + SOON;
            }
            await this.ctx.storage.put({ queue, retry, totals, lastRun: new Date().toISOString() });
            await this.ctx.storage.delete(["lastError", "fails", "seen"]); // seen: kept by versions before the log was
            // Another RPC, or the same one later, may have more than `floor` says.
            if (this.span("floor") != null && (Date.now() - (s.get("floorAt") ?? 0) > FLOOR_FOR || (this.rpc !== "fallback" && s.get("floorOn") !== this.rpc))) this.setSpan("floor", null);
            // Older entries last: an RPC that won't serve them doesn't hold up the newest.
            for (const due of [await this.older(network, "fill", "from"), await this.older(network, "repair", "repairTo")]) if (due) next = Math.min(next, due);
            // Apps that follow what a repair found go with those to wake again.
            const moved = this.rows("SELECT publisher, repo FROM moved");
            if (moved.length) {
                retry = [...new Set([...retry, ...(await this.followersOf(network, moved))])];
                this.rows("DELETE FROM moved"); // only a repair, in a run, adds to it
                await this.ctx.storage.put("retry", retry);
                next = Math.min(next, Date.now() + SOON);
            }
            // One that isn't reached tries again by itself within RUN_EVERY.
            const ready = this.ready();
            for (let i = 0; i < ready.length; i += WAKE_PER_RUN) await this.wakeSome(network, ready.slice(i, i + WAKE_PER_RUN), null, totals);
            if (ready.length) await this.ctx.storage.put("totals", totals);
        } catch (e) {
            failed = true;
            console.error(`westmarch watcher ${network}: ${this.textOf(e?.stack ?? e)}`);
            // Ours failed: the public RPC gets its turn at once, and only its failures make the wait longer.
            const left = this.leaveOwn(), fails = ((await this.ctx.storage.get("fails")) ?? 0) + (left ? 0 : 1);
            next = Date.now() + (left && !fails ? SOON : backoff(fails, WATCH_EVERY, MAX_BACKOFF));
            await this.ctx.storage.put({ lastRun: new Date().toISOString(), lastError: this.textOf(e?.message ?? e), ...(fails && { fails }) });
        } finally {
            // Set while this run was out (a look, an app that wants older entries): kept if it's sooner, unless the RPC is failing.
            const set = await this.ctx.storage.getAlarm();
            await this.ctx.storage.setAlarm(set != null && !failed ? Math.min(set, next) : next);
        }
    }
}
