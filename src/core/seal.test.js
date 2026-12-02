import { test, expect } from "vitest";
import { sealer, isSealed, aesKeyOf, SEALED } from "./seal.js";

const ALICE = "0x00000000000000000000000000000000000000A1";
/** keyFor over a Map, as the pool's repoKeys is over storage: made on create, null when missing. */
const keys = () => {
    const held = new Map();
    return async (publisher, repo, { create }) => {
        const k = `${publisher.toLowerCase()}/${repo}`;
        if (!held.has(k) && create) held.set(k, await aesKeyOf(crypto.getRandomValues(new Uint8Array(32))));
        return held.get(k) ?? null;
    };
};

test("a sealed payload is ciphertext only, and opens to what was sealed", async () => {
    const s = sealer(keys()), payload = { title: "my notes", tags: ["a"] };
    const sealed = await s.seal(ALICE, "me", "n1", payload);
    expect(isSealed(sealed)).toBe(true);
    expect(Object.keys(sealed)).toEqual([SEALED]);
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
    expect(isSealed({ [SEALED]: "x", other: 1 })).toBe(false);
});

test("a sealed file opens to its bytes, and not in another record", async () => {
    const s = sealer(keys()), bytes = new TextEncoder().encode("hello file");
    const sealed = await s.sealFile(ALICE, "me", "f", bytes);
    expect(new TextDecoder().decode(sealed)).not.toMatch(/hello/);
    expect(new TextDecoder().decode(await s.openFile(ALICE, "me", "f", sealed))).toBe("hello file");
    await expect(s.openFile(ALICE, "me", "g", sealed)).rejects.toThrow();
    await expect(sealer(keys()).openFile(ALICE, "me", "f", sealed)).rejects.toThrow(/no key/);
});
