import { test, expect } from "vitest";
import { memoryNetwork } from "@fangorn-network/sdk/lib/test/testbed.js";
import { fileCid } from "@fangorn-network/sdk/lib/engine/index.js";
import { checkpointOf, seedStitch } from "./checkpoint.js";
import { stitcher } from "./stitcher.js";
import { memoryStore } from "./store.js";

const put = async (client, repo, name) => {
    await client.initRepo(repo); // a no-op once it exists
    return client.uploadBatch(repo, [{ type: "note", payload: { name } }]);
};

/** An RPC that has pruned its logs: reading from before `earliest` fails, as publicnode's does. */
function prune(client, earliest) {
    const registry = client.getRegistry(), log = registry.log.bind(registry);
    registry.log = (filter, from, to) => {
        if (BigInt(from ?? 0) < earliest) throw new Error(`pruned history unavailable: requested ${from}, earliest available ${earliest}`);
        return log(filter, from, to);
    };
}

/** alice and bob publish shop, eve publishes notes; `registry` folds a stitch of everything. → that stitch. */
async function world() {
    const net = memoryNetwork();
    const [alice, bob, eve, registry, indexer] = await Promise.all([net.client(), net.client(), net.client(), net.client(), net.client()]);
    await put(alice, "shop", "oak table");
    await put(bob, "shop", "brass lamp");
    await put(eve, "notes", "not followed");
    return { net, alice, bob, eve, registry, indexer, checkpoint: await registry.restitch(["*"]) };
}

test("a fold from a seed ends where a fold of the whole log does", async () => {
    const { net, alice, eve, registry, indexer, checkpoint } = await world();
    // after the checkpoint: a followed repo moves, a new publisher joins, an unfollowed repo moves
    await put(alice, "shop", "pine chair");
    const carol = await net.client();
    await put(carol, "shop", "wool rug");
    await put(eve, "notes", "still not followed");

    const seed = await seedStitch(indexer, ["shop"], checkpoint);
    expect((await indexer.stitchHeads(seed)).map((h) => h.repo)).toEqual(["shop", "shop"]); // only what's followed, of what the checkpoint held
    expect((await indexer.readStitch(seed)).t).toBe((await registry.readStitch(checkpoint)).t);

    const seeded = await indexer.readStitch(await indexer.restitch(["shop"], seed));
    const whole = await registry.readStitch(await registry.restitch(["shop"]));
    expect(seeded.root).toBe(whole.root);
    expect(seeded.n).toBe(whole.n);
    expect(seeded.logRoot).toBe(whole.logRoot);
});

test("with a seed, a new index never reads the log before the checkpoint", async () => {
    const { net, alice, indexer, registry, checkpoint } = await world();
    await put(alice, "shop", "pine chair");
    prune(indexer, (await registry.readStitch(checkpoint)).t + 1n);

    // without one, the first run can't start
    await expect(stitcher(indexer, { repos: ["shop"] }, { store: memoryStore() }).update()).rejects.toThrow(/pruned history/);

    const applied = [], store = memoryStore();
    const lens = { apply: async (changes) => { applied.push(...changes); } };
    const s = stitcher(indexer, { repos: ["shop"] }, { store, lens, seed: (patterns) => seedStitch(indexer, patterns, checkpoint) });
    const root = await s.update();
    expect(root).toBeTruthy();
    // the lens is handed every followed repo, from nothing: it had absorbed none of the seed
    expect(applied.map((c) => c.repo)).toEqual(["shop", "shop"]);
    expect(applied.every((c) => c.from === null)).toBe(true);
    expect(applied.find((c) => c.publisher.toLowerCase() === alice.getAddress().toLowerCase()).to).toBe(await indexer.getRegistry().head({ publisher: alice.getAddress(), repo: "shop" }));
    expect((await store.load()).stitch).toBe(s.stitch);

    // afterwards it's an ordinary stitcher: resumes from its own stitch, follows new publishes, asks for no seed
    const bob = await net.client();
    await put(bob, "shop", "tin can");
    const again = stitcher(indexer, { repos: ["shop"] }, { store, lens, seed: () => { throw new Error("seeded twice"); } });
    expect(await again.update()).not.toBe(root);
    expect(applied.at(-1)).toMatchObject({ repo: "shop", from: null }); // bob's repo is new
});

test("a checkpoint whose log isn't the chain's is refused by the first fold", async () => {
    const { alice, indexer, registry, checkpoint } = await world();
    // the real stitch's tree (read through its parent), under an MMR that isn't the log's
    const at = fileCid(checkpoint), real = await registry.engine.readStitch(at);
    const forged = (await registry.engine.writeStitch({ parent: at, root: real.root, car: null, n: real.n, t: Number(real.t), peaks: real.peaks.map(() => `0x${"11".repeat(32)}`) })).toString();
    await put(alice, "shop", "pine chair");
    const s = stitcher(indexer, { repos: ["shop"] }, { store: memoryStore(), seed: (patterns) => seedStitch(indexer, patterns, forged) });
    await expect(s.update()).rejects.toThrow(/doesn't match the contract's log root/);
});

test("heads come from the chain, not the checkpoint", async () => {
    const { alice, indexer, checkpoint } = await world();
    await put(alice, "shop", "pine chair"); // the checkpoint's head for alice is now stale
    const seed = await seedStitch(indexer, ["shop"], checkpoint);
    const mine = (await indexer.stitchHeads(seed)).find((h) => h.publisher.toLowerCase() === alice.getAddress().toLowerCase());
    expect(mine.head).toBe(await indexer.getRegistry().head({ publisher: alice.getAddress(), repo: "shop" }));
});

test("a checkpoint is a CID or a URL answering { stitch }; following everything takes none", async () => {
    const { indexer, checkpoint } = await world();
    expect(await checkpointOf(checkpoint)).toBe(checkpoint);
    const fetcher = async (url) => ({ ok: url.endsWith("/repos"), status: 404, json: async () => ({ stitch: checkpoint, repos: [] }) });
    expect(await checkpointOf("https://registry.example/repos", fetcher)).toBe(checkpoint);
    await expect(checkpointOf("https://registry.example/nope", fetcher)).rejects.toThrow(/404/);
    await expect(checkpointOf("https://registry.example/repos", async () => ({ ok: true, json: async () => ({ stitch: null }) }))).rejects.toThrow(/no stitch/);
    expect(await seedStitch(indexer, ["*"], checkpoint)).toBeNull();
});
