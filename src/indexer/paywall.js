// x402 (v2) in front of the Worker's endpoints, each priced on its own. CONFIG.x402:
//
//   { payTo: "0x…",                                   who is paid (each route can name its own)
//     network?: "eip155:84532",                       CAIP-2; default: CONFIG.network's chain
//     facilitator?: "https://x402.org/facilitator",   verifies and settles payments
//     routes: { "GET /search": "$0.001",              "METHOD /path" (x402's patterns: * matches a segment run)
//               "POST /mcp/search": { price: "$0.01", description: "one search" },
//               "GET /view.json": { price: "$0.10", payTo: "0x…" } } }
//
// A route not listed stays free, and so does the gist (GET /centroids.json and the MCP tool gist: a free preview, src/indexer/index.js). An MCP tools/call is priced as `/mcp/<tool>` first, then `/mcp`: so "POST /mcp/get"
// charges for calls to get only, "POST /mcp/*" for any tool call (initialize and tools/list stay free), and "POST /mcp"
// for every message. A paid request is verified before the handler runs and settled only after it answered without
// error: a 4xx/5xx, or a response marked NO_CHARGE (an MCP tool that failed), is never settled.
// Clients pay with any x402 v2 client, e.g. @x402/fetch's wrapFetchWithPayment.

import { x402ResourceServer, x402HTTPResourceServer, HTTPFacilitatorClient, prepareHttpServer, withPrivateCacheControl } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { ORIGIN_HEADER } from "./env.js";

export const FACILITATOR = "https://x402.org/facilitator";
/** A handler's response with this header (any value) is passed through unsettled; the header is dropped. */
export const NO_CHARGE = "x-westmarch-no-charge";
/** What a browser needs to send a payment and read the receipt across origins. */
export const PAYMENT_HEADERS = { request: "payment-signature, x-payment", expose: "payment-required, payment-response, x-payment-response" };

