// The blank a lane copies. Byte for byte the fenced template in docs/agents/decision-requests.md.
export const BRIEF_TEMPLATE: string = "---\ntopic: <the subject, a few words>\ndue: <YYYY-MM-DD, or a time with its offset>\nminutes: <minutes to read and decide, 1 to 30>\nrecommend: <the key of the option you recommend>\nblocking: <true or false; optional>\nproject: <optional>\ntask: <a board task such as T-12; optional>\nref: <the id of an item already on the manager's list, such as ny-742, or leave this line out>\n---\n\n# <Verb> option <KEY>: <what it does>\n\n## The ask\n<What you ask for, with the key numbers in bold.>\n\nAlternative: <the next best option, in one line>\nMain uncertainty: <the one thing most likely to be wrong, in one line>\n\n## Why now\n<Facts, and the date that forces the decision.>\n\n## Numbers\n| Number | Value | Checked by | Where |\n|---|---|---|---|\n| <optional section, drop if unused> | <value> | <name if checked> | <where it was checked> |\n\n## Options compared\n| Factor | A · <label> | B · <label> |\n|---|---|---|\n| Expected outcome | | |\n| Year-one cost | | |\n| Ongoing cost | | |\n| Internal effort | | |\n| Time to benefit | | |\n| Measured benefit | | |\n| Principal drawback | | |\n\nNote: <what the numbers include and leave out>\n\n## Why the recommendation\n<Why this option over the others.>\n\nAssumptions:\n- <each assumption behind a number, above all behind money>\n\nDownside case: <what happens if the assumptions are wrong>\n\n## What would change the recommendation\n<The concrete condition.>\n\n## Main risk and control\nRisk: <the main risk>\nControl: <how it is caught or limited>\n\n## What approval authorizes\nLimits:\n- <what you may spend and do>\n\nNeeds fresh approval: <what goes beyond those limits>\nReview point: <when and on what you report back>\n\n## If no decision by the due date\n<Optional: what happens then.>\n\n## Decision\n- [a] <label>\n- [b] <label>\n\n## Evidence\n- [<label>](https://…)\n\n## Examples\nExample: <optional title, drop this last section if unused>\n```\n<literal text>\n```\n";

export const TASK_TEMPLATE = `---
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
\`\`\`
<words to copy>
\`\`\`
`;
