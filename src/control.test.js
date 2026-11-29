import { test, expect } from "vitest";
import { timingSafeEqual } from "node:crypto";
import pool from "../worker/pool.js";
import { apps } from "./control.js";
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

test("the CLI: put reads a config file or stdin, and defaults to fangorn.network with FANGORN_TOKEN", async () => {
    const r = recorder(() => ({ name: "n" })), printed = [];
    await main(["put", "n", "-", "--no-hostname"], { env: { FANGORN_TOKEN: "fgn_g_x" }, stdin: () => '{"repos":["x"]}', out: (v) => printed.push(v), fetch: r.fetch });
    expect(r.seen[0]).toMatchObject({ url: "https://fangorn.network/api/apps/n?hostname=none", method: "PUT", headers: { authorization: "Bearer fgn_g_x" }, body: { repos: ["x"] } });
    expect(printed).toEqual([{ name: "n" }]);
    await expect(main(["frobnicate"], { env: {}, fetch: r.fetch })).rejects.toThrow(/usage/);
});

test("the client works against the pool itself", async () => {
    crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(a, b); // Workers-only
    // only the routing of the admin API: an unauthorized call is the pool's 401, surfaced as an error
    const fetch = (url, init) => pool.fetch(new Request(url, init), { ADMIN_TOKEN: "right" });
    await expect(apps({ api: "https://pool.test/_pool", token: "wrong", fetch }).list()).rejects.toMatchObject({ status: 401 });
});
