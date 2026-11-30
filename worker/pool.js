// The pool: many apps in one Worker, each app one Durable Object (`App`) with its own SQLite index. The alternative
// to worker/deploy.sh's Worker + D1 + cron per app: adding an app is a write, not a deploy, and an idle app costs
// only its storage.
//
// Each App runs worker/index.js unchanged: its `update` on an alarm (every RUN_EVERY ms) instead of a cron, and its
// `fetch` for the app's routes (/api.json, /view.json, /search, /mcp, /publish), over its own SQLite through a
// D1-shaped wrapper (worker/sql.js). Its config and gas key live in its storage; worker/tenant.js checks the one and
// seals the other. Vectors any app already made come from one shared cache (`Embeds`, worker/embeds.js).
//
//   <name>.<POOL_ZONE>/…              the app's routes, on its own Custom Domain (worker/domains.js)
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
//   GET    /_pool/health              → { ok, commit, env, fangorn }: no auth (BUILD_COMMIT and ENVIRONMENT vars)
//   GET    /_pool/routes?publisher=&repo=  → { routes }: the apps, pooled or dedicated, that take a publish into that
//                                     publisher's repo (they follow it and publish)
// /_pool/* takes `Authorization: Bearer <ADMIN_TOKEN>`. With `x-westmarch-owner: 0x…` as well (a front end acting for a
// person, worker/control.js), /_pool/apps is only that owner's apps: a new one is theirs, and APPS_PER_OWNER caps them.
// PUT …?hostname=none makes no hostname (an app reached only through a front end).
//
// Gas: an app that publishes (publishPerDay or publishView) has its wallet topped up from FUNDER_KEY (Base Sepolia) or
// FUNDER_KEY_BASE (Base) when it's made, and on its runs at most every GAS_EVERY ms, when under GAS_MIN ether.
//
// Bindings: APPS (class App), DIRECTORY (class Directory), EMBEDS (class Embeds; optional), AI. Secrets ADMIN_TOKEN,
// MASTER_KEY (32 bytes, hex: seals each app's gas key), CF_API_TOKEN (optional: hostnames), FUNDER_KEY and
// FUNDER_KEY_BASE (optional: gas). Vars POOL_ZONE, POOL_SERVICE, CF_ACCOUNT_ID, and optionally FANGORN_URL (the fangorn.network apps call for grants and
// signatures; default production), DEPLOYMENT (JSON: another deployment of the network, e.g. a local sandbox chain;
// worker/index.js deployedNetwork), BUILD_COMMIT and ENVIRONMENT (reported by /_pool/health), APPS_PER_OWNER (3),
// GAS_MIN, GAS_TOPUP (ether) and GAS_EVERY (ms). See worker/pool.wrangler.example.json.
//
// Only handlers and classes may be exported here (the runtime reads every export as an entrypoint): helpers live in
// worker/tenant.js.

import { DurableObject } from "cloudflare:workers";
import { indexer, update } from "./index.js";
import { SCHEMA } from "../src/d1.js";
import { d1OfSql } from "./sql.js";
import { embedCache } from "./embeds.js";
import { domains, domainsOn } from "./domains.js";
import { appEnv, configOf, newKey, openKey, routeOf, NAME, RESERVED, RUN_EVERY } from "./tenant.js";
import { gasStation, metaOf, ownerOf, publishes, takes } from "./control.js";

const GAS_EVERY = 15 * 60_000;

export { Embeds } from "./embeds.js";

const routes = indexer();
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
const embedsOf = (env) => env.EMBEDS?.get(env.EMBEDS.idFromName("embeds"));

