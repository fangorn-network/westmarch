// The repos index on D1: one row per repo (its head and agent card), not the records in it. CONFIG.index = "repos".
// With follow ["*"] it's Fangorn's registry: every repo of every publisher, found by its name and its card.
//
// Same shape as d1.js (store, lens, getMeta/setMeta, embedMissing, rows, search), and the same split of work:
// the lens only writes heads, straight from the stitch (no reads), so absorbing any number of moved repos fits in
// one run. A moved head marks its row `stale`; `cardsMissing` then re-reads up to `max` cards a run, like
// `embedMissing` fills vectors. A repo is listed, by name, from the run its head first shows up.
//
// A card that names an MCP server with a `gist` tool (any westmarch app: src/search/centroids.js) is also listed by
// what the app holds: `gistsMissing` asks for the gist after each re-read of the card and adds its clusters to the
// text search matches, so a repo is found by its contents, not only by what its publisher wrote about it.

import { CARD_RECORD, FANGORN_REPO_EXTENSION } from "@fangorn-network/sdk";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS repos (
    publisher TEXT NOT NULL, repo TEXT NOT NULL, head TEXT NOT NULL, updated TEXT NOT NULL,
    card_url TEXT, card TEXT, text TEXT NOT NULL, vec TEXT, stale INTEGER NOT NULL DEFAULT 1,
    gist TEXT, gist_next INTEGER, gist_tries INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (publisher, repo));`;
// Columns added since the first deployed schema. A database made before them gets them on its first run (`migrate`).
const ADDED = { gist: "TEXT", gist_next: "INTEGER", gist_tries: "INTEGER NOT NULL DEFAULT 0" };

const MAX_CARD = 64 * 1024;
const MAX_GIST_TEXT = 1500;
// A gist is first asked for GIST_RETRY_MS after the head moved (the app has to index the change, and remakes its gist
// at most every 10 minutes), and again while it's still the one from before: 2, 4, 8 … minutes apart, GIST_TRIES asks,
// the last about 4 hours after the move.
const GIST_RETRY_MS = 2 * 60_000, GIST_TRIES = 8;

/**
 * The MCP endpoint a card names: its Fangorn repo extension's `mcp`, else an ERC-8004 MCP service, else an A2A
 * additional interface whose transport is MCP (where fangorn.network's generated cards put it). The first that's https.
 */
export function mcpOf(card) {
    const ext = card?.capabilities?.extensions?.find?.((e) => e?.uri === FANGORN_REPO_EXTENSION)?.params?.mcp;
    const svc = Array.isArray(card?.services) ? card.services.find((s) => s?.name === "MCP")?.endpoint : undefined;
    const ifaces = Array.isArray(card?.additionalInterfaces) ? card.additionalInterfaces.filter((i) => String(i?.transport).toUpperCase() === "MCP").map((i) => i?.url) : [];
    for (const u of [ext, svc, ...ifaces]) {
        if (typeof u !== "string") continue;
        try { if (new URL(u).protocol === "https:") return u; } catch { /* not a URL */ }
    }
    return null;
}
const json = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
const cosine = (q, v) => { let d = 0, a = 0, b = 0; for (let i = 0; i < q.length; i++) { d += q[i] * v[i]; a += q[i] * q[i]; b += v[i] * v[i]; } return a && b ? d / Math.sqrt(a * b) : 0; };

/**
 * The card a repo's `@card` record points at, if it speaks for this repo on this network: { url, card } or null.
 * The card is the publisher's to write, so it's kept as data: whatever fields it has, up to 64 KB.
 */
export async function cardOf(fangorn, publisher, repo) {
    const url = (await fangorn.engine.readRecord(publisher, repo, CARD_RECORD).catch(() => null))?.payload?.url;
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) return null;
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        const body = await res.text();
        if (!res.ok || body.length > MAX_CARD) return null;
        const card = JSON.parse(body), p = card?.capabilities?.extensions?.find((e) => e?.uri === FANGORN_REPO_EXTENSION)?.params ?? {};
        const { caip2, dataRegistryContractAddress } = fangorn.getConfig();
        const ours = String(p.publisher).toLowerCase() === publisher.toLowerCase() && p.repo === repo
            && p.chainId === caip2 && String(p.dataRegistry).toLowerCase() === dataRegistryContractAddress.toLowerCase();
        return ours ? { url, card } : null;
    } catch { return null; } // ponytail: an unreachable or broken card lists the repo without one; it's re-read when the head moves
}

const str = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/**
 * What's kept of an app's gist (the `gist` tool's result): { root, computed, records, clusters: [{ size, terms, types,
 * exemplars }] }, strings only and bounded, biggest cluster first; or null when it isn't one. It's the app's answer
 * about records its publishers wrote: data, like the card.
 */
export function gistSummary(g) {
    if (!g || typeof g !== "object" || !Array.isArray(g.clusters) || !g.clusters.length) return null;
    const clusters = g.clusters.slice(0, 24).map((c) => ({
        size: Number(c?.size) || 0,
        terms: (Array.isArray(c?.terms) ? c.terms : []).map((t) => str(t, 40)).filter(Boolean).slice(0, 8),
        types: Object.keys(c?.types && typeof c.types === "object" ? c.types : {}).filter((t) => t && t !== "null").map((t) => str(t, 40)).slice(0, 3),
        exemplars: (Array.isArray(c?.exemplars) ? c.exemplars : []).map((e) => str(e?.label, 80)).filter(Boolean).slice(0, 3),
    })).filter((c) => c.terms.length || c.exemplars.length);
    if (!clusters.length) return null;
    // `computed`: when the app made it, as it says (a westmarch app: an ISO time).
    const at = typeof g.computed === "number" ? new Date(g.computed) : null;
    const computed = at ? (Number.isNaN(at.getTime()) ? null : at.toISOString()) : str(g.computed, 40) || null;
    return { root: str(g.root, 100) || null, computed, records: Number(g.records) || 0, clusters };
}

/** A gist as text for search: a line per cluster, its types, terms and nearest records, up to MAX_GIST_TEXT. */
function gistText(gist) {
    const lines = (gist?.clusters ?? []).map((c) => [c.types.join(", "), c.terms.join(", "), c.exemplars.join("; ")].filter(Boolean).join(": "));
    let out = "";
    for (const l of lines) { if (out.length + l.length > MAX_GIST_TEXT) break; out += (out ? "\n" : "") + l; }
    return out;
}

/** A gist in a line, for a listing: the record nearest the centre of each of its biggest clusters. */
const holdsOf = (gist) => (gist?.clusters ?? []).map((c) => c.exemplars[0] ?? c.terms.slice(0, 3).join(" ")).filter(Boolean).slice(0, 5).join("; ");

/**
 * What search matches for a repo: its name in words, its card's name and description, what its app holds (`gist`, a
 * gistSummary), and its card's skills. The gist comes before the skills, which on a generated card are mostly URLs.
 */
export function textOf(repo, card, gist = null) {
    const skills = Array.isArray(card?.skills) ? card.skills : [];
    return [repo.replace(/[-_.]+/g, " "), card?.name, card?.description, gistText(gist),
        ...skills.flatMap((s) => [s?.name, s?.description, ...(Array.isArray(s?.tags) ? s.tags : [])])]
        .filter((x) => typeof x === "string" && x).join("\n").slice(0, 4000);
}

const rowOf = (r, full) => {
    const card = r.card ? JSON.parse(r.card) : null, gist = r.gist ? JSON.parse(r.gist) : null;
    return { publisher: r.publisher, repo: r.repo, head: r.head, updated: r.updated, card_url: r.card_url ?? null,
        ...(full ? { card, gist } : { name: card?.name ?? null, description: card?.description ?? null, ...(gist && { records: gist.records, holds: holdsOf(gist) }) }) };
};

/**
 * `db`: a D1 binding. `fangorn` reads cards. `now()`: the time a moved head is stamped with. `gistOf(card)` → the gist of
 * the app a card names, or null (src/indexer/linked.js); without it no gists are read. `ms()`: the clock gists are retried by.
 */
export function d1Repos({ db, fangorn, now = () => new Date().toISOString(), gistOf, ms = Date.now }) {
    const all = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
    const getMeta = async (k) => { const r = await db.prepare("SELECT v FROM meta WHERE k = ?").bind(k).first(); return r && JSON.parse(r.v); };
    const setMeta = (k, v) => db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(k, json(v));
    let pending = [], migrated;
    /**
     * Add the columns a database made by an earlier schema lacks, then make every card's gist due, once (the `gists`
     * mark in meta, set in the same batch: a run cut off before it does it again). Once per isolate.
     */
    const migrate = () => migrated ??= (async () => {
        const have = new Set((await all("PRAGMA table_info(repos)")).map((c) => c.name));
        for (const [c, type] of Object.entries(ADDED)) {
            if (have.has(c)) continue;
            // Another run may have added it meanwhile.
            await db.prepare(`ALTER TABLE repos ADD COLUMN ${c} ${type}`).run().catch((e) => { if (!/duplicate column/i.test(String(e?.message))) throw e; });
        }
        if (!(await getMeta("gists"))) await db.batch([db.prepare("UPDATE repos SET gist_next = 0 WHERE card IS NOT NULL AND gist IS NULL"), setMeta("gists", 1)]);
    })().catch((e) => { migrated = undefined; throw e; });

    const store = {
        load: () => getMeta("stitch"),
        /** The staged heads and the stitch, in one batch (one transaction). */
        async save(it) {
            const same = json((await getMeta("stitch"))?.patterns) === json(it.patterns);
            const ops = same ? [] : [db.prepare("DELETE FROM repos")]; // other patterns: the stitcher started over
            for (const { publisher, repo, head } of pending) ops.push(db.prepare(
                `INSERT INTO repos (publisher, repo, head, updated, text) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (publisher, repo) DO UPDATE SET head = excluded.head, updated = excluded.updated, stale = 1`)
                .bind(publisher, repo, head, now(), textOf(repo, null)));
            ops.push(setMeta("stitch", it));
            await db.batch(ops);
            pending = [];
        },
    };

    const lens = {
        async apply(changes) {
            pending.push(...changes.map(({ publisher, repo, to }) => ({ publisher: publisher.toLowerCase(), repo, head: to })));
        },
    };

    return {
        store, lens, getMeta, setMeta: (k, v) => setMeta(k, v).run(),

        /**
         * Re-read the card of up to `max` repos whose head moved (~5 subrequests each, so a burst of new repos can't
         * blow a run's limit; the rest wait for the next runs). The vector is kept when the text didn't change.
         * A head that moved again meanwhile stays stale. → how many.
         */
        async cardsMissing(max = 50) {
            await migrate();
            const rows = await all("SELECT publisher, repo, head, text, card, gist, gist_next, gist_tries FROM repos WHERE stale = 1 LIMIT ?", max);
            if (!rows.length) return 0;
            const cards = await Promise.all(rows.map((r) => cardOf(fangorn, r.publisher, r.repo)));
            await db.batch(rows.map((r, i) => {
                const c = cards[i], endpoint = mcpOf(c?.card), same = endpoint && r.card && mcpOf(JSON.parse(r.card)) === endpoint;
                // The gist it had stays, in the text too, until a newer one is read (gistsMissing): while the card names
                // the server it came from. A gist already due stays due when it was, so a repo that moves every minute
                // isn't asked every minute; otherwise it's due GIST_RETRY_MS from now.
                const gist = same && r.gist ? r.gist : null, pending = same && r.gist_next != null;
                const text = textOf(r.repo, c?.card, gist && JSON.parse(gist));
                return db.prepare(`UPDATE repos SET card_url = ?, card = ?, text = ?, stale = 0, gist = ?, gist_next = ?, gist_tries = ?,
                    vec = CASE WHEN text = ? THEN vec ELSE NULL END WHERE publisher = ? AND repo = ? AND head = ?`)
                    .bind(c?.url ?? null, c ? JSON.stringify(c.card) : null, text, gist, pending ? r.gist_next : endpoint ? ms() + GIST_RETRY_MS : null,
                        pending ? r.gist_tries : 0, text, r.publisher, r.repo, r.head);
            }));
            return rows.length;
        },

        /**
         * Ask up to `max` apps whose gist is due for it (2 subrequests each), and list each repo by it. Due: a while after
         * its card was last re-read, so after its head moved. An answer with the root it already had (the app hasn't
         * remade it yet), or none, is asked for again later, GIST_TRIES times in all. A card naming no MCP server is
         * never asked. → how many were asked.
         */
        async gistsMissing(max = 20) {
            if (!gistOf) return 0;
            await migrate();
            const due = await all("SELECT publisher, repo, card, gist, gist_tries FROM repos WHERE gist_next IS NOT NULL AND gist_next <= ? AND card IS NOT NULL ORDER BY gist_next LIMIT ?", ms(), max * 5);
            const none = due.filter((r) => !mcpOf(JSON.parse(r.card))), rows = due.filter((r) => !none.includes(r)).slice(0, max);
            const gists = await Promise.all(rows.map(async (r) => { try { return gistSummary(await gistOf(JSON.parse(r.card))); } catch { return null; } }));
            // Only while the card is the one it was asked with: a card re-read meanwhile set its own gist_next.
            const ops = none.map((r) => db.prepare("UPDATE repos SET gist_next = NULL WHERE publisher = ? AND repo = ? AND card = ?").bind(r.publisher, r.repo, r.card));
            rows.forEach((r, i) => {
                const was = r.gist ? JSON.parse(r.gist) : null, got = gists[i];
                const fresh = got && (!was || !got.root || got.root !== was.root), tries = r.gist_tries + 1;
                const next = fresh || tries >= GIST_TRIES ? null : ms() + GIST_RETRY_MS * 2 ** r.gist_tries;
                const gist = got ?? was, text = textOf(r.repo, JSON.parse(r.card), gist);
                ops.push(db.prepare(`UPDATE repos SET gist = ?, gist_next = ?, gist_tries = ?, text = ?,
                    vec = CASE WHEN text = ? THEN vec ELSE NULL END WHERE publisher = ? AND repo = ? AND card = ?`)
                    .bind(gist ? JSON.stringify(gist) : null, next, fresh ? 0 : tries, text, text, r.publisher, r.repo, r.card));
            });
            if (ops.length) await db.batch(ops);
            return rows.length;
        },

        /** Vectors for up to `max` repos that have none, by `embed(texts) → vectors`. → how many. */
        async embedMissing(embed, max = 100) {
            const rows = await all("SELECT publisher, repo, text FROM repos WHERE vec IS NULL LIMIT ?", max);
            if (!rows.length) return 0;
            const vecs = await embed(rows.map((r) => r.text));
            await db.batch(rows.map((r, i) => db.prepare("UPDATE repos SET vec = ? WHERE publisher = ? AND repo = ?")
                .bind(JSON.stringify(Array.from(vecs[i])), r.publisher, r.repo)));
            return rows.length;
        },

        /** Every repo (the view), with its whole card. */
        async rows() { return (await all("SELECT * FROM repos ORDER BY publisher, repo")).map((r) => rowOf(r, true)); },

        /** Repos, newest change first; with `q` (a query vector), nearest first, each with `score`. */
        // ponytail: every vector, every query; fine for thousands of repos, Vectorize past that
        async find({ q, publisher, k = 20 } = {}) {
            const where = publisher ? "WHERE publisher = ?" : "", args = publisher ? [publisher.toLowerCase()] : [];
            if (!q) return (await all(`SELECT * FROM repos ${where} ORDER BY updated DESC, publisher, repo LIMIT ?`, ...args, k)).map((r) => rowOf(r));
            const rows = await all(`SELECT * FROM repos ${where ? where + " AND" : "WHERE"} vec IS NOT NULL`, ...args);
            return rows.map((r) => ({ ...rowOf(r), score: cosine(q, JSON.parse(r.vec)) })).sort((a, b) => b.score - a.score).slice(0, k);
        },

        /** As d1Index's search: the `k` repos nearest `q`. */
        search(q, { k = 10 } = {}) { return this.find({ q, k }); },

        /** One repo, with its whole card, or null. */
        async get(publisher, repo) {
            const r = await db.prepare("SELECT * FROM repos WHERE publisher = ? AND repo = ?").bind(String(publisher).toLowerCase(), repo).first();
            return r ? rowOf(r, true) : null;
        },
    };
}
