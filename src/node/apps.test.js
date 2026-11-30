import { test, expect } from "vitest";
import { timingSafeEqual } from "node:crypto";
import pool from "../pool/index.js";
import { apps } from "./apps.js";
import { main } from "./apps-cli.js";

// The client against a recorded server: the paths, methods, headers and bodies it sends.
function recorder(reply = () => ({})) {
    const seen = [];
    const fetch = async (url, init) => {
        seen.push({ url, method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
        const r = reply(url, init);
        return new Response(JSON.stringify(r.body ?? r), { status: r.status ?? 200 });
    };
    return { seen, fetch };
}

test("apps(): each call is the control plane's path and method, with the bearer and owner", async () => {
    const r = recorder((url) => (url.endsWith("/apps") ? { apps: [{ name: "a" }] } : { ok: true }));
    const a = apps({ api: "https://pool.test/_pool/", token: "t", owner: "0xabc", fetch: r.fetch });
    expect(await a.list()).toEqual([{ name: "a" }]);
    await a.put("my-index", { repos: ["x"] }, { hostname: false });
    await a.get("my-index"); await a.pause("my-index"); await a.resume("my-index"); await a.run("my-index"); await a.remove("my-index");
    expect(r.seen.map((s) => `${s.method} ${s.url.replace("https://pool.test/_pool", "")}`)).toEqual([
        "GET /apps", "PUT /apps/my-index?hostname=none", "GET /apps/my-index", "POST /apps/my-index/pause", "POST /apps/my-index/resume", "POST /apps/my-index/run", "DELETE /apps/my-index",
    ]);
    expect(r.seen[1]).toMatchObject({ headers: { authorization: "Bearer t", "x-westmarch-owner": "0xabc" }, body: { repos: ["x"] } });
    expect(() => a.get("Bad Name")).toThrow(/app name/);
});

test("apps(): an error answer throws with the server's message and status", async () => {
    const a = apps({ api: "https://x", fetch: recorder(() => ({ status: 409, body: { error: "3 apps per owner" } })).fetch });
    await expect(a.put("n", {})).rejects.toMatchObject({ message: "3 apps per owner", status: 409 });
});

test("apps(): routes() asks the pool, app() reaches an app's own routes beside the API, without the control plane's headers", async () => {
    const r = recorder((url) => (url.includes("/routes") ? { routes: [{ name: "a", runtime: "pool", path: "/apps/a" }] } : { hits: [] }));
    const a = apps({ api: "https://pool.test/_pool", token: "t", owner: "0xabc", fetch: r.fetch });
    expect(await a.routes("0x" + "1".repeat(40), "my notes")).toEqual([{ name: "a", runtime: "pool", path: "/apps/a" }]);
    expect(r.seen[0]).toMatchObject({ url: `https://pool.test/_pool/routes?publisher=0x${"1".repeat(40)}&repo=my+notes`, method: "GET", headers: { authorization: "Bearer t" } });

    const res = await a.app("my-index", "/search?q=oak", { method: "POST", headers: { authorization: "Bearer grant" }, body: "{}" });
    expect(await res.json()).toEqual({ hits: [] });
    expect(r.seen[1]).toMatchObject({ url: "https://pool.test/apps/my-index/search?q=oak", method: "POST", headers: { authorization: "Bearer grant" } });
    expect(r.seen[1].headers["x-westmarch-owner"]).toBeUndefined();

    await apps({ api: "https://fangorn.network/api/", fetch: r.fetch }).app("my-index", "mcp", { method: "GET" });
    expect(r.seen[2].url).toBe("https://fangorn.network/apps/my-index/mcp");
    expect(() => a.app("../_pool", "/apps")).toThrow(/app name/);
});

test("the CLI: put reads a config file or stdin, and defaults to fangorn.network with FANGORN_TOKEN", async () => {
    const r = recorder(() => ({ name: "n" })), printed = [];
    await main(["put", "n", "-", "--no-hostname"], { env: { FANGORN_TOKEN: "fgn_g_x" }, stdin: () => '{"repos":["x"]}', out: (v) => printed.push(v), fetch: r.fetch });
    expect(r.seen[0]).toMatchObject({ url: "https://fangorn.network/api/apps/n?hostname=none", method: "PUT", headers: { authorization: "Bearer fgn_g_x" }, body: { repos: ["x"] } });
    expect(printed).toEqual([{ name: "n" }]);
    await main(["routes", "0xabc", "notes", "--api", "https://pool.test/_pool"], { env: {}, out: () => {}, fetch: recorder(() => ({ routes: [] })).fetch });
    await expect(main(["routes", "0xabc"], { env: {}, fetch: r.fetch })).rejects.toThrow(/usage/);
    await expect(main(["frobnicate"], { env: {}, fetch: r.fetch })).rejects.toThrow(/usage/);
});

test("the client works against the pool itself", async () => {
    crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(a, b); // Workers-only
    // only the routing of the admin API: an unauthorized call is the pool's 401, surfaced as an error
    const fetch = (url, init) => pool.fetch(new Request(url, init), { ADMIN_TOKEN: "right" });
    await expect(apps({ api: "https://pool.test/_pool", token: "wrong", fetch }).list()).rejects.toMatchObject({ status: 401 });
});
