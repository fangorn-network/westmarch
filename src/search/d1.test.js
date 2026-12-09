import { test, expect } from "vitest";
import { memoryNetwork } from "@fangorn-network/sdk/lib/test/testbed.js";
import { stitcher } from "../core/stitcher.js";
import { d1Index, changesSince, SCHEMA } from "./d1.js";
import { d1Shim, fakeEmbedder } from "../testing/fakes.js";

test("d1: follows the stitch, embeds what has no vector a bounded batch at a time, searches by meaning", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const index = d1Index({ db, fangorn: indexer });
    const s = stitcher(indexer, { repos: ["arcade"] }, { store: index.store, lens: index.lens });
    const embedder = fakeEmbedder();

    await alice.initRepo("arcade");
    await alice.uploadBatch("arcade", [
        { id: "t", type: "game", payload: { title: "table flip" } },
        { id: "l", type: "game", payload: { title: "lamp light" } },
    ]);
    const root = await s.update();
    expect((await index.rows()).map((r) => r.id).sort()).toEqual(["l", "t"]);
    expect(await index.search(await embedder.query("table"))).toEqual([]); // nothing embedded yet
    expect(await index.search(null, { mode: "lexical", keywords: "table" })).toMatchObject([
        { id: "t", cid: expect.any(String) },
    ]);

    expect(await index.embedMissing(embedder.embed, 1)).toBe(1);           // the budget holds
    expect(await index.embedMissing(embedder.embed, 10)).toBe(1);
    expect(await index.embedMissing(embedder.embed, 10)).toBe(0);
    expect((await index.search(await embedder.query("furniture"), { k: 1 }))[0]).toMatchObject({ id: "t", payload: { title: "table flip" } });
    const q = await embedder.query("furniture"); // paging (one row per page) finds the same, in the same order
    expect((await index.search(q, { page: 1 })).map((h) => [h.id, h.score])).toEqual((await index.search(q)).map((h) => [h.id, h.score]));
    expect((await db.prepare("SELECT typeof(vec) AS t FROM records").all()).results.map((r) => r.t)).toEqual(["blob", "blob"]); // int8, 256 bytes

    // a change clears that row's vector; a delete removes it; the stitch resumes from what was saved
    await alice.uploadBatch("arcade", [{ id: "t", type: "game", payload: { title: "table flip 2" } }], ["l"]);
    const again = d1Index({ db, fangorn: indexer });
    const s2 = stitcher(indexer, { repos: ["arcade"] }, { store: again.store, lens: again.lens });
    expect(await s2.update()).not.toBe(root);
    expect((await again.rows()).map((r) => [r.id, r.payload.title])).toEqual([["t", "table flip 2"]]);
    expect(await again.search(null, { mode: "lexical", keywords: "lamp" })).toEqual([]);
    expect(await again.search(null, { mode: "lexical", keywords: "2" })).toMatchObject([{ id: "t" }]);
    expect(await again.embedMissing(embedder.embed)).toBe(1);
});

test("changesSince: with diff events reads only the new commits, skips what the index holds; else walks the new tree", async () => {
    const net = memoryNetwork();
    const [alice, reader] = await Promise.all([net.client(), net.client()]);
    const e = reader.engine, hex = (c) => "0x" + Buffer.from(c.multihash.digest).toString("hex");
    const head = async () => hex(await e.resolveHeadCommit(alice.getAddress(), "arcade"));
    /** What the index holds, as changesSince reads it. */
    const heldOf = (m) => ({
        ids: async (ids) => new Map(ids.filter((id) => m.has(id)).map((id) => [id, m.get(id)])),
        after: async (id, n) => [...m].filter(([k]) => k > id).sort().slice(0, n).map(([k, cid]) => ({ id: k, cid })),
    });
    const all = async (it) => { const out = []; for await (const [id, cid] of it) out.push([id, cid && cid.toString()]); return out; };
    await alice.initRepo("arcade");
    await alice.uploadBatch("arcade", [{ id: "a", type: "game", payload: { n: 1 } }, { id: "b", type: "game", payload: { n: 1 } }]);
    const h1 = await head(), known = new Map([...(await e.stateAt(e.hexToRootCid(h1))).state].map(([id, c]) => [id, c.toString()]));
    await alice.uploadBatch("arcade", [{ id: "a", type: "game", payload: { n: 2 } }, { id: "c", type: "game", payload: { n: 1 } }], ["b"]);
    await alice.uploadBatch("arcade", [{ id: "c", type: "game", payload: { n: 1 } }]); // a re-put of the same record
    const h3 = await head();
    let walks = 0; const entriesAt = e.entriesAt.bind(e); e.entriesAt = (...a) => (walks++, entriesAt(...a));
    const d = await all(changesSince(e, { from: h1, to: h3 }, heldOf(known)));
    expect(walks).toBe(0);                                                                 // only the diff events
    expect(d.map(([id, cid]) => [id, cid === null])).toEqual([["a", false], ["b", true], ["c", false]]);
    expect(await all(changesSince(e, { from: h1, to: h3, after: "a" }, heldOf(known)))).toEqual(d.slice(1)); // resumes
    const now = new Map([...(await e.stateAt(e.hexToRootCid(h3))).state].map(([id, c]) => [id, c.toString()]));
    expect(await all(changesSince(e, { from: h3, to: h3 }, heldOf(now)))).toEqual([]);   // nothing between
    expect(await all(changesSince(e, { from: h1, to: h3 }, heldOf(now)))).toEqual([]);   // all held already
    expect((await all(changesSince(e, { from: null, to: h1 }, heldOf(new Map())))).map(([id]) => id)).toEqual(["a", "b"]);
    expect(walks).toBe(1);                                                                 // a new repo: the tree
    // the tree against the index: a row the tree no longer has is a delete
    expect(await all(changesSince(e, { from: null, to: h3 }, heldOf(known)))).toEqual(d);
});

