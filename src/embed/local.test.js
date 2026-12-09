import { test, expect } from "vitest";
import { localEmbedder, textOf, embedText, EMBED_CHARS } from "./local.js";

test("textOf: every leaf as `path: value`", () => {
    expect(textOf({ name: "oak", dims: { w: 2 }, tags: ["a", "b"] })).toBe("name: oak\ndims.w: 2\ntags.0: a\ntags.1: b");
});

test("embedText: the payload's own text when it has one; else its leaves without IDs, addresses or array numbers; capped", () => {
    // a summary wins over everything else, coordinates and all
    const play = { play: "Marcellus", geometry: { type: "Polygon", coordinates: [[[-75.2, 42.3], [-75.1, 42.2]]] }, text: " Marcellus play (Appalachian basin): shale. " };
    expect(embedText(play)).toBe("Marcellus play (Appalachian basin): shale.");
    // no summary: the leaves, less what only crowds out the words
    expect(embedText({ ...play, text: "", source: { cid: "bafyreibrzzawjkp6hg5tswy7vnnbao5cpyfnrmest2ojjb5qhkadcsin3u", publisher: "0x1b6170144e5b0f586d706e06d6507999a477b288" }, years: [{ year: 1980, n: 2 }] }))
        .toBe("play: Marcellus\ngeometry.type: Polygon\nyears.0.year: 1980\nyears.0.n: 2");
    expect(embedText({ tags: ["oak", "table"], sizes: [2, 3] })).toBe("tags.0: oak\ntags.1: table");
    // never past what the model reads: a summary that comes last is not cut off by a long payload, and a long text is capped
    expect(embedText({ generators: Array.from({ length: 2000 }, (_, i) => ({ id: `g${i}`, mw: 1 })), text: "Project Matador" })).toBe("Project Matador");
    expect(embedText({ text: "x".repeat(EMBED_CHARS * 2) })).toHaveLength(EMBED_CHARS);
    expect(embedText({ log: "y".repeat(EMBED_CHARS * 2) })).toHaveLength(EMBED_CHARS);
});

// The real model: EmbeddingGemma via westmarch (downloads ~300 MB once). EMBED_LOCAL=1 npm test
test.skipIf(!process.env.EMBED_LOCAL)("localEmbedder: 256-d unit vectors, near for near texts, queries in the same space", async () => {
    const e = localEmbedder();
    const [a, b, c] = await e.embed(["an oak dining table", "a wooden kitchen table", "quarterly tax filing"]);
    const dot = (x, y) => x.reduce((s, v, i) => s + v * y[i], 0);
    expect(a).toHaveLength(256);
    expect(dot(a, a)).toBeCloseTo(1, 4);
    expect(dot(a, b)).toBeGreaterThan(dot(a, c));
    const q = await e.query("somewhere to eat dinner");
    expect(dot(q, a)).toBeGreaterThan(dot(q, c));
}, 120_000);
