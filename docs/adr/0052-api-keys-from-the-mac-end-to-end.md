# ADR-0052: An API key travels from the Mac to one node end to end and post-quantum, and the hub only relays it

## In short

1. You add an API key in the Mac app: the provider, the node, the pool, the spending cap you choose, and your OK on the
   pool's terms and that the key is from your own account. You paste the key once.
2. The Mac seals the key to that node's own public key with a hybrid post-quantum key exchange (ML-KEM-768 plus X25519)
   and signs the sealed transfer twice, with ML-DSA-65 and with P-256, both keys held in the Mac's Secure Enclave.
3. The hub, the fleet and a door pass the sealed transfer on. None of them can read it, and none of them stores it.
4. The node takes the key only when both signatures come from a Mac it trusts, the transfer names that node, and it is
   new and not expired. It keeps the key encrypted to its own post-quantum key, never logs it, and answers with the
   key's last four characters.
5. The first time you add a key to a node, the sheet shows that node's key fingerprint and your Mac's. You trust
   your Mac on the node once with one command that shows the same fingerprint, and you confirm that the node's
   fingerprint matches what the node prints. A changed node key, or a Mac the node
   has not been told to trust, is refused until you confirm it.
6. Someone who takes over the hub can drop or delay a key. They cannot read it, and they cannot slip in a key of their
   own.

## Status and scope

- **Status:** Accepted, 2026-12-06. The owner chose to add API keys from the Mac through the hub and asked for it to be
  "as secure as possible and post quantum proof", then accepted this design with one change to decision 5: a node
  trusts a Mac only after a confirmation on the machine itself. Amended on the same day after the build's reviews:
  decisions 2, 5, 6, 7, 8 and 9 now say how the Mac checks the node's fingerprint, how a Mac introduces itself, which
  refusals keep a transfer once-only, where the post-quantum identity lives, and that signed trust and removal from
  another Mac come later.
- **Supersedes** ADR-0018 §8 for API keys only. ADR-0018 §8 kept every key on its machine, with only metadata on the
  fleet. Under this ADR an API key may cross the fleet, sealed end to end as below. Logins still sign in on their own
  machine (ADR-0039), and every other part of ADR-0018 stands.
- **Builds on** ADR-0037 (key pools: terms, own-account, budgets), ADR-0039 (sealed one-time codes, the passkey step-up
  within 5 minutes), ADR-0045 (rules live in the hub, not in the Mac app).
- **Out of scope:** reading a key back (never possible), moving a key between nodes (add it again), logins of any kind.

## Context

The owner wants an account overview with easy onboarding, API keys included. ADR-0018 §8 allowed keys only on their
machine. A first attempt (branch `accounts-usage-keys`, not merged) sealed each key with age to a recipient the hub
handed back. Its review found that a taken-over hub could hand back its own recipient and read every key; that the
fleet did not check the hub's signed approval for the new operations; that the node acknowledged the pool's terms and
the own-account rule for the owner (ADR-0037 D6, D7); that every key got a spending cap nobody chose; and that only
Anthropic keys could join a pool at all. A one-time sign-in code can take the recipient risk (ADR-0039); a long-lived
key cannot.

## Decisions

1. **End to end, from the Mac to one node.** The key exists in plain form only in the Mac app's memory while it is
   sent, and on the node. The hub, the fleet and a door carry only the sealed transfer, keep none of it, and write none
   of it to an audit, a log or a crash report.
2. **Each node has a key-transport key and the Mac pins it.** The node makes an X-Wing key pair (ML-KEM-768 plus X25519)
   once; its private half lives in a 0600 file in the node's state folder. Its fingerprint is the first 160 bits of
   the SHA-256 of the encoded public key, shown as five groups of eight hex digits. The Mac computes the fingerprint
   from the key bytes itself and refuses an answer whose stated fingerprint does not match them. On the first add to
   a node, the sheet shows it next to the command `morndo-node keys fingerprint`, which prints the same on the
   machine, and the Mac pins the key only when the owner says the two match. A different key later is refused, and
   the sheet asks the owner to confirm the new one.