/** CONFIG.x402's routes as x402 RoutesConfig: a price string is { price }, and each fills in payTo and network. */
export function routesOf(x402, fallback) {
    const network = x402.network ?? fallback;
    const routes = {};
    for (const [key, r] of Object.entries(x402.routes ?? {})) {
        const { price, payTo = x402.payTo, network: net = network, scheme = "exact", ...rest } = typeof r === "object" ? r : { price: r };
        if (!/^[A-Z]+ \//.test(key)) throw new Error(`x402 route "${key}": "METHOD /path", e.g. "GET /search"`);
        if (price == null || !payTo || !net) throw new Error(`x402 route "${key}": needs price, payTo and network`);
        routes[key] = { mimeType: "application/json", ...rest, accepts: { scheme, network: net, payTo, price } };
    }
    return routes;
}

/**
 * `url` is the request as this app sees it: routes match its path. `getUrl` (the 402's resource) is the app's PUBLIC
 * URL: an app the pool serves by path gets /apps/<name> stripped off and its public base in ORIGIN_HEADER
 * (src/pool/tenant.js routeOf, which drops a client's own), so the resource names this app, not the pool.
 */
class FetchAdapter {
    constructor(req, url, body) { this.req = req; this.url = url; this.body = body; }
    getHeader(name) { return this.req.headers.get(name) ?? undefined; }
    getMethod() { return this.req.method; }
    getPath() { return this.url.pathname; }
    getUrl() {
        const base = this.req.headers.get(ORIGIN_HEADER);
        return base ? `${base.replace(/\/$/, "")}${this.url.pathname}${this.url.search}` : this.url.href;
    }
    getAcceptHeader() { return this.req.headers.get("accept") ?? ""; }
    getUserAgent() { return this.req.headers.get("user-agent") ?? ""; }
    getQueryParams() {
        const out = {};
        for (const k of new Set(this.url.searchParams.keys())) out[k] = this.getQueryParam(k);
        return out;
    }
    getQueryParam(name) {
        const v = this.url.searchParams.getAll(name);
        return v.length === 0 ? undefined : v.length === 1 ? v[0] : v;
    }
    async getBody() { return this.body; }
}

const asResponse = ({ status, headers, body, isHtml }) =>
    new Response(isHtml ? String(body ?? "") : JSON.stringify(body ?? {}), {
        status, headers: { "content-type": isHtml ? "text/html" : "application/json", "access-control-allow-origin": "*", "access-control-expose-headers": PAYMENT_HEADERS.expose, ...headers },
    });

/**
 * The paywall CONFIG.x402 describes, or null when there is none. `network` (CAIP-2) is the default: CONFIG.network's.
 * `facilitator` (a FacilitatorClient: verify, settle, getSupported) is for tests; the Worker uses x402.facilitator's URL.
 *
 * paywall.charge(req, handler, { paths?, body? }) → Response: `handler()` runs only when the request needs no payment or
 * its payment verified. `paths` are the route paths to match, first priced one wins (default: the URL's; the MCP branch
 * passes /mcp/<tool>, /mcp); `body` is the already parsed request body, if any.
 * paywall.priced(req, { paths? }) → whether a price applies to it at all.
 */
export function paywallOf(x402, network, { facilitator } = {}) {
    if (!x402?.routes || !Object.keys(x402.routes).length) return null;
    const server = new x402ResourceServer(facilitator ?? new HTTPFacilitatorClient({ url: x402.facilitator ?? FACILITATOR }))
        .register("eip155:*", new ExactEvmScheme());
    const http = new x402HTTPResourceServer(server, routesOf(x402, network));
    const { init } = prepareHttpServer(http, undefined, true);
    const contextOf = (req, url, paths, body) => {
        const adapter = new FetchAdapter(req, url, body);
        const base = { adapter, method: req.method, paymentHeader: req.headers.get("payment-signature") ?? req.headers.get("x-payment") ?? undefined };
        for (const path of paths) {
            const ctx = { ...base, path, decodedPath: path };
            if (http.requiresPayment(ctx)) return ctx;
        }
        return null;
    };

    return {
        routes: http.routes,
        /** Whether `req` is to a priced route (`paths` as charge takes them). */
        priced(req, { paths } = {}) { const url = new URL(req.url); return Boolean(contextOf(req, url, paths ?? [url.pathname])); },
        async charge(req, handler, { paths, body } = {}) {
            const url = new URL(req.url), ctx = contextOf(req, url, paths ?? [url.pathname], body);
            if (!ctx) return handler();
            let result;
            try {
                await init();
                result = await http.processHTTPRequest(ctx);
            } catch (e) {
                console.error("x402", e);
                return asResponse({ status: 502, body: { error: `payment facilitator: ${e.message}` } });
            }
            if (result.type === "no-payment-required") return handler();
            if (result.type === "payment-error") return asResponse(result.response);
            // Verified. Run the handler, then settle only a response that delivered.
            const { paymentPayload, paymentRequirements, declaredExtensions, beforeHandlerSettlement, cancellationDispatcher } = result;
            let res;
            try { res = await handler(); }
            catch (error) { await cancellationDispatcher?.cancel({ reason: "handler_threw", error }); throw error; }
            const noCharge = res.headers.has(NO_CHARGE);
            if (res.status >= 400 || noCharge) {
                await cancellationDispatcher?.cancel({ reason: "handler_failed", responseStatus: res.status });
                if (!noCharge) return res;
                const out = new Response(res.body, res);
                out.headers.delete(NO_CHARGE);
                return out;
            }
            const responseBody = new Uint8Array(await res.arrayBuffer()), responseHeaders = Object.fromEntries(res.headers);
            const settled = await http.processSettlement(paymentPayload, paymentRequirements, declaredExtensions,
                { request: ctx, responseBody, responseHeaders }, undefined, beforeHandlerSettlement);
            if (!settled.success) return asResponse(settled.response);
            const out = new Response(responseBody, { status: res.status, headers: res.headers });
            for (const [k, v] of Object.entries(settled.headers)) out.headers.set(k, v);
            out.headers.set("cache-control", withPrivateCacheControl(res.headers.get("cache-control")));
            out.headers.set("access-control-expose-headers", PAYMENT_HEADERS.expose);
            return out;
        },
    };
}

// Paywalls per isolate, one per CONFIG.x402 (initialize() asks the facilitator what it supports, once each). A pool
// isolate serves many apps, so several are kept: the most recently used MAX_PAYWALLS.
const MAX_PAYWALLS = 32;
const cached = new Map();
/** The Worker's paywall for this env, built once per isolate per CONFIG.x402 and network, or null. */
export function paywallFor(env, network) {
    if (!env.CONFIG.x402) return null;
    const key = JSON.stringify(env.CONFIG.x402) + network;
    let paywall = cached.get(key);
    if (paywall === undefined) paywall = paywallOf(env.CONFIG.x402, network);
    cached.delete(key);
    cached.set(key, paywall);
    if (cached.size > MAX_PAYWALLS) cached.delete(cached.keys().next().value);
    return paywall;
}
