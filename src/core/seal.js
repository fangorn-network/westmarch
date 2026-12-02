// Sealed records: a private app (CONFIG.private, src/pool/tenant.js) stores what people publish through it encrypted, so
// the chain and IPFS hold only ciphertext, and decrypts it to index and serve it. The person sends ordinary records;
// the app seals them in /publish (src/indexer/publisher.js) and opens them in its index (src/search/d1.js) and in MCP get.
//
//   payload   { "@sealed": base64(iv || AES-256-GCM(JSON of the payload)) }
//   file      iv || AES-256-GCM(bytes), stored as is; the sealed payload keeps its src and mime
//
// Each is bound to where it lives (publisher, repo, id) as associated data, so a sealed payload copied into another record
// doesn't open. The key is the repo's own, one random key per publisher/repo (`keyFor`): the app holds it today; later a
// key-release network can hold it instead, and nothing already sealed changes.

export const SEALED = "@sealed";
const IV = 12;
const enc = new TextEncoder(), dec = new TextDecoder();

export const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const where = (publisher, repo, id, part) => enc.encode(`fangorn-sealed-v1\n${publisher.toLowerCase()}\n${repo}\n${id}\n${part}`);

/** Is this payload sealed? */
export const isSealed = (payload) => typeof payload?.[SEALED] === "string" && Object.keys(payload).length === 1;

/** A raw 32-byte key as an AES-GCM CryptoKey. */
export const aesKeyOf = (raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

async function encrypt(key, bytes, aad) {
    const iv = crypto.getRandomValues(new Uint8Array(IV));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, bytes));
    const out = new Uint8Array(IV + ct.length);
    out.set(iv);
    out.set(ct, IV);
    return out;
}
const decrypt = async (key, bytes, aad) =>
    new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, IV), additionalData: aad }, key, bytes.subarray(IV)));

/**
 * A sealer over `keyFor(publisher, repo, { create }) → CryptoKey | null` (create: make the repo's key if it has none).
 *   seal(publisher, repo, id, payload) → sealed payload        open(…, payload) → the payload (as is when not sealed)
 *   sealFile(publisher, repo, id, bytes) → bytes                openFile(…, bytes) → bytes
 * `open` leaves a payload it has no key for sealed: a record some other app sealed is indexed as it is, and doesn't
 * stop the index.
 */
export function sealer(keyFor) {
    return {
        async seal(publisher, repo, id, payload) {
            const key = await keyFor(publisher, repo, { create: true });
            return { [SEALED]: b64(await encrypt(key, enc.encode(JSON.stringify(payload ?? {})), where(publisher, repo, id, "payload"))) };
        },
        async open(publisher, repo, id, payload) {
            if (!isSealed(payload)) return payload;
            const key = await keyFor(publisher, repo, { create: false });
            if (!key) return payload;
            try { return JSON.parse(dec.decode(await decrypt(key, unb64(payload[SEALED]), where(publisher, repo, id, "payload")))); }
            catch { return payload; } // not ours, or moved from another record
        },
        async sealFile(publisher, repo, id, bytes) {
            return encrypt(await keyFor(publisher, repo, { create: true }), bytes, where(publisher, repo, id, "file"));
        },
        async openFile(publisher, repo, id, bytes) {
            const key = await keyFor(publisher, repo, { create: false });
            if (!key) throw new Error(`no key for ${publisher}/${repo}`);
            return decrypt(key, bytes, where(publisher, repo, id, "file"));
        },
    };
}
