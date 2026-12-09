import { test, expect } from "vitest";
import { memoryNetwork } from "@fangorn-network/sdk/lib/test/testbed.js";
import { stitcher } from "../core/stitcher.js";
import { d1Index, SCHEMA } from "../search/d1.js";
import { d1Shim, fakeEmbedder } from "../testing/fakes.js";
import { mcpCall, BASE, leanHits, PER_HIT, TOTAL } from "./mcp.js";
import { manifest } from "./index.js";

test("the Worker's MCP: base tools on any index, and an app's tools added or replacing one", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const index = d1Index({ db, fangorn: indexer }), embedder = fakeEmbedder();

    await alice.initRepo("notes");
    const src = await alice.getStorage().putFile(new TextEncoder().encode("hi"), "t.txt");
    await alice.uploadBatch("notes", [{ id: "t", type: "note", payload: { title: "table flip", src } }, { id: "u", type: "memo", payload: { title: "chair" } }]);
    await stitcher(indexer, { repos: ["notes"] }, { store: index.store, lens: index.lens }).update();
    await index.embedMissing(embedder.embed);

    const ctx = { index, query: embedder.query, fangorn: indexer, gateway: "https://gw", name: "notes", instructions: "notes" };
    let n = 0;
    const call = async (c, method, params) => (await mcpCall(c, { jsonrpc: "2.0", id: ++n, method, params })).result;
    const tool = async (c, name, args) => { const r = await call(c, "tools/call", { name, arguments: args }); if (r.isError) throw new Error(r.content[0].text); return JSON.parse(r.content[0].text); };

    expect((await call(ctx, "initialize", {})).serverInfo.name).toBe("notes");
    expect((await call(ctx, "tools/list")).tools.map((t) => t.name)).toEqual(["search", "gist", "repos", "get"]);
    expect((await call(ctx, "tools/list")).tools[0].run).toBeUndefined();
    expect(await mcpCall(ctx, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();

    // search: a line each, grouped by publisher and repo; `full` for whole records
    const [group] = await tool(ctx, "search", { query: "furniture", k: 1 });
    expect(group).toMatchObject({ publisher: alice.getAddress().toLowerCase(), repo: "notes", hits: [{ id: expect.any(String), payload: { title: expect.any(String) }, score: expect.any(Number) }] });
    expect(group.hits[0]).not.toHaveProperty("cid");
    expect((await tool(ctx, "search", { query: "x", type: "memo" }))[0].hits.map((h) => h.id)).toEqual(["u"]);
    expect((await call(ctx, "tools/list")).tools[0].inputSchema.properties.full).toBeUndefined(); // not offered to agents
    const [whole] = await BASE.search.run({ query: "furniture", k: 1, full: true }, ctx);            // the HTTP route's way
    expect(whole).toMatchObject({ payload: { title: expect.any(String) }, cid: expect.any(String) });
    const lexical = { ...ctx, query: () => { throw new Error("lexical mode should skip embeddings"); } };
    expect(await tool(lexical, "search", { query: "furniture", keywords: "chair", mode: "lexical" }))
        .toMatchObject([{ repo: "notes", hits: [{ id: "u" }] }]);
    expect(await tool(ctx, "repos", {})).toEqual([{ publisher: alice.getAddress().toLowerCase(), repo: "notes", records: 2, types: { memo: 1, note: 1 } }]);
    const t = await tool(ctx, "get", { publisher: alice.getAddress(), repo: "notes", id: "t" });
    expect(t).toMatchObject({ id: "t", url: `https://gw/ipfs/${src}` });
    expect(t.file).toBeUndefined(); // no mime, but not JSON: the url only
    expect((await call(ctx, "tools/call", { name: "get", arguments: { publisher: alice.getAddress(), repo: "notes", id: "nope" } })).isError).toBe(true);
    // several at once: each its own record, or why not
    const many = await tool(ctx, "get", { publisher: alice.getAddress(), repo: "notes", ids: ["u", "t", "nope"] });
    expect(many.map((r) => r.id)).toEqual(["u", "t", "nope"]);
    expect(many[0].payload.title).toBe("chair");
    expect(many[2].error).toEqual(expect.any(String));
    expect((await call(ctx, "tools/call", { name: "get", arguments: { publisher: alice.getAddress(), repo: "notes" } })).content[0].text).toMatch(/needs id/);
    // a gated app: get serves a version only once it passed
    const gated = { ...ctx, index: { ...ctx.index, allows: async (p, r, id) => id !== "t" } };
    const refused = await call(gated, "tools/call", { name: "get", arguments: { publisher: alice.getAddress(), repo: "notes", id: "t" } });
    expect([refused.isError, refused.content[0].text]).toEqual([true, expect.stringMatching(/isn.t served here/)]);
    expect((await call(ctx, "tools/call", { name: "nope" })).isError).toBe(true);

    // an app: a new tool that reads ctx, and the base get replaced
    const app = { ...ctx, auth: "tok", tools: [
        { name: "whoami", description: "x", inputSchema: { type: "object" }, run: (_, c) => ({ auth: c.auth }) },
        { ...BASE.get, run: async (a, c) => ({ ...await BASE.get.run(a, c), extra: true }) },
    ] };
    expect((await call(app, "tools/list")).tools.map((t) => t.name)).toEqual(["search", "gist", "repos", "get", "whoami"]);
    expect(await tool(app, "whoami", {})).toEqual({ auth: "tok" });
    expect(await tool(app, "get", { publisher: alice.getAddress(), repo: "notes", id: "t" })).toMatchObject({ id: "t", extra: true });
});

test("get inlines JSON files; publish is listed where the app publishes; types document `type`", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("parts");
    const put = (v, name) => alice.getStorage().putFile(typeof v === "string" ? new TextEncoder().encode(v) : v, name);
    const json = await put(JSON.stringify({ html: "<p>hi</p>" }), "g.json"), png = await put(new Uint8Array([1, 2, 3]), "a");
    await alice.uploadBatch("parts", [{ id: "g", type: "game", payload: { src: json } }, { id: "a", type: "asset", payload: { src: png, mime: "image/png" } }]);

    let n = 0;
    const call = async (c, method, params) => (await mcpCall(c, { jsonrpc: "2.0", id: ++n, method, params })).result;
    const tool = async (c, name, args) => { const r = await call(c, "tools/call", { name, arguments: args }); if (r.isError) throw new Error(r.content[0].text); return JSON.parse(r.content[0].text); };
    const ctx = { fangorn: indexer, gateway: "https://gw", name: "parts" };

    expect((await tool(ctx, "get", { publisher: alice.getAddress(), repo: "parts", id: "g" })).file).toEqual({ html: "<p>hi</p>" });
    const a = await tool(ctx, "get", { publisher: alice.getAddress(), repo: "parts", id: "a" });
    expect(a).toMatchObject({ url: `https://gw/ipfs/${png}` });
    expect(a.file).toBeUndefined();

    // publishing on: the tool is listed, needs the bearer, and goes through the app's publish
    const sent = [];
    const on = { ...ctx, types: { game: "an HTML page", asset: "a file" }, connect: "https://connect", publish: async (token, body) => (sent.push({ token, body }), { id: body.record.id }) };
    const tools = (await call(on, "tools/list")).tools;
    expect(tools.map((t) => t.name)).toEqual(["search", "gist", "repos", "get", "publish"]);
    expect(tools[0].inputSchema.properties.type.enum).toEqual(["game", "asset"]);
    expect(tools[4].inputSchema.properties.record.properties.type.enum).toEqual(["game", "asset"]);
    expect(BASE.search.inputSchema.properties.type.enum).toBeUndefined(); // the base tools aren't changed
    await expect(tool(on, "publish", { record: { id: "x", type: "game" } })).rejects.toThrow(/https:\/\/connect/);
    expect(await tool({ ...on, auth: "tok" }, "publish", { record: { id: "x", type: "game" } })).toEqual({ id: "x" });
    expect(sent).toEqual([{ token: "tok", body: { record: { id: "x", type: "game" } } }]);
});

