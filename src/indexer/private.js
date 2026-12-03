// Who may read a private app (CONFIG.private): its owner (env.OWNER, set by the pool), with their own Fangorn token as the
// bearer, made for this app (docs/SECURITY_AUDIT.md H1). fangorn.network's /api/grant?aud=<this app> must say:
//   - it's a global token (kind "global"): an app's grant isn't taken, even the owner's. The person gave it to some app
//     for that app's repos, and that app mustn't read this one with it;
//   - with the `me` scope (a token listing no scopes is from before them, and has all);
//   - for this app's audience: fangorn.network answers 401 for a token made for someone else. A token made before
//     audiences has none, and is good anywhere until it's replaced.
// The audience is `pool:<name>` for an app in the pool (env.APP), else the app's own origin.
// /api.json stays open, so a client can see what the app is; /publish checks its own grant. Whose a token is, is kept a
// minute per isolate, so a revoked token reads for up to a minute more.

import { grantOf } from "./publisher.js";

export const OPEN_TO_ALL = new Set(["/api.json", "/publish"]);
export const GRANT_TTL = 60_000;
const MAX_CACHED = 1000;

/** This app's audience, as fangorn.network's tokens name it. */
export const audienceOf = (env, req) => (env.APP ? `pool:${env.APP}` : new URL(req.url).origin);

const json = (v, status) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });

/**
 * A gate over `lookup(token, aud) → grant | throws` (default: fangorn.network's /api/grant at `base`), with its own cache.
 * gate(req, env, base) → null when `req` may be served, else the 401 or 403 to answer with.
 */
export function privateGate({ lookup = (token, base, aud) => grantOf(token, base, { aud }), now = () => Date.now() } = {}) {
    const whose = new Map(); // `${base} ${aud} ${token}` → { address | null, until }
    async function ownerOf(token, base, aud) {
        const key = `${base} ${aud} ${token}`, hit = whose.get(key);
        if (hit && hit.until > now()) return hit.address;
        const g = await lookup(token, base, aud).catch(() => null);
        const own = g?.kind === "global" && typeof g.address === "string"
            && (!Array.isArray(g.scopes) || g.scopes.includes("me"))
            && (!Array.isArray(g.aud) || g.aud.includes(aud)); // also refused here, should a fangorn.network ignore aud
        const address = own ? g.address.toLowerCase() : null;
        if (whose.size >= MAX_CACHED) whose.clear();
        whose.set(key, { address, until: now() + GRANT_TTL });
        return address;
    }
    return async function gate(req, env, base) {
        if (req.method === "OPTIONS" || OPEN_TO_ALL.has(new URL(req.url).pathname)) return null;
        const token = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)/i)?.[1];
        if (!token) return json({ error: "this app is private: send your Fangorn token as the bearer" }, 401);
        const address = await ownerOf(token, base, audienceOf(env, req));
        if (!address) return json({ error: "this app is private: it takes your own Fangorn token for this app (fgn_g_…, from fangorn.network), not an app's grant" }, 401);
        if (!env.OWNER || address !== env.OWNER) return json({ error: "this app is private to its owner" }, 403);
        return null;
    };
}
