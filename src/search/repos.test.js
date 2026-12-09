import { test, expect } from "vitest";
import { memoryNetwork } from "@fangorn-network/sdk/lib/test/testbed.js";
import { FANGORN_REPO_EXTENSION } from "@fangorn-network/sdk";
import { stitcher } from "../core/stitcher.js";
import { d1Repos, textOf, gistSummary, mcpOf, SCHEMA } from "./repos.js";
import { gistOf } from "../indexer/linked.js";
import { d1Shim } from "../testing/fakes.js";
import { mcpCall } from "../indexer/mcp.js";

test("repos: every repo of every publisher, cards kept only when they speak for the repo, read a bounded batch at a time", async () => {
    const net = memoryNetwork();
    const [alice, bob, eve, indexer] = await Promise.all([net.client(), net.client(), net.client(), net.client()]);
    const { caip2, dataRegistryContractAddress } = indexer.getConfig();
    const cardFor = (publisher, repo, name, description) => ({ name, description, skills: [{ name: "search", tags: ["furniture"] }],
        capabilities: { extensions: [{ uri: FANGORN_REPO_EXTENSION, params: { chainId: caip2, dataRegistry: dataRegistryContractAddress, publisher, repo } }] } });
    const cards = {
        "https://a.example/card.json": cardFor(alice.getAddress(), "shop", "Oak & Iron", "Handmade tables and chairs"),
        "https://e.example/card.json": cardFor(alice.getAddress(), "shop", "Fake", "Claims to be alice"), // eve binds alice's card
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => cards[url] ? new Response(JSON.stringify(cards[url])) : realFetch(url, init);

    try {
        const put = async (c, repo, records) => { await c.initRepo(repo); return c.uploadBatch(repo, records); };
        await put(alice, "shop", [{ id: "oak", type: "item", payload: { name: "oak table" } }, { id: "@card", type: "card", payload: { url: "https://a.example/card.json" } }]);
        await put(bob, "field-notes", [{ id: "n1", type: "note", payload: { text: "saw a heron" } }]);
        await put(eve, "shop", [{ id: "@card", type: "card", payload: { url: "https://e.example/card.json" } }]);

        const db = await d1Shim();
        await db.exec(SCHEMA);
        let t = "t1";
        const index = d1Repos({ db, fangorn: indexer, now: () => t });
        const s = stitcher(indexer, { follow: ["*"] }, { store: index.store, lens: index.lens });
        await s.update();
        expect((await index.rows()).map((r) => r.repo).sort()).toEqual(["field-notes", "shop", "shop"]); // listed before any card is read
        expect(await index.cardsMissing(2)).toBe(2);                                                       // the budget holds
        expect(await index.cardsMissing()).toBe(1);
        expect(await index.cardsMissing()).toBe(0);

        const a = await index.get(alice.getAddress(), "shop");
        expect(a).toMatchObject({ card_url: "https://a.example/card.json", card: { name: "Oak & Iron" }, updated: "t1" });
        expect((await index.get(eve.getAddress(), "shop")).card).toBe(null); // a card naming someone else's repo isn't kept
        expect((await index.get(bob.getAddress(), "field-notes")).card).toBe(null);

        const vocab = ["table", "chairs", "heron", "notes"];
        const embed = async (ts) => ts.map((x) => vocab.map((v) => x.toLowerCase().split(/\W+/).filter((w) => w === v).length));
        expect(await index.embedMissing(embed)).toBe(3);
        expect((await index.find({ q: (await embed(["tables and chairs"]))[0] }))[0].repo).toBe("shop");
        expect((await index.search((await embed(["heron notes"]))[0]))[0].publisher).toBe(bob.getAddress().toLowerCase());
        expect((await index.find({ publisher: bob.getAddress() })).map((r) => r.repo)).toEqual(["field-notes"]);

        // A moved head: restamped and its card re-read; the vector stays when the text didn't change, goes when it did.
        t = "t2";
        await put(bob, "field-notes", [{ id: "n2", type: "note", payload: { text: "two herons" } }]);
        await s.update();
        expect(await index.cardsMissing()).toBe(1);
        expect((await index.get(bob.getAddress(), "field-notes")).updated).toBe("t2");
        expect(await index.embedMissing(embed)).toBe(0);
        cards["https://a.example/card.json"].description = "Lamps now too";
        await put(alice, "shop", [{ id: "lamp", type: "item", payload: { name: "lamp" } }]);
        await s.update();
        expect(await index.cardsMissing()).toBe(1);
        expect(await index.embedMissing(embed)).toBe(1);

        // The MCP tools of a repos index.
        const call = async (name, args) => JSON.parse((await mcpCall({ index, fangorn: indexer, repos: true, query: async (q) => (await embed([q]))[0] },
            { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result.content[0].text);
        const list = await mcpCall({ repos: true }, { jsonrpc: "2.0", id: 1, method: "tools/list" });
        expect(list.result.tools.map((x) => x.name)).toEqual(["find", "repo", "read", "tools", "call"]);
        expect((await call("find", { query: "notes" }))[0].repo).toBe("field-notes");
        expect((await call("repo", { publisher: alice.getAddress(), repo: "shop" })).card.description).toBe("Lamps now too");
        expect((await call("read", { publisher: alice.getAddress(), repo: "shop", id: "lamp" })).payload.name).toBe("lamp");
        const listing = await call("read", { publisher: alice.getAddress(), repo: "shop" });
        expect(listing.records.find((r) => r.id === "lamp")).toMatchObject({ text: "lamp" });
        expect(listing.records[0]).not.toHaveProperty("payload");
        const one = await call("read", { publisher: alice.getAddress(), repo: "shop", limit: 1 });
        expect([one.records.length, one.offset]).toEqual([1, 0]);
        if (one.total > 1) expect(one.next).toBe(1);
    } finally { globalThis.fetch = realFetch; }

    expect(textOf("field-notes", null)).toBe("field notes");
});

const GIST = { root: "r1", computed: "2026-12-07T04:06:48.342Z", records: 2407, k: 2, clusters: [
    { id: 0, size: 2000, terms: ["wall", "plaster"], types: { texture: 1900, null: 100 }, exemplars: [{ publisher: "0x", repo: "x", id: "a", label: "Plastered Stone Wall", score: 0.9 }], centroid: "AAAA" },
    { id: 1, size: 407, terms: ["overcast", "sky"], types: { hdri: 407 }, exemplars: [{ label: "Overcast Industrial Courtyard" }] }] };

test("gistSummary and textOf: a bounded, strings-only summary, searched ahead of the card's skills", () => {
    const g = gistSummary(GIST);
    expect(g).toEqual({ root: "r1", computed: "2026-12-07T04:06:48.342Z", records: 2407, clusters: [
        { size: 2000, terms: ["wall", "plaster"], types: ["texture"], exemplars: ["Plastered Stone Wall"] },
        { size: 407, terms: ["overcast", "sky"], types: ["hdri"], exemplars: ["Overcast Industrial Courtyard"] }] });
    for (const bad of [null, "x", {}, { clusters: [] }, { clusters: [{ terms: [{}], exemplars: [{ label: 7 }] }] }]) expect(gistSummary(bad)).toBe(null);
    expect(gistSummary({ clusters: [{ terms: ["x".repeat(500)] }] }).clusters[0].terms[0]).toHaveLength(40);
    expect(gistSummary({ ...GIST, computed: 1000 }).computed).toBe("1970-01-01T00:00:01.000Z");
    expect(gistSummary({ ...GIST, computed: {} }).computed).toBe(null);
    expect(textOf("poly-mirror", { name: "Mirror", skills: [{ name: "Search" }] }, g))
        .toBe("poly mirror\nMirror\ntexture: wall, plaster: Plastered Stone Wall\nhdri: overcast, sky: Overcast Industrial Courtyard\nSearch");
    const big = gistSummary({ clusters: Array.from({ length: 24 }, (_, i) => ({ terms: Array.from({ length: 8 }, (_, j) => `term-${i}-${j}-${"x".repeat(30)}`) })) });
    expect(textOf("r", null, big).length).toBeLessThanOrEqual(1502);
});

test("mcpOf: the extension's mcp, an ERC-8004 service, or an A2A MCP interface; https only", () => {
    expect(mcpOf({ additionalInterfaces: [{ url: "https://a.example/apps/x/mcp", transport: "MCP" }] })).toBe("https://a.example/apps/x/mcp");
    expect(mcpOf({ additionalInterfaces: [{ url: "http://a.example/mcp", transport: "MCP" }, { url: "https://a.example/a2a", transport: "JSONRPC" }] })).toBe(null);
    expect(mcpOf({ additionalInterfaces: [{ url: "http://localhost:8787/mcp", transport: "MCP" }, { url: "https://a.example/mcp", transport: "MCP" }] })).toBe("https://a.example/mcp");
    expect(mcpOf({ services: [{ name: "MCP", endpoint: "https://s.example/mcp" }], additionalInterfaces: [{ url: "https://a.example/mcp", transport: "mcp" }] })).toBe("https://s.example/mcp");
});

test("gistOf: the gist tool's answer of the server a card names, or null", async () => {
    const card = { additionalInterfaces: [{ url: "https://app.example/mcp", transport: "MCP" }] };
    const server = (answer) => async (url, init) => {
        const m = JSON.parse(init.body);
        expect(url).toBe("https://app.example/mcp");
        return Response.json({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? {} : answer(m.params) });
    };
    expect(await gistOf(card, { fetch: server((p) => (expect(p.name).toBe("gist"), { content: [{ type: "text", text: JSON.stringify(GIST) }] })) })).toEqual(GIST);
    expect(await gistOf(card, { fetch: server(() => ({ isError: true, content: [{ type: "text", text: "no gist yet" }] })) })).toBe(null);
    expect(await gistOf(card, { fetch: server(() => ({ content: [{ type: "text", text: JSON.stringify({ clusters: "x".repeat(200_001) }) }] })) })).toBe(null);
    expect(await gistOf({ name: "no server" }, { fetch: () => { throw new Error("not asked"); } })).toBe(null);
    // An answer that never ends is read no further than the cap.
    let sent = 0;
    const endless = async (url, init) => JSON.parse(init.body).method === "initialize" ? Response.json({ jsonrpc: "2.0", id: 1, result: {} })
        : new Response(new ReadableStream({ pull(c) { sent++; c.enqueue(new Uint8Array(256 * 1024)); } }), { headers: { "content-type": "application/json" } });
    await expect(gistOf(card, { fetch: endless })).rejects.toThrow("over 1048576 bytes");
    expect(sent).toBeLessThan(8);
    const declared = async (url, init) => JSON.parse(init.body).method === "initialize" ? Response.json({ jsonrpc: "2.0", id: 1, result: {} })
        : new Response("{}", { headers: { "content-type": "application/json", "content-length": "99999999" } });
    await expect(gistOf(card, { fetch: declared })).rejects.toThrow("over 1048576 bytes");
});

test("repos: a repo is found by what its app holds; a gist from before the move is asked for again", async () => {
    const net = memoryNetwork();
    const [alice, bob, indexer] = await Promise.all([net.client(), net.client(), net.client()]);
    const { caip2, dataRegistryContractAddress } = indexer.getConfig();
    const cardFor = (c, repo, more) => ({ name: repo, description: "Search and an MCP server over a repo.", ...more,
        capabilities: { extensions: [{ uri: FANGORN_REPO_EXTENSION, params: { chainId: caip2, dataRegistry: dataRegistryContractAddress, publisher: c.getAddress(), repo } }] } });
    const MCP = (url) => ({ additionalInterfaces: [{ url, transport: "MCP" }] });
    const cards = { "https://c.example/card.json": cardFor(alice, "poly-mirror", MCP("https://app.example/mcp")), "https://b.example/card.json": cardFor(bob, "notes") };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => cards[url] ? new Response(JSON.stringify(cards[url])) : url.startsWith("https://") ? new Response("no", { status: 404 }) : realFetch(url, init);
    try {
        await alice.initRepo("poly-mirror");
        await alice.uploadBatch("poly-mirror", [{ id: "a", type: "texture", payload: { name: "wall" } }, { id: "@card", type: "card", payload: { url: "https://c.example/card.json" } }]);
        await bob.initRepo("notes");
        await bob.uploadBatch("notes", [{ id: "@card", type: "card", payload: { url: "https://b.example/card.json" } }]);
        const db = await d1Shim();
        // A database from before the gist columns, as a deployed registry has, with bob's card (no MCP server) already read.
        await db.exec(SCHEMA.replace(/\n\s*gist TEXT[^\n]*\n/, "\n"));
        let clock = 1000, answer = null, asked = [];
        const MIN = 60_000;
        const gistOf = async (c) => { asked.push(mcpOf(c)); if (answer instanceof Error) throw answer; return answer; };
        const old = d1Repos({ db, fangorn: indexer });
        const s0 = stitcher(indexer, { follow: [`${bob.getAddress()}/notes`] }, { store: old.store, lens: old.lens });
        await s0.update();
        await db.exec("ALTER TABLE repos ADD COLUMN gist_next INTEGER"); // a migration cut off after its first column
        const index = d1Repos({ db, fangorn: indexer, ms: () => clock, gistOf });
        expect(await index.cardsMissing()).toBe(1);
        await db.exec("UPDATE repos SET gist_next = NULL"); // as a card read before this version left it
        await db.exec("DELETE FROM meta WHERE k = 'gists'");
        const index2 = d1Repos({ db, fangorn: indexer, ms: () => clock, gistOf });
        // The migration makes it due once; a card naming no server is dropped from the queue without being asked.
        expect(await index2.gistsMissing()).toBe(0);
        expect(asked).toEqual([]);
        expect(await db.prepare("SELECT gist_next FROM repos").first()).toEqual({ gist_next: null });

        const s = stitcher(indexer, { follow: ["*"] }, { store: index2.store, lens: index2.lens });
        const vocab = ["overcast", "sky", "wall", "desert"];
        const embed = async (ts) => ts.map((x) => vocab.map((v) => x.toLowerCase().split(/\W+/).filter((w) => w === v).length));
        const row = () => index2.get(alice.getAddress(), "poly-mirror");
        const next = async () => (await db.prepare("SELECT gist_next, gist_tries FROM repos WHERE repo = 'poly-mirror'").first());
        const move = async (id) => { await alice.uploadBatch("poly-mirror", [{ id, type: "hdri", payload: { name: id } }]); await s.update(); return index2.cardsMissing(); };

        await s.update();
        expect(await index2.cardsMissing()).toBe(2);
        expect(await index2.embedMissing(embed)).toBe(2);
        expect((await index2.find({ q: (await embed(["overcast sky"]))[0] }))[0].score).toBe(0); // its card says nothing of what it holds

        // Not asked at once (the app has to index first); then no gist yet, then a server that fails: asked again later.
        expect(await next()).toEqual({ gist_next: clock + 2 * MIN, gist_tries: 0 });
        expect(await index2.gistsMissing()).toBe(0);
        clock += 2 * MIN;
        expect(await index2.gistsMissing()).toBe(1);
        expect(await next()).toEqual({ gist_next: clock + 2 * MIN, gist_tries: 1 });
        expect(await index2.gistsMissing()).toBe(0);
        clock += 2 * MIN; answer = new Error("down");
        expect(await index2.gistsMissing()).toBe(1);
        expect(await next()).toEqual({ gist_next: clock + 4 * MIN, gist_tries: 2 });
        expect((await row()).gist).toBe(null);

        clock += 4 * MIN; answer = GIST;
        expect(await index2.gistsMissing()).toBe(1);
        expect(await next()).toEqual({ gist_next: null, gist_tries: 0 });
        expect(await row()).toMatchObject({ gist: { computed: "2026-12-07T04:06:48.342Z", clusters: [{}, { exemplars: ["Overcast Industrial Courtyard"] }] } });
        expect(await index2.embedMissing(embed)).toBe(1); // the text changed
        const [hit] = await index2.find({ q: (await embed(["overcast sky"]))[0] });
        expect(hit).toMatchObject({ repo: "poly-mirror", records: 2407, holds: "Plastered Stone Wall; Overcast Industrial Courtyard" });
        expect(hit.score).toBeGreaterThan(0.5);
        expect((await index2.find({ publisher: bob.getAddress() }))[0]).not.toHaveProperty("holds");

        // The head moves: the gist it had stays listed while the app still answers with it, until it's remade.
        expect(await move("b")).toBe(1);
        expect(await index2.embedMissing(embed)).toBe(0); // same card, same gist: the vector stays
        clock += 2 * MIN;
        expect(await index2.gistsMissing()).toBe(1);
        const pending = await next();
        expect(pending).toEqual({ gist_next: clock + 2 * MIN, gist_tries: 1 });
        // It moves again before the next ask: that ask stays when it was, and its count stands.
        clock += MIN;
        expect(await move("b2")).toBe(1);
        expect(await next()).toEqual(pending);
        expect(await index2.gistsMissing()).toBe(0);
        expect((await row()).gist.root).toBe("r1");
        clock += MIN; answer = { ...GIST, root: "r2", clusters: [...GIST.clusters, { size: 1, terms: ["desert"], types: { hdri: 1 }, exemplars: [{ label: "Desert" }] }] };
        expect(await index2.gistsMissing()).toBe(1);
        expect(await next()).toEqual({ gist_next: null, gist_tries: 0 });
        expect(await index2.embedMissing(embed)).toBe(1);
        expect((await index2.find({ q: (await embed(["desert"]))[0] }))[0].score).toBeGreaterThan(0);

        // It gives up after 8 asks of an app that never remakes its gist, keeping the one it had.
        await move("c");
        asked = [];
        for (let i = 0; i < 12; i++) { clock += 10 * 3600_000; await index2.gistsMissing(); }
        expect(asked).toHaveLength(8);
        expect((await row()).gist.root).toBe("r2");

        // The card names another server: the gist of the one before isn't its gist.
        cards["https://c.example/card.json"] = cardFor(alice, "poly-mirror", MCP("https://other.example/mcp"));
        await move("d");
        expect(await row()).toMatchObject({ gist: null });
        expect((await index2.find({ publisher: alice.getAddress() }))[0]).not.toHaveProperty("holds");
        asked = []; clock += 2 * MIN; answer = null;
        expect(await index2.gistsMissing()).toBe(1);
        expect(asked).toEqual(["https://other.example/mcp"]);

        // A card that names no server any more, or is gone, isn't asked.
        cards["https://c.example/card.json"] = cardFor(alice, "poly-mirror");
        await move("e");
        expect(await next()).toEqual({ gist_next: null, gist_tries: 0 });
        delete cards["https://c.example/card.json"];
        await move("f");
        expect(await row()).toMatchObject({ card: null, gist: null });
        clock += 10 * 3600_000;
        expect(await index2.gistsMissing()).toBe(0);
    } finally { globalThis.fetch = realFetch; }
});
