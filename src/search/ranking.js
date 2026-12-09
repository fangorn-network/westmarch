// Quote user terms before passing them to SQLite's FTS query parser.
export function lexicalTerms(query) {
    const words = query.match(/[^\s"]+/g) ?? [];
    return [...new Set(words.map((word) => word.toLowerCase()))].slice(0, 64)
        .map((word) => `"${word}"`).join(" OR ");
}

export function fuseRanks(lists) {
    const scores = new Map();
    for (const list of lists) list.forEach(({ rowid }, i) => scores.set(rowid, (scores.get(rowid) ?? 0) + 1 / (60 + i + 1)));
    return [...scores].sort((a, b) => b[1] - a[1]).map(([rowid, score]) => ({ rowid, score }));
}

/**
 * Hybrid ranking by score, not by rank: `semantic` is every candidate's cosine to the query ({ rowid, score }, the
 * union of both candidate lists, so a strong word match is never missing its semantic half), `lexical` the full-text
 * matches with their BM25 relevance (higher is better). Each side is scaled by its best candidate (cosine / best cosine,
 * relevance / best relevance) and the two are mixed `alpha` to 1 − alpha. Unlike reciprocal rank, a match far ahead on
 * one side stays ahead, and unlike min–max scaling, a word match that's last by meaning still keeps its cosine's worth.
 * Measured on 20 queries over 3,029 real records (power plants, coal mines, shale plays, disasters, DoD personnel) with
 * EmbeddingGemma: MRR@10 0.950, against 0.932 for reciprocal rank on the same text and 0.900 as it was before (rank
 * fusion over every-leaf text, unstemmed); alpha 0.5 to 0.7 all land within 0.025.
 */
export function fuseScores(semantic, lexical, alpha = 0.6) {
    const cos = new Map(semantic.map((r) => [r.rowid, r.score])), rel = new Map(lexical.map((r) => [r.rowid, r.score]));
    const top = Math.max(0, ...cos.values()), best = Math.max(0, ...rel.values());
    const side = (m, max, rowid) => (max > 0 ? Math.max(0, m.get(rowid) ?? 0) / max : 0);
    return [...new Set([...cos.keys(), ...rel.keys()])].map((rowid) => ({ rowid, score: alpha * side(cos, top, rowid) + (1 - alpha) * side(rel, best, rowid) }))
        .sort((a, b) => b.score - a.score || a.rowid - b.rowid);
}
