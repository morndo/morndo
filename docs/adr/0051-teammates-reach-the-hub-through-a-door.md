# ADR-0051: Teammates reach the hub through a door that passes TLS through to the hub, one the project runs and one you can run yourself

## In short

1. You install Morndo, switch on "Let teammates in" and invite someone. On the project's door there is no server to
   order, no domain, no DNS record and no API token.
2. Your teammate opens the link, types the six-digit code you tell them and saves a passkey with Face ID or Touch ID:
   in the Mac app, or in any browser, phones included.
3. Your hub keeps every port at home closed. It calls out to a door, a small public relay, which passes on encrypted
   traffic and lets in only addresses your hub handed out. The project runs one door for everybody. Teams that want
   their own run the same program on their own server and domain. Both speak the same protocol and have the same
   security model.
4. A door holds no key that opens anything, and the Mac app checks your hub's own key, so whoever runs a door can
   neither read nor change what the app sends.
5. A browser cannot check that key. To listen in on one, the project's door would need a certificate for your hub's
   address; every such certificate is published in the public certificate logs, and your hub watches for one and warns
   you. Your own domain, added later with three DNS records, takes even that away. A person who uses Morndo alone needs
   no door for their own devices.

## Status and scope

- **Status:** Accepted, 2026-12-01. The owner asked for the easiest possible setup, because Morndo is open source. He
  chose both doors: a door the project runs, which teams use, and a self-hosted door, shipped as open source, for teams
  that run their own. Both speak the same protocol and have the same security model. A person using Morndo alone needs
  no door at all for their own devices, and solo use is free. He accepted the browser risk as decision 8 and
  Consequences describe it: the certificate would be logged in the public certificate logs, the hub watches them and
  warns the owner, and an own domain removes the risk. Pricing for teams on the project's door is not decided here; the
  door is designed so that it can be enabled per team.
- **The yardstick:** what a new user does between "Morndo installed" and "a teammate is in". Ideally nothing beyond
  installing: no server to order, no DNS record, no CAA record, no API token.
- **Amends:** ADR-0004 decision 1, for teammates only. A door never ends TLS for the hub, so ADR-0004's reason to reject
  a public tunnel, a proxy that "can read commands and output" (`docs/adr/0004-principal-web-endpoint.md:44`), still
  holds.
- **Builds on:** ADR-0004 (pairing, passkeys with user verification, the hub's identity key), ADR-0008 (adding a device
  with a code), ADR-0012 (machines dial out; a join code pins a key), ADR-0019 (the revocation journal, the release key
  set), ADR-0044 §3 (a team) and §8 (the Mac signs in through the system sheet).
- **Evidence:** the sources at the end, all read on 2026-12-01. Repository lines are `feat/mac-foundation` at
  `cb0ac1c5`.
- **Until a door ships,** only the owner's own network login reaches a live hub, as today.

## Context

**What a door is.** A door is a small public relay. The hub dials out to it and keeps the line open. The door reads only
the name in each visitor's TLS ClientHello, which travels in the clear [R1 §3], and forwards the connection byte for
byte when the name is one the hub issued: one per invitation, one per device. The hub ends TLS with its own
certificate, then asks for the passkey. Revoking a device retires its name at the door and at the hub.

**What a door can ask of a user.** Run on its own server and domain, a door needs a server with a public address, a
domain, and DNS records: the names pointing at the door, the `_acme-challenge` name delegated to it, and a CAA record
that lets only the hub's own certificate account, and only by DNS-01, obtain certificates. That record has one job.
Whoever controls a name's DNS can obtain a certificate for it [L1], and with TLS passed through, a certificate for the
hub's names is the only way to read a browser's traffic. Counted from "Morndo installed", that is nine steps before the
teammate's three (see the table). Morndo is open source and its setup has to be as easy as possible, so the project
runs a door of its own for everybody, and every one of those steps becomes an optional upgrade.

**What the code has today.**
- The hub listens on 127.0.0.1 and speaks plain HTTP (`apps/hub/src/adapters/http.ts:1698`). Tailscale Serve ends TLS
  in front of it (`apps/hub/README.md:15`). Every route but the agents' needs the owner's Tailscale login
  (`http.ts:321-326`, `:1241`; `apps/hub/src/config.ts:147-148`).
- There is one origin and one RP ID (`config.ts:136-145`; `apps/hub/src/adapters/passkeys.ts:14`, `:30`, `:46`), and
  every Origin check compares against it (`http.ts:327`).
- The hub has an Ed25519 identity key (`apps/hub/src/adapters/identity.ts:13-30`). Pairing links carry its fingerprint
  in the fragment (`apps/hub/src/main.ts:593`; `apps/web/src/lib/linking.ts:9`), and AC6 says a device that sees another
  identity stops (`docs/domain.md:182`).
- The web app checks that identity in code the hub itself sends (`apps/web/src/lib/hub.ts:26-44`). That catches a hub
  that lost its key, not whoever serves the page.
- **The Mac app does not pin the hub's key yet.** Its core has no identity or certificate check of its own. The HTTP
  client is reqwest's default (`crates/morndo-core/src/client.rs:240-244`; rustls, `crates/morndo-core/Cargo.toml:27`)
  and the feed socket is tokio-tungstenite's default with the system's root certificates
  (`crates/morndo-core/src/socket.rs:49`; `Cargo.toml:33`). Any publicly valid certificate for the hub's name is
  accepted. ADR-0004 decided the pin (decision 2). It is still to be built.
- **The Mac's sign-in sheet carries the PKCE challenge in the page's address** (`apps/mac/Morndo/Hub/SignIn.swift:12`,
  `:24-30`), and the hub binds the one-time code to whatever challenge that page sends
  (`apps/hub/src/application/app-signin.ts:8-22`; `apps/hub/src/application/access-service.ts:495-504`). Whoever serves
  that page can bind the code to a challenge of their own and redeem it.
- The web app has a service worker for the app shell and for pushes; pages always come from the network
  (`apps/web/src/service-worker.ts:14-29`).

## Requirements

From the owner:
- **R1** One invitation link, then one sign-in (a passkey). Nothing to install beyond the app. The web app in a browser
  works too, also on a phone.
- **R2** The hub never sits openly on the internet.
- **R3** Open, light and provider-agnostic. Tailscale or any one vendor may be an option, never a requirement.
- **R7** Nothing to set up beyond installing Morndo: no server to order, no domain, no DNS record, no API token. An
  option that needs any of these is an upgrade, never a step. Because Morndo is open source, a team that wants to run
  its own door can.

From the ADRs in force:
- **R4** Nothing between a device and the hub can read or change the traffic (ADR-0004, Alternatives, `:44`).
- **R5** Passkeys with user verification; one Endpoint per pairing; a revocation ends sessions at once and survives a
  restore (AC1-AC4 and AC10-AC12, `docs/domain.md:177-180`, `:200-202`).
- **R6** The Mac signs in through the system web authentication sheet (ADR-0044 §8,
  `docs/adr/0044-cockpit-replaces-the-desktop.md:56-62`).

## What a browser can check, and what it cannot

The idea to test: pair each device to the hub's own key during the invitation and passkey step, and encrypt end to end
on that key, so that a relay can never read or change anything, whoever runs it and whatever certificates exist.

**In the apps, yes.** The Mac app is code installed on the device. It can keep the hub's key from the invitation link
(`f=`) and refuse any other key before it sends anything that matters. rustls lets a program decide which server keys
it accepts [D3], and reqwest takes such a TLS setup [D1]. When TLS ends at the hub, that check is the end-to-end layer.
A second layer of encryption inside TLS would add nothing.

**In a browser, no.** A browser runs whatever code the page's origin sends, and nothing on today's web platform lets a
page prove its code to the person using it.
- Subresource Integrity checks what a document loads: its `integrity` attribute is "added to the list of content
  attributes for the `link` and `script` elements" [SRI §3.4]. Nothing checks the document itself.
