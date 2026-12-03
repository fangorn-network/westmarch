import { test, expect } from "vitest";
import { newRepoKey } from "@fangorn-network/sdk";
import { sealer } from "../core/seal.js";
import { serveRead, readPathOf, dispositionOf, typeOf, FILE_HEADERS } from "./reads.js";

const ALICE = "0x00000000000000000000000000000000000000a1", GATEWAY = "https://ipfs.test";
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

/** keyFor over a Map, as the pool's repoKeys is over storage. */
const keys = () => {
    const held = new Map();
    return async (publisher, repo, { create }) => {
        const k = `${publisher.toLowerCase()}/${repo}`;
        if (!held.has(k) && create) held.set(k, { kRepo: newRepoKey(), chainId: 84532, registry: "0x00000000000000000000000000000000000000cc" });
        return held.get(k) ?? null;
    };
};

/** A chain and storage of records and files, in memory: just the reads reads.js makes. */
function world() {
    const records = new Map(), files = new Map();
    let n = 0;
    return {
        put(publisher, repo, record) { records.set(`${publisher}/${repo}/${record.id}`, { cid: `bafy-${++n}`, ...record }); },
        file(bytes) { const cid = `bafyfile-${++n}`; files.set(cid, bytes); return cid; },
        fangorn: {
            engine: {
                readRecord: async (p, r, id) => structuredClone(records.get(`${p.toLowerCase()}/${r}/${id}`) ?? null),
                resolveHeadCommit: async () => 7n,
            },
            getStorage: () => ({ getFile: async (cid) => files.get(cid) }),
        },
    };
}

/** A private app over a world: alice's `me` sealed, a photo and a page in it. */
async function privateApp() {
    const w = world(), s = sealer(keys());
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), html = new TextEncoder().encode("<script>steal()</script>");
    w.put(ALICE, "me", { id: "photo", type: "file", payload: await s.seal(ALICE, "me", "photo", { title: "Beach day.png", mime: "image/png", src: w.file(await s.sealFile(ALICE, "me", "photo", png)) }) });
    w.put(ALICE, "me", { id: "page", type: "file", payload: await s.seal(ALICE, "me", "page", { title: "page.svg", mime: "image/svg+xml", src: w.file(await s.sealFile(ALICE, "me", "page", html)) }) });
    w.put(ALICE, "me", { id: "notes/2026/may", type: "note", payload: await s.seal(ALICE, "me", "notes/2026/may", { text: "plant tomatoes" }) });
    const ctx = { fangorn: w.fangorn, gateway: GATEWAY, sealer: s, follows: (p, r) => p === ALICE && r === "me", json };
    return { w, s, ctx, png, html };
}
const get = (ctx, path, method = "GET") => serveRead(new Request(`https://app.test${path}`, { method }), ctx);

test("readPathOf: records and file paths, ids with slashes and escapes; anything else isn't one", () => {
    expect(readPathOf(`/records/${ALICE.toUpperCase().replace("0X", "0x")}/me/a`)).toEqual({ route: "records", publisher: ALICE, repo: "me", id: "a" });
    expect(readPathOf(`/file/${ALICE}/me/notes/2026/may`)).toMatchObject({ route: "file", id: "notes/2026/may" });
    expect(readPathOf(`/file/${ALICE}/me/Beach%20day.png`)).toMatchObject({ id: "Beach day.png" });
    expect(readPathOf("/search")).toBeNull();
    expect(readPathOf("/recordsx/a/b/c")).toBeNull();
    expect(() => readPathOf(`/records/${ALICE}/me`)).toThrow(/<id>/);
    expect(() => readPathOf(`/records/${ALICE}/me/`)).toThrow(/<id>/);
    expect(() => readPathOf("/records/alice/me/a")).toThrow(/0x address/);
    expect(() => readPathOf(`/records/${ALICE}/me/%E0%A4%A`)).toThrow(/percent-encoding/);
});

test("a sealed record comes back opened, live, and not cacheable", async () => {
    const { ctx } = await privateApp();
    const res = await get(ctx, `/records/${ALICE}/me/notes/2026/may`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ publisher: ALICE, repo: "me", id: "notes/2026/may", type: "note", head: "7", payload: { text: "plant tomatoes" } });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
});

