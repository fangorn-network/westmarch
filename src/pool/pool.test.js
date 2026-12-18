import { test, expect } from "vitest";
import { memoryNetwork, MemRegistry } from "@fangorn-network/sdk/lib/test/testbed.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { timingSafeEqual } from "node:crypto";
import pool, { App, Directory, Embeds, Watcher } from "./index.js";
import { BACKSTOP_EVERY } from "./app.js";
import { sharedRegistry } from "./log.js";
import { RUN_EVERY } from "./tenant.js";
import { configOf, newKey, openKey, routeOf, repoKeys } from "./tenant.js";
import { sealer, isSealed } from "../core/seal.js";
import { wrapLegacy } from "../core/wrap.js";
import { BASE } from "../indexer/mcp.js";
import { domains } from "./domains.js";
import { d1Index, SCHEMA } from "../search/d1.js";
import { d1Shim, fakeEmbedder } from "../testing/fakes.js";
import { stitcher } from "../core/stitcher.js";

// The pool on the in-memory network, with a stand-in for a Durable Object's storage over node:sqlite: the same calls
// (sql.exec → cursor, the key-value API, alarms, transactionSync), BLOBs as ArrayBuffers as the runtime gives them.

crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(a, b); // Workers-only, used by the admin auth

const MASTER_KEY = "11".repeat(32), ADMIN_TOKEN = "let-me-in";
/** Workers AI that embeds by text length, counting the texts it was asked for. */
const fakeAI = () => {
    const ai = { texts: 0, run: async (_, { text }) => { ai.texts += text.length; return { data: text.map((t) => Array.from({ length: 768 }, (_, i) => ((t.length + i) % 7) / 7)) }; } };
    return ai;
};

async function doStorage() {
    const { DatabaseSync } = await import("node:sqlite");
    let db = new DatabaseSync(":memory:"), kv = new Map(), alarm = null;
    const arg = (v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v);
    const out = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? v.slice().buffer : v]));
    const sql = {
        exec(query, ...args) {
            // Several statements (a schema) run whole; node:sqlite prepares only one.
            if (!args.length && /;\s*\S/.test(query.trim().replace(/;$/, ""))) { db.exec(query); return { toArray: () => [] }; }
            // Like the runtime's cursor, it reports rows read and written (here: rows returned, rows changed).
            const st = db.prepare(query);
            let rowsWritten = 0;
            const rows = st.columns().length ? st.all(...args.map(arg)).map(out) : (rowsWritten = Number(st.run(...args.map(arg)).changes), []);
            return { toArray: () => rows, rowsRead: rows.length, rowsWritten };
        },
    };
    return {
        sql,
        transactionSync(fn) {
            db.exec("BEGIN");
            try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
        },
        async get(k) { return Array.isArray(k) ? new Map(k.filter((x) => kv.has(x)).map((x) => [x, structuredClone(kv.get(x))])) : structuredClone(kv.get(k)); },
        async put(k, v) { for (const [a, b] of typeof k === "string" ? [[k, v]] : Object.entries(k)) kv.set(a, structuredClone(b)); },
        async delete(k) { for (const x of Array.isArray(k) ? k : [k]) kv.delete(x); },
        async list({ prefix = "" } = {}) { return new Map([...kv].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])); },
        async deleteAll() { kv = new Map(); db = new DatabaseSync(":memory:"); },
        async getAlarm() { return alarm; },
        async setAlarm(t) { alarm = t; },
        async deleteAlarm() { alarm = null; },
    };
}

/** A Durable Object namespace of `Class`, one instance per name; calls go through structuredClone, as RPC does. */
function namespace(Class, env) {
    const live = new Map();
    return {
        idFromName: (n) => n,
        get(id) {
            if (!live.has(id)) live.set(id, (async () => {
                const storage = await doStorage(), o = new Class({ storage, blockConcurrencyWhile: (fn) => fn() }, env);
                // As in the runtime, a running alarm handler sees no alarm until something sets one.
                if (o.alarm) { const alarm = o.alarm.bind(o); o.alarm = async () => { await storage.deleteAlarm(); return alarm(); }; }
                return o;
            })());
            return new Proxy({}, {
                get: (_, m) => async (...a) => {
                    const o = await live.get(id);
                    return m === "fetch" ? o.fetch(...a) : structuredClone(await o[m](...a.map((x) => structuredClone(x))));
                },
            });
        },
        instance: (n) => live.get(n),
    };
}

