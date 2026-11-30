# Cockpit comments

`GET /api/cockpit/comments?kind=topic&id=example` returns the page's comments with open threads first and the newest first within each state. Use `id` for a topic, lane or decision page. `GET /api/cockpit/comments/{id}` returns a thread, with its messages in the order they were added.

Send `comment.create`, `comment.reply`, `comment.resolve` or `comment.reopen` to `POST /api/cockpit/actions` with an `Idempotency-Key`. A successful command returns a `comment` in the command result. Replay the same command with the same key to recover its original result. A `comment.changed` feed frame carries the comment ID and page. Read that thread again to pick up the change.

An item anchor uses the kind, the identifier on its page and the label shown when the comment was written. Use the deal name when multiple deals use the same lane. Steps and checks use one-based IDs such as `step-1` and `check-1`. A section anchor uses its section ID and heading. A word anchor adds the item field name, the quoted text and the inclusive start and exclusive end as UTF-16 offsets. The server must be able to read the field to check the quote at creation. When that field changes or disappears, the original anchor stays in the thread with `wordsChanged` set and the server sends `comment.changed`.

The recipient defaults to the agent responsible for the item or to the Manager. Set `recipientId` to choose another agent. The hub addresses a lane by its cockpit ID and the Manager by `manager`. The stand-in accepts the actor IDs from the page. Resolving a thread closes it to new replies until it is reopened.

The hub keeps accepted messages in its delivery outbox for up to 24 hours. If a Manager queue submission may have reached the fleet, the hub checks for its receipt without posting it again. A retry of an uncertain direct or session send stays on its original destination.

The delivery includes a line such as `[reply c-example] [to cm-example]`. The agent adds its answer after that prefix on the same line. Keeping the `[to …]` marker lets two distinct requests receive the same answer text. Replies also accept `[reply c-example] Answer text` on its own. The hub reads lines from the recipient's window transcript and completed session conversation items. An agent can also post a JSON body with `text` to `/api/agent/comments` using its agent bearer. For a lane agent, the token must be issued in the lane's name and the `X-Morndo-Lane` header must name that lane. Repeated replies and replies to unknown or resolved comments are ignored.
