import { test, expect, vi, afterEach } from "vitest";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { paywallOf, routesOf, NO_CHARGE } from "./paywall.js";
import { indexer } from "./index.js";
import { SCHEMA } from "../search/d1.js";
import { d1Shim } from "../testing/fakes.js";
import { routeOf } from "../pool/tenant.js";

const NET = "eip155:84532", PAY_TO = "0x000000000000000000000000000000000000dEaD";
const SUPPORTED = { kinds: [{ x402Version: 2, scheme: "exact", network: NET }], extensions: [], signers: {} };

/** A facilitator that accepts every payment, and remembers what it verified and settled. */
const fakeFacilitator = () => {
    const f = { verified: [], settled: [] };
    f.getSupported = async () => SUPPORTED;
    f.verify = async (p, r) => { f.verified.push(r); return { isValid: true, payer: p.payload?.authorization?.from }; };
    f.settle = async (p, r) => { f.settled.push(r); return { success: true, transaction: "0xabc", network: r.network, payer: p.payload?.authorization?.from }; };
    return f;
};
// A buyer: a real x402 v2 client signing EIP-3009 authorizations with a throwaway key (nothing touches a chain).
const buyer = new x402HTTPClient(new x402Client().register("eip155:*", new ExactEvmScheme(privateKeyToAccount(generatePrivateKey()))));
/** Ask, and on a 402 pay what it asks and ask again. */
async function pay(send) {
    const first = await send({});
    if (first.status !== 402) return { first };
    const required = buyer.getPaymentRequiredResponse((h) => first.headers.get(h), await first.clone().json());
    const paid = await send(buyer.encodePaymentSignatureHeader(await buyer.createPaymentPayload(required)));
    return { first, required, paid };
}
const ok = (v = { ok: true }) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });

afterEach(() => vi.restoreAllMocks());

test("routesOf: a price string or an object, with payTo and network filled in", () => {
    expect(routesOf({ payTo: PAY_TO, routes: { "GET /search": "$0.001", "POST /mcp/get": { price: "$0.01", description: "one get", payTo: "0x1" } } }, NET)).toEqual({
        "GET /search": { mimeType: "application/json", accepts: { scheme: "exact", network: NET, payTo: PAY_TO, price: "$0.001" } },
        "POST /mcp/get": { mimeType: "application/json", description: "one get", accepts: { scheme: "exact", network: NET, payTo: "0x1", price: "$0.01" } },
    });
    expect(() => routesOf({ routes: { "GET /search": "$1" } }, NET)).toThrow(/payTo/);
    expect(() => routesOf({ payTo: PAY_TO, routes: { "/search": "$1" } }, NET)).toThrow(/METHOD/);
    expect(paywallOf(undefined, NET)).toBeNull();
    expect(paywallOf({ payTo: PAY_TO, routes: {} }, NET)).toBeNull();
});

test("each route is priced on its own: free ones pass, paid ones settle only what they delivered", async () => {
    const facilitator = fakeFacilitator();
    const paywall = paywallOf({ payTo: PAY_TO, routes: { "GET /search": "$0.001", "GET /view.json": "$0.25", "GET /broken": "$1" } }, NET, { facilitator });
    const at = (path, h = {}) => new Request(`https://app.test${path}`, { headers: h });
    let runs = 0;
    const handler = () => { runs++; return ok(); };

    // Not listed: free, and the facilitator is never asked.
    expect((await paywall.charge(at("/api.json"), handler)).status).toBe(200);
    expect(runs).toBe(1);

    // Listed: a 402 naming the price, and the handler doesn't run until it's paid.
    const search = await pay((h) => paywall.charge(at("/search?q=x", h), handler));
    expect(search.first.status).toBe(402);
    expect(search.required.accepts[0]).toMatchObject({ scheme: "exact", network: NET, payTo: PAY_TO, amount: "1000" }); // $0.001 in USDC's 6 decimals
    expect(search.paid.status).toBe(200);
    expect(await search.paid.json()).toEqual({ ok: true });
    expect(buyer.getPaymentSettleResponse((h) => search.paid.headers.get(h))).toMatchObject({ success: true, transaction: "0xabc" });
    expect(search.paid.headers.get("cache-control")).toMatch(/private/);
    expect(runs).toBe(2);
    expect(facilitator.settled.map((r) => r.amount)).toEqual(["1000"]);

    // Each route its own price.
    const view = await pay((h) => paywall.charge(at("/view.json", h), handler));
    expect(view.required.accepts[0].amount).toBe("250000");
    expect(facilitator.settled.map((r) => r.amount)).toEqual(["1000", "250000"]);

    // A handler that fails is verified but never settled.
    const broken = await pay((h) => paywall.charge(at("/broken", h), () => new Response("no", { status: 500 })));
    expect(broken.paid.status).toBe(500);
    expect(facilitator.verified).toHaveLength(3);
    expect(facilitator.settled).toHaveLength(2);

    // NO_CHARGE: delivered as is, unsettled, the marker dropped.
    const free = await pay((h) => paywall.charge(at("/search", h), () => { const r = ok({ isError: true }); r.headers.set(NO_CHARGE, "1"); return r; }));
    expect(free.paid.status).toBe(200);
    expect(free.paid.headers.has(NO_CHARGE)).toBe(false);
    expect(facilitator.settled).toHaveLength(2);
});