/** One app: its config, sealed gas key and index, its routes, and its update on an alarm. */
export class App extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.db = d1OfSql(ctx.storage);
        /** For tests: options worker/index.js's update takes (a fangorn client, step sizes). */
        this.runOpts = undefined;
        ctx.blockConcurrencyWhile(async () => { ctx.storage.sql.exec(SCHEMA); });
    }

    /** The env index.js runs this app with, or null when it isn't configured. */
    async appEnv() {
        const [config, sealed] = await Promise.all([this.ctx.storage.get("config"), this.ctx.storage.get("key")]);
        if (!config) return null;
        const store = embedsOf(this.env);
        return appEnv(this.env, { config, db: this.db, key: await openKey(this.env.MASTER_KEY, sealed), embedCache: store && ((o) => embedCache(store, o)) });
    }

    /** Create or update. A new app gets a gas key and its first run now; a changed config re-indexes on the next run. */
    async configure(name, input) {
        const config = configOf(name, input);
        this.ctx.storage.sql.exec(SCHEMA); // again after a remove: deleteAll drops the tables
        if (!(await this.ctx.storage.get("key"))) {
            const { address, sealed } = await newKey(this.env.MASTER_KEY);
            await this.ctx.storage.put({ key: sealed, address });
        }
        await this.ctx.storage.put({ name, config });
        if (!(await this.ctx.storage.get("paused")) && (await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now());
        return this.status();
    }

    /** Tops up its gas wallet if it publishes and it's low (worker/control.js). Never throws: the outcome is kept. */
    async fund() {
        const [config, address] = await Promise.all([this.ctx.storage.get("config"), this.ctx.storage.get("address")]);
        if (!config || !publishes(config)) return null;
        let gas;
        try { gas = await gasStation(this.env, this.env.GAS_CLIENTS) /* GAS_CLIENTS: tests only */.topUp(address, config.network); }
        catch (e) { gas = { error: String(e?.message ?? e) }; }
        await this.ctx.storage.put("gas", { ...gas, at: Date.now() });
        return gas;
    }

    /** Runs now, unless paused. */
    async run() {
        if (!(await this.ctx.storage.get("config"))) return null;
        if (!(await this.ctx.storage.get("paused"))) await this.ctx.storage.setAlarm(Date.now());
        return this.status();
    }

    async setHostname(hostname) { hostname ? await this.ctx.storage.put("hostname", hostname) : await this.ctx.storage.delete("hostname"); }

    /** Stops its runs. It keeps serving what it has. */
    async pause() {
        if (!(await this.ctx.storage.get("config"))) return null;
        await this.ctx.storage.put("paused", true);
        await this.ctx.storage.deleteAlarm();
        return this.status();
    }

    /** Runs again now, from the saved stitch. */
    async resume() {
        if (!(await this.ctx.storage.get("config"))) return null;
        await this.ctx.storage.delete("paused");
        await this.ctx.storage.setAlarm(Date.now());
        return this.status();
    }

    async status() {
        const s = await this.ctx.storage.get(["name", "config", "address", "hostname", "paused", "lastRun", "lastError", "gas"]);
        if (!s.get("config")) return null;
        const one = (q) => this.ctx.storage.sql.exec(q).toArray()[0];
        const meta = (k) => JSON.parse(one(`SELECT v FROM meta WHERE k = '${k}'`)?.v ?? "null");
        const stitch = meta("stitch"), alarm = await this.ctx.storage.getAlarm();
        return {
            name: s.get("name"), config: s.get("config"), wallet: s.get("address"), hostname: s.get("hostname") ?? null,
            paused: Boolean(s.get("paused")), nextRun: alarm ? new Date(alarm).toISOString() : null,
            stitch: stitch && { root: stitch.root ?? null, block: stitch.t, caughtUp: stitch.caughtUp !== false },
            records: one("SELECT count(*) AS n FROM records").n, embedded: one("SELECT count(*) AS n FROM records WHERE vec IS NOT NULL").n,
            embedCache: meta("embedCache"),
            lastRun: s.get("lastRun") ?? null, lastError: s.get("lastError") ?? null,
            gas: s.get("gas") ? { ...s.get("gas"), at: new Date(s.get("gas").at).toISOString() } : null,
        };
    }

    /** Gone: alarm, config, key and index. Its gas wallet's key goes with it, so drain the wallet first. */
    async remove() {
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
    }

    async fetch(req) {
        const env = await this.appEnv();
        return env ? routes.fetch(req, env) : json({ error: "no such app" }, 404);
    }

    /** One run of the app's update, then the next alarm. A removed or paused app stops here. */
    async alarm() {
        const env = await this.appEnv();
        if (!env || (await this.ctx.storage.get("paused"))) return;
        const name = await this.ctx.storage.get("name");
        try {
            await update(env, (m) => console.log(`${name}: ${m}`), this.runOpts);
            await this.ctx.storage.put("lastRun", new Date().toISOString());
            await this.ctx.storage.delete("lastError");
            const gas = await this.ctx.storage.get("gas");
            if (Date.now() - (gas?.at ?? 0) > (Number(this.env.GAS_EVERY) || GAS_EVERY)) await this.fund();
        } catch (e) {
            console.error(`${name}: ${e?.stack ?? e}`);
            await this.ctx.storage.put({ lastRun: new Date().toISOString(), lastError: String(e?.message ?? e) });
        } finally {
            // not if it was removed or paused while this run was out
            if ((await this.ctx.storage.get("config")) && !(await this.ctx.storage.get("paused"))) await this.ctx.storage.setAlarm(Date.now() + RUN_EVERY);
        }
    }
}

/**
 * The apps in the pool (Durable Objects can't be listed, so this keeps the list), and the Workers of their own listed
 * with it: each one's owner and what routing a publish needs (worker/control.js metaOf), so no app wakes to be found.
 */