function poolEnv({ cache = true } = {}) {
    const env = { AI: fakeAI(), MASTER_KEY, ADMIN_TOKEN, POOL_ZONE: "pool.test" };
    env.APPS = namespace(App, env);
    env.DIRECTORY = namespace(Directory, env);
    if (cache) env.EMBEDS = namespace(Embeds, env);
    env.WATCHERS = namespace(Watcher, env);
    return env;
}
const call = (env, method, path, body, token = ADMIN_TOKEN, opts) => pool.fetch(new Request(`https://pool.workers.dev${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }),
}), env, undefined, opts);
const get = async (env, url) => (await pool.fetch(new Request(url), env)).json();
const status = async (env, name) => (await call(env, "GET", `/_pool/apps/${name}`)).json();

test("configOf takes what the pool runs and says why it won't take the rest", () => {
    expect(configOf("shop", { repos: ["shop"] })).toEqual({ repos: ["shop"], name: "shop", network: "baseSepolia" });
    expect(configOf("shop", { follow: ["0xabc/shop"], name: "Shop", schema: { type: "object" } })).toMatchObject({ name: "Shop" });
    expect(() => configOf("Shop!", { repos: ["shop"] })).toThrow(/app name/);
    expect(() => configOf("registry-sepolia", { repos: ["shop"] })).toThrow(/reserved/);
    expect(() => configOf("shop", {})).toThrow(/follow/);
    expect(() => configOf("shop", { follow: ["*"] })).toThrow(/registry/);
    expect(() => configOf("shop", { repos: ["shop"], rules: [{ check: "0xabc/checks/glb" }] })).toThrow(/rules/);
    expect(() => configOf("shop", { repos: ["shop"], types: { t: { rules: ["x"] } } })).toThrow(/rules/);
    expect(() => configOf("shop", { repos: ["shop"], index: "repos" })).toThrow(/index/);
    expect(() => configOf("shop", { repos: ["shop"], schema: "schemas/x.json" })).toThrow(/inline/);
    expect(() => configOf("shop", { repos: ["shop"], network: "moon" })).toThrow(/network/);
});

test("an app's gas key is wrapped for that app under the master key, and opens to the address it was made for", async () => {
    const { address, sealed } = await newKey(MASTER_KEY, "shop");
    expect(sealed).not.toMatch(/0x[0-9a-f]{64}/);
    expect(sealed.startsWith("v1.")).toBe(true);
    const opened = await openKey(MASTER_KEY, "shop", sealed);
    expect(privateKeyToAccount(opened.key).address).toBe(address);
    expect(opened.rewrapped).toBeNull();
    await expect(openKey("22".repeat(32), "shop", sealed)).rejects.toThrow();
    await expect(openKey(MASTER_KEY, "another-app", sealed)).rejects.toThrow(); // another app's storage can't use it
    await expect(newKey("short", "shop")).rejects.toThrow(/MASTER_KEY/);
});

test("a gas key wrapped before v1 still opens, and comes back wrapped again as v1 to store", async () => {
    const key = generatePrivateKey(), legacy = await wrapLegacy(MASTER_KEY, new TextEncoder().encode(key));
    const { key: opened, rewrapped } = await openKey(MASTER_KEY, "shop", legacy);
    expect(opened).toBe(key);
    expect(rewrapped.startsWith("v1.")).toBe(true);
    expect((await openKey(MASTER_KEY, "shop", rewrapped)).key).toBe(key);
});

test("a repo key wrapped before v1 still opens, and is stored again as v1 bound to its slot", async () => {
    const held = new Map(), storage = { get: async (k) => held.get(k), put: async (k, v) => { held.set(k, v); } };
    const net = { chain: { id: 84532 } }, kRepo = crypto.getRandomValues(new Uint8Array(32)), slot = "repokey:0xabc/me";
    held.set(slot, { sealed: await wrapLegacy(MASTER_KEY, kRepo), chainId: 84532, registry: "0x00" });
    const keyFor = repoKeys(MASTER_KEY, "u-x", storage, net, () => true);
    expect((await keyFor("0xABC", "me")).kRepo).toEqual(kRepo);
    expect(held.get(slot).sealed.startsWith("v1.")).toBe(true);
    expect(held.get(slot)).toMatchObject({ chainId: 84532, registry: "0x00" }); // the scope is kept as it was
    expect((await repoKeys(MASTER_KEY, "u-x", storage, net, () => true)("0xabc", "me")).kRepo).toEqual(kRepo);
    // the v1 value can't be moved to another repo's slot, or read by another app
    held.set("repokey:0xabc/notes", held.get(slot));
    await expect(repoKeys(MASTER_KEY, "u-x", storage, net, () => true)("0xabc", "notes")).rejects.toThrow();
    await expect(repoKeys(MASTER_KEY, "u-y", storage, net, () => true)("0xabc", "me")).rejects.toThrow();
});

test("routeOf: by host under the zone, else by /apps/<name>/ path, told its public base; a client's own base is dropped", () => {
    const at = (u, h = {}) => {
        const r = routeOf(new Request(u, { headers: h }), "pool.test");
        return r && [r.name, new URL(r.req.url).pathname, r.req.headers.get("x-westmarch-origin")];
    };
    expect(at("https://shop.pool.test/search")).toEqual(["shop", "/search", null]);
    expect(at("https://shop.pool.test/search", { "x-westmarch-origin": "https://evil" })).toEqual(["shop", "/search", null]);
    expect(at("https://x.workers.dev/apps/shop/view.json")).toEqual(["shop", "/view.json", "https://x.workers.dev/apps/shop"]);
    expect(at("https://x.workers.dev/apps/shop")).toEqual(["shop", "/", "https://x.workers.dev/apps/shop"]);
    expect(at("https://pool.pool.test/apps/shop/api.json")).toEqual(["shop", "/api.json", "https://pool.pool.test/apps/shop"]); // reserved host: by path
    expect(at("https://Bad_Name.pool.test/")).toBeNull();
    expect(at("https://x.workers.dev/search")).toBeNull();
});

test("embedMissing with a cache: hits fill past the budget, only misses are embedded, and what's made is cached", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", ["a", "b", "c", "d"].map((id) => ({ id, type: "item", payload: { title: `item ${id}` } })));
    const db = await d1Shim();
    await db.exec(SCHEMA);
    const index = d1Index({ db, fangorn: indexer });
    await stitcher(indexer, { repos: ["shop"] }, { store: index.store, lens: index.lens }).update();

    const held = new Map(), embedder = fakeEmbedder(), asked = [];
    const cache = { get: async (texts) => texts.map((t) => held.get(t) ?? null), put: async (e) => e.forEach(([t, v]) => held.set(t, v)) };
    const embed = async (texts) => { asked.push(...texts); return embedder.embed(texts); };
    expect(await index.embedMissing(embed, 1, { cache })).toBe(1); // nothing cached: one, as the budget says
    expect(held.size).toBe(1);
    const rest = (await db.prepare("SELECT text FROM records WHERE vec IS NULL").all()).results.map((r) => r.text);
    for (const t of rest) held.set(t, new Int8Array(256).fill(1).buffer); // the rest made elsewhere
    expect(await index.embedMissing(embed, 1, { cache })).toBe(3); // all three hits, past a budget of one
    expect(asked).toHaveLength(1);
    expect((await db.prepare("SELECT count(*) AS n FROM records WHERE vec IS NULL").first()).n).toBe(0);
});

test("the pool: an app added by a PUT indexes on its alarm, serves its routes, re-indexes on a new config, and goes on DELETE", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [{ id: "oak-table", type: "item", payload: { title: "oak table" } }]);
    await alice.initRepo("blog");
    await alice.uploadBatch("blog", [{ id: "first-post", type: "post", payload: { title: "first post" } }]);
    const env = poolEnv();

    expect((await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] }, "wrong")).status).toBe(401);
    expect((await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"], rules: ["x"] })).status).toBe(400);
    expect((await call(env, "PUT", "/_pool/apps/pool", { repos: ["shop"] })).status).toBe(400);
    const made = await (await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] })).json();
    expect(made).toMatchObject({ name: "shop", wallet: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/), records: 0, stitch: null, paused: false, hostname: null });

    // the alarm is set for now; one run indexes and embeds, and sets the next
    const app = await env.APPS.instance("shop");
    expect(await app.ctx.storage.getAlarm()).toBeLessThanOrEqual(Date.now());
    app.runOpts = { fangorn: indexer };
    await app.alarm();
    expect(await app.ctx.storage.getAlarm()).toBeGreaterThan(Date.now());
    expect(await status(env, "shop")).toMatchObject({ records: 1, embedded: 1, stitch: { caughtUp: true }, lastError: null });
    expect(await (await call(env, "GET", "/_pool/apps")).json()).toMatchObject({ apps: [{ name: "shop", records: 1, follow: ["shop"] }], embedCache: { n: 1 } });

    // usage, as running totals: the run, the one text it embedded, the rows the index wrote
    const ran = (await status(env, "shop")).usage;
    expect(ran).toMatchObject({ requests: 0, runs: 1, embeds: 1, since: expect.any(String), runMs: expect.any(Number), requestMs: 0 });
    expect(ran.embedChars).toBeGreaterThan(0);
    expect(ran.rowsWritten).toBeGreaterThan(0);

    // its routes, by path and by host; by path, its urls carry the path
    expect((await get(env, "https://pool.workers.dev/apps/shop/view.json")).records.map((r) => r.id)).toEqual(["oak-table"]);
    expect((await get(env, "https://shop.pool.test/search?q=table")).map((h) => h.id)).toEqual(["oak-table"]);
    expect(await get(env, "https://shop.pool.test/api.json")).toMatchObject({ name: "shop", mcp: "https://shop.pool.test/mcp" });
    expect(await get(env, "https://pool.workers.dev/apps/shop/api.json")).toMatchObject({ mcp: "https://pool.workers.dev/apps/shop/mcp" });
    // four requests to the app; the search embedded its query and read the index
    const served = (await status(env, "shop")).usage;
    expect(served).toMatchObject({ requests: 4, runs: 1, embeds: 2, since: ran.since });
    expect(served.rowsRead).toBeGreaterThan(ran.rowsRead);
    expect((await pool.fetch(new Request("https://nope.pool.test/api.json"), env)).status).toBe(404);

    // a new config keeps the wallet and re-indexes on the next run
    expect(await (await call(env, "PUT", "/_pool/apps/shop", { repos: ["blog"] })).json()).toMatchObject({ wallet: made.wallet });
    await app.alarm();
    expect((await get(env, "https://shop.pool.test/view.json")).records.map((r) => r.id)).toEqual(["first-post"]);

    // a failed run is recorded, and the alarm still comes back
    app.runOpts = { fangorn: { getRegistry: () => { throw new Error("rpc down"); } } };
    await app.alarm();
    expect(await status(env, "shop")).toMatchObject({ lastError: "rpc down" });
    expect(await app.ctx.storage.getAlarm()).toBeGreaterThan(Date.now());
    app.runOpts = { fangorn: indexer };

    // DELETE: gone from the list, its routes 404, and its alarm doesn't come back
    expect(await (await call(env, "DELETE", "/_pool/apps/shop")).json()).toEqual({ removed: "shop" });
    expect((await (await call(env, "GET", "/_pool/apps")).json()).apps).toEqual([]);
    expect((await call(env, "GET", "/_pool/apps/shop")).status).toBe(404);
    expect((await pool.fetch(new Request("https://shop.pool.test/view.json"), env)).status).toBe(404);
    expect(await app.ctx.storage.getAlarm()).toBeNull();
    await app.alarm();
    expect(await app.ctx.storage.getAlarm()).toBeNull();

    // and the same name can come back, from nothing: its usage starts over
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] });
    await app.alarm();
    expect(await status(env, "shop")).toMatchObject({ records: 1, usage: { runs: 1, requests: 0 } });
});

test("pause stops an app's runs and keeps it serving; resume runs it again from where it stopped", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [{ id: "oak-table", type: "item", payload: { title: "oak table" } }]);
    const env = poolEnv();
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] });
    const app = await env.APPS.instance("shop");
    app.runOpts = { fangorn: indexer };
    await app.alarm();

    expect(await (await call(env, "POST", "/_pool/apps/shop/pause")).json()).toMatchObject({ paused: true, nextRun: null });
    await alice.uploadBatch("shop", [{ id: "pine-chair", type: "item", payload: { title: "pine chair" } }]);
    await app.alarm(); // a run already scheduled when it was paused does nothing, and sets no next one
    expect(await app.ctx.storage.getAlarm()).toBeNull();
    expect((await get(env, "https://shop.pool.test/view.json")).records.map((r) => r.id)).toEqual(["oak-table"]);
    expect(await (await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"], name: "Shop" })).json()).toMatchObject({ paused: true, nextRun: null }); // stays paused

    expect(await (await call(env, "POST", "/_pool/apps/shop/resume")).json()).toMatchObject({ paused: false, nextRun: expect.any(String) });
    await app.alarm();
    expect((await get(env, "https://shop.pool.test/view.json")).records.map((r) => r.id)).toEqual(["oak-table", "pine-chair"]);
    expect((await call(env, "POST", "/_pool/apps/nope/pause")).status).toBe(404);
    expect((await call(env, "GET", "/_pool/apps/shop/pause")).status).toBe(405);
});

test("the shared cache: a second app following the same repo takes the first's vectors, without embedding", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", ["a", "b", "c"].map((id) => ({ id, type: "item", payload: { title: `item ${id}` } })));
    const env = poolEnv();
    for (const name of ["first", "second"]) {
        await call(env, "PUT", `/_pool/apps/${name}`, { repos: ["shop"] });
        (await env.APPS.instance(name)).runOpts = { fangorn: indexer };
    }
    await (await env.APPS.instance("first")).alarm();
    expect(env.AI.texts).toBe(3);
    expect(await status(env, "first")).toMatchObject({ embedded: 3, embedCache: { hits: 0, misses: 3, written: 3 } });

    await (await env.APPS.instance("second")).alarm();
    expect(env.AI.texts).toBe(3); // nothing new embedded
    expect(await status(env, "second")).toMatchObject({ embedded: 3, embedCache: { hits: 3, misses: 0, written: 0 } });
    expect((await get(env, "https://second.pool.test/search?q=item")).map((h) => h.id).sort()).toEqual(["a", "b", "c"]);

    // without the binding, apps embed for themselves
    const solo = poolEnv({ cache: false });
    await call(solo, "PUT", "/_pool/apps/solo", { repos: ["shop"] });
    const app = await solo.APPS.instance("solo");
    app.runOpts = { fangorn: indexer };
    await app.alarm();
    expect(await status(solo, "solo")).toMatchObject({ embedded: 3, embedCache: null });
});

/** Cloudflare's Workers Custom Domains API, held in memory. */
function fakeCloudflare(held = []) {
    const calls = [];
    const fetcher = async (url, init = {}) => {
        const u = new URL(url), method = init.method ?? "GET";
        calls.push(`${method} ${u.pathname}`);
        const ok = (result) => new Response(JSON.stringify({ success: true, result }));
        if (u.pathname === "/client/v4/zones") return ok([{ id: "zone-1" }]);
        if (u.pathname.endsWith("/workers/domains") && method === "GET") return ok(held.filter((d) => d.hostname === u.searchParams.get("hostname")));
        if (u.pathname.endsWith("/workers/domains") && method === "PUT") { const d = JSON.parse(init.body); held.push({ ...d, id: `d-${held.length}` }); return ok(d); }
        if (method === "DELETE") { const id = u.pathname.split("/").pop(); held.splice(held.findIndex((d) => d.id === id), 1); return ok(null); }
        return new Response("{}", { status: 404 });
    };
    return { fetcher, held, calls };
}

test("hostnames: made on the pool Worker for a new app, never taken from another Worker, removed with the app", async () => {
    const env = { ...poolEnv(), CF_API_TOKEN: "t", CF_ACCOUNT_ID: "acct", POOL_SERVICE: "westmarch-pool" };
    const fake = fakeCloudflare([{ id: "old", hostname: "audius-test.pool.test", service: "audius-test" }]);
    const cf = domains(env, fake.fetcher);

    expect(await (await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] }, ADMIN_TOKEN, { cf })).json()).toMatchObject({ hostname: "shop.pool.test" });
    expect(fake.held).toContainEqual(expect.objectContaining({ hostname: "shop.pool.test", service: "westmarch-pool", zone_id: "zone-1" }));
    const puts = fake.calls.filter((c) => c.startsWith("PUT")).length;
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["blog"] }, ADMIN_TOKEN, { cf }); // an update doesn't ask again
    expect(fake.calls.filter((c) => c.startsWith("PUT")).length).toBe(puts);

    // a name another Worker serves: the app runs, by path, and says why it has no hostname
    const taken = await (await call(env, "PUT", "/_pool/apps/audius-test", { repos: ["audius-tracks"] }, ADMIN_TOKEN, { cf })).json();
    expect(taken).toMatchObject({ hostname: null, hostnameError: expect.stringMatching(/served by the Worker "audius-test"/) });
    expect(fake.held.find((d) => d.hostname === "audius-test.pool.test").service).toBe("audius-test");

    await call(env, "DELETE", "/_pool/apps/shop", undefined, ADMIN_TOKEN, { cf });
    await call(env, "DELETE", "/_pool/apps/audius-test", undefined, ADMIN_TOKEN, { cf });
    expect(fake.held).toEqual([{ id: "old", hostname: "audius-test.pool.test", service: "audius-test" }]); // only the pool's went
});

const ALICE = "0x00000000000000000000000000000000000a11ce", BOB = "0x0000000000000000000000000000000000000b0b";
const asOwner = (env, owner, method, path, body) => pool.fetch(new Request(`https://pool.workers.dev${path}`, {
    method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "x-westmarch-owner": owner, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }),
}), env);

test("owners: a front end acting for a person sees and changes only their apps, up to APPS_PER_OWNER", async () => {
    const env = { ...poolEnv(), APPS_PER_OWNER: "2" };
    expect(await (await asOwner(env, ALICE, "PUT", "/_pool/apps/alice-shop", { repos: ["shop"] })).json()).toMatchObject({ name: "alice-shop", owner: ALICE });
    await call(env, "PUT", "/_pool/apps/ops-app", { repos: ["shop"] }); // an operator's: no owner
    expect((await asOwner(env, ALICE, "PUT", "/_pool/apps/x", { repos: ["shop"] })).status).toBe(200);
    expect((await (await asOwner(env, ALICE, "GET", "/_pool/apps")).json()).apps.map((a) => a.name)).toEqual(["alice-shop", "x"]);
    expect((await asOwner(env, ALICE, "PUT", "/_pool/apps/third", { repos: ["shop"] })).status).toBe(409); // the cap
    // bob can't see, change, pause or remove alice's, nor the operator's
    for (const [m, p] of [["GET", "/_pool/apps/alice-shop"], ["PUT", "/_pool/apps/alice-shop"], ["POST", "/_pool/apps/alice-shop/pause"], ["DELETE", "/_pool/apps/alice-shop"], ["PUT", "/_pool/apps/ops-app"]])
        expect((await asOwner(env, BOB, m, p, m === "PUT" ? { repos: ["blog"] } : undefined)).status).toBe(404);
    expect((await (await asOwner(env, BOB, "GET", "/_pool/apps")).json()).apps).toEqual([]);
    // the operator sees everyone's, with owners
    expect((await (await call(env, "GET", "/_pool/apps")).json()).apps.map((a) => [a.name, a.owner])).toEqual([["alice-shop", ALICE], ["ops-app", null], ["x", ALICE]]);
    expect((await asOwner(env, "nope", "GET", "/_pool/apps")).status).toBe(400);
    // an update by the operator keeps the owner
    await call(env, "PUT", "/_pool/apps/alice-shop", { repos: ["blog"] });
    expect(await (await asOwner(env, ALICE, "DELETE", "/_pool/apps/alice-shop")).json()).toEqual({ removed: "alice-shop" });
});