test("the Worker: MCP priced per tool, discovery free, prices in /api.json", async () => {
    const facilitator = fakeFacilitator();
    // The Worker builds its own HTTPFacilitatorClient: answer its requests as the fake would.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname, body = init?.body ? JSON.parse(init.body) : null;
        const out = path.endsWith("/supported") ? SUPPORTED
            : path.endsWith("/verify") ? await facilitator.verify(body.paymentPayload, body.paymentRequirements)
            : await facilitator.settle(body.paymentPayload, body.paymentRequirements);
        return Response.json(out);
    });
    const env = { INDEXER_KEY: generatePrivateKey(), CONFIG: { name: "t", repos: ["notes"], network: "baseSepolia", x402: { payTo: PAY_TO, facilitator: "https://fac.test", routes: { "POST /mcp/search": "$0.01", "POST /mcp/fail": "$0.05", "GET /search": "$0.001" } } } };
    const worker = indexer({ tools: [{ name: "echo", description: "", inputSchema: { type: "object" }, run: (a) => a }, { name: "search", description: "", inputSchema: { type: "object" }, run: (a) => ({ found: a.query }) },
        { name: "fail", description: "", inputSchema: { type: "object" }, run: () => { throw new Error("nope"); } }] });
    const rpc = (method, params, h = {}) => worker.fetch(new Request("https://app.test/mcp", { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), env);

    const api = await (await worker.fetch(new Request("https://app.test/api.json"), env)).json();
    expect(api.x402).toEqual({ facilitator: "https://fac.test", routes: {
        "POST /mcp/search": { price: "$0.01", network: NET, payTo: PAY_TO },
        "POST /mcp/fail": { price: "$0.05", network: NET, payTo: PAY_TO },
        "GET /search": { price: "$0.001", network: NET, payTo: PAY_TO },
    } });

    // A preflight is never charged, and lets a browser send and read the payment headers.
    const pre = await worker.fetch(new Request("https://app.test/mcp", { method: "OPTIONS" }), env);
    expect(pre.headers.get("access-control-allow-headers")).toMatch(/payment-signature/);
    expect(pre.headers.get("access-control-expose-headers")).toMatch(/payment-response/);

    // Paid search tool: 402 before the tool runs.
    const call = await pay((h) => rpc("tools/call", { name: "search", arguments: { query: "chairs" } }, h));
    expect(call.first.status).toBe(402);
    expect(call.first.headers.get("access-control-expose-headers")).toMatch(/payment-required/);
    expect(call.required.accepts[0].amount).toBe("10000");
    expect(JSON.parse((await call.paid.json()).result.content[0].text)).toEqual({ found: "chairs" });
    expect(facilitator.settled).toHaveLength(1);

    // Discovery and an unpriced tool: free.
    expect((await rpc("tools/list")).status).toBe(200);
    expect((await rpc("tools/call", { name: "echo", arguments: { a: 1 } })).status).toBe(200);
    // A priced tool that fails: paid for up front, answered (200, isError, as MCP does), never settled.
    const fail = await pay((h) => rpc("tools/call", { name: "fail", arguments: {} }, h));
    expect(fail.first.status).toBe(402);
    expect((await fail.paid.json()).result.isError).toBe(true);
    expect(facilitator.verified).toHaveLength(2);
    expect(facilitator.settled).toHaveLength(1);
});

