# The Manager’s overview sheet

Update the overview when you have reviewed the office’s work. Use the Manager’s own board credential.

```sh
morndo-board overview show
morndo-board overview push overview.json --dry
morndo-board overview push overview.json
```

`show` prints JSON with the current `version` and `sheet`. Before the first update it prints `{"sheet":null}`. Give `push` the sheet object itself. Use `-` to read it from stdin. With `--dry`, the hub checks the sheet without saving it. A push reads the current version and then replaces the whole sheet. Check for changes before pushing a file you edited earlier. If another push lands between the read and the write, reconcile with the current sheet and push again. The hub keeps the last 50 versions.

## What to write

Start with `at` (an ISO timestamp with an offset or `Z`) and a one-sentence `lede` or `null`. Include `projects`, `burns`, `shipped`, and `work` even when empty. Set `shippedSince` to an ISO timestamp with an offset or `Z` for the Shipped heading. Timestamps can be up to 40 characters.

The phone shows status lines as plain text without making links. Bare hostnames, file names, labels such as `Data:3 rows`, list markers, underscores, asterisks, backticks, and characters such as `&`, `<`, and `>` appear as typed. The hub rejects malformed Unicode, control characters, HTML tags, links such as `https://example.test` or `mailto:desk@example.test`, and credentials.

The validator accepts currency symbols and amounts as text. Keep money, decisions, and orders out of the sheet as a writing rule. Use the normal decision and task workflows for items that need action.

List projects in the order you want readers to see them. Each project needs a unique `id`, a `name`, a `topicId` or `null`, and its own `at`. Fill in the following project fields.

- `health` has `state` (`ok`, `warn`, `bad`, or `idle`) and a short `word`. `line` describes current progress. `next` has a `day` (`YYYY-MM-DD` or `null`) and a `word` of up to 80 characters for the next part's name.
- `counts` has nonnegative integers for `live`, `dated`, and `undated`. Each `strip` row has a `state` (`live`, `dated`, `open`, or `stuck`) and a `share` from 0 to 1. Use up to 30 segments. The shares may total up to 1, with a rounding tolerance of 0.005. The app draws any remainder in grey.
- `steps` lists up to six names. Each `parts` row has `name`, `line`, `step` (zero through the number of steps), `day` (date or `null`), `word`, and `state` (`live`, `day`, `none`, `stuck`, `you`, or `calm`). Keep up to 30 parts.
- `holds` has up to six `{who, what}` rows. `done` has up to ten `{what, line, at}` rows. `numbers` has up to six `{label, value, sub}` rows for non-financial metrics, with all three values written as text.

Use the project’s sheet ID in each burn’s `{project, title, detail, at}` and each shipped row’s `{project, text, at}`. Each shipped row’s `at` must be at or after `shippedSince`. The sheet can hold up to 20 projects and 60 rows in each of `burns` and `shipped`.

For work, use `{"zone":"UTC","providers":[]}` when there is no activity data. Use an IANA zone such as `Europe/Paris`. List up to six providers with a `provider` name and up to 14 `days` each. A day has a `date` and `hours`. Set `hours` to `null` if the day is unknown. Otherwise give exactly 24 values in local hour order. Use 0 to 100 for the percentage of that provider’s busiest hour in the sheet, and `null` for any unknown hour or hour that starts after the sheet’s `at` in the work zone.
For daylight-saving changes, use `null` for a skipped hour and combine both occurrences of a repeated hour in one slot capped at 100.

Text limits are measured in Unicode characters. Names, step names, provider names, `who`, `title`, and `label` allow 80 characters. Health and part words and metric `value` allow 40. Lines, the lede, `what`, `sub`, and shipped `text` allow 240. A burn’s `detail` allows 600. Project IDs, row project references, and the work zone allow 80.

## Who can read it

Link a project to its cockpit topic to share it with that topic’s readers. They can see that project’s details, burns, and shipped rows. Unlinked projects, the office lede, aggregate work activity, and the sheet version are visible to whole-office readers, including the owner and Manager. A topic reader’s ETag follows their visible view, and their response is `{"sheet":null}` when they can see no projects. Keep each shared project’s text about that project. Whole-office readers receive a notification on every save. Topic readers receive one when their view changes, including when their last project disappears. If the hub cannot read the previous sheet, it alerts everyone who could have seen a project. Notifications carry no sheet details. The hub rechecks topic access on replay.

The sheet limit is 256 KiB of UTF-8 JSON. If the hub rejects a field, the command prints a JSON Pointer such as `/sheet/projects/0/next/day`. Fix that field and run the dry check again.
