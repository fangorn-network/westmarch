// The gist of an index: its records clustered by meaning (spherical k-means over the vectors search already ranks by),
// each cluster with its size, the words that set it apart, its record types, and the records nearest its centre.
// What top-k search can't answer: "what's in here, and how much of each?". Served as GET /centroids.json and the
// MCP tool `gist` (src/indexer/index.js, src/indexer/mcp.js); computed by the cron, not per request.
//
// Pure: no database. src/search/d1.js reads a sample's vectors and text to fit on, then every vector a page at a time to
// tally, and fills in the exemplars' records.
//
// ponytail: terms come from the sample's text, so a cluster much smaller than n / SAMPLE records can have none.

export const MAX_CLUSTERS = 24;
export const SAMPLE = 5000;        // vectors k-means fits on (and whose text the terms come from); every vector is then tallied
const ITERATIONS = 25;
const TERMS = 8, EXEMPLARS = 3, TYPES = 5;

/** How many clusters for `n` records: √(n/2), between 1 and MAX_CLUSTERS. */
export const clustersFor = (n) => Math.max(1, Math.min(MAX_CLUSTERS, Math.round(Math.sqrt(n / 2))));

/** A seeded PRNG (mulberry32): the same root clusters the same way. */
export function rng(seed) {
    let a = 0;
    for (const ch of String(seed)) a = (Math.imul(a, 31) + ch.charCodeAt(0)) | 0;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** A unit-length Float32Array of `v` (int8, float or plain array). */
export function unit(v) {
    const out = Float32Array.from(v);
    let n = 0;
    for (let i = 0; i < out.length; i++) n += out[i] * out[i];
    n = Math.sqrt(n);
    if (n) for (let i = 0; i < out.length; i++) out[i] /= n;
    return out;
}

const dot = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += a[i] * b[i]; return d; };

/** The index of the centre nearest `v` (by cosine; all unit length), and its similarity. */
function nearest(v, centres) {
    let best = 0, sim = -Infinity;
    for (let c = 0; c < centres.length; c++) { const s = dot(v, centres[c]); if (s > sim) { sim = s; best = c; } }
    return [best, sim];
}

/**
 * Spherical k-means on unit vectors `vecs`, seeded k-means++ by `random`. → unit centres (fewer than k when there are
 * fewer distinct vectors).
 */
export function kmeans(vecs, k, random = rng(0), iterations = ITERATIONS) {
    if (!vecs.length) return [];
    const centres = [vecs[Math.floor(random() * vecs.length)]];
    const far = vecs.map((v) => 1 - dot(v, centres[0]));
    while (centres.length < k) {
        const total = far.reduce((a, b) => a + Math.max(b, 0), 0);
        if (total <= 1e-9) break; // every vector is already a centre
        let r = random() * total, i = 0;
        while (i < vecs.length - 1 && (r -= Math.max(far[i], 0)) > 0) i++;
        centres.push(vecs[i]);
        for (let j = 0; j < vecs.length; j++) far[j] = Math.min(far[j], 1 - dot(vecs[j], vecs[i]));
    }
    const of = new Int32Array(vecs.length).fill(-1), dim = vecs[0].length;
    for (let it = 0; it < iterations; it++) {
        let moved = 0;
        for (let j = 0; j < vecs.length; j++) { const [c] = nearest(vecs[j], centres); if (c !== of[j]) { of[j] = c; moved++; } }
        if (!moved) break;
        const sums = centres.map(() => new Float32Array(dim));
        for (let j = 0; j < vecs.length; j++) { const s = sums[of[j]], v = vecs[j]; for (let d = 0; d < dim; d++) s[d] += v[d]; }
        // An emptied cluster keeps its old centre: it may win members back, else it's dropped as empty at the end.
        for (let c = 0; c < centres.length; c++) if (sums[c].some((x) => x)) centres[c] = unit(sums[c]);
    }
    return centres;
}

const STOP = new Set(("the and for with that this from are was were has have had not but you your our their its into than then them " +
    "they what which who will can all any one two more most other some such only also over each about when where how out use used using " +
    "true false null none http https www com org net html json yes per via get set new").split(" "));

// A `key.path: ` at the start of a line of embedText's leaves. Lowercase-first, so a summary's "Wisconsin: …" keeps its word.
const KEY = /^[a-z_$][\w.$-]*: /;
/** The words of a record's text (src/embed/local.js embedText: a summary, or "key.path: value" lines), values only, as a set. */
export function wordsOf(text) {
    const out = new Set();
    for (const line of String(text ?? "").split("\n")) {
        const value = line.replace(KEY, "");
        for (const w of value.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) ?? [])
            if (/^\p{L}/u.test(w) && w.length >= 3 && w.length <= 24 && !STOP.has(w) && !/^(baf[a-z0-9]+|qm[a-z0-9]+)$/.test(w)) out.add(w);
    }
    return out;
}

