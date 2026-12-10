// A Fangorn indexer on Cloudflare: one Worker that follows repos, and serves their view, search and MCP.
// Deploy it as is (configured by CONFIG), or wrap it with an app's own MCP tools: indexer({ name, instructions, tools }).
//
//   cron (every minute)  one filtered log read: did any followed repo move? If so, restitch from the saved
//                        stitch (src/core/stitcher.js) into D1 (src/search/d1.js), at most FOLD_PER_RUN blocks a run: a catch-up
//                        from far back takes a few runs, each saving its step. Then embed rows that have no vector
//                        yet, with Workers AI, a bounded batch per run.
// The API every deployment serves is specified in docs/API.md (and docs/openapi.yaml).
//
//   GET /api.json        what this deployment is: name, network, gateway, repos, types, mcp, and the connect URL
//   GET /view.json       the view: every record, the stitch, the gateway
//                        With CONFIG.publishView, each new root's view also goes to Fangorn (storage, and a `view`
//                        record in that repo), so a static page hosted anywhere finds it on chain.
//   GET /centroids.json  the gist: records clustered by meaning, each cluster's size, terms, types and nearest records
//                        (src/search/centroids.js), remade by the cron when the root moved, at most every CENTROIDS_EVERY.
//                        Always free, as is the MCP tool `gist`: a preview of what the app holds, whatever CONFIG.x402 prices.
//   GET /search?q=&k=&type=  records by meaning: the query embedded here, by the same model as the rows
//   GET /records/<publisher>/<repo>/<id>  one record, live; GET /file/<publisher>/<repo>/<id>  its file (src/indexer/reads.js):
//                        a private app's opened and decrypted, anyone else's a redirect to the gateway
//   GET /repos?q=&publisher=&k=  with CONFIG.index "repos": { stitch, repos }, by meaning, or newest change first
//   POST /publish        { repo?, record, file?, pin? } into the bearer's own repo, on their fangorn.network grant; the app pays the
//                        gas, up to CONFIG.publishPerDay a day (unset: off). See src/indexer/publisher.js.
//   POST /mcp            search, gist, repos, get, publish, and the app's tools (streamable HTTP, stateless): add the URL to a client.
//                        A bearer token reaches the tools as ctx.auth.
//   anything else        ASSETS (a static site), when bound
//
// CONFIG.x402 prices any of these on its own, and MCP tools one by one ("POST /mcp/<tool>"): x402 v2, paid before the
// route runs, settled only when it answered without error (src/indexer/paywall.js). Routes it doesn't list stay free.
//
// CONFIG.index "repos" indexes repos instead of records: each one's head and agent card (src/search/repos.js). With follow
// ["*"] that's Fangorn's registry. Its MCP tools are find, repo and read. (No publishView there: with "*" the view's
// own repo is in the stitch, so each publish would move the root and publish again.)
//
// Bindings: DB (D1), AI (Workers AI), ASSETS?, CONFIG (a JSON var: follow (publisher/repo pairs) or repos and publishers?,
// network, publishView?, name?, publishPerDay?, grantPerDay?, instructions?, types?, schema?, rules?, index?, x402?), VALIDATOR (a service
// binding to the app's validator Worker, src/indexer/validator.js) when CONFIG names rules, optionally FANGORN_URL, DEPLOYMENT
// (deployedNetwork: another deployment of the network, e.g. a local sandbox chain) and CHECKPOINT (a stitch CID, or a URL
// answering { stitch } such as a registry's /repos: where a new index starts, src/core/checkpoint.js; without it, from
// the log's first block, which needs an RPC that still serves logs that old), and the secret INDEXER_KEY: it signs the stitch blocks' uploads and the view's commits, and pays their gas.

import { DOCUMENT, QUERY, matryoshka } from "../embed/gemma.js";
import { patternsOf, reposOf, stitcher } from "../core/stitcher.js";
import { seedStitch } from "../core/checkpoint.js";
import { d1Index, CHANGES_PER_RUN } from "../search/d1.js";
import { d1Repos } from "../search/repos.js";
import { savedGist } from "../search/centroids.js";
import { publishView } from "../core/view.js";
import { mcpCall, BASE, REPOS_INSTRUCTIONS } from "./mcp.js";
import { serveRead } from "./reads.js";
import { stitchFilter } from "@fangorn-network/sdk";
import { publish, FANGORN } from "./publisher.js";
import { privateGate } from "./private.js";
import { FORWARDED, gistOf } from "./linked.js";
import { checkerOf, fileOf, gatesOf, listOf } from "../core/validate.js";
import { networkOf, fangornOf, fangornUrl, ORIGIN_HEADER } from "./env.js";
import { paywallFor, NO_CHARGE, PAYMENT_HEADERS, FACILITATOR } from "./paywall.js";

