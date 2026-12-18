// The pool's admin API, /_pool/* (routes listed in index.js): apps, dedicated listings and publish routes. Every call
// takes `Authorization: Bearer <ADMIN_TOKEN>`; with `x-westmarch-owner` as well, it's scoped to that owner (control.js).

import { domains, domainsOn } from "./domains.js";
import { NAME, RESERVED } from "./tenant.js";
import { metaOf, ownerOf } from "./control.js";
import { embedsOf } from "./app.js";
import { startWatcher, watcherOf } from "./watcher.js";

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });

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

/** What the directory keeps of an app, from its status. `owner` null or undefined leaves the entry's as it is. */
const listing = (s, owner) => ({ owner, runtime: "pool", url: s.hostname ? `https://${s.hostname}` : null, meta: metaOf(s.config), paused: s.paused });

/**
 * `name`'s directory entry. The app is made before it's listed, in two Durable Objects, so a create cut off in between
 * (its caller went away) leaves an app nobody's list has, and an update of one could list it with no owner. The app
 * itself knows whose it is: such an entry is put right here, from the app, before anyone's claim to it is checked.
 */
async function entryOf(directory, app, name) {
    const entry = await directory.get(name);
    if (entry?.owner || entry?.runtime === "dedicated") return entry;
    const s = await app.status();
    if (!s || (entry && !s.owner)) return entry; // no such app, or an operator's, listed as one
    await directory.add(name, listing(s, s.owner));
    return directory.get(name);
}

const badName = (name) => !NAME.test(name) || RESERVED.has(name);
const nameError = (name) => json({ error: `app name "${name}": lowercase letters, digits and dashes, not reserved` }, 400);

export async function admin(req, env, name, action, { cf = domainsOn(env) && domains(env) } = {}) {
    if (!authorized(req, env)) return json({ error: "Authorization: Bearer <ADMIN_TOKEN>" }, 401);
    let owner;
    try { owner = ownerOf(req); } catch (e) { return json({ error: e.message }, e.status); }
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
    if (!name) return req.method === "GET" ? json(await fleet(env, directory, owner)) : json({ error: "GET" }, 405);
    if (badName(name)) return nameError(name);
    const app = env.APPS.get(env.APPS.idFromName(name)), entry = await entryOf(directory, app, name);
    // Another owner's app (or an operator's) is, to an owner, no app at all.
    const theirs = !owner || !entry || entry.owner === owner;
    const found = (s) => (s && theirs ? json({ ...s, owner: entry?.owner ?? owner ?? null }) : json({ error: "no such app" }, 404));
    if (entry?.runtime === "dedicated") return json({ error: `${name} is a Worker of its own: /_pool/dedicated/${name}` }, 409);
    if (!theirs) return found(null);
    if (action) {
        if (req.method !== "POST") return json({ error: "POST" }, 405);
        const s = await app[action]();
        if (s && action !== "run") await directory.add(name, { paused: s.paused });
        if (s && action !== "pause") await startWatcher(env, s.config.network);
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
    try { status = await app.configure(name, input, { owner: entry?.owner ?? owner }); }
    catch (e) { return json({ error: String(e?.message ?? e) }, 400); }
    // Listed as its owner's at once, before the slow steps below (Cloudflare's API, a gas transaction): a caller who goes
    // away during those still has an app they can see and remove.
    const holder = entry?.owner ?? status.owner;
    await directory.add(name, listing(status, holder));
    // Its hostname: on failure the app still runs, by path, and the error says why.
    if (cf && !status.hostname && new URL(req.url).searchParams.get("hostname") !== "none") {
        try {
            await app.setHostname(await cf.ensure(name));
            status = await app.status();
            await directory.add(name, listing(status, holder));
        }
        catch (e) { status = { ...status, hostnameError: String(e?.message ?? e) }; }
    }
    if (isNew) { const gas = await app.fund(); if (gas) status = { ...status, gas }; }
    await startWatcher(env, status.config.network);
    return json({ ...status, owner: holder ?? null });
}

/**
 * /_pool/watch (src/pool/watcher.js): GET → { watchers: [status of each network's watcher the pool's apps are on] };
 * POST starts any that aren't running first. Operators only.
 */
export async function watch(req, env) {
    if (!authorized(req, env)) return json({ error: "Authorization: Bearer <ADMIN_TOKEN>" }, 401);
    if (req.headers.get("x-westmarch-owner")) return json({ error: "operators only" }, 403);
    if (req.method !== "GET" && req.method !== "POST") return json({ error: "GET or POST" }, 405);
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
    const networks = [...new Set((await directory.list()).filter((r) => r.runtime === "pool").map((r) => r.meta?.network ?? "baseSepolia"))].sort();
    if (req.method === "POST") await Promise.all(networks.map((n) => startWatcher(env, n)));
    const watchers = await Promise.all(networks.map(async (n) => (await watcherOf(env, n).status()) ?? { network: n, running: false }));
    return json({ watchers });
}

/** A Worker of its own, listed so routes find it: PUT { url, follow | repos (+ publishers), network?, publishPerDay? }. */
export async function dedicated(req, env, name) {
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
export async function publishRoutes(req, env) {
    if (!authorized(req, env)) return json({ error: "Authorization: Bearer <ADMIN_TOKEN>" }, 401);
    const u = new URL(req.url), publisher = u.searchParams.get("publisher") ?? "", repo = u.searchParams.get("repo") ?? "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(publisher) || !repo) return json({ error: "publisher (0x address) and repo" }, 400);
    const found = await env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")).routes(publisher, repo);
    return json({ routes: found.map((r) => ({
        name: r.name, runtime: r.runtime, url: r.url, ...(r.runtime === "pool" && { path: `/apps/${r.name}` }),
        network: r.meta.network, publishPerDay: r.meta.publishPerDay, owner: r.owner,
    })) });
}
