import { test, expect } from "vitest";
import { wrapper, wrapLegacy, isLegacy, adOf, masterBytes } from "./wrap.js";

const M = "11".repeat(32), OTHER = "22".repeat(32);
const bytes = (n, fill = 7) => new Uint8Array(n).fill(fill);

test("a wrapped value is versioned, opens to its bytes, and is fresh each time", async () => {
    const w = wrapper(M, "shop"), key = crypto.getRandomValues(new Uint8Array(32));
    const v = await w.wrap("repokey", "repokey:0xabc/me", key);
    expect(v.startsWith("v1.")).toBe(true);
    expect(isLegacy(v)).toBe(false);
    expect(await w.unwrap("repokey", "repokey:0xabc/me", v)).toEqual({ bytes: key, legacy: false });
    expect(await w.wrap("repokey", "repokey:0xabc/me", key)).not.toBe(v); // a fresh iv
});

test("it opens only for the app, purpose and slot it was wrapped for, under the same MASTER_KEY", async () => {
    const v = await wrapper(M, "shop").wrap("repokey", "repokey:0xabc/me", bytes(32));
    await expect(wrapper(M, "other-app").unwrap("repokey", "repokey:0xabc/me", v)).rejects.toThrow(); // moved to another app
    await expect(wrapper(M, "shop").unwrap("gas", "repokey:0xabc/me", v)).rejects.toThrow(); // used as another kind of key
    await expect(wrapper(M, "shop").unwrap("repokey", "repokey:0xabc/notes", v)).rejects.toThrow(); // moved to another slot
    await expect(wrapper(OTHER, "shop").unwrap("repokey", "repokey:0xabc/me", v)).rejects.toThrow(); // another MASTER_KEY
});

test("a tampered value doesn't open", async () => {
    const w = wrapper(M, "shop"), v = await w.wrap("gas", "key", bytes(66));
    const [ver, iv, ct] = v.split(".");
    const raw = Uint8Array.from(atob(ct), (c) => c.charCodeAt(0));
    raw[0] ^= 1;
    await expect(w.unwrap("gas", "key", `${ver}.${iv}.${btoa(String.fromCharCode(...raw))}`)).rejects.toThrow();
    await expect(w.unwrap("gas", "key", "v1.only-two")).rejects.toThrow(/malformed/);
    await expect(w.unwrap("gas", "key", "a.b.c.d")).rejects.toThrow(/malformed/);
    await expect(w.unwrap("gas", "key", 42)).rejects.toThrow(/not a wrapped value/);
});

test("a legacy value (before v1) still opens, and says it's legacy", async () => {
    const key = bytes(32, 9), v = await wrapLegacy(M, key);
    expect(isLegacy(v)).toBe(true);
    // Any app, purpose and slot: legacy values had no associated data. That's why they're re-wrapped on read.
    expect(await wrapper(M, "shop").unwrap("repokey", "anything", v)).toEqual({ bytes: key, legacy: true });
    await expect(wrapper(OTHER, "shop").unwrap("repokey", "anything", v)).rejects.toThrow();
});

test("MASTER_KEY and the names are checked", () => {
    expect(() => wrapper("short", "shop")).toThrow(/MASTER_KEY/);
    expect(() => wrapper(undefined, "shop")).toThrow(/MASTER_KEY/);
    expect(masterBytes(`0x${M}`)).toEqual(masterBytes(M));
    expect(() => wrapper(M, "")).toThrow(/app/);
    expect(() => adOf("repokey", "shop", "a\0b")).toThrow(/slot/);
    expect(() => adOf("", "shop", "slot")).toThrow(/purpose/);
});

test("the format is what the header says: HKDF-SHA256 KEK, AES-256-GCM, NUL-joined associated data", async () => {
    // Opened here from the spec alone, without wrap.js, so a change to the format can't pass by changing both sides.
    const v = await wrapper(M, "shop").wrap("repokey", "repokey:0xabc/me", bytes(32, 5));
    const [ver, iv, ct] = v.split(".");
    expect(ver).toBe("v1");
    const raw = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)), te = new TextEncoder();
    const ikm = await crypto.subtle.importKey("raw", Uint8Array.from(M.match(/../g), (b) => parseInt(b, 16)), "HKDF", false, ["deriveBits"]);
    const kek = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: te.encode("westmarch:kek:v1"), info: te.encode("shop") }, ikm, 256));
    const aes = await crypto.subtle.importKey("raw", kek, "AES-GCM", false, ["decrypt"]);
    const ad = te.encode("westmarch:wrap:v1\0repokey\0shop\0repokey:0xabc/me");
    expect(raw(iv)).toHaveLength(12);
    expect(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw(iv), additionalData: ad }, aes, raw(ct)))).toEqual(bytes(32, 5));
});
