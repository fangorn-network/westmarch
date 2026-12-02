// One app in the pool (src/pool/index.js): its config checked, its gas key sealed, and the env that src/indexer/index.js runs
// it with. Plain functions, so they're tested without a Durable Object (src/pool/pool.test.js).

import { SupportedNetworks, newRepoKey, stitchFilter } from "@fangorn-network/sdk";
import { patternsOf } from "../core/stitcher.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { allRules } from "../core/validate.js";
import { ORIGIN_HEADER } from "../indexer/env.js";
import { routesOf } from "../indexer/paywall.js";
import { sealer } from "../core/seal.js";

/** How often each app runs its update (src/pool/index.js): the per-app Worker's cron interval. */
export const RUN_EVERY = 60_000;

/** App names, as the ops repo has them: lowercase letters, digits and dashes. */
export const NAME = /^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/;
/** Names no app gets: hostnames the zone uses for other things, and the pool's own. */
export const RESERVED = new Set(["pool", "www", "api", "app", "docs", "mcp", "registry", "registry-sepolia", "ipfs", "ipfs-test", "mail", "admin", "status"]);

const FIELDS = new Set(["name", "network", "follow", "repos", "publishers", "instructions", "types", "schema", "publishView", "publishPerDay", "grantPerDay", "x402", "private"]);

/**
 * An app's config as the pool takes it, or throws saying why not. What the pool doesn't run yet:
 *  - `rules` (check code): a shared pool can't build each app's validator Worker. Schemas are fine, inline.
 *  - `index: "repos"`: the registry stays its own Worker; it's the pool's one chain reader.
 *  - ASSETS and custom MCP tools: per-deploy things.
 * `x402` (src/indexer/paywall.js) is checked here: every route needs a price, a payTo and a network (its own, x402's, or
 * the app's chain).
 * `private: true` seals what's published through the app (src/core/seal.js), by its owner or by anyone it follows (the
 * owner pays for their storage and gas, and later sells reads over x402), and serves it only to its owner
 * (src/indexer/index.js): the pool refuses one without an owner (src/pool/app.js). Not with publishView (the view would publish it decrypted), nor x402 yet.
 * `name` defaults to the app's name in the pool.
 */
export function configOf(name, input) {
    if (!NAME.test(name)) throw new Error(`app name "${name}": lowercase letters, digits and dashes, up to 58`);
    if (RESERVED.has(name)) throw new Error(`app name "${name}" is reserved`);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("config: a JSON object");
    const extra = Object.keys(input).filter((k) => !FIELDS.has(k));
    if (extra.length) throw new Error(`config: the pool doesn't take ${extra.join(", ")} (yet)`);
    if (allRules(input).length) throw new Error("config: rules (check code) aren't run in the pool yet; schemas are");
    const net = input.network ?? "baseSepolia";
    if (!SupportedNetworks[net]) throw new Error(`config: network "${net}": one of ${Object.keys(SupportedNetworks).join(", ")}`);
    const follow = input.follow ?? input.repos;
    if (!Array.isArray(follow) || !follow.length || !follow.every((p) => typeof p === "string" && p))
        throw new Error("config: follow (publisher/repo patterns) or repos (names), a non-empty list");
    if (follow.includes("*")) throw new Error(`config: following "*" is the registry's job`);
    const inline = (s, what) => { if (s != null && (typeof s !== "object" || Array.isArray(s))) throw new Error(`config: ${what} schema must be inline JSON Schema`); };
    inline(input.schema, "the app's");
    for (const [t, e] of Object.entries(input.types ?? {})) if (typeof e === "object") inline(e?.schema, `type ${t}'s`);
    if (input.x402 != null) {
        if (typeof input.x402 !== "object" || Array.isArray(input.x402) || !Object.keys(input.x402.routes ?? {}).length)
            throw new Error("config: x402 is { payTo, network?, facilitator?, routes: { \"METHOD /path\": price } }");
        try { routesOf(input.x402, `eip155:${SupportedNetworks[net].chain.id}`); } catch (e) { throw new Error(`config: ${e.message}`); }
    }
    if (input.private != null && typeof input.private !== "boolean") throw new Error("config: private is true or false");
    if (input.private && input.publishView) throw new Error("config: a private app doesn't publish a view (it would be decrypted)");
    if (input.private && input.x402) throw new Error("config: a private app can't sell its reads yet (private with x402)");
    return { ...input, name: input.name ?? name, network: net };
}

// The app's gas key, sealed under the pool's MASTER_KEY (a secret: 32 bytes, hex) with AES-GCM, so the Durable Object's
// storage alone doesn't give it away. Each app has its own key, so its stitches and views are signed as its own.
const hexToBytes = (h) => Uint8Array.from(h.replace(/^0x/, "").match(/../g), (b) => parseInt(b, 16));
const b64 = (u8) => btoa(String.fromCharCode(...u8)), unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const aesKey = (master) => {
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(master ?? "")) throw new Error("MASTER_KEY: 32 bytes of hex (wrangler secret put MASTER_KEY)");
    return crypto.subtle.importKey("raw", hexToBytes(master), "AES-GCM", false, ["encrypt", "decrypt"]);
};
/** A fresh gas key for an app → { address, sealed }. */
export async function newKey(master) {
    const key = generatePrivateKey(), iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(master), new TextEncoder().encode(key)));
    return { address: privateKeyToAccount(key).address, sealed: `${b64(iv)}.${b64(ct)}` };
}
export async function openKey(master, sealed) {
    const [iv, ct] = sealed.split(".").map(unb64);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await aesKey(master), ct));
}

