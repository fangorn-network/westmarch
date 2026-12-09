// The pool: many apps in one Worker, each app one Durable Object (`App`) with its own SQLite index. The alternative
// to deploy/deploy.sh's Worker + D1 + cron per app: adding an app is a write, not a deploy, and an idle app costs
// only its storage.
//
// Each App runs src/indexer/index.js unchanged: its `update` on an alarm (every RUN_EVERY ms, or only when woken with
// WATCH=shared: src/pool/watcher.js, one chain watcher per network) instead of a cron, and its
// `fetch` for the app's routes (/api.json, /view.json, /search, /mcp, /publish), over its own SQLite through a
// D1-shaped wrapper (src/pool/sql.js). Its config and gas key live in its storage; src/pool/tenant.js checks the one and
// seals the other. Vectors any app already made come from one shared cache (`Embeds`, src/pool/embeds.js).
//
//   <name>.<POOL_ZONE>/…              the app's routes, on its own Custom Domain (src/pool/domains.js)
//   /apps/<name>/…                    the same, by path, on any hostname the pool answers
//   GET    /_pool/apps                every app with its status, and the cache's
//   PUT    /_pool/apps/<name>         { …config } → create or update the app (and its hostname); its status, with
//                                     the gas wallet to fund if it publishes
//   GET    /_pool/apps/<name>         its status: config, wallet, hostname, paused, stitch, records, cache, last run
//   POST   /_pool/apps/<name>/pause   stop its runs; it keeps serving what it has
//   POST   /_pool/apps/<name>/resume  run again, from where it stopped
//   POST   /_pool/apps/<name>/run     run now (after a publish, so it's indexed in seconds, not on the next alarm)
//   DELETE /_pool/apps/<name>         remove it: hostname, alarm, index and key gone (drain the wallet first)
//   PUT    /_pool/dedicated/<name>    { url, follow | repos, network?, publishPerDay? } → list a Worker of its own here,
//   DELETE /_pool/dedicated/<name>    so routes find it too (the pool doesn't run it)
//   GET    /_pool/watch               → { mode, watchers }: how apps learn about the chain (WATCH), each network's
//   POST   /_pool/watch               watcher (block read up to, last run, apps woken); POST starts them first
//   GET    /_pool/health              → { ok, commit, env, fangorn, watch }: no auth (BUILD_COMMIT and ENVIRONMENT vars)
//   GET    /_pool/routes?publisher=&repo=  → { routes }: the apps, pooled or dedicated, that take a publish into that
//                                     publisher's repo (they follow it and publish)
// /_pool/* takes `Authorization: Bearer <ADMIN_TOKEN>`. With `x-westmarch-owner: 0x…` as well (a front end acting for a
// person, src/pool/control.js), /_pool/apps is only that owner's apps: a new one is theirs, and APPS_PER_OWNER caps them.
// PUT …?hostname=none makes no hostname (an app reached only through a front end).
//
// Gas: an app that publishes (publishPerDay or publishView) has its wallet topped up from FUNDER_KEY (Base Sepolia) or
// FUNDER_KEY_BASE (Base) when it's made, and on its runs at most every GAS_EVERY ms, when under GAS_MIN ether.
//
// Bindings: APPS (class App), DIRECTORY (class Directory), EMBEDS (class Embeds; optional), WATCHERS (class Watcher;
// optional: without it apps poll), AI. Secrets ADMIN_TOKEN,
// MASTER_KEY (32 bytes, hex: seals each app's gas key), CF_API_TOKEN (optional: hostnames), FUNDER_KEY and
// FUNDER_KEY_BASE (optional: gas). Vars POOL_ZONE, POOL_SERVICE, CF_ACCOUNT_ID, and optionally FANGORN_URL (the fangorn.network apps call for grants and
// signatures; default production), DEPLOYMENT (JSON: another deployment of the network, e.g. a local sandbox chain;
// src/indexer/index.js deployedNetwork), CHECKPOINT (a registry's /repos URL on the same network, e.g.
// https://registry-sepolia.fangorn.network/repos: a new app's index starts from its stitch, src/core/checkpoint.js; set
// it, or new apps need an RPC that serves the whole update log), BUILD_COMMIT and ENVIRONMENT (reported by /_pool/health), APPS_PER_OWNER (3),
// GAS_MIN, GAS_TOPUP (ether) and GAS_EVERY (ms), WATCH (poll | shadow | shared: src/pool/watcher.js) and
// BACKSTOP_EVERY (ms). See deploy/pool.wrangler.example.json.
//
// Only handlers and classes may be exported here (the runtime reads every export as an entrypoint): helpers live in
// src/pool/tenant.js.

import { routeOf } from "./tenant.js";
import { admin, dedicated, publishRoutes, watch } from "./admin.js";
import { watchMode } from "./watcher.js";

export { App } from "./app.js";
export { Directory } from "./directory.js";
export { Embeds } from "./embeds.js";
export { Watcher } from "./watcher.js";

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });

export default {
    async fetch(req, env, ctx, opts) {
        const url = new URL(req.url), m = url.pathname.match(/^\/_pool\/apps(?:\/([^/]*))?(?:\/(pause|resume|run))?\/?$/);
        if (m) return admin(req, env, m[1], m[2], opts);
        const d = url.pathname.match(/^\/_pool\/dedicated\/([^/]+)\/?$/);
        if (d) return dedicated(req, env, d[1]);
        if (url.pathname === "/_pool/routes") return publishRoutes(req, env);
        if (url.pathname === "/_pool/watch") return watch(req, env);
        // Public: what's deployed, for an environment's verify step. No app names, nothing secret.
        if (url.pathname === "/_pool/health") return json({ ok: true, service: "westmarch-pool", commit: env.BUILD_COMMIT ?? null, env: env.ENVIRONMENT ?? null, fangorn: env.FANGORN_URL ?? null, watch: watchMode(env) });
        const route = routeOf(req, env.POOL_ZONE);
        if (!route) return json({ error: `no app here: <name>.${env.POOL_ZONE ?? "<POOL_ZONE>"} or /apps/<name>/` }, 404);
        return env.APPS.get(env.APPS.idFromName(route.name)).fetch(route.req);
    },
};