- A service worker cannot hold code in place. When the browser looks for a new worker it fetches the script with the
  request's service-workers mode set to "none", so the current worker never sees that request, and by default past the
  HTTP cache [SW, Update, the fetch steps 2-3]. A new worker can take over open pages at once: `skipWaiting()` sets the
  "skip waiting flag", and `claim()` makes it each page's "active service worker" [SW §4.1.4, §4.3.4]. The server
  replaces its worker at the next check.
- Web Crypto can stop a key from being exported, not from being used: "allowing hostile script to be injected may allow
  for the exfiltration of keys or data", and such code has "full access to the decrypted message as well"
  [WC §6.2, §6.3].
- What a passkey signs names "the fully qualified origin of the requester, as provided to the authenticator by the
  client". Token Binding, which could tie the signature to the connection, was in Levels 1 and 2, but "its use is not
  expected in Level 3" [W1 §5.8.1]. So whoever holds a valid certificate for the hub's name is the hub, as far as the
  browser and the passkey can tell. That is an inference from the two quotes.
- Pinning a key in the browser (HPKP) is "an obsolete security feature" [M1].
- A fix is on the way, not here. WAICT binds a site's code to a manifest in a public log, and "an early prototype of
  WAICT is available behind a pref in Firefox Nightly" [WAICT].

So in a browser the guarantee is exactly this: who can obtain a certificate for the page's name. Two things follow.
A door must pass TLS through, because a relay that ends TLS serves the browser's code itself. And when the name
belongs to someone else, that someone can obtain a certificate, but not unseen. Chrome, Safari and Firefox accept a
certificate only with signed promises from public Certificate Transparency logs to publish it [CT1, A8, MDN-CT]; an
SCT "is the log's promise to incorporate the certificate" within the log's maximum merge delay [R8 §3], and Chrome's
log policy caps that delay at 4 hours (1 minute for static-ct-api logs) [CT2]. Monitors "watch for certificates of
interest" [R8 §5.3].

## Options

Steps are counted from "Morndo installed" to "a teammate is in". The teammate's three (open the link, type the code,
save a passkey) are the same in every option. A and A2 are both part of the decision; B and C are the alternatives
weighed.

