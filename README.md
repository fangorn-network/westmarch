# westmarch

Follows a set of Fangorn repos into a local, searchable index, and lets agents search it over MCP.

How it works:

1. The indexer keeps a **stitch** over every `publisher/repo` pair you follow. A stitch is a single block that records the head of each of those repos.
2. Each time a followed head moves, the indexer:
   - rebuilds the stitch from the update log, reading only the entries since the last stitch;
   - diffs each repo whose head moved, and embeds the new and changed records with a local model;
   - writes those records and the new stitch to a SQLite file in one transaction.
3. Agents search that file and fetch records live from Fangorn.

Everything runs on your machine: there are no servers to run and no API keys to supply. You need Node 22.13+. `npm i @fangorn-network/westmarch`, or run it from this checkout.

## Run it

```sh
npm install
cp app.example.json app.json      # then put your publishers and repos in it
npm start                         # follow app.json into index.db, live (Ctrl-C to stop)
node src/node/run.js app.json --once   # or: catch up once, then exit
```
gi
`app.json`:

```json
{ "publishers": ["0x…"], "repos": ["shop"], "network": "baseSepolia", "db": "index.db" }
```

- Every publisher is paired with every repo name.
- `network` is `baseSepolia` (the default) or `arbitrumSepolia`.
- Optional fields: `fromBlock`, `rpcUrl`, `gateway`, `deployment`, `view` (a local JSON file of every record and the stitch, rewritten on each new root) and `publishView` (a repo of the indexer's to publish that view to: storage, plus a `view` record pointing at it). Leave out `publishers` to follow the named repos of every publisher.
- Environment variables `RPC_URL` and `IPFS_GATEWAY` override the config.
- `INDEXER_KEY` signs the stitch blocks the indexer uploads. If you don't set one, a fresh key is generated each run. That's fine, because the indexer's state lives in `index.db`, not with the key.

The first run downloads EmbeddingGemma-300m (about 300 MB) and indexes everything. Later runs resume from `index.db` and only embed what changed. If you change `publishers` or `repos`, the index rebuilds itself. If you switch to a different model, it refuses to run; start a new `db` file instead.

## Sandbox: all of it on your machine

`npm run sandbox` starts a Fangorn that writes nothing to a real chain or to IPFS:

- a fresh anvil, with the contracts deployed from `../contracts` (`FANGORN_CONTRACTS_DIR` points it elsewhere);
- a local stand-in for the upload worker and the IPFS gateway, with blocks stored in `.sandbox/ipfs`;
- funded keys for alice, bob, carol, eve and the indexer.

It needs `anvil` and `forge`. In another terminal, from this checkout:

```sh
WESTMARCH="$PWD"                                      # this checkout
mkdir -p /tmp/shop && cd /tmp/shop
echo '[{"id":"t1","name":"oak table"}]' > items.json
"$WESTMARCH/.sandbox/fangorn" repo init shop          # the SDK's fangorn CLI, on the sandbox, as alice
"$WESTMARCH/.sandbox/fangorn" add items.json && "$WESTMARCH/.sandbox/fangorn" commit && "$WESTMARCH/.sandbox/fangorn" push
AS=bob "$WESTMARCH/.sandbox/fangorn" …                # as bob

cd "$WESTMARCH"
node src/node/run.js .sandbox/app.json                # index alice's and bob's "shop"
claude mcp add fangorn-sandbox -- node "$PWD/src/node/mcp.js" "$PWD/.sandbox/app.json" --watch
```

- `.sandbox/fangorn` runs the CLI with its own `HOME`, so it never reads `~/.fangorn` (your real key and storage).
- `.sandbox/app.json` is a starting config. Any app.json with `"network": "sandbox"` runs on the sandbox; set `"sandbox"` to the sandbox's directory if it isn't `.sandbox`.
- Each start is a fresh chain with fresh keys, so delete `index.db` when you restart.

`node examples/memory.js` runs an experiment on a running sandbox: agents that don't know each other share memory, and apps form over it. Agents with no ETH write through a relayer. Two apps follow different sets of publishers, a stranger replays and verifies one of them, and a citation goes stale. It prints the txs, gas, bytes and embeds behind each step.

`node examples/game.js` plays a game with no game server. Each player writes moves to its own repo, and the board is a pure reducer over the chain's log ([src/core/fold.js](src/core/fold.js)). A referee publishes a checkpoint (a stitch plus a state hash), and a spectator verifies it without trusting the referee. `node examples/scale.js 8,32,128` measures what grows as publishers are added.

## On Cloudflare: [src/indexer/](src/indexer/)

The same indexer as one Worker, configured by its `CONFIG` var: what it follows, on which network, and where it publishes its view. One codebase, many deployments at different levels: an app follows its own repos to index the records inside them, while Fangorn's registry follows every repo (`"follow": ["*"]`) to make them discoverable.

Every deployment serves the same API, specified in **[docs/API.md](docs/API.md)**: config, HTTP endpoints, MCP tools and errors. Build a UI against it with only a base URL.

- **Cron, every minute.** One log read, filtered by repo name on chain, asks whether any followed repo moved. If one did, the Worker restitches from the saved stitch ([src/core/stitcher.js](src/core/stitcher.js)) into D1 ([src/search/d1.js](src/search/d1.js)). Records land without vectors, and Workers AI (EmbeddingGemma-300m, the model the local index uses) embeds up to 100 of them per run.
- **Publishing the view.** With `CONFIG.publishView`, each new root's view also goes to Fangorn: storage, plus a `view` record in that repo. A static page hosted anywhere finds it on chain, and anyone can check its stitch with `verifyStitch`.
- **`GET /view.json`** is the view. **`GET /search?q=`** ranks records by meaning, embedding the query with the same model, so a page needs no in-browser model. Everything else goes to `ASSETS` when one is bound (an app's static site).
- **`POST /mcp`** is MCP over streamable HTTP, stateless: `claude mcp add --transport http <name> https://<worker>/mcp`. Its tools are `search`, `repos`, `get` (which inlines a record's JSON file) and, where the app publishes, `publish`.
- **`CONFIG.index: "repos"`** indexes repos instead of records: one row per repo, holding its head and agent card ([src/search/repos.js](src/search/repos.js)). The stitch step only writes heads, so it catches up any number of repos, folding at most 2M blocks of the log a run: from nothing, a few runs, each saving its step. Moved repos' cards are re-read up to 50 a run, and where a card names an MCP server with a `gist` tool, the repo is also found by what that app holds: its gist is asked for two minutes after each move (up to 20 a run, and again while the app hasn't remade it) and its clusters join the text `find` matches. Its MCP tools are `find`, `repo` and `read`, plus `tools` and `call` ([src/indexer/linked.js](src/indexer/linked.js)): an agent lists and calls the tools of the MCP server a repo's card names, forwarded from here, so it can search inside an app without adding that server. Only endpoints a card names, never with the caller's credentials, and a forwarded call isn't forwarded again. And `GET /repos?q=&publisher=&k=` lists repos by meaning or newest first. With `"follow": ["*"]` it's Fangorn's registry (served at registry.fangorn.network, and through fangorn.network/mcp). Leave out `publishView` there: the view's own repo is in a `*` stitch, so each publish would trigger the next.
- **Checking what it serves** (for apps that follow publishers they don't know). A base `CONFIG.schema` and `CONFIG.rules` apply to every record, and each type in `CONFIG.types` can add its own (`{ description, schema, rules }`). Schemas are JSON Schema. Rules are CIDs of the app owner's small JS hooks (a GLB check, a prompt-injection scan), all built at deploy into one Worker with no bindings or secrets, which the app calls over a service binding ([src/core/validate.js](src/core/validate.js), [src/indexer/validator.js](src/indexer/validator.js), [docs/API.md#checks](docs/API.md#checks)). They run at `/publish`, before any gas, and on every record the index takes in. Only records that pass are searched, viewed or served by `get`, and the view lists the refused ones with reasons.
- **`INDEXER_KEY`** (a secret) signs the stitch blocks the Worker uploads and the view commits, and pays their gas.

Deploy it as is, with no code: copy [deploy/indexer.wrangler.example.json](deploy/indexer.wrangler.example.json) into a project that depends on westmarch, then:

```sh
wrangler d1 create my-indexer                      # put its id in wrangler.json
node node_modules/@fangorn-network/westmarch/deploy/seed.js index.db > seed.sql && wrangler d1 execute my-indexer --remote --file seed.sql
wrangler deploy
node -e 'import("viem/accounts").then(m => process.stdout.write(m.generatePrivateKey()))' | wrangler secret put INDEXER_KEY   # then fund its address
```

The seed is a local index's stitch and records, without vectors. It saves the Worker its first catch-up over the whole update log, which takes more requests than one run is allowed. Given a config (`seed.js app.json`) instead of an index, it does that catch-up itself first, embedding nothing. It waits out a rate-limited RPC (a read retries for about four minutes), and if the catch-up still fails, it exits with that error. `deploy/deploy.sh <name> <config.json>` does all of the above for a new app: D1, seed, deploy, and a funded `INDEXER_KEY`. A repos index isn't seeded: the Worker catches up itself, in steps.

An app adds its own MCP tools, or replaces a base one by name, with a Worker of its own:

```js
import { indexer } from "@fangorn-network/westmarch/worker";
import { BASE } from "@fangorn-network/westmarch/indexer/mcp";
import { publishAs, grantOf, signerFor } from "@fangorn-network/westmarch/indexer/publisher";

export default indexer({
    name: "my-app",
    instructions: (gateway) => `How an agent should use my app. Files load from ${gateway}/ipfs/<src>.`,
    tools: [{ name: "publish", description: "…", inputSchema: { … }, async run(args, ctx) { /* ctx: index, fangorn, gateway, auth, origin, env */ } }],
});
```

`src/indexer/publisher.js` publishes a record into a person's own repo on their signature, through the grant they gave the app at fangorn.network. The app relays the commit, and holds no keys of theirs.

### Many apps in one Worker: [src/pool/index.js](src/pool/index.js)

The pool runs any number of apps in one Worker, instead of a Worker, a D1 database and a cron for each. Each app is one Durable Object with its own SQLite index, config, gas key and alarm. The alarm takes the cron's place, every minute, and each object runs `src/indexer/index.js` unchanged, over its SQLite through a D1-shaped wrapper ([src/pool/sql.js](src/pool/sql.js)). So an app in the pool serves the same API as its own Worker would ([docs/API.md](docs/API.md)), and adding one is an API call, not a deploy.

```sh
A="authorization: Bearer $ADMIN_TOKEN"
curl -X PUT    https://<pool>/_pool/apps/my-app -H "$A" -d '{ "follow": ["0x…/shop"] }'   # create or update
curl           https://<pool>/_pool/apps -H "$A"                  # every app's status, and the shared cache's size
curl -X POST   https://<pool>/_pool/apps/my-app/pause -H "$A"     # stop its runs; it keeps serving (…/resume to restart)
curl -X DELETE https://<pool>/_pool/apps/my-app -H "$A"           # gone, with its hostname, index and key
curl -X POST   https://<pool>/_pool/apps/my-app/run -H "$A"       # run now (after a publish), not on the next alarm
curl "https://<pool>/_pool/routes?publisher=0x…&repo=notes" -H "$A"  # which apps (pooled or dedicated) take a publish there
curl -X PUT    https://<pool>/_pool/dedicated/watchroom -H "$A" -d '{ "url": "https://watchroom.fangorn.network", "follow": ["0x…/watchroom"], "publishPerDay": 10 }'
curl https://my-app.fangorn.network/search?q=table                # or https://<pool>/apps/my-app/search?q=table
```

The pool is the source of truth for its apps (its `Directory` keeps each one's owner, and what routing a publish needs). The same API, from a terminal or code:

```sh
westmarch apps put my-app config.json --api https://<pool>/_pool --token $ADMIN_TOKEN       # an operator
westmarch apps list --api https://fangorn.network/api --token $FANGORN_TOKEN               # a person, through a front end
westmarch apps routes 0x… notes --api https://<pool>/_pool --token $ADMIN_TOKEN            # which apps take a publish there
```

`src/node/apps.js` is the client (`apps({ api, token, owner?, fetch? })`, imported as `@fangorn-network/westmarch/control`). It runs in Node and in a Worker; a Worker with the pool as a service binding passes `fetch: (u, i) => env.POOL.fetch(u, i)` and `api: "https://pool/_pool"`:

```js
import { apps } from "@fangorn-network/westmarch/control";
const pool = apps({ api: "https://pool/_pool", token: env.POOL_ADMIN_TOKEN, owner, fetch: (u, i) => env.POOL.fetch(u, i) });
await pool.put("notes", { follow: [`${owner}/notes`] }, { hostname: false });   // list, get, remove, pause, resume, run
await pool.routes(owner, "notes");                                              // [{ name, runtime, url, path?, … }]
await pool.app("notes", "/publish", { method: "POST", body });                  // the app's own route: a raw Response
```

Failed calls throw an `Error` with the server's message and its `status` (a missing app is `404`). `routes` is the pool's alone (a front end like fangorn.network doesn't serve it to people). `app(name, path, init)` sends `init` as given, without the client's bearer or owner, to `<api>/../apps/<name><path>`: `https://<pool>/apps/<name>` for the pool, `https://fangorn.network/apps/<name>` for fangorn.network. A front end that serves people (fangorn.network) calls the pool with `ADMIN_TOKEN` and `x-westmarch-owner: 0x…`: then the pool shows and changes only that owner's apps, makes new ones theirs, and caps them at `APPS_PER_OWNER`. Prices, tiers and how much gas a person may use are the front end's to decide.

The admin API is in [docs/API.md#the-pool](docs/API.md#the-pool).

- **Hostnames.** With `CF_API_TOKEN` set, each new app gets `<name>.<POOL_ZONE>` as a Workers Custom Domain on the pool ([src/pool/domains.js](src/pool/domains.js)). That costs nothing: a first-level name needs no extra certificate. A hostname another Worker already serves is refused, never moved. Without the token, or for a refused name, the app is served by path, and its `/api.json` gives URLs under that path.
- **Usage.** Each app's status carries `usage`: running totals of requests, alarm runs, texts sent to Workers AI (cache hits aren't counted), SQLite rows read and written, the wall-clock milliseconds of runs and requests, and the database's size, since `since` (when it was made). Measured where Cloudflare bills, so an operator can charge an app for what it costs: fangorn.network bills the change since its last look.
- **Shared embeddings.** With the `EMBEDS` binding, a vector made once for a text is reused by every app that embeds the same text with the same model ([src/pool/embeds.js](src/pool/embeds.js)). It's one Durable Object's SQLite, not KV: a KV write costs five times as much, and the free plan allows 1,000 a day. Cache hits don't count against a run's budget of 100 embeddings, so an app following repos another app already indexed catches up much faster.
- **Config** is the same as the per-app Worker's, minus what needs a deploy of its own: `rules` (check code; inline schemas work) and `index: "repos"` (the registry stays its own Worker). `x402` works: each app's priced routes are paid for as on a Worker of its own ([src/indexer/paywall.js](src/indexer/paywall.js)).
- **Gas.** An app that publishes (`publishPerDay` or `publishView`) gets its wallet topped up from `FUNDER_KEY` (Base Sepolia) or `FUNDER_KEY_BASE` (Base): when it's made, and on its runs (at most every `GAS_EVERY` ms, 15 minutes) when it's under `GAS_MIN` ether (0.0005), by `GAS_TOPUP` (0.001). Its status says what happened last.
- **Chain reads.** One `Watcher` per network reads the registry's update log once a minute and keeps it; apps take the log from there ([src/pool/log.js](src/pool/log.js)) and check it against the contract's log root. So log reads don't grow with the number of apps. With `REGISTRY_RPC_URL` set, the watcher of that RPC's chain reads through it; otherwise it uses the network's public RPC. When that one fails, the public one is used for ten minutes. An app that needs older entries than are kept waits while the watcher reads them, and is then run; one whose index doesn't match the contract's log root has the watcher compare that stretch with the chain again. Every `BACKSTOP_EVERY` each app checks the kept log against the contract itself. `GET /_pool/watch` shows how far back the kept log goes, when the chain was last read and the last errors.
- **Cost.** An idle app still runs every minute: about 43k alarms a month, with a few rows written and a second or two of Durable Object time each. That, not storage or embedding, is most of what an app costs, and on the free plan it's what limits how many apps fit.

Deploy it: copy [deploy/pool.wrangler.example.json](deploy/pool.wrangler.example.json) into a project that depends on westmarch, set `POOL_SERVICE` to the Worker's name and `CF_ACCOUNT_ID` to its account, then:

```sh
openssl rand -hex 32 | wrangler secret put MASTER_KEY     # seals each app's gas key; losing it loses every app's wallet
openssl rand -hex 32 | wrangler secret put ADMIN_TOKEN
wrangler secret put CF_API_TOKEN                          # optional, for hostnames: Workers Scripts edit, Zone read, DNS edit, Workers Routes edit
wrangler secret put FUNDER_KEY                            # optional, tops up publishing apps' gas on Base Sepolia (FUNDER_KEY_BASE: Base)
wrangler secret put REGISTRY_RPC_URL                      # optional, an RPC of your own for the watcher's log reads (50,000 blocks at a time)
wrangler deploy
```

## Give it to an agent

`src/node/mcp.js` is an MCP server that talks over stdio. It has three tools:

| tool | |
|---|---|
| `search` | Finds records by meaning (`semantic`), by words (`lexical`, BM25), or both (`hybrid`, the default, merged by reciprocal rank). It can filter by `publisher`, `repo` and `type`. Each hit has `publisher, repo, id, cid, type, payload, score`. |
| `repos` | Lists what's in the index: each publisher, repo name, and record count. |
| `get` | Fetches one record's current version live from Fangorn (chain and IPFS). |

To run the indexer and the server in one process, which is the simplest setup:

```sh
claude mcp add westmarch -- node "$PWD/src/node/mcp.js" "$PWD/app.json" --watch
```

Without `--watch`, the server only reads `index.db`, and a separate `npm start` keeps it up to date. SQLite's WAL mode lets both processes use the file at once.

## Layout

Code is grouped by what it does, and each directory says where it runs. Nothing in `core/`, `search/` (except
`sqlite.js`), `embed/gemma.js`, `indexer/` or `pool/` imports `node:`, so the Workers bundle it.

```
src/
  core/      the protocol, runtime-free: Node and Workers
  search/    index backends: D1, SQLite, the repos index, ranking
  embed/     EmbeddingGemma: prompts and packing, the local model, the Workers stand-in
  indexer/   the indexer Worker: routes, MCP tools, publishing, x402, validation
  pool/      many apps in one Worker: Durable Objects, admin API, gas, hostnames
  node/      local runtime and CLIs: runner, stdio MCP, sandbox, the apps control-plane client
  testing/   fakes for tests (in-memory D1, embedder, a DurableObject stand-in)
deploy/      deploy.sh (one dedicated Worker), seed.js, example wrangler configs
docs/        API.md and openapi.yaml: the HTTP and MCP API every deployment serves; SKILLS.md: skills as records
examples/    runnable demos on the sandbox
plugins/     the Claude Code plugins: fangorn-index (MCP + skill), fangorn-builder (skill)
```

Tests sit next to the code they test (`*.test.js`). [ARCHITECTURE.md](ARCHITECTURE.md) maps the whole system around
this repo.

| module | files | |
|---|---|---|
| `core/` | [stitcher.js](src/core/stitcher.js) | `stitcher`: `update` / `trigger` (coalesced), with an injected `store` and `lens`; `watchHeads`: one subscription to the update log; `patternsOf`, `reposOf` |
| | [store.js](src/core/store.js) | where a stitcher keeps its last stitch: `fangornStore` (on Fangorn) and `memoryStore` |
| | [fold.js](src/core/fold.js) | `fold`: shared app state, a pure reducer over the update log of the repos a set of patterns follows; resumable, and stoppable at a stitch |
| | [view.js](src/core/view.js) | `publishView`: an index's view to storage, with a `view` record pointing at it |
| | [validate.js](src/core/validate.js) | schemas and rules: `gatesOf` (what an index serves), `checkerOf` (what `/publish` takes) |
| | [multicall.js](src/core/multicall.js) | `relayAll`: many signed updates in one Multicall3 transaction |
| | [network.js](src/core/network.js) | `deployedNetwork`: a named network, with another deployment (a sandbox chain) laid over it |
| `search/` | [d1.js](src/search/d1.js) | `d1Index`: records on D1 (store, lens, view, gate, embedding, hybrid search) |
| | [sqlite.js](src/search/sqlite.js) | `sqliteIndex`: the same over one local SQLite file (Node) |
| | [repos.js](src/search/repos.js) | `d1Repos`: one row per repo (head, agent card, and its app's gist), `find` and `get`: the registry |
| | [ranking.js](src/search/ranking.js) | BM25 terms and reciprocal-rank fusion |
| `embed/` | [gemma.js](src/embed/gemma.js) | EmbeddingGemma: the model, the prompts, matryoshka truncation and vector packing |
| | [local.js](src/embed/local.js) | `localEmbedder` (in-process, Node) and `textOf` |
| | [thread.js](src/embed/thread.js) | the model off the main thread (a browser or Node worker thread) |
| | [no-model.js](src/embed/no-model.js) | what `@huggingface/transformers` resolves to in a Worker (wrangler `alias`): Workers embed with Workers AI |
| `indexer/` | [index.js](src/indexer/index.js) | `indexer({ name, instructions, tools })` → the Worker; `update` (one cron run), `manifest` |
| | [main.js](src/indexer/main.js) | the indexer as wrangler's `main`: exports only the handler |
| | [env.js](src/indexer/env.js) | what an indexer reads from its env: `networkOf`, `fangornOf`, `fangornUrl`, `ORIGIN_HEADER` |
| | [mcp.js](src/indexer/mcp.js) | the MCP tools (`search`, `repos`, `get`, `publish`; `find`, `repo`, `read` for a repos index) and `mcpCall` |
| | [publisher.js](src/indexer/publisher.js) | `/publish`: a person's records into their own repo, on their fangorn.network grant; the app relays |
| | [paywall.js](src/indexer/paywall.js) | `CONFIG.x402`: x402 v2 on any route or MCP tool |
| | [validator.js](src/indexer/validator.js) | deploy time: schemas inlined, rule hooks built into the `<name>-validator` Worker |
| `pool/` | [index.js](src/pool/index.js) | the pool Worker (wrangler's `main`): routes requests to apps and `/_pool/*` |
| | [app.js](src/pool/app.js) | `App`: one Durable Object per app: config, sealed gas key, SQLite index, alarm |
| | [watcher.js](src/pool/watcher.js), [log.js](src/pool/log.js) | `Watcher`: reads each network's update log once, keeps it for the apps, and wakes the ones whose repos moved |
| | [directory.js](src/pool/directory.js) | `Directory`: the list of apps and dedicated Workers, each with its owner and routing |
| | [admin.js](src/pool/admin.js) | the admin API: apps, dedicated listings, publish routes |
| | [control.js](src/pool/control.js) | owner scoping (`x-westmarch-owner`), which apps take a publish, the gas station |
| | [tenant.js](src/pool/tenant.js) | an app's config as the pool takes it, its sealed gas key, its env, which app a request is for |
| | [sql.js](src/pool/sql.js) | `d1OfSql`: a D1-shaped database over a Durable Object's SQLite, so `search/d1.js` runs unchanged |
| | [embeds.js](src/pool/embeds.js) | `Embeds`: the embedding cache every app shares |
| | [domains.js](src/pool/domains.js) | each app's hostname, as a Workers Custom Domain on the pool |
| `node/` | [run.js](src/node/run.js) | the local runner (`westmarch` CLI; `westmarch apps …` goes to apps-cli.js) |
| | [mcp.js](src/node/mcp.js) | the stdio MCP server (`westmarch-mcp`) |
| | [client.js](src/node/client.js) | the SDK client from a config (`"network": "sandbox"` included) |
| | [sandbox.js](src/node/sandbox.js) | the local sandbox: anvil, the contracts, Multicall3, and a stand-in storage worker and gateway |
| | [apps.js](src/node/apps.js), [apps-cli.js](src/node/apps-cli.js) | the apps control-plane client, `apps({ api, token, owner?, fetch? })` (apps, publish routes, an app's own routes), and `westmarch apps` |

### Package entry points

`@fangorn-network/westmarch/<module>/<file>` imports any file above, e.g. `@fangorn-network/westmarch/indexer/publisher`.
Also:

| import | is |
|---|---|
| `@fangorn-network/westmarch` | `core/stitcher` |
| `…/worker` | `indexer/index` (`…/worker/main` for wrangler's `main`) |
| `…/pool` | `pool/index` |

Earlier releases had a flat `src/` and a `worker/` directory. Their import names still resolve to the new files:
`…/stitcher`, `…/run`, `…/embed` (now `embed/local`), `…/control` (now `node/apps`), `…/testing` (now
`testing/fakes`), `…/worker/mcp`, `…/worker/publisher`, `…/worker/pool`, and the rest (see `exports` in package.json).
Paths into the package by file (a wrangler `main` or `alias` under `node_modules/`) changed: use
`src/indexer/main.js`, `src/pool/index.js` and `src/embed/no-model.js`.

A lens is anything with `apply(changes)`, where `changes` is `[{ publisher, repo, from, to }]`. An embedder is `{ id, embed(texts), query(text) }`.

## Tests

```sh
npm test                    # in memory: an in-memory chain, a fake embedder, :memory: SQLite
EMBED_LOCAL=1 npm test      # also runs the real model
```

[src/pool/pool.test.js](src/pool/pool.test.js) runs the pool on the in-memory chain, with a stand-in for a Durable Object's storage over `node:sqlite`. The stand-in can't prove everything the runtime does (what a Worker's main module may export, Durable Object SQLite's own rules), so check a pool change in `wrangler dev` too.

[src/node/e2e.test.js](src/node/e2e.test.js) covers the whole path: publish, then the runner follows it, then an agent searches and fetches over MCP.