test("the Worker: \"POST /mcp/*\" prices every tool call, and connecting and listing tools stay free", async () => {
    const facilitator = fakeFacilitator();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname, body = init?.body ? JSON.parse(init.body) : null;
        return Response.json(path.endsWith("/supported") ? SUPPORTED : path.endsWith("/verify") ? await facilitator.verify(body.paymentPayload, body.paymentRequirements) : await facilitator.settle(body.paymentPayload, body.paymentRequirements));
    });
    const env = { INDEXER_KEY: generatePrivateKey(), CONFIG: { name: "t", repos: ["notes"], network: "baseSepolia", x402: { payTo: PAY_TO, facilitator: "https://fac.test", routes: { "POST /mcp/*": "$0.01" } } } };
    const worker = indexer({ tools: [{ name: "echo", description: "", inputSchema: { type: "object" }, run: (a) => a }] });
    const rpc = (method, params) => worker.fetch(new Request("https://app.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), env);
    expect((await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).status).toBe(200);
    expect((await rpc("tools/list")).status).toBe(200);
    expect((await rpc("tools/call", { name: "echo", arguments: {} })).status).toBe(402);
});

test("the Worker: the gist is a free preview, whatever the routes price; an app's own gist tool is priced as it says", async () => {
    const facilitator = fakeFacilitator();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname, body = init?.body ? JSON.parse(init.body) : null;
        return Response.json(path.endsWith("/supported") ? SUPPORTED : path.endsWith("/verify") ? await facilitator.verify(body.paymentPayload, body.paymentRequirements) : await facilitator.settle(body.paymentPayload, body.paymentRequirements));
    });
    const DB = await d1Shim();
    await DB.exec(SCHEMA);
    const gist = { root: "0xr", computed: 0, version: "0xr:", records: 2, k: 1, clusters: [{ id: 0, size: 2, terms: ["oak"], exemplars: [], centroid: "AA==" }] };
    await DB.prepare("INSERT INTO meta (k, v) VALUES ('centroids', ?)").bind(JSON.stringify(gist)).run();
    // Every message and every GET priced: the gist still isn't.
    const env = { INDEXER_KEY: generatePrivateKey(), DB, CONFIG: { name: "t", repos: ["notes"], network: "baseSepolia", x402: { payTo: PAY_TO, facilitator: "https://fac.test", routes: { "POST /mcp": "$0.01", "GET /*": "$0.10", "GET /centroids.json": "$1" } } } };
    const rpc = (worker, method, params, h = {}) => worker.fetch(new Request("https://app.test/mcp", { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), env);
    const worker = indexer();

    const http = await worker.fetch(new Request("https://app.test/centroids.json"), env);
    expect(http.status).toBe(200);
    expect((await http.json()).clusters[0].terms).toEqual(["oak"]);
    const tool = await rpc(worker, "tools/call", { name: "gist", arguments: {} });
    expect(tool.status).toBe(200);
    expect(JSON.parse((await tool.json()).result.content[0].text).clusters[0]).not.toHaveProperty("centroid");
    expect((await worker.fetch(new Request("https://app.test/view.json"), env)).status).toBe(402); // the rest still priced
    expect((await rpc(worker, "tools/call", { name: "search", arguments: { query: "x" } })).status).toBe(402);
    expect(facilitator.settled).toHaveLength(0);

    const own = indexer({ tools: [{ name: "gist", description: "", inputSchema: { type: "object" }, run: () => ({ mine: true }) }] });
    expect((await rpc(own, "tools/call", { name: "gist", arguments: {} })).status).toBe(402);
});