test("d1 gate: a record is served only once checked, for its current CID; refused ones are listed, not served", async () => {
    const net = memoryNetwork();
    const [alice, mallory, indexer] = await Promise.all([net.client(), net.client(), net.client()]);
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const gate = { types: {}, other: "g1", all: "g1" }, index = d1Index({ db, fangorn: indexer, gate });
    const s = stitcher(indexer, { repos: ["arcade"] }, { store: index.store, lens: index.lens });
    const embedder = fakeEmbedder(), check = async (r) => (r.payload.title.includes("evil") ? "evil" : null);
    const ids = async (ix = index) => (await ix.rows()).map((r) => r.id).sort();

    await alice.initRepo("arcade");
    await mallory.initRepo("arcade");
    await alice.uploadBatch("arcade", [{ id: "t", type: "game", payload: { title: "table flip" } }]);
    await mallory.uploadBatch("arcade", [{ id: "m", type: "game", payload: { title: "evil lamp" } }]);
    await s.update();
    expect(await ids()).toEqual([]);                                           // nothing checked: nothing served
    expect(await index.embedMissing(embedder.embed)).toBe(0);                  // and nothing embedded
    const t = (await db.prepare("SELECT cid FROM records WHERE id = 't'").first()).cid;
    expect(await index.allows(alice.getAddress(), "arcade", "t", t)).toBe(false);

    expect(await index.checkMissing(check, 1)).toEqual({ checked: 1, refused: expect.any(Number) }); // the budget holds
    await index.checkMissing(check);
    expect(await index.checkMissing(check)).toEqual({ checked: 0, refused: 0 });
    expect(await ids()).toEqual(["t"]);
    expect(await index.refused()).toEqual([expect.objectContaining({ id: "m", reason: "evil" })]);
    expect(await index.allows(alice.getAddress(), "arcade", "t", t)).toBe(true);
    expect(await index.allows(alice.getAddress(), "arcade", "t", "bafyOld")).toBe(false); // another version
    expect(await index.embedMissing(embedder.embed)).toBe(1);
    expect((await index.search(await embedder.query("lamp"))).map((h) => h.id)).toEqual(["t"]); // the evil lamp isn't searchable

    // a changed record waits for a new check; a check that throws leaves its record for later
    await mallory.uploadBatch("arcade", [{ id: "m", type: "game", payload: { title: "rug" } }]);
    await s.update();
    expect(await index.refused()).toEqual([]);                                 // the refused version is gone
    expect(await index.checkMissing(async () => { throw new Error("down"); })).toEqual({ checked: 0, refused: 0 });
    expect(await ids()).toEqual(["t"]);
    await index.checkMissing(check);
    expect(await ids()).toEqual(["m", "t"]);

    // a new checker checks everything again; no gate serves everything, as before
    expect(await ids(d1Index({ db, fangorn: indexer, gate: { types: {}, other: "g2", all: "g2" } }))).toEqual([]);
    expect(await ids(d1Index({ db, fangorn: indexer }))).toEqual(["m", "t"]);
    expect(await d1Index({ db, fangorn: indexer }).allows("0x0", "arcade", "nope", "x")).toBe(true);
});

