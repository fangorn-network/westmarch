// `westmarch apps …`: the apps control plane from a terminal (src/node/apps.js).
//
//   westmarch apps [list]
//   westmarch apps get <name>
//   westmarch apps put <name> <config.json | ->   [--no-hostname]
//   westmarch apps rm <name>
//   westmarch apps pause | resume | run <name>
//   westmarch apps routes <publisher> <repo>   the pool's: which apps take a publish into that repo
//
// --api <url>    the control plane (default $WESTMARCH_API, else https://fangorn.network/api)
// --token <t>    a Fangorn token from fangorn.network (default $FANGORN_TOKEN), or the pool's ADMIN_TOKEN
//                ($WESTMARCH_TOKEN) with --api <pool>/_pool
// --owner <0x>   with the pool's ADMIN_TOKEN: act for that owner

import { readFileSync } from "node:fs";
import { apps } from "./apps.js";

const USAGE = "usage: westmarch apps [list | get <name> | put <name> <config.json|-> [--no-hostname] | rm <name> | pause|resume|run <name> | routes <publisher> <repo>] [--api URL] [--token T] [--owner 0x…]";

export function parse(argv) {
    const opts = {}, args = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--no-hostname") opts.hostname = false;
        else if (["--api", "--token", "--owner"].includes(a)) opts[a.slice(2)] = argv[++i];
        else args.push(a);
    }
    return { opts, args };
}

export async function main(argv, { env = process.env, out = (v) => console.log(JSON.stringify(v, null, 2)), stdin = () => readFileSync(0, "utf8"), fetch } = {}) {
    const { opts, args } = parse(argv);
    const [cmd = "list", name, file] = args;
    const client = apps({
        api: opts.api ?? env.WESTMARCH_API ?? "https://fangorn.network/api",
        token: opts.token ?? env.WESTMARCH_TOKEN ?? env.FANGORN_TOKEN, owner: opts.owner, fetch,
    });
    switch (cmd) {
        case "list": return out(await client.list());
        case "get": return out(await client.get(name));
        case "put": {
            if (!file) throw new Error(USAGE);
            const config = JSON.parse(file === "-" ? stdin() : readFileSync(file, "utf8"));
            return out(await client.put(name, config, { hostname: opts.hostname ?? true }));
        }
        case "rm": return out(await client.remove(name));
        case "pause": case "resume": case "run": return out(await client[cmd](name));
        case "routes": {
            if (!name || !file) throw new Error(USAGE);
            return out(await client.routes(name, file));
        }
        default: throw new Error(USAGE);
    }
}
