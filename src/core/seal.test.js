import { test, expect } from "vitest";
import { decryptField, deriveRecordKey, recordKey, repoId, statement, newRepoKey } from "@fangorn-network/sdk";
import { sealer, isSealed, SEALED } from "./seal.js";

const ALICE = "0x00000000000000000000000000000000000000A1", REGISTRY = "0x00000000000000000000000000000000000000cc";
/** keyFor over a Map, as the pool's repoKeys is over storage: made on create, null when missing. */
const keys = () => {
    const held = new Map();
    return async (publisher, repo, { create }) => {
        const k = `${publisher.toLowerCase()}/${repo}`;
        if (!held.has(k) && create) held.set(k, { kRepo: newRepoKey(), chainId: 84532, registry: REGISTRY });
        return held.get(k) ?? null;
    };
};

test("a sealed payload is ciphertext only, and opens to what was sealed", async () => {
    const s = sealer(keys()), payload = { title: "my notes", tags: ["a"] };
    const sealed = await s.seal(ALICE, "me", "n1", payload);
    expect(isSealed(sealed)).toBe(true);
    expect(Object.keys(sealed)).toEqual([SEALED, "gadget"]);
    expect(JSON.stringify(sealed)).not.toMatch(/my notes/);
    expect(await s.open(ALICE, "me", "n1", sealed)).toEqual(payload);
    expect(await s.open(ALICE.toLowerCase(), "me", "n1", sealed)).toEqual(payload); // the address's case doesn't matter
    expect(await s.seal(ALICE, "me", "n1", payload)).not.toEqual(sealed); // a fresh iv each time
});

test("a sealed payload opens only where it was sealed, and only with its repo's key", async () => {
    const k = keys(), s = sealer(k), sealed = await s.seal(ALICE, "me", "n1", { x: 1 });
    expect(await s.open(ALICE, "me", "n2", sealed)).toBe(sealed); // copied into another record: stays sealed
    await k(ALICE, "other", { create: true });
    expect(await s.open(ALICE, "other", "n1", sealed)).toBe(sealed); // another repo's key
    expect(await sealer(keys()).open(ALICE, "me", "n1", sealed)).toBe(sealed); // another app: no key, left as it is
    const plain = { title: "public" };
    expect(await s.open(ALICE, "me", "n1", plain)).toBe(plain); // not sealed: as is
    expect(isSealed({ [SEALED]: "x" })).toBe(false); // no gadget
});

test("it's the SDK's paid-field scheme: the record key from the repo key opens the payload, as a key server would", async () => {
    const k = keys(), s = sealer(k), sealed = await s.seal(ALICE, "me", "n1", { x: 1 });
    const { kRepo } = await k(ALICE, "me", { create: false });
    const stmt = statement({ chainId: 84532, registry: REGISTRY, publisher: ALICE.toLowerCase(), repo: repoId("me"), generation: 0n });
    const kRecord = deriveRecordKey(kRepo, stmt, recordKey("n1")); // one record's key, without the repo's
    const plain = decryptField(kRecord, Uint8Array.from(atob(sealed[SEALED]), (c) => c.charCodeAt(0)), stmt, recordKey("n1"), "payload");
    expect(JSON.parse(new TextDecoder().decode(plain))).toEqual({ x: 1 });
});

test("a sealed file opens to its bytes, and not in another record", async () => {
    const s = sealer(keys()), bytes = new TextEncoder().encode("hello file");
    const sealed = await s.sealFile(ALICE, "me", "f", bytes);
    expect(new TextDecoder().decode(sealed)).not.toMatch(/hello/);
    expect(new TextDecoder().decode(await s.openFile(ALICE, "me", "f", sealed))).toBe("hello file");
    await expect(s.openFile(ALICE, "me", "g", sealed)).rejects.toThrow();
    await expect(sealer(keys()).openFile(ALICE, "me", "f", sealed)).rejects.toThrow(/no key/);
});

test("a payload that doesn't open with the repo's key is reported; one with no key isn't", async () => {
    const seen = [], k = keys(), s = sealer(k, { onFailure: (f) => seen.push(f) });
    const sealed = await s.seal(ALICE, "me", "n1", { x: 1 });
    expect(await s.open(ALICE, "me", "n2", sealed)).toBe(sealed); // copied into another record
    expect(seen).toEqual([{ publisher: ALICE.toLowerCase(), repo: "me", id: "n2", field: "payload", reason: expect.any(String) }]);
    const flipped = Uint8Array.from(atob(sealed[SEALED]), (c) => c.charCodeAt(0));
    flipped[flipped.length - 1] ^= 1; // the tag
    const tampered = { ...sealed, [SEALED]: btoa(String.fromCharCode(...flipped)) };
    expect(await s.open(ALICE, "me", "n1", tampered)).toBe(tampered);
    expect(seen).toHaveLength(2);
    await s.open(ALICE, "nokey", "n1", sealed); // no key for that repo: another app's record, not a failure
    expect(seen).toHaveLength(2);
});

test("a file that doesn't open is reported and refused; a reporter that throws doesn't break the read", async () => {
    const seen = [], s = sealer(keys(), { onFailure: (f) => { seen.push(f); throw new Error("reporter down"); } });
    const sealed = await s.sealFile(ALICE, "me", "f", new TextEncoder().encode("bytes"));
    await expect(s.openFile(ALICE, "me", "g", sealed)).rejects.toThrow(/doesn't open/);
    expect(seen.map((f) => [f.id, f.field])).toEqual([["g", "file"]]);
    expect(await s.open(ALICE, "me", "x", await s.seal(ALICE, "me", "y", { a: 1 }))).toMatchObject({ gadget: "field-v1" }); // reported (and the reporter threw), still returned
});
