# Keys, sealing and tokens: an audit

Scope: everything that makes, holds, wraps, derives or checks a secret on the private-app path, as of 2026-12-02.

| Where | What |
|---|---|
| `@fangorn-network/sdk` 0.2.4 `src/crypto/{aes,paid,encryption,rand}.ts` | AES-GCM, paid fields (repo key → record key), X25519 sealing |
| westmarch `src/core/seal.js` | a private app's payload and file sealing, over the SDK |
| westmarch `src/pool/tenant.js`, `src/pool/app.js` | `MASTER_KEY`, wrapped gas keys and repo keys, owner and takeover |
| westmarch `src/indexer/index.js` (`privateGate`), `src/indexer/mcp.js` (`get`), `src/search/d1.js` | who reads a private app, what's decrypted and where it's kept |
| websites `fangorn/worker/{grants,gateway,index}.js` | Fangorn tokens, derived grants, `/api/grant`, `/api/sign`, local and sandbox modes |

Severity: **High**, fix before anything is sold through it. **Medium**, fix in this round. **Low**, hygiene or
documentation.

## What's sound

- **Primitives and libraries.** AES-256-GCM from `@noble/ciphers` (audited, constant-time), HKDF-SHA256 and X25519 from
  `@noble/hashes` / `@noble/curves`, randomness from WebCrypto `getRandomValues`. No hand-written primitive.
  The pool's wraps use WebCrypto AES-GCM, also fine.
- **Key hierarchy.** One random 256-bit repo key per (publisher, repo); each record's key is
  `HKDF(kRepo, stmt ‖ keccak(id) ‖ "fangorn:record-key")`, so releasing one record's key doesn't release the repo's.
  HKDF with no salt is fine here: the input key is uniformly random (RFC 5869 §3.1).
- **Binding.** Each field's associated data is `stmt ‖ keccak(id) ‖ field`, and `stmt` names chain, registry,
  publisher, repo and generation. A ciphertext moved to another record, field, repo or chain fails to open
  (`seal.test.js` checks this).
- **Nonces.** 96-bit random per encryption, under a per-record key. Re-publishing an id reuses that record's key with
  a new nonce. That's far below the 2³² messages-per-key limit for random GCM nonces.
- **X25519.** `unseal` refuses non-canonical ephemeral keys, so one sealed blob has only one valid encoding.
- **Checked before sealed.** `/publish` runs the app's checks on the plaintext, then seals, and only ciphertext reaches
  IPFS and the chain.
- **Takeover.** Removing an app keeps its wrapped repo keys and who owned them. Another owner taking the name gets
  them deleted (`app.js` `configure`).
- **Shared caches.** A private app's texts stay out of the pool's shared embedding cache.
- **Tokens at rest.** Fangorn tokens are 192 random bits and stored as SHA-256 hashes. A fast hash is right for
  high-entropy tokens; a slow one is for passwords. The pool's admin token is compared with `timingSafeEqual`.
- **Interop.** `seal.test.js` opens a sealed payload with the SDK's record-key path. That's what a key server or a TEE
  will do, so moving the key out of the pool doesn't need re-encrypting anything.

## Findings

### H1. One bearer token reads everything of yours, wherever you paste it (High)

A `fgn_g_` token is a bearer credential with no audience. A private app accepts it by asking `/api/grant` whose it is.
The site tells people to give that same token to agents. Anything that sees the token can replay it to the
personal app (read all of `me`) and to `/api/publish` (publish as them). That includes a dedicated, third-party app
Worker someone adds as an MCP server, and any logging proxy in between. The `data` preset narrows *what* the token
does, not *who* can use it.

