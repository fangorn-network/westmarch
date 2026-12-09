# westmarch Worker API

**Version:** 0.4 · **Base URL:** `https://<app>.fangorn.network`, any westmarch Worker deployment, or an app in [the pool](#the-pool) (`https://<pool>/apps/<app>`)

Every westmarch Worker deployment serves this API. Apps differ only in their [`Config`](#config): which repos the Worker follows, on which network, what it calls itself and the record types it documents. A UI is built against this API with a base URL; no app code runs in the Worker.

The same spec as OpenAPI 3.1, for Swagger UI, Redoc or a client generator: [openapi.yaml](openapi.yaml). Keep the two in step.

## Overview

| Method | Path | Summary | Auth |
|---|---|---|---|
| `GET` | [`/api.json`](#get-apijson) | What this deployment is and how to use it | none |
| `GET` | [`/view.json`](#get-viewjson) | The whole index | none |
| `GET` | [`/centroids.json`](#get-centroidsjson) | The gist: records clustered by meaning | none |
| `GET` | [`/search`](#get-search) | Records by relevance | none |
| `GET` | [`/records/{publisher}/{repo}/{id}`](#get-recordspublisherrepoid) | One record's current version, live | none |
| `GET` | [`/file/{publisher}/{repo}/{id}`](#get-filepublisherrepoid) | A record's file | none |
| `POST` | [`/publish`](#post-publish) | Publish records into the bearer's own repos: one record, one commit, or one commit per repo in one transaction | grant |
| `POST` | [`/mcp`](#post-mcp) | MCP server: `search`, `gist`, `repos`, `get`, `publish` | grant, for `publish` |

Any route, and any MCP tool, can also be priced: see [Payment](#payment).

### Authentication

**private** (`Config.private`): every route but `/api.json` and `/publish` takes the owner's own Fangorn token (`fgn_g_…`, with the `me` scope) as `Authorization: Bearer <token>`, and nothing else: no token is `401`, another person's is `403`. An app's grant is refused, even the owner's.

**grant** (`http`, scheme `bearer`): a fangorn.network grant token, as `Authorization: Bearer <token>`. A person gets one at the deployment's `connect` URL ([`Manifest`](#manifest)). It lets the app publish to the listed repos of *their* account, on their signature: fangorn.network signs each update with their wallet, and the Worker never holds their keys.

**payment** ([x402](https://x402.org) v2): when `Config.x402` prices a route, a request without a payment gets `402` and a `PAYMENT-REQUIRED` header naming what to pay. The client signs a payment and sends it again with a `PAYMENT-SIGNATURE` header. See [Payment](#payment).

### Payment

`Config.x402` prices each route on its own, keyed `"METHOD /path"` (x402's route patterns: `*` matches the rest of the path). A route it doesn't list stays free. `/api.json` lists the prices under `x402`, so a client can see what costs what before it asks.

```json
"x402": {
  "payTo": "0x…",
  "routes": {
    "GET /search": "$0.001",
    "GET /view.json": { "price": "$0.25", "description": "the whole index" },
    "POST /mcp/search": "$0.01",
    "POST /mcp/get": { "price": "$0.002", "payTo": "0x…" }
  }
}
```

- **MCP, per tool.** A `tools/call` is priced as `/mcp/<tool>` first, then as `/mcp`. So `POST /mcp/get` charges for calls to `get` only, `POST /mcp/*` for any tool call (`initialize` and `tools/list` stay free, so an agent can see the tools before it pays), and `POST /mcp` for every message.
- **When it charges.** The payment is verified (by the facilitator) before the route runs and settled only after it answers without error. An HTTP error, a JSON-RPC error, or a tool result with `isError` is never settled, so the payer isn't charged for it. A settled response carries `PAYMENT-RESPONSE` (the transaction) and `cache-control: private`.
- **Clients.** Any x402 v2 client, e.g. `wrapFetchWithPayment` from `@x402/fetch`, also as the `fetch` of an MCP client's HTTP transport. Payment is in the network's USDC, `exact` scheme. Browsers can read the payment headers: they are in `access-control-expose-headers`.

### Conventions

- **Content type.** Request and response bodies are `application/json`.
- **CORS.** Every response carries `access-control-allow-origin: *`. `POST` endpoints answer `OPTIONS` preflights and allow the `authorization`, `content-type`, `mcp-protocol-version`, `payment-signature` and `x-payment` headers. `OPTIONS` is never charged.
- **Files.** A payload's `src` is a CID in storage, served at `<gateway>/ipfs/<src>`. `payload.mime`, when present, is the file's media type. A file without `mime` is JSON.
- **Errors.** Every HTTP error body is an [`Error`](#error).

---

## Endpoints

### `GET /api.json`

What this deployment is and how to use it, so a UI needs to hard-code only the base URL. It's `/api.json` rather than `/` so that an app's static site can keep `/`.

**Parameters:** none

**Responses**

| Status | Body | Description |
|---|---|---|
| `200` | [`Manifest`](#manifest) | The deployment |

```json
{
  "name": "internet slop warehouse",
  "network": "baseSepolia",
  "gateway": "https://ipfs-test.fangorn.network",
  "repos": ["internet-slop-warehouse"],
  "types": { "game": "a self-contained HTML page", "asset": "a file, with mime" },
  "publish": true,
  "mcp": "https://internet-slop-warehouse.fangorn.network/mcp",
  "connect": "https://fangorn.network/#/connect?app=https%3A%2F%2Finternet-slop-warehouse.fangorn.network&repos=internet-slop-warehouse&name=internet+slop+warehouse&mcp=https%3A%2F%2Finternet-slop-warehouse.fangorn.network%2Fmcp"
}
```

---

### `GET /view.json`

The whole index: every record, the stitch it was built from, and the gateway.

**Parameters:** none

**Responses**

| Status | Body | Description |
|---|---|---|
| `200` | [`View`](#view) | The index |
| `404` | [`Error`](#error) | Not indexed yet: the first cron run (within a minute of deploying) hasn't finished |

---

### `GET /centroids.json`

The gist of the index: its records clustered by meaning (spherical k-means over the same vectors search ranks by), biggest cluster first, each with the words that set it apart and the records nearest its centre. For "what's in here, and how much of each?", which top-k search can't answer. The cron remakes it when the root (or a verdict) moved, every served record has a vector, and no update is split over runs; at most every 10 minutes, so it can trail the index by that much.

Always free: a preview of what the app holds. `Config.x402` never charges it, whatever its routes match (`GET /*`, or `GET /centroids.json` itself).

**Security:** none, except on a private app, whose access check covers every route

**Parameters:** none

**Responses**

| Status | Body | Description |
|---|---|---|
| `200` | [`Gist`](#gist) | The clusters |
| `404` | [`Error`](#error) | No gist yet: not indexed, still embedding, or a repos index (`Config.index` `"repos"`), which has none |

---

### `GET /search`

Hybrid search combines the semantic and FTS5 rankings by reciprocal rank. Each hit identifies an indexed record by publisher, repo, ID and CID. The score is specific to the selected mode. Lexical search can find records before embedding finishes.

**Parameters**

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `q` | query | string | no | What to look for, in your own words. Empty or missing: `[]` |
| `k` | query | integer | no | How many results. Default `10`, maximum `50` |
| `type` | query | string | no | Only rows of this type |
| `mode` | query | string | no | `hybrid` (default), `semantic`, or `lexical` |
| `keywords` | query | string | no | Focused words for the lexical ranking. Defaults to `q` |

**Responses**

| Status | Body | Description |
|---|---|---|
| `200` | [`Hit`](#hit)`[]` | Best first |

---

### `GET /records/{publisher}/{repo}/{id}`

One record's current version, read live from Fangorn (as the MCP tool [`get`](#tool-get), without inlining its file). Only repos the app follows. A record ID may contain `/`. With checks configured, a version that hasn't passed them isn't served. A private app's sealed payload comes back opened, with `cache-control: private, no-store`.

**Responses**

| Status | Body | Description |
|---|---|---|
| `200` | [`Record`](#record), with `publisher`, `repo` and `head` | |
| `400` | `{ error }` | Not `/records/<0x address>/<repo>/<id>` |
| `404` | `{ error }` | No such record, a repo the app doesn't follow, or a version its checks haven't passed |

---

### `GET /file/{publisher}/{repo}/{id}`

The file a record's `payload.src` names. A public app redirects (`302`) to the IPFS gateway. A private app sends the decrypted bytes: `content-type` is the payload's `mime` (JSON when there's none, `application/octet-stream` when it's malformed). `content-disposition` names the payload's `title` or `name`, else the ID.

Files are content their publisher chose, so they never render as a page: every response is an `attachment`, with `x-content-type-options: nosniff` and `content-security-policy: default-src 'none'; sandbox`. With `?inline=1`, raster images (PNG, JPEG, GIF, WebP, AVIF) are sent `inline`. SVG isn't a raster image.

**Responses**

| Status | Body | Description |
|---|---|---|
| `200` | the file's bytes | A private app's file |
| `302` | | A public app's file, at the gateway |
| `404` | `{ error }` | As `/records`, or the record has no file |
| `502` | `{ error }` | The file didn't open with the app's key, or storage didn't answer |

---

### `POST /publish`

Publishes into the bearer's own repos. The Worker builds each commit, fangorn.network signs them with the bearer's wallet (if their grant covers the repos), and the Worker relays them and pays the gas. It answers once every commit has been read back from the chain.

The body takes one of three shapes:

| Shape | What it does | Answer |
|---|---|---|
| `{ repo?, record, file?, pin? }` | One record, one commit | [`PublishResult`](#publishresult) |
| `{ repo?, records: [...], pin? }` | Up to 500 records, one commit | `{ publisher, repo, cids: { <id>: <cid> }, txHash }` |
| `{ commits: [{ repo, records, pin? }, ...] }` | Up to 50 repos, one commit each, all in **one transaction** (through Multicall3), all or none | `{ publisher, txHash, commits: [{ repo, cids, txHash }] }` |

**Deleting** is a commit too. `deletes: [id, …]` takes those records out of the repo; `replace: true` takes out everything
the commit doesn't put (alone, it empties the repo). Either goes beside `records` or in their place, in the second and
third shapes (per commit in `commits`), and the result's commit carries `deleted: [id, …]`: the ids the repo held. A
commit that would delete nothing is a 404. A delete takes a record out of the repo's state and out of every index;
earlier commits stay on IPFS and the chain.

A repo in the app's config may be a prefix: any name ending in `*`. For example, with `lb-*` the app publishes to any repo starting with `lb-`, and a grant for `lb-*` covers them all. The prefix is the app's choice; `lb-` is only an example. That's for apps that make repos as they go, one per stream or per user. Each commit counts once against `Config.publishPerDay`, and each signs once against the grant's daily cap.

**Security:** grant

**Request body:** [`PublishRequest`](#publishrequest)

```jsonc
{
  "repo": "internet-slop-warehouse",
  "record": {
    "id": "cubes",
    "type": "game",
    "payload": {
      "title": "Cubes",
      "parent": { "id": "cube" },
      "uses": [{ "publisher": "0xabc…", "id": "orbit" }]
    }
  },
  "file": { "json": { "html": "<!doctype html>…" } },
  "pin": ["parent", "uses"]
}
```

**Responses**

| Status | Body | Description |
|---|---|---|
| `200` | [`PublishResult`](#publishresult) | Published and read back |
| `400` | [`Error`](#error) | Malformed body, `type` not in `Config.types`, file over 5 MB, or a pinned record that doesn't exist |
| `401` | [`Error`](#error) | No bearer, or fangorn.network doesn't recognize it |
| `403` | [`Error`](#error) | The grant doesn't cover `repo`, or the app doesn't follow the bearer's `repo` |
| `404` | [`Error`](#error) | Publishing is off (`Config.publishPerDay` unset), or `repo` isn't one of the app's |
| `422` | [`Error`](#error) | The app's checks refused the record (a schema, or a rule: `error` names the rule's CID): `error` says why. Doesn't count against the quota |
| `429` | [`Error`](#error) | Today's `Config.publishPerDay` is used up |
| `502` | [`Error`](#error) | Storage, signing or the chain failed. Safe to retry |

```json
{
  "publisher": "0x1234…",
  "repo": "internet-slop-warehouse",
  "id": "cubes",
  "type": "game",
  "cid": "bafy…",
  "src": "bafk…",
  "txHash": "0x…"
}
```

---

### `POST /mcp`

MCP over streamable HTTP, stateless: one JSON-RPC 2.0 message per POST, answered with one JSON body. Add it to a client with `claude mcp add --transport http <name> <base>/mcp`.

**Security:** grant, optional; only the `publish` tool needs it

**Request body:** one JSON-RPC message (a batch array is refused)

**Responses**

| Status | Body | Description |
|---|---|---|
| `200` | JSON-RPC response | The answer to a request. A tool's failure is a result with `isError: true` and its message as text, not a JSON-RPC error |
| `202` | empty | A notification (no `id`) |
| `400` | JSON-RPC error | Not JSON (`-32700`), or a batch (`-32600`) |
| `405` | text | Not a POST |

**Methods**

| Method | Result |
|---|---|
| `initialize` | `serverInfo.name` = `Config.name`, `instructions` = `Config.instructions` with `{gateway}` filled in, `capabilities.tools` |
| `ping` | `{}` |
| `tools/list` | the tools below |
| `tools/call` | a tool's result, as JSON text content |
| anything else | JSON-RPC error `-32601` |

#### Tool `search`

Records ranked by relevance, as [`GET /search`](#get-search), grouped by publisher and repo (the group holding the best hit first), each hit `{ id, type?, score, payload }`: the payload whole while it's at most 2,000 characters of JSON and the search has sent at most 16,000 in all, else `{ id, type?, score, text, more: true }`, where `text` is the payload's own `text` (else its `title`, `name` or `description`, else the payload as JSON) cut to 300 characters: `get` it (with `ids` for several). Whole payloads by default because each `get` after a search costs an agent a round trip, which measured more than the bytes saved; the budget keeps a search of big records small. `score` is rounded to 3 places. When `Config.types` is set, `type` is an enum of its keys and the description lists what each one is.

| Argument | Type | Required | Description |
|---|---|---|---|
| `query` | string | yes | What to look for, in your own words |
| `type` | string | no | Only rows of this type |
| `k` | integer | no | How many results, 1–50, default `10` |
| `mode` | string | no | `hybrid` (default), `semantic`, or `lexical` |
| `keywords` | string | no | Focused words for the lexical ranking. Defaults to `query` |

**Result:** `{ publisher: string, repo: string, hits: ({ id: string, type?: string, score: number, payload: object } | { id: string, type?: string, score: number, text: string, more: true })[] }[]`

#### Tool `gist`

What the index holds, at a glance: [`GET /centroids.json`](#get-centroidsjson) without the `centroid` vectors. An error before the first gist is made. Always free, like the route: `POST /mcp` or `POST /mcp/gist` in `Config.x402` doesn't charge it. An app tool named `gist` replaces it and is priced as the app says.

**Arguments:** none

**Result:** [`Gist`](#gist)

#### Tool `repos`

Every indexed repo.

**Arguments:** none

**Result:** `{ publisher: string, repo: string, records: integer }[]`

#### Tool `get`

One record's current version, read live from Fangorn, so it can be newer than the index. Where the app checks records (schemas or rules in `Config`), a version it hasn't checked yet, or refused, is an error.

| Argument | Type | Required | Description |
|---|---|---|---|
| `publisher` | string | yes | The publisher's 0x address |
| `repo` | string | yes | |
| `id` | string | one of `id`, `ids` | |
| `ids` | string[] | one of `id`, `ids` | Up to 20 ids of this repo, read at once |

**Result:** [`Record`](#record); with `ids`, one per id, in order, where one that can't be read is `{ id, error }`

#### Tool `publish`

As [`POST /publish`](#post-publish), through the same code path, quota and checks. Without a bearer, the error says to open the `connect` URL.

| Argument | Type | Required | Description |
|---|---|---|---|
| `repo` | string | no | As in [`PublishRequest`](#publishrequest) |
| `record` | object | yes | |
| `file` | [`File`](#file) | no | |
| `pin` | string[] | no | |

**Result:** [`PublishResult`](#publishresult)

---

## Schemas

### Config

The Worker's `CONFIG` var. In the ops repo, one `apps.json` entry per app, with `name` defaulting to the entry's key. "The app's repos" means the repo names that `follow` or `repos` cover.

| Field | Type | Required | Description |
|---|---|---|---|
| `network` | string | no | A `SupportedNetworks` key. Default `baseSepolia` |
| `follow` | string[] | one of `follow`, `repos` | `publisher/repo` patterns to follow |
| `repos` | string[] | one of `follow`, `repos` | Repo names, followed across every publisher |
| `publishers` | string[] | no | With `repos`: only these 0x addresses |
| `publishView` | string | no | Repo the view is published to on each new root |
| `publishPerDay` | integer | no | Commits per UTC day the app pays gas for, across all publishers. Unset: publishing is off |
| `grantPerDay` | integer | no | The daily signature cap the connect link asks each person to approve (fangorn.network's default: 100, up to 10,000) |
| `name` | string | no | Shown to agents and on the connect page |
| `instructions` | string | no | Told to agents at MCP `initialize`. `{gateway}` is replaced with the network's IPFS gateway |
| `index` | string | no | `"repos"`: index repos, not records: one row per repo (head and agent card). A repo whose card names an MCP server with a `gist` tool (its `mcp` extension param, an ERC-8004 `MCP` service, or an A2A additional interface with transport `MCP`) is also listed by what that app holds: two minutes after a move of the repo's head the index asks for the gist (8 s timeout, at most 1 MiB read, 200k-character cap), and again 2, 4, 8 … minutes apart, 8 asks in all, while the app still answers with the gist it had or with none. It keeps the clusters' sizes, terms, types and exemplar labels, and matches `find` against them. A card that names another server, or none, drops the gist. `find` rows then carry `records` and `holds`, and `repo` carries `gist`. MCP tools become `find`, `repo`, `read` (with an id, the record; without, a page of `{ id, type?, text }` lines, 20 from `offset` by default, `limit` up to 100, and `next` while there are more), plus `tools` (leaving out tools that write, `publish` or any with `readOnlyHint: false`, which a forwarded call can't use, and naming them in `omitted`) and `call`, which forward to the MCP server a repo's card names (https only, no caller credentials, one hop, 25 s timeout, 60k-character cap), and `GET /repos?q=&publisher=&k=` returns `{ stitch, repos }`. With `follow: ["*"]`, Fangorn's registry. Don't combine with `publishView` and `"*"` (each publish moves the root again) |
| `types` | object | no | `{ "<type>": "<what a record of this type is>" }`, or `{ "<type>": { "description", "schema"?, "rules"? } }`: that type's own checks, run after the base `schema` and `rules`. Documents `type` in `search` and `publish`; when set, `publish` refuses any other type, and so does the index when the app has any checks |
| `schema` | object \| string | no | The base: a JSON Schema (2020-12) every payload must match, whatever its type, inline or as its CID (inlined at deploy). A type's `schema` takes the same forms |
| `rules` | rule \| rule[] | no | The base checks, run on every record. A rule is `{ "check": "<publisher>/<repo>/<id>", "with": { …params } }`, or a bundle's CID. A type's `rules` take the same form and run after these. See [Checks](#checks) |
| `x402` | object | no | Prices: `{ payTo, network?, facilitator?, routes }`. `routes` maps `"METHOD /path"` to a price (`"$0.01"`) or `{ price, description?, payTo?, network? }`. `network` is CAIP-2 (default: `network`'s chain, e.g. `eip155:84532`); `facilitator` defaults to `https://x402.org/facilitator`. See [Payment](#payment) |
| `private` | boolean | no | Pool only. Records published through the app are sealed with the SDK's paid-field scheme (a random key per publisher/repo, held by the app; each record's key derived from it) before they reach storage or the chain, indexed decrypted, and served only to the app's owner (set by `x-westmarch-owner` when it's made; a private app without one is refused): every route but `/api.json` and `/publish` needs the owner's own Fangorn token with the `me` scope (`Authorization: Bearer fgn_g_…`; a token listing no scopes has all; app grants aren't taken), else `401`/`403`. MCP `get` returns the record and its file decrypted (a sealed file has no usable gateway url). It may follow other publishers, who then publish into it: their records are sealed with the app's keys and read by its owner (the basis for selling them). It holds keys only for the repos it follows. A removed app's keys are kept for its owner to make it again, and dropped when anyone else takes the name. Not with `publishView` or `x402` (yet). The app's texts stay out of the pool's shared embedding cache |

### Checks

For apps that follow publishers they don't know. A record's type is its publisher's claim, so it only picks which checks run. Each record must pass, in order, and the first refusal is the verdict:

1. its `type` is one of `Config.types` (when set);
2. `Config.schema`, then its type's `schema`;
3. `Config.rules`, then its type's `rules`, in order.

A rule names a check: `{ "check": "<publisher>/<repo>/<id>", "with": { …params } }`. The check is a record of type `check`, published like any other: its `payload.src` is its bundle, and its `payload.params` is the JSON Schema `with` must match (checked at deploy). At deploy each rule resolves to `{ check, record, src, with }`, the check record's CID and its bundle's, and that resolved config is what `/api.json` serves: the app's lockfile, saying exactly which checks run, at which version. A rule can also be a bundle's CID, bare.

A bundle is JSON: `{ js }`, or `{ mainModule, modules }` where a module is a `.js` string, `{ js }`, `{ cjs }`, `{ text }`, `{ json }`, or `{ wasm }` / `{ data }` as base64. Its main module exports `validate(record, { publisher, repo, file, params }) → true | "reason"`. `record` is `{ id, type, cid, payload }`, `file` is the bytes at `payload.src` (up to 25 MB), and `params` is the rule's `with`. Anything but `true`, or a throw, refuses the record, and the reason is prefixed with the check's name. At deploy, every check goes into one Worker, `<name>-validator`, with no bindings, no secrets and no route, which the app calls over a service binding. Keep a check to the record and its file (no fetches), so anyone can rerun the checks over the stitch and get the same verdicts. A check whose record lists `needs` (capabilities) is refused at deploy for now.

The checks run on every `publish`, before any gas, and on every record the index takes in. The index serves only records that passed (`search`, `get`, the view), and the view lists the rest under `refused`. Changing a type's checks rechecks only that type's records; changing the base rechecks all of them.

### Manifest

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | `Config.name` |
| `network` | string | yes | |
| `gateway` | string | yes | IPFS gateway base URL: files are at `<gateway>/ipfs/<src>` |
| `repos` | string[] | yes | The app's repos |
| `types` | object | yes | `Config.types`, or `{}`, schemas included: what `publish` and the index accept |
| `schema` | object \| null | yes | `Config.schema`, inlined: what every payload must match |
| `rules` | rule[] | yes | `Config.rules`, resolved: `{ check, record, src, with }` each. Anyone can fetch them and rerun them over the stitch |
| `publish` | boolean | yes | Whether publishing is on |
| `mcp` | string | yes | This deployment's MCP URL |
| `x402` | object | when `Config.x402` | `{ facilitator, routes }`: each priced route, `"METHOD /path"` → `{ price, network, payTo, description? }` |
| `connect` | string | when `publish` | fangorn.network's connect page for this app. It names the API's own origin as the app, never a UI's, so a grant matches the API that uses it |

### View

| Field | Type | Required | Description |
|---|---|---|---|
| `root` | string | yes | The stitch's root |
| `stitch` | string | yes | CID of the stitch the rows were built from; checkable with `verifyStitch` |
| `gateway` | string | yes | IPFS gateway base URL |
| `records` | [`Row`](#row)`[]` | yes | Every indexed record (with schemas or rules in `Config`: every one that passed them) |
| `refused` | `{ publisher, repo, id, cid, reason }[]` | with schemas or rules | The records the app's checks refused, and why. Records not yet checked are in neither list |

### Gist

| Field | Type | Required | Description |
|---|---|---|---|
| `root` | string | yes | The stitch's root it was made from |
| `computed` | string | yes | When, ISO 8601 |
| `records` | integer | yes | How many records it covers: every served record with a vector |
| `k` | integer | yes | How many clusters: √(records/2), from 1 to 24 |
| `clusters` | [`Cluster`](#cluster)`[]` | yes | Biggest first |

### Cluster

| Field | Type | Required | Description |
|---|---|---|---|
| `id` | integer | yes | Its place in `clusters`; not stable across gists |
| `size` | integer | yes | Records nearest this centre |
| `share` | number | yes | `size / records`, to 3 places |
| `cohesion` | number | yes | Mean cosine of its records to the centre, 0–1: how alike they are |
| `terms` | string[] | yes | Up to 8 words that set it apart (c-TF-IDF over the payloads' values, from a sample of up to 5,000 records). A cluster with few records in the sample (under about records/5,000) can have none |
| `types` | object | yes | Record type → count, the 5 most common |
| `exemplars` | `{ publisher, repo, id, type, label, score }[]` | yes | The 3 records nearest the centre. `label` is the payload's `name`, `title` or `label`, else its first value; `score` the cosine |
| `centroid` | string | in `/centroids.json` | The centre, base64 of 256 int8s (×127, unit length): the vector space of the index's EmbeddingGemma-300m vectors, truncated to 256 dims |

### Row

A record as indexed.

| Field | Type | Required | Description |
|---|---|---|---|
| `publisher` | string | yes | Lowercase 0x address |
| `repo` | string | yes | |
| `id` | string | yes | |
| `cid` | string | yes | The version indexed |
| `type` | string | yes | |
| `payload` | object | yes | The record's data. `src` and `mime` describe its file, if it has one |

### Hit

[`Row`](#row), plus:

| Field | Type | Required | Description |
|---|---|---|---|
| `score` | number | yes | Similarity to the query, higher is closer |

### Record

[`Row`](#row) read live from Fangorn, plus:

| Field | Type | Required | Description |
|---|---|---|---|
| `url` | string | when `payload.src` | `<gateway>/ipfs/<src>` |
| `file` | any | no | The file, parsed, when it's JSON (no `payload.mime`, or `application/json`) and at most 5 MB |

### Reference

A pointer to another record, resolved by `pin`.

| Field | Type | Required | Description |
|---|---|---|---|
| `publisher` | string | no | 0x address. Default: the bearer |
| `repo` | string | no | Default: the repo being published to |
| `id` | string | yes | |

### PinnedReference

A record at one version.

| Field | Type | Required | Description |
|---|---|---|---|
| `publisher` | string | yes | Lowercase 0x address |
| `repo` | string | yes | |
| `id` | string | yes | |
| `cid` | string | yes | The version that was current when it was pinned |
| `type` | string | yes | |

### File

One of:

| Variant | Fields | Stored as |
|---|---|---|
| JSON | `json`: any | JSON, without `mime` |
| Bytes | `base64`: string, `mime`: string | The decoded bytes; `mime` is set as `payload.mime` |

At most 5 MB decoded. Its CID is set as `payload.src`, overwriting any given one.

### PublishRequest

| Field | Type | Required | Description |
|---|---|---|---|
| `repo` | string | when the app has more than one repo, or a prefix | One of the app's repos, or a repo matching one of its prefixes (names ending in `*`, e.g. `lb-*`) |
| `record.id` | string | yes | Publishing an existing `id` replaces it |
| `record.type` | string | yes | One of `Config.types`' keys, when set |
| `record.payload` | object | no | |
| `file` | [`File`](#file) | no | Uploaded first |
| `pin` | string[] | no | Top-level payload keys whose values are [`Reference`](#reference)s, or arrays of them. Each is replaced by the [`PinnedReference`](#pinnedreference) to that record's current version |

### PublishResult

| Field | Type | Required | Description |
|---|---|---|---|
| `publisher` | string | yes | The bearer's address, lowercase |
| `repo` | string | yes | |
| `id` | string | yes | |
| `type` | string | yes | |
| `cid` | string | yes | The record's new version |
| `src` | string | when a `file` was sent | The file's CID |
| `txHash` | string | yes | The relayed transaction |

### Error

| Field | Type | Required | Description |
|---|---|---|---|
| `error` | string | yes | What went wrong, for a person to read |

---

## The pool

[src/pool/index.js](../src/pool/index.js) runs many apps in one Worker. Each app serves the API above, at `https://<name>.<POOL_ZONE>` or `https://<pool>/apps/<name>`. The pool Worker adds its own admin API, below. It isn't part of an app's API, so it isn't in [openapi.yaml](openapi.yaml).

| Method | Path | Summary |
|---|---|---|
| `GET` | `/_pool/apps` | Every app, as a [`Fleet`](#fleet) |
| `PUT` | `/_pool/apps/<name>` | Create or update the app from a [`Config`](#config) body → its [`AppStatus`](#appstatus). A new app gets a gas wallet, its first run now, and its hostname |
| `GET` | `/_pool/apps/<name>` | Its [`AppStatus`](#appstatus) |
| `POST` | `/_pool/apps/<name>/pause` | Stop its runs; it keeps serving what it has → its [`AppStatus`](#appstatus) |
| `POST` | `/_pool/apps/<name>/resume` | Run again now, from its saved stitch → its [`AppStatus`](#appstatus) |
| `POST` | `/_pool/apps/<name>/run` | Run now unless paused (after a publish, so it's indexed in seconds) → its [`AppStatus`](#appstatus) |
| `DELETE` | `/_pool/apps/<name>` | Remove it: hostname, runs, index and gas key → `{ "removed": "<name>" }`. Drain its wallet first |
| `PUT` | `/_pool/dedicated/<name>` | List a Worker of its own here: `{ url, follow \| repos, publishers?, network?, publishPerDay?, owner? }`. The pool doesn't run it; routes find it |
| `GET`, `DELETE` | `/_pool/dedicated/<name>` | Its entry, or remove it |
| `GET` | `/_pool/routes?publisher=0x…&repo=<name>` | `{ routes: [{ name, runtime, url, path?, network, publishPerDay, owner }] }`: the apps, pooled or dedicated and not paused, that follow that publisher's repo and publish |

- **Auth.** Every `/_pool` route takes `Authorization: Bearer <ADMIN_TOKEN>`, else `401`.
- **Client.** `apps()` in [src/node/apps.js](../src/node/apps.js) (`@fangorn-network/westmarch/control`) calls `/_pool/apps*` and `/_pool/routes`, and `app(name, path, init)` reaches `/apps/<name>/…`; `westmarch apps --api https://<pool>/_pool` from a terminal.
- **Owners.** With `x-westmarch-owner: 0x…` as well (a front end acting for a person), `/_pool/apps` is only that owner's: the list is theirs, a new app becomes theirs, and any other app is `404`. `APPS_PER_OWNER` (default 3) caps how many they have (`409` past it). Without the header, an operator sees and changes every app, and an update keeps an app's owner.
- **Hostnames.** `PUT …?hostname=none` makes none: the app is reached only by path (through a front end).
- **Names.** Lowercase letters, digits and dashes, up to 58, and not reserved (`pool`, `www`, `registry`, …). Else `400`.
- **Config.** A [`Config`](#config), minus `rules` and `index`, which the pool doesn't run. `private` is the pool's alone. Removing an app keeps a private app's repo keys, so the same app made again still reads what it sealed. `x402` is checked (every route needs a price, a `payTo` and a network). Schemas must be inline JSON Schema. Following `*` is the registry's job. A config the pool won't take is a `400` saying why. `name` defaults to the app's name.
- **Errors.** An unknown app is `404`. Every error body is an [`Error`](#error).
- **Path routing.** An app reached by path is told its public base in the `x-westmarch-origin` header, so its [`Manifest`](#manifest) URLs carry the path. The pool sets that header itself and drops any a client sends.

### AppStatus

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | The app's name in the pool |
| `config` | [`Config`](#config) | yes | As the pool holds it |
| `wallet` | string | yes | The app's gas wallet. Fund it if the app publishes (`publishView`, `publishPerDay`) |
| `hostname` | string \| null | yes | Its Custom Domain, or null when it's served by path only |
| `hostnameError` | string | after a `PUT`, when making the hostname failed | Why: for example, another Worker serves that name |
| `paused` | boolean | yes | Whether its runs are stopped |
| `nextRun` | string \| null | yes | When its next run is due (ISO 8601), or null while paused |
| `stitch` | object \| null | yes | `{ root, block, caughtUp }`: the saved stitch, the block it's folded up to, and whether it has caught up with the chain. Null before the first run |
| `records` | integer | yes | Records in its index |
| `embedded` | integer | yes | Records with a vector |
| `embedCache` | object \| null | yes | `{ hits, misses, written }` in the shared cache over its runs, or null without one. `misses` counts rows looked up, embedded or not yet |
| `lastRun` | string \| null | yes | When its last run ended (ISO 8601) |
| `lastError` | string \| null | yes | Why the last run failed, or null |
| `gas` | object \| null | yes | The last top-up: `{ funded: txHash }`, `{ ok: balance }`, `{ skipped }` or `{ error }`, with `at`. Null for an app that doesn't publish |
| `owner` | string \| null | yes | Its owner's address, or null for an operator's app |

### Fleet

| Field | Type | Required | Description |
|---|---|---|---|
| `apps` | object[] | yes | Each app's [`AppStatus`](#appstatus) without `config`, plus `created` (ISO 8601), `runtime` (`pool`) and `follow` (its patterns); and each listed Worker of its own: `{ name, runtime: "dedicated", url, owner, network, publishPerDay, … }` |
| `embedCache` | object \| null | for an operator | `{ n }`: vectors in the shared cache, or null without one |

---

## Not in this API

- **App-specific validation.** Rules beyond the above (a field's format, a file's contents agreeing with its labels) belong to the app's client side: its CLI, its agent skill, or its `instructions`. Schemas checked at `publish` may come once repos carry them.
- **Non-Fangorn endpoints.** Proxies, geocoding and the like are an app's own hosting.
- **An agent card per deployment.** The registry could list each deployment from its card, with `mcp` and `connect` taken from the manifest. Not yet.
