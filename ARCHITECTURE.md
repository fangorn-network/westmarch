# Fangorn: system architecture

Living document. It describes the whole system: what runs where, which APIs each part serves, who holds which key, how
a publish and a query travel, how indexes nest, and what each part costs to run. Update it in the same change as the
code it describes.

- **Status:** this document describes the system with westmarch `feat/commerce` and websites `feat/global-publish`
  merged. [§13 Status](#13-status) says which parts are live today.
- **Costs** are estimates from Cloudflare's, Base's and vendors' list prices, not measurements, unless marked
  measured. Per-unit figures assume the Workers Paid plan ($5/month base, which includes its allowances).

---

## 1. Summary

- **Fangorn** is a protocol for publishing signed, typed records. A **publisher** (an Ethereum address) owns **repos**. Each repo is a single-publisher **Merkle clock**: a chain of **commits**, each linking its parent.
  - A commit is one event in the clock: a diff (records put and deleted) plus the root of the resulting record tree
    (an MST). The new blocks travel as a CAR on IPFS.
  - A repo's state at any commit is its set of **records** (`{ id, type, payload }`), unique by `id`. Records are
    state, not events: publishing an `id` again replaces it.
  - The latest commit (the **head**) is recorded on chain in the **DataRegistry** contract, and only moves on the
    publisher's EIP-712 signature.
- **Indexes** (westmarch) follow sets of repos, rebuild their state from the chain log and IPFS, and serve search and
  MCP. An index holds no authority: anyone can rebuild it from the chain and IPFS.
- **The registry** is one index that follows every repo on the network. It lists each repo and its agent card. It is
  the catalog behind `fangorn.network/mcp`.
- **fangorn.network** (the portal Worker) handles:
  - accounts: email sign-in through Privy, which gives each person an embedded wallet
  - tokens
  - signing on people's wallets
  - the top-level `/publish`
  - metering and plans
  - x402 payments
  - the unified MCP endpoint
- **westmarch-pool** runs many indexes ("apps") in one Worker, one Durable Object each. It is the source of truth for
  pooled apps, and it lists dedicated apps for routing.
- **Dedicated apps** are indexes with a Worker, a D1 database and a cron of their own.
- **Payments** are plain x402: USDC on Base mainnet, `exact` scheme, through a facilitator (PayAI).
  - Plans and per-publish overage are paid to Fangorn's treasury.
  - Sales of an app's data are paid to an immutable 0xSplits split: owner 90%, Fangorn 10%.
- **Running cost** is dominated by the once-a-minute update each index runs (about $0.05–0.25 per app per month).
  Relayed gas is $0 on Base Sepolia. Embedding is about $4 per million new records. Everything else is fractions of
  a cent per call.

---

## 2. Vocabulary

| Term | Meaning |
|---|---|
| publisher | An Ethereum address. Owns its repos; only its signature moves their heads |
| repo | `(publisher, name)`. A name means nothing without its publisher: the same name under two publishers is two unrelated repos |
| record | `{ id, type, payload }`. Unique by `id` in a repo; publishing an `id` again replaces it. `payload.src` (optional) is a file's CID; `payload.mime` its type (no `mime`: JSON) |
| Merkle clock | A chain of content-addressed events, each linking its parent ([Merkle-CRDTs](https://research.protocol.ai/publications/merkle-crdts-merkle-dags-meet-crdts/psaras2020.pdf)). Every repo is one, with a single writer: its publisher |
| commit | One event in a repo's Merkle clock: a DAG-CBOR block `{ epoch, parent, diff, root, repo, car }`. `parent` links the previous commit, `diff` the records put and deleted, `root` the resulting record tree (an MST), `car` the CAR on IPFS carrying the new blocks. Its CID is the head |
| head | The commit CID the DataRegistry holds for `(publisher, keccak256(name))`, with an epoch |
| Update | The EIP-712 message that moves a head: `{ publisher, repo, epoch, parent, diff, root, car }`. Relayed by anyone via `updateBySig`; valid only with the publisher's signature |
| stitch | One block recording the heads of every repo an index follows, folded from the DataRegistry's update log. An index's version is its stitch root |
| index / app | A westmarch deployment: follows repos (patterns `publisher/repo`, `repo`, `prefix*`, `0xaddr/*`), keeps their records in SQLite, embeds them, serves search, MCP and optionally `/publish` |
| pooled app | An app inside westmarch-pool (a Durable Object) |
| dedicated app | An app with its own Worker + D1 + cron |
| personal app | A pooled app per person, `u-<first 10 hex of address>-sepolia`, following `<address>/*`, made on their first publish through fangorn.network |
| card | An agent card (JSON, A2A/ERC-8004 shaped) that a repo's `@card` record points at: name, description, skills, and links such as an MCP endpoint |
| grant | A token fangorn.network issues; see [§6](#6-identity-tokens-and-trust) |
| Fangorn token | A person's global token, `fgn_g_…` |

---

## 3. Components

### 3.1 On chain

| Contract | Network | Address | Role | Cost |
|---|---|---|---|---|
| DataRegistry | Base Sepolia (84532) | `0x0F3eb0E62CF610dbaC6B3aD4Bf4cE38Ab50EBCC5` | Heads, the update log, signature check | test ETH |
| DataRegistry | Base (8453) | `0x543D559Cf7583FE7003d4A19E26BF3A4DB75fbC8` | Same | ≈ $0.001–0.01 per relayed transaction (estimate) |
| DataRegistry | Arbitrum Sepolia | `0x44B5a9C43F5905699747e062A126a588816436C4` | Same | test ETH |
| SettlementRegistry | Base Sepolia, Arbitrum Sepolia | `0x61A5…7fBc`, `0xC248…cf27` | Private purchases (Barliman). **Not used by the flows in this document** | — |
| Multicall3 | every chain | `0xcA11bde05977b3631167028862bE2a173976CA11` | Batches many `updateBySig` calls into one transaction | — |
| 0xSplits SplitV2o2 Push factory | Base | `0x8E8eB0cC6AE34A38B67D5Cf91ACa38f60bc3Ecf4` | Creates each seller's split (third-party contract) | ≈ $0.01 per split, once (estimate) |
| USDC | Base / Base Sepolia | `0x8335…2913` / `0x036C…CF7e` | x402 payment asset (EIP-3009 `transferWithAuthorization`) | facilitator pays gas |

Chain reads go through public RPCs: `base-sepolia-rpc.publicnode.com` and `base-rpc.publicnode.com` (SDK defaults).
They are free, rate-limited, and a single point of failure for every index.

### 3.2 Cloudflare deployments (account `0beaeb…`, zone `fangorn.network`)

| Deployment | Hostname | Code | Bindings | Runs | Est. cost |
|---|---|---|---|---|---|
| **fangorn-website** (portal) | `fangorn.network` | websites `fangorn/worker/index.js` + static site `dist/` | ASSETS; KV `GRANTS`, `DEPLOYS`; DO `METER` (class `Meter`); service `POOL` → westmarch-pool | per request | ≈ $0.30 per M requests beyond 10 M; KV writes $5 per M (≈3 per publish); Meter DO $0.15 per M requests (≈4 per publish) |
| **westmarch-pool** | `<app>.fangorn.network` (Custom Domain per app), `<pool>/apps/<app>/…`, and `fangorn.network/apps/<app>/…` (proxied by the portal) | westmarch `src/pool/index.js` (deployed from `ops/pool/wrangler.json`) | DO `APPS` (class `App`), `DIRECTORY`, `EMBEDS`, `WATCHERS` (class `Watcher`); AI | one watcher alarm per network per minute; app runs per wake, plus a backstop every 6 h; requests | an idle app: its storage and ≈ 120 backstop runs a month; the chain is read once a minute per network, not per app |
| **registry-sepolia** (dedicated) | `registry-sepolia.fangorn.network` | westmarch `src/indexer/index.js`, `CONFIG.index: "repos"`, `follow: ["*"]` | D1; AI; cron `* * * * *` | every minute | ≈ $0–1 per month (cron CPU within the plan; D1 rows) |
| **other dedicated apps** (e.g. `watchroom-sepolia`) | `<name>[-sepolia].fangorn.network` | westmarch `src/indexer/index.js` via `deploy/deploy.sh` | D1; AI; cron; optional service `VALIDATOR` → `<name>-validator` | every minute | ≈ $0–0.25 per app per month beyond the plan |
| **`<name>-validator`** | none (service binding only) | westmarch `src/indexer/validator.js` output | — | per checked record | per request |
| **storage worker** | `base-sepolia.storage-worker.fangorn.network`, `arbitrum-sepolia.…` | not in this repository | holds the Pinata credentials | per upload | Workers requests + Pinata plan |
| **IPFS gateway** | `ipfs-test.fangorn.network` | not in this repository (Cloudflare-fronted) | — | per read | Workers/bandwidth + Pinata plan |
| **docs** | `docs.fangorn.network` | websites `docs.fangorn.network` (Docusaurus) | ASSETS | static | ≈ $0 |

**Durable Objects inside westmarch-pool:**

| Class | Instances | Holds | Cost driver |
|---|---|---|---|
| `App` | one per pooled app (`idFromName(name)`) | config, sealed gas key, gas status, its SQLite index (records, vectors, FTS5, meta), alarm | a run when its watcher wakes it (and every 60 s while it has work left), plus a backstop every 6 h (≈ 120 a month) |
| `Directory` | one (`"directory"`) | every app: `name, created, owner, runtime (pool \| dedicated), url, meta (network, follow, publishPerDay, priced), paused` | per admin/route call |
| `Embeds` | one (`"embeds"`) | shared embedding cache keyed by `sha256(model, prompt, text)` | one read and write per embedding batch; turns repeat embeddings into cache hits |
| `Watcher` | one per network (`idFromName(network)`), started by any run of an app on it, by admin calls that put, resume or run one, and by `POST /_pool/watch` | the registry's update log (from the oldest block an app needed), block read up to, apps left to wake, totals | alarm every 60 s: a block-number read and one unfiltered registry log read per network (not per app); wakes the apps whose repos moved (`Directory.followers`), and serves them the log (`src/pool/log.js`), reading older entries when one needs them and comparing kept ones with the chain when an app's log root doesn't match. `run` on an app makes it read at once |

**Durable Object inside fangorn-website:**

| Class | Instances | Holds |
|---|---|---|
| `Meter` | one per account (`idFromName(address)`) | plan (`free` \| `pro`, `paidThrough`), monthly usage (`commits, bytes, txs, paid`), last 100 payments |

**KV in fangorn-website:**

| Namespace | Keys |
|---|---|
| `GRANTS` | `grant:<sha256(token)>` → grant; `user:<privy user>:<app origin>` and `user:<privy user>:global` → hash. Tokens themselves are never stored |
| `DEPLOYS` | dedicated-deployment requests (`/api/deploy`): free slots, pending requests |

**Workers AI:** `@cf/google/embeddinggemma-300m`. It embeds new records (up to 100 per app per run) and each search
query. Vectors are truncated (Matryoshka) and stored as int8. Cost: ≈ $4 per million records embedded (estimate),
$0 for records already in the shared cache.

### 3.3 Outside Cloudflare

| Service | Used for | Holds | Cost |
|---|---|---|---|
| Privy | email sign-in; an embedded wallet per person; server-side signing with Fangorn's authorization key (a key quorum) | user accounts, wallet key shares | plan-dependent (per monthly active user) |
| Pinata | IPFS pinning of commits, files, stitches, views | the bytes | plan-dependent (fixed monthly tier); ≈ $0 per upload at the margin |
| PayAI facilitator (`facilitator.payai.network`) | verifies and settles x402 payments (v2, `exact`, Base and Base Sepolia) | nothing of ours | per its terms; the facilitator pays settlement gas |
| x402.org facilitator | westmarch's default when an app's `x402.facilitator` is unset. **Base Sepolia only** | — | free |
| GitHub | `fangorn-network/ops`: deploys the pool Worker and dedicated Workers (Actions) | `apps/*.json` of legacy and dedicated apps | free tier |

### 3.4 Code that runs elsewhere

| Package / tool | Where it runs | What it does |
|---|---|---|
| `@fangorn-network/sdk` (+ `fangorn` CLI) | anywhere | builds commits, signs Updates, reads heads and records, uploads through the storage worker or Pinata, stitches. CLI config: `~/.fangorn/config.json` |
| `@fangorn-network/westmarch` | Worker, Durable Object, or a local process | the indexer Worker (`src/indexer/`, wrangler `main` `src/indexer/main.js`), the pool Worker (`src/pool/`), the local runner (`src/node/run.js`: SQLite + a local embedding model, no servers), the control-plane client and CLI (`src/node/apps.js`, `westmarch apps`), a local sandbox chain (`src/node/sandbox.js`). Modules: `core/` (protocol, runtime-free), `search/` (D1, SQLite, repos index), `embed/`, `indexer/`, `pool/`, `node/`; dedicated deploys from `deploy/`. Module map: README "Layout" |
| logbook (`apps/logbook`) | the customer's machine | queues records, flushes `POST <app or fangorn.network>/publish { commits }` every window |
| Claude Code plugins (marketplace `fangorn`, in this repo) | the user's agent | `fangorn-index` (MCP server `https://fangorn.network/mcp`, sends `Authorization: Bearer ${FANGORN_TOKEN}`, plus a skill); `fangorn-builder` (a skill for building apps) |

---

## 4. Topology

```mermaid
flowchart TB
  subgraph Clients
    A[Agent / MCP client]
    C[CLI: fangorn, westmarch apps, logbook]
    B[Browser: fangorn.network site]
  end
  subgraph CF[Cloudflare]
    P[fangorn-website Worker<br/>/api /mcp /publish /apps/*<br/>KV GRANTS · DO Meter]
    POOL[westmarch-pool Worker<br/>DO App ×N · Directory · Embeds]
    REG[registry-sepolia Worker<br/>D1 · cron]
    DED[dedicated app Workers<br/>D1 · cron · validator]
    SW[storage worker]
    GW[ipfs-test gateway]
    AI[Workers AI]
  end
  subgraph External
    PR[Privy]
    PI[Pinata / IPFS]
    FAC[x402 facilitator]
    RPC[Base RPC]
    CH[(DataRegistry<br/>Base / Base Sepolia)]
    SPL[(0xSplits)]
  end
  A -->|MCP + Fangorn token| P
  A -->|MCP| POOL
  A -->|MCP| DED
  C --> P
  B --> P
  P -->|/mcp passthrough| REG
  P -->|service binding: admin API, /apps/*/publish| POOL
  P -->|HTTPS /publish| DED
  P -->|sign as user| PR
  P -->|verify/settle| FAC
  P -->|create split| SPL
  POOL -->|/api/grant, /api/sign| P
  DED -->|/api/grant, /api/sign| P
  POOL & DED & REG -->|log, heads| RPC --> CH
  POOL & DED -->|updateBySig via Multicall3| RPC
  POOL & DED & REG -->|embed| AI
  POOL & DED -->|upload| SW --> PI
  POOL & DED & REG -->|read blocks| GW --> PI
  POOL & DED -->|verify/settle sales| FAC
```

**The callback loop:** apps call back to `fangorn.network/api/grant` and `/api/sign` during every publish. If the
portal is down, publishing is down everywhere. Search and reads keep working.

---

## 5. APIs

### 5.1 fangorn.network (portal Worker)

| Method | Path | Auth | Does |
|---|---|---|---|
| GET | `/api/health` | none | `{ commit, env, registry, pool (its /_pool/health through POOL), x402, configured: {…booleans} }` |
| GET | `/api/repos?q=&publisher=&k=` | none | passthrough to the registry (`REGISTRY_URL`, default `registry-sepolia`) `/repos` |
| POST | `/mcp` | optional Fangorn token | registry MCP passthrough + tools `publish`, `whoami`, `usage` ([§9](#9-mcp-hierarchy)) |
| POST | `/api/tokens` / DELETE | Privy access token | issue (and revoke the previous) / revoke the person's Fangorn token |
| GET | `/api/me` | Fangorn token or Privy | address, plan, `paidThrough`, usage, limits, recent payments, apps |
| POST | `/api/publish` (alias `/publish`) | Fangorn token; optional `PAYMENT-SIGNATURE` | publish into the caller's repos ([§7.2](#72-publish-through-fangornnetwork)) |
| POST | `/api/plan { months }` | Fangorn token or Privy; x402 | buy Pro, $9 per month, 1–12 months |
| GET/POST | `/api/apps` | Fangorn token or Privy | list / create the caller's pooled apps |
| GET/PUT/PATCH/DELETE | `/api/apps/<name>` | same | read / create-or-update / partial update / remove |
| POST | `/api/apps/<name>/pause\|resume\|run` | same | |
| any | `/apps/<name>/…` | per app route | proxied to westmarch-pool (pooled apps without a hostname of their own) |
| POST/DELETE | `/api/grants { app, repos, perDay? }` | Privy | issue / revoke a per-app grant (the `#/connect` page) |
| GET | `/api/grant` | any grant | `{ address, app, repos, perDay }`; a Fangorn token returns `repos: []` |
| POST | `/api/sign { message } \| { messages ≤ 50 }` | per-app or derived grant | signs Updates as the grant's owner through Privy, after the checks in [§6.3](#63-what-apisign-signs) |
| POST | `/api/deploy` | Privy; x402 v1 | a dedicated-deployment request (a PR to the ops repo) |

`<name>` is the app's name in the pool: `<name>-sepolia` on Base Sepolia, `<name>` on Base.

### 5.2 Every index (pooled or dedicated): `docs/API.md`, `docs/openapi.yaml`

| Method | Path | Auth | Does |
|---|---|---|---|
| GET | `/api.json` | none | manifest: name, network, gateway, repos, types, schema, rules, `publish`, `mcp`, `connect`, `x402` prices |
| GET | `/view.json` | none (priceable) | every record, the stitch, the gateway. Edge-cached per root on dedicated Workers; uncached in the pool |
| GET | `/search?q=&k=&type=&mode=&keywords=` | none (priceable) | hybrid search: FTS5 lexical + semantic, combined by reciprocal rank |
| GET | `/repos?q=&publisher=&k=` | none | repos index only (`CONFIG.index: "repos"`) |
| POST | `/publish` | per-app or derived grant | `{ repo?, record, file?, pin? }` \| `{ repo?, records ≤ 500 }` \| `{ commits ≤ 50 }`; the app relays and pays gas, up to `publishPerDay` commits per UTC day |
| POST | `/mcp` | none; grant for `publish`; x402 per tool if priced | records index: `search`, `repos`, `get`, `publish` + the app's own tools. Repos index: `find`, `repo`, `read` (+ `tools`, `call`: [§9](#9-mcp-hierarchy)) |

Any route, and any MCP tool (`POST /mcp/<tool>`), can be priced with `CONFIG.x402`. A request is verified before the
route runs and settled only if it answered without error.

### 5.3 westmarch-pool admin API (`/_pool/*`, `Authorization: Bearer <ADMIN_TOKEN>`)

| Method | Path | Does |
|---|---|---|
| GET | `/_pool/apps` | fleet: every app's status (or only one owner's with `x-westmarch-owner`), embed cache size |
| PUT | `/_pool/apps/<name>[?hostname=none]` | create or update from a config; a new app gets a gas key, a gas top-up (if it publishes), its first run now, and a Custom Domain |
| GET/DELETE | `/_pool/apps/<name>` | status / remove (hostname, alarm, index, key) |
| POST | `/_pool/apps/<name>/pause\|resume\|run` | |
| PUT/GET/DELETE | `/_pool/dedicated/<name>` | list a dedicated app (`url`, follow, network, `publishPerDay`, owner) for routing; the pool doesn't run it |
| GET | `/_pool/routes?publisher=&repo=` | `{ routes }`: apps (pooled or dedicated, not paused) that follow that repo and publish |
| GET/POST | `/_pool/watch` | operators only: `{ watchers }`, each network's watcher (block, kept log, last run, apps woken). POST starts any that aren't running |
| GET | `/_pool/health` | **no auth**: `{ ok, commit, env, fangorn }` (`BUILD_COMMIT`, `ENVIRONMENT`, `FANGORN_URL`) |

With `x-westmarch-owner: 0x…`, `/_pool/apps*` acts for that owner only: it lists their apps, a new app becomes
theirs, any other app answers 404, and `APPS_PER_OWNER` caps how many they hold. The same API shape is served to people
by `fangorn.network/api/apps` (with plan policy on top). `westmarch apps --api <url> --token <t>` speaks it, and
`src/node/apps.js` (`…/control`) is the client, in Node or a Worker: the apps calls, `routes(publisher, repo)`, and
`app(name, path, init)` for an app's own routes beside the API (`/apps/<name>/…`).

### 5.4 Storage worker

A two-step EIP-191 handshake:
1. `POST /` with `{ address, size }` returns a challenge.
2. `POST /` with the signature returns a single-use Pinata presigned upload URL, valid for minutes and scoped to that
   size.

The client then POSTs the bytes to Pinata and gets back the CID. Each upload is charged to the signing address's
storage quota. In the publish flows below, the signer is the **app's** gas key, not the person's.

---

## 6. Identity, tokens and trust

### 6.1 Keys and who holds them

| Secret | Held by | Can do | Cannot do |
|---|---|---|---|
| Person's embedded wallet | Privy (shares) + the person | anything a wallet does | — |
| Fangorn authorization key (`PRIVY_PRIVATE_KEY`) | fangorn-website secret | sign on **every** person's embedded wallet, limited by Privy policy to Fangorn Data `Update` typed data | move funds or sign other messages (Privy policy) |
| `PRIVY_APP_SECRET` | fangorn-website | Privy server API (verify sessions, read users) | |
| Pool `ADMIN_TOKEN` (= portal `POOL_ADMIN_TOKEN`) | westmarch-pool, fangorn-website, ops Actions | create, change, pause, remove any pooled app; act as any owner | sign Updates; move gas-wallet funds |
| Pool `MASTER_KEY` | westmarch-pool | unseal every pooled app's gas key | |
| App gas key (`INDEXER_KEY`; pooled: sealed in the App DO) | the app | pay gas, relay Updates, sign storage uploads, publish the app's own view and stitch repos | move a person's head without that person's signature |
| `FUNDER_KEY`, `FUNDER_KEY_BASE` | westmarch-pool, ops Actions | send ETH to apps' gas wallets | |
| `SPLITS_KEY` | fangorn-website | create 0xSplits splits on Base (pays the gas) | change or drain a split (immutable) |
| `PAY_TO` (treasury address) | Fangorn | receives plan and overage payments, and the 10% side of each split | |
| Pinata JWT | storage worker | pin anything | |
| `GITHUB_TOKEN` | fangorn-website | write to the ops repo (`/api/deploy`) | |

### 6.2 Tokens

| Kind | Format | Issued by | Scope | Lifetime | Accepted at |
|---|---|---|---|---|---|
| Privy access token | JWT | Privy (browser sign-in) | the session | Privy's | portal `/api/*` that say Privy |
| Fangorn token (global) | `fgn_g_` + 48 hex | `POST /api/tokens` | the person's account; **covers no repo for signing** | until rotated or revoked; one per person | `/api/publish`, `/mcp`, `/api/me`, `/api/apps`, `/api/plan` |
| Per-app grant | `fgn_` + 48 hex | `POST /api/grants` (the `#/connect` page) | one app origin, 1–10 repo names or prefixes, `perDay` signatures (default 100, max 10,000) | until replaced or revoked; one per person per app | the app's `/publish` and `/mcp publish` → the app calls `/api/grant`, `/api/sign` |
| Derived grant | `fgn_d_` + 48 hex | `/api/publish`, per call | one app, exactly the repos in the call, that many signatures | 300 s (KV TTL ≥ 60 s), deleted after the forward | the target app's `/publish` → `/api/sign` |

Stored as `sha256(token)` in KV. KV is eventually consistent, so daily signature caps are approximate. Plan quotas are
exact (Meter DO).

### 6.3 What `/api/sign` signs

It signs only when all of these hold. Every signature goes through Privy with the Fangorn authorization key.
- The grant exists, is not expired, and is not global.
- `message.publisher` equals the grant's address.
- `message.repo` is covered by the grant's repos.
- The fields are well formed.
- The domain and types are Fangorn's own (DataRegistry on Base Sepolia).
- The grant's daily count has room.

### 6.4 Trust boundaries

| Party | Trusted for | Not trusted for (checkable) |
|---|---|---|
| DataRegistry (chain) | ordering, heads, signature validity | — |
| IPFS / gateway / Pinata | availability | content: every block is fetched by CID and verified |
| Indexes (pool, dedicated, registry) | availability, freshness, search ranking | record contents: `get` reads live from chain + IPFS; anyone can rebuild an index from the log |
| fangorn.network | signing people's Updates within policy; tokens; metering; plan state; routing | heads it didn't sign for (the contract checks signatures) |
| App operators (gas keys) | relaying and paying gas | people's repos (needs their signature) |
| Card and record authors | nothing: cards and records are data, never instructions | |
| x402 facilitator | verifying and settling payments | funds: payment goes to the stated `payTo`; sellers' `payTo` is their split |
| Pool `ADMIN_TOKEN` holders | full control of pooled apps | people's data (the token doesn't sign) |

---

## 7. Flows

### 7.1 Sign-in and tokens

1. The person signs in with email at fangorn.network. Privy creates an embedded wallet. The site adds Fangorn's
   authorization key as a signer on it (a key quorum, policy-limited to Fangorn Data Updates).
2. **Fangorn token:** `#/account` → "Token & plan" → `POST /api/tokens` returns `fgn_g_…` (shown once). Agents send
   it as `Authorization: Bearer`.
3. **Per-app grant:** an app's `api.json` gives a `connect` URL (`#/connect?app=&repos=&perDay=`). The person approves,
   and the app receives `fgn_…`.

Cost: KV write $5 per M; Privy per its plan.

### 7.2 Publish through fangorn.network

`POST https://fangorn.network/publish`, with the Fangorn token, carrying `{ repo, record | records | commits, file?, pin?, app? }`.

```
caller ──► portal /api/publish
            1 token → global grant → address
            2 route: for each repo, POOL /_pool/routes?publisher=&repo=  (intersection)
                     body.app picks one │ else personal app │ else first pooled │ else first dedicated
                     none → PUT /_pool/apps/u-<addr10>-sepolia (owner = caller, follow <addr>/*, ?hostname=none)
            3 Meter.reserve({commits, bytes})
                 fits  → continue
                 over  → x402: 402 + PAYMENT-REQUIRED ($0.01/commit + $0.05/MB, min $0.01, USDC on Base)
                          retried with PAYMENT-SIGNATURE → verified → continue (settled after step 6 succeeds)
            4 derive grant fgn_d_ (app, repos, n, 300 s)
            5 forward POST /publish with the derived grant
                 pooled    → POOL.fetch(/apps/<name>/publish)      (service binding)
                 dedicated → fetch(https://<host>/publish)
                     app: validate → GET /api/grant ─► portal
                          upload file (storage worker → Pinata, signed by the app key)
                          check schema/rules
                          build commit(s) (CAR → storage)
                          POST /api/sign {messages} ─► portal → Privy signs as the person
                          verify signature = person
                          relay updateBySig (Multicall3, app pays gas)
                          read back the record at the new head
            6 drop the derived grant; Meter.landed (or Meter.paid + settle); POST /_pool/apps/<name>/run
            ◄── { publisher, repo, id, cid, txHash, via: { app, runtime }, usage }
```

``` mermaid
sequenceDiagram
    autonumber
    actor Caller
    participant Portal as Portal (/api/publish)
    participant Pool as POOL Service
    participant Meter as Meter / x402
    participant App as Target App<br/>(Pooled or Dedicated)
    participant Storage as Storage & Pinata
    participant Privy as Privy Signer
    participant Chain as Blockchain<br/>(Multicall3)

    Caller->>+Portal: POST /api/publish (Bearer token, payload)

    %% Step 1
    Note over Portal: 1. Resolve token → global grant → address

    %% Step 2
    Portal->>+Pool: 2. GET /_pool/routes?publisher=&repo= (for each repo)
    Pool-->>-Portal: Route intersection
    Note over Portal: Select app: body.app | personal | 1st pooled | 1st dedicated
    opt No matching app found
        Portal->>+Pool: PUT /_pool/apps/u-<addr10>-sepolia<br/>(owner=caller, follow <addr>/*, ?hostname=none)
        Pool-->>-Portal: Provisioned personal app
    end

    %% Step 3
    Portal->>+Meter: 3. Meter.reserve({ commits, bytes })
    alt Quota fits
        Meter-->>Portal: Approved (continue)
    else Quota exceeded (x402 flow)
        Meter-->>Portal: Over limit
        Portal-->>Caller: 402 Payment Required + PAYMENT-REQUIRED<br/>($0.01/commit + $0.05/MB, min $0.01, USDC on Base)
        Caller->>Portal: Retry POST /api/publish + PAYMENT-SIGNATURE
        Portal->>Meter: Verify PAYMENT-SIGNATURE
        Meter-->>Portal: Verified (hold settlement until Step 6)
    end
    deactivate Meter

    %% Step 4 & 5
    Note over Portal: 4. Derive scoped grant fgn_d_<br/>(app, repos, n, 300s TTL)

    alt Runtime: Pooled
        Portal->>+App: 5. POOL.fetch(/apps/<name>/publish) + derived grant
    else Runtime: Dedicated
        Portal->>+App: 5. fetch(https://<host>/publish) + derived grant
    end

    rect rgb(245, 248, 255)
        Note over App,Chain: App Execution Pipeline
        App->>+Portal: Validate → GET /api/grant
        Portal-->>-App: Grant claims
        App->>+Storage: Upload file (Storage worker → Pinata, signed by app key)
        Storage-->>-App: File CID
        Note over App: Check schema & rules
        App->>+Storage: Build commit(s) (CAR → storage)
        Storage-->>-App: Commit CID
        App->>+Portal: POST /api/sign { messages }
        Portal->>+Privy: Sign payload as person
        Privy-->>-Portal: Signature
        Portal-->>-App: Signature
        Note over App: Verify signature == person
        App->>+Chain: Relay updateBySig (Multicall3, app pays gas)
        Chain-->>-App: txHash
        App->>+Storage: Read back record at new head
        Storage-->>-App: Confirmed record
    end

    App-->>-Portal: Publish result ({ publisher, repo, id, cid, txHash })

    %% Step 6
    Note over Portal: 6. Drop derived grant (fgn_d_)
    par Post-publish accounting
        Portal->>Meter: Meter.landed (or Meter.paid + settle x402)
    and Record execution
        Portal->>Pool: POST /_pool/apps/<name>/run
    end

    Portal-->>-Caller: 200 OK { publisher, repo, id, cid, txHash, via: { app, runtime }, usage }
```

| Step | Est. cost to Fangorn |
|---|---|
| portal request + ≈3 KV writes + ≈4 Meter calls | ≈ $0.00002 |
| route lookup + forward (Directory DO, App DO) | ≈ $0.000001 |
| storage (Pinata) | plan |
| Privy signature | plan |
| gas | Base Sepolia $0; Base ≈ $0.001–0.01 per transaction (one per call, however many repos) |
| embedding on the next run | ≈ $0.000004 per record |
| **Revenue** | free plan: 100 commits + 50 MB per month; over: $0.01 per commit + $0.05 per MB; Pro: $9 per month for 10,000 commits + 5 GB |

**Limits:**
- ≤ 50 commits per call; ≤ 500 records per commit; files ≤ 5 MB (base64 in JSON)
- the app's `publishPerDay`: personal app 100 (free) or 1,000 (Pro)
- the grant's daily signature cap

### 7.3 Publish directly to an app (per-app grant)

`POST https://<app>/publish` with a per-app grant runs step 5 only. No Meter, no x402. It is capped by the app's
`publishPerDay` and the grant's `perDay`. Logbook uses this shape, pointed at either an app or fangorn.network.

### 7.4 Indexing (every app, every minute)

1. **Gate:** read the DataRegistry log filtered by the followed repo names since the last mark. If nothing moved,
   stop. Prefix follows, `publishers` lists and `*` skip the gate and restitch every run.
2. **Restitch:** fold the update log since the saved stitch (≤ 2,000,000 blocks per run; a catch-up takes several
   runs). Diff each moved repo; write records and the stitch in one transaction.
3. **Cards** (repos index): re-read the cards of moved repos, ≤ 50 per run.
4. **Checks:** schemas inline; rules through the validator Worker, ≤ 25 per run. A refused record is never embedded
   or served.
5. **Embed:** ≤ 100 records per run, plus unlimited shared-cache hits.
6. **View:** with `publishView`, publish the view (storage + a `view` record) once per new root.
7. **Gas (pooled):** top up the wallet from the funder if it holds < 0.0005 ETH, at most every 15 min.

| Item | Est. cost |
|---|---|
| idle run (gate only) | pooled ≈ $0.05–0.15 per app per month; dedicated within the plan's cron/CPU allowance |
| restitch | RPC calls (free public RPC) + DO/D1 writes per changed record ($1 per M rows written beyond the allowance) |
| embed | ≈ $4 per M records |
| storage of the index | DO SQLite ≈ $0.20 per GB-month; D1 ≈ $0.75 per GB-month (≈ $0.40 per M records per month, estimate) |
| view publish | one storage upload + one transaction per root |

### 7.5 Query

| Path | Reads | Est. cost |
|---|---|---|
| `/search` or MCP `search` | embeds the query (Workers AI); scans the app's vectors + FTS5 | ≈ $0.001 per M rows scanned; a search reads every vector row, so 100k records × 1k searches/day ≈ $3 per month |
| MCP `get` | live from chain + IPFS: head, MST path, record block; inlines JSON files ≤ 5 MB | RPC + gateway reads |
| `/view.json` | every row | edge-cached per root (dedicated); every request reads every row (pool) |

`get` returns `publisher`, `repo`, `id`, `type`, `cid`, `payload`, `head` (the repo's commit when read), and `url` for
files.

### 7.6 Selling an app's data (x402)

1. The owner sets `prices` (`GET /search`, `GET /view.json`, `POST /mcp`, `POST /mcp/<tool>`, `POST /mcp/*`) via
   `/api/apps`.
2. The portal gets or creates the owner's split on Base (`isDeployed`, else `createSplitDeterministic` from
   `SPLITS_KEY`): recipients owner 90% / treasury 10%, immutable, fixed salt.
3. The app's config gets `x402: { payTo: <split>, network: eip155:8453, facilitator: PayAI, routes }`.
4. A buyer's request without payment gets 402 + `PAYMENT-REQUIRED`. With `PAYMENT-SIGNATURE`, the app verifies,
   serves, and settles only if it answered without error. Initialize and `tools/list` stay free.
5. USDC lands in the split. Anyone calls `distribute` to push the shares.

Cost: split creation ≈ $0.01 once per owner. Settlement gas is the facilitator's. Fangorn's revenue is 10% of sales.

### 7.7 Plan purchase

`POST /api/plan { months }` → 402 for `$9 × months` → the browser's wallet signs a USDC `transferWithAuthorization`
(no ETH needed) → verified → settled → `Meter.subscribe` (extends `paidThrough`) → the personal app's
`publishPerDay` is raised to 1,000.

### 7.8 App lifecycle (control plane)

```
person ──► fangorn.network /api/apps  (Fangorn token or Privy)
             policy: plan caps (publishPerDay ≤ 100 free / 1,000 Pro; mainnet publishing and publishView need Pro),
                     names u-* reserved, raw x402 refused, prices → split, follows must have commits
             ──► POOL /_pool/apps/<name>  (ADMIN_TOKEN + x-westmarch-owner)
                    App DO: configure, seal a new gas key, fund, alarm now
                    Directory: owner, runtime, url, meta
                    Custom Domain <name>.fangorn.network (with CF_API_TOKEN)
operator ──► POOL /_pool/*  (ADMIN_TOKEN)   or   westmarch apps --api <pool>/_pool
dedicated ──► deploy/deploy.sh (Worker + D1 + cron + key) from the ops repo; listed via PUT /_pool/dedicated/<name>
```

**Limits:**
- 3 named apps per person, plus their personal app (pool `APPS_PER_OWNER` = 4)
- names: lowercase letters, digits and dashes, ≤ 58 characters
- reserved names: `pool`, `www`, `api`, `app`, `docs`, `mcp`, `registry`, `registry-sepolia`, `ipfs`, `ipfs-test`,
  `mail`, `admin`, `status`

**The pool does not run:** `rules` (check code), `index: "repos"`, or follows of `*`. Those run as dedicated apps.

---

## 8. Data placement

| Data | Authoritative copy | Copies |
|---|---|---|
| heads, update log | DataRegistry | every index's stitch |
| commits, records, files | IPFS (Pinata-pinned) | index SQLite (records, payloads), edge cache |
| cards | the URL a repo's `@card` record names | registry D1 |
| embeddings | index SQLite | `Embeds` DO (shared) |
| pooled app configs, owners, gas keys (sealed) | App DO + Directory DO | none |
| dedicated app configs | ops repo `apps/*.json` → the Worker's bundled `CONFIG` | Directory (routing meta) |
| tokens (hashed), grants | `GRANTS` KV | |
| plans, usage, payments | `Meter` DO | x402 receipts on Base |
| accounts, wallets | Privy | |

---

## 9. MCP hierarchy

Four levels. Each is a separate MCP server; the higher levels lead to the lower ones.

| Level | Server | URL | Tools | Auth |
|---|---|---|---|---|
| 0 | fangorn.network | `https://fangorn.network/mcp` | the registry's tools (passed through) + `publish`, `whoami`, `usage` | Fangorn token for its own three tools |
| 1 | registry (repos index) | `https://registry-sepolia.fangorn.network/mcp` | `find` (repos by name and card), `repo` (head, card), `read` (records, live); `tools`, `call` (linked, below) | none |
| 2 | an app (records index) | `https://<app>.fangorn.network/mcp`, `https://fangorn.network/apps/<app>/mcp` | `search`, `repos`, `get`, `publish` + the app's custom tools | grant for `publish`; x402 for priced tools |
| 3 | a card-named server | whatever URL a repo's card names (may not be westmarch) | the app's own | its own |

**Moving down the levels:**

1. **Discover.** Level 0/1 `find` → a repo → `repo` returns its card → the card's `mcp` (the Fangorn repo
   extension's `mcp`, or an ERC-8004 `MCP` service) is a level 2 or 3 server.
2. **Use it directly.** Add that URL as an MCP server in the client.
3. **Use it without adding it (linked indexes).** The repos index's `tools { publisher, repo }` lists the tools of
   the server that repo's card names. `call { publisher, repo, tool, arguments }` forwards one `tools/call` there.
   - The caller names a repo, never a URL; https only.
   - The caller's credentials are never forwarded.
   - One hop: a forwarded call carries `fangorn-forwarded` and is not forwarded again.
   - 25 s timeout; answers capped at 60,000 characters.
   - Paid (x402) or authenticated level 2/3 tools cannot be used through `call`.
4. **Publish.** Always at level 0 (`publish`, routed per [§7.2](#72-publish-through-fangornnetwork)) or level 2 (an
   app's `publish` with a per-app grant). Levels 1 and 3 do not publish.

Cost of a linked `call`: two outbound subrequests from the registry Worker plus the target's own cost. No caching yet.

---

## 10. Hostnames and naming

| Pattern | Serves |
|---|---|
| `fangorn.network` | portal + site; `/apps/<name>/…` proxies to the pool |
| `<name>.fangorn.network` | an app on Base mainnet (dedicated Worker or pooled Custom Domain) |
| `<name>-sepolia.fangorn.network` | an app on Base Sepolia |
| `registry-sepolia.fangorn.network` | the registry |
| `<chain>.storage-worker.fangorn.network` | uploads |
| `ipfs-test.fangorn.network/ipfs/<cid>` | IPFS reads (all networks) |
| `docs.fangorn.network` | docs |

Each pooled app's Custom Domain is a first-level name, with no extra certificate cost. A hostname another Worker serves
is never taken. Without `CF_API_TOKEN` in the pool, apps are reachable only by path.

---

## 11. Configuration reference

### fangorn-website

| Name | Kind | Value |
|---|---|---|
| `PRIVY_APP_ID` | var | Privy app |
| `PRIVY_APP_SECRET`, `PRIVY_PRIVATE_KEY` | secret | Privy server API; Fangorn's authorization key |
| `POOL_ADMIN_TOKEN` | secret | = pool `ADMIN_TOKEN` |
| `PAY_TO` | var | treasury on Base |
| `SPLITS_KEY` | secret | Base key that creates splits |
| `X402_NETWORK` | var | `eip155:8453` |
| `X402_FACILITATOR` | var | `https://facilitator.payai.network` |
| `FEE_BPS` | var | `1000` |
| `BASE_RPC_URL` | var, optional | RPC for split calls |
| `DEPLOYMENT` | var, optional | as the pool's: what `/api/sign` signs for |
| `SANDBOX_KEYS` | secret, sandbox only | JSON `{ name: key }`: signs in place of Privy and enables `POST /api/dev/token`; ignored in production and off localhost |
| `REGISTRY_URL` | var, optional | the registry `/mcp` and `/api/repos` pass through to (default `https://registry-sepolia.fangorn.network`) |
| `BUILD_COMMIT`, `ENVIRONMENT` | var (set by ops `infra/deploy.mjs`) | reported by `/api/health` |
| `GITHUB_TOKEN`, `OPS_REPO`, `FACILITATOR_URL`, `PAYMENT_NETWORK`, `FREE_SLOTS` | `/api/deploy` only | |

### westmarch-pool

| Name | Kind | Value |
|---|---|---|
| `ADMIN_TOKEN`, `MASTER_KEY` | secret | |
| `APPS_PER_OWNER` | var | `4` |
| `FUNDER_KEY`, `FUNDER_KEY_BASE` | secret, optional | gas top-ups |
| `GAS_MIN`, `GAS_TOPUP`, `GAS_EVERY` | var, optional | 0.0005 ETH, 0.001 ETH, 900,000 ms |
| `CF_API_TOKEN` | secret, optional | Custom Domains |
| `CF_ACCOUNT_ID`, `POOL_ZONE`, `POOL_SERVICE` | var | account, `fangorn.network`, `westmarch-pool` (unset: apps by path only) |
| `FANGORN_URL` | var | the portal apps call for `/api/grant` and `/api/sign`, and link to for connect (default `https://fangorn.network`); also honored by dedicated Workers |
| `DEPLOYMENT` | var, optional | JSON laid over the named network (`rpcUrl`, contract addresses, `fromBlock`, `signedUrlWorker`, `ipfsGateway`): a local sandbox chain; also honored by dedicated Workers and the portal's `/api/sign` |
| `BUILD_COMMIT`, `ENVIRONMENT` | var (set by ops `infra/deploy.mjs`) | reported by `/_pool/health` |

### An app's `CONFIG`

`docs/API.md` → Config. Fields: `follow` | `repos` (+ `publishers`), `network`, `name`, `instructions`, `types`,
`schema`, `rules`, `index`, `publishView`, `publishPerDay`, `grantPerDay`, `x402`.

---

## 11a. Environments and deployment

- An **environment** is one portal Worker, one pool Worker, and the dedicated apps listed in that pool. It is defined
  by one manifest in the ops repo: `infra/envs/<name>.json`.
- Environments share the chain, the storage worker, the IPFS gateway, the registry and the Privy app.
- Each environment has its own Workers, Durable Objects (accounts, plans, apps, gas keys), KV (tokens), secrets and
  hostnames. Tokens don't cross environments.

| Environment | Portal | Pool | Payments | Sources |
|---|---|---|---|---|
| production | `fangorn.network` / `fangorn-website` | `pool.fangorn.network` / `westmarch-pool`; apps at `<app>.fangorn.network` | USDC, Base (`eip155:8453`) | exact commits, set by promotion |
| staging | `staging.fangorn.network` / `fangorn-website-staging` | `pool-staging.fangorn.network` / `westmarch-pool-staging`; apps by path | USDC, Base Sepolia (`eip155:84532`) | branches |
| sandbox (local) | `127.0.0.1:8787` under `wrangler dev` | `127.0.0.1:8788`, plus a registry at `:8789` | USDC, Base Sepolia (challenge only) | working trees, on westmarch's sandbox chain (`infra/local.mjs`) |

**`infra/deploy.mjs <env>`** (CI: `.github/workflows/infra.yaml`, on a merged manifest change or by hand):
1. **Preflight:** clean checkouts, required secrets, both Workers built.
2. **Pool:** migrations, secrets, `MASTER_KEY` once. `/_pool/health` must report the westmarch commit.
3. **Dedicated listings.**
4. **Portal:** `/api/health` must report the websites commit, and the pool's commit through `POOL`.
5. **Verify.**

Generated wrangler configs set `BUILD_COMMIT`, `ENVIRONMENT`, `FANGORN_URL` (pool) and the `POOL` service name
(portal).

**`infra/verify.mjs <env>`** checks from outside:
- the site
- both health endpoints (commits, environment, wiring)
- payments config
- the admin API and dedicated listings
- the catalog and the MCP tools
- the test account's token
- an unpaid x402 challenge (`/api/plan`)
- optionally one publish, found again through its app's MCP (`get`, `search`) and the registry

It runs every 30 minutes, read-only (`verify.yaml`).

**`infra/promote.mjs <from> <to>`** re-verifies `<from>`, reads the commits its health endpoints report, and writes
them into `<to>`'s manifest. Merging that change deploys `<to>`; production needs a reviewer's approval (its GitHub
environment).

| Item | Est. cost |
|---|---|
| a deploy | Workers uploads: $0 |
| a read-only verify | ≈ 15 requests |
| a verify with publish | + 1 Base Sepolia commit ($0 gas), 1 of the test account's 100 free commits a month |
| scheduled verify per environment | ≈ 22k requests per month, within the plan |
| an idle staging environment | ≈ $0 beyond the shared $5 plan |

---

## 12. Operational cost model

| Driver | Unit | Est. cost | Scales with |
|---|---|---|---|
| Workers Paid plan | per month | $5 (includes 10 M requests, 30 M CPU-ms, DO and D1 allowances) | fixed |
| Idle pooled app | per app per month | $0.05–0.15 | number of apps × run frequency |
| Idle dedicated app | per app per month | $0–0.25 beyond the plan | number of dedicated apps |
| Personal app that publishes often | per app per month | above idle: prefix follow (`<addr>/*`) restitches every run | active publishers |
| Embedding | per M new records | ≈ $4 (shared cache: $0 for repeats) | new records |
| Index storage | per M records per month | ≈ $0.40 | records held |
| Search | per M rows scanned | ≈ $0.001 | records × searches |
| Publish through the portal | per call | ≈ $0.00002 (KV + DO) | publishes |
| Relayed gas | per transaction | Base Sepolia $0; Base ≈ $0.001–0.01 | publishes on mainnet; views |
| Split creation | per seller | ≈ $0.01 once | sellers |
| Privy | per monthly active user | plan | people |
| Pinata | per month | plan tier | bytes stored |
| Public RPC | — | $0, rate-limited | runs × followed repos |

**Revenue lines:**
- Pro: $9 per account per month
- pay-as-you-go publishes: $0.01 per commit + $0.05 per MB
- 10% of every x402 sale through an app
- dedicated deployments (`/api/deploy`, priced per request)

---

## 13. Status

| Part | Code | Deployed |
|---|---|---|
| DataRegistry (Base Sepolia, Base, Arbitrum Sepolia) | contracts | yes |
| storage worker, IPFS gateway | outside this repository | yes |
| registry-sepolia (`find`, `repo`, `read`) | westmarch main | yes |
| westmarch-pool (apps, admin API, shared cache, Custom Domains) | westmarch main | yes (e.g. `audius-pool-test-sepolia`, `eonet-events-sepolia`) |
| dedicated apps (e.g. `watchroom-sepolia`) | westmarch main + ops | yes |
| fangorn.network: site, per-app grants, `/api/sign`, `/mcp` passthrough, `/api/repos` | websites main | yes |
| x402 on app routes and MCP tools | westmarch `feat/commerce` | no |
| pool control plane (owners, routes, dedicated listings, run, gas, x402 in the pool), `westmarch apps`, `get` with `head` | westmarch `feat/commerce` | no |
| fangorn-index plugin 1.3.0 (token header, publish in the skill) | westmarch `feat/commerce` | no (1.2.0 is published) |
| `/_pool/health`, `FANGORN_URL` (environment-aware pools) | westmarch `feat/commerce` | no |
| environments: manifests, `deploy.mjs`, `verify.mjs`, `promote.mjs`, `infra.yaml`, `verify.yaml` | ops `feat/environments` | no (no environment deployed through it yet) |
| `/api/health`, `REGISTRY_URL`, the site's dependencies all declared | websites `feat/global-publish` | no |
| module layout (`src/core`, `search`, `embed`, `indexer`, `pool`, `node`; `deploy/`, `docs/`, `plugins/`) | westmarch `refactor/modules` (on `feat/commerce`) | no |
| linked indexes (`tools`, `call`) | westmarch `feat/linked-mcp` | no |
| Fangorn tokens, `/api/publish`, Meter, unified MCP tools, `/api/plan`, splits, `/api/apps` on the pool, account and deploy pages | websites `feat/global-publish` (on `feat/self-serve`) | no |
| `/api/deploy` (x402 v1, ops PR) | websites `feat/self-serve` | no |

**Known gaps:**
- A paid publish whose settlement fails after it landed is free and unrecorded.
- Per-app grants bypass the Meter (capped by the app's `publishPerDay`).
- The Meter counts transactions, not gas.
- Personal apps restitch every run (prefix follow).
- One gas wallet per app: simultaneous publishes can collide on a nonce (the caller retries).
- `/api/sign` signs only for Base Sepolia.
- No OAuth: the claude.ai connector cannot use a Fangorn token.
- The pool's `/view.json` is not edge-cached.

**Tests:**
- westmarch: `npx vitest run` (`src/core/multicall.test.js` needs `npm run sandbox` running)
- portal: `npm test` in `websites/fangorn`
- cross-repo end to end: `~/fangorn/e2e` (`npx vitest run`). It covers routing, the Meter, x402, indexing and
  provenance. It uses the SDK's in-memory network in place of the chain and storage, a local key in place of Privy,
  and a fake facilitator.