3. **The seal: HPKE with the X-Wing KEM.** HPKE (RFC 9180) base mode with X-Wing (draft-connolly-cfrg-xwing-kem),
   HKDF-SHA256 and AES-256-GCM; on the Mac, CryptoKit's `HPKE.Ciphersuite.XWingMLKEM768X25519_SHA256_AES_GCM_256`. The
   HPKE info and the AEAD's associated data both carry the transfer id (128 random bits), the node id, the provider, the
   pool, the node key's fingerprint, the Mac signing key's id and the expiry. X-Wing is still a draft, and
   implementations cite different versions (CryptoKit draft 06, `@noble/post-quantum` draft 10). The node therefore
   proves, before the feature ships, that it opens the draft's Appendix C test vectors and a transfer sealed by
   CryptoKit. If no library on the node agrees with CryptoKit, the node implements the X-Wing combiner itself from
   `node:crypto`'s ML-KEM-768 and X25519.
4. **The Mac signs every transfer twice, and both must verify.** ML-DSA-65 (FIPS 204) and ECDSA P-256, both keys in the
   Secure Enclave (CryptoKit's `SecureEnclave.MLDSA65` and `SecureEnclave.P256`), over the encapsulated key, the
   ciphertext and the associated data. The node checks both with `node:crypto`. Two independent signatures are used
   because the composite ML-DSA standard (LAMPS) is defined for X.509, not for plain messages. A forger has to break
   both.
5. **The node trusts a Mac only after a confirmation on the machine.** The sheet shows the Mac's signing-key fingerprint
   next to the node's (same form as decision 2). The owner runs `morndo-node keys trust-mac <fingerprint>` on the node
   once, which prints the fingerprint of the Mac keys it is about to trust; only then does the node pin that Mac's two
   public signing keys. The Mac introduces itself when it asks for the node's key: both public signing keys, signed by
   both. The node keeps an introduced Mac waiting (at most 16, for a day) and answers whether it trusts it, so the owner
   runs the command before pasting a key. A transfer from a Mac the node does not trust is refused, in plain words that
   show the command to run. A new Mac is trusted the same way, on the machine, and a Mac is dropped with
   `morndo-node keys forget-mac` on the machine. Trusting or dropping a Mac from another Mac the node already trusts is
   not built yet; when it is, the signed text names the node and carries a nonce and an expiry. A taken-over hub can
   therefore neither swap the node key (the Mac pins it) nor get a Mac of its own trusted, not even before the owner's
   first add (the node pins only what was confirmed on the machine).
6. **Fresh and once.** A transfer expires 5 minutes after it is sealed, with 2 minutes allowed for clock skew. The node
   keeps the ids it has tried, on disk, until they expire, and refuses a repeat. It records an id before it hands the
   key on to be stored, so a transfer that is refused there is used up too, and the sheet seals a new one. It refuses
   an expiry more than 5 minutes plus the skew ahead of its clock, and every transfer while it cannot read that record.
7. **On the node, the key stays sealed at rest.** It goes into the key pool's vault encrypted with age to a hybrid
   post-quantum recipient (`age1pq1`, ML-KEM-768 plus X25519, typage's `generateHybridIdentity`). The identity lives in
   a 0600 file of its own on the node, next to the X25519 identity the vault keeps for every other secret, so a node
   rolled back to an older version still opens those. The connections app owns that vault, so the node agent, which
   opens the transfer, starts the app's program and hands it the key over a pipe: raw bytes after one header line.
   Neither process makes the key a string. Each zeroes its buffers after use, and the key never reaches a log, an
   environment dump or a command line. A program that ends without an answer may have stored the key; the owner is told
   so and asked to look before sending it again. libsecret is not used: it needs an unlocked session keyring, which a
   headless server does not have.
8. **The owner confirms per key and sets the cap.** The sheet shows the pool's terms line (ADR-0037 D7) and asks the
   owner to acknowledge it, and to confirm that the key comes from their own account. It asks for a spending cap with no
   default. The node writes those three into the pool member, with the catalog's terms revision; a transfer that
   acknowledges another revision is refused, and the node keeps one copy of a key, refusing the same key again. Over the
   cap the key is paused, never used past it. A provider whose catalog entry has no key pool (today every provider but
   Anthropic, `no_classifier`) is added as a single key with the same confirmations and cap, until the catalog gives it
   pool terms.
9. **The hub states the rules.** Which providers can be added, each one's terms line and terms revision, the pool-name
   rule and the cap's bounds come from the hub (ADR-0045 §3), as Rust contract types like every other view. Only
   providers whose keys Morndo keeps itself are offered. A Cursor Cloud key is the engine layer's: a node could store
   it, and no lane could start with it. The fleet requires the hub's signed approval for the two new operations, as it
   does for a sign-in start, and the owner's passkey step-up within 5 minutes stays required.
10. **Versions.** The Mac app needs macOS 26. A node needs Node 24.15 or later built with OpenSSL 3.5 or later (ML-KEM
    and ML-DSA in `node:crypto`). A node without them says so in plain words and accepts no key.
11. **Proof before merge.** Tests first, including:
    - after a hub-compromise run, the hub's store, audit and logs hold no key text;
    - a tampered ciphertext is refused;
    - a replayed transfer is refused;
    - a transfer for another node is refused;
    - a revoked Mac's signature is refused;
    - a first transfer from a Mac the node was never told to trust on the machine is refused;
    - a changed node key is refused until it is confirmed;
    - the X-Wing vectors and a CryptoKit-sealed transfer open on the node.

    One fresh security review follows before the merge, and releases go through the owner's approvals as usual.

## Consequences

- The hub, the fleet and a door never hold a usable key, so a recorded transfer cannot be opened later by a quantum
  computer (ML-KEM-768). Forging a transfer needs ML-DSA-65 and P-256 broken together.
- X-Wing is a draft, so interop rests on vectors pinned in tests. If CryptoKit and the node's library disagree, the
  node's own combiner is the fallback.
- Adding keys this way needs macOS 26 on the Mac and a recent Node on every node.
- There are more moving parts: a node key, two Mac keys, pinning, a replay store, and a confirmation step in the sheet.
- Adding the first key from a Mac to a node takes one command on that node (decision 5). Every later key from that Mac
  needs none.
- A lost Mac can add keys until it is forgotten on each node with `morndo-node keys forget-mac`. It can never read a
  key back.

## Alternatives

- **Keys only on their machine (ADR-0018 §8 as it was).** The Mac shows the command to run on the node. Safest, but
  not the onboarding the owner asked for.
- **Seal with age to a recipient the hub hands back** (the first attempt). Rejected: a taken-over hub swaps the
  recipient.
- **libsecret at rest.** Rejected: no session keyring on a headless server.
- **Composite ML-DSA signatures.** Not for plain messages yet. Two required signatures give the same bar.

## Sources

- CryptoKit (macOS 26): https://developer.apple.com/documentation/cryptokit, its `XWingMLKEM768X25519`, `HPKE.Ciphersuite`
  and `SecureEnclave` pages.
- `node:crypto` ML-KEM (v24.7.0), ML-DSA (v24.6.0), raw key export (v24.15.0), OpenSSL 3.5:
  https://nodejs.org/docs/latest-v24.x/api/crypto.html
- X-Wing: https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/ (draft 11, 2026-09-23, Appendix C vectors).
- HPKE: RFC 9180. ML-KEM: FIPS 203. ML-DSA: FIPS 204.
- Composite ML-DSA: https://datatracker.ietf.org/doc/draft-ietf-lamps-pq-composite-sigs/
- age post-quantum recipients: https://c2sp.org/age, https://github.com/FiloSottile/age, https://github.com/FiloSottile/typage
- libsecret: https://gnome.pages.gitlab.gnome.org/libsecret/
