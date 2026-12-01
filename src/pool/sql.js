// A D1-shaped database over a Durable Object's SQLite (ctx.storage.sql), so src/search/d1.js runs unchanged inside one.
// Only what d1.js uses: prepare(sql).bind(...).first() / .all() / .run(), batch(statements) and exec(sql).
// Differences from D1, all hidden here: the DO's calls are synchronous, a batch is storage.transactionSync, and a
// BLOB reads back as an ArrayBuffer (d1.js's unpack takes either).

/**
 * `storage`: a Durable Object's ctx.storage (its `sql`, and `transactionSync` for batches). `onRows(read, written)`, if
 * given, hears each statement's rows read and written (the cursor's counts, which Cloudflare bills by).
 */
export function d1OfSql(storage, onRows) {
    const { sql } = storage;
    const rows = (query, args) => {
        const cursor = sql.exec(query, ...args), out = cursor.toArray();
        onRows?.(cursor.rowsRead ?? 0, cursor.rowsWritten ?? 0);
        return out;
    };
    const stmt = (query, args = []) => ({
        bind: (...a) => stmt(query, a),
        first: async () => rows(query, args)[0] ?? null,
        all: async () => ({ results: rows(query, args) }),
        run: async () => { rows(query, args); return { success: true }; },
        now: () => rows(query, args),
    });
    return {
        prepare: (query) => stmt(query),
        exec: async (query) => { rows(query, []); },
        /** One transaction, as D1 runs a batch: all of it lands, or none. */
        batch: async (ops) => storage.transactionSync(() => ops.map((o) => o.now())),
    };
}
