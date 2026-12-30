# How to write a decision request

**Status:** the format for [ADR-0023](../adr/0023-decision-briefs.md). File one with `morndo-decide`.

A decision request asks the principal for one decision, with the case for it. The principal reads a three-line card
first and opens the full brief only to decide, so the brief has to stand on its own: someone who has not followed
the work reads it once and can say yes or no.

File one when the decision is the principal's: spending money, anything public or outside the team, an irreversible
step, a product or taste call. Don't file one for something you can find out by running a command, or for a choice
the team owns. Those you decide and record.

## The rules, in plain words

The hub refuses a request that breaks one of these, and says which, one line per problem.

1. **Two to six options.** Each has a key (`a`, `b`, `keep`, letters, digits, `-` and `_`, up to 16) and a label of
   at most 40 characters. "Do nothing" counts as an option when it is a real choice.
2. **One recommendation, named in the headline.** `recommend: b` in the front matter, and the headline says
   "option B". The headline names no other option.
3. **A due date,** after now, and **the minutes** it takes to read and decide (1 to 30).
4. **A table with a column for every option,** in the same order and with the same labels as the Decision list, and
   three to ten factor rows. No empty cells: write "n/a" or "none" when that is the answer. Under the table, a
   `Note:` says what the numbers include.
5. **Money needs its assumptions.** If any amount of money appears anywhere, list at least one assumption behind it.
   Every request states a downside case.
6. **Every required section of the template,** in its order, under its exact heading. A heading the template doesn't
   have is refused, so a typo never hides a section.
7. **Plain markdown in the sections:** paragraphs, lists, bold, italic, code, tables, and `https:` links. No headings
   of your own, no HTML, no images.

The hub warns when the ask has a number in bold and omits Numbers.
The hub also warns, without refusing, when there is no evidence, when the ask has no number in bold, when "Why now"
names no date, when "What would change the recommendation" has no number or date in it, or when the text takes
longer to read than your minutes say.

How to write well within the rules:

- **The headline is the answer you want,** as a sentence the principal could approve: a verb, the option, what it
  does.
- **The ask carries the numbers.** Spend, effort, time to benefit, estimated benefit, in bold. Say which numbers are
  estimates.
- **Why now is facts and the date that forces it,** not urgency words.
- **Numbers is optional.** Give one to six rows between Why now and Options compared. Who checked each number is your
  word. Name whoever else checked it. If only you did, write your own name. Say where it was checked in the last
  column. Leave Checked by and Where blank for an unchecked number.
- **What would change the recommendation is a condition someone can check:** a number crossing a line, an event on
  a date.
- **Approval authorizes is a limit you commit to:** what you will spend and do, what needs a fresh approval, and
  when you report back. Morndo records the answer; it does not enforce these limits for you.
- **One line where one line will do.** The principal reads every word.

## The template

If the item named by `ref` is missing from the manager's list, the hub marks the request settled ten minutes
after it opens unless the manager adds the item by then. A draft opens when the manager forwards it.
Restating an open request starts a fresh ten minutes. To remove a reference, withdraw the request or draft
and file it again without the `ref` line.

`morndo-decide template` prints it.

````markdown
---
topic: <the subject, a few words>
due: <YYYY-MM-DD, or a time with its offset>
minutes: <minutes to read and decide, 1 to 30>
recommend: <the key of the option you recommend>
blocking: <true or false; optional>
project: <optional>
task: <a board task such as T-12; optional>
ref: <the id of an item already on the manager's list, such as ny-742, or leave this line out>
---

# <Verb> option <KEY>: <what it does>

## The ask
<What you ask for, with the key numbers in bold.>

Alternative: <the next best option, in one line>
Main uncertainty: <the one thing most likely to be wrong, in one line>

## Why now
<Facts, and the date that forces the decision.>

## Numbers
| Number | Value | Checked by | Where |
|---|---|---|---|
| <optional section, drop if unused> | <value> | <name if checked> | <where it was checked> |

## Options compared
| Factor | A · <label> | B · <label> |
|---|---|---|
| Expected outcome | | |
| Year-one cost | | |
| Ongoing cost | | |
| Internal effort | | |
| Time to benefit | | |
| Measured benefit | | |
| Principal drawback | | |

Note: <what the numbers include and leave out>

## Why the recommendation
<Why this option over the others.>

Assumptions:
- <each assumption behind a number, above all behind money>

Downside case: <what happens if the assumptions are wrong>

## What would change the recommendation
<The concrete condition.>

## Main risk and control
Risk: <the main risk>
Control: <how it is caught or limited>

## What approval authorizes
Limits:
- <what you may spend and do>

Needs fresh approval: <what goes beyond those limits>
Review point: <when and on what you report back>

