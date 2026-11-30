// Which deployment of Fangorn a client talks to. No node: imports, so Workers use it too.

import { SupportedNetworks } from "@fangorn-network/sdk";

/**
 * A named network exactly as the SDK has it, with `deployment` (a JSON string, or an object) laid over it:
 * { rpcUrl, dataRegistryContractAddress, settlementRegistryContractAddress?, signedUrlWorker, ipfsGateway, fromBlock? },
 * as src/node/sandbox.js writes it. Points a client at another deployment of the same chain id (a local sandbox chain)
 * without a network of its own in the SDK.
 *
 * Not spread over FangornConfig: a network without its own upload worker or SettlementRegistry (Base mainnet) would
 * inherit Base Sepolia's, and an unknown name would silently be Base Sepolia.
 */
export function deployedNetwork(name, deployment) {
    const base = SupportedNetworks[name];
    if (!base) throw new Error(`unknown network "${name}": one of ${Object.keys(SupportedNetworks).join(", ")}`);
    if (!deployment) return base;
    const d = typeof deployment === "string" ? JSON.parse(deployment) : deployment;
    return { ...base, ...d, ...(d.fromBlock != null && { fromBlock: BigInt(d.fromBlock) }) };
}