test("a private app with prices: its owner reads free, anyone else only what they pay for", async () => {
    const facilitator = fakeFacilitator(), OWNER = "0x00000000000000000000000000000000000000a1";
    // fangorn.network's /api/grant (the owner's token only), and the facilitator.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname, body = init?.body ? JSON.parse(init.body) : null;
        if (path === "/api/grant") return new Headers(init.headers).get("authorization") === "Bearer fgn_owner"
            ? Response.json({ kind: "global", address: OWNER, scopes: ["me"] }) : Response.json({ error: "no such grant" }, { status: 401 });
        return Response.json(path.endsWith("/supported") ? SUPPORTED
            : path.endsWith("/verify") ? await facilitator.verify(body.paymentPayload, body.paymentRequirements)
            : await facilitator.settle(body.paymentPayload, body.paymentRequirements));
    });
    const env = { INDEXER_KEY: generatePrivateKey(), OWNER, APP: "shop", FANGORN_URL: "https://fangorn.test",
        CONFIG: { name: "t", repos: ["notes"], network: "baseSepolia", private: true, x402: { payTo: PAY_TO, facilitator: "https://fac.test", routes: { "POST /mcp/search": "$0.01" } } } };
    const worker = indexer({ tools: [{ name: "search", description: "", inputSchema: { type: "object" }, run: (a) => ({ found: a.query }) },
        { name: "echo", description: "", inputSchema: { type: "object" }, run: (a) => a }] });
    const rpc = (method, params, h = {}) => worker.fetch(new Request("https://app.test/mcp", { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), env);
    const search = { name: "search", arguments: { query: "chairs" } }, mine = { authorization: "Bearer fgn_owner" };

    // The owner: free, priced or not.
    const own = await rpc("tools/call", search, mine);
    expect(JSON.parse((await own.json()).result.content[0].text)).toEqual({ found: "chairs" });
    expect((await rpc("tools/call", { name: "echo", arguments: {} }, mine)).status).toBe(200);
    expect(facilitator.verified).toHaveLength(0);

    // Anyone else: sees what's sold, pays for a priced tool, and gets nothing that has no price (the gist neither).
    expect((await rpc("tools/list")).status).toBe(200);
    expect((await worker.fetch(new Request("https://app.test/api.json"), env)).status).toBe(200);
    const bought = await pay((h) => rpc("tools/call", search, h));
    expect(bought.first.status).toBe(402);
    expect(JSON.parse((await bought.paid.json()).result.content[0].text)).toEqual({ found: "chairs" });
    expect(facilitator.settled).toHaveLength(1);
    expect((await rpc("tools/call", { name: "echo", arguments: {} })).status).toBe(401);
    expect((await rpc("tools/call", { name: "gist", arguments: {} })).status).toBe(401);
    expect((await worker.fetch(new Request("https://app.test/centroids.json"), env)).status).toBe(401);
    expect((await worker.fetch(new Request("https://app.test/search?q=x"), env)).status).toBe(401);
    expect((await rpc("tools/call", search, { authorization: "Bearer fgn_other" })).status).toBe(402); // someone else's token: a buyer

    // Without prices it stays its owner's alone.
    const closed = { ...env, CONFIG: { ...env.CONFIG, x402: undefined } };
    expect((await worker.fetch(new Request("https://app.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), closed)).status).toBe(401);
});

test("an app served by path names its own public URL as the 402's resource, and still matches routes on its own path", async () => {
    const facilitator = fakeFacilitator();
    const paywall = paywallOf({ payTo: PAY_TO, routes: { "POST /mcp": "$0.01" } }, NET, { facilitator });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { query: "usdc" } } });
    /** A call as the pool hands it to the app: /apps/shop stripped, its public base in x-westmarch-origin. */
    const viaPool = (url, h = {}) => routeOf(new Request(url, { method: "POST", body, headers: { "content-type": "application/json", ...h } }), "pool.test").req;
    let runs = 0;
    const handler = () => { runs++; return ok(); };

    const call = await pay((h) => paywall.charge(viaPool("https://x.workers.dev/apps/shop/mcp", h), handler));
    expect(call.first.status).toBe(402);
    expect(call.required.resource.url).toBe("https://x.workers.dev/apps/shop/mcp");
    expect(call.paid.status).toBe(200);
    expect(runs).toBe(1);
    expect(facilitator.settled).toHaveLength(1);

    // by host the path arrives whole, and a client can't name a resource of its own
    const byHost = await paywall.charge(viaPool("https://shop.pool.test/mcp", { "x-westmarch-origin": "https://evil.test/x" }), handler);
    expect(buyer.getPaymentRequiredResponse((h) => byHost.headers.get(h), await byHost.clone().json()).resource.url).toBe("https://shop.pool.test/mcp");
});