test("d1 gate per type: changing one type's checks rechecks only that type", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const v1 = { types: { game: "game1", asset: "asset1" }, other: "other1", all: "v1" };
    const index = d1Index({ db, fangorn: indexer, gate: v1 });
    const s = stitcher(indexer, { repos: ["arcade"] }, { store: index.store, lens: index.lens });
    await alice.initRepo("arcade");
    await alice.uploadBatch("arcade", [
        { id: "g", type: "game", payload: { title: "g" } },
        { id: "a", type: "asset", payload: { title: "a" } },
        { id: "x", type: "weird", payload: { title: "x" } },
    ]);
    await s.update();
    const seen = [];
    const check = async (r) => (seen.push(r.id), r.type === "weird" ? "type is one of game, asset" : null);
    expect(await index.checkMissing(check)).toEqual({ checked: 3, refused: 1 });
    const ids = async (ix) => (await ix.rows()).map((r) => r.id).sort();
    expect(await ids(index)).toEqual(["a", "g"]);
    expect((await index.refused()).map((r) => r.id)).toEqual(["x"]);

    const v2 = { ...v1, types: { ...v1.types, asset: "asset2" }, all: "v2" };   // only asset's checks changed
    const next = d1Index({ db, fangorn: indexer, gate: v2 });
    expect(await ids(next)).toEqual(["g"]);                                     // the asset waits
    seen.length = 0;
    expect(await next.checkMissing(check)).toEqual({ checked: 1, refused: 0 });
    expect(seen).toEqual(["a"]);
    expect(await ids(next)).toEqual(["a", "g"]);
});

test("d1: vectors written as JSON (before int8) still search, and packVectors rewrites them with the same ranking", async () => {
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const index = d1Index({ db, fangorn: null }), embedder = fakeEmbedder();
    const titles = { a: "table flip", b: "lamp light", c: "chair stack" };
    const vecs = await embedder.embed(Object.values(titles));
    for (const [i, [id, title]] of Object.entries(titles).entries())
        await db.prepare("INSERT INTO records (publisher, repo, id, cid, type, payload, text, vec) VALUES ('p', 'r', ?, 'c', 'game', ?, ?, ?)")
            .bind(id, JSON.stringify({ title }), title, JSON.stringify(Array.from(vecs[i]))).run();
    const q = await embedder.query("furniture"), ids = async () => (await index.search(q)).map((h) => h.id);
    const before = await ids();
    expect(await index.packVectors(2)).toBe(2);   // bounded per run; a mix of JSON and int8 still searches
    expect(await ids()).toEqual(before);
    expect(await index.packVectors()).toBe(1);
    expect(await index.packVectors()).toBe(0);
    expect(await ids()).toEqual(before);
});

test("d1 deploy schema backfills existing records once and hybrid search merges both rankings", async () => {
    const db = await d1Shim();
    const before = SCHEMA.slice(0, SCHEMA.indexOf("CREATE VIRTUAL TABLE"));
    await db.exec(before);
    const insert = db.prepare(`INSERT INTO records (publisher, repo, id, cid, type, payload, text)
        VALUES ('p', 'r', ?, ?, ?, ?, ?)`);
    await insert.bind("dream", "cid-dream", "dream", '{"text":"elevator steep steps","survey":"jasmine"}', "survey: jasmine").run();
    await insert.bind("other", "cid-other", "memo", '{"text":"elevator steep steps"}', "elevator steep steps").run();
    await db.exec(SCHEMA);
    await db.exec(SCHEMA);
    const index = d1Index({ db });
    const opts = { mode: "lexical", keywords: "elevator steep steps", type: "dream" };
    expect(await index.search(null, opts)).toMatchObject([{ id: "dream", cid: "cid-dream" }]);
    expect(await index.search(null, { ...opts, keywords: "jasmine" })).toEqual([]);
    const embedder = fakeEmbedder();
    await index.embedMissing(embedder.embed);
    expect(await index.search(await embedder.query("elevator"), { ...opts, mode: "hybrid" }))
        .toMatchObject([{ id: "dream", score: 0.4 }]); // the only word match; its cosine to this query is 0
});

test("d1: a follow change keeps the records it already held for repos it still follows, drops the rest", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const run = (repos) => { const index = d1Index({ db, fangorn: indexer }); return stitcher(indexer, { repos }, { store: index.store, lens: index.lens }).update().then(() => index); };
    const ids = async (index) => (await index.rows()).map((r) => `${r.repo}/${r.id}`).sort();

    await alice.initRepo("arcade");
    await alice.uploadBatch("arcade", [{ id: "t", type: "game", payload: { title: "table flip" } }]);
    await alice.initRepo("pinball");
    await alice.uploadBatch("pinball", [{ id: "p", type: "game", payload: { title: "flipper" } }]);
    await alice.initRepo("darts");
    await alice.uploadBatch("darts", [{ id: "d", type: "game", payload: { title: "bullseye" } }]);

    expect(await ids(await run(["arcade", "darts"]))).toEqual(["arcade/t", "darts/d"]);
    // adding a repo: arcade's rows were already held and unchanged; they must survive the new patterns
    expect(await ids(await run(["arcade", "darts", "pinball"]))).toEqual(["arcade/t", "darts/d", "pinball/p"]);
    // reordering is a pattern change too: nothing is lost
    expect(await ids(await run(["pinball", "arcade", "darts"]))).toEqual(["arcade/t", "darts/d", "pinball/p"]);
    // dropping a repo removes its rows
    expect(await ids(await run(["pinball", "arcade"]))).toEqual(["arcade/t", "pinball/p"]);
});

