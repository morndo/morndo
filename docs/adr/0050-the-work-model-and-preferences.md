# ADR-0050 The work model and preferences

- **Status** Accepted, 2026-12-01.
- **Builds on** ADR-0044 (the cockpit), ADR-0046 (session lanes), ADR-0047 (the sealed record) and ADR-0048 (cockpit commands and the feed).
- **Amends** The work model and preference terms in `docs/domain.md`.

## Context

The hub's cockpit showed all lanes under the Manager and had no way to collect work into a topic. It already had a roster, board tasks, a sealed record and one owner. A project page needs stable work identity even when a window restarts or the topic changes its name.

## Decision

1. A hub serves one workspace, `office`, named by the office. Its built-in modules are Go to market (`gtm`) and Development (`dev`). Each topic and lane belongs to a module. The sidebar opens in the reader's active module, with Development as the default. Development calls its topics projects.
2. The Manager opens and renames topics through the agent door using a Manager token. `morndo-board topic add|rename|list|place` uses that door. The owner uses `morndo topics add|rename|list` on the console. Opening a topic assigns a slug from its name, with `-2`, `-3` and so on for collisions. The id survives a rename. Topics default to the `file` icon and a closed sidebar group. The hub seals the introduction and appends the opening or rename to the record in the same transaction. The Manager's writes notify the owner's cockpit feed. The console's writes notify it too: the running hub notices another connection's commit (SQLite's `data_version`), and publishes `topic.changed` for the topics that differ. The console needs no port or token for that, and works while the hub is down.
3. A session lane's stable key is its worker id. A tmux lane's stable key is its fleet-wide name, which survives a tmux server restart. Unplaced lanes sit under the Manager. The Manager can place a roster lane by name. Claude leads Claude Code sessions, the Manager leads its own lane, and the owner leads other lanes until filing has more than one person. A topic can read the doing or review task assigned to each placed lane from the board.
4. The phase-one topic page shows its introduction, the health of its lanes, tasks, the first page of history and the owner's access. A project's health reads Stuck for an offline lane, Needs you for a waiting lane, Working for an active lane and Idle otherwise. The Manager page shows working and waiting lanes and their topic names. Its asks, since lines, schedules and shared resources start empty. The drafts page starts empty.
5. The reader owns their active module, theme, chat mode, brief cadence and urgent-only interrupt preference. Layout is per reader with a device override. Pins and the last six distinct pages are per reader and module. Default presentation is Ink with strength 0 and effective glass 25, floating chat, a 280-wide sidebar and a 400-wide chat. The cadence defaults to three briefs per day with urgent-only interrupts. Preferences belong to their reader, so personal preference changes go to that reader's feed.

## Preferences

The preference slice carries out `prefs.set`, `pin.add`, `pin.remove`, `pin.move`, `recent.visit` and `module.switch`, and serves `/settings` and `/recent`. Each row is keyed by the person the command pipeline gives, which is the owner until members arrive.

1. **What is stored where.** A person's theme, chat mode, briefs per day, interrupt rule, default layout and active module sit in `cockpit_prefs` under the person. A device's layout sits under that person and device. Pins sit in `cockpit_pins` and recent pages in `cockpit_recent`, per person and module. Nothing in them is sealed: they hold choices and page ids, never text a person wrote.
2. **Defaults.** A person with nothing stored has Ink at strength 0, no glass set (effective 25), floating chat, a 280-wide sidebar, a 400-wide chat, three briefs a day and urgent-only interrupts. A theme id sent without a strength takes that theme's default strength (55, Ink 0); effective glass is the glass set, else 25 for Ink and 50 for the other themes. Sending glass as null clears it.
3. **A device's layout** is a copy of both widths, taken from what that device showed and changed by the command. A device that stored nothing shows the person's default. `?deviceId=` on `/workspace` and `/settings` picks it. A `deviceId` is 1 to 200 characters, counted as the contract counts them (code points, so 101 emoji are accepted); the command and both reads use the one check. A person keeps layouts for at most 6 devices, the device cap of AC2 in `docs/domain.md`: a layout for a seventh device replaces the one written longest ago, and writing a device again makes it the newest.
4. **No fresh passkey.** These commands only change what their reader sees, so a valid session is enough (H5). The effect and the answer kept for the Idempotency-Key are one transaction. The feed numbers the frames inside it (the next sequence numbers, nothing sent or logged yet) and sends and logs them only after it has committed, so a command that fails (the effect, sealing the answer, the commit) sends no frame and uses no number. The answer lists the frames it sent. If the process stops between the commit and the sending, the change and the answer are kept and the frames are not sent; a restart is a new epoch, so every feed reader resets and re-reads, and a repeat of the key gets the stored answer. Every frame a preference command publishes (`prefs.changed`, `brief.changed`, `pins.changed`, `module.changed`) goes to the person who sent it and no one else.
5. **Pins.** A module offers its pages (Brief, Decide and Skills; PRs in Development, Drafts in Go to market) and one pin for each of its topics, `p-<topic>` or `a-<topic>`. A person who never changed a module's pins starts with the page pins. An emptied list stays empty. The limit is 12 and the thirteenth is 409 `limitReached`. A move outside the list is 400 and a pin the module does not offer is 404. A topic whose id leaves no room for its prefix inside the contract's 200-character pin id is not offered. Decide carries the open decision count.
6. **Recent pages.** The last six distinct pages per person and module, newest first. A page is a topic or lane that exists, or a page without a record (Brief, Decide, Manager, Drafts, Skills, Settings, Pull requests). Anything else is 404 on the visit. A page that can no longer be opened is left out when the list is read, which is also where the rights slice limits it.
7. **Settings.** `/settings` lists both modules, with the person's module marked, and the four decision rules with who `you`, no daily limit and nothing used.

## Consequences

- The topics migration is additive. The updater backs up the database before migration. The previous release opens it and ignores the new table. Topics and placements are available again on a forward update.
- Placement by lane name was pulled forward from the lane-record slice (S6). It is refused with its reason unless the topic belongs to the module the lane belongs to; until lane records carry a module, every roster lane is a Development lane, so a Go to market topic takes no lane. Its history line ("filed under", "moved") stays with S6.
- The topics slice stores the Manager's placements in the existing settings table, keyed by stable lane identity. The lane-record slice takes over that data when it adds filing, sealed asks, placement history and lifecycle fields. The preference slice adds editing, pins, recent pages and device overrides.
- Topic comments use the topic view to resolve the selected words and the item. A comment goes to the lane working on the item, with the Manager as the fallback when the item has no lane.
- The preferences migration is additive. The updater backs up the database before it migrates. The previous release ignores the three tables and shows the defaults; a later update reads them again.
- Decisions, search over sealed text, stage access and status links have their own designs.

## Alternatives

- Derive topics from board tasks or lane names. Renaming a window or finishing a task would then change the identity of the page and its record.
- Show a combined sidebar for both modules. This loses the reader's module context for projects, topics and navigation.