test("GET /api.json: the deployment, with a connect URL for the API's own origin where it publishes", () => {
    const at = { origin: "https://isw.fangorn.network", gateway: "https://gw", name: "isw" };
    const m = manifest({ follow: ["isw"], publishPerDay: 5, types: { game: "g" } }, at);
    expect(m).toMatchObject({ name: "isw", network: "baseSepolia", gateway: "https://gw", repos: ["isw"], types: { game: "g" }, publish: true, mcp: "https://isw.fangorn.network/mcp" });
    const q = new URLSearchParams(m.connect.split("?")[1]);
    expect(m.connect.startsWith("https://fangorn.network/#/connect?")).toBe(true);
    expect(Object.fromEntries(q)).toEqual({ app: "https://isw.fangorn.network", repos: "isw", name: "isw", mcp: "https://isw.fangorn.network/mcp" });
    expect(manifest({ repos: ["a", "b"] }, at)).toEqual({ name: "isw", network: "baseSepolia", gateway: "https://gw", repos: ["a", "b"], types: {}, schema: null, rules: [], publish: false, mcp: "https://isw.fangorn.network/mcp" });
    expect(manifest({ repos: ["a"], schema: { type: "object" }, rules: "bafyR" }, at)).toMatchObject({ schema: { type: "object" }, rules: ["bafyR"] });
});

