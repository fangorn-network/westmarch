import { test, expect } from "vitest";
import { FANGORN_REPO_EXTENSION } from "@fangorn-network/sdk";
import { mcpCall } from "./mcp.js";
import { FORWARDED, MAX_CHARS } from "./linked.js";
import { mcpOf } from "../search/repos.js";

const P = "0x951f9e73fa32a83246782edb659ae1669c035bdf";
const cardFor = (mcp) => ({ name: "Music", capabilities: { extensions: [{ uri: FANGORN_REPO_EXTENSION, params: { repo: "music", mcp } }] } });

test("mcpOf: the card's Fangorn repo extension, else an ERC-8004 MCP service; https only", () => {
    expect(mcpOf(cardFor("https://music.example/mcp"))).toBe("https://music.example/mcp");
    expect(mcpOf({ services: [{ name: "A2A", endpoint: "https://a" }, { name: "MCP", endpoint: "https://m.example/mcp" }] })).toBe("https://m.example/mcp");
    expect(mcpOf(cardFor("http://music.example/mcp"))).toBeNull();
    expect(mcpOf(cardFor("not a url"))).toBeNull();
    expect(mcpOf({ name: "no endpoints" })).toBeNull();
    expect(mcpOf(null)).toBeNull();
});

/** A repos index whose repos have these cards, and a fetch that routes each endpoint to a handler(req) → Response. */
function setup(cards, servers) {
    const sent = [];
    const index = { async get(p, r) { const card = cards[`${p.toLowerCase()}/${r}`]; return card === undefined ? null : { publisher: p.toLowerCase(), repo: r, card }; } };
    const fetch = async (url, init) => { sent.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return servers[url](init); };
    let n = 0;
    const ask = async (ctx, name, args) => (await mcpCall({ repos: true, index, fetch, ...ctx }, { jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } })).result;
    const tool = async (name, args, ctx = {}) => { const r = await ask(ctx, name, args); if (r.isError) throw new Error(r.content[0].text); return JSON.parse(r.content[0].text); };
    return { sent, tool };
}

// A westmarch-style app index: stateless, one JSON body per POST, its own tools.
const app = { name: "music", tools: [
    { name: "search", description: "tracks by mood", inputSchema: { type: "object", properties: { query: { type: "string" } } }, run: (a) => [{ id: "t1", mood: a.query }] },
    { name: "big", description: "too much", inputSchema: { type: "object" }, run: () => "x".repeat(MAX_CHARS + 1) },
    { name: "boom", description: "fails", inputSchema: { type: "object" }, run: () => { throw new Error("no such mood"); } },
    { name: "publish", description: "writes", inputSchema: { type: "object" }, run: () => "written" },
    { name: "tag", description: "writes too", inputSchema: { type: "object" }, annotations: { readOnlyHint: false }, run: () => "tagged" },
] };
const stateless = async (init) => new Response(JSON.stringify(await mcpCall(app, JSON.parse(init.body))), { headers: { "content-type": "application/json" } });

test("tools and call: a linked index's tools, used from the repos index, forwarded without credentials", async () => {
    const { sent, tool } = setup({ [`${P}/music`]: cardFor("https://music.example/mcp"), [`${P}/bare`]: null }, { "https://music.example/mcp": stateless });

    const listed = await tool("tools", { publisher: P, repo: "music" });
    expect(listed.via).toEqual({ publisher: P, repo: "music", endpoint: "https://music.example/mcp" });
    expect(listed.tools.map((t) => t.name)).toEqual(["search", "gist", "repos", "get", "big", "boom"]); // writes left out
    expect(listed.omitted).toMatch(/^publish, tag: writes/);
    expect(listed.tools[0]).toEqual({ name: "search", description: "tracks by mood", inputSchema: app.tools[0].inputSchema });

    sent.length = 0;
    expect(await tool("call", { publisher: P, repo: "music", tool: "search", arguments: { query: "rainy" } }, { auth: "users-token" }))
        .toEqual({ via: { publisher: P, repo: "music", endpoint: "https://music.example/mcp" }, result: [{ id: "t1", mood: "rainy" }] });
    expect(sent.map((s) => s.body.method)).toEqual(["initialize", "tools/call"]); // stateless: no session, no initialized
    for (const s of sent) {
        expect(s.headers[FORWARDED]).toBe("1");
        expect(Object.keys(s.headers).map((h) => h.toLowerCase())).not.toContain("authorization");
    }

    await expect(tool("call", { publisher: P, repo: "music", tool: "boom" })).rejects.toThrow(/boom.*no such mood/);
    await expect(tool("call", { publisher: P, repo: "music", tool: "big" })).rejects.toThrow(/over 60000: ask for less/);
    await expect(tool("call", { publisher: P, repo: "music", tool: "search" }, { forwarded: true })).rejects.toThrow(/isn't forwarded again/);
    await expect(tool("tools", { publisher: P, repo: "bare" })).rejects.toThrow(/no card naming an MCP server/);
    await expect(tool("tools", { publisher: P, repo: "nope" })).rejects.toThrow(/isn't indexed/);
});

test("a server with sessions and event streams: initialized once, the session id kept, the answer read out of SSE", async () => {
    const seen = [];
    const sse = async (init) => {
        const msg = JSON.parse(init.body), sid = init.headers["mcp-session-id"];
        seen.push([msg.method, sid ?? null]);
        if (msg.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }), { headers: { "content-type": "application/json", "mcp-session-id": "s1" } });
        if (sid !== "s1") return new Response("no session", { status: 400 });
        if (msg.id === undefined) return new Response(null, { status: 202 });
        const result = msg.method === "tools/list" ? { tools: [{ name: "q", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "plain words" }], structuredContent: { hits: 2 } };
        return new Response(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    };
    const { tool } = setup({ [`${P}/s`]: { services: [{ name: "MCP", endpoint: "https://s.example/mcp" }] } }, { "https://s.example/mcp": sse });

    expect((await tool("tools", { publisher: P, repo: "s" })).tools).toEqual([{ name: "q", inputSchema: { type: "object" } }]);
    expect(seen).toEqual([["initialize", null], ["notifications/initialized", "s1"], ["tools/list", "s1"]]);
    expect((await tool("call", { publisher: P, repo: "s", tool: "q" })).result).toEqual({ hits: 2 }); // structuredContent wins
});
