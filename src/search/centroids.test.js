import { test, expect } from "vitest";
import { memoryNetwork } from "@fangorn-network/sdk/lib/test/testbed.js";
import { gistOf, kmeans, unit, wordsOf, labelOf, clustersFor, rng } from "./centroids.js";
import { SCHEMA } from "./d1.js";
import { d1Shim } from "../testing/fakes.js";
import { update, indexer, indexOf } from "../indexer/index.js";
import { stitcher } from "../core/stitcher.js";
import { d1Index } from "./d1.js";
import { fakeEmbedder } from "../testing/fakes.js";
import { mcpCall } from "../indexer/mcp.js";

// Two well-apart groups in 4 dims, with a little seeded noise.
const groups = (n, random = rng("noise")) => Array.from({ length: n }, (_, i) => {
    const furniture = i % 3 !== 0, j = () => (random() - 0.5) * 0.2;
    return {
        key: i, type: furniture ? "product" : "post",
        vec: furniture ? [1 + j(), 0.8 + j(), j(), j()] : [j(), j(), 1 + j(), 0.9 + j()],
        text: furniture ? `name: oak table ${i}\ndescription: solid furniture for dining` : `title: release notes ${i}\nbody: changelog for version`,
    };
});

test("gistOf: finds the groups, sizes them, names them by their own words, and is repeatable", () => {
    const points = groups(60), g = gistOf(points, { seed: "root", k: 2 });
    expect(g).toMatchObject({ records: 60, k: 2 });
    expect(g.clusters.map((c) => c.size)).toEqual([40, 20]);   // biggest first
    expect(g.clusters[0]).toMatchObject({ id: 0, share: 0.667, types: { product: 40 } });
    expect(g.clusters[0].terms).toEqual(expect.arrayContaining(["oak", "table", "furniture", "dining"]));
    expect(g.clusters[0].terms).not.toContain("name");          // keys aren't words
    expect(g.clusters[1].terms).toEqual(expect.arrayContaining(["release", "notes", "changelog"]));
    expect(g.clusters[1].cohesion).toBeGreaterThan(0.9);
    expect(g.clusters[0].exemplars).toHaveLength(3);
    expect(points[g.clusters[0].exemplars[0].key].type).toBe("product");
    expect(atob(g.clusters[0].centroid)).toHaveLength(4);       // int8, one byte a dimension
    expect(gistOf(points, { seed: "root", k: 2 })).toEqual(g);
    expect(gistOf([], {})).toEqual({ records: 0, k: 0, clusters: [] });
});

test("gistOf: fits on a sample but sizes every record; terms come only from records with text", () => {
    const points = groups(300).map((p, i) => (i % 5 ? { ...p, text: null } : p));
    const g = gistOf(points, { seed: 1, k: 2, sample: 30 });
    expect(g.clusters.map((c) => c.size)).toEqual([200, 100]);
    expect(g.clusters[1].terms).toContain("changelog");
});

test("kmeans and friends: no more centres than distinct vectors; words, labels, cluster counts", () => {
    expect(kmeans([unit([1, 0]), unit([1, 0]), unit([2, 0])], 3)).toHaveLength(1);
    expect([...wordsOf("name: The Oak Table\nsrc: bafybeigdyrzt\nowner: 0xabc123\nurl: https://example.com/x")].sort()).toEqual(["example", "oak", "table"]);
    expect(labelOf({ title: "  A thing " })).toBe("A thing");
    expect(labelOf({ n: 1 }, "n: 1\nmore")).toBe("1");
    expect([1, 8, 200, 30000].map(clustersFor)).toEqual([1, 2, 10, 24]);
});

/** A Worker env over D1 (the shim), with a Workers AI that embeds tables one way and everything else another. */
async function envOf(config = { repos: ["shop"] }) {
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const AI = { run: async (_, { text }) => ({ data: text.map((t) => Array.from({ length: 768 }, (_, i) => (/table/.test(t) ? i % 2 : 1 - (i % 2)) + (t.length % 5) / 50)) }) };
    return { CONFIG: config, DB: db, AI };
}
const furniture = ["oak", "pine", "birch", "teak"].map((w) => ({ id: `${w}-table`, type: "product", payload: { name: `${w} table`, description: "dining furniture" } }));
const posts = [1, 2, 3].map((n) => ({ id: `post-${n}`, type: "post", payload: { title: `release ${n}`, body: "changelog notes" } }));
const saved = async (env) => JSON.parse((await env.DB.prepare("SELECT v FROM meta WHERE k = 'centroids'").first())?.v ?? "null");

test("the Worker: the cron makes the gist in the run that embeds the last record; /centroids.json and the gist tool serve it", async () => {
    const net = memoryNetwork();
    const [alice, reader] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [...furniture, ...posts]);
    const env = await envOf(), worker = indexer();
    const get = async (path) => worker.serve(new Request(`https://app.test${path}`), env);

    expect((await get("/centroids.json")).status).toBe(404);
    await update(env, () => {}, { fangorn: reader });
    const g = await (await get("/centroids.json")).json();
    expect(g).toMatchObject({ records: 7, k: 2, root: expect.any(String), computed: expect.any(String) });
    expect(g).not.toHaveProperty("version");
    expect(g.clusters.map((c) => [c.size, c.types])).toEqual([[4, { product: 4 }], [3, { post: 3 }]]);
    expect(g.clusters[0].terms).toEqual(expect.arrayContaining(["dining", "furniture"]));
    expect(g.clusters[0].exemplars[0]).toMatchObject({ publisher: alice.getAddress().toLowerCase(), repo: "shop", type: "product", label: expect.stringMatching(/table$/) });

    const res = await mcpCall({ index: indexOf(env, reader, null), name: "t" }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "gist", arguments: {} } });
    const tool = JSON.parse(res.result.content[0].text);
    expect(tool.clusters[0]).not.toHaveProperty("centroid");
    expect(tool.clusters.map((c) => c.size)).toEqual([4, 3]);
});