/** A step of a create that never answers: what's left when its caller goes away. `reached` resolves once it's asked. */
function hangs() {
    let reach;
    const reached = new Promise((r) => { reach = r; });
    return { reached, step: () => { reach(); return new Promise(() => {}); } };
}

test("a create cut off while its hostname or gas is set up: the app is already in its owner's list, and only theirs", async () => {
    for (const at of ["hostname", "gas"]) {
        const env = poolEnv(), { reached, step } = hangs();
        const opts = at === "hostname" ? { cf: { ensure: step, remove: async () => {} } } : undefined;
        if (at === "gas") env.GAS_CLIENTS = () => ({ balance: step, send: step });
        const admin = (owner, method, path, body) => pool.fetch(new Request(`https://pool.workers.dev${path}`, {
            method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "x-westmarch-owner": owner }, ...(body && { body: JSON.stringify(body) }),
        }), env, undefined, opts);
        const names = async (owner) => (await (await admin(owner, "GET", "/_pool/apps")).json()).apps.map((a) => a.name);

        admin(ALICE, "PUT", "/_pool/apps/mtg", { repos: ["mtg"], publishPerDay: 10, private: true }); // never answers
        await reached;

        expect(await names(ALICE), at).toEqual(["mtg"]);
        expect(await names(BOB), at).toEqual([]);
        for (const [m, p] of [["GET", ""], ["PUT", ""], ["POST", "/pause"], ["DELETE", ""]])
            expect((await admin(BOB, m, `/_pool/apps/mtg${p}`, m === "PUT" ? { repos: ["blog"] } : undefined)).status, `${at}: ${m}${p}`).toBe(404);
        expect(await (await admin(ALICE, "DELETE", "/_pool/apps/mtg")).json(), at).toEqual({ removed: "mtg" });
        expect(await names(ALICE), at).toEqual([]);
    }
});

test("an app the directory never listed, or listed with no owner, goes back to its owner when it's asked for, and to nobody else", async () => {
    const made = async (listed) => {
        const env = poolEnv();
        await env.APPS.get("mtg").configure("mtg", { repos: ["mtg"], private: true }, { owner: ALICE }); // cut off before it was listed
        if (listed) await env.DIRECTORY.get("directory").add("mtg", { paused: false }); // what pausing it used to leave: no owner
        return env;
    };
    const names = async (env, owner) => (await (await asOwner(env, owner, "GET", "/_pool/apps")).json()).apps.map((a) => a.name);
    for (const listed of [false, true]) {
        // someone else asking first gets nothing, whatever they ask
        for (const [m, p] of [["GET", ""], ["PUT", ""], ["POST", "/pause"], ["DELETE", ""]]) {
            const env = await made(listed);
            expect((await asOwner(env, BOB, m, `/_pool/apps/mtg${p}`, m === "PUT" ? { repos: ["blog"] } : undefined)).status, `${m}${p}`).toBe(404);
            expect(await status(env, "mtg")).toMatchObject({ owner: ALICE, paused: false, config: { repos: ["mtg"] } });
            expect(await names(env, BOB)).toEqual([]);
        }
        // a front end checking whether the name is taken (no owner) is enough to list it
        const env = await made(listed);
        expect(await names(env, ALICE)).toEqual([]);
        expect(await status(env, "mtg")).toMatchObject({ owner: ALICE });
        expect(await names(env, ALICE)).toEqual(["mtg"]);
        // its owner can change it and keep it, and remove it
        for (const [m, p, body] of [["POST", "/pause"], ["PUT", "", { repos: ["mtg", "cards"], private: true }]]) {
            const env = await made(listed);
            expect(await (await asOwner(env, ALICE, m, `/_pool/apps/mtg${p}`, body)).json()).toMatchObject({ owner: ALICE });
            expect(await names(env, ALICE)).toEqual(["mtg"]);
        }
        expect(await (await asOwner(env, ALICE, "DELETE", "/_pool/apps/mtg")).json()).toEqual({ removed: "mtg" });
        expect(await names(env, ALICE)).toEqual([]);
    }
    // an operator's unlisted app is the operator's: to a person, no app at all
    const env = poolEnv();
    await env.APPS.get("ops-app").configure("ops-app", { repos: ["shop"] });
    expect((await asOwner(env, BOB, "DELETE", "/_pool/apps/ops-app")).status).toBe(404);
    expect(await status(env, "ops-app")).toMatchObject({ owner: null });
});

test("routes: the pooled and dedicated apps that follow a publisher's repo and publish, minus paused ones", async () => {
    const env = poolEnv();
    await asOwner(env, ALICE, "PUT", "/_pool/apps/u-alice", { follow: [`${ALICE}/*`], publishPerDay: 100 });
    await call(env, "PUT", "/_pool/apps/readonly", { follow: [`${ALICE}/notes`] }); // follows, but doesn't publish
    await call(env, "PUT", "/_pool/apps/logs", { repos: ["lb-*"], publishPerDay: 5000 });
    expect((await call(env, "PUT", "/_pool/dedicated/watchroom", { url: "nope", repos: ["x"] })).status).toBe(400);
    expect(await (await call(env, "PUT", "/_pool/dedicated/watchroom", { url: "https://watchroom-sepolia.fangorn.network/", follow: [`${BOB}/watchroom`], publishPerDay: 10 })).json())
        .toMatchObject({ runtime: "dedicated", url: "https://watchroom-sepolia.fangorn.network" });
    const routesFor = async (publisher, repo) => (await (await call(env, "GET", `/_pool/routes?publisher=${publisher}&repo=${repo}`)).json()).routes.map((r) => [r.name, r.runtime, r.path ?? r.url]);

    expect(await routesFor(ALICE, "notes")).toEqual([["u-alice", "pool", "/apps/u-alice"]]);
    expect(await routesFor(ALICE, "lb-alerts")).toEqual([["logs", "pool", "/apps/logs"], ["u-alice", "pool", "/apps/u-alice"]]);
    expect(await routesFor(BOB, "watchroom")).toEqual([["watchroom", "dedicated", "https://watchroom-sepolia.fangorn.network"]]);
    expect(await routesFor(BOB, "notes")).toEqual([]);
    await call(env, "POST", "/_pool/apps/u-alice/pause");
    expect(await routesFor(ALICE, "notes")).toEqual([]);
    expect((await call(env, "GET", "/_pool/routes?publisher=x&repo=y")).status).toBe(400);
    expect((await call(env, "PUT", "/_pool/apps/watchroom", { repos: ["x"] })).status).toBe(409); // a dedicated name
    expect((await call(env, "GET", "/_pool/routes?publisher=x&repo=y", undefined, "wrong")).status).toBe(401);
});

test("run sets the alarm to now; gas: a new publishing app is topped up, a read-only one never", async () => {
    const env = poolEnv(), sent = [], balances = new Map();
    env.GAS_CLIENTS = () => ({ balance: async (a) => balances.get(a) ?? 0n, send: async (to, v) => { sent.push([to, v]); balances.set(to, v); return "0xtx"; } });

    const ro = await (await call(env, "PUT", "/_pool/apps/ro", { repos: ["shop"] })).json();
    expect(ro.gas).toBeNull();
    const pub = await (await call(env, "PUT", "/_pool/apps/pub", { repos: ["shop"], publishPerDay: 10 })).json();
    expect(pub.gas).toEqual({ funded: "0xtx" });
    expect(sent).toEqual([[pub.wallet, 1_000_000_000_000_000n]]);
    expect((await (await call(env, "GET", "/_pool/apps/pub")).json()).gas).toMatchObject({ funded: "0xtx", at: expect.any(String) });
    // funded enough: a second top-up is a no-op
    expect(await (await env.APPS.instance("pub")).fund()).toMatchObject({ ok: expect.any(String) });

    const app = await env.APPS.instance("pub");
    await app.ctx.storage.setAlarm(Date.now() + 60_000);
    expect(await (await call(env, "POST", "/_pool/apps/pub/run")).json()).toMatchObject({ name: "pub" });
    expect(await app.ctx.storage.getAlarm()).toBeLessThanOrEqual(Date.now());
});

test("x402 in the pool: configOf takes it, and checks every route has a price, payTo and network", async () => {
    expect(() => configOf("shop", { repos: ["shop"], x402: { routes: {} } })).toThrow(/x402/);
    expect(() => configOf("shop", { repos: ["shop"], x402: { routes: { "GET /search": "$0.01" } } })).toThrow(/payTo/);
    expect(() => configOf("shop", { repos: ["shop"], x402: { payTo: ALICE, routes: { "search": "$0.01" } } })).toThrow(/METHOD/);
    expect(configOf("shop", { repos: ["shop"], x402: { payTo: ALICE, network: "eip155:8453", routes: { "GET /search": "$0.01" } } }).x402.network).toBe("eip155:8453");
});

