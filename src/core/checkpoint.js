// A stitch to start from, so a new index doesn't fold the update log from its first block.
//
// Why: a stitch carries the whole log's MMR (n entries, their peaks), so building one from nothing reads every log
// entry since the registry was deployed. Public RPCs prune old logs (Base Sepolia's default kept none before block
// 55,000,000 by December 2026, 1.4M blocks after the registry's first) or cap a log read at 10-200 blocks, and then no
// new app ever finishes its first run. A stitch someone else already folded has that MMR: the registry's (it follows
// every repo, src/search/repos.js) is at most a run old.
//
// What's taken from the checkpoint, and what's checked:
//   - its MMR (n, peaks, t). Not trusted: the first `restitch` from the seed folds the log after t and compares the
//     result with the contract's log root, and throws if the checkpoint's MMR wasn't the log's.
//   - the NAMES of the repos it holds that `patterns` match. Their heads are read from the chain, not from the
//     checkpoint, so a checkpoint can't make an index read a commit its publisher never made.
// ponytail: a checkpoint that leaves a repo out isn't noticed; the repo joins on its next update (it's in the log
// after t). Read the names from the chain instead if the checkpoint's source isn't one you run.

import { stitchFilter } from "@fangorn-network/sdk";
import { buildMst } from "@fangorn-network/sdk/lib/engine/records.js";
import { packCar } from "@fangorn-network/sdk/lib/engine/car.js";
import { fileCid } from "@fangorn-network/sdk/lib/engine/index.js"; // CID.parse, without a dependency on multiformats

const HEADS_AT_ONCE = 20;

/** A checkpoint's stitch CID: `source` is one, or a URL answering `{ stitch }` (a registry's GET /repos). */
export async function checkpointOf(source, fetcher = globalThis.fetch) {
    if (!/^https?:\/\//.test(source)) return source;
    const res = await fetcher(source);
    if (!res.ok) throw new Error(`checkpoint ${source}: ${res.status}`);
    const { stitch } = await res.json();
    if (!stitch) throw new Error(`checkpoint ${source}: no stitch there (yet)`);
    return stitch;
}

/**
 * A stitch of the repos `patterns` match, at the checkpoint's place in the log, uploaded as `restitch` uploads one
 * (its tree in one CAR, then the stitch block). → its CID, to pass to `restitch` as the previous stitch; or null when
 * the patterns follow everything (`*`): that stitch is the checkpoint's own job.
 * The seed's heads are the chain's now, so a repo that moved after the checkpoint is already ahead in it: the fold
 * from t sets the same head again.
 */
export async function seedStitch(fangorn, patterns, source, { fetcher } = {}) {
    if (patterns.includes("*")) return null;
    const engine = fangorn.engine, registry = fangorn.getRegistry(), follows = stitchFilter(patterns);
    const from = fileCid(await checkpointOf(source, fetcher));
    const { n, peaks, t } = await engine.readStitch(from);
    const names = (await engine.stitchHeads(from)).filter((h) => follows(h.publisher, h.repo));
    const state = new Map();
    for (let i = 0; i < names.length; i += HEADS_AT_ONCE) {
        await Promise.all(names.slice(i, i + HEADS_AT_ONCE).map(async ({ publisher, repo }) => {
            const { pos, head } = await registry.headAt({ publisher, repo });
            if (pos) state.set(`${publisher.toLowerCase()}/${repo}`, engine.hexToRootCid(head)); // pos 0: no such repo on chain
        }));
    }
    const { root, nodes } = await buildMst(state);
    for (const node of nodes) engine.putLocal(node);
    const car = nodes.length ? fileCid(await engine.storage.putFile(await packCar(root, nodes), `${root.toString()}.car`)) : null;
    return (await engine.writeStitch({ parent: null, root, car, n, t: Number(t), peaks })).toString();
}
