// One record, or its file, over plain HTTP (docs/SEALED_MARKETS.md §Routes, docs/SECURITY_AUDIT.md H6):
//
//   GET /records/<publisher>/<repo>/<id>    the record's current version, read live from Fangorn: { publisher, repo, id,
//                                           cid, type, payload, head? }. A private app's sealed payload comes back opened.
//   GET /file/<publisher>/<repo>/<id>       the file its payload.src names. A private app's is decrypted here and sent as
//                                           its bytes; anyone else's is a redirect to the IPFS gateway.
//
// Only repos the app follows: an app isn't a reader for the whole network. Who may call them at all is the caller's
// business (a private app's privateGate in index.js, a market's access rules later); these only read and shape.
//
// A file is content its publisher chose, and the app may be served from a shared origin (the pool's /apps/<name>/, or a
// site in front). So a file never renders as a page here: it's sent as an attachment, with nosniff and a sandboxing
// CSP, and only raster images may be shown inline (`?inline=1`). SVG isn't one: it can carry script.

import { isSealed } from "../core/seal.js";

const PREFIXES = { "/records/": "records", "/file/": "file" };
/** Raster images: the only files that may be shown inline. */
export const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
/** Headers every file response carries. */
export const FILE_HEADERS = { "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "referrer-policy": "no-referrer" };
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const fail = (status, message) => Object.assign(new Error(message), { status });

/** A path → { route: "records" | "file", publisher, repo, id }, or null when it's neither. An id may hold slashes. */
export function readPathOf(pathname) {
    const prefix = Object.keys(PREFIXES).find((p) => pathname.startsWith(p));
    if (!prefix) return null;
    const parts = pathname.slice(prefix.length).split("/");
    if (parts.length < 3 || parts.slice(2).join("/") === "") throw fail(400, `${prefix}<publisher>/<repo>/<id>`);
    let publisher, repo, id;
    try { [publisher, repo, id] = [parts[0], parts[1], parts.slice(2).join("/")].map(decodeURIComponent); }
    catch { throw fail(400, "the path isn't valid percent-encoding"); }
    if (!ADDRESS.test(publisher)) throw fail(400, "publisher: a 0x address");
    if (!repo) throw fail(400, "name the repo");
    return { route: PREFIXES[prefix], publisher: publisher.toLowerCase(), repo, id };
}

/**
 * The record's current version, live: { record, sealed } (sealed: it was sealed, and is now opened). Throws a 404 when
 * there's none, or when the app's checks haven't passed this version. `ctx`: { fangorn, index?, sealer? }.
 */
export async function liveRecord({ fangorn, index, sealer }, publisher, repo, id) {
    const [found, head] = await Promise.all([fangorn.engine.readRecord(publisher, repo, id), fangorn.engine.resolveHeadCommit(publisher, repo).catch(() => null)]);
    if (!found) throw fail(404, `no record ${publisher}/${repo}/${id}`);
    const sealed = Boolean(sealer) && isSealed(found.payload);
    if (sealed) found.payload = await sealer.open(publisher, repo, id, found.payload);
    // ponytail: two reads of the head, so a commit landing between them can make `head` one newer than the record's
    const record = { publisher: String(publisher).toLowerCase(), repo, ...found, ...(head && { head: head.toString() }) };
    // An app that checks what it serves serves this version only once it passed (or the index hasn't caught up to it).
    if (index?.allows && !(await index.allows(publisher, repo, id, record.cid)))
        throw fail(404, `${publisher}/${repo}/${id} isn't served here: this app hasn't checked that version yet, or refused it (see /view.json's refused)`);
    return { record, sealed };
}

/** The name to save a file as: its payload's title or name, else its id, as a header's filename and filename*. */
export function dispositionOf(record, inline) {
    const p = record.payload ?? {}, name = [p.title, p.name, record.id].find((v) => typeof v === "string" && v.trim()) ?? "file";
    const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_").slice(0, 200);
    return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name.slice(0, 200))}`;
}

/** The content type to send a file as: its payload's mime when it's a well-formed one, JSON when there's none. */
export const typeOf = (record) => {
    const mime = record.payload?.mime;
    if (mime == null) return "application/json";
    return typeof mime === "string" && MIME.test(mime) ? mime.toLowerCase() : "application/octet-stream";
};

/**
 * The response for a read path, or null when `req` isn't one. `ctx`: { fangorn, gateway, index?, sealer?, follows(publisher,
 * repo), json(value, status) }. Errors come back as JSON with their status.
 */
export async function serveRead(req, ctx) {
    const url = new URL(req.url);
    let at;
    try { at = readPathOf(url.pathname); } catch (e) { return ctx.json({ error: e.message }, e.status); }
    if (!at) return null;
    if (req.method !== "GET" && req.method !== "HEAD") return ctx.json({ error: "GET" }, 405);
    if (!ctx.follows(at.publisher, at.repo)) return ctx.json({ error: `this app doesn't follow ${at.publisher}/${at.repo}` }, 404);
    try {
        const { record, sealed } = await liveRecord(ctx, at.publisher, at.repo, at.id);
        if (at.route === "records") return withNoStore(ctx.json(record), sealed);
        const src = record.payload?.src;
        if (typeof src !== "string" || !src) return ctx.json({ error: `${at.publisher}/${at.repo}/${at.id} has no file` }, 404);
        if (!sealed) return new Response(null, { status: 302, headers: { location: `${ctx.gateway}/ipfs/${src}`, "access-control-allow-origin": "*" } });
        const bytes = await ctx.sealer.openFile(at.publisher, at.repo, at.id, await ctx.fangorn.getStorage().getFile(src));
        const type = typeOf(record), inline = url.searchParams.get("inline") === "1" && INLINE_TYPES.has(type);
        return new Response(req.method === "HEAD" ? null : bytes, { headers: {
            ...FILE_HEADERS, "content-type": type, "content-length": String(bytes.length), "content-disposition": dispositionOf(record, inline),
            "cache-control": "private, no-store", "access-control-allow-origin": "*", "access-control-expose-headers": "content-disposition, content-length",
        } });
    } catch (e) { return ctx.json({ error: e.message }, e.status ?? 502); }
}

/** A sealed record, opened, isn't kept by any cache on the way. */
function withNoStore(res, sealed) {
    if (sealed) res.headers.set("cache-control", "private, no-store");
    return res;
}