export class Directory extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, created TEXT NOT NULL)");
        const cols = new Set(ctx.storage.sql.exec("PRAGMA table_info(apps)").toArray().map((c) => c.name));
        for (const [c, type] of [["owner", "TEXT"], ["runtime", "TEXT NOT NULL DEFAULT 'pool'"], ["url", "TEXT"], ["meta", "TEXT"], ["paused", "INTEGER NOT NULL DEFAULT 0"]])
            if (!cols.has(c)) ctx.storage.sql.exec(`ALTER TABLE apps ADD COLUMN ${c} ${type}`);
    }
    /** Adds or updates `name`. Fields left out keep their value; `owner` is kept once set unless given. */
    async add(name, { owner, runtime, url, meta, paused } = {}) {
        this.ctx.storage.sql.exec(`INSERT INTO apps (name, created, owner, runtime, url, meta, paused) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET owner = coalesce(excluded.owner, owner), runtime = excluded.runtime,
              url = coalesce(excluded.url, url), meta = coalesce(excluded.meta, meta), paused = excluded.paused`,
            name, new Date().toISOString(), owner ?? null, runtime ?? "pool", url ?? null, meta ? JSON.stringify(meta) : null, paused ? 1 : 0);
    }
    async remove(name) { this.ctx.storage.sql.exec("DELETE FROM apps WHERE name = ?", name); }
    async get(name) { return this.list().then((all) => all.find((a) => a.name === name) ?? null); }
    /** Every entry, or only `owner`'s. */
    async list({ owner } = {}) {
        return this.ctx.storage.sql.exec("SELECT name, created, owner, runtime, url, meta, paused FROM apps ORDER BY name").toArray()
            .map((r) => ({ ...r, meta: r.meta ? JSON.parse(r.meta) : null, paused: Boolean(r.paused) }))
            .filter((r) => !owner || r.owner === owner);
    }
    /** The entries that take a publish into `publisher`'s `repo`: following it, publishing, not paused. */
    async routes(publisher, repo) { return (await this.list()).filter((r) => !r.paused && takes(r.meta, publisher, repo)); }
}

const authorized = (req, env) => {
    const got = new TextEncoder().encode(req.headers.get("authorization") ?? ""), want = new TextEncoder().encode(`Bearer ${env.ADMIN_TOKEN}`);
    return Boolean(env.ADMIN_TOKEN) && got.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(got, want);
};

/** The fleet (or one owner's part of it): each pooled app's status without its config, listed Workers, the cache's size. */
async function fleet(env, directory, owner) {
    const apps = await Promise.all((await directory.list({ owner })).map(async ({ name, created, owner, runtime, url, meta }) => {
        if (runtime === "dedicated") return { name, created, owner, runtime, url, ...meta };
        const s = await env.APPS.get(env.APPS.idFromName(name)).status();
        if (!s) return { name, created, owner, missing: true };
        const { config, ...rest } = s;
        return { ...rest, created, owner, runtime, follow: config.follow ?? config.repos };
    }));
    return { apps, ...(!owner && { embedCache: (await embedsOf(env)?.stats()) ?? null }) };
}

const badName = (name) => !NAME.test(name) || RESERVED.has(name);
const nameError = (name) => json({ error: `app name "${name}": lowercase letters, digits and dashes, not reserved` }, 400);

async function admin(req, env, name, action, { cf = domainsOn(env) && domains(env) } = {}) {
    if (!authorized(req, env)) return json({ error: "Authorization: Bearer <ADMIN_TOKEN>" }, 401);
    let owner;
    try { owner = ownerOf(req); } catch (e) { return json({ error: e.message }, e.status); }
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
    if (!name) return req.method === "GET" ? json(await fleet(env, directory, owner)) : json({ error: "GET" }, 405);
    if (badName(name)) return nameError(name);
    const app = env.APPS.get(env.APPS.idFromName(name)), entry = await directory.get(name);
    // Another owner's app (or an operator's) is, to an owner, no app at all.
    const theirs = !owner || !entry || entry.owner === owner;
    const found = (s) => (s && theirs ? json({ ...s, owner: entry?.owner ?? owner ?? null }) : json({ error: "no such app" }, 404));
    if (entry?.runtime === "dedicated") return json({ error: `${name} is a Worker of its own: /_pool/dedicated/${name}` }, 409);
    if (!theirs) return found(null);
    if (action) {
        if (req.method !== "POST") return json({ error: "POST" }, 405);
        const s = await app[action]();
        if (s && action !== "run") await directory.add(name, { paused: s.paused });
        return found(s);
    }
    if (req.method === "GET") return found(await app.status());
    if (req.method === "DELETE") {
        if (!entry && !(await app.status())) return found(null);
        if (cf) await cf.remove(name);
        await app.remove();
        await directory.remove(name);
        return json({ removed: name });
    }
    if (req.method !== "PUT") return json({ error: "GET, PUT or DELETE" }, 405);
    const input = await req.json().catch(() => undefined);
    const isNew = !(await app.status());
    if (isNew && owner) {
        const cap = Number(env.APPS_PER_OWNER) || 3;
        if ((await directory.list({ owner })).length >= cap) return json({ error: `${cap} apps per owner: remove one first` }, 409);
    }
    let status;
    try { status = await app.configure(name, input); }
    catch (e) { return json({ error: String(e?.message ?? e) }, 400); }
    // Its hostname: on failure the app still runs, by path, and the error says why.
    if (cf && !status.hostname && new URL(req.url).searchParams.get("hostname") !== "none") {
        try { await app.setHostname(await cf.ensure(name)); status = await app.status(); }
        catch (e) { status = { ...status, hostnameError: String(e?.message ?? e) }; }
    }
    if (isNew) { const gas = await app.fund(); if (gas) status = { ...status, gas }; }
    await directory.add(name, { owner: isNew ? owner : undefined, runtime: "pool", url: status.hostname ? `https://${status.hostname}` : null, meta: metaOf(status.config), paused: status.paused });
    return json({ ...status, owner: entry?.owner ?? owner ?? null });
}