test("a private app: what it seals is indexed decrypted, served only to its publishers, and its keys outlive a remove", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    const me = alice.getAddress().toLowerCase(), follow = [`${me}/me`];
    expect(() => configOf("u-x", { follow, private: true, publishView: "view" })).toThrow(/view/);
    expect(configOf("u-x", { follow, private: true, x402: { payTo: ALICE, routes: { "GET /search": "$0.01" } } }).x402.routes).toEqual({ "GET /search": "$0.01" }); // a private app may sell its reads
    expect(() => configOf("u-x", { follow, private: "yes" })).toThrow(/true or false/);

    const env = poolEnv();
    const asOwner = (method, path, body, who = me) => pool.fetch(new Request(`https://pool.workers.dev${path}`, {
        method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "x-westmarch-owner": who, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }),
    }), env);
    expect((await call(env, "PUT", "/_pool/apps/u-y", { follow, private: true })).status).toBe(400); // no owner: no one could read it
    // it may follow other publishers: they publish into it, and its owner reads (and later sells) what they publish
    const BOB = "0x00000000000000000000000000000000000000b0";
    expect((await asOwner("PUT", "/_pool/apps/u-y", { repos: ["notes"], private: true, publishPerDay: 5 })).status).toBe(200);
    await asOwner("DELETE", "/_pool/apps/u-y");
    expect((await asOwner("PUT", "/_pool/apps/u-x", { follow, private: true, publishPerDay: 5 })).status).toBe(200);
    const app = await env.APPS.instance("u-x");
    // alice's records, sealed under the app's key for her repo (as its /publish seals them)
    const sepolia = (await import("@fangorn-network/sdk")).SupportedNetworks.baseSepolia;
    const s = sealer(repoKeys(MASTER_KEY, "u-x", app.ctx.storage, sepolia, () => true));
    await alice.initRepo("me");
    await alice.uploadBatch("me", [{ id: "plans", type: "note", payload: await s.seal(me, "me", "plans", { title: "secret garden plans" }) }]);
    expect(isSealed((await indexer.engine.readRecord(me, "me", "plans")).payload)).toBe(true);
    const stored = await app.ctx.storage.get(`repokey:${me}/me`); // the key sealed, and its scope pinned with it
    expect(stored).toMatchObject({ chainId: 84532, registry: expect.stringMatching(/^0x[0-9a-f]{40}$/), sealed: expect.any(String) });
    app.runOpts = { fangorn: indexer };
    await app.alarm();
    expect(await status(env, "u-x")).toMatchObject({ records: 1, embedded: 1, embedCache: null, lastError: null }); // not in the shared cache

    const real = globalThis.fetch;
    const audiences = [];
    globalThis.fetch = async (url, init) => {
        const aud = new URL(url).searchParams.get("aud");
        audiences.push(aud);
        const grant = {
            "Bearer fgn_g_alice": { address: me, kind: "global" },
            "Bearer fgn_g_alice_for_shop": { address: me, kind: "global", scopes: ["me"], aud: ["site", "pool:shop"] }, // her token, made for another app
            "Bearer fgn_g_alice_for_ux": { address: me, kind: "global", scopes: ["me"], aud: ["site", "pool:u-x"] },
            "Bearer fgn_g_bob": { address: "0x00000000000000000000000000000000000000b0", kind: "global" },
            "Bearer fgn_alice_other_app": { address: me, app: "https://other.app", repos: ["stuff"] }, // alice's grant to another app
            "Bearer fgn_g_alice_data": { address: me, kind: "global", scopes: ["me"] },
            "Bearer fgn_g_alice_noread": { address: me, kind: "global", scopes: ["apps"] },
        }[init?.headers?.authorization];
        const ok = grant && (!grant.aud || grant.aud.includes(aud)); // fangorn.network answers only for the token's audience
        return new Response(JSON.stringify(ok ? grant : { error: "no such grant" }), { status: ok ? 200 : 401, headers: { "content-type": "application/json" } });
    };
    const as = (token, url) => pool.fetch(new Request(url, { headers: token ? { authorization: `Bearer ${token}` } : {} }), env);
    try {
        expect((await as(null, "https://u-x.pool.test/view.json")).status).toBe(401);
        expect((await as("fgn_nope", "https://u-x.pool.test/view.json")).status).toBe(401);
        expect((await as("fgn_alice_other_app", "https://u-x.pool.test/view.json")).status).toBe(401); // the owner's address, but another app's grant
        expect((await as("fgn_g_alice_data", "https://u-x.pool.test/view.json")).status).toBe(200); // a "Your data" token reads
        expect((await as("fgn_g_alice_noread", "https://u-x.pool.test/view.json")).status).toBe(401); // a token without me doesn't
        expect((await as("fgn_g_bob", "https://u-x.pool.test/view.json")).status).toBe(403);
        expect((await as("fgn_g_bob", "https://u-x.pool.test/search?q=garden")).status).toBe(403);
        expect((await as(null, "https://u-x.pool.test/api.json")).status).toBe(200); // what the app is stays public
        expect((await as("fgn_g_alice_for_shop", "https://u-x.pool.test/view.json")).status).toBe(401); // made for another app
        expect((await as("fgn_g_alice_for_ux", "https://u-x.pool.test/view.json")).status).toBe(200); // made for this one
        expect(audiences.filter(Boolean).every((a) => a === "pool:u-x")).toBe(true); // it asks with its own name
        // the read routes (src/indexer/reads.js) are behind the same gate: a record or file of hers is hers to read
        for (const path of [`/records/${me}/me/plans`, `/file/${me}/me/plans`]) {
            expect((await as(null, `https://u-x.pool.test${path}`)).status).toBe(401);
            expect((await as("fgn_alice_other_app", `https://u-x.pool.test${path}`)).status).toBe(401);
            expect((await as("fgn_g_bob", `https://u-x.pool.test${path}`)).status).toBe(403);
        }
        expect((await (await as("fgn_g_alice", "https://u-x.pool.test/view.json")).json()).records.map((r) => r.payload)).toEqual([{ title: "secret garden plans" }]);
        expect((await (await as("fgn_g_alice", "https://u-x.pool.test/search?q=garden")).json()).map((h) => h.id)).toEqual(["plans"]);
        const mcp = await pool.fetch(new Request("https://u-x.pool.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), env);
        expect(mcp.status).toBe(401);

        // removed and made again (a personal app is, at sign-in): the repo's key is still there, so it reads as before
        await asOwner("DELETE", "/_pool/apps/u-x");
        await asOwner("PUT", "/_pool/apps/u-x", { follow, private: true, publishPerDay: 5 });
        await app.alarm();
        expect((await (await as("fgn_g_alice", "https://pool.workers.dev/apps/u-x/view.json")).json()).records.map((r) => r.payload)).toEqual([{ title: "secret garden plans" }]);

        // removed, and the name taken by someone else following the same repo: alice's left keys are dropped, so bob
        // indexes her records still sealed and reads nothing of hers
        await asOwner("DELETE", "/_pool/apps/u-x");
        expect(await app.ctx.storage.get(`repokey:${me}/me`)).toBeTruthy(); // kept for her, until someone else takes the name
        expect((await asOwner("PUT", "/_pool/apps/u-x", { follow, private: true }, BOB)).status).toBe(200);
        expect(await app.ctx.storage.get(`repokey:${me}/me`)).toBeUndefined();
        await app.alarm();
        const bobView = await (await as("fgn_g_bob", "https://u-x.pool.test/view.json")).json();
        expect(bobView.records.map((r) => isSealed(r.payload))).toEqual([true]);
        // no key for alice's repo here: her records stay sealed, and that's not a failure to report
        expect(await status(env, "u-x")).toMatchObject({ openFailures: 0, lastOpenFailure: null });
    } finally { globalThis.fetch = real; }

    // keys only for the repos an app follows: nothing to open or seal any other repo's records with
    const others = sealer(repoKeys(MASTER_KEY, "u-x", app.ctx.storage, sepolia, (p, r) => r === "elsewhere"));
    expect(isSealed((await BASE.get.run({ publisher: me, repo: "me", id: "plans" }, { fangorn: indexer, gateway: "https://g", sealer: others })).payload)).toBe(true);
    await expect(others.seal(me, "me", "x", { a: 1 })).rejects.toThrow(/only the repos it follows/);

    // MCP get reads the record live, and opens it with the app's sealer
    const got = await BASE.get.run({ publisher: me, repo: "me", id: "plans" }, { fangorn: indexer, gateway: "https://g", sealer: s });
    expect(got.payload).toEqual({ title: "secret garden plans" });
    expect(isSealed((await BASE.get.run({ publisher: me, repo: "me", id: "plans" }, { fangorn: indexer, gateway: "https://g" })).payload)).toBe(true);
});

test("a private app's name taken by someone else with the SAME config, while the object is still in memory: they read none of the old owner's records", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    const me = alice.getAddress().toLowerCase(), BOB = "0x00000000000000000000000000000000000000b0";
    const config = { follow: [`${me}/me`], private: true, publishPerDay: 5 }; // bob sends exactly this too
    const env = poolEnv();
    const asOwner = (method, path, body, who) => pool.fetch(new Request(`https://pool.workers.dev${path}`, {
        method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "x-westmarch-owner": who, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }),
    }), env);

    // alice's private app, with one sealed record of hers, indexed (so the app's sealer has her repo key in memory)
    expect((await asOwner("PUT", "/_pool/apps/u-z", config, me)).status).toBe(200);
    const app = await env.APPS.instance("u-z");
    const sepolia = (await import("@fangorn-network/sdk")).SupportedNetworks.baseSepolia;
    const s = sealer(repoKeys(MASTER_KEY, "u-z", app.ctx.storage, sepolia, () => true));
    await alice.initRepo("me");
    await alice.uploadBatch("me", [{ id: "plans", type: "note", payload: await s.seal(me, "me", "plans", { title: "secret garden plans" }) }]);
    app.runOpts = { fangorn: indexer };
    await app.alarm();

    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        const grant = { "Bearer fgn_g_alice": { address: me, kind: "global" }, "Bearer fgn_g_bob": { address: BOB, kind: "global" } }[init?.headers?.authorization];
        return new Response(JSON.stringify(grant ?? { error: "no such grant" }), { status: grant ? 200 : 401, headers: { "content-type": "application/json" } });
    };
    const as = (token, path) => pool.fetch(new Request(`https://u-z.pool.test${path}`, { headers: { authorization: `Bearer ${token}` } }), env);
    try {
        expect((await (await as("fgn_g_alice", "/view.json")).json()).records.map((r) => r.payload)).toEqual([{ title: "secret garden plans" }]);

        // alice removes it; bob takes the name, following her repo, with a config identical to hers
        await asOwner("DELETE", "/_pool/apps/u-z", undefined, me);
        expect((await asOwner("PUT", "/_pool/apps/u-z", config, BOB)).status).toBe(200);
        expect(await app.ctx.storage.get(`repokey:${me}/me`)).toBeUndefined(); // storage: her key is gone
        await app.alarm();

        // what bob is served must still be sealed: the index he reads over HTTP...
        const bobView = await (await as("fgn_g_bob", "/view.json")).json();
        expect.soft(bobView.records.map((r) => r.payload), "the index").not.toContainEqual({ title: "secret garden plans" });
        expect.soft(bobView.records.map((r) => isSealed(r.payload)), "the index").toEqual([true]);
    } finally { globalThis.fetch = real; }
    // ...and a live read (MCP get, and /records, use the env's SEALER), against the in-memory network
    const live = await BASE.get.run({ publisher: me, repo: "me", id: "plans" }, { fangorn: indexer, gateway: "https://g", sealer: (await app.appEnv()).SEALER });
    expect.soft(live.payload, "a live read").not.toEqual({ title: "secret garden plans" });
    expect.soft(isSealed(live.payload), "a live read").toBe(true);
});

