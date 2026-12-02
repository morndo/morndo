# Cockpit stand-in

Run the loopback API with `node apps/cockpit-standin/src/main.ts --module gtm --port 0`.
Select a demo person with `?as=<personId>`. Requests without a person use the workspace owner.

To run live lanes, pass `--sessiond-socket <path> --session-cwd <dir>` for a running
`morndo-sessiond`. The stand-in is for tests and development only. It has no
sign-in. With `--sessiond-socket`, anyone who can reach its loopback port,
including other local accounts, can act as the workspace owner and run commands
with the Mac user's rights through an agent. The `--allow-terminal-lanes` flag
also lets callers open login shells directly. The real hub keeps its authentication.

`--auth` turns on an opt-in auth mode for the Mac app's sign-in UI tests (off by default, and then nothing about the
stand-in changes; `src/auth.ts`). Every `/api/cockpit/*` request and both sockets then need a bearer.
`GET /api/cockpit/identity?nonce=` proves a test identity key made at start (its statement lists no TLS key), as the
hub proves its own. `POST /api/cockpit/auth/sheet` registers the sheet's S256 challenge, state, name and install id
(no Origin) and answers `<origin>/pair/app?flow=<id>`; `GET /pair/app` takes that flow and nothing else and hands back a
known test code as `morndo://auth?code&state`, bound to the registered challenge, and `POST /api/cockpit/auth/token`
checks the verifier and spends the code once. `POST /api/cockpit/auth/step-up` and `GET /step-up/app` step the session
up; `POST /api/cockpit/auth/sign-out` ends it. Test controls on the loopback port: `POST /__auth/revoke` (401 from then
on, its sockets closed 4401), `POST /__auth/step-up-next` (the next command answers 403 `step_up_required` until the
step-up page is visited), `POST /__auth/identity-change` (another identity key from then on, as a different hub) and
`GET /__auth/log` (with `bearerRequests`, every request and upgrade that carried a bearer). There is no passkey: never
expose it.

The stand-in creates a directory for each new session under the session root.
Clients open `/api/cockpit/sessions` as a WebSocket and initialize using the
session protocol. Topic and stage work rights govern access to the session.
The cockpit API files, stops, restarts and undoes lanes. Undo also stops the session.

The stand-in keeps its world in memory and stops its sessions on SIGINT or SIGTERM.
After a crash, run `morndo-session --socket <path> list` and then
`morndo-session --socket <path> stop <session-id>` for each leftover session.
The real hub keeps lanes running across its own restarts.
