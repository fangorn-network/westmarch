#!/usr/bin/env node
// The agent's door to the index, as an MCP server: `search` and `repos` to discover, `get` to fetch.
//
//   node src/node/mcp.js app.json            serve an index another process keeps (run.js)
//   node src/node/mcp.js app.json --watch    and keep it up to date here too
//
// stdout is the MCP channel: everything else goes to stderr.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { isMain, readConfig, run } from "./run.js";
import { sqliteIndex } from "../search/sqlite.js";
import { localEmbedder } from "../embed/local.js";
import { client } from "./client.js";

const ok = (v) => ({ content: [{ type: "text", text: JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)) }] });
const fail = (text) => ({ isError: true, content: [{ type: "text", text }] });

export function mcpServer({ index, fangorn }) {
    const server = new McpServer({ name: "fangorn-indexer", version: "0.0.1" });
    const reposQ = index.db.prepare("SELECT publisher, repo, coalesce(type, '(none)') AS type, count(*) AS n FROM records GROUP BY publisher, repo, type ORDER BY publisher, repo, type");
    /** One entry per repo: { publisher, repo, records, types: { type: count } }, as the pool's repos tool answers. */
    const repos = () => {
        const out = new Map();
        for (const r of reposQ.all()) {
            const k = `${r.publisher}/${r.repo}`, at = out.get(k) ?? { publisher: r.publisher, repo: r.repo, records: 0, types: {} };
            at.records += r.n; at.types[r.type] = r.n; out.set(k, at);
        }
        return [...out.values()];
    };

    server.registerTool("search", {
        description: "Search the indexed Fangorn records by meaning and by words. Returns the best matches, each with "
            + "publisher, repo, id, cid, type and payload. Use mode 'lexical' for exact names, ids or codes, 'semantic' for "
            + "what a record is about, 'hybrid' (default) for both. Filter with publisher, repo or type.",
        inputSchema: {
            query: z.string().describe("What to look for"),
            k: z.number().int().min(1).max(50).optional().describe("How many results (default 10)"),
            mode: z.enum(["hybrid", "semantic", "lexical"]).optional(),
            publisher: z.string().optional().describe("Only this publisher's records (0x address)"),
            repo: z.string().optional().describe("Only records in repos with this name"),
            type: z.string().optional().describe("Only records of this type"),
        },
    }, async ({ query, ...opts }) => ok(await index.search(query, opts)));

    server.registerTool("repos", {
        description: "Every repo in the index: publisher, repo name, how many records it holds, and how many of each record type (the names search's `type` filter takes).",
        inputSchema: {},
    }, async () => ok(repos()));

    server.registerTool("get", {
        description: "Fetch one record's current version live from Fangorn (chain + IPFS), by the publisher, repo and id a search returned.",
        inputSchema: { publisher: z.string(), repo: z.string(), id: z.string() },
    }, async ({ publisher, repo, id }) => {
        const r = await fangorn.engine.readRecord(publisher, repo, id);
        return r ? ok(r) : fail(`no record "${id}" in ${publisher}/${repo}`);
    });

    return server;
}

if (isMain(import.meta.url)) {
    const [file, ...flags] = process.argv.slice(2);
    if (!file) { console.error("usage: mcp.js app.json [--watch]"); process.exit(2); }
    const config = readConfig(file);
    const fangorn = client(config);
    const index = flags.includes("--watch")
        ? (await run({ config, fangorn, log: (m) => console.error(m) })).index
        : sqliteIndex({ path: config.db ?? "index.db", fangorn, embedder: localEmbedder() });
    await mcpServer({ index, fangorn }).connect(new StdioServerTransport());
}