// Re-exported: these were defined here, and apps import them from "@fangorn-network/westmarch/worker".
export { networkOf, fangornOf, fangornUrl, ORIGIN_HEADER } from "./env.js";
export { deployedNetwork } from "../core/network.js";

const AI_MODEL = "@cf/google/embeddinggemma-300m"; // EmbeddingGemma-300m, as src/embed/local.js runs it locally
// Rows embedded a run, in Workers AI calls of AI_BATCH texts. 17k new records took ~3 hours at 100 a run (one a minute);
// at 400 it's ~45 minutes. A text is at most EMBED_CHARS (src/embed/local.js), so a run's input stays bounded.
const EMBED_PER_RUN = 400;
const AI_BATCH = 100;
const CHECK_PER_RUN = 25; // each is a file read and a call to the validator Worker: subrequests
// The most blocks one run folds: a catch-up from far back (a repos index starts from nothing) goes in steps that each
// save, rather than one fold whose time and requests grow with the network's history. On Base Sepolia (2 s blocks, a
// 50,000-block log window) that's about 46 days of log. Measured there (2026-11-23), a `follow: ["*"]` catch-up from
// nothing took 5 steps: at most 18 s, 0.3 s of CPU and 314 RPC requests a step. Well inside a minute, so runs don't
// overlap; keep it so if this changes.
const FOLD_PER_RUN = 2_000_000;
// How far below the head the gate looks again on the next run. Its log read is filtered by repo, so (unlike a fold)
// it can't be checked against the contract's log root, and a load-balanced RPC's log backend can lag the one that
// answered the clock, leaving out the newest entries. 30 blocks: a minute on Base Sepolia, one cron interval.
const GATE_MARGIN = 30n;
// The most often the gist is remade: each time reads every vector and runs k-means (~1 s of CPU at 30k records), so a
// repo that's published to every minute pays that once every 10 minutes, not every minute.
const CENTROIDS_EVERY = 10 * 60_000;
// ponytail: no daily cap; rows are embedded once, so only a flood of publishes could run past Workers AI's free
// allowance (~30k rows a day). Count rows per UTC day in meta when that's a risk.

/**
 * The index CONFIG.index names: "repos" (a row per repo: head and card, src/search/repos.js), else records (src/search/d1.js), gated
 * by `gate` (gatesOf(CONFIG)): with schemas or rules in CONFIG, it serves only records that passed them.
 */
export const indexOf = (env, fangorn, gate, perRun) => (env.CONFIG.index === "repos" ? d1Repos : d1Index)({ db: env.DB, fangorn, gate, perRun, open: env.SEALER?.open, gistOf });
const encode = (env, prompt) => async (texts) => {
    const out = [];
    for (let i = 0; i < texts.length; i += AI_BATCH)
        out.push(...(await env.AI.run(AI_MODEL, { text: texts.slice(i, i + AI_BATCH).map((t) => prompt + t) })).data.map((v) => matryoshka(v)));
    return out;
};
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": `content-type, authorization, mcp-protocol-version, ${PAYMENT_HEADERS.request}`, "access-control-allow-methods": "GET, POST", "access-control-expose-headers": PAYMENT_HEADERS.expose };
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
// A private app's gate (src/indexer/private.js): one per isolate, so its cache of whose a token is is shared.
const gatePrivate = privateGate();

/** The x402 network CONFIG.x402 defaults to: CONFIG.network's chain, as CAIP-2. */
const x402Network = (env) => `eip155:${networkOf(env).chain.id}`;

