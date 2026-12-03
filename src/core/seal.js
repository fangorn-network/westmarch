// Sealed records: a private app (CONFIG.private, src/pool/tenant.js) stores what people publish through it encrypted, so
// the chain and IPFS hold only ciphertext, and decrypts it to index and serve it. The person sends ordinary records;
// the app seals them in /publish (src/indexer/publisher.js) and opens them in its index (src/search/d1.js) and in MCP get.
//
// The crypto is the SDK's paid fields (@fangorn-network/sdk, crypto/paid): one random repo key per publisher/repo, under
// the statement (chain, SettlementRegistry, publisher, repoId, generation 0); each record's key derived from it with
// recordKey(id); the payload and the file encrypted as fields "payload" and "file". So what a private app seals is what a
// key server (or, later, a key-release network) can open: given the repo key as a deposit, it can hand out one record's
// key without the repo's. Only the payload's shape is this app's:
//
//   payload   { "@sealed": base64(nonce || AES-256-GCM), "gadget": "field-v1" }
//   file      nonce || AES-256-GCM(bytes), stored as is; the sealed payload keeps its src and mime

import { GADGET_FIELD_V1, decryptField, deriveRecordKey, encryptField, recordKey, repoId, statement } from "@fangorn-network/sdk";

export const SEALED = "@sealed";
/** The generation a private app's repo keys are made under. The repo key never changes, so it stays 0. */
const GENERATION = 0n;
const enc = new TextEncoder(), dec = new TextDecoder();

export const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Is this payload sealed? */
export const isSealed = (payload) => typeof payload?.[SEALED] === "string" && payload.gadget === GADGET_FIELD_V1;

/**
 * A sealer over `keyFor(publisher, repo, { create }) → { kRepo, chainId, registry } | null` (create: make it if there's
 * none): the 32-byte repo key and the chain and SettlementRegistry its statement names, kept with the key so a registry
 * redeployed later doesn't change what opens what.
 *   seal(publisher, repo, id, payload) → sealed payload        open(…, payload) → the payload (as is when not sealed)
 *   sealFile(publisher, repo, id, bytes) → bytes                openFile(…, bytes) → bytes
 * `open` leaves a payload sealed when it can't open it, so one record doesn't stop the index. Two cases differ:
 *  - no key for the repo (a record some other app sealed): expected, nothing reported;
 *  - a key, but the payload doesn't authenticate or isn't JSON: it was tampered with, copied from another record, or
 *    sealed by a bug. `onFailure({ publisher, repo, id, field, reason })` is told (docs/SECURITY_AUDIT.md H4).
 * `openFile` throws in both cases (there's no "as is" for a file), and reports the second the same way.
 */
export function sealer(keyFor, { onFailure = () => {} } = {}) {
    const failed = async (publisher, repo, id, field, e) => {
        try { await onFailure({ publisher: publisher.toLowerCase(), repo, id, field, reason: e?.message ?? String(e) }); } catch { /* reporting never breaks a read */ }
    };
    const recordOf = async (publisher, repo, id, create) => {
        const held = await keyFor(publisher, repo, { create });
        if (!held) return null;
        const { kRepo, chainId, registry } = held;
        const stmt = statement({ chainId, registry, publisher: publisher.toLowerCase(), repo: repoId(repo), generation: GENERATION }), key = recordKey(id);
        return { kRecord: deriveRecordKey(kRepo, stmt, key), stmt, key };
    };
    return {
        async seal(publisher, repo, id, payload) {
            const { kRecord, stmt, key } = await recordOf(publisher, repo, id, true);
            return { [SEALED]: b64(encryptField(kRecord, enc.encode(JSON.stringify(payload ?? {})), stmt, key, "payload")), gadget: GADGET_FIELD_V1 };
        },
        async open(publisher, repo, id, payload) {
            if (!isSealed(payload)) return payload;
            const r = await recordOf(publisher, repo, id, false);
            if (!r) return payload;
            try { return JSON.parse(dec.decode(decryptField(r.kRecord, unb64(payload[SEALED]), r.stmt, r.key, "payload"))); }
            catch (e) { await failed(publisher, repo, id, "payload", e); return payload; }
        },
        async sealFile(publisher, repo, id, bytes) {
            const { kRecord, stmt, key } = await recordOf(publisher, repo, id, true);
            return encryptField(kRecord, bytes, stmt, key, "file");
        },
        async openFile(publisher, repo, id, bytes) {
            const r = await recordOf(publisher, repo, id, false);
            if (!r) throw new Error(`no key for ${publisher}/${repo}`);
            try { return decryptField(r.kRecord, bytes, r.stmt, r.key, "file"); }
            catch (e) { await failed(publisher, repo, id, "file", e); throw new Error(`${publisher}/${repo}/${id}: the file doesn't open with this app's key`); }
        },
    };
}
