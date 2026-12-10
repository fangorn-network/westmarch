// The pool's list of apps: Durable Objects can't be listed, so one Directory object keeps every pooled app and every
// Worker of its own listed with it, with each one's owner and what routing a publish needs.

import { DurableObject } from "cloudflare:workers";
import { followerOf, takes } from "./control.js";

/**
 * The apps in the pool (Durable Objects can't be listed, so this keeps the list), and the Workers of their own listed
 * with it: each one's owner and what routing a publish needs (src/pool/control.js metaOf), so no app wakes to be found.
 */
export class Directory extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, created TEXT NOT NULL)");
        const cols = new Set(ctx.storage.sql.exec("PRAGMA table_info(apps)").toArray().map((c) => c.name));
        for (const [c, type] of [["owner", "TEXT"], ["runtime", "TEXT NOT NULL DEFAULT 'pool'"], ["url", "TEXT"], ["meta", "TEXT"], ["paused", "INTEGER NOT NULL DEFAULT 0"]])
            if (!cols.has(c)) ctx.storage.sql.exec(`ALTER TABLE apps ADD COLUMN ${c} ${type}`);
    }
    /** Adds or updates `name`. Fields left out keep their value; `owner` is kept once set unless given. */
    async add(name, { owner, runtime, url, meta, paused } = {}) {
        this.ctx.storage.sql.exec(`INSERT INTO apps (name, created, owner, runtime, url, meta, paused) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET owner = coalesce(excluded.owner, owner), runtime = excluded.runtime,
              url = coalesce(excluded.url, url), meta = coalesce(excluded.meta, meta), paused = excluded.paused`,
            name, new Date().toISOString(), owner ?? null, runtime ?? "pool", url ?? null, meta ? JSON.stringify(meta) : null, paused ? 1 : 0);
    }
    async remove(name) { this.ctx.storage.sql.exec("DELETE FROM apps WHERE name = ?", name); }
    async get(name) { return this.list().then((all) => all.find((a) => a.name === name) ?? null); }
    /** Every entry, or only `owner`'s. */
    async list({ owner } = {}) {
        return this.ctx.storage.sql.exec("SELECT name, created, owner, runtime, url, meta, paused FROM apps ORDER BY name").toArray()
            .map((r) => ({ ...r, meta: r.meta ? JSON.parse(r.meta) : null, paused: Boolean(r.paused) }))
            .filter((r) => !owner || r.owner === owner);
    }
    /** The entries that take a publish into `publisher`'s `repo`: following it, publishing, not paused. */
    async routes(publisher, repo) { return (await this.list()).filter((r) => !r.paused && takes(r.meta, publisher, repo)); }
    /**
     * The pooled apps on `network` that follow any of `moved` ([{ publisher, repo }]), not paused: the ones the watcher
     * wakes (src/pool/watcher.js). An entry without meta (made before the directory kept it) is woken by any move, on any
     * network.
     */
    async followers(network, moved) {
        const out = [];
        for (const r of await this.list()) {
            if (r.runtime !== "pool" || r.paused) continue;
            if (!r.meta) { out.push(r.name); continue; }
            if ((r.meta.network ?? "baseSepolia") !== network) continue;
            const follows = followerOf(r.meta);
            if (moved.some(({ publisher, repo }) => follows(publisher, repo))) out.push(r.name);
        }
        return out;
    }
    // ponytail: reads and matches every entry per call (once per watcher log read that saw a move). Index exact
    // publisher/repo follows in SQL when the directory grows into the tens of thousands.
}