## If no decision by the due date
<Optional: what happens then.>

## Decision
- [a] <label>
- [b] <label>

## Evidence
- [<label>](https://…)

## Examples
Example: <optional title, drop this last section if unused>
```
<literal text>
```
````

## An example

Made up: the team, the numbers and the links are invented.

```markdown
---
topic: Support inbox triage
due: 2026-10-14
minutes: 4
recommend: b
project: support
---

# Approve option B: extend the in-house triage script

## The ask
Approve **$2,400** of contractor time and **6 agent-days** to extend the in-house triage script so it tags and routes
new tickets. It starts paying back in about **3 weeks** and saves an estimated **5 staff hours a week**.

Alternative: buy the hosted add-on (C) for **$180 a month**; it starts faster and costs more from month 14.
Main uncertainty: the saving comes from a two-week sample of 310 tickets.

## Why now
- Tickets waiting more than a day rose from 9 to 23 a week over the last month.
- The contractor who wrote the script has a free slot from 2026-10-20 to 2026-11-07; the next one is in January.
- A decision by 2026-10-14 keeps that slot.

## Numbers
| Number | Value | Checked by | Where |
|---|---|---|---|
| Contractor cost | $2,400 | Aster Vale | Contractor quote |
| Internal effort | 6 agent-days | | |
| Time to benefit | 3 weeks | | |
| Estimated weekly savings | 5 staff hours a week | | |
| Hosted add-on price | $180 a month | | |

## Options compared
| Factor | A · Keep manual triage | B · Extend the triage script | C · Buy a hosted add-on |
|---|---|---|---|
| Expected outcome | The backlog keeps growing at today's rate | Most tickets tagged and routed on arrival | As B, plus a reporting view |
| Year-one cost | $0 | $2,400 | $2,160 |
| Ongoing cost | 5 staff hours a week | About 1 agent-day a quarter | $180 a month |
| Internal effort | none | 6 agent-days | 2 agent-days to set up |
| Time to benefit | none | 3 weeks | 1 week |
| Measured benefit | none (the baseline) | Estimated 5 h a week, from the sample | Estimated 4 h a week, from a vendor trial |
| Principal drawback | Waiting times keep rising | We maintain the script | Ticket text leaves our systems |

Note: costs are cash only, without tax. Agent-days and staff hours are not priced.

## Why the recommendation
B gets most of C's benefit, keeps ticket text in our own systems, and costs less than C from month 14. A is right
only if the backlog shrinks by itself, and nothing in the last month points to that.

Assumptions:
- The contractor's quote of $2,400 is a fixed price (the quote is linked below).
- The saving seen in the two-week sample holds for every ticket type.

Downside case: if the saving is only 2 hours a week, B still beats A, but C's reporting view would have been worth
more; we would switch to C at the review point, having spent the $2,400.

## What would change the recommendation
If the script tags fewer than 60% of tickets correctly in its first week, stop B and choose C.

## Main risk and control
Risk: the script routes an urgent ticket to the wrong queue.
Control: for the first two weeks a person checks every ticket tagged urgent before it is routed, and the error rate
is posted daily.

## What approval authorizes
Limits:
- Up to $2,400 with the contractor, at a fixed price.
- Up to 6 agent-days on the script and its tests.

Needs fresh approval: any spend above $2,400, a new vendor, or sending ticket text outside our systems.
Review point: 2026-11-07, on tagging accuracy and hours saved, against the 60% line above.

## If no decision by the due date
The contractor's slot lapses. We keep manual triage (A) and ask again in January.

## Decision
- [a] Keep manual triage
- [b] Extend the triage script
- [c] Buy a hosted add-on

## Evidence
- [Two-week triage sample](https://example.com/triage-sample)
- [Contractor quote](https://example.com/contractor-quote)
- [Hosted add-on trial notes](https://example.com/addon-trial)
```

The principal's card for it reads:

```
SUPPORT INBOX TRIAGE                         Due Tue 14 Oct
Approve option B: extend the in-house triage script
Manager · ≈4 min · Includes spend
★ Recommended: Extend the triage script      [Read and decide]
```

## Something only the principal can do

- File a task only when no agent can do it, such as calling a shop that needs the account holder.
- One task, one thing.
- Put the exact words to send under `Copy:` in Examples.

Start with `morndo-decide template --task`. Use `morndo-decide lint task.md`, then
`morndo-decide new task.md` to file it. A worker's task is a draft until the manager forwards it.
The done button sends its words as the answer. The principal can also write an answer or ask a question.

````markdown
---
kind: task
topic: <the subject, a few words>
due: <YYYY-MM-DD, or a time with its offset>
minutes: <minutes to do it, 1 to 240>
done: <button words, optional, defaults to Done>
blocking: <true or false, optional>
project: <optional>
task: <a board task such as T-12, optional>
ref: <the id of an item already on the manager's list, such as ny-742, or leave this line out>
---

# <What to do, starting with a verb>

## Why only you
<One to three sentences.>

## Steps
1. <One step per line, one to nine steps.>

## If you do nothing
<One or two sentences.>

## Examples
Copy: <optional title, drop this last section if unused>
```
<words to copy>
```
````

## Short cards

The manager's everyday question to the principal is a card, not a brief: a few visible lines and a `[buttons …]` last
line he taps on his phone. Write it in the card file below and check it with `morndo-decide card card.md`, which
refuses a card with no recommendation, a default that is not one of the options, or, with a live risk named, options
not marked stop or continue or a default that is not a stop, warns on ids he can't read, and prints the lines to post,
the buttons line last. It files nothing and needs no hub, like `lint` and `template`: a card goes into the
conversation, not the hub's record. The relay checks a card's visible part, and the manager's `### Digest`, against
the same limits (8 lines, 120 words, no ticket numbers or hashes) and sends a long one back once.

### The card template

`morndo-decide card --template` prints it.

```markdown
Id: ny-80
Outcome: <one plain line: what is asked or what happened, no ids>
Recommend: <key of the recommended option>
Options:
- <key>: <Label> | stop
- <key>: <Label> | continue
Default: <key of the option that applies if he does not answer>
Risk: <optional: the live risk this touches, if there is one>
```

Mark each option `| stop` or `| continue` when you name a live Risk; the default must then be a stop option. The lint
never reads your wording.

### A card example

Made up.

```markdown
Id: ny-80
Outcome: The release is ready; one check from the reviewer is still open.
Recommend: hold
Options:
- hold: Hold until the check is in | stop
- merge: Merge now | continue
Default: hold
Risk: the migration has no rollback yet
```

## Examples in a decision

Use Picture: file | caption | alt alone or in place of a Today or After fence. Escape a pipe as \|.
Crop to what matters. Remove names and secrets first because the hub cannot hide them in a picture.
The caption says why it matters. The alt says what the reader learns from it.
Use up to four PNGs or JPEGs from the brief folder. Run morndo-decide show d-1 --pictures folder to save them in an existing folder.
A lane can keep pictures in five drafts. Restating a draft removes its old pictures immediately.
The hub drops pictures after 30 days in a draft or 30 days after a decision closes or changes version.
At 512 MiB of stored pictures, wait for space or file without pictures. The text stays readable.


Add one optional `## Examples` at the very end after Evidence. Drop that section from the template if unused.

A real `Example:` beats a description. Show `Today:` and `After:` together for a change in how something looks or reads.
Use `Copy:` for words the owner will paste elsewhere.

````markdown
## Examples
Example: A pickup notice
```
  Shelf C    Box 4
```
Today: The first line
```
Your parcel is ready.
```
Figure: 52 of 100 leave | Last 14 days
After:
```
Shelf C · Pickup code 4821
```
Figure: About 38 leave | Estimate, small test
Copy: The message to the depot
```
Please hold box 4 on shelf C until Friday.
```
````

Only `## Examples` treats `Figure:` as a label. Inside a fence it stays literal.
If the change has a number, give both sides a `Figure:`. Put it directly below the closing fence or the
`Picture:` line. Write a value of 1–32 characters and optionally add `|` and a note of 1–60 characters.
Keep each on one line. Write `\|` for a literal bar. The hub refuses figures that redaction would change.

Write one to six blocks in order. A pair counts as one. Use one optional title of up to 80 characters per block.
Put a fence of at least three backticks on its own line before and after each text. Close with the same count.
Each fence may start with up to three spaces. Four or more spaces make an interior line literal text.
Use a longer fence if the text contains a fence. Keep each text to 2,000 characters, with some visible text.
Spaces, tabs, blank lines and markdown stay literal. Line endings become LF. An extra blank line before the closing
fence gives a final newline. The whole brief still has a 16,384 character JSON cap. Money still needs an assumption.
Use invented or scrubbed examples. The hub refuses Copy if redaction would change the text.

For JSON add an optional top-level `blocks` array to the brief. The same three blocks look like this.

```json
[
  { "kind": "example", "title": "A pickup notice", "text": "  Shelf C    Box 4" },
  { "kind": "comparison", "title": "The first line",
    "today": { "kind": "text", "text": "Your parcel is ready.",
      "figure": { "value": "52 of 100 leave", "note": "Last 14 days" } },
    "after": { "kind": "text", "text": "Shelf C · Pickup code 4821",
      "figure": { "value": "About 38 leave", "note": "Estimate, small test" } } },
  { "kind": "copy", "title": "The message to the depot", "text": "Please hold box 4 on shelf C until Friday." }
]
```

## Filing and after

```sh
morndo-decide lint brief.md        # checks the brief's format without filing
morndo-decide new brief.md         # files it; prints its id, such as d-12
morndo-decide show d-12            # where it stands, and the answer once given
```

- **Already answered?** If `new` or `forward` shows an earlier answer, use it or pass `--again <id>` with one of the listed ids if the question is open again.
- When a script that files a recurring notice is refused because the question was already answered, it must file again with `--again <id>` or nobody is told the second time.
- **The answer comes to you** as a line in your conversation: `[tap d-12] b (Extend the triage script)` for an
  option, or `About d-12: …` when the principal answered in words. Act on it, then `morndo-decide settle d-12`.
- **The answer taken back** arrives as `[untap d-12] …`. Do not act on it; the question is open again.
- **A question under the decision** is not an answer: reply with the `[reply …]` line it carries, and settle nothing.
- **The facts changed?** `morndo-decide restate d-12 brief.md`. An answer given to the old version is refused, so
  the principal never approves something you no longer propose.
- **The question went away?** `morndo-decide withdraw d-12 --why "…"`.
- **A lane's request is a draft** for the manager, who forwards it (`forward`) or turns it down (`decline --why`),
  as with board proposals. Whether lanes may file to the principal directly is the owner's call (ADR-0023).
- **Never put a secret in a request.** It is shown on the principal's devices and kept in the hub's record.

## The instruction blocks

`morndo-decide prompt --role manager` and `--role worker` print these. A lane's prompt carries the one for its role.

<!-- prompt:manager -->
## Decision briefs

You ask the principal for a decision with `morndo-decide`. One brief, his format, every time. He reads a three-line card and opens the full brief to decide, so write it for someone who has not followed the work.

- File one when the decision is his: spending money, anything public or outside the team, an irreversible step, a product or taste call. Don't file one for something you can find out by running a command, or for a choice the team owns.
- Start from the blank: `morndo-decide template`. Check it before you file: `morndo-decide lint brief.md`. A refusal is one line per problem; fix those and lint again. Warnings do not refuse.
- For something only the principal can do, use `morndo-decide template --task` and file it with `morndo-decide new`.
- A short question for his phone is a card, not a brief: `morndo-decide card --template`, then `morndo-decide card card.md`. It refuses a card with no recommendation or, with a live Risk named, options not marked stop or continue or a default that is not a stop, warns on ids he can't read (#12, a commit hash, ny-80), and prints the card to post, buttons line last.
- File it: `morndo-decide new brief.md`. It prints an id, such as `d-12`. `morndo-decide show d-12` says where it stands.
- If filing or forwarding shows an earlier answer, use it or pass `--again <id>` with one of the listed ids if the question is open again.
- The answer arrives in your conversation as `[tap d-12] b (…)` for an option, or `About d-12: …` when he answered in his own words. Act on it, then `morndo-decide settle d-12`.
- `[untap d-12] …` means he took that answer back. Do not act on it; the question is open again. If you already acted on it, say so at once.
- A question he asks under a decision is not an answer. Answer it with the `[reply …]` line it gives you, and never settle the decision for it.
- The facts changed: `morndo-decide restate d-12 brief.md`. An answer to the old version is refused, so he never approves something you no longer propose.
- The question went away: `morndo-decide withdraw d-12 --why "…"`.
- A lane's brief is a draft. Read it (`morndo-decide list --drafts`), then `morndo-decide forward d-12` or `morndo-decide decline d-12 --why "…"`. Forwarded, you are the asker: the answer comes to you, and the card says who drafted it.
- Never put a secret in a brief. It is shown on the principal's devices and kept in the hub's record.
<!-- /prompt:manager -->

<!-- prompt:worker -->
## Decision briefs

When a decision is the principal's, write a brief and hand it to the manager. You don't file it to the principal yourself: yours is a draft until the manager forwards it.

- Start from the blank: `morndo-decide template`. Check it: `morndo-decide lint brief.md`. A refusal is one line per problem. Fix those before you file.
- For something only the principal can do, use `morndo-decide template --task` and file it with `morndo-decide new`.
- File the draft: `morndo-decide new brief.md`. Tell the manager the id. `morndo-decide list` shows your drafts.
- If filing shows an earlier answer, use it or pass `--again <id>` with one of the listed ids if the question is open again.
- The facts changed before it is forwarded: `morndo-decide restate d-12 brief.md`.
- The question went away: `morndo-decide withdraw d-12 --why "…"`.
- Don't ask the principal in your own words instead. The manager forwards the brief, and the answer comes back through him.
- Never put a secret in a brief.
<!-- /prompt:worker -->