test("an environment's own fangorn.network: apps call it for grants, link to it for connect; health reports it", async () => {
    const env = Object.assign(poolEnv(), { FANGORN_URL: "https://staging.fangorn.network/", BUILD_COMMIT: "abc123", ENVIRONMENT: "staging" }); // the namespaces hold this object
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"], publishPerDay: 5 });
    expect((await get(env, "https://shop.pool.test/api.json")).connect).toMatch(/^https:\/\/staging\.fangorn\.network\/#\/connect\?/);
    const seen = [], real = globalThis.fetch;
    globalThis.fetch = async (url) => { seen.push(String(url)); return new Response(JSON.stringify({ error: "no such grant" }), { status: 401, headers: { "content-type": "application/json" } }); };
    try {
        const res = await pool.fetch(new Request("https://shop.pool.test/publish", { method: "POST", headers: { authorization: "Bearer fgn_x", "content-type": "application/json" }, body: JSON.stringify({ repo: "shop", record: { id: "a", type: "t" } }) }), env);
        expect(res.status).toBe(401);
    } finally { globalThis.fetch = real; }
    expect(seen).toEqual(["https://staging.fangorn.network/api/grant"]);
    expect(await get(env, "https://pool.workers.dev/_pool/health")).toEqual({ ok: true, service: "westmarch-pool", commit: "abc123", env: "staging", fangorn: "https://staging.fangorn.network/" });
});

test("DEPLOYMENT lays another deployment of a network over the SDK's (a sandbox chain): apps and gas use it", async () => {
    const { deployedNetwork } = await import("../indexer/index.js");
    const d = { rpcUrl: "http://127.0.0.1:8545", dataRegistryContractAddress: "0x00000000000000000000000000000000000000aa", fromBlock: "0", signedUrlWorker: "http://127.0.0.1:9000", ipfsGateway: "http://127.0.0.1:9000" };
    const net = deployedNetwork("baseSepolia", JSON.stringify(d));
    expect([net.rpcUrl, net.dataRegistryContractAddress, net.fromBlock, net.chain.id]).toEqual([d.rpcUrl, d.dataRegistryContractAddress, 0n, 84532]);
    expect(deployedNetwork("baseSepolia")).toBe((await import("@fangorn-network/sdk")).SupportedNetworks.baseSepolia);
    expect(() => deployedNetwork("moon", d)).toThrow(/unknown network/);
});

// The shared chain watcher (src/pool/watcher.js): one per network, waking only the apps whose repos moved.

/** Each app's next alarm, relative to now (ms; null for none). */
const alarmsOf = async (env, ...names) => Object.fromEntries(await Promise.all(names.map(async (n) => {
    const at = await (await env.APPS.instance(n)).ctx.storage.getAlarm();
    return [n, at == null ? null : at - Date.now()];
})));

test("followers: the pooled apps on a network that follow any repo that moved, minus paused and dedicated ones", async () => {
    const env = poolEnv();
    await call(env, "PUT", "/_pool/apps/mine", { follow: [`${ALICE}/notes`] });
    await call(env, "PUT", "/_pool/apps/any-shop", { repos: ["shop"] });
    await call(env, "PUT", "/_pool/apps/logs", { repos: ["lb-*"] });
    await call(env, "PUT", "/_pool/apps/mainnet", { repos: ["shop"], network: "base" });
    await call(env, "PUT", "/_pool/apps/paused", { repos: ["shop"] });
    await call(env, "POST", "/_pool/apps/paused/pause");
    await call(env, "PUT", "/_pool/dedicated/own", { url: "https://own.example", repos: ["shop"] });
    const directory = env.DIRECTORY.get("directory");
    const followers = (network, ...moved) => directory.followers(network, moved.map(([publisher, repo]) => ({ publisher, repo })));

    expect(await followers("baseSepolia", [ALICE.toUpperCase().replace("0X", "0x"), "notes"])).toEqual(["mine"]);
    expect(await followers("baseSepolia", [BOB, "shop"])).toEqual(["any-shop"]);
    expect(await followers("baseSepolia", [BOB, "lb-alerts"], [ALICE, "notes"])).toEqual(["logs", "mine"]);
    expect(await followers("base", [BOB, "shop"])).toEqual(["mainnet"]);
    expect(await followers("baseSepolia", [BOB, "nothing"])).toEqual([]);
});

test("the watcher wakes only the apps whose repos moved; between wakes, apps run only on the backstop", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [{ id: "oak-table", type: "item", payload: { title: "oak table" } }]);
    await alice.initRepo("blog");
    await alice.uploadBatch("blog", [{ id: "first-post", type: "post", payload: { title: "first post" } }]);
    const env = poolEnv();
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] });
    await call(env, "PUT", "/_pool/apps/blog", { repos: ["blog"] });
    const [shop, blog] = await Promise.all(["shop", "blog"].map((n) => env.APPS.instance(n)));
    shop.runOpts = blog.runOpts = { fangorn: indexer };

    // Made: the network's watcher started with them, and each app runs once to catch up, then waits for the backstop.
    const watcher = await env.WATCHERS.instance("baseSepolia");
    watcher.runOpts = { fangorn: indexer };
    expect(await watcher.ctx.storage.getAlarm()).toBeLessThanOrEqual(Date.now());
    await shop.alarm();
    await blog.alarm();
    expect(await status(env, "shop")).toMatchObject({ records: 1, embedded: 1 });
    const idle = await alarmsOf(env, "shop", "blog");
    for (const ms of Object.values(idle)) expect(ms).toBeGreaterThan(BACKSTOP_EVERY - 5_000);

    // The watcher's first run reads the last 2 × MARGIN blocks (here: the whole short log): both are woken, once.
    await watcher.alarm();
    expect(await watcher.ctx.storage.getAlarm()).toBeGreaterThan(Date.now());
    expect((await (await call(env, "GET", "/_pool/watch")).json()).watchers).toMatchObject([{ network: "baseSepolia", running: true, lastError: null, totals: { woken: 2, failed: 0 } }]);
    await shop.alarm();
    await blog.alarm();

    // A publish to shop: the next watcher run wakes shop, not blog. Shop's woken run restitches without asking the chain.
    await alice.uploadBatch("shop", [{ id: "pine-chair", type: "item", payload: { title: "pine chair" } }]);
    await watcher.alarm();
    let at = await alarmsOf(env, "shop", "blog");
    expect(at.shop).toBeLessThanOrEqual(0);
    expect(at.blog).toBeGreaterThan(BACKSTOP_EVERY - 5_000);
    expect(await shop.ctx.storage.get("woken")).toBe(1);
    await shop.alarm();
    expect((await get(env, "https://shop.pool.test/view.json")).records.map((r) => r.id)).toEqual(["oak-table", "pine-chair"]);
    expect(await shop.ctx.storage.get("woken")).toBeUndefined();
    // Its gist, made by its first run moments ago, is remade at most every CENTROIDS_EVERY (10 minutes): the next run
    // is when the new one is due, then the backstop.
    const gistDue = (await alarmsOf(env, "shop")).shop;
    expect(gistDue).toBeGreaterThan(5 * 60_000);
    expect(gistDue).toBeLessThanOrEqual(10 * 60_000);
    shop.runOpts = { fangorn: indexer, now: () => Date.now() + gistDue };
    await shop.alarm();
    expect((await get(env, "https://shop.pool.test/centroids.json")).records).toBe(2);
    expect((await alarmsOf(env, "shop")).shop).toBeGreaterThan(BACKSTOP_EVERY - 5_000);
    shop.runOpts = { fangorn: indexer };

    // Read again within the margin, the same entries don't wake anyone a second time.
    await watcher.alarm();
    at = await alarmsOf(env, "shop", "blog");
    expect(at.shop).toBeGreaterThan(BACKSTOP_EVERY - 5_000);
    expect(at.blog).toBeGreaterThan(BACKSTOP_EVERY - 5_000);

    // A paused app isn't woken.
    await call(env, "POST", "/_pool/apps/blog/pause");
    await alice.uploadBatch("blog", [{ id: "second-post", type: "post", payload: { title: "second post" } }]);
    await watcher.alarm();
    expect(await blog.ctx.storage.getAlarm()).toBeNull();
    expect(await blog.ctx.storage.get("woken")).toBeUndefined();
});

test("an app runs again in RUN_EVERY while it has work left; a woken run that fails keeps its wake", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", Array.from({ length: 430 }, (_, i) => ({ id: `item-${i}`, type: "item", payload: { title: `item number ${i}` } })));
    const env = poolEnv({ cache: false });
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] });
    const shop = await env.APPS.instance("shop");
    shop.runOpts = { fangorn: indexer };

    // 430 records, 400 embedded a run: the next run is in a minute, and the one after that waits for the backstop.
    await shop.alarm();
    expect(await status(env, "shop")).toMatchObject({ records: 430, embedded: 400 });
    let next = (await alarmsOf(env, "shop")).shop;
    expect(next).toBeGreaterThan(RUN_EVERY - 5_000);
    expect(next).toBeLessThanOrEqual(RUN_EVERY);
    await shop.alarm();
    expect(await status(env, "shop")).toMatchObject({ embedded: 430 });
    expect((await alarmsOf(env, "shop")).shop).toBeGreaterThan(BACKSTOP_EVERY - 5_000);

    // Woken, and the run fails: the wake stays (the retry restitches too), and the retry is in RUN_EVERY, not now.
    expect(await shop.wake()).toBe(true);
    shop.runOpts = { fangorn: { getRegistry: () => { throw new Error("rpc down"); } } };
    await shop.alarm();
    expect(await status(env, "shop")).toMatchObject({ lastError: "rpc down" });
    expect(await shop.ctx.storage.get("woken")).toBe(1);
    next = (await alarmsOf(env, "shop")).shop;
    expect(next).toBeGreaterThan(RUN_EVERY - 5_000);
    expect(next).toBeLessThanOrEqual(RUN_EVERY);

    // Woken again while a run is out: the next run is now.
    const registryOf = indexer.getRegistry.bind(indexer);
    indexer.getRegistry = () => { const r = registryOf(); return Object.assign(Object.create(r), { clock: async () => { await shop.wake(); return r.clock(); } }); };
    shop.runOpts = { fangorn: indexer };
    await shop.alarm();
    expect((await alarmsOf(env, "shop")).shop).toBeLessThanOrEqual(0);
    expect(await shop.ctx.storage.get("woken")).toBe(2);
});

test("/_pool/watch: operators only; the watchers of the networks apps are on, and POST starts any that stopped", async () => {
    const env = poolEnv();
    expect(await (await call(env, "GET", "/_pool/watch")).json()).toEqual({ watchers: [] });
    expect((await call(env, "GET", "/_pool/watch", undefined, "wrong")).status).toBe(401);
    expect((await asOwner(env, ALICE, "GET", "/_pool/watch")).status).toBe(403);
    await call(env, "PUT", "/_pool/apps/mainnet", { repos: ["shop"], network: "base" });
    const base = await env.WATCHERS.instance("base");
    await base.ctx.storage.deleteAlarm(); // as if it had stopped
    await env.DIRECTORY.get("directory").add("old", { runtime: "pool", meta: { network: "baseSepolia", repos: ["x"] } });
    expect((await (await call(env, "GET", "/_pool/watch")).json()).watchers).toEqual([
        expect.objectContaining({ network: "base", running: false }), { network: "baseSepolia", running: false }]);
    const started = await (await call(env, "POST", "/_pool/watch")).json();
    expect(started.watchers.map((w) => [w.network, w.running])).toEqual([["base", true], ["baseSepolia", true]]);
});

test("after a deploy, an app's next run starts its network's watcher; one that stopped is started again", async () => {
    const net = memoryNetwork();
    const indexer = await net.client();
    const env = poolEnv();
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] });
    const shop = await env.APPS.instance("shop"), watcher = await env.WATCHERS.instance("baseSepolia");
    shop.runOpts = { fangorn: indexer };
    await watcher.ctx.storage.deleteAlarm(); // not running (never started since the deploy that adds it, or stopped)
    await shop.alarm();
    expect(await watcher.ctx.storage.getAlarm()).toBeLessThanOrEqual(Date.now());
    expect(env.WATCHERS.instance("base")).toBeUndefined(); // only its own network's
});


// Ways an app could be left stale until its backstop run.

test("reconfiguring an idle app runs it now, on its new repos; the same config again leaves its alarm alone", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [{ id: "oak-table", type: "item", payload: { title: "oak table" } }]);
    await alice.initRepo("blog");
    await alice.uploadBatch("blog", [{ id: "first-post", type: "post", payload: { title: "first post" } }]);
    const env = poolEnv();
    await call(env, "PUT", "/_pool/apps/mine", { repos: ["shop"] });
    const mine = await env.APPS.instance("mine");
    mine.runOpts = { fangorn: indexer };
    await mine.alarm();
    expect((await alarmsOf(env, "mine")).mine).toBeGreaterThan(BACKSTOP_EVERY - 5_000); // idle

    // It switches to blog, whose last move came before: no watcher will wake it for that.
    await call(env, "PUT", "/_pool/apps/mine", { repos: ["blog"] });
    expect((await alarmsOf(env, "mine")).mine).toBeLessThanOrEqual(0);
    await mine.alarm();
    expect((await get(env, "https://mine.pool.test/view.json")).records.map((r) => r.id)).toEqual(["first-post"]);

    const at = await mine.ctx.storage.getAlarm();
    await call(env, "PUT", "/_pool/apps/mine", { repos: ["blog"] });
    expect(await mine.ctx.storage.getAlarm()).toBe(at);
});

