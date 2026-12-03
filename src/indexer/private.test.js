import { test, expect } from "vitest";
import { privateGate, audienceOf, GRANT_TTL } from "./private.js";

const ALICE = "0x00000000000000000000000000000000000000a1", BOB = "0x00000000000000000000000000000000000000b0";
const ENV = { APP: "u-x", OWNER: ALICE };

/** fangorn.network's /api/grant, as a table: token → grant; a grant with `aud` answers only for those audiences. */
function site(grants) {
    const asked = [];
    const lookup = async (token, base, aud) => {
        asked.push({ token, base, aud });
        const g = grants[token];
        if (!g || (Array.isArray(g.aud) && !g.aud.includes(aud))) throw new Error("no such grant");
        return g;
    };
    return { lookup, asked };
}
const req = (path, token, method = "GET") => new Request(`https://u-x.pool.test${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
const status = async (p) => (await p)?.status ?? "open";

test("the owner's own token, made for this app, reads; and fangorn.network is asked with this app's audience", async () => {
    const s = site({ t: { kind: "global", address: ALICE.toUpperCase().replace("0X", "0x"), scopes: ["me"], aud: ["site", "pool:u-x"] } });
    const gate = privateGate({ lookup: s.lookup });
    expect(await gate(req("/search?q=x", "t"), ENV, "https://fangorn.test")).toBeNull();
    expect(s.asked).toEqual([{ token: "t", base: "https://fangorn.test", aud: "pool:u-x" }]);
});

test("refused: no token, an app's grant, a token without me, another app's token, someone else's", async () => {
    const s = site({
        app: { address: ALICE, app: "https://other.app", repos: ["stuff"] },
        noMe: { kind: "global", address: ALICE, scopes: ["apps"] },
        elsewhere: { kind: "global", address: ALICE, scopes: ["me"], aud: ["pool:shop"] },
        bob: { kind: "global", address: BOB, scopes: ["me"] },
    });
    const gate = privateGate({ lookup: s.lookup });
    expect(await status(gate(req("/view.json"), ENV, "b"))).toBe(401);
    expect(await status(gate(req("/view.json", "nope"), ENV, "b"))).toBe(401);
    expect(await status(gate(req("/view.json", "app"), ENV, "b"))).toBe(401);
    expect(await status(gate(req("/view.json", "noMe"), ENV, "b"))).toBe(401);
    expect(await status(gate(req("/view.json", "elsewhere"), ENV, "b"))).toBe(401);
    expect(await status(gate(req("/view.json", "bob"), ENV, "b"))).toBe(403);
    expect(await status(gate(req("/view.json", "bob"), { ...ENV, OWNER: undefined }, "b"))).toBe(403); // no owner: nobody
});

test("a token from before scopes and audiences (none recorded) still reads", async () => {
    const gate = privateGate({ lookup: site({ old: { kind: "global", address: ALICE } }).lookup });
    expect(await gate(req("/view.json", "old"), ENV, "b")).toBeNull();
});

test("a fangorn.network that ignores aud still can't let another app's token in: the grant's aud is checked here too", async () => {
    const gate = privateGate({ lookup: async () => ({ kind: "global", address: ALICE, aud: ["pool:shop"] }) });
    expect(await status(gate(req("/view.json", "t"), ENV, "b"))).toBe(401);
});

test("/api.json, /publish and preflight need nothing; everything else is gated", async () => {
    const gate = privateGate({ lookup: async () => { throw new Error("not asked"); } });
    expect(await gate(req("/api.json"), ENV, "b")).toBeNull();
    expect(await gate(req("/publish", null, "POST"), ENV, "b")).toBeNull();
    expect(await gate(req("/file/x", null, "OPTIONS"), ENV, "b")).toBeNull();
    for (const path of ["/mcp", "/view.json", "/search", "/records/a/b/c", "/file/a/b/c"]) expect(await status(gate(req(path), ENV, "b"))).toBe(401);
});

test("whose a token is, is kept for a minute, per audience: a revoked token reads until then, and not after", async () => {
    let t = 0;
    const grants = { tok: { kind: "global", address: ALICE } }, s = site(grants);
    const gate = privateGate({ lookup: s.lookup, now: () => t });
    expect(await gate(req("/view.json", "tok"), ENV, "b")).toBeNull();
    delete grants.tok; // revoked
    t = GRANT_TTL - 1;
    expect(await gate(req("/view.json", "tok"), ENV, "b")).toBeNull();
    t = GRANT_TTL + 1;
    expect(await status(gate(req("/view.json", "tok"), ENV, "b"))).toBe(401);
    expect(s.asked).toHaveLength(2);
    await gate(req("/view.json", "tok"), { ...ENV, APP: "u-y" }, "b"); // another audience: asked on its own
    expect(s.asked.at(-1).aud).toBe("pool:u-y");
});

test("audienceOf: an app in the pool by name, else its own origin", () => {
    expect(audienceOf({ APP: "u-x" }, req("/"))).toBe("pool:u-x");
    expect(audienceOf({}, new Request("https://notes.example.com/mcp"))).toBe("https://notes.example.com");
});