/** GET /api.json: what this deployment is and how to use it (docs/API.md, Manifest). `origin` is the API's own. */
export function manifest(config, { origin, gateway, name, paywall, fangorn = FANGORN }) {
    const repos = reposOf(config) ?? [], publish = Boolean(config.publishPerDay), mcp = `${origin}/mcp`;
    return {
        name, network: config.network ?? "baseSepolia", gateway, repos, types: config.types ?? {}, schema: config.schema ?? null, rules: listOf(config.rules), publish, mcp,
        ...(paywall && { x402: { facilitator: config.x402.facilitator ?? FACILITATOR, routes: priceList(paywall.routes) } }),
        ...(publish && { connect: `${fangorn}/#/connect?${new URLSearchParams({ app: origin, repos: repos.join(","), name, mcp, ...(config.grantPerDay && { perDay: String(config.grantPerDay) }) })}` }),
    };
}

/**
 * One cron run. `fangorn`, `step` (most blocks to fold) and `perRun` (most record changes to apply) are for tests; the
 * Worker passes none. An update with more than `perRun` changes is split over several runs (see `cursor` in src/search/d1.js).
 * `force` restitches without first asking the chain, by repo name, whether a followed repo moved: the caller already
 * knows one did (the pool's watcher saw it, src/pool/watcher.js), and that filtered log read can lag the one that saw it.
 * `atLeast` is the block it was seen at: an RPC whose head is short of it would restitch without the move, so until the
 * head reaches it `force` is set aside (the usual gate still runs) and the run returns `lagging`; the rest goes on.
 *
 * → { next, lagging }: `next` is when this index next has work without a repo moving: now() while a catch-up, a split
 * update, embedding or checking is left over, or while `lagging`; the time a held-back gist is due; else null. A cron
 * ignores both; the pool runs the app again at `next`, and keeps its wake while it lags (src/pool/app.js). A repos
 * index's cards and gists aren't counted: the pool doesn't run one.
 */
