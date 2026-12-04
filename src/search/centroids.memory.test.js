import { test, expect } from "vitest";
import { execFileSync } from "node:child_process";

// The gist's memory doesn't grow with the index: d1Index.gist over N records, in a child `node --expose-gc` (a vitest
// worker can't force a collection, and without one the numbers are noise). Before each query the child collects and
// measures what's still held (V8 heap + ArrayBuffers: vectors live in the latter); the peak is what the gist retains.
// The database itself (node:sqlite) is native memory, outside both. Holding every vector would cost ~1.3 KB a record
// (int8 + a float32 copy): ~100 MB more at 100k than at 20k.

const PROBE = `
import { d1Shim } from ${JSON.stringify(new URL("../testing/fakes.js", import.meta.url).href)};
import { d1Index, SCHEMA } from ${JSON.stringify(new URL("./d1.js", import.meta.url).href)};
const N = Number(process.argv[1]), DIM = 256, TOPICS = 30;
let s = 7; const rand = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
const topics = Array.from({ length: TOPICS }, () => Array.from({ length: DIM }, () => rand() - 0.5));
const db = await d1Shim();
await db.exec(SCHEMA);
for (let i = 0; i < N; i += 5000) {
    const ops = [];
    for (let j = i; j < Math.min(N, i + 5000); j++) {
        const t = j % TOPICS, vec = Int8Array.from(topics[t], (x) => Math.round(Math.max(-1, Math.min(1, x + (rand() - 0.5) * 0.6)) * 127));
        ops.push(db.prepare("INSERT INTO records (publisher, repo, id, cid, type, payload, text, vec) VALUES ('0xp', 'r', ?, 'c', 'doc', ?, ?, ?)")
            .bind("d" + j, JSON.stringify({ name: "doc " + j }), "name: doc " + j + "\\ndescription: about topic" + t + " " + "filler words ".repeat(40), vec.buffer));
    }
    await db.batch(ops);
}
const held = () => { globalThis.gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
const prepare = db.prepare, base = held();
let peak = 0, queries = 0;
db.prepare = (sql) => { queries++; peak = Math.max(peak, held() - base); return prepare(sql); };
const g = await d1Index({ db }).gist({ seed: "m" });
peak = Math.max(peak, held() - base);
console.log(JSON.stringify({ records: g.records, k: g.k, sized: g.clusters.reduce((a, c) => a + c.size, 0), peak, queries }));
`;

const probe = (n) => JSON.parse(execFileSync(process.execPath, ["--expose-gc", "--no-warnings", "--input-type=module", "-e", PROBE, String(n)], { encoding: "utf8", maxBuffer: 1 << 20 }).trim().split("\n").at(-1));

test("d1 gist: what it holds stays the same from 20k records to 100k", { timeout: 120_000 }, () => {
    const small = probe(20_000), big = probe(100_000);
    for (const [r, n] of [[small, 20_000], [big, 100_000]]) expect(r).toMatchObject({ records: n, sized: n, k: 24 });
    const MB = 1e6;
    expect(big.peak).toBeLessThan(30 * MB);                     // fit sample (5,000 vectors and texts) + a page + term counts
    expect(big.peak - small.peak).toBeLessThan(8 * MB);         // vs ~100 MB if it held every vector
    expect(big.queries).toBeGreaterThan(small.queries);         // it did page through the bigger one
});
