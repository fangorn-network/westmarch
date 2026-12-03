# Sealed markets

> **Status: deferred (2026-12-03).** Only phase 0 (hardening) is built; it serves private apps as they are. Phases 1–3
> (paid reads, curation, a skills marketplace) are on hold. The rest of this doc is the design for when they resume.

A sealed market is a private app (`PRIVATE_APPS.md`) that sells what's published through it. Sellers publish into it,
it checks each record on its plaintext, seals it, and lists it. Buyers pay the **seller** per record over x402, and
get the plaintext. The first one is a skills marketplace (`SKILLS.md` records). Nothing here is skill-specific except one
built-in check.

## Why the pool, and what it's trusted with

A marketplace that sells instructions to agents has to look at them: a skill can tell an agent to run commands, send
data somewhere, or read keys. So something must read the plaintext before it's listed. Today that's the pool, which
already holds every repo key. Later it's a TEE (§TEE). The pool is trusted with three things:

1. Confidentiality: it can read everything it seals.
2. Honest checks: it runs the checks it says it runs.
3. **Paying sellers.** It releases plaintext only after a payment **to the seller** has verified, and settles it only
   after delivering. The app's owner never handles the money and isn't trusted with it.

(3) is what changes from `PRIVATE_APPS.md`. There, the owner reads everything and is trusted to pay. Here, the owner
runs the marketplace but holds neither the keys nor the money. The only party trusted is the pool operator, which is
the party a TEE replaces.

## Config

```js
{
  name: "skills", follow: ["*/skills"], publishPerDay: 500,
  private: true,
  market: {
    public: ["skill", "title", "description", "tags", "version", "license", "price"],  // left in the clear: the listing
    price: { default: "$1.00", min: "$0.10", max: "$100" },  // a record's payload.price, within bounds; else default
    curators: ["0xCurator…"],                               // optional: served only once one of them approved its version
    checks: ["skill-bundle"],                               // optional: built-in checks (§Checks)
  },
}
```

- `market` needs `private: true` and excludes `x402` (the market prices its own routes) and `publishView`.
- `public` keys stay in the record in the clear, next to `@sealed`. Everything else is sealed. `price`, if listed, must
  be public.
- Prices are USDC on the app's chain, as x402 takes them.

## Records on chain

```js
{ id: "dev-intel", type: "skill",
  payload: { skill: "dev-intel", title: "…", description: "…", price: "$2",     // public
             "@sealed": "<base64 nonce‖AES-GCM>", gadget: "field-v1" } }          // the rest, and the file is sealed too
```

The public keys are signed by the seller with the rest of the commit. Only the sealed part is under AES-GCM. Opening
merges the two, and a sealed key never overrides a public one.

## Who reads what

One pure function, `src/core/access.js`: `(app, record, caller) → "full" | "listing" | "none"`.

| Caller | Proven by | Gets |
|---|---|---|
| Anyone | nothing | the listing: public keys, publisher, repo, id, cid, price, verdict |
| The seller | their own Fangorn token (`me` scope) whose address is the record's publisher | full, for their own records |
| A curator | their own Fangorn token, address in `curators` | full, for any record, to judge it |
| A buyer | an x402 payment for this record, to its seller, at its price | full, in that response |
| The owner | their own Fangorn token | the listing and every verdict, no plaintext of others' records unless they buy them |

A plain private app (no `market`) keeps today's rule: the owner gets full, nobody else gets anything.

## Routes

| Route | Free for | Else |
|---|---|---|
| `GET /search?q=` and MCP `search` | everyone | results are listings only |
| `GET /records/<publisher>/<repo>/<id>` and MCP `get` | seller, curator | x402: the record's price, to its publisher |
| `GET /file/<publisher>/<repo>/<id>` | seller, curator | x402, as above. The decrypted bytes, with their `content-type` |

A plain private app serves the same three routes to its owner, with no payment. That's how the website shows and
downloads a person's own files (audit H6).

Payment uses x402 v2 `DynamicPrice` and `DynamicPayTo`: both are read from the record being asked for. Settlement
happens only after a 2xx, as `paywall.js` already does, so a buyer is never charged for a failed read.

**Indexing a market.** The index embeds and full-text-indexes the **public keys only**. Ranking over sealed content
would let someone learn what's inside a record from which queries find it. Checks still run on the full plaintext.

## Checks and curation

At publish, on the plaintext, before sealing, and in this order:

1. The app's schemas (as today).
2. Built-in checks named in `market.checks`. The pool can't run an app's own check code, so these are a small library
   in westmarch, versioned by name. The first, `skill-bundle`, checks a `SKILLS.md` file `{ md, files }`:
   - **Refused:** frontmatter `name` ≠ `payload.skill`; absolute or `..` paths; non-text files; over size limits;
     bidi or invisible Unicode controls (Trojan Source).
   - **Flagged** (published, but a curator is told why): shell pipes to an interpreter (`curl … | sh`), reads of
     credential paths (`~/.ssh`, `.env`, cloud keys), long base64 blobs, and phrases that try to override an agent's
     instructions.
3. **Curators.** With `curators` set, a record is listed but **not sold** until a curator approves that exact version.
   A verdict is a record in the curator's `verdicts` repo:
   `{ id: <cid>, type: "verdict", payload: { publisher, repo, id, cid, verdict: "approve" | "refuse", reason? } }`.
   A new version needs a new verdict. The index follows curators' `verdicts` repos too.

A model reading skills for injection is phase 3. It's the step that conflicts with a TEE (§TEE).

## TEE

A TEE replaces "the pool holds `MASTER_KEY`". `kRepo` is deposited to an enclave (the SDK's `makeDeposit`), and the
enclave releases a record key on a verified payment. Ciphertexts don't change. What must move into the enclave as well:

- **Checks.** Rules move easily. A model judge either runs in the enclave (a small local model) or the model provider
  is trusted too. Phase 3 decides this.
- **The index.** A plain private app keeps a plaintext index of everything (audit H5). A market's index holds only
  public keys, so it can stay outside.

## Phases

0. **Hardening** (built) (`SECURITY_AUDIT.md` H2, H4, H6): `src/core/wrap.js`, `open` that reports tag failures, and
   `GET /file` and `GET /records` for a private app's owner.
1. **Market reads** (deferred): `market` config, public keys, `access.js`, a dynamic x402 paywall to the seller, and listing-only
   search.
2. **Curation** (deferred): `skill-bundle`, verdicts, and serve-after-approval.
3. **Later** (deferred): re-reads for past buyers (a signed request, checked against a stored entitlement), a model judge, the
   website's "start a marketplace" flow, and a skills marketplace seeded with our own skills.

Site work runs alongside phase 0: audience-bound tokens (H1), random ids for private uploads (H3), and `/api/me/*`
reading the personal app for the account page.

## Modules

| Module | Does | Tested by |
|---|---|---|
| `src/core/wrap.js` | per-app KEK, AD-bound, versioned wrap and unwrap, legacy read | `wrap.test.js` |
| `src/core/seal.js` | seal and open, with public keys and tag-failure reporting | `seal.test.js` |
| `src/core/access.js` | who reads what | `access.test.js` |
| `src/market/config.js` | checks `market` | `market.test.js` |
| `src/market/price.js` | a record's price and payee | `market.test.js` |
| `src/market/verdicts.js` | which versions curators approved | `verdicts.test.js` |
| `src/checks/skill.js` | the `skill-bundle` check | `skill.test.js` |
| `src/indexer/reads.js` | `GET /records`, `GET /file` | `reads.test.js`, and the pool's integration test |
