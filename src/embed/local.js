// An embedder is `{ id, embed(texts) → vectors, query(text) → vector }`. `id` names the vector space:
// vectors from two models are not comparable, and nothing would say so.

import { DOCUMENT, EMBED_DIM, EMBED_DTYPE, EMBED_MODEL, QUERY, embedRaw } from "./gemma.js";

/** EmbeddingGemma in-process (transformers.js, via westmarch): the same space westmarch searches. */
export const localEmbedder = () => ({
    id: { model: EMBED_MODEL, dim: EMBED_DIM, dtype: EMBED_DTYPE },
    embed: (texts) => embedRaw(texts.map((t) => DOCUMENT + t)),
    query: async (text) => (await embedRaw([QUERY + text]))[0],
});

/** Every leaf of a payload as `path: value`, one per line. */
export function textOf(payload, path = "") {
    if (payload == null) return "";
    if (typeof payload !== "object") return `${path}: ${payload}`;
    return Object.entries(payload).map(([k, v]) => textOf(v, path ? `${path}.${k}` : k)).filter(Boolean).join("\n");
}

/** At most this much of a record's text is embedded: EmbeddingGemma reads 2,048 tokens, about 6,000 characters. */
export const EMBED_CHARS = 6000;
/** Which way embedText makes text: an index whose vectors came from another way must embed again (sqlite.js, d1.js retext). */
export const TEXT_VERSION = 2;
// Content IDs and addresses: no meaning a model can use, and many tokens each. Empty strings say nothing either.
const OPAQUE = /^(baf[a-z2-7]{20,}|Qm[1-9A-HJ-NP-Za-km-z]{44}|0x[0-9a-fA-F]{40,})$/;
function leaves(v, path, inArray) {
    if (v == null) return "";
    if (typeof v !== "object") return (inArray && typeof v === "number") || (typeof v === "string" && (!v.trim() || OPAQUE.test(v))) ? "" : `${path}: ${v}`;
    const array = Array.isArray(v);
    return Object.entries(v).map(([k, x]) => leaves(x, path ? `${path}.${k}` : k, array)).filter(Boolean).join("\n");
}

/**
 * The text a record is embedded by, and matched in by full-text search: its payload's own `text` (the summary a
 * publisher writes for search) when it has one; else its leaves as `path: value` lines, leaving out content IDs,
 * addresses and the numbers in arrays (coordinates, series), which only crowd out the words. Either way no more than
 * the model reads: past that a vector says nothing about the rest, and a record's summary often comes last.
 */
export function embedText(payload) {
    const own = typeof payload?.text === "string" ? payload.text.trim() : "";
    return (own || leaves(payload, "", false)).slice(0, EMBED_CHARS);
}