test("a watcher stopped while waking apps wakes the rest when it runs again", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [{ id: "oak-table", type: "item", payload: { title: "oak table" } }]);
    await alice.initRepo("blog");
    await alice.uploadBatch("blog", [{ id: "first-post", type: "post", payload: { title: "first post" } }]);
    const env = poolEnv();
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] });
    await call(env, "PUT", "/_pool/apps/blog", { repos: ["blog"] });
    const [shop, blog] = await Promise.all(["shop", "blog"].map((n) => env.APPS.instance(n)));
    const watcher = await env.WATCHERS.instance("baseSepolia");
    watcher.runOpts = { fangorn: indexer };

    // The log is read, then the invocation stops before any app is woken.
    watcher.wakeSome = async () => { throw new Error("invocation stopped"); };
    await watcher.alarm();
    expect(await shop.ctx.storage.get("woken")).toBeUndefined();
    expect((await (await call(env, "GET", "/_pool/watch")).json()).watchers).toMatchObject([{ network: "baseSepolia", queued: 2 }]);

    delete watcher.wakeSome;
    await watcher.alarm();
    expect(await shop.ctx.storage.get("woken")).toBe(1);
    expect(await blog.ctx.storage.get("woken")).toBe(1);
});

test("a wake that comes in while a woken run funds its gas runs the app again now", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [{ id: "oak-table", type: "item", payload: { title: "oak table" } }]);
    const env = poolEnv();
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] });
    const shop = await env.APPS.instance("shop");
    shop.runOpts = { fangorn: indexer };
    await shop.alarm();

    // Woken; the run indexes (done with that wake), then funds its gas, and a second wake comes in meanwhile.
    expect(await shop.wake()).toBe(true);
    await shop.ctx.storage.delete("gas"); // its gas is due a check
    let funded = 0;
    shop.fund = async () => { funded++; await shop.wake(); return null; };
    await shop.alarm();
    expect(funded).toBe(1);
    expect(await shop.ctx.storage.get("woken")).toBe(1);
    expect((await alarmsOf(env, "shop")).shop).toBeLessThanOrEqual(0);
});

test("a woken run whose RPC lags the watcher's keeps the wake until it reaches the publish", async () => {
    const net = memoryNetwork();
    const [alice, indexer, watching] = await Promise.all([net.client(), net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [{ id: "oak-table", type: "item", payload: { title: "oak table" } }]);
    const env = poolEnv();
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] });
    const shop = await env.APPS.instance("shop"), watcher = await env.WATCHERS.instance("baseSepolia");
    shop.runOpts = { fangorn: indexer };
    watcher.runOpts = { fangorn: watching };
    await shop.alarm();
    await watcher.alarm(); // its first run wakes shop for the log so far
    await shop.alarm();
    const view = async () => (await get(env, "https://shop.pool.test/view.json")).records.map((r) => r.id);
    expect(await view()).toEqual(["oak-table"]);

    // The app's RPC stays a block behind the publish the watcher sees.
    const lagged = await indexer.getRegistry().clock();
    await alice.uploadBatch("shop", [{ id: "pine-chair", type: "item", payload: { title: "pine chair" } }]);
    const registryOf = indexer.getRegistry.bind(indexer), restitch = indexer.restitch.bind(indexer);
    indexer.getRegistry = () => { const r = registryOf(); return Object.assign(Object.create(r), { clock: async () => lagged, log: (f, from, to) => r.log(f, from, to > lagged ? lagged : to) }); };
    indexer.restitch = (patterns, prev, upTo) => restitch(patterns, prev, upTo == null || upTo > lagged ? lagged : upTo);
    expect(await watching.getRegistry().clock()).toBeGreaterThan(lagged);
    await watcher.alarm();
    expect((await alarmsOf(env, "shop")).shop).toBeLessThanOrEqual(0);

    // Its woken run can't see the publish yet: the wake stays, and it tries again in RUN_EVERY, not on the backstop.
    await shop.alarm();
    expect(await view()).toEqual(["oak-table"]);
    expect((await alarmsOf(env, "shop")).shop).toBeLessThanOrEqual(RUN_EVERY);

    // Its RPC catches up, with nothing else published: the watcher doesn't wake it again, and the next run indexes it.
    indexer.getRegistry = registryOf;
    indexer.restitch = restitch;
    await watcher.alarm();
    await shop.alarm();
    expect(await view()).toEqual(["oak-table", "pine-chair"]);
    expect(await shop.ctx.storage.get("woken")).toBeUndefined();
});

test("an app the watcher couldn't wake is woken by a later watcher run", async () => {
    const net = memoryNetwork();
    const [alice, indexer] = await Promise.all([net.client(), net.client()]);
    await alice.initRepo("shop");
    await alice.uploadBatch("shop", [{ id: "oak-table", type: "item", payload: { title: "oak table" } }]);
    await alice.initRepo("blog");
    await alice.uploadBatch("blog", [{ id: "first-post", type: "post", payload: { title: "first post" } }]);
    const env = poolEnv();
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"] });
    await call(env, "PUT", "/_pool/apps/blog", { repos: ["blog"] });
    const [shop, blog] = await Promise.all(["shop", "blog"].map((n) => env.APPS.instance(n)));
    const watcher = await env.WATCHERS.instance("baseSepolia");
    watcher.runOpts = { fangorn: indexer };

    // Blog's wake fails once (its Durable Object overloaded, say); shop's goes through.
    blog.wake = async () => { delete blog.wake; throw new Error("overloaded"); };
    await watcher.alarm();
    expect(await shop.ctx.storage.get("woken")).toBe(1);
    expect(await blog.ctx.storage.get("woken")).toBeUndefined();
    expect((await (await call(env, "GET", "/_pool/watch")).json()).watchers).toMatchObject([{ totals: { woken: 1, failed: 1 } }]);
    expect(await watcher.ctx.storage.getAlarm()).toBeGreaterThan(Date.now() + 30_000); // tried again in a minute, not in a second

    // With nothing else published, a later run wakes it.
    await watcher.alarm();
    expect(await blog.ctx.storage.get("woken")).toBe(1);
    expect(await shop.ctx.storage.get("woken")).toBe(1); // not woken twice
});


// The shared log (src/pool/log.js): the watcher reads the registry's log once, and every app's run takes it from there.

/** `n` apps, each following its own repo, on the watcher's log; `reads` is every log read that reached the chain. */
async function sharedPool(n) {
    const net = memoryNetwork(), reads = [], rpc = { fail: null, hide: null };
    const alice = await net.client();
    class Counted extends MemRegistry {
        async log(filter, from, to) {
            reads.push({ by: this.by, from, to });
            const error = rpc.fail?.(from, to);
            if (error) throw new Error(error === true ? "429" : error);
            return (await super.log(filter, from, to)).filter((e) => !rpc.hide?.(e));
        }
        // The ledger keeps a root per entry; the tests also move its clock on without one.
        async logRoot(at = this.ledger.t) { return this.ledger.logRoots[this.ledger.entries.filter((e) => e.t <= at).length]; }
    }
    const client = (by, wrap = (r) => r) => net.client(undefined, function (...a) { return wrap(Object.assign(new Counted(...a), { by })); });
    const env = poolEnv(), apps = [];
    const add = async (name, config) => {
        await call(env, "PUT", `/_pool/apps/${name}`, config);
        const app = await env.APPS.instance(name);
        app.runOpts = { fangorn: await client("app", (r) => sharedRegistry(r, env.WATCHERS.get("baseSepolia"), name)), step: 2n ** 52n };
        return app;
    };
    for (let i = 0; i < n; i++) {
        await alice.initRepo(`repo-${i}`);
        await alice.uploadBatch(`repo-${i}`, [{ id: "one", type: "item", payload: { title: `one of ${i}` } }]);
        apps.push(await add(`app-${i}`, { repos: [`repo-${i}`] }));
    }
    const watcher = await env.WATCHERS.instance("baseSepolia");
    watcher.runOpts = { fangorn: await client("watcher") };
    const log = async () => (await watcher.status()).log;
    const publish = (repo, id) => alice.uploadBatch(repo, [{ id, type: "item", payload: { title: id } }]);
    return { net, alice, env, apps, watcher, reads, rpc, log, add, publish };
}
/** How long until a Durable Object's next alarm (ms). */
const waitOf = async (o) => (await o.ctx.storage.getAlarm()) - Date.now();
const failuresOf = async (o) => Object.fromEntries(await o.ctx.storage.get(["fails", "mismatches", "waiting"]));

test("apps read the log from the watcher: the chain's log is read once, however many apps there are", async () => {
    const { env, apps, watcher, reads, log, publish } = await sharedPool(5);
    // Before the watcher's first read an app waits; it doesn't read the chain itself.
    await apps[0].alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 0, lastError: null, waiting: expect.stringContaining("hasn't read the chain yet") });
    await watcher.alarm();
    for (const app of apps) await app.alarm();
    for (let i = 0; i < 5; i++) {
        expect(await status(env, `app-${i}`)).toMatchObject({ records: 1, lastError: null });
        expect(await status(env, `app-${i}`)).not.toHaveProperty("waiting");
    }
    expect(reads.filter((r) => r.by === "app")).toEqual([]);
    expect(reads.length).toBe(1);
    expect((await log()).entries).toBeGreaterThanOrEqual(5);

    await publish("repo-3", "two");
    await watcher.alarm();
    await apps[3].alarm();
    expect(await status(env, "app-3")).toMatchObject({ records: 2, lastError: null });
    expect(reads.filter((r) => r.by === "app")).toEqual([]);
});

test("an app that needs older log waits without failing, and is woken as soon as it's read", async () => {
    const { net, env, apps: [app], watcher, log } = await sharedPool(1);
    net.ledger.t += 400_000n; // 8 windows since the app's repo last moved
    await watcher.alarm();
    for (let i = 0; i < 4; i++) await app.alarm();
    expect(await failuresOf(app)).toEqual({ waiting: expect.stringContaining("still reading the log from block") });
    expect(await status(env, "app-0")).toMatchObject({ lastError: null });
    expect(await waitOf(app)).toBeGreaterThan(50_000); // a minute, not a backoff: but it won't come to that
    expect(await waitOf(watcher)).toBeLessThanOrEqual(1_000); // it's asked for now, not in a minute
    await watcher.alarm();
    expect(await log()).toMatchObject({ waiting: 1 });
    expect(await waitOf(app)).toBeGreaterThan(50_000);
    await watcher.alarm();
    expect(await log()).toMatchObject({ waiting: 0, wanted: null });
    expect(await waitOf(app)).toBeLessThanOrEqual(0);
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 1, lastError: null });
    expect(await failuresOf(app)).toEqual({});
});

