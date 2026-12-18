// The registry's update log, read from the chain once per network and shared by the pool's apps. The network's watcher
// (src/pool/watcher.js) reads it and keeps it; an app's run takes it from there instead of the RPC. Otherwise every app
// reads the same log again from wherever its own stitch stopped, and the RPC's rate limit goes with the number of apps.
//
// No new trust: a restitch still checks the entries it folded against the contract's log root (one contract read), and
// `auditLog` checks a stretch nothing was folded from. So a watcher that missed an entry, or kept a wrong one, makes an
// app's run fail, not its index wrong, and the watcher then compares that stretch with the chain again (its `repair`).

import { logLeaf, mmrAppend, mmrRoot } from "@fangorn-network/sdk/lib/contracts/data-registry/mmr.js";
import { fileCid } from "@fangorn-network/sdk/lib/engine/index.js"; // CID.parse, without a dependency on multiformats

/** Not a failure: the watcher doesn't have the log the app needs yet. It's reading it, and wakes the app when it does. */
export class Waiting extends Error {}
/** The chain's RPC no longer has the log the app needs. */
export class LogGone extends Error {}

/**
 * `registry` (the app's own, on its RPC) with its clock and log served by `log`, the network's watcher, for app `name`:
 *   logClock(name) → the last block it has read, or null before its first read
 *   readLog(name, { publisher?, repo? }, from, to, after?) → { entries, after } a page (`after`: where the next one
 *     starts, null after the last), { floor } when the chain's RPC has nothing that old, or null while it's being read
 * Heads, log roots and writes still go to the chain. The clock is never past the app's RPC, which has to answer for the
 * log root at that block.
 */
export function sharedRegistry(registry, log, name) {
    const clock = async () => {
        const at = await log.logClock(name);
        if (at == null) throw new Waiting("the network's watcher hasn't read the chain yet");
        const head = await registry.clock();
        return at < head ? at : head;
    };
    return Object.assign(Object.create(registry), {
        clock,
        async log({ publisher, repo } = {}, from, to) {
            to ??= await clock();
            if (from > to) return [];
            const out = [];
            for (let after = null; ;) {
                const page = await log.readLog(name, { publisher, repo }, from, to, after);
                if (!page) throw new Waiting(`the network's watcher is still reading the log from block ${from}`);
                if (page.floor != null) throw new LogGone(`the watcher's RPC has no log before block ${page.floor}, and this app needs it from block ${from}: set CHECKPOINT, or an RPC that keeps old logs`);
                for (const e of page.entries) out.push(e);
                after = page.after;
                if (!after) return out;
            }
        },
    });
}

/**
 * Throws unless the log since `stitch` (a CID) is the contract's, up to the registry's clock. An app's own check on the
 * watcher, with one contract read: a restitch with no entries to fold doesn't look at the log root, so a missed entry
 * would go unseen.
 */
export async function auditLog(fangorn, stitch) {
    const registry = fangorn.getRegistry(), s = await fangorn.engine.readStitch(fileCid(stitch)), at = await registry.clock();
    if (at < s.t) return;
    let mmr = { n: s.n, peaks: s.peaks };
    for (const e of await registry.log({}, s.t + 1n, at)) mmr = mmrAppend(mmr, logLeaf(e));
    if (mmrRoot(mmr) !== await registry.logRoot(at)) throw new Error(`the log kept up to block ${at} doesn't match the contract's log root there`);
}

/** What restitch and auditLog throw when the entries aren't the contract's log. */
export const isLogMismatch = (e) => /doesn't match the contract's log root/.test(String(e?.message ?? e));

/** How long to wait after `fails` failures in a row: `base` ms, then doubling up to `max`, spread so that apps that failed together don't retry together. */
export const backoff = (fails, base, max) => (fails < 2 ? base : Math.min(max, base * 2 ** (fails - 1)) * (0.5 + Math.random() / 2));