test("d1: full-text search is stemmed, and a schema run moves an index off the unstemmed table once", async () => {
    const db = await d1Shim();
    // an index from before: the old unstemmed record_fts and its triggers, with rows in it
    await db.exec(SCHEMA.slice(0, SCHEMA.indexOf("DROP TRIGGER")) + `
        CREATE VIRTUAL TABLE record_fts USING fts5(text);
        CREATE TRIGGER record_fts_ai AFTER INSERT ON records BEGIN
            INSERT INTO record_fts(rowid, text) VALUES (new.rowid, coalesce(new.payload ->> '$.text', new.text)); END;`);
    const insert = db.prepare("INSERT INTO records (publisher, repo, id, cid, type, payload, text) VALUES ('p', 'r', ?, 'c', ?, ?, ?)");
    await insert.bind("katrina", "event", JSON.stringify({ text: "Hurricane Katrina: tropical cyclone" }), "x").run();
    await insert.bind("mine", "coal-mine", JSON.stringify({ text: "North Antelope Rochelle: surface coal mine" }), "x").run();
    await db.exec(SCHEMA);
    await db.exec(SCHEMA);
    const index = d1Index({ db }), words = async (keywords) => (await index.search(null, { mode: "lexical", keywords })).map((h) => h.id);
    expect(await words("hurricanes")).toEqual(["katrina"]); // plural finds singular
    expect(await words("coal mines")).toEqual(["mine"]);
    expect((await db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'record_fts%'").all()).results).toEqual([]); // the old table and its trigger are gone
    // rows written after the move are found too, stemmed
    await insert.bind("drought", "event", JSON.stringify({ text: "Southern droughts and heat" }), "x").run();
    expect(await words("drought")).toEqual(["drought"]);
});

test("d1: retext makes each old row's text again, clearing the vector only where it changed, a page a run", async () => {
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const index = d1Index({ db }), embedder = fakeEmbedder();
    const insert = db.prepare("INSERT INTO records (publisher, repo, id, cid, type, payload, text) VALUES ('p', 'r', ?, 'c', 't', ?, ?)");
    // old rows: text was every leaf; one already matches what embedText makes
    await insert.bind("a", JSON.stringify({ name: "lamp", text: "a lamp" }), "name: lamp\ntext: a lamp").run();
    await insert.bind("b", JSON.stringify({ name: "rug", text: "a rug" }), "name: rug\ntext: a rug").run();
    await insert.bind("c", JSON.stringify({ text: "a chair" }), "a chair").run();
    expect(await index.embedMissing(embedder.embed)).toBe(3);
    expect(await index.retext(2)).toBe(2);  // a and b changed: their vectors go
    expect(await index.retext(2)).toBe(0);  // c was already right, and that's the last page
    expect(await index.retext(2)).toBe(0);  // done: nothing read again
    const rows = (await db.prepare("SELECT id, text, vec IS NULL AS cleared FROM records ORDER BY id").all()).results;
    expect(rows).toEqual([{ id: "a", text: "a lamp", cleared: 1 }, { id: "b", text: "a rug", cleared: 1 }, { id: "c", text: "a chair", cleared: 0 }]);
    expect(await index.embedMissing(embedder.embed)).toBe(2);
    expect(embedder.seen.slice(-2)).toEqual(["a lamp", "a rug"]); // embedded again from the new text
});

test("d1 hybrid: a word match the meaning list missed is scored on both, and one far ahead on words stays ahead", async () => {
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const index = d1Index({ db }), embedder = fakeEmbedder();
    const insert = db.prepare("INSERT INTO records (publisher, repo, id, cid, type, payload, text) VALUES ('p', 'r', ?, 'c', 't', ?, ?)");
    // 60 lamps sit at the top by meaning; the one record that names "brass" is further down, so outside a 50-row meaning list
    for (let i = 0; i < 60; i++) await insert.bind(`lamp-${i}`, JSON.stringify({ text: "lamp" }), "lamp").run();
    await insert.bind("brass", JSON.stringify({ text: "brass lamp light rug" }), "brass lamp light rug").run();
    await index.embedMissing(embedder.embed, 100);
    const q = await embedder.query("lamp");
    expect((await index.search(q, { k: 50 })).map((h) => h.id)).not.toContain("brass");
    const [top] = await index.search(q, { mode: "hybrid", keywords: "brass lamp", k: 5 });
    expect(top).toMatchObject({ id: "brass" });
});