export async function update(env, log = console.log, { fangorn = fangornOf(env), step = FOLD_PER_RUN, perRun = CHANGES_PER_RUN, now = Date.now, force = false, atLeast = null } = {}) {
    const config = env.CONFIG, gate = await gatesOf(config), index = indexOf(env, fangorn, gate, perRun);
    const registry = fangorn.getRegistry(), head = await registry.clock();
    const lagging = force && atLeast != null && head < BigInt(atLeast);
    if (lagging) log(`waiting: the RPC is at block ${head}, woken for ${atLeast}`);
    // Where the gate starts: after the block the saved stitch is folded up to (saved in the same batch as its records),
    // or after the block an earlier run's gate found nothing up to (`checked`), whichever is later.
    const saved = await index.getMeta("stitch"), checked = await index.getMeta("checked");
    const marks = [saved?.t, checked].filter((v) => v != null).map(BigInt);
    const from = marks.length ? marks.reduce((a, b) => (a > b ? a : b)) : null;
    // Fold without asking: a new or reseeded database (nothing to start from), a catch-up that stopped a step short of
    // the head or an update split over runs (both save caughtUp: false), or a stitch of other patterns (the config
    // changed: the stitcher starts over).
    const behind = from == null || saved?.caughtUp === false || JSON.stringify(saved?.patterns) !== JSON.stringify(patternsOf(config));
    // The gate: restitching uploads a new stitch whenever ANY repo on the network moved, so first ask the chain,
    // filtered by repo name, whether one we follow did. (With publishers named, every run restitches.)
    const names = reposOf(config);
    // A prefix pattern (one ending in *, e.g. lb-*) can't be asked for by name: restitch every run then.
    let moved = (force && !lagging) || behind || config.publishers || !names || names.some((n) => n.endsWith("*"));
    for (const repo of moved ? [] : names)
        if ((await registry.log({ repo }, from + 1n, head)).length) { moved = true; break; }
    // A new index starts from CHECKPOINT's stitch (src/core/checkpoint.js), not the log's first block. Not a repos
    // index: with follow ["*"] it is what others start from.
    const seed = env.CHECKPOINT && config.index !== "repos" ? (patterns) => seedStitch(fangorn, patterns, env.CHECKPOINT) : undefined;
    if (moved) log(`root ${await stitcher(fangorn, config, { store: index.store, lens: index.lens, step, seed }).update()}`);
    // Nothing moved: the next gate starts GATE_MARGIN short of this head, in case the RPC's log lagged it.
    else if (head - GATE_MARGIN > from) await index.setMeta("checked", (head - GATE_MARGIN).toString());
    const cards = await index.cardsMissing?.();
    if (cards) log(`cards read ${cards}`);
    // A repos index lists each repo by what its app holds, too: the gist of the MCP server its card names.
    const gists = await index.gistsMissing?.();
    if (gists) log(`gists asked ${gists}`);
    let next = null;
    const due = (t) => { next = next == null ? t : Math.min(next, t); };
    // The gate, before embedding: a refused record is never embedded. `verdicts` versions the view along with the root.
    if (gate) {
        const checker = await checkerOf(config, env.VALIDATOR);
        const { checked, refused } = await index.checkMissing((r, c) => checker.check(r, { ...c, file: fileOf(fangorn, r) }), CHECK_PER_RUN);
        if (checked) { log(`checked ${checked}, refused ${refused}`); await index.setMeta("verdicts", Date.now()); }
        if (checked >= CHECK_PER_RUN) due(now()); // there may be more to check
    }
    // EMBED_CACHE (src/pool/embeds.js, set by src/pool/index.js): vectors other apps already made come from there, past the budget.
    // Rows indexed before the current embedText get their text made again (and their vector cleared), a page a run.
    const retexted = await index.retext?.();
    if (retexted) log(`retexted ${retexted}`);
    const cache = env.EMBED_CACHE?.({ model: AI_MODEL, prompt: DOCUMENT });
    const n = await index.embedMissing(encode(env, DOCUMENT), EMBED_PER_RUN, { cache, scan: EMBED_PER_RUN * 4 });
    if (n) log(`embedded ${n}${cache ? ` (cache: ${cache.hits} hits, ${cache.misses} misses)` : ""}`);
    if (cache && (cache.hits || cache.misses)) {
        const c = (await index.getMeta("embedCache")) ?? { hits: 0, misses: 0, written: 0 };
        await index.setMeta("embedCache", { hits: c.hits + cache.hits, misses: c.misses + cache.misses, written: c.written + cache.written });
    }
    const packed = await index.packVectors?.();
    if (packed) log(`vectors packed ${packed}`);
    // The gist, once this version's served records all have vectors (and no update is split over runs). Checked after
    // this run's embedding, so a repo that gets a record or two every run still gets one.
    const at = await index.getMeta("stitch"), version = at && `${at.root}:${(await index.getMeta("verdicts")) ?? ""}`;
    // A repos index has no unembedded(): a full embedding batch means there may be more.
    const cursor = await index.getMeta("cursor"), unembedded = index.unembedded ? await index.unembedded() : n >= EMBED_PER_RUN;
    if (at?.caughtUp === false || cursor || unembedded) due(now()); // a catch-up, a split update or embedding left over
    if (index.gist && version && !cursor) {
        const was = await index.getMeta("centroids"), held = (was?.computed ?? 0) + CENTROIDS_EVERY;
        if (was?.version !== version && !unembedded) {
            if (now() < held) due(held); // remade at most every CENTROIDS_EVERY: due then
            else {
                const gist = await index.gist({ seed: at.root });
                await index.setMeta("centroids", { version, root: at.root, computed: now(), ...gist });
                log(`gist ${gist.k} clusters over ${gist.records} records`);
            }
        }
    }
    // The view to Fangorn, once per root (and per batch of verdicts): `published` moves only when it landed, so a
    // failed run retries.
    // ponytail: a backfill under a new checker publishes once a run until it's through; skip while records are unchecked if that gas matters
    const s = at;
    if (config.publishView && !config.private && s && version !== await index.getMeta("published")) {
        const view = { root: s.root, stitch: s.stitch, gateway: networkOf(env).ipfsGateway, records: await index.rows(), ...(gate && { refused: await index.refused() }) };
        log(`view published: ${await publishView(fangorn, config.publishView, view)}`);
        await index.setMeta("published", version);
    }
    if (lagging) due(now());
    return { next, lagging };
}

/**
 * The Worker: { scheduled, fetch }. `name` and `instructions` (a string, or gateway → string) describe its MCP
 * server; `tools` are the app's MCP tools (see src/indexer/mcp.js), added to search, repos and get or replacing one.
 */
