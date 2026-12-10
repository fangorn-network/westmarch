// The pool's control plane, the parts that aren't a Durable Object (src/pool/index.js wires them): who an admin call is
// for, which apps take a publish into a given repo, and topping up apps' gas wallets.
//
// One API, two kinds of caller:
//   - an operator, with ADMIN_TOKEN alone: every app, as before.
//   - a front end acting for a person (fangorn.network's /api/apps, or any other), with ADMIN_TOKEN and
//     `x-westmarch-owner: 0x…`: only that owner's apps. A new app is theirs; another's app is "no such app". Policy
//     (tiers, prices, how much gas a person may spend) is the front end's; the pool keeps the books.
// The same shape is served by the front end to people (src/node/apps.js is the client, `westmarch apps` the CLI).

import { createPublicClient, createWalletClient, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { stitchFilter } from "@fangorn-network/sdk";
import { deployedNetwork } from "../core/network.js";
import { patternsOf } from "../core/stitcher.js";

export const OWNER_HEADER = "x-westmarch-owner";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });

/** The owner an admin call acts for (lowercased), or null for an operator. A malformed one is a 400. */
export function ownerOf(req) {
    const o = req.headers.get(OWNER_HEADER);
    if (o == null || o === "") return null;
    if (!ADDRESS.test(o)) throw fail(400, `${OWNER_HEADER}: a 0x address`);
    return o.toLowerCase();
}

/** Whether an app spends gas: it relays publishes or commits its view. */
export const publishes = (config) => Boolean(config?.publishPerDay || config?.publishView);

/** What the directory keeps of a config: enough to route a publish and list an app without waking it. */
export const metaOf = (config) => ({
    network: config.network ?? "baseSepolia",
    ...(config.follow && { follow: config.follow }), ...(config.repos && { repos: config.repos }), ...(config.publishers && { publishers: config.publishers }),
    publishPerDay: config.publishPerDay ?? 0, priced: Boolean(config.x402),
});

/**
 * A directory entry's (its meta's) follow patterns as `(publisher, repo) → boolean`: does it follow that repo? Never
 * throws: an entry with bad patterns follows nothing, and doesn't break the scan over the others.
 */
export function followerOf(meta) {
    let filter;
    try { filter = stitchFilter(patternsOf(meta)); } catch { return () => false; }
    return (publisher, repo) => { try { return filter(publisher.toLowerCase(), repo); } catch { return false; } };
}

/** Does a directory entry (its meta) take `publisher`'s `repo`? Follows it, and publishes. */
export const takes = (meta, publisher, repo) => Boolean(meta?.publishPerDay) && followerOf(meta)(publisher, repo);

const ether = (v, fallback) => parseEther(String(v ?? fallback));

/**
 * Gas for apps' wallets, from a funder per network: FUNDER_KEY (Base Sepolia, and any testnet), FUNDER_KEY_BASE (Base
 * mainnet). A wallet under GAS_MIN ether gets GAS_TOPUP. No funder for the network: nothing happens, and it says so.
 * `clients` is for tests: (network) → { balance(address), send(address, wei) }.
 */
export function gasStation(env, clients) {
    const keyFor = (network) => (network === "base" ? env.FUNDER_KEY_BASE : env.FUNDER_KEY);
    const made = {};
    const clientOf = clients ?? ((network) => {
        const key = keyFor(network);
        if (!key) return null;
        let net;
        try { net = deployedNetwork(network, env.DEPLOYMENT); } catch { return null; }
        return made[network] ??= (() => {
            const transport = http(net.rpcUrl), reader = createPublicClient({ chain: net.chain, transport });
            const wallet = createWalletClient({ account: privateKeyToAccount(key), chain: net.chain, transport });
            return { balance: (address) => reader.getBalance({ address }), send: (to, value) => wallet.sendTransaction({ to, value }) };
        })();
    });
    return {
        /** → { funded: txHash } | { ok: balance } | { skipped: why } */
        async topUp(address, network = "baseSepolia") {
            const c = clientOf(network);
            if (!c) return { skipped: `no funder for ${network}` };
            const balance = await c.balance(address);
            if (balance >= ether(env.GAS_MIN, "0.0005")) return { ok: balance.toString() };
            return { funded: await c.send(address, ether(env.GAS_TOPUP, "0.001")) };
        },
    };
}