/** A Worker of its own, listed so routes find it: PUT { url, follow | repos (+ publishers), network?, publishPerDay? }. */
async function dedicated(req, env, name) {
    if (!authorized(req, env)) return json({ error: "Authorization: Bearer <ADMIN_TOKEN>" }, 401);
    if (badName(name)) return nameError(name);
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")), entry = await directory.get(name);
    if (entry && entry.runtime !== "dedicated") return json({ error: `${name} is in the pool` }, 409);
    if (req.method === "GET") return entry ? json(entry) : json({ error: "no such app" }, 404);
    if (req.method === "DELETE") { await directory.remove(name); return json({ removed: name }); }
    if (req.method !== "PUT") return json({ error: "GET, PUT or DELETE" }, 405);
    const input = await req.json().catch(() => ({}));
    let url;
    try { url = new URL(input.url); if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(); }
    catch { return json({ error: "url: the Worker's https origin" }, 400); }
    const follow = input.follow ?? input.repos;
    if (!Array.isArray(follow) || !follow.length) return json({ error: "follow (publisher/repo patterns) or repos (names), a non-empty list" }, 400);
    let owner;
    try { owner = input.owner ? ownerOf(new Request("https://x", { headers: { "x-westmarch-owner": input.owner } })) : undefined; }
    catch (e) { return json({ error: `owner: ${e.message}` }, 400); }
    await directory.add(name, { owner, runtime: "dedicated", url: url.origin, meta: metaOf(input) });
    return json(await directory.get(name));
}

/** GET /_pool/routes?publisher=&repo= → { routes: [{ name, runtime, url, path, network, publishPerDay, owner }] } */
async function publishRoutes(req, env) {
    if (!authorized(req, env)) return json({ error: "Authorization: Bearer <ADMIN_TOKEN>" }, 401);
    const u = new URL(req.url), publisher = u.searchParams.get("publisher") ?? "", repo = u.searchParams.get("repo") ?? "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(publisher) || !repo) return json({ error: "publisher (0x address) and repo" }, 400);
    const found = await env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")).routes(publisher, repo);
    return json({ routes: found.map((r) => ({
        name: r.name, runtime: r.runtime, url: r.url, ...(r.runtime === "pool" && { path: `/apps/${r.name}` }),
        network: r.meta.network, publishPerDay: r.meta.publishPerDay, owner: r.owner,
    })) });
}

export default {
    async fetch(req, env, ctx, opts) {
        const url = new URL(req.url), m = url.pathname.match(/^\/_pool\/apps(?:\/([^/]*))?(?:\/(pause|resume|run))?\/?$/);
        if (m) return admin(req, env, m[1], m[2], opts);
        const d = url.pathname.match(/^\/_pool\/dedicated\/([^/]+)\/?$/);
        if (d) return dedicated(req, env, d[1]);
        if (url.pathname === "/_pool/routes") return publishRoutes(req, env);
        // Public: what's deployed, for an environment's verify step. No app names, nothing secret.
        if (url.pathname === "/_pool/health") return json({ ok: true, service: "westmarch-pool", commit: env.BUILD_COMMIT ?? null, env: env.ENVIRONMENT ?? null, fangorn: env.FANGORN_URL ?? null });
        const route = routeOf(req, env.POOL_ZONE);
        if (!route) return json({ error: `no app here: <name>.${env.POOL_ZONE ?? "<POOL_ZONE>"} or /apps/<name>/` }, 404);
        return env.APPS.get(env.APPS.idFromName(route.name)).fetch(route.req);
    },
};