| | A. The project's door (decided) | A2. A self-hosted door (decided) | B. Your own relay on a free platform | C. Tailscale Funnel as the door |
|---|---|---|---|---|
| Steps | 3 + 3 = 6: switch on "Let teammates in", invite, send the link and tell the code | 9 + 3 = 12: get a domain, order a server, install the door, point the names at it, delegate `_acme-challenge`, join, add the CAA record, invite, send | 5 + 3 = 8: sign up at Render, install its CLI, run the deploy command and approve its login in the browser, invite, send | 6 + 3 = 9: sign up at Tailscale, install it on the hub's machine, log in, approve Funnel on the page the switch opens, invite, send |
| Accounts, money, DNS, tokens | None for the user. Whether a team pays is not decided here | A domain and a server, paid by the team; three kinds of DNS record | A Render account and its CLI, within the free tier's limits | A Tailscale account (free plan) |
| What the relay's operator sees | Per hub: its label, address, online times. Per connection: the visitor's address, the device name, time, length, bytes. The same address across hubs | The team runs it; the server's host sees addresses and bytes | Render: the same, and everything a browser sends and receives | Tailscale: the machine's name, addresses, times, bytes |
| Can it read or change traffic | Apps: no. Browsers: only with a certificate for the hub's names, which only the door's DNS operator could obtain, publicly logged; the hub warns | Apps and browsers: no (the CAA record on the team's domain) | Apps: no. Browsers: yes, TLS ends at the platform | Apps: no. Browsers: only with a certificate Tailscale's DNS could obtain, publicly logged |
| Before sign-in, who reaches what | Only holders of a live name; anyone else gets nothing from the hub | As A | Anyone with the relay's address reaches the pair and sign-in pages | Anyone: the machine's name is public, so everyone reaches the hub's TLS and sign-in page |
| Revocation; a lost device | One step: name, sessions and passkey stop, open connections are cut; the hub refuses the name even if the door would not | As A | Sessions and passkey at the hub; an app's key | Sessions and passkey at the hub; the one shared name stays open |
| A hostile relay can | Drop, delay, count, correlate; forward strangers (the hub refuses them); read a browser only through a published certificate | The team is the operator | Drop, delay, count, correlate; read and change every browser's traffic | As A, with no names to filter on |
| Cost to the project | A small server (from €5.49 a month), a domain, its time | Nothing | Nothing | Nothing |
| Effort against today | L: a service to run, the hub's tunnel client and TLS server, names and certificates, the Mac core's pin | L, the same program | M, for the apps only | S to M |
| Requirements | R1-R7; in browsers R4 rests on the door's DNS, watched | R1-R6 and R4 in browsers too; R7 holds because the project's door exists | R4 fails in browsers; R7 fails (an account and a CLI) | R3 and R7 fail (a vendor account); R2 in part |

The evidence for each cell is in the option's section.

### A. The project's door (decided)

- **Shape.** One open-source program, the same one a team can run itself. The project runs an instance under a domain
  it uses for nothing else, written here as `door.example.net`. "Let teammates in" makes the hub dial out to it on port
  443 and keep the line open. Nothing at the hub's location accepts connections, so a home router, a carrier NAT or a
  new address only means a reconnect. The door can be enabled per team, so access to it can be given team by team; this
  ADR sets no price, plan or limit.
- **No account.** The door knows a hub by its identity key. The hub's label is derived from that key, so the door can
  check every claim without an account, a join code or a token (decision 2).
- **Names and certificates.** Invitations and devices get names under the hub's label,
  `<name>.<label>.door.example.net`. The hub orders `*.<label>.door.example.net` from Let's Encrypt by DNS-01. The door
  answers DNS for its own zone and publishes a challenge value only when that label's key asks [L1]. It also publishes
  a CAA record on the label that names the hub's ACME account and DNS-01 [R5 §3, §4]. For a wildcard the CA looks the
  record up at the label itself [R4 §3]. Every CA must check CAA before it issues, and from 15 March 2027 these two
  parameters too [B1 §4.2.2.1]. Nobody else can then obtain a certificate for the hub's names, by any other account or
  method. Only whoever controls the zone could, by changing it, and the certificate would be in public logs.
- **The Public Suffix List.** The door's domain goes on the list's private section [P1], as a domain whose owner issues
  "subdomains to mutually-untrusting parties" [P2]. Each label is then a site of its own for cookies [M2], and its own
  registered domain for Let's Encrypt's limit of 50 new certificates per 7 days; renewals through ARI are "exempt from
  all rate limits" [L4]. The list wants the domain registered more than two years ahead, takes no entry "whose sole
  purpose is to circumvent rate limits of third parties", and promises no processing time [P2].
- **What it costs the project.** A small server from €5.49 a month excluding VAT [V1]. Only outgoing traffic is billed,
  beyond what the server includes [V2], and all teammate traffic crosses the door, terminal and desktop streams
  included. A domain. The time to keep the door up and updated, to answer abuse reports, and to publish terms and a
  privacy notice, since the door handles teammates' addresses. A relay anyone can use gets used for things it was not
  built for: "To deter phishing attacks, ngrok shows an interstitial page in front of all HTML browser traffic on the
  free tier" [N3]. The door cannot add such a page, because it cannot read the traffic. It can only stop forwarding a
  label.
- **What its operator sees.** Per hub: the label, the hub's address and when it is connected, its ACME account's URL
  (in the CAA record), and the hashes of its live names. Per connection: the visitor's address, the name asked for,
  when, for how long and how many bytes. Across hubs: the same address visiting several. Never who the people are, or
  anything they read or type.
- **Effort against today.** Reused: the identity key (`identity.ts:13-30`), pairing tokens with codes (AC1, AC10;
  `main.ts:591-598`), the revocation journal (AC4), the Mac's sheet and code exchange (`http.ts:384-406`), the limits
  per caller (`http.ts:89-112`, `:279-282`), and the join pattern that pins a key
  (`packages/protocol/src/fleet.ts:962`). New: the door; the hub's tunnel client; a TLS server in the hub, which has
  none today (`http.ts:1698`), with certificates by DNS-01; names per invitation and device; origins, RP ID and Origin
  checks per name instead of one (`config.ts:136-145`, `passkeys.ts:14`, `http.ts:327`); the door path's list of
  routes; the Mac core's pin; the door's DNS for its zone, labels from keys, the stop per label, the certificate-log
  watch, and the PKCE challenge sent over the pinned connection. About L.

### A2. A self-hosted door (decided)

The same program, run by a team on its own server and domain, for teams that do not want to rely on the project's
door, or want the guarantee in browsers too.

- **Shape.** Any server with a public address runs the door. The hub joins it with a join code that pins the door's key,
  as a node joins the fleet (`packages/protocol/src/fleet.ts:962`). The team's domain carries the names.
- **DNS.** Point `*.<base>` at the door's address with A and AAAA records, delegate `_acme-challenge.<base>` to the door,
  and add the CAA record of decision 6 on `<base>`. The names use A and AAAA records, not an alias to the door's name,
  because a CAA lookup would follow the alias into the door's zone [R4 §3].
- **What it gives.** Nobody but the team's DNS can obtain a certificate for the hub's names, so browsers get the same
  guarantee as the Mac app: a door, however hostile, can drop and count, not read or change.
- **What it costs.** Nine steps before the teammate's three, a domain and a server. The team is the operator, so the
  door's operator sees what the team's own server's host sees.
- **The step in between.** A team on the project's door can add its own domain without a server of its own: the names
  then point at the project's door, `_acme-challenge` is delegated to it, and the CAA record sits on the team's domain.
  The owner's own hub is the first test of this (decided below).

### B. Your own relay on a free platform, with encryption inside

- **Shape.** Morndo would publish a relay as a container image and deploy it to the user's own account with one
  command. The hub keeps a WebSocket open to it, visitors connect to the platform's name, and the relay passes bytes
  between them.
- **Which platform.** Of the nine checked (Cloudflare Workers, Deno Deploy, Vercel, Netlify, Google Cloud Run, Render,
  Fly.io, Koyeb, Railway), one is free, needs no card, holds a WebSocket without a time limit and has no rule against
  relays: Render's free web service. "Render does not enforce a maximum duration for WebSocket connections" [RD1]. It
  "spins down a Free web service that goes 15 minutes without receiving any inbound traffic", WebSocket messages
  included, and "might restart a Free web service at any time" [RD2]. The free workspace has "5 GB of bandwidth
  included" [RD3]. Each of the others fails on one count:
  - Cloudflare Workers with Durable Objects are free and hold a connection with "No hard limit while the client remains
    connected" [CF1], but the customer agrees not to "use the Services to provide a virtual private network or other
    similar proxy services" [CF2].
  - Railway counts "operating proxies or anonymization services" as abuse [RW1]. Netlify forbids "operating open
    proxies or VPNs" [NF1]. Vercel forbids using it to "Scrape, proxy, act as a VPN" [VC1], and its free functions stop
    at "300s" [VC2]. Deno Deploy prohibits "TLS-over-TLS proxies" (this relay would carry TLS inside TLS, by our
    reading) and "will be sunset in April 2027" [DD1, DD2].
  - Google Cloud Run's free tier needs "a Google Cloud billing account" [GC1]; Fly.io's "$1 of credit" without a card
    "expires after 7 days" [FL1]; new Koyeb users "must subscribe to one of our paid plans" [KY1].
- **No free platform passes TLS through.** Render's "load balancer terminates SSL for inbound HTTPS requests" [RD4].
  Cloudflare passes TCP through to a Worker only by Spectrum, and "Free zones are not supported" [CF3]. Fly.io
  forwards TCP "as-is" when no handlers are set [FL2], after the card.
- **Apps.** The core would run TLS inside the WebSocket, to the hub's pinned key, and the hub would end it: Node's TLS
  server takes "any `Duplex` stream" [D2], and "Rustls does not take care of network IO" [D4]. The platform would see
  only ciphertext and metadata.
- **Browsers.** TLS ends at the platform, and the page itself comes through it. The platform can read and change
  everything a browser teammate sees and sends, which is the design ADR-0004 rejected. The browser path would be
  either off (R1 fails) or open to the platform (R4 fails).
- **Steps.** Sign up at Render; install its CLI; run `morndo door deploy render`, whose `render login` "Opens your
  browser to authorize the Render CLI" [RD5]; invite; send. Five, then the teammate's three.
- **Effort.** M, for the apps only: the relay image and the deploy command; a TLS server in the hub over the relay's
  streams (none today, `http.ts:1698`); TLS inside the WebSocket in the core, with its pin (`client.rs:240-244`,
  `socket.rs:49`).
- **Verdict:** more steps than A, an account, tight limits, one platform's goodwill, and no protection in browsers. Not
  built.

### C. Tailscale Funnel as the door

- **Shape.** Tailscale's relays pass TLS through: "Funnel relay servers do not decrypt the traffic between public
  devices and your device", and the device "terminates the TLS connection and passes the decrypted request to the
  local service" [T2].
- **Steps.** Sign up "using a single sign-on (SSO) identity provider account" [T6]; install Tailscale on the hub's
  machine and log in; then Morndo runs `tailscale funnel`, which "triggers a web interface that prompts you to approve
  enabling Funnel", after which Tailscale "will create valid HTTPS certificates for your tailnet and add a funnel node
  attribute to your tailnet policy file" [T2]. Funnel also needs MagicDNS [T2], on by default for tailnets created on or
  after 20 October 2022 [T8]. "Public DNS records can take up to 10 minutes" [T2].
- **Names.** Funnel "can only use DNS names in your tailnet's domain (tailnet-name.ts.net)" [T2], one per machine. The
  certificate's and the ACME account's private keys "are generated and stored locally" and "Tailscale never sees them",
  but "the machine names are still published in the public ledger" [T4]. "Tailscale creates a `*.ts.net` DNS TXT record
  for your nodes to complete their DNS-01 challenges" [T4], so Tailscale could obtain a certificate for the name too,
  in public logs (an inference). With one public name and no names per device, everyone reaches the hub's TLS and its
  sign-in page.
- **Limits.** Ports 443, 8443 and 10000 only; "Traffic sent over a Funnel is subject to non-configurable bandwidth
  limits", with no figure given; "Tailscale Funnel is currently in beta" [T2]. "Funnel traffic, which is publicly
  available, does not include identity headers" [T1], so the hub's passkey is the only lock, and the gate
  (`http.ts:321-326`) needs a mode without the owner's login. Funnel "is available for all plans", the free Personal
  plan included [T7].
- **On a Mac hub.** "You can only use Funnel to share ports if you installed Tailscale for macOS from the App Store" or
  as the Standalone variant; sharing files needs the open-source variants [T2]. Morndo shares a port.
- **Effort.** S to M: switching Funnel on and off and reading its state, the gate's mode, the Mac core's pin. The hub
  keeps one origin, as today (`config.ts:136-145`).
- **Verdict:** the best existing tunnel for this, since TLS ends at the hub's machine, and a fair plug-in for owners who
  already use Tailscale. As the default it fails R3 and R7: an account at one vendor and its client on the hub's
  machine. Offered as an optional plug-in, not built first.

### Dropped

- **Tunnels that end TLS at the vendor.** A Cloudflare Tunnel's HTTP service "Proxies incoming HTTPS requests to your
  local web service over HTTP" [C4], and a named tunnel needs "A domain on Cloudflare" [C3]; Quick Tunnels "are for
  testing and development" [C5]. On ngrok, "All HTTPS endpoints terminate TLS at ngrok's cloud service" [N2], and its
  TLS endpoints, the end-to-end kind, are "Not available" on the free plan [N3]. zrok's "Public shares support
  HTTP-based backend modes only" [Z1], so its front end ends TLS (an inference). Each fails R4 for browsers, like B.
- **One fixed public site that serves the web app to every hub, with encryption inside** (a WebRTC variant included).
  That site would choose the code every browser runs, for every hub, and would be the RP ID of every passkey [W1]. One
  compromise would reach every team at once.
- **A service worker as a pin.** The server replaces it at the next check (see above).
- **A peer-to-peer library for the apps (iroh).** It dials a device by its key, goes direct when the networks allow and
  through a relay otherwise, and "The relays cannot read any of the traffic they forward" [I1]. It does nothing for
  browsers, whose connections "need to flow via a relay server" [I3] and whose code still comes from some origin. n0's
  public relays "are suitable for development and hobby use only" [I1]. The apps get the same guarantee from the pin.
  Worth a second look if the door's bandwidth for desktop streams costs too much.

## Decision

1. **Two doors, one program, one security model.** The door is one open-source program in the release. The project runs
   an instance at `door.example.net`, a domain used for nothing else and listed on the Public Suffix List. A team that
   wants its own runs the same program on its own server and domain. Both doors speak the same protocol. A hub uses a
   door only after the owner switches on "Let teammates in"; the first invitation offers the switch, and the switch says
   what the door's operator can see (decision 9). A person using Morndo alone needs no door for their own devices, and
   solo use is free. The project's door is designed so that it can be enabled per team; this ADR decides nothing about
   price.
2. **The hub dials out, and the door knows it by its key.** The hub opens one TLS connection to the door on port 443
   and keeps it open, with one stream inside it per visitor connection. Each stream carries the visitor's address, so
   the hub's limits per caller keep working (`http.ts:279-282`). The hub pins the project door's key, which the release
   ships in its signed key set (ADR-0019; `trust/keys.json` gains a door entry), as a node pins the fleet's key from its
   join string (`packages/protocol/src/fleet.ts:962`). The hub's label is the first 16 base32 characters of its
   identity key's fingerprint (80 bits). The project's door needs no account, join code or token, and checks every claim
   against the key. A self-hosted door uses a join code that pins its key, as nodes do.
3. **Names the hub issues.** Each invitation and each device gets its own name: 26 random base32 characters (130 bits)
   under the hub's label, as in `k7m2…q4.h3x9…7p.door.example.net`. An invitation's name lives as long as the
   invitation (seven days or its first use); a device's name lives while the device is active. The hub keeps only a
   hash of each name, shows a name once (in the link), never logs one, and gives the door the hashes. Names under a
   team's own domain work the same way (decision 10). On the door path the RP ID is the hub's base,
   `<label>.door.example.net`, and every device name falls under it: "The RP ID must be equal to the origin's effective
   domain, or a registrable domain suffix of the origin's effective domain" [W1], and a public suffix never qualifies
   [H1]. Passkeys made on the private path keep their own RP ID; the hub records each credential's RP ID and accepts it
   only there.
4. **Checked twice.** The door reads the server name in each ClientHello and forwards the connection only when the name
   is live for that hub; otherwise it closes it, and the hub sends nothing. The hub checks again in its own handshake
   and on every request, so a door that forwards strangers, or keeps a retired name, changes nothing. The Host must be
   the name the connection was opened with, else 421: HTTP/2 lets a browser reuse one connection for every name its
   certificate covers [R7 §9.1.1]. A session or token counts only on its own device's name. An invitation's name reaches
   only the web app's files, the pair page and its ceremony, and the Mac's code exchange.
5. **What the door path serves.** The web app's files, `/api/identity`, the pairing and sign-in ceremonies, the Mac's
   sheet, code exchange and step-up, and, after sign-in, what the person's rights allow (the owner keeps every route).
   `/api/health` answers `ready` only. Never on the door path: `/api/agent/*`, the fleet, and unauthenticated link
   requests (`POST /api/link`). Nodes and agents stay on the private path.
6. **The hub ends TLS with its own keys and its own certificate.** Streams from the door end in a TLS server inside the
   hub: Node's TLS server runs over "any `Duplex` stream" [D2], so no port opens at the hub's machine. The TLS key and
   the ACME account key live beside the identity key (mode 0600). The hub orders `*.<label>.door.example.net` by DNS-01
   with its own account. The project's door is the authoritative DNS server of its zone. It answers every name under it
   with its own addresses, publishes a challenge value only when the label's key asks for it over the tunnel, and
   publishes on the label `0 issue "letsencrypt.org; accounturi=<the hub's account URL>; validationmethods=dns-01"`
   [R5 §3, §4; L2]. The zone itself carries `0 issue ";"`, so a label without its own record allows no certificate at
   all. Renewals go through ARI [L4], with an alert to the owner well before expiry. The hub accepts no TLS 1.3 early
   data, the one part of TLS with "no guarantees of non-replay between connections" [R2 §2.3].
7. **The apps pin, so the door is blind to them.** The link carries the hub's identity fingerprint (`f=`, as pairing
   links already do, `main.ts:593`) and the hash of the hub's TLS key. The Mac app keeps both. Its core gets a
   certificate check of its own that refuses any other TLS key before the handshake ends, so no token leaves the app
   [D3]; reqwest and the feed socket both use it (`client.rs:240-244`, `socket.rs:49`; [D1]). The hub keeps its TLS key
   across renewals, and announces a new one, signed with its identity key, before it uses it. The sign-in sheet runs in
   the person's browser [A3], outside the pin, so it stops carrying the PKCE challenge: the app registers the challenge
   with the hub over its pinned connection, and the sheet's address carries only that flow's id (`SignIn.swift:24-30`,
   `app-signin.ts:8-22`, `access-service.ts:495-504`). With both, neither a door nor any certificate can read or
   change what the Mac app sends, or redirect its sign-in. The sheet itself stays a browser: a party holding a
   certificate for the hub's names could, while the sheet is open, ask the person's passkey for a sign-in of its own.
   So the hub announces every device a sign-in adds to all of the person's devices, as AC13 does for linked devices,
   and that certificate would be in the public logs (decision 8). A phone app, when there is one, pins the same way.
