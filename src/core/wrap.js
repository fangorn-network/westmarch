// Key wrapping under the pool's MASTER_KEY (docs/SECURITY_AUDIT.md H2). What a Durable Object keeps for an app, its gas key
// and a private app's repo keys, is stored wrapped:
//
//   v1.<iv>.<ct>    AES-256-GCM under the app's own key-encryption key, KEK = HKDF-SHA256(MASTER_KEY, salt
//                   "westmarch:kek:v1", info <app>), with associated data "westmarch:wrap:v1" ‖ 0 ‖ purpose ‖ 0 ‖ app ‖ 0 ‖
//                   slot. So a wrapped value opens only for the app, the purpose ("gas", "repokey") and the slot (its storage
//                   key) it was made for: moved anywhere else, it fails to authenticate.
//   <iv>.<ct>       legacy: AES-GCM under MASTER_KEY itself, no associated data. Still read; `unwrap` says it's legacy so
//                   the caller wraps it again as v1.
//
// The version prefix is what lets MASTER_KEY rotate later: a v2 names its key, and v1 values are re-wrapped as they're read.
// WebCrypto only (HKDF and AES-GCM): no other dependency.

const VERSION = "v1";
const SALT = new TextEncoder().encode("westmarch:kek:v1");
const AD_TAG = "westmarch:wrap:v1";
const IV_BYTES = 12;
const enc = new TextEncoder();

const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** MASTER_KEY's bytes, or throws: 32 bytes of hex, with or without 0x. */
export function masterBytes(master) {
    if (typeof master !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(master)) throw new Error("MASTER_KEY: 32 bytes of hex (wrangler secret put MASTER_KEY)");
    return Uint8Array.from(master.replace(/^0x/, "").match(/../g), (b) => parseInt(b, 16));
}

/** The associated data for one wrapped value. NUL-separated: none of the parts may hold a NUL. */
export function adOf(purpose, app, slot) {
    for (const [what, v] of [["purpose", purpose], ["app", app], ["slot", slot]])
        if (typeof v !== "string" || !v || v.includes("\0")) throw new Error(`wrap: ${what} must be a non-empty string without NUL`);
    return enc.encode([AD_TAG, purpose, app, slot].join("\0"));
}

const kekOf = async (master, app) => {
    const ikm = await crypto.subtle.importKey("raw", masterBytes(master), "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: SALT, info: enc.encode(app) }, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
};
const legacyKeyOf = (master) => crypto.subtle.importKey("raw", masterBytes(master), "AES-GCM", false, ["decrypt"]);

/** Is this a value wrapped before v1? */
export const isLegacy = (value) => typeof value === "string" && !value.startsWith(`${VERSION}.`);

/**
 * A wrapper for one app: { wrap(purpose, slot, bytes) → string, unwrap(purpose, slot, value) → { bytes, legacy } }.
 * `unwrap` throws when the value doesn't authenticate (another app, purpose or slot, or another MASTER_KEY).
 */
export function wrapper(master, app) {
    masterBytes(master); // fail now, not on first use
    adOf("check", app, "check");
    let kek;
    const key = () => (kek ??= kekOf(master, app));
    return {
        async wrap(purpose, slot, bytes) {
            if (!(bytes instanceof Uint8Array)) throw new Error("wrap: bytes must be a Uint8Array");
            const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
            const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: adOf(purpose, app, slot) }, await key(), bytes));
            return `${VERSION}.${b64(iv)}.${b64(ct)}`;
        },
        async unwrap(purpose, slot, value) {
            if (typeof value !== "string") throw new Error("unwrap: not a wrapped value");
            const parts = value.split(".");
            if (!isLegacy(value)) {
                if (parts.length !== 3) throw new Error("unwrap: malformed v1 value");
                const [, iv, ct] = parts.map((p, i) => (i ? unb64(p) : p));
                return { bytes: new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: adOf(purpose, app, slot) }, await key(), ct)), legacy: false };
            }
            if (parts.length !== 2) throw new Error("unwrap: malformed legacy value");
            const [iv, ct] = parts.map(unb64);
            return { bytes: new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await legacyKeyOf(master), ct)), legacy: true };
        },
    };
}

/** For tests and the legacy path's own test: a value as it was wrapped before v1. */
export async function wrapLegacy(master, bytes) {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const k = await crypto.subtle.importKey("raw", masterBytes(master), "AES-GCM", false, ["encrypt"]);
    return `${b64(iv)}.${b64(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, bytes)))}`;
}