// A private app's repo keys: one random 32-byte key per publisher/repo (the SDK's newRepoKey), kept in the app's storage
// under `repokey:<publisher>/<repo>` as { sealed, chainId, registry }: the key sealed under MASTER_KEY like the gas key,
// and the scope its statement names (src/core/seal.js), fixed when it's made. Made on the first publish into the repo.
// ponytail: MASTER_KEY can't rotate without re-sealing these (and the gas keys); version them when it must.
const NO_REGISTRY = "0x0000000000000000000000000000000000000000";
/**
 * `keyFor` for src/core/seal.js's sealer, over a Durable Object's `storage`; `network` (chain, SettlementRegistry) is
 * the scope a new key gets. One key per repo even with publishes at once. Only repos `follows(publisher, repo)` has
 * keys (the app's follow patterns): for any other there's none to find (open leaves its records sealed) and none to
 * make, so MCP get can't open a record the app doesn't index.
 */
export function repoKeys(master, storage, network, follows) {
    const keys = new Map(); // name → Promise<{ kRepo, chainId, registry }>: keys found, or being made
    const read = async (name) => {
        const held = await storage.get(name);
        if (!held) return null;
        const [iv, ct] = held.sealed.split(".").map(unb64);
        return { kRepo: new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await aesKey(master), ct)), chainId: held.chainId, registry: held.registry };
    };
    const make = async (name) => {
        const had = await read(name);
        if (had) return had;
        const kRepo = newRepoKey(), iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(master), kRepo));
        const scope = { chainId: network.chain.id, registry: (network.settlementRegistryContractAddress ?? NO_REGISTRY).toLowerCase() };
        await storage.put(name, { sealed: `${b64(iv)}.${b64(ct)}`, ...scope });
        return { kRepo, ...scope };
    };
    return async (publisher, repo, { create = false } = {}) => {
        if (!follows(publisher, repo)) {
            if (create) throw Object.assign(new Error("a private app seals only the repos it follows"), { status: 403 });
            return null;
        }
        const name = `repokey:${publisher.toLowerCase()}/${repo}`;
        if (keys.has(name)) return keys.get(name);
        if (!create) {
            const held = await read(name);
            if (held && !keys.has(name)) keys.set(name, Promise.resolve(held));
            return held;
        }
        const p = make(name); // set before any await: a second publish at once waits on this one
        keys.set(name, p);
        p.catch(() => keys.delete(name));
        return p;
    };
}

/** A private app's sealer (src/core/seal.js) on `network` (its deployed network), for the repos it follows, or undefined for any other app. */
export const sealerOf = (config, master, storage, network) => (config.private
    ? sealer(repoKeys(master, storage, network, stitchFilter(patternsOf(config))))
    : undefined);

/**
 * The env src/indexer/index.js runs one app with: the pool's AI, the app's CONFIG, DB and INDEXER_KEY, EMBED_CACHE
 * (`({ model, prompt }) → cache`, src/pool/embeds.js) when the pool has one and the app isn't private, and SEALER
 * (src/core/seal.js) and OWNER (its one reader) when it is.
 */
export const appEnv = (env, { config, db, key, embedCache, sealer, owner }) => ({
    AI: env.AI, CONFIG: config, DB: db, INDEXER_KEY: key, ...(sealer && { SEALER: sealer, OWNER: owner }),
    // A private app's texts stay out of the shared embedding cache: a vector says something about its text.
    ...(embedCache && !config.private && { EMBED_CACHE: embedCache }),
    ...(env.FANGORN_URL && { FANGORN_URL: env.FANGORN_URL }), ...(env.DEPLOYMENT && { DEPLOYMENT: env.DEPLOYMENT }),
});

/**
 * Which app a request is for, and the request as the app sees it: by host (<name>.<POOL_ZONE>, a reserved name falls
 * through) or by path (/apps/<name>/…, told its public base in ORIGIN_HEADER). A client's own ORIGIN_HEADER is dropped.
 */
export function routeOf(req, zone) {
    const url = new URL(req.url), headers = new Headers(req.headers);
    headers.delete(ORIGIN_HEADER);
    if (zone && url.hostname.endsWith(`.${zone}`)) {
        const name = url.hostname.slice(0, -zone.length - 1);
        if (NAME.test(name) && !RESERVED.has(name)) return { name, req: new Request(req, { headers }) };
    }
    const m = url.pathname.match(/^\/apps\/([^/]+)(\/.*)?$/);
    if (!m || !NAME.test(m[1]) || RESERVED.has(m[1])) return null;
    headers.set(ORIGIN_HEADER, `${url.origin}/apps/${m[1]}`);
    url.pathname = m[2] ?? "/";
    return { name: m[1], req: new Request(url, new Request(req, { headers })) };
}