Fix: tokens get an **audience**, and every place that takes one checks it is in it:
- The site's own routes (`/api/me`, `/api/publish`, `/mcp`) take only tokens whose audience includes `site`.
- `/api/grant?aud=<audience>` answers only for a token whose audience includes it. A private app asks with its own
  (`pool:<name>`, or a dedicated app's origin), and refuses a token that isn't for it.
- The presets (your data, full agent) are for `site` and the person's personal app. A token for any other app is
  made for that app alone, so what an app is handed can't read `me` or publish as the person through the site.
- Tokens made before audiences have none recorded and keep working everywhere until replaced. The account page says
  to replace them.

What this doesn't fix: a token for the personal app, pasted into a stranger's MCP config, is still good at the personal
app. That's the nature of a bearer token. The defences there are named tokens you can revoke one at a time, copy that
says where a token goes, and, for markets, buyers paying from a wallet (x402) so no token is involved.

### H2. Wrapped keys aren't bound to their slot, and one key wraps everything (Medium)

`MASTER_KEY` encrypts every app's gas key and every repo key, with AES-GCM, a random IV, and **no associated data**.
Anyone who can write a Durable Object's storage could move a wrapped repo key from one app or slot into another, and
it would open there. Also, there's no version on the format, so `MASTER_KEY` can't be rotated (the code notes this).

Fix (`src/core/wrap.js`):
- A per-app key-encryption key: `HKDF(MASTER_KEY, salt "westmarch:kek:v1", info <app name>)`.
- Associated data naming the purpose and the slot: `westmarch:wrap:v1 ‖ purpose ‖ app ‖ slot`.
- A versioned format, `v1.<iv>.<ct>`. Legacy (unversioned) values are read as before and re-wrapped on first read.

Storage write access is close to full pool compromise, so this is defence in depth. But it's what makes rotation
possible.

### H3. Record ids and file names are public (Medium)

Sealing covers payloads and files. The record id, type, size and timing are on chain. The site uses a file's **name**
as its record id (`recordId(title)`), so uploading `divorce-filing-2026.pdf` to `me` publishes that name.
`PRIVATE_APPS.md` says metadata is public, but the site's flow leaks it anyway.

Fix: the site gives private uploads random ids and keeps the name inside the sealed payload (`title`). Generic option
for later: the app maps ids through `HMAC(kRepo, id)`, so publishers can keep meaningful ids.

### H4. Decryption failures are silent (Medium)

`sealer.open` returns the sealed payload on any error: no key, wrong record, and a failed authentication tag all
look the same. That's right for the index, which shouldn't stop on one bad record. But a tag failure on a record this
app sealed means tampering or a bug, and nothing reports it.

Fix: `open` tells "no key" apart from "has a key, didn't authenticate". The second is counted in the app's meta and
logged with publisher, repo and id.

### H5. Decrypted data is kept in plaintext in the index (Medium, documented trust)

A private app's D1/SQLite rows hold the opened payload, its full-text index and its embedding. The embedding is made
by Workers AI. That's inside the trust model (the pool is trusted), and Cloudflare encrypts storage at rest. But it's
the part a TEE doesn't fix by moving keys alone: the index and the embedding model would have to move too. Written
into `SEALED_MARKETS.md` §TEE.

### H6. No file download route (Medium, functional)

The only way to get a sealed file is MCP `get`, which returns it as base64 inline up to 5 MB. There's no
`GET /file/…` returning the decrypted bytes. So the website can't show or download a file, and agents can't fetch
one with a plain HTTP client.

### L1. Revocation lags by up to a minute (Low, documented)

`privateGate` caches whose a token is for 60 s per isolate. Documented. Keep it, and say so on the token screen.

### L2. Local and sandbox modes trust the request's hostname (Low)

`LOCAL_MOCKS` and `SANDBOX_KEYS` turn on only outside production and only for requests to `localhost`. On Cloudflare,
`req.url` comes from the route that matched, so a deployed Worker can't be reached as `localhost`. Still, a deployed
staging Worker with either variable set is a mistake waiting to happen. `/api/health` should report them, and the
environment's verify step should fail if either is set on a deployed Worker.

### L3. Dependency hygiene (Low)

- The SDK depends on `@noble/curves` 1.x (built on `@noble/hashes` 1.x) and on `@noble/hashes` 2.x directly: two copies
  of the hash library. Align the majors.
- `@noble/curves` appears in both `dependencies` and `devDependencies`.
- Releases of the SDK and westmarch should be published with npm provenance, so what's installed can be traced to a
  commit.

### L4. The sandbox chain test fails without a running chain (Low, test hygiene)

`src/core/multicall.test.js` runs when `sandbox.json` exists and times out when no chain answers. It should skip
unless the sandbox's RPC answers, not just when the file is present.

## Status (2026-12-02)

| | |
|---|---|
| H1 | Done: tokens carry `aud`; the site's routes take only `site`; `/api/grant?aud=` (websites `worker/grants.js` `grantView`); `src/indexer/private.js` asks with `pool:<name>` and checks `aud` itself too. Named tokens, revoked one at a time, fail closed when unlisted. **Deploy the pool before the site**: an older pool asks without `aud`, and tokens with an audience then don't read. |
| H2 | Done: `src/core/wrap.js`, used for gas keys and repo keys; legacy values re-wrapped on read |
| H3 | Partly: the site's MCP `publish` tells agents to use opaque ids in `me`. The upload form's random ids come with the account page rework |
| H4 | Done: `sealer(keyFor, { onFailure })`; the pool counts `openFailures` and keeps `lastOpenFailure` in an app's status |
| H5 | Documented (`SEALED_MARKETS.md` §TEE) |
| H6 | Done: `GET /records/…`, `GET /file/…` (`src/indexer/reads.js`), and MCP `get` reads through the same `liveRecord` |
| L1 | Documented |
| L2 | Open |
| L3 | Open: next SDK release |
| L4 | Done: skipped unless the sandbox's RPC answers |

## Order

H2, H4 and H6 are westmarch changes with no outside effects: first. H1 and H3 change the site and the token format:
second. L2 and L4 go with them. L3 goes with the next SDK release.
