// A client for the apps control plane: the pool's admin API (src/pool/index.js, /_pool, ADMIN_TOKEN) or a front end that
// serves the same shape to people (fangorn.network's /api, on a person's Fangorn token). Both answer:
//
//   GET    <api>/apps                     → { apps }
//   GET    <api>/apps/<name>              → the app's status
//   PUT    <api>/apps/<name>  { config }  → created or updated
//   DELETE <api>/apps/<name>              → { removed }
//   POST   <api>/apps/<name>/pause|resume|run
//
//   const a = apps({ api: "https://fangorn.network/api", token: process.env.FANGORN_TOKEN });
//   await a.put("my-index", { follow: ["0xabc…/notes"], publishPerDay: 100 });
//
// `owner` (0x…) is for an operator acting for a person on the pool's API: it's sent as x-westmarch-owner.

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/;

export function apps({ api, token, owner, fetch: f = globalThis.fetch } = {}) {
    if (!api) throw new Error("apps({ api }): the control plane's base URL, e.g. https://fangorn.network/api");
    const base = api.replace(/\/$/, "");
    const call = async (method, path, body) => {
        const res = await f(`${base}${path}`, {
            method,
            headers: { ...(token && { authorization: `Bearer ${token}` }), ...(owner && { "x-westmarch-owner": owner }), ...(body !== undefined && { "content-type": "application/json" }) },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        const out = await res.json().catch(() => null);
        if (!res.ok) throw Object.assign(new Error(out?.error ?? `${method} ${path}: HTTP ${res.status}`), { status: res.status, body: out });
        return out;
    };
    const named = (name) => {
        if (!NAME.test(String(name ?? ""))) throw new Error(`app name "${name}": lowercase letters, digits and dashes`);
        return `/apps/${name}`;
    };
    return {
        list: async () => (await call("GET", "/apps")).apps,
        get: (name) => call("GET", named(name)),
        /** Create or update. `hostname: false` asks for none (the pool's ?hostname=none). */
        put: (name, config, { hostname = true } = {}) => call("PUT", `${named(name)}${hostname ? "" : "?hostname=none"}`, config),
        remove: (name) => call("DELETE", named(name)),
        pause: (name) => call("POST", `${named(name)}/pause`),
        resume: (name) => call("POST", `${named(name)}/resume`),
        run: (name) => call("POST", `${named(name)}/run`),
    };
}