test("the cron: a repo that gets a record every run still gets a gist, remade when the root moved but at most every 10 minutes", async () => {
    const net = memoryNetwork();
    const [alice, reader] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    const env = await envOf();
    let clock = 1_000_000;
    const run = async (i) => {
        await alice.uploadBatch("shop", [{ id: `post-${i}`, type: "post", payload: { title: `release ${i}` } }]);
        await update(env, () => {}, { fangorn: reader, now: () => clock });
    };
    await run(0);
    const first = await saved(env);
    expect(first).toMatchObject({ records: 1, computed: 1_000_000 });
    clock += 60_000; await run(1);              // a minute on, the root moved: not yet
    expect(await saved(env)).toEqual(first);
    clock += 9 * 60_000; await run(2);          // ten minutes since: remade, with every record so far
    expect(await saved(env)).toMatchObject({ records: 3, computed: clock });
    clock += 60 * 60_000;
    await update(env, () => {}, { fangorn: reader, now: () => clock }); // an hour on, nothing moved: not remade
    expect((await saved(env)).computed).toBe(clock - 60 * 60_000);
});

test("the cron: no gist while an update is split over runs, or a served record has no vector", async () => {
    const net = memoryNetwork();
    const [alice, reader] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [...furniture, ...posts]);
    const env = await envOf();
    await update(env, () => {}, { fangorn: reader, perRun: 3 });            // 3 of 7: the rest next run
    expect(await env.DB.prepare("SELECT v FROM meta WHERE k = 'cursor'").first()).not.toBeNull();
    expect(await saved(env)).toBeNull();
    const index = indexOf(env, reader, null);
    await env.DB.prepare("UPDATE records SET vec = NULL WHERE id = 'oak-table'").run();
    expect(await index.unembedded()).toBe(true);
    await env.DB.prepare("DELETE FROM meta WHERE k = 'cursor'").run();
    const AI = env.AI;
    env.AI = { run: async () => { throw new Error("Workers AI down"); } };   // can't embed it
    await update(env, () => {}, { fangorn: reader, perRun: 3 }).catch(() => {});
    expect(await saved(env)).toBeNull();
    env.AI = AI;
    let runs = 0;
    while (!(await saved(env)) && ++runs < 10) await update(env, () => {}, { fangorn: reader, perRun: 3 });
    expect((await saved(env)).records).toBe(7);
});

test("d1 gist: only served records (a gate's refused and unchecked left out); paged, sampled, and with rowid gaps", async () => {
    const net = memoryNetwork();
    const [alice, reader] = await Promise.all([net.client(), net.client()]);
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const index = d1Index({ db, fangorn: reader, gate: { all: "g", types: {}, other: "c" } });
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [...furniture, ...posts, { id: "unchecked-table", type: "product", payload: { name: "late table" } }]);
    await stitcher(reader, { repos: ["shop"] }, { store: index.store, lens: index.lens }).update();
    await index.checkMissing(async (r) => (r.id === "post-1" ? "refused" : null), 100);
    await db.prepare("DELETE FROM verdicts WHERE id = 'unchecked-table'").run();          // as if not checked yet
    const e = fakeEmbedder(), embed = async (ts) => (await e.embed(ts)).map((v, i) => [...v, /release/.test(ts[i]) ? 3 : 0]);
    await index.embedMissing(embed, 100);
    expect(await index.unembedded()).toBe(false);                                           // the unchecked one isn't served: not waited for

    const whole = await index.gist({ seed: "s" });
    expect(whole.records).toBe(6);
    expect(whole.clusters.map((c) => c.size).sort()).toEqual([2, 4]);
    const ids = whole.clusters.flatMap((c) => c.exemplars.map((x) => x.id));
    expect(ids).not.toContain("post-1");
    expect(ids).not.toContain("unchecked-table");
    // A page of one row and a sample of two: the same records and sizes, the terms from what was sampled.
    const paged = await index.gist({ seed: "s", page: 1, sample: 2 });
    expect(paged.records).toBe(6);
    expect(paged.clusters.map((c) => c.size).sort()).toEqual([2, 4]);
    // Every nth rowid gone (n = 3 for 6 records and a sample of 2): it fits on the first rows instead.
    await db.prepare("DELETE FROM records WHERE rowid % 3 = 0").run();
    const gappy = await index.gist({ seed: "s", sample: 2 });
    expect(gappy.records).toBeGreaterThan(0);
    expect(gappy.clusters.reduce((a, c) => a + c.size, 0)).toBe(gappy.records);
});

test("d1 gist: vectors still stored as JSON text (before packVectors) cluster as the packed ones do", async () => {
    const net = memoryNetwork();
    const [alice, reader] = await Promise.all([net.client(), net.client()]);
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const index = d1Index({ db, fangorn: reader });
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [...furniture, ...posts]);
    await stitcher(reader, { repos: ["shop"] }, { store: index.store, lens: index.lens }).update();
    for (const r of (await db.prepare("SELECT rowid, text FROM records").all()).results)
        await db.prepare("UPDATE records SET vec = ? WHERE rowid = ?").bind(JSON.stringify(/table/.test(r.text) ? [1, 0, 0.1] : [0, 1, 0.1]), r.rowid).run();
    const text = await index.gist({ seed: 1 });
    await index.packVectors();
    expect((await db.prepare("SELECT typeof(vec) AS t FROM records LIMIT 1").first()).t).toBe("blob");
    expect(await index.gist({ seed: 1 })).toEqual(text);
    expect(text.clusters.map((c) => c.size)).toEqual([4, 3]);
});