test("older entries are read back a window at a time: a rate limit partway keeps what was read, and the wait grows only without progress", async () => {
    const { net, env, apps: [app], watcher, reads, rpc, log } = await sharedPool(1);
    net.ledger.t += 400_000n;
    await watcher.alarm();
    await app.alarm();
    const start = BigInt((await log()).from);

    // The RPC serves one window a run, then refuses: each run gets further, so the wait stays the first one.
    let served;
    rpc.fail = (_, to) => to < start && served++ >= 1;
    for (let i = 1; i <= 4; i++) {
        served = 0;
        await watcher.ctx.storage.put("fillAt", 0);
        await watcher.alarm();
        expect(BigInt((await log()).from)).toBe(start - BigInt(i) * 50_000n);
        expect(await watcher.ctx.storage.get("fillFails")).toBe(1);
        expect(await waitOf(watcher)).toBeLessThanOrEqual(20_000);
    }
    expect(await log()).toMatchObject({ error: "429" });
    expect(await watcher.status()).toMatchObject({ lastError: null }); // the newest entries are still read
    const before = reads.length;
    await watcher.alarm(); // not tried again before its wait is over
    expect(reads.slice(before).every((r) => r.to >= start)).toBe(true);

    // Refused outright, it waits longer each time.
    rpc.fail = (_, to) => to < start;
    for (let i = 0; i < 5; i++) { await watcher.ctx.storage.put("fillAt", 0); await watcher.alarm(); }
    expect((await watcher.ctx.storage.get("fillAt")) - Date.now()).toBeGreaterThan(2 * 60_000);

    // Served again: it goes on from where it stopped, and the app catches up.
    rpc.fail = null;
    await watcher.ctx.storage.put("fillAt", 0);
    reads.length = 0;
    await watcher.alarm();
    expect(reads.every((r) => r.to < start - 200_000n || r.to >= start)).toBe(true);
    expect(await waitOf(app)).toBeLessThanOrEqual(0);
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 1, lastError: null });
});

test("an RPC that prunes old logs: what it has is read, an app that needs more is told, and others aren't held up", async () => {
    const { net, alice, env, apps: [old], watcher, rpc, log, add, publish } = await sharedPool(1);
    net.ledger.t += 100_000n;
    await alice.initRepo("later");
    await publish("later", "one");
    const first = net.ledger.t - 10n; // the RPC's oldest block
    net.ledger.t += 170_000n;
    const later = await add("later", { repos: ["later"] });
    rpc.fail = (from) => from < first && `pruned history unavailable: requested ${from}, earliest available ${first}`;
    await watcher.alarm();
    await old.alarm(); // from block 0: gone
    await watcher.alarm();
    expect(await log()).toMatchObject({ floor: first.toString(), error: null });
    await old.alarm();
    expect((await status(env, "app-0")).lastError).toMatch(new RegExp(`no log before block ${first}`));

    // The later app's index stopped within what the RPC has.
    await watcher.readLog("later", {}, first + 5n, net.ledger.t, null);
    await watcher.alarm();
    expect(BigInt((await log()).from)).toBeLessThanOrEqual(first + 5n);
    expect(BigInt((await log()).from)).toBeGreaterThanOrEqual(first);
    expect(await log()).toMatchObject({ error: null });
    expect(await waitOf(later)).toBeLessThanOrEqual(0); // woken
    // A want nobody renews is dropped.
    await watcher.want("gone", first);
    watcher.rows("UPDATE wants SET asked = 0 WHERE app = 'gone'");
    expect((await log()).wanted).toBeNull();
});

test("a watcher and an app that keep failing wait longer each time, and go back to normal once they work", async () => {
    const { apps: [app], watcher, rpc } = await sharedPool(1);
    rpc.fail = () => true;
    app.runOpts = { fangorn: { getRegistry: () => { throw new Error("rpc down"); } } };
    for (const o of [watcher, app]) {
        await o.alarm();
        expect(await waitOf(o)).toBeLessThanOrEqual(60_000);
        for (let i = 0; i < 4; i++) await o.alarm();
        expect(await waitOf(o)).toBeGreaterThan(4.9 * 60_000); // 5 in a row: 16 minutes (10 at most for the watcher), less up to half
    }
    // An app that asks for log meanwhile doesn't cut the watcher's wait short.
    await watcher.want("app-0", 0n);
    expect(await waitOf(watcher)).toBeGreaterThan(4.8 * 60_000);
    rpc.fail = null;
    await watcher.alarm();
    expect(await waitOf(watcher)).toBeLessThanOrEqual(60_000);
    expect(await watcher.ctx.storage.get("fails")).toBeUndefined();
});

test("a new config, or a resume, forgets earlier failures; a removed app's last run leaves nothing behind", async () => {
    const { env, apps: [app] } = await sharedPool(1);
    const broken = { fangorn: { getRegistry: () => { throw new Error("rpc down"); } } };
    app.runOpts = broken;
    for (let i = 0; i < 7; i++) await app.alarm();
    expect(await failuresOf(app)).toEqual({ fails: 7 });
    await call(env, "PUT", "/_pool/apps/app-0", { repos: ["repo-0", "more"] });
    expect(await failuresOf(app)).toEqual({});
    await app.alarm();
    expect(await waitOf(app)).toBeLessThanOrEqual(60_000);
    await call(env, "POST", "/_pool/apps/app-0/pause");
    await call(env, "POST", "/_pool/apps/app-0/resume");
    expect(await failuresOf(app)).toEqual({});
    app.runOpts = { fangorn: { getRegistry: () => ({ clock: async () => { await app.remove(); throw new Error("rpc down"); } }) } };
    await app.alarm();
    expect((await app.ctx.storage.list()).size).toBe(0);
    expect(await app.ctx.storage.getAlarm()).toBeNull();
});

test("run now, after a publish, has the watcher read the chain now: the publish is indexed without waiting a minute", async () => {
    const { env, apps: [app], watcher, publish, rpc } = await sharedPool(1);
    await watcher.alarm();
    await app.alarm();
    await publish("repo-0", "two");
    expect(await waitOf(watcher)).toBeGreaterThan(50_000);
    // Moments after a read it waits a little, so a burst of publishes doesn't make a burst of reads.
    for (let i = 0; i < 20; i++) await call(env, "POST", "/_pool/apps/app-0/run");
    expect(await waitOf(watcher)).toBeGreaterThan(8_000);
    expect(await waitOf(watcher)).toBeLessThanOrEqual(10_000);
    await watcher.ctx.storage.put("readAt", Date.now() - 30_000);
    await call(env, "POST", "/_pool/apps/app-0/run");
    expect(await waitOf(watcher)).toBeLessThanOrEqual(0);
    await app.alarm(); // before the watcher got there: nothing new yet
    expect(await status(env, "app-0")).toMatchObject({ records: 1 });
    // The first read reaches a backend that doesn't have it yet: it looks again within seconds.
    rpc.hide = (e) => e.t === 3n;
    await watcher.alarm();
    expect(await waitOf(watcher)).toBeLessThanOrEqual(10_000);
    rpc.hide = null;
    await watcher.alarm();
    expect(await waitOf(app)).toBeLessThanOrEqual(0);
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 2, lastError: null });
    await watcher.alarm();
    expect(await waitOf(watcher)).toBeGreaterThan(50_000); // and back to once a minute
});

test("an entry the watcher missed: an idle app's own check finds it, the watcher reads that stretch again, and the rest of the log stays", async () => {
    const { net, env, apps: [app, other], watcher, rpc, log, reads, publish } = await sharedPool(2);
    await watcher.alarm();
    await app.alarm();
    await other.alarm();
    // The RPC leaves out a publish for as long as the watcher's reads overlap it.
    await publish("repo-0", "two");
    const missed = net.ledger.t;
    rpc.hide = (e) => e.t === missed;
    await watcher.alarm();
    net.ledger.t += 10_000n;
    await watcher.alarm();
    rpc.hide = null;
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 1, lastError: null }); // it can't know yet
    const kept = (await log()).entries;

    await app.ctx.storage.delete("auditAt"); // six hours later
    for (let i = 0; i < 2; i++) await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 1, lastError: expect.stringContaining("log root") });
    expect(await log()).toMatchObject({ repairing: false }); // it may only be the newest entries: not yet
    await app.alarm();
    expect(await log()).toMatchObject({ repairing: true, entries: kept }); // nothing thrown away
    reads.length = 0;
    await watcher.alarm();
    expect(reads.every((r) => r.from >= missed - 1n)).toBe(true); // only since the app's stitch
    expect(await log()).toMatchObject({ repairing: false, entries: kept + 1 });
    await watcher.alarm(); // wakes who follows it
    expect(await waitOf(app)).toBeLessThanOrEqual(0);
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 2, lastError: null });
    expect(await failuresOf(app)).toEqual({});
});

test("mismatches are counted apart from other failures, and an app whose own stitch is wrong doesn't disturb the log", async () => {
    const { net, env, apps: [app, other], watcher, log, publish } = await sharedPool(2);
    await watcher.alarm();
    await app.alarm();
    net.ledger.t += 10_000n;
    await watcher.alarm();
    const kept = await log(), stitch = app.stitch();
    await app.ctx.storage.put("fails", 5); // failures of another kind before it
    const engine = app.runOpts.fangorn.engine, read = engine.readStitch.bind(engine);
    engine.readStitch = async (cid) => { const s = await read(cid); return { ...s, n: s.n + 1 }; };
    await publish("repo-0", "two");
    await watcher.alarm();
    await app.alarm();
    expect(await app.ctx.storage.get("mismatches")).toBe(1);
    expect(await log()).toMatchObject({ repairing: false });
    for (let i = 0; i < 2; i++) await app.alarm();
    expect(await log()).toMatchObject({ repairing: true, entries: kept.entries + 1, from: kept.from });
    await other.alarm(); // meanwhile the others read on
    expect(await status(env, "app-1")).toMatchObject({ records: 1, lastError: null });
    await watcher.alarm();
    expect(await log()).toMatchObject({ repairing: false, entries: kept.entries + 1, from: kept.from });
    // Nothing was wrong, so the next time it asks is an hour off, then longer.
    expect(await watcher.askRepair("app-0", stitch.t)).toBe(false);
    expect(watcher.rows("SELECT next FROM repairs WHERE app = 'app-0'")[0].next - Date.now()).toBeGreaterThan(59 * 60_000);
    // That's the app's own wait: another's request goes ahead.
    expect(await watcher.askRepair("app-1", stitch.t)).toBe(true);
});

test("a stopped watcher shows: an app's own check fails, instead of finding nothing new forever", async () => {
    const { env, apps: [app], watcher } = await sharedPool(1);
    await watcher.alarm();
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ lastError: null });
    await watcher.ctx.storage.put("readAt", Date.now() - 60 * 60_000);
    await app.alarm(); // checked moments ago: not again until the backstop
    expect(await status(env, "app-0")).toMatchObject({ lastError: null });
    await app.ctx.storage.delete("auditAt");
    await app.alarm();
    expect((await status(env, "app-0")).lastError).toMatch(/watcher hasn't read the chain since/);
});

test("an entry whose block was replaced leaves the kept log, once the chain has gone without it for a while", async () => {
    const { net, env, apps: [app], watcher, log, publish } = await sharedPool(1);
    await watcher.alarm();
    await app.alarm();
    // Seen at one log index, then the same transaction lands at another.
    const ghost = { publisher: ALICE, repo: "ghost", pos: 1, parent: "0x0", head: "0x1", t: net.ledger.t, timestamp: 1n, index: 9n, id: "0xabc:7" };
    watcher.keep([ghost]);
    const { entries } = await log();
    await watcher.alarm();
    expect((await log()).entries).toBe(entries); // a lagging backend may have left it out
    watcher.rows("UPDATE log SET missing = missing - 60000 WHERE id = '0xabc:7'");
    await watcher.alarm();
    expect((await log()).entries).toBe(entries - 1);
    await publish("repo-0", "two");
    await watcher.alarm();
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 2, lastError: null });
    // One that's back is kept.
    const id = watcher.rows("SELECT id FROM log LIMIT 1")[0].id;
    watcher.rows("UPDATE log SET missing = 1 WHERE id = ?", id);
    await watcher.alarm();
    expect(watcher.rows("SELECT missing FROM log WHERE id = ?", id)).toEqual([{ missing: null }]);
});