/** A short name for a record: its payload's name, title or label, else the first line of its text. */
export function labelOf(payload, text = "") {
    for (const k of ["name", "title", "label", "displayName", "summary"]) {
        const v = payload?.[k];
        if (typeof v === "string" && v.trim()) return v.trim().slice(0, 120);
    }
    return String(text).split("\n").find((l) => l.trim())?.replace(KEY, "").slice(0, 120) ?? "";
}

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const int8 = (v) => Int8Array.from(v, (x) => Math.max(-127, Math.min(127, Math.round(x * 127))));

/**
 * Centres for a gist, fitted on `sample` (vectors, any numeric arrays): spherical k-means, k = clustersFor(`records`), the
 * whole index's size, so a sample of it gives as many clusters as the whole would. `seed` makes it repeatable.
 */
export function fit(sample, { records = sample.length, k = clustersFor(records), seed = 0 } = {}) {
    return kmeans(sample.map(unit), k, rng(seed));
}

/**
 * Counts records against fitted `centres`, one at a time, holding only per-cluster totals (never the records): so a gist
 * of any size index takes the same memory. `add({ key, vec, type })` every record once; `words(vec, text)` each sampled
 * record's text, for the terms. `result()` → { records, k, clusters: [{ id, size, share, cohesion, terms, types,
 * exemplars: [{ key, score }], centroid (base64 int8, as the index stores vectors) }] }, biggest first. The caller turns
 * exemplar keys into records.
 */
export function tally(centres) {
    const cl = centres.map(() => ({ size: 0, sim: 0, types: new Map(), docs: 0, df: new Map(), best: [] }));
    const df = new Map();
    let docs = 0, records = 0;
    return {
        add({ key, vec, type }) {
            const [c, sim] = nearest(unit(vec), centres), x = cl[c];
            records++; x.size++; x.sim += sim;
            x.types.set(type ?? null, (x.types.get(type ?? null) ?? 0) + 1);
            if (x.best.length < EXEMPLARS || sim > x.best.at(-1).score) x.best = [...x.best, { key, score: sim }].sort((a, b) => b.score - a.score).slice(0, EXEMPLARS);
        },
        words(vec, text) {
            const x = cl[nearest(unit(vec), centres)[0]];
            docs++; x.docs++;
            for (const w of wordsOf(text)) { df.set(w, (df.get(w) ?? 0) + 1); x.df.set(w, (x.df.get(w) ?? 0) + 1); }
        },
        result() {
            // c-TF-IDF: how often a word is in the cluster's records, weighted by how rare it is across all of them.
            const termsOf = (x) => [...x.df].filter(([, n]) => n >= Math.min(2, x.docs))
                .map(([w, n]) => [w, (n / x.docs) * Math.log(1 + docs / df.get(w))]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
                .slice(0, TERMS).map(([w]) => w);
            const clusters = cl.map((x, c) => ({ x, c })).filter(({ x }) => x.size).sort((a, b) => b.x.size - a.x.size).map(({ x, c }, id) => ({
                id, size: x.size, share: Math.round((x.size / records) * 1000) / 1000, cohesion: Math.round((x.sim / x.size) * 100) / 100,
                terms: termsOf(x),
                types: Object.fromEntries([...x.types].sort((a, b) => b[1] - a[1]).slice(0, TYPES)),
                exemplars: x.best.map((e) => ({ key: e.key, score: Math.round(e.score * 1000) / 1000 })),
                centroid: b64(new Uint8Array(int8(centres[c]).buffer)),
            }));
            return { records, k: clusters.length, clusters };
        },
    };
}

/**
 * The gist of `points` held in memory: [{ key, vec, type, text? }] (text only on those to draw terms from). Fits on a
 * seeded sample of up to `sample`, then tallies every point. src/search/d1.js does the same a page at a time.
 */
export function gistOf(points, { seed = 0, k = clustersFor(points.length), sample = SAMPLE } = {}) {
    const random = rng(seed), order = points.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const t = tally(fit(order.slice(0, sample).map((i) => points[i].vec), { k, seed }));
    for (const p of points) { t.add(p); if (p.text != null) t.words(p.vec, p.text); }
    return t.result();
}

/** The gist the cron saved (meta "centroids"), as GET /centroids.json serves it; null before the first, or on a repos index. */
export async function savedGist(index) {
    const c = index.gist && await index.getMeta("centroids");
    if (!c) return null;
    const { version, computed, ...rest } = c;
    return { ...rest, computed: new Date(computed).toISOString() };
}
