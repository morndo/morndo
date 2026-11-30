# Operating lessons from running a fleet of agent sessions

November 2026. For three nights one orchestrating session coordinated about twenty coding-agent sessions across
several projects for one person: it relayed their decisions, scheduled shared resources, and kept work moving while they
slept. Morndo is meant to do exactly this job, so what went wrong there is a list of what Morndo must do well. This
note keeps the general lessons only; the incidents behind them are not repeated here.

## 1. How decisions reach the person

- **Two surfaces, chosen by presence.** When the person is at the screen, ask one question at a time in a dialog that
  shows today against after (with a real example), the cost, and the recommendation as the first option; dozens of
  decisions got answered quickly this way. When the person is away, gather the same material on one page that works
  from a phone, with a tap answer and a note per item.
- **Re-verify a question's premise right before showing it.** Older questions rot: some were already done, some rested
  on counts that had changed. The person caught every stale one. A question is re-checked against the live source
  just before it is asked, and dropped or corrected if its premise no longer holds.
- **Verified claims on decision cards.** A card that says "this keeps the old values" or gives a count must link the
  source the claim came from and re-run it before display. A claim written from memory or from a session's summary
  was wrong more than once. A card whose claims cannot be re-checked says so.
- **Only open items, everywhere.** An answered decision disappears from every list at once, and the person always
  sees which version of a list they are looking at.
- **Say who decided.** Relays keep the person's own words, marked as such, apart from what was decided under their
  delegation. Sessions rightly refused to change their own rules on relayed words that were not the person's.
- **Ask in the person's terms.** Plain words and a concrete example, never internal codes; the codes confused the
  sessions too.
- **Autonomy tiers by kind of decision.** The person delegated most calls and kept a few kinds for themselves: money,
  anything public in their name, credentials, and steps that need their hands (sign-ins, devices). Those are defaults per
  decision kind, and everything decided for them lands in a digest they can scan.
- **Hands-on steps as one link.** A sign-in or a device step comes as one link and the exact account to use.

## 2. Work that stops without anyone noticing

- **A pause needs a resume time.** A job paused during an error wave was never resumed, and the miss went unseen for
  days because a shared alert had been firing for a long time already. Every pause carries when it resumes and logs
  when it starts; every job has its own liveness alert.
- **Unattended lanes must not wait on a prompt.** A background session that runs a command needing confirmation waits
  forever, and from outside it looks busy. Morndo detects a lane that has written nothing for a few minutes, says what
  it waits on, and either surfaces that as a decision or runs the lane with a pre-approved set of safe commands.
- **Timers and watches belong to the server.** An outage dropped every timer and watch that lived inside a session;
  results that were due were never read. Durable timers survive restarts, and after an outage the person sees what was
  missed and one action resumes it. Watches are event-based, and can never match their own process.
- **Shared resources have an owner and a queue.** The screen for UI tests, simulators and production deploy windows
  were sequenced by hand. Each gets a visible holder, a queue and a release, and rollouts on shared production are
  planned as windows with their collisions shown.
- **Configured against running.** A job configured for twice the workers it actually ran left half its queue unread.
  Morndo flags a mismatch between configured and running capacity, and surfaces hard caps in code that limit work for
  everyone at once.
- **Compare the workers before blaming load.** A night of "the remote service breaks under our load" turned out to be
  a setting missing on one group of workers: that group failed almost half its calls at every rate while the group
  with the setting failed a few percent. Failure rates across workers that make the same call are compared before any
  load is stepped down.
- **Lanes clean up after themselves.** Idle test databases, finished worktrees and processes left by test runs piled
  up until someone looked. Each lane reports what it leaves on a machine and proposes its cleanup.
- **A lane's own order wins.** Reordering a lane's plan from outside (asking for a writer before its backfill) created
  duplicates its own order would have avoided. Morndo warns when an instruction reorders a lane's planned steps.
- **Answer from the evidence before asking.** Lanes asked the person things their own exports, or an earlier answer,
  already settled. A lane checks its evidence and past answers before a question leaves it.

## 3. What drives cost, and what follows

Measured on the sessions' own logs at list prices, the spend split like this:

| Driver | Share | Why |
|---|---|---|
| Cached context read again | about 57 % | Long-lived main threads re-read hundreds of thousands of tokens on every step |
| Cache written again | about 26 % | Cold turns after idling past the cache's lifetime, compactions, model switches |
| Output, thinking included | about 17 % | Some sessions ran at the highest effort |
| Helper agents, across all of the above | about 43 % | Almost all on the strongest model, because a helper with no model set inherits it |

So for Morndo:

- **Lanes per task, with their state on disk,** not one endless conversation; a fresh context per task, or compaction
  at a threshold well below the window. State on disk (plans, logs, memory) is what keeps quality across compactions.
- **The model by role,** written in the lane's definition: mechanical execution and search on the cheaper model,
  planning and the fresh review on the strong one. The quality gates (tests first, a fresh review, CI, a live check)
  carry the quality.
- **Effort per lane,** high by default and the maximum only where it is measured to help.
- **Batch messages to lanes.** Every message to an idle session starts a turn that reads its whole context, cold after
  an hour. Small messages wait for a batch, status is never broadcast, and an acknowledgement needs no reply; watchers
  run without model turns.
- **A usage panel per lane:** context per step, cold rewrites, helper spend and output, with a projection against the
  account's allowance and a warning well before it runs out (the person came close to the weekly limit twice).

## 4. Smaller rules

- **Use the clock.** Never write an estimated timestamp; relays that did ran ahead of reality.
- **No fixed clock targets.** Steps run as soon as they are ready; waiting for a set hour only slowed things down.
- **One change at a time on shared production,** with a bar set beforehand, a backup and a tested rollback for any
  data write. That caught real mistakes, a privacy bug in a retry path among them, before they shipped.
- **Secrets never sit in transcripts.** Masking missed a bare connection string once, and a key arrived pasted into a
  chat. Transcripts and logs pass a secret scrubber, and keys have a safe input path (the system keychain or a password
  manager), never the chat.
- **Check the look against the design before saying done.** Visual quality was the person's most repeated complaint
  about delivered UI; a screenshot is compared with the mock-up frame before a UI change is reported as finished.
- **Publishing is limited.** Batch updates to shared pages instead of publishing each change.

## Backlog

Each item becomes its own task with its own acceptance check:

1. Lanes per task with state on disk, and a compaction threshold per lane.
2. The model and the effort per role in the lane definition.
3. A message bus that batches messages to idle lanes, and an idle state that is not woken for status.
4. A usage panel per lane with an allowance projection and a warning.
5. A resume time for every pause and a liveness alert for every job and lane, including a lane stuck on a prompt.
6. Re-verifying a decision's premise and its claims, with their sources, right before it is shown.
7. Decisions as one-at-a-time dialogs with today against after when the person is present, a phone page when away.
8. A secret scrubber for transcripts and logs, and a safe input path for keys.
9. Durable, server-held timers and watches, with a "missed while down" summary and one resume.
10. Owners and queues for shared resources, and a window planner for rollouts on shared production.
11. Autonomy tiers per decision kind, with a digest of what was decided for the person.
12. Configured-against-running checks, surfaced caps, and per-lane cleanup reports.