test("an entry left out by one late read is looked at again, and dropped if it's gone", async () => {
    const { net, watcher, log } = await sharedPool(1);
    await watcher.alarm();
    watcher.keep([{ publisher: ALICE, repo: "ghost", pos: 1, parent: "0x0", head: "0x1", t: net.ledger.t, timestamp: 1n, index: 9n, id: "0xabc:7" }]);
    const { entries } = await log();
    net.ledger.t += 3_000n; // the next read comes ten minutes later: well past the usual overlap
    await watcher.alarm();
    expect((await log()).entries).toBe(entries);
    watcher.rows("UPDATE log SET missing = missing - 60000 WHERE id = '0xabc:7'");
    await watcher.alarm();
    expect((await log()).entries).toBe(entries - 1);
});

/** A pool whose log goes back `windows` windows, with a missed publish to repo-0 in the newest of them. */
async function missedPublish(windows) {
    const p = await sharedPool(2), { net, watcher, rpc, publish, apps } = p;
    await watcher.alarm();
    for (const app of apps) await app.alarm();
    for (let i = 1; i < windows; i++) { net.ledger.t += 50_000n; await watcher.alarm(); await watcher.alarm(); }
    await publish("repo-0", "two");
    const missed = net.ledger.t;
    rpc.hide = (e) => e.t === missed;
    net.ledger.t += 10_000n;
    await watcher.alarm();
    rpc.hide = null;
    return { ...p, missed };
}

test("a repair stopped partway still wakes the apps for what it had found", async () => {
    const { env, apps: [app], watcher, rpc, log, missed } = await missedPublish(3);
    const { entries } = await log();
    expect(await watcher.askRepair("app-0", null)).toBe(true);
    rpc.fail = (_, to) => to < missed - 45_000n; // its first window is served, the next isn't
    await watcher.alarm();
    expect(await log()).toMatchObject({ repairing: true, entries: entries + 1, error: "429" });
    await watcher.alarm();
    expect(await waitOf(app)).toBeLessThanOrEqual(0);
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 2, lastError: null });
});

test("a repair ends where the RPC's log does, and leaves the next one free to start", async () => {
    const { watcher, rpc, log, missed } = await missedPublish(3);
    const { entries } = await log(), first = missed - 60_000n;
    rpc.fail = (from) => from < first && `pruned history unavailable: requested ${from}, earliest available ${first}`;
    expect(await watcher.askRepair("app-0", null)).toBe(true);
    await watcher.alarm();
    expect(await log()).toMatchObject({ repairing: false, entries: entries + 1, error: null });
    expect(await watcher.askRepair("app-1", null)).toBe(true);
    // An RPC that doesn't say how far back it goes.
    rpc.fail = (from) => from < first && "history has been pruned for this block";
    await watcher.alarm();
    expect(await log()).toMatchObject({ repairing: false, entries: entries + 1, error: null });
});

test("a repair runs while older log someone else wants is refused, and drops nothing on one incomplete answer", async () => {
    const { watcher, rpc, log, reads, missed } = await missedPublish(2);
    const { entries, from } = await log();
    watcher.setSpan("from", 1n); // as if the log before that had never been read
    await watcher.want("app-9", 0n);
    rpc.fail = (a) => a < 1n;
    const kept = watcher.rows("SELECT count(*) AS n FROM log WHERE block >= 1")[0].n;
    expect(await watcher.askRepair("app-0", null)).toBe(true);
    // The first answer for the window with the older entries leaves them all out; the second doesn't.
    let left = null;
    rpc.hide = () => { const r = reads.at(-1); left ??= r.to < missed ? r : null; return r === left; };
    await watcher.alarm();
    expect(left).not.toBeNull();
    expect(await log()).toMatchObject({ repairing: false, error: "429" });
    expect(watcher.rows("SELECT count(*) AS n FROM log WHERE block >= 1")[0].n).toBe(kept + 1);
    expect(entries).toBe(kept);
    expect(from).toBe("0");
});

test("an idle app whose stitch is older than the RPC's log isn't failed for it; a failed check doesn't undo the run", async () => {
    const { net, env, apps: [app], watcher } = await sharedPool(1);
    await watcher.alarm();
    await app.alarm();
    net.ledger.t += 200_000n;
    watcher.rows("DELETE FROM log");
    watcher.setSpan("from", net.ledger.t - 100n);
    watcher.setSpan("floor", net.ledger.t - 100n);
    await watcher.ctx.storage.put({ cursor: net.ledger.t.toString(), floorAt: Date.now(), floorOn: "public" });
    // Its gate passed recently.
    app.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('checked', ?)", JSON.stringify((net.ledger.t - 50n).toString()));
    await app.ctx.storage.delete("auditAt");
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ lastError: null });
    expect(await app.ctx.storage.get("auditAt")).toBeGreaterThan(Date.now() - 5_000);

    let funded = 0;
    app.fund = async () => { funded++; };
    await app.ctx.storage.delete(["auditAt", "gas"]);
    await watcher.ctx.storage.put("readAt", Date.now() - 60 * 60_000);
    for (let i = 0; i < 3; i++) await app.alarm();
    expect(funded).toBe(3);
    expect(await app.ctx.storage.get("fails")).toBe(3); // and the wait still grows
});

test("a long log is served in pages, whole and in order", async () => {
    const { net, env, apps: [app], watcher, publish } = await sharedPool(1);
    for (let i = 0; i < 6; i++) await publish("repo-0", `more-${i}`);
    await watcher.alarm();
    watcher.page = 3;
    const asked = [], readLog = watcher.readLog.bind(watcher);
    watcher.readLog = async (...a) => { asked.push(a[4]); return readLog(...a); };
    const registry = app.runOpts.fangorn.getRegistry();
    expect(await registry.log({}, 0n, net.ledger.t)).toEqual(net.ledger.entries);
    expect(asked.length).toBe(Math.floor(net.ledger.entries.length / 3) + 1);
    await app.alarm();
    expect(await status(env, "app-0")).toMatchObject({ records: 7, lastError: null });
});

/** Runs `fn(asked)` with a stand-in for every RPC: `answer(url, method)` gives a result, or throws to refuse. `logged` is console.error's output. */
async function withRpc(answer, fn) {
    const fetched = globalThis.fetch, error = console.error, asked = [], logged = [];
    globalThis.fetch = async (u, init) => {
        const url = String(u?.url ?? u), { id, method } = JSON.parse(init?.body ?? (await u.text()));
        asked.push([url, method]);
        try { return Response.json({ jsonrpc: "2.0", id, result: answer(url, method) ?? (method === "eth_getLogs" ? [] : "0x3e8") }); }
        catch { return new Response("slow down", { status: 400 }); }
    };
    console.error = (...a) => logged.push(a.join(" "));
    try { return await fn(asked, logged); } finally { globalThis.fetch = fetched; console.error = error; }
}
const SEPOLIA = "0x14a34", own = (url) => /rpc\.example/i.test(url);
const watcherOn = async (secret, { network = "baseSepolia", ...vars } = {}) => {
    const env = Object.assign(poolEnv(), { REGISTRY_RPC_URL: secret }, vars);
    await call(env, "PUT", "/_pool/apps/shop", { repos: ["shop"], network });
    return env.WATCHERS.instance(network);
};

test("REGISTRY_RPC_URL's key stays out of logs and status, however the URL is written", async () => {
    for (const secret of ["https://rpc.example/v1/secret-key", "https://user:secret-key@rpc.example/v1/secret-key", "https://RPC.example:443/v1/secret-key", " https://rpc.example/v1?k=secret-key\n"]) {
        let down = false;
        await withRpc((_, method) => { if (down) throw 0; return method === "eth_chainId" ? SEPOLIA : null; }, async (asked, logged) => {
            const watcher = await watcherOn(secret);
            await watcher.alarm();
            expect(await watcher.status()).toMatchObject({ lastError: null, block: "1000" });
            expect(asked.length).toBeGreaterThan(1);
            expect(asked.every(([url]) => own(url))).toBe(true);
            down = true;
            await watcher.alarm();
            const { lastError } = await watcher.status();
            expect(lastError).toContain("rpc.example");
            expect(lastError + JSON.stringify(await watcher.status()) + logged.join()).not.toContain("secret-key");
            expect(logged.length).toBeGreaterThan(0);
        });
    }
    const watcher = await watcherOn("rpc.example/secret-key"); // no scheme
    expect(watcher.textOf("Failed to parse URL from rpc.example/secret-key")).not.toContain("secret-key");
});

test("REGISTRY_RPC_URL is used on its own chain only, and a network whose own RPC works doesn't depend on it", async () => {
    // Another chain's: asked which chain it is, then left alone.
    await withRpc((_, method) => (method === "eth_chainId" ? SEPOLIA : null), async (asked) => {
        const watcher = await watcherOn("https://rpc.example/key", { network: "base" });
        await watcher.alarm();
        expect(asked.filter(([url]) => own(url)).map(([, m]) => m)).toEqual(["eth_chainId"]);
        expect(await watcher.status()).toMatchObject({ lastError: null, block: "1000" });
    });
    // Down: the public RPC is used, and it's asked again next time.
    let down = true;
    await withRpc((url, method) => { if (own(url) && down) throw 0; return method === "eth_chainId" ? SEPOLIA : null; }, async (asked) => {
        const watcher = await watcherOn("https://rpc.example/key");
        await watcher.alarm();
        expect(await watcher.status()).toMatchObject({ lastError: null, block: "1000" });
        down = false; asked.length = 0;
        await watcher.alarm();
        expect(asked.every(([url]) => own(url))).toBe(true);
    });
    // It works, then stops: the public one takes over in a second, and ours gets another try later.
    down = false;
    await withRpc((url, method) => { if (own(url) && down) throw 0; return method === "eth_chainId" ? SEPOLIA : null; }, async (asked) => {
        const watcher = await watcherOn("https://rpc.example/key");
        await watcher.alarm();
        expect(watcher.rpc).toBe("own");
        down = true;
        await watcher.alarm();
        expect(await waitOf(watcher)).toBeLessThanOrEqual(1_000);
        await watcher.alarm();
        expect(await watcher.status()).toMatchObject({ lastError: null });
        asked.length = 0;
        await watcher.alarm();
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.some(([url]) => own(url))).toBe(false);
        down = false;
        watcher.ownAfter = 0;
        await watcher.alarm();
        expect(watcher.rpc).toBe("own");
    });
    // What the stand-in has pruned says nothing about ours; and a floor the public RPC set goes when ours takes over.
    down = true;
    await withRpc((url, method) => { if (own(url) && down) throw 0; return method === "eth_chainId" ? SEPOLIA : null; }, async () => {
        const watcher = await watcherOn("https://rpc.example/key");
        await watcher.alarm();
        expect(watcher.rpc).toBe("fallback");
        await watcher.want("old", 0n);
        watcher.setSpan("from", 500n);
        const pruned = { log: async () => { throw new Error("pruned history unavailable: requested 0, earliest available 400"); } };
        await expect(watcher.fill(pruned)).rejects.toThrow(/pruned/);
        expect(watcher.span("floor")).toBeNull();
        watcher.setSpan("floor", 400n);
        await watcher.ctx.storage.put({ floorAt: Date.now(), floorOn: "public" });
        down = false;
        await watcher.alarm();
        expect(watcher.rpc).toBe("own");
        expect(watcher.span("floor")).toBeNull();
        expect(watcher.span("from")).toBe(0n);
    });
    // A sandbox with the same chain id: only its own RPC has it.
    await withRpc((_, method) => (method === "eth_chainId" ? SEPOLIA : null), async (asked) => {
        const watcher = await watcherOn("https://rpc.example/key", { DEPLOYMENT: JSON.stringify({ rpcUrl: "http://127.0.0.1:8545" }) });
        await watcher.alarm();
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.every(([url]) => url.startsWith("http://127.0.0.1:8545"))).toBe(true);
    });
});
