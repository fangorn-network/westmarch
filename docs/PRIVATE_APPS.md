# Private apps: the scheme

A private app seals all data that gets published through it, indexes the plaintext, and serves it only to its owner. This is, more or less, exactly how an application/platform operates today. This is a precursor for paid apps: publishers publish "into" an app, and its owner reads and sells what they publish.

## Notation

| | |
|---|---|
| $\mathsf{AE} = (\mathsf{Enc}, \mathsf{Dec})$ | AES-256-GCM: $\mathsf{Enc}_k(m; n, \mathit{ad})$, nonce $n \leftarrow \{0,1\}^{96}$ |
| $H$, $\mathsf{KDF}$ | keccak256; HKDF-SHA256 |
| $\mathit{mk} \leftarrow \{0,1\}^{256}$ | the pool's master key (a Worker secret) |
| $A = (o, F)$ | an app: owner $o$ (an address) and follow set $F \subseteq \mathcal{P} \times \mathcal{R}$ |
| $(p, r, i)$ | publisher, repo, record id |
| $\chi, \rho$ | chain id; SettlementRegistry address ($0$ when there's none), fixed per key at creation |

## Algorithms

**RepoKey**$(A, p, r)$, on the first publish into $(p, r)$. Refuse if $(p, r) \notin F$.
$$k_{p,r} \leftarrow \{0,1\}^{256}, \qquad \sigma_{p,r} = (\chi, \rho, p, H(r), 0), \qquad \mathit{st}_{p,r} = H(\texttt{"fangorn:pay:v1"} \,\|\, \sigma_{p,r})$$
Store $w_{p,r} = \mathsf{Enc}_{\mathit{mk}}(k_{p,r})$ together with $(\chi, \rho)$ in $A$'s Durable Object. $k_{p,r}$ never leaves the pool.

**RecordKey**: $k_{p,r,i} = \mathsf{KDF}\big(k_{p,r},\ \mathit{st}_{p,r} \,\|\, H(i) \,\|\, \texttt{"fangorn:record-key"}\big)$. These are the SDK's paid fields
(`crypto/paid`), unchanged.

**Publish**$(\mathit{tok}, p, r, i, m, f?)$
1. $\mathit{tok}$ must resolve (at fangorn.network) to a grant for $p$ covering $r$, with $(p, r) \in F$. $\mathsf{Check}(m)$ runs on the plaintext.
2. $c = \mathsf{Enc}_{k_{p,r,i}}\big(m;\ n,\ \mathit{st} \,\|\, H(i) \,\|\, \texttt{"payload"}\big)$; a file: $c_f = \mathsf{Enc}_{k_{p,r,i}}(f;\ n', \ldots \,\|\, \texttt{"file"})$, uploaded as $c_f$.
3. The record $(i, \mathit{type}, \{\texttt{@sealed}: c\})$ is committed into $p$'s repo. $p$ signs the EIP-712 head update; the app relays it and pays the gas.

**Index**: for each changed $(p, r, i) \in F$: $m = \mathsf{Dec}_{k_{p,r,i}}(c)$, then full text and an embedding of $m$, kept in $A$'s storage only (never the shared embedding cache).

**Read**$(\mathit{tok}, q)$: serve only if $\mathit{tok}$ resolves to $(\mathit{addr}, \textsf{global}, S)$ with $\mathit{addr} = o$ and $\texttt{me} \in S$. App grants are refused, even $o$'s, because another app could replay them. Otherwise $\bot$.

**Paid read**: when $A$ has prices (`x402`), anyone else's request to a priced route is served, opened, once its x402 payment to $o$ verifies, and settled only if it answered. Routes without a price (the gist too) stay $\bot$; MCP `initialize` and `tools/list` are open. $o$ reads free.

**Remove / takeover**: removing $A$ keeps $\{w_{p,r}\}$ and $o$. If a new owner $o' \ne o$ takes the name, every $w_{p,r}$ is deleted.

## What is public

The chain and IPFS hold heads, CIDs, $(p, r, i, \mathit{type})$, sizes and timing, and $c$, $c_f$. Confidentiality covers
**content**, not metadata.

## Claims (informal)

- **Outsiders.** An adversary that sees everything public but not $\mathit{mk}$ or the storage of $A$ learns nothing of $m$
  beyond its length (IND-CPA of $\mathsf{AE}$ under keys it doesn't hold).
- **Binding.** $c$ opens only at $(p, r, i)$, because the associated data names it. A ciphertext copied into another record, repo or chain fails to open.
- **Integrity.** Records are signed by $p$ (head update); $\mathsf{AE}$ authenticates $c$.
- **Takeover.** A new owner of a removed app's name holds no $k_{p,r}$ of the old one.

## Trust model

The pool (Cloudflare and Fangorn's operator) holds $\mathit{mk}$ and every $w_{p,r}$, so it can decrypt everything. It
is **trusted**, not honest-but-curious. A publisher into someone else's app is protected against the world, not
against that app's owner. That is by design: the owner pays for their storage and gas, and sells reads.

## Limits

- **No rotation.** $\mathit{mk}$ can't change without re-wrapping every $w_{p,r}$, and $k_{p,r}$ can't change without re-encrypting.
- **No revocation.** A reader who has seen $m$ keeps it.
- **Grace period.** A revoked $\mathit{tok}$ still reads for up to a minute (a cache).

## Next: key release without the pool

Replace "the pool holds $k_{p,r}$" with a deposit to a key server or threshold committee $\mathsf{KS}$:
$$\mathit{sk}_{\mathsf{KS}} \leftarrow \mathbb{Z}_q,\quad \mathit{pk}_{\mathsf{KS}} = \mathit{sk}_{\mathsf{KS}} \cdot G,\qquad D_{p,r} = \mathsf{Seal}_{\mathit{pk}_{\mathsf{KS}}}(k_{p,r};\ \mathit{st}_{p,r})$$
(X25519 ECIES; the SDK's `makeDeposit`). $\mathsf{KS}$ releases $k_{p,r,i}$, sealed to a reader's ephemeral key, once
a condition on $\mathit{st}$ holds: ownership, a payment, or later a ZK witness. $c$ is unchanged, because $\sigma$
and the key derivation are already the SDK's. Only who holds $k_{p,r}$ moves.
