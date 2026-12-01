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

## Consequences

- The topics migration is additive. The updater backs up the database before migration. The previous release opens it and ignores the new table. Topics and placements are available again on a forward update.
- Placement by lane name was pulled forward from the lane-record slice (S6). It is refused with its reason unless the topic belongs to the module the lane belongs to; until lane records carry a module, every roster lane is a Development lane, so a Go to market topic takes no lane. Its history line ("filed under", "moved") stays with S6.
- The topics slice stores the Manager's placements in the existing settings table, keyed by stable lane identity. The lane-record slice takes over that data when it adds filing, sealed asks, placement history and lifecycle fields. The preference slice adds editing, pins, recent pages and device overrides.
- Topic comments use the topic view to resolve the selected words and the item. A comment goes to the lane working on the item, with the Manager as the fallback when the item has no lane.
- Decisions, search over sealed text, stage access and status links have their own designs.

## Alternatives

- Derive topics from board tasks or lane names. Renaming a window or finishing a task would then change the identity of the page and its record.
- Show a combined sidebar for both modules. This loses the reader's module context for projects, topics and navigation.