8. **Browsers rely on the public logs, and the hub watches them.** Every hour the hub asks a certificate search run by
   a third party (Cert Spotter's API [CS1]) for certificates under its label, and under the team's own domain when
   there is one. A certificate the hub did not order raises an urgent alert to the owner and to every device: on the
   private path, over the apps' pinned connections, and by push, none of which that certificate lets anyone change. The
   owner can then end sessions and move teammates to the Mac app or to the team's own domain. Settings says in plain
   words who could, in theory, read browser traffic: on the project's door, "the door's operator, and only with a
   certificate the public logs would show"; with the team's own domain, "only you".
9. **What the project's door knows and keeps.** No connection log: counters in memory for its limits, and per hub the
   label, the key, the hashes of its live names and its CAA value. Limits against abuse on connections per name and per
   address, and on new hubs per address. A team can enable the door, or have it disabled, per hub. The operator can
   stop forwarding a label, for abuse; it still cannot read it.
10. **Upgrades, none required.**
    - **A team's own domain on the project's door.** The names point at the door's published addresses, `_acme-challenge`
      is delegated to it, and decision 6's CAA record sits on the team's domain (see A2). Nobody but the team's DNS can
      then obtain a certificate, and browsers get the self-hosted guarantee without a server of the team's own.
      Passkeys belong to the new RP ID, so devices make new ones; WebAuthn's related origins could carry the old ones
      over, but browsers need not support them [W2].
    - **A self-hosted door** (A2).
    - **Tailscale Funnel as the door** (option C), for owners who already use it. One public name and no names per
      device; Settings says so.
    - **Not offered:** relays and tunnels that end TLS outside the hub (option B; Dropped).
11. **Revocation, removal, loss.** Revoking a device (AC4) retires its name at the hub and at the door in the same step
    as its sessions, journal first (ADR-0019). The door closes the name's open connections, and the hub refuses the name
    from then on, whatever the door does. Removing a person retires every name of theirs. For a lost or stolen device:
    revoke it from another device, or the owner does. Until then a thief needs the unlocked device, and any command
    needs a fresh passkey with user verification (AC7).
12. **New devices start from a link.** "Add a device" on a signed-in device (AC10) issues a fresh name with the token
    and the code; today it uses the page's own origin (`apps/web/src/lib/AddDevice.svelte:33`). A device without a name
    cannot ask first: link requests (AC11) and the Mac's request for a sign-in by QR stay on the private path.
13. **Tailscale becomes optional.** The private path (Serve and the owner's login, `http.ts:321-326`) stays for the
    owner and the machines. Nobody needs it to join.

```
teammate's browser or app             a door (door.example.net or your own)    hub (at home, or anywhere)
TLS to k7m2…q4.h3x9…7p.door… ──────▶  reads the name, nothing else   ──────▶  ends TLS with its own key,
                                      unknown name: closes at once            checks the name again,
                                      known name: passes the bytes            then the passkey session
                                                 ▲
                                                 └── the hub dialed out on 443 and keeps this line open
the Mac app: refuses any TLS key but the one the link named, whoever holds a certificate
```

## If the door turns hostile

What a door's operator, or someone who took the door over, could and could not do:
- **Drop or delay:** yes. Teammates are out; the owner's private path still works, and Settings shows the door's state.
- **Replay:** no. Data after the handshake "cannot be modified by attackers without detection" [R2 §1], and a recorded
  connection cannot finish a new handshake, which needs fresh keys from both ends (an inference from the protocol, not a
  quoted line). Early data, the one part with "no guarantees of non-replay between connections" [R2 §2.3], is refused
  (decision 6). A passkey answers a challenge the hub issued once.
- **Count and correlate:** yes. Who connects to which hub, from where, when, for how long and how much, and the same
  address across hubs. Never content.
- **Let strangers in:** it can forward any connection, but the hub refuses names it did not issue (decision 4).
- **Keep a revoked device in:** no. The hub refuses the name (decision 11).
- **Lie about a visitor's address** to dodge the hub's limits per caller: yes. The limits per name and the hub's limit
  for everyone together still hold (`http.ts:89-112`).
- **Read or change the Mac app's traffic:** no, whatever certificate it holds (decision 7).
- **Read or change a browser's traffic, or pose as the hub to a new teammate's browser or to the Mac's sign-in sheet:**
  only with a certificate for the hub's names. On the project's door the zone's operator could obtain one, but not
  unseen: browsers accept only logged certificates [CT1, A8, MDN-CT], and the hub watches the logs (decision 8). On a
  team's own domain it cannot [R5 §3].

## How it looks

- **Once, for the owner.** Settings, Teammates, "Let teammates in". The hub connects to the door, gets its certificate
  and shows the door as ready. Nothing else.
- **Inviting.** The owner invites a person from the app or the console. The hub shows, once, a link like
  `https://k7m2…q4.h3x9…7p.door.example.net/pair#t=…&f=…&k=…` and a six-digit code. The owner sends the link and tells
  the code another way (AC10's two channels).
- **Joining.** The teammate opens the link. The page names the workspace and the person and asks for the code. Face ID
  or Touch ID saves a passkey. The browser moves to the device's own address, which a phone can keep on its home screen.
  On a Mac with the app, the link opens the app, which keeps the hub's keys and runs the sign-in sheet on that name.
- **Every day.** The device opens its address. A session past its limits asks for the passkey once; a command past the
  step-up window asks again (AC5, AC7).
- **Another device.** "Add a device" on a signed-in device shows a QR and a code.
- **A lost phone.** Revoke it from the Mac, or ask the owner. Its address stops answering, its sessions end, and its
  passkey no longer counts.
- **Wanting more.** Settings, Teammates, "Use your own domain" lists the three records and checks them.

## Consequences

Good:
- A new user has nothing to set up: switch on, invite, send (R7). The teammate's three steps are the same on every door.
- R1 to R6 hold: for the Mac app's connection with trust in nobody, for browsers and the sign-in sheet with the trust
  decision 8 names.
- Teams that run their own door get the guarantee in browsers too, and open source means they can.
- Scanners and strangers get nothing: no open port at the hub's location, and not a byte from the hub without a name.
- Access ends per device at the network edge, not only per session.
- Tailscale becomes optional, for owners too.
- The way to full trust in browsers shrinks from a server and a domain to three DNS records.

Costs and limits:
- **The project runs a public service.** Money (a server, a domain), time (updates, uptime, abuse reports, terms, a
  privacy notice) and care for teammates' addresses. If the door is down, every team on it is out; owners' private
  paths still work. If its domain lands on a block list through someone's abuse, every team on it may suffer, so the
  operator stops abusive labels fast.
- **On the project's door, browsers trust the door's DNS.** Its operator could obtain a certificate for a hub's names and
  read that hub's browser traffic. The certificate would be in public logs within hours [CT2] and the hub would warn,
  but after the fact. A team that cannot accept that uses the Mac app or its own domain.
- All teammate traffic crosses the door, terminal and desktop streams included: bandwidth for the project and a detour
  in latency. Measurement decides how much one small server carries.
- Names are visible on the way: in the clear ClientHello, "perhaps the most sensitive information left unencrypted in
  TLS 1.3" [R3 §1], in DNS lookups, and to the door. They keep out strangers, not the door or someone on the teammate's
  network. The passkey stays the lock. A leaked name reaches the sign-in page and can spend its limits; the hub can
  retire it.
- The hub's own TLS stack now faces everyone who holds a name. Today Tailscale Serve ends TLS and only the tailnet
  reaches it.
- Certificates must renew. A failed renewal locks teammates out at expiry, so the hub alerts early. The ACME account
  key must be kept with the identity key, because the CAA record names that account.
- The Public Suffix List has "NO SERVICE LEVEL AGREEMENTS ON TIME", and its changes "may take time to percolate to
  clients" [P2]. Until browsers have the entry, all hubs on the door share one site for cookies (the hub's Origin checks
  still stop requests from another hub's page, `http.ts:327`), and Let's Encrypt counts their new certificates together
  [L4]. The project's door stays small until then.
- The watch depends on a third party. Cert Spotter allows "a limited number of unauthenticated" queries per hour "for
  personal or evaluation purposes", without the number [CS1] (see Checks before it ships).
- Moving from the project's door to a team's own domain means new passkeys, unless related origins work in the
  teammates' browsers [W2].
- A link opened inside a chat app's own web view may offer no passkey: Apple allows passkeys in an app's web view only
  for that app's associated domains [A1]. The pair page then says to open the link in the browser.
- A passkey made on the private path does not work on the door path [W1]. Someone who uses both has two.

## What changes

Against the backend map (`docs/design/cockpit/backend-map.md`):
- **C1, identity and team.** No Tailscale login per person. Invitations and devices carry a name hash; the hub's gate
  decides by path: the private path as today (`http.ts:321-326`), the door path by name. With the door off, nothing new
  opens. Native-app sign-in goes over a door: a Mac signs in from a link. The app registers its PKCE challenge over its
  pinned connection, `/pair/app` takes a flow id instead of the challenge, and a device a sign-in adds is announced to
  the person's other devices.
- **C23, sharing.** Access per topic and stage is decided by the hub for a person who arrives over a door exactly as for
  one on the private path.
- **C25, the Mac app core.** A certificate check of its own that pins the hub's key from the link, used by the HTTP
  client and the feed socket.
- **The hub.** A tunnel client, a TLS server over the door's streams, certificates by DNS-01 with renewal and alert,
  origins and RP ID per name, the 421 rule, the certificate-log watch and its alert, and Settings' plain statement.
- **The web app.** The pair page, "Add a device" with a fresh name, and the own-domain page with its record check.
- **The door.** The program itself, with authoritative DNS for its zone (names, challenge values, a CAA record per
  label), labels from keys, the stop per label, and the project's instance deployed and watched.

## Before the project's door opens to other owners

Later work, not part of this ADR's code:
- Terms of use.
- Abuse handling: a contact, and a process for stopping a label.
- The door's domain, registered well ahead (the Public Suffix List wants more than two years) and its list request
  filed early [P2].
- The server the door runs on.

## New work before any door exists

- **The Mac app checks the hub's own key.** It does not today (see Context). Without it, any publicly valid certificate
  for the hub's name is accepted, and a door is only as safe as the certificate authorities.
- **The sign-in code leaves the sign-in page's address.** The PKCE challenge moves to the pinned connection (decision 7),
  because whoever serves the page can otherwise bind the one-time code to a challenge of their own.

## Decided

1. **Both doors:** the project runs a door, and a self-hosted door ships as open source. Both speak the same protocol
   and have the same security model.
2. **Solo use needs no door and is free.** Pricing for teams on the project's door is not decided here.
3. **The browser statement of decision 8 is accepted:** on the project's door, browsers trust that the door's DNS is not
   used to obtain a certificate for a hub; the public logs would show it, and the hub warns. The Mac app, and a team's
   own domain, need no such trust.
4. **The owner's own hub** starts on the project's door, and his own domain is the first test of the own-domain
   upgrade. No separate server.
5. **The project's costs and duties** are accepted as listed under Before the project's door opens to other owners.

## Checks before it ships

| # | Assumption | Cheapest test that would prove it wrong |
|---|---|---|
| 1 | Safari (macOS, iOS), Chrome (desktop, Android) and Firefox send the server name on every https connection | A test door logs the names each browser sends |
| 2 | Node's TLS server sends no certificate when `SNICallback` reports an error. Node's docs describe the error argument, not what it does to the handshake [D2] | Open TLS with an unknown name and count the bytes the hub sent |
| 3 | Node's TLS server accepts no TLS 1.3 early data. Node's docs do not mention early data [D2] | `openssl s_client` with a saved session and early data against a test hub; the early data must be refused |
| 4 | A passkey with RP ID `<label>.door.example.net` works on two device names under it, in a tab and in an iPhone home-screen web app | The e2e harness's virtual authenticator (`e2e/harness.ts`) on two names; hand QA on an iPhone |
| 5 | The Mac core refuses a TLS key the link did not name before it sends a token | A core test against a stand-in that serves another publicly valid certificate |
| 6 | With the challenge registered over the pinned connection, a sheet page that swaps the challenge gets nothing, and a device added through the sheet is announced to the person's other devices | A stand-in page swaps it, and the exchange must refuse the code; a second sign-in must raise the notice on the first device |
| 7 | Let's Encrypt issues `*.<label>.door.example.net` with the door's DNS answering DNS-01, and refuses another account, or `http-01` and `tls-alpn-01`, under the label's CAA record | Let's Encrypt's staging, with a second account |
| 8 | Cert Spotter's unauthenticated queries allow one query per hub per hour and list wildcard issuances under a label; the limit is not published [CS1] | Query a test label hourly for a day from one address; a recorded-answer test that a foreign certificate raises the alert |
| 9 | The door's domain is on the Public Suffix List, and in current browsers, before the project's door is offered to the public | The list's change merged; a browser test that a cookie does not cross from one label to another and that a request between labels counts as cross-site |
| 10 | One small server carries the expected teammate traffic | A terminal and a desktop stream through a test door for an hour; bytes per hub per month |
| 11 | A door that forwards every name, or keeps a retired name, changes nothing at the hub | A test door in that mode; unknown and retired names get no byte from the hub |
| 12 | The same program, run by a team on its own domain with the CAA record on that domain, lets no other account obtain a certificate, and the own-domain upgrade on the project's door behaves the same | The staging check of 7, on a test domain, on both kinds of door |

## Open points

1. **Hiding the names on the way.** ECH's split mode has the door's shape: the provider's server "relays the connection
   back to the origin server" and "does not have access to the plaintext" [R3 §3.1]. It needs ECH keys in DNS and
   support in browsers. Not now.
2. **Narrowing who could obtain a certificate.** Serve the door's zone from a DNS host the door's program cannot change,
   so that taking over the door would not be enough; only the zone's operator could.
3. **WAICT.** When browsers ship it, the web app opts in, so a browser can check the code itself [WAICT].
4. **A phone app** that pins like the Mac, for teams that want the app's guarantee on phones.
5. **A second door in another region**, and the door's health in Settings.
6. **A QR shown by the Mac** over the door would need a sealed mailbox at the door. Not proposed now.
7. **iroh for the apps**, if the door's bandwidth for desktop streams costs too much (see Dropped).
8. **One lasting record instead of a delegation.** The Baseline Requirements allow a "Persistent DCV TXT Record" at
   `_validation-persist.<domain>` that must name the applicant's account [B1 §3.2.2.4.22], and Let's Encrypt planned it
   as DNS-PERSIST-01 [L5]. With it, the own-domain upgrade would name the hub's account in one record instead of
   delegating `_acme-challenge` to the door, and the door would play no part in the owner's certificates. Let's
   Encrypt's staff put its deployment on hold on 25 June 2026, pending an open issue in the IETF draft [L6].

## Sources

All read on 2026-12-01.

Web platform
- [SW] W3C, Service Workers, Editor's Draft 23 November 2026: §2.3 (a registration is stale after 86400 seconds),
  §4.1.4 `skipWaiting()`, §4.3.4 `claim()`, Appendix A "Update" (the fetch steps 2-3) and "Soft Update":
  https://w3c.github.io/ServiceWorker/
- [SRI] W3C, Subresource Integrity, Working Draft 20 March 2026, §1 and §3.4: https://www.w3.org/TR/SRI/
- [WC] W3C, Web Cryptography API, Editor's Draft 22 October 2026, §6.2, §6.3 and §13.4:
  https://w3c.github.io/webcrypto/
- [W1] W3C, Web Authentication Level 3 (Recommendation, 25 August 2026), "relying party identifier" and §5.8.1
  (`origin`; `tokenBinding` reserved): https://www.w3.org/TR/webauthn-3/
- [W2] Same, §5.11 "Using Web Authentication across related origins":
  https://www.w3.org/TR/webauthn-3/#sctn-related-origins
- [H1] WHATWG HTML, "is a registrable domain suffix of or is equal to":
  https://html.spec.whatwg.org/multipage/browsers.html#is-a-registrable-domain-suffix-of-or-is-equal-to
- [M1] MDN, HPKP: https://developer.mozilla.org/en-US/docs/Glossary/HPKP
- [M2] MDN, Site: https://developer.mozilla.org/en-US/docs/Glossary/Site
- [WAICT] Mozilla Hacks, Firefox Security Team, "Trustworthy JavaScript for the Open Web", 5 May 2026:
  https://hacks.mozilla.org/2026/05/trustworthy-javascript-for-the-open-web/

Certificate Transparency
- [CT1] Chrome Certificate Transparency policy: https://googlechrome.github.io/CertificateTransparency/ct_policy.html
- [CT2] Chrome CT log policy (maximum merge delay: 4 hours for RFC 6962 logs, 1 minute for static-ct-api logs):
  https://googlechrome.github.io/CertificateTransparency/log_policy.html
- [A8] Apple's Certificate Transparency policy: https://support.apple.com/en-us/103214
- [MDN-CT] MDN, Certificate Transparency (last modified 20 July 2026; Firefox requires CT from version 135 on desktop
  and 145 on Android): https://developer.mozilla.org/en-US/docs/Web/Security/Certificate_Transparency
- [R8] RFC 6962 §3 (the maximum merge delay) and §5.3 (monitors): https://www.rfc-editor.org/rfc/rfc6962.html
- [CS1] SSLMate, Cert Spotter API v1, `GET /v1/issuances` with `include_subdomains` and `match_wildcards`, and the
  unauthenticated limit: https://sslmate.com/help/reference/ct_search_api_v1

Certificates, DNS and the Public Suffix List
- [L1] Let's Encrypt, challenge types (last updated 12 February 2026): https://letsencrypt.org/docs/challenge-types/
- [L2] Let's Encrypt, CAA: https://letsencrypt.org/docs/caa/
- [L4] Let's Encrypt, rate limits (last updated 5 August 2026): https://letsencrypt.org/docs/rate-limits/
- [L5] Let's Encrypt, "DNS-PERSIST-01: A New Model for DNS-based Challenge Validation", 18 February 2026:
  https://letsencrypt.org/2026/02/18/dns-persist-01
- [L6] Let's Encrypt community forum, "Dns-persist-01 deployment status and timeline", staff post of 25 June 2026 (a
  forum post, not documentation): https://community.letsencrypt.org/t/dns-persist-01-deployment-status-and-timeline/246468
- [P1] Public Suffix List: https://publicsuffix.org/
- [P2] Public Suffix List, guidelines: https://github.com/publicsuffix/list/wiki/Guidelines
- [R4] RFC 8659 §3 (the relevant record set, wildcards) and §4.3 (`issuewild`): https://www.rfc-editor.org/rfc/rfc8659.html
- [R5] RFC 8657 §3 and §4, CAA `accounturi` and `validationmethods`: https://www.rfc-editor.org/rfc/rfc8657.html
- [B1] CA/Browser Forum, TLS Baseline Requirements 2.3.1 (4 October 2026), §3.2.2.4.22, §4.2.2.1 and the effective
  date 2027-03-15 for §4.2.2.1.2: https://github.com/cabforum/servercert/blob/main/docs/BR.md

TLS and HTTP
- [R1] RFC 6066 §3, Server Name Indication: https://www.rfc-editor.org/rfc/rfc6066.html#section-3
- [R2] RFC 8446 §1 (integrity) and §2.3 (0-RTT data), TLS 1.3: https://www.rfc-editor.org/rfc/rfc8446.html
- [R3] RFC 9849 §1 and §3.1, TLS Encrypted Client Hello: https://www.rfc-editor.org/rfc/rfc9849.html
- [R7] RFC 9113 §9.1.1, HTTP/2 connection reuse and 421: https://www.rfc-editor.org/rfc/rfc9113.html#section-9.1.1

Libraries
- [D1] reqwest 0.13.5, `ClientBuilder::tls_backend_preconfigured` and `tls_info`:
  https://docs.rs/reqwest/0.13/reqwest/struct.ClientBuilder.html
- [D2] Node.js v26.14.0, `tls`: `new tls.TLSSocket` takes "any `Duplex` stream" on the server side; `SNICallback`:
  https://nodejs.org/api/tls.html
- [D3] rustls 0.23.46, `client::danger::ServerCertVerifier`:
  https://docs.rs/rustls/latest/rustls/client/danger/trait.ServerCertVerifier.html
- [D4] rustls 0.23.46, design overview ("Rustls does not take care of network IO"): https://docs.rs/rustls/latest/rustls/

Apple
- [A1] Supporting passkeys: https://developer.apple.com/documentation/authenticationservices/supporting-passkeys
- [A3] ASWebAuthenticationSession: https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession

Tunnels and relays
- [T1] Tailscale Serve (last validated 20 January 2026), identity headers: https://tailscale.com/kb/1312/serve
- [T2] Tailscale Funnel (last validated 20 January 2026): https://tailscale.com/kb/1223/funnel
- [T4] Tailscale, HTTPS certificates (last validated 10 December 2025): https://tailscale.com/kb/1153/enabling-https
- [T6] Tailscale, install (last validated 5 January 2026): https://tailscale.com/kb/1017/install
- [T7] Tailscale, pricing: https://tailscale.com/pricing
- [T8] Tailscale, MagicDNS (last validated 5 January 2026): https://tailscale.com/kb/1081/magicdns
- [C3] Cloudflare Tunnel, get started: https://developers.cloudflare.com/tunnel/get-started/
- [C4] Cloudflare Tunnel, routing: https://developers.cloudflare.com/tunnel/concepts/routing/
- [C5] Cloudflare, Quick Tunnels: https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/
- [N2] ngrok, TLS termination: https://ngrok.com/docs/universal-gateway/tls-termination
- [N3] ngrok, free plan limits: https://ngrok.com/docs/pricing-limits/free-plan-limits
- [Z1] zrok, public shares: https://netfoundry.io/docs/zrok/concepts/public-shares/
- [I1] iroh, public relays: https://docs.iroh.computer/iroh-services/relays/public
- [I3] iroh in the browser: https://docs.iroh.computer/languages/wasm-browser

Free platforms (option B)
- [RD1] Render, WebSockets: https://render.com/docs/websocket
- [RD2] Render, free instances: https://render.com/docs/free
- [RD3] Render, pricing: https://render.com/pricing
- [RD4] Render, web services: https://render.com/docs/web-services
- [RD5] Render, CLI: https://render.com/docs/cli
- [CF1] Cloudflare, Durable Objects limits (modified 13 November 2026):
  https://developers.cloudflare.com/durable-objects/platform/limits/
- [CF2] Cloudflare, Self-Serve Subscription Agreement (last updated 12 September 2025), §2.2.1 (j):
  https://www.cloudflare.com/terms/
- [CF3] Cloudflare, route TCP traffic to a Worker (Spectrum; modified 20 November 2026):
  https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/
- [RW1] Railway, acceptable use: https://railway.com/legal/acceptable-use
- [NF1] Netlify, acceptable use policy (4 November 2026): https://www.netlify.com/legal/acceptable-use-policy/
- [VC1] Vercel, acceptable use policy (21 April 2026): https://vercel.com/legal/acceptable-use-policy
- [VC2] Vercel, functions limitations (Hobby: "300s default and maximum"): https://vercel.com/docs/functions/limitations
- [DD1] Deno Deploy, pricing and limits: https://docs.deno.com/deploy/pricing_and_limits
- [DD2] Deno Deploy (updated 12 November 2026): https://docs.deno.com/deploy/
- [GC1] Google Cloud, free features: https://docs.cloud.google.com/free/docs/free-cloud-features
- [FL1] Fly.io, free plan (modified 22 November 2026): https://docs.fly.io/about/free-plan
- [FL2] Fly.io, services ("TCP pass through"): https://docs.fly.io/networking/services
- [KY1] Koyeb, announcement of 17 February 2026:
  https://www.koyeb.com/blog/koyeb-is-joining-mistral-ai-to-build-the-future-of-ai-infrastructure

Costs
- [V1] Hetzner Cloud, prices ("starting from" €5.49 a month excluding VAT): https://www.hetzner.com/cloud/
- [V2] Hetzner Cloud, billing FAQ ("We only bill for outgoing traffic"): https://docs.hetzner.com/cloud/billing/faq/

Where the docs are unclear or the claim is an inference:
- That a party with a valid certificate for the hub's name is the hub to the browser and the passkey is an inference
  from WebAuthn's `origin` and its reserved `tokenBinding` [W1 §5.8.1]; the security-considerations text was not
  reachable in the fetched copy.
- Web Crypto's text says hostile script "may allow for the exfiltration of keys or data" [WC §6.2]; that a
  non-extractable key can still be used by the page's code follows from the operations' steps, which check usages, not
  extractability.
- Node's docs describe `SNICallback`'s error argument but not its effect on the handshake (check 2), and do not mention
  TLS 1.3 early data (check 3).
- Cert Spotter does not publish its unauthenticated limit (check 8).
- The Public Suffix List guidelines do not name cookie isolation as a reason; they name owners "who themselves issue
  subdomains to mutually-untrusting parties" [P2].
- Hetzner's pages do not state the included traffic for each plan; the billing FAQ's example names 20 TB [V2].
- Tailscale does not state Funnel's bandwidth cap [T2]. That Tailscale could obtain a certificate for a `ts.net` name
  is an inference from its creating the DNS-01 records for that domain [T4].
- That zrok's front end ends TLS is an inference from "Public shares support HTTP-based backend modes only" [Z1].
- Whether a relay for one's own teammates counts as "other similar proxy services" under Cloudflare's agreement is a
  reading of its words [CF2]; Cloudflare's developer docs do not address it.
- Render's pricing page lists the free workspace's "5 GB of bandwidth included" without saying over what period [RD3].
  That a hub's keepalive messages keep a free Render service awake follows from "This includes both HTTP requests and
  WebSocket messages from existing connections" [RD2].

## Addendum (2026-12-01): the Mac checks the hub's key, and the sign-in code leaves the page's address

The two items of New work before any door exists, as the hub-cockpit run builds them (its S8 amendment, decisions H50
to H53). Rulings within ADR-0004, ADR-0044 and this ADR; no owner question.

1. **The Mac pins the hub's identity key and the TLS keys that key signs (H50).** Per hub origin the Mac keeps the
   Ed25519 identity key (`apps/hub/src/adapters/identity.ts`) and the newest statement of TLS keys it signed.
   `GET /api/cockpit/identity?nonce=` answers the key, its signature over `morndo-hub-identity:` and the caller's nonce
   (the web's message), and the statement's bytes `{origin, version, keys: [{spkiSha256, until}]}`, signed under
   `morndo-hub-tls-keys:`, a prefix the key signs nothing else under. Every sign-in runs it, and the Mac's core runs it
   itself before the first request that carries the token, a registration or a code, and before each feed or relay
   connection. Plain http to this Mac with no pin skips it (the stand-in, the core's tests). Every TLS connection, the
   token-less sockets included, keeps the platform's certificate check and then, when the statement lists keys, refuses
   a certificate whose SPKI SHA-256 it does not list, in the handshake, before anything carries the token: a rustls
   `ServerCertVerifier` of the core's own around the platform's [D3], given to reqwest with
   `tls_backend_preconfigured` [D1] and to the sockets as tokio-tungstenite's `Connector::Rustls`. The identity key
   signs only TLS keys the hub holds. Until the hub ends TLS itself (decision 6), the statement lists none, so on the
   private path the check is the identity key alone: Serve's key is not the hub's to vouch for, and on the tailnet the
   one party that could sit on the path with another valid certificate already ends TLS there.
2. **Where the pin comes from, and where it is kept (H51).** A link sign-in is vouched: the Mac appends
   `&k=<16 random bytes, base64url>` to the approve address's fragment in its QR, the approving device sends the
   fingerprint it pinned and an HMAC of it under that key, and the Mac keeps the token only if the HMAC matches and the
   hub proves that key. A sheet sign-in pins on first use: the key the hub proves at the first sheet sign-in to an
   origin is kept only with that sign-in's token, and a token from before this addendum pins at its next start. Later
   sign-ins check the pin and never replace it. The Mac keeps it in the Keychain, one item per origin in its own
   service, beside the token; it outlives sign-out, revocation and a lost token, and takes any newer statement the core
   hands back.
3. **A mismatch stops (H52).** Another identity key, a bad proof, a statement with another signer, origin or a lower
   version, or a TLS key the statement lacks: the core names both fingerprints (for a TLS key, its SPKI hash), sends
   nothing that carries the token, and ends the feed and the relay as a 4401 does. There is no "trust anyway" and no
   "forget, then sheet": a first-use pin right after a mismatch would pin whoever caused it. The identity key never
   rotates; a new one is AC6's hard stop, recovered by the console, a phone, then the Mac's link sign-in. TLS keys rotate
   by statement: its version rises with each change of keys, the Mac takes newer ones at each identity check, and on a
   key it does not list it fetches the newest statement without the token and tries once more if the pinned key signed a
   higher version that lists it. Any failure of that fetch (an error status, an unreadable answer, a statement that does
   not admit the key) is the same stop: the server behind a refused key never decides what the original request gets
   back, so its 401 cannot sign the Mac out. The statement's origin scopes its TLS keys: the core compares it with the
   address it uses only when the statement lists keys, so a hub reached at another address is checked by its identity
   proof alone. A listed key past its `until` counts as not listed; a statement whose keys are all past refuses every key.
4. **The PKCE challenge goes in a registration's body, not in the page's address (H53).** The Mac posts
   `{codeChallenge, codeChallengeMethod: "S256", state, deviceName, installId?}` to `POST /api/cockpit/auth/sheet`,
   without a token, on the connection that passed decision 1, and opens the `<hub>/pair/app?flow=<id>` it answers; the
   core refuses an address off the hub's origin. The page sends the hub only that flow; the hub answers the Mac's name and
   its state, issues one passkey challenge per look, and binds the code to the registered challenge, name and install
   id, whatever the page's address adds. A registration lives five minutes beside the hub's flows, may prompt again, and
   its first code spends it. With an Origin it is 403: a browser sends one on every POST, the core never does, so a
   page's script cannot register a challenge. It says the device cap before any sheet (409 `limitReached`), counts as a
   passkey attempt, and a hold holds it. Gained: a code minted for this Mac redeems only with its verifier, whoever
   served the page. Not gained: a page server with a valid certificate can still ask the passkey for a sign-in of its
   own; against a party on the network that holds once the connection is TLS-pinned (decision 6).

Contract 1.9.0 carries both routes (`HubIdentityProof`, `TlsKeyStatement`, `AppSheetRequest`, `AppSheet`) and
`AppLinkState.identity`. The schema is additive over 1.8.0; behaviour is not, since the sheet's address is outside the
contract: a Mac from before this addendum cannot use a later hub's sheet, nor the reverse. Neither has shipped. Left for
later: the hub's own TLS key in the statement with its `until` (decision 6), and links with `f=` and `k=` over a door.

Libraries read on 2026-12-01, in the versions Cargo.lock holds: [D1] reqwest 0.13.5 `ClientBuilder::tls_backend_preconfigured`
("There is no semver stability on the internals of this method"); [D3] rustls 0.23.46 `ServerCertVerifier`; tokio-tungstenite
0.30.0 `Connector::Rustls` and `connect_async_tls_with_config`, https://docs.rs/tokio-tungstenite/0.30.0/tokio_tungstenite/enum.Connector.html;
rustls-platform-verifier 0.7.1 `Verifier::new`, https://docs.rs/rustls-platform-verifier/0.7.1/rustls_platform_verifier/struct.Verifier.html.

### S8b: how the link sign-in is built (2026-12-02)

The Mac starts a link request with `POST /api/cockpit/auth/link` (its name and install id, no token, limited per caller,
the three open places shared with web devices, held while an update runs). The answer is a six-digit code and
`<hub>/link#r=<id>`; the Mac appends `&k=<16 random bytes>` to that fragment for its QR. A signed-in device of the person
opens the page, types the code and passes a passkey check from the last five minutes; it sends the fingerprint it pinned
and an HMAC of it under `k`, which the hub stores beside the request (`pinned`, `proof`) and has never seen the key for.
The page names the person it signs in and labels the name supplied by the Mac beside the code field. A member may
answer a Mac's request only. Approval of a web device's request pairs it as the owner.

The approval records the vouch. Collect (`POST /api/cockpit/auth/link/{id}/collect` with the request secret) returns an
`AppToken` with a pending endpoint id, along with `AppLinkState.identity`. Later collections say `collected`. A wrong
code ends the request and collect answers `denied`. The hub creates the app endpoint and session on the first bearer
request within 60 seconds. It rechecks the approving device, the person and the six-device cap in the same transaction
that replaces an earlier endpoint for that person's install id. The session needs its own passkey check for Commands
(AC12). Migration 44 keeps the one-time collection and pending expiry in an additive table.

The Mac can end its own request by posting its secret to `/api/cockpit/auth/link/{id}/cancel`, which returns the
`cancelled` link state and immediately frees an open place. Ending a request also discards its pending collection.
`LinkSignIn.cancel()` stops polling and waits for cancellation, and dropping the handle or the polling future stops
polling and attempts cancellation in the background.

The recovery flow uses platform TLS from the start and sends only the link credentials until approval. The core
checks the HMAC under `k` and the hub's signed identity and TLS statement, including the version and key set rules
when the vouched identity matches its existing pin (H52). A different vouched key replaces an old pin on a tokenless
client. A client carrying an earlier bearer keeps that bearer's pin. The Mac installs the new pin alongside its new
token and opens the cockpit with that pair.
