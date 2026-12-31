# 0058 — Own pages in the cockpit

Accepted, 2026-12-31.

## Context

The Manager needs to show the owner material that fits poorly in a message, such
as an inventory with pictures and order codes to copy. A link in the brief, a
decision, a task or the chat should open the page in Morndo. The agent can publish
a revision while the owner is reading.

## Decision

An own page belongs to one hub. It has a slug, a title, one UTF-8 HTML document,
the last writer's display name, and a time of last change. The slug is 1 to 64
lowercase letters, digits or hyphens, beginning with a letter or digit. The title
is one line of 1 to 120 characters. The HTML has a 4 MiB limit. Pictures go in the
document as `data:` URLs.

The agent door adds `POST /api/agent/pages`, `GET /api/agent/pages`, and
`DELETE /api/agent/pages/<slug>`. A put replaces the page at that slug. Workers
keep ownership under the credential and lane that created the page. A Manager
can replace or remove any page. Replacing a worker's page as Manager preserves
the worker's ownership and shows the Manager as the last writer. An outside
credential is refused. Page writes use the hub's update hold and in-flight count.
The hub refuses a title or document containing a fixed API-key shape, ignoring
embedded `data:` URLs in the document. Ordinary assignments can appear in examples.

Migration 53 adds one table. The store seals the title and HTML with the existing
record sealer. It admits up to 100 live pages. Reads and writes treat a page as
expired at 60 days since its last put, and the running hub sweeps expired rows
once a minute outside a hold. The JSON reader caps the wire body before parsing.
That cap allows for JSON escapes, and the decoded HTML is checked by UTF-8 byte
length before storage.

The owner reads `GET /api/cockpit/pages` and `GET /api/cockpit/pages/<slug>`. The
list is newest first and carries `slug`, `title`, `by` and `updatedAt`. The detail
adds `html` and delivers the page as filed. Page detail skips the prose
redactor, which can change valid HTML. The list, agent replies and feed still
use it. Both reads send `Cache-Control: no-store`. Members get the usual
owner-view refusal before a page lookup. The file-serving routes stay separate.
HTML is only carried in JSON. A successful put, removal or expiry sweep sends
`page.changed` with the slug to the owner's feed.

Contract 1.24.0 adds the two cockpit routes, `PageSlug`, `PageSummary`,
`PagesView`, `PageView` and the event. An earlier reader can receive it through
the unknown-event fallback. A new app can check the hub's contract version. On
an older hub it shows “This hub has no pages yet.” A reconnect reads the workspace
version before refreshing the visible page or list. A missing page on a hub
with pages is a separate case.

The Mac opens `morndo://page/<slug>` in an isolated WebKit view. The palette and
`morndo://pages` open the list. The view uses a non-persistent data store, disables
page JavaScript, and applies its own CSP and a network-blocking rule list before
loading any page. Navigation is handled by the app. A trusted click can copy text
through the app's own script, keeping paragraph and line breaks with
`data-copy-from`. Links can scroll to a fragment, open an HTTPS link in the
browser, or visit another Morndo place. The general thread stays with this view.
A feed change reloads the open page at its current scroll position and refreshes
the list.

## Consequences

The board command refuses a page with a script and nothing to show without it.
An empty page without scripts can be filed and gets a note. The command also
warns about common markup that needs changing to work inside the view.
The app's isolation rules apply to every page, including pages sent
without the command. A page is material for the owner to read. A decision still
takes its answer on the decision itself.
