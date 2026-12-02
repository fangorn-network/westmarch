// What an indexer reads from its Worker env, shared by the indexer (index.js) and the pool (src/pool/), which runs it
// once per app. Kept out of index.js so that the pool imports these without the Worker.

import { Fangorn } from "@fangorn-network/sdk";
import { deployedNetwork } from "../core/network.js";
import { FANGORN } from "./publisher.js";

/** The network CONFIG.network names (default Base Sepolia), with the DEPLOYMENT var laid over it (core/network.js). */
export const networkOf = (env) => deployedNetwork(env.CONFIG.network ?? "baseSepolia", env.DEPLOYMENT);

// leanCars: read a CAR without its records and fetch them only when needed. Reading a 50k-record CAR whole takes
// ~330 MB; a Worker has 128.
export const fangornOf = (env) => Fangorn.create({ privateKey: env.INDEXER_KEY, config: networkOf(env), storage: { signedUrl: {} }, leanCars: true });

/** Set by the pool (and stripped from what clients send): the app's public base URL when it's served under a path. */
export const ORIGIN_HEADER = "x-westmarch-origin";

/** The fangorn.network this deployment's grants come from: FANGORN_URL (an environment's own, e.g. staging), else production. */
export const fangornUrl = (env) => (env.FANGORN_URL || FANGORN).replace(/\/$/, "");

/**
 * Who may read a private app (CONFIG.private): the publishers its follow patterns name (<0x address>/<repo>) and
 * CONFIG.publishers, lowercase. A personal app's is its owner alone.
 */
export const readersOf = (config) => [...new Set([
    ...(config.follow ?? []).map((p) => String(p).split("/")[0]),
    ...(config.publishers ?? []),
].map((a) => String(a).toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)))];