test("a sealed file comes back decrypted, as an attachment with its name, never sniffable or scriptable", async () => {
    const { ctx, png } = await privateApp();
    const res = await get(ctx, `/file/${ALICE}/me/photo`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-length")).toBe(String(png.length));
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="Beach day.png"; filename*=UTF-8''Beach%20day.png`);
    for (const [k, v] of Object.entries(FILE_HEADERS)) expect(res.headers.get(k)).toBe(v);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
});

test("only raster images show inline; SVG and everything else stays an attachment even when asked", async () => {
    const { ctx } = await privateApp();
    expect((await get(ctx, `/file/${ALICE}/me/photo?inline=1`)).headers.get("content-disposition")).toMatch(/^inline;/);
    const svg = await get(ctx, `/file/${ALICE}/me/page?inline=1`);
    expect(svg.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(svg.headers.get("content-security-policy")).toMatch(/sandbox/);
});

test("HEAD has the headers and no body; other methods are refused", async () => {
    const { ctx } = await privateApp();
    const head = await get(ctx, `/file/${ALICE}/me/photo`, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("7");
    expect(await head.text()).toBe("");
    expect((await get(ctx, `/file/${ALICE}/me/photo`, "POST")).status).toBe(405);
});

test("only repos the app follows; a missing record, a record with no file and a bad path are errors", async () => {
    const { w, ctx } = await privateApp();
    w.put(ALICE, "other", { id: "x", type: "note", payload: { text: "there, but not followed" } });
    const unfollowed = await get(ctx, `/records/${ALICE}/other/x`);
    expect(unfollowed.status).toBe(404);
    expect((await unfollowed.json()).error).toMatch(/doesn't follow/);
    expect((await get(ctx, `/records/0x00000000000000000000000000000000000000b0/me/x`)).status).toBe(404);
    expect((await get(ctx, `/records/${ALICE}/me/nope`)).status).toBe(404);
    const noFile = await get(ctx, `/file/${ALICE}/me/notes/2026/may`);
    expect(noFile.status).toBe(404);
    expect((await noFile.json()).error).toMatch(/no file/);
    expect((await get(ctx, `/records/nobody/me/x`)).status).toBe(400);
    expect(await get(ctx, "/search?q=x")).toBeNull();
});

test("a file that doesn't open with the app's key is an error, not ciphertext", async () => {
    const { w, s, ctx } = await privateApp();
    // the photo's sealed bytes, put under another record: they're bound to "photo", so they don't open as "copy"
    const photo = await w.fangorn.engine.readRecord(ALICE, "me", "photo"), opened = await s.open(ALICE, "me", "photo", photo.payload);
    w.put(ALICE, "me", { id: "copy", type: "file", payload: await s.seal(ALICE, "me", "copy", { ...opened, title: "copy" }) });
    const res = await get(ctx, `/file/${ALICE}/me/copy`);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/doesn't open/);
});

test("an app's checks gate what's served: a version that hasn't passed isn't read", async () => {
    const { ctx } = await privateApp();
    const gated = { ...ctx, index: { allows: async (_p, _r, id) => id !== "photo" } };
    expect((await get(gated, `/file/${ALICE}/me/photo`)).status).toBe(404);
    expect((await get(gated, `/records/${ALICE}/me/notes/2026/may`)).status).toBe(200);
});

test("a public app's file is a redirect to the gateway; its record is cacheable as usual", async () => {
    const w = world(), cid = w.file(new Uint8Array([1]));
    w.put(ALICE, "pub", { id: "a", type: "file", payload: { title: "a", mime: "image/png", src: cid } });
    const ctx = { fangorn: w.fangorn, gateway: GATEWAY, follows: () => true, json };
    const res = await get(ctx, `/file/${ALICE}/pub/a`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${GATEWAY}/ipfs/${cid}`);
    expect((await get(ctx, `/records/${ALICE}/pub/a`)).headers.get("cache-control")).toBeNull();
});

test("dispositionOf: a hostile name can't break the header; typeOf: a malformed mime is sent as bytes", () => {
    const d = dispositionOf({ id: "x", payload: { title: 'a"b\\c\r\nSet-Cookie: x=1 ünï.txt' } }, false);
    expect(d).not.toMatch(/[\r\n]/);
    expect(() => new Headers({ "content-disposition": d })).not.toThrow();
    expect(d).toMatch(/^attachment; filename="a_b_c__Set-Cookie: x=1 _n_.txt"; filename\*=UTF-8''/);
    expect(dispositionOf({ id: "only-id", payload: {} }, true)).toMatch(/^inline; filename="only-id"/);
    expect(typeOf({ payload: { mime: "IMAGE/PNG" } })).toBe("image/png");
    expect(typeOf({ payload: {} })).toBe("application/json");
    expect(typeOf({ payload: { mime: "text/html\r\nx-evil: 1" } })).toBe("application/octet-stream");
    expect(typeOf({ payload: { mime: 42 } })).toBe("application/octet-stream");
});