export function indexer({ name, instructions, tools = [] } = {}) {
    const worker = {
        async scheduled(_, env, ctx) { ctx.waitUntil(update(env)); },

        // With CONFIG.x402, each priced route is paid for before it's served (src/indexer/paywall.js); the rest stay free.
        // A private app serves its owner free (src/indexer/private.js). With CONFIG.x402 too it sells its reads: anyone else
        // gets a priced route once they've paid for it, opened as the owner would see it, and nothing that has no price
        // (the gist included: it's a preview of the content). MCP initialize and tools/list stay open, to see what's sold.
        async fetch(req, env) {
            const paywall = paywallFor(env, x402Network(env)), url = new URL(req.url);
            let refused = null; // a private app's answer to someone who isn't its owner, unless they pay
            if (env.CONFIG.private) {
                refused = await gatePrivate(req, env, fangornUrl(env));
                if (!refused) return worker.serve(req, env, { paywall });
                if (!paywall) return refused;
            }
            // The gist is a free preview: never charged, whatever a route pattern (GET /*, POST /mcp) would match.
            if (!paywall || req.method === "OPTIONS" || (url.pathname === "/centroids.json" && !refused)) return worker.serve(req, env, { paywall });
            if (url.pathname !== "/mcp" || req.method !== "POST") {
                if (refused && !paywall.priced(req)) return refused;
                return paywall.charge(req, () => worker.serve(req, env, { paywall }));
            }
            // MCP: one JSON-RPC message, priced by the tool it calls (/mcp/<tool>), else as /mcp.
            let msg;
            try { msg = await req.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } }, 400); }
            const tool = msg?.method === "tools/call" && typeof msg.params?.name === "string" ? msg.params.name : null;
            const paths = tool ? [`/mcp/${tool}`, "/mcp"] : ["/mcp"];
            // Anything but a tool call (initialize, tools/list) is charged only by a route for /mcp itself: x402's
            // pattern "/mcp/*" also matches "/mcp", which would put a price on connecting.
            if (!tool && !Array.isArray(msg) && !Object.keys(paywall.routes).some((k) => /^(POST|\*) \/mcp$/.test(k))) return worker.serve(req, env, { paywall, msg });
            if (refused && (Array.isArray(msg) || (tool && !paywall.priced(req, { paths })))) return refused;
            // The base gist tool too (not an app's own tool of that name: that's priced as the app says).
            if (!refused && tool === "gist" && !tools.some((t) => t.name === "gist")) return worker.serve(req, env, { paywall, msg });
            return paywall.charge(req, () => worker.serve(req, env, { paywall, msg }), { paths, body: msg });
        },

        /** The routes, unpaid. `msg` is /mcp's body when the paywall already read it. */
        async serve(req, env, { paywall, msg } = {}) {
            const gate = await gatesOf(env.CONFIG), url = new URL(req.url), index = indexOf(env, undefined, gate), gateway = networkOf(env).ipfsGateway;
            const config = env.CONFIG, appName = name ?? config.name ?? "westmarch", meta = { get: index.getMeta, set: index.setMeta };
            // The app's public base: its own origin, or the one a router in front gives (src/pool/index.js, for /apps/<name>/).
            const origin = req.headers.get(ORIGIN_HEADER) ?? url.origin;
            const info = () => manifest(config, { origin, gateway, name: appName, paywall, fangorn: fangornUrl(env) });
            if (url.pathname === "/api.json") return json(info());
            if (url.pathname === "/view.json") {
                const s = await index.getMeta("stitch");
                if (!s) return json({ error: "not indexed yet" }, 404);
                // The view only changes with the root: cached at the edge under it, so every row is read once per root per
                // Cloudflare location, and never stale. s-maxage is for that cache; browsers ask again each time.
                // Not cached while an update is split over runs: the rows change but the root doesn't.
                // ponytail: the Cache API is a no-op on *.workers.dev, so there every request still reads every row.
                const version = gate ? `&gate=${gate.all}&verdicts=${(await index.getMeta("verdicts")) ?? ""}` : "";
                const partway = Boolean(await index.getMeta("cursor"));
                const key = new Request(`${url.origin}/view.json?root=${s.root}${version}`), edge = globalThis.caches?.default, hit = !partway && await edge?.match(key);
                if (hit) return hit;
                const res = json({ root: s.root, stitch: s.stitch, gateway, records: await index.rows(), ...(gate && { refused: await index.refused() }) });
                if (partway) return res;
                res.headers.set("cache-control", "public, s-maxage=31536000, max-age=0");
                await edge?.put(key, res.clone()); // none inside a Durable Object (src/pool/index.js)
                return res;
            }
            if (url.pathname === "/centroids.json") {
                const c = await savedGist(index);
                return c ? json(c) : json({ error: "no gist yet: it's made once every record has a vector, within a few minutes of indexing" }, 404);
            }
            if (url.pathname === "/mcp") {
                if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
                if (req.method !== "POST") return new Response("POST JSON-RPC here (MCP streamable HTTP)", { status: 405, headers: { allow: "POST" } });
                if (msg === undefined)
                    try { msg = await req.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } }, 400); }
                if (Array.isArray(msg)) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "one message per request" } }, 400);
                const fangorn = fangornOf(env), repos = config.index === "repos", told = instructions ?? config.instructions ?? (repos ? REPOS_INSTRUCTIONS : undefined);
                const answer = await mcpCall({
                    index, fangorn, gateway, env, origin, sealer: env.SEALER,
                    auth: req.headers.get("authorization")?.match(/^Bearer\s+(\S+)/i)?.[1],
                    forwarded: req.headers.has(FORWARDED),
                    query: async (q) => (await encode(env, QUERY)([q]))[0],
                    name: appName,
                    instructions: typeof told === "function" ? told(gateway) : told?.replaceAll("{gateway}", gateway),
                    types: config.types, repos,
                    ...(config.publishPerDay && { publish: (token, body) => publish({ fangorn, config, meta, check: checkOf(env), base: fangornUrl(env), sealer: env.SEALER }, token, body), connect: info().connect }),
                    tools,
                }, msg);
                if (!answer) return new Response(null, { status: 202, headers: { "access-control-allow-origin": "*" } });
                // A failed call (a JSON-RPC error, or a tool's isError) still answers 200, as MCP does, but isn't charged.
                const res = json(answer);
                if (answer.error || answer.result?.isError) res.headers.set(NO_CHARGE, "1");
                return res;
            }
            if (url.pathname === "/publish") {
                if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
                if (req.method !== "POST") return json({ error: "POST { repo, record }, { repo, records }, or { commits }" }, 405);
                const token = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)/i)?.[1];
                if (!token) return json({ error: "a fangorn.network grant token is the bearer" }, 401);
                const body = await req.json().catch(() => null);
                const fangorn = fangornOf(env);
                try { return json(await publish({ fangorn, config, meta, check: checkOf(env), base: fangornUrl(env), sealer: env.SEALER }, token, body ?? {})); }
                catch (e) { return json({ error: e.message }, e.status ?? 502); }
            }
            if (url.pathname === "/repos" && index.find) {
                const q = url.searchParams.get("q")?.trim(), k = Math.min(Math.max(Number(url.searchParams.get("k")) || 20, 1), 100);
                const repos = await index.find({ q: q ? (await encode(env, QUERY)([q]))[0] : null, publisher: url.searchParams.get("publisher") || undefined, k });
                return json({ stitch: (await index.getMeta("stitch"))?.stitch ?? null, repos });
            }
            // GET /records/… and /file/… (src/indexer/reads.js): one record, or its file, from a repo the app follows.
            const read = await serveRead(req, { fangorn: fangornOf(env), gateway, index, sealer: env.SEALER, follows: stitchFilter(patternsOf(config)), json });
            if (read) return read;
            if (url.pathname === "/search") {
                const q = url.searchParams.get("q")?.trim();
                if (!q) return json([]);
                const query = async (text) => (await encode(env, QUERY)([text]))[0];
                const args = { query: q };
                for (const key of ["k", "type", "mode", "keywords"])
                    if (url.searchParams.has(key)) args[key] = url.searchParams.get(key);
                return json(await BASE.search.run(args, { index, query }));
            }
            return env.ASSETS ? env.ASSETS.fetch(req) : new Response("not found", { status: 404 });
        },
    };
    return worker;
}

/** A paywall's routes as the manifest lists them: "METHOD /path" → { price, network, payTo, description? }. */
const priceList = (routes) => Object.fromEntries(Object.entries(routes).map(([k, r]) =>
    [k, { price: r.accepts.price, network: r.accepts.network, payTo: r.accepts.payTo, ...(r.description && { description: r.description }) }]));

/** /publish's check: the app's checker (src/core/validate.js), built on first use, or null when it checks nothing. */
const checkOf = (env) => async (record, ctx) => (await checkerOf(env.CONFIG, env.VALIDATOR))?.check(record, ctx) ?? null;

export default indexer();