test("search inlines small payloads whole, and cuts a big one (or one past the total) to its line", () => {
    const hit = (id, payload) => ({ publisher: "0xp", repo: "r", id, type: "t", cid: "c", score: 0.123456, payload });
    const small = { text: "small one", n: 1 }, big = { text: "big one", rows: "x".repeat(PER_HIT) };
    const [g] = leanHits([hit("a", small), hit("b", big)]);
    expect(g.hits[0]).toEqual({ id: "a", type: "t", score: 0.123, payload: small });
    expect(g.hits[1]).toEqual({ id: "b", type: "t", score: 0.123, text: "big one", more: true });
    const many = leanHits(Array.from({ length: 20 }, (_, i) => hit(`m${i}`, { text: `m${i}`, pad: "y".repeat(PER_HIT - 40) })))[0].hits;
    expect(many.filter((h) => h.payload).length).toBe(Math.floor(TOTAL / JSON.stringify(many[0].payload).length));
    expect(many.at(-1)).toMatchObject({ text: "m19", more: true });
});

test("tools/call checks a tool's required arguments before running it, and names the ones that are wrong", async () => {
    let ran = 0;
    const echo = { name: "echo", description: "", inputSchema: { type: "object", required: ["publisher", "repo", "id"],
        properties: { publisher: { type: "string" }, repo: { type: "string" }, id: { type: "string" }, k: { type: "integer" } } },
        run: async (a) => (ran++, a) };
    const ctx = { index: { search: async () => [] }, name: "t", instructions: "", tools: [echo] };
    let n = 0;
    const call = async (name, args) => (await mcpCall(ctx, { jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } })).result;

    const missing = await call("echo", { publisher: "0xabc", id: "t" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toBe("echo needs repo (and publisher, id)");
    expect((await call("echo", {})).content[0].text).toBe("echo needs publisher, repo, id");
    expect((await call("echo", { publisher: "0xabc", repo: "", id: "t" })).content[0].text).toBe("echo needs repo (and publisher, id)");
    expect((await call("echo", { publisher: "0xabc", repo: 7, id: "t" })).content[0].text).toBe("echo: repo must be a string");
    expect((await call("echo", undefined)).content[0].text).toBe("echo needs publisher, repo, id");
    expect(ran).toBe(0);

    expect(JSON.parse((await call("echo", { publisher: "0xabc", repo: "notes", id: "t" })).content[0].text)).toMatchObject({ repo: "notes" });
    expect(ran).toBe(1);
    // the base tools are checked the same way: search without a query
    expect((await call("search", {})).content[0].text).toBe("search needs query");
});
