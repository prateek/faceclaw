# Orca on the glasses

Faceclaw's Orca app follows and steers the coding agents running in [Orca](https://github.com/stablyai/orca) on one or more paired computers. The glasses are for reading, short replies and explicit decisions. The phone takes the tasks that need a keyboard, a diff or a sign-in.

This file is the maintained design and its acceptance list. Change it in the same commit as the behavior. How to run the tests is in [tests/orca/README.md](../tests/orca/README.md).

## Rules

1. **One conversation.** Messages, thinking the provider shares, and tools appear in one Chat, in order. Tools arrive folded, on one line. Nothing opens or loads by itself unless the phone setting *Always expand tools* is on.
2. **The view stays where the wearer left it.** Following keeps the newest text in view. Moving back or opening a tool holds the view, and new events only change the count on `N new ↓`. Leaving, reconnecting, a phone task and a new text size all keep the held line. Older pages, replays and receipts never count as new.
3. **A press means what was on screen.** Every choice is tied to the thing it was read from. If that changes, the choice keeps its place, is struck through as *Unavailable*, and Select explains why. A request whose words change under the same revision has to be read again.
4. **Nothing is sent twice.** A write is saved on the phone before it leaves. If its answer is lost, the chat says *Checking delivery… Don't resend.*, looks for the same operation id in Orca's records, and stays locked until they settle it. Similar text, elapsed time and a missing match prove nothing.
5. **Safe choices come first.** Reviews open on *Go back*. A held or bounced Select can't pass through one.
6. **Four inputs do everything.** Up, Down, Select and Back. From the end of a chat, Down then Select replies, and Down three times then Select opens More.
7. **Names carry their computer.** Selection follows an agent's identity through reordering, refreshes and lost connections.

Granting access, changing accounts, committing and creating workspaces happen on the phone.

*Proposed, not in the accepted spec:* **Unlock replies** on the phone's delivery and terminal pages lets a person who has read the conversation lift the lock from rule 4. It sends nothing, and says first that sending again may arrive twice.

## Where things are

| Part | File in `app/apps/orca/` |
| --- | --- |
| Pairing, encryption, relay, calls | `protocol/` |
| One computer: connection, feeds, writes | `host-session.ts` |
| What became of each write | `delivery.ts` |
| Transcript, held place, counts | `conversation.ts` |
| Screens | `home.ts`, `chat.ts`, `panel.ts`, `client.ts` |
| The glasses app's thread | `orca-app.worker.ts` |
| The phone's tasks | `companion*.ts`, drawn by `app/phone-ui/orca-page.ts` |
| Messages between the two | `handoff.ts` |

Only the worker, `index.ts`, `hosts.ts`, `phone-pair.ts` and `phone-companion.ts` know about NativeScript, so the tests run everything else as it ships.

Connections last as long as the Orca window is open, so there are no alerts while it is closed. Device credentials, unproven writes and drafts are kept in the system's secure storage. Reading positions and layout are ordinary settings. Android saves both in the background, so a crash within moments of a send could lose its record.

On an iPhone, a direct connection without TLS (`ws://`) works to a private address such as `192.168.1.20` and to a Tailscale address (`100.64.0.0/10`). iOS blocks it to any other address or to a host name that isn't `.local`.

## What Orca allows a phone

Checked against Orca `cda2e156`. These limits are Orca's:

- A phone can't stop a terminal agent, rerun an automation, or add a bot item.
- It can mark one bot item read only while the item needs its owner. Orca then hides the item from Activity on every device until something new happens. Its status and question stay open. A second call, `bots.items.owner.opened`, works for any item but marks everything the bot did up to that point, so the glasses don't use it.
- A comment on an item that asks something counts as the answer. The glasses say so before posting.
- `removed` in the status feed also means *closed*. A chat is gone only when its history says the record is missing.
- A taken workspace name gets a suffix without an error, so the phone shows the name Orca used.
- Steering reaches a running turn only if the provider supports it. Otherwise Orca ends the turn first, and the glasses say so.

## Acceptance

**Unit**: scripted computers, real screens and fonts. **Trunk**: the shipping client against a real Orca host, with a scripted agent and simulated input. **App**: the built iOS app on a simulator, paired with a real Orca host. *Partly* means some of the condition is unproven, as noted. A dash means not run at that level.

Nothing here has run on glasses, on a physical phone or on Android.

| Case | Passes when | Unit | Trunk | App | Notes |
| --- | --- | --- | --- | --- | --- |
| G01 One conversation | Nothing expands by itself. Opening one tool leaves its neighbours alone. *Always expand* is a separate phone setting. | yes | yes | yes |  |
| G02 Return | Follow the end, or hold the same line with only a count changing. | yes | yes | – |  |
| G03 Changing menu | A retired Stop keeps its place, explains itself and writes nothing. | yes | yes | – |  |
| G04 Missing receipt | The chat warns and checks by itself, with no second write and no false certainty. | yes | yes | – |  |
| G05 Context | Needs You shows the last exchange and the ask. Full chat returns to the same unanswered request. | yes | yes | partly | App: the ask, not the trip to Full chat |
| G06 Four controls | From the end of a chat, two presses open a draft. More needs no key of its own. | yes | yes | yes |  |
| G07 Phone return | Inspect a tool on the phone, receive two events, and return to the same open result with two new. | yes | yes | partly | App: a typed reply and a diff, no events |
| G08 Layout | Resume, Always latest and Latest request each work, also after a restart. | yes | – | – | The restart is a new client over saved state |
| L01 Read a running turn | Read the instruction, a one-line tool and the update. Expand on purpose and fetch all output. | yes | yes | partly | App: folded only |
| L02 Watch a coordinator | Follow a named worker and return. Tell apart no shared thinking, a quiet stream and a disconnect. | partly | – | – | The walk is covered; the three silences are not compared |
| L03 Retry a tool read | A failed read keeps the summary with Retry selected. The next one replaces only that body. | yes | – | – |  |
| L04 Set up the glasses | Large text and another opening, edited offline, tried, saved and undone, with the task kept. | partly | – | – | Each part alone, not as one sequence |
| L05 Check a lost reply | One unconfirmed row, one check, one verified row. Also no proof, an interrupted check, phone lookup and restart. | yes | partly | – | Trunk: the lost answer that is then proven. Not covered: a bot chat, and Stop while locked |
| O01 Scan active agents | Selection stays on one agent through urgent rows, reordering and a lost computer. Stale rows can't act. | yes | yes | – |  |
| O02 Triage Needs You | One Select opens it, and looking answers nothing. Also CLI, approval and quota rows. | partly | partly | partly | CLI rows are not covered |
| O03 Restore a thread | Reopen with the same history. A missing chat is explained, not replaced. | yes | yes | – |  |
| O04 Navigate a project | Unfold, open a child workspace, and return to the same row. | yes | – | – |  |
| O05 Follow a worker | Its Stop expires when a request arrives, two Selects write nothing, and Back finds the caller. | yes | partly | – | Trunk: the expired Stop only |
| O06 Tell panes apart | Tell apart chat, CLI agent, shell and browser. A shell is only read, on the phone. | – | partly | – | Trunk: shell and chat |
| O07 Read older turns | Page back with the line held. A replayed page adds no rows and no count. | yes | – | – |  |
| O08 Distinguish two hosts | Like-named checkouts show their computer. Input aimed at a changed target is refused. | yes | yes | – | Trunk: refused because the computer had gone |
| O09 Reply to a bot | The reply reaches its Home Chat and no side chat. | – | yes | – |  |
| O10 Trace a bot's workers | Follow a linked worker and return. A missing one never leads to another. | yes | – | – |  |
| O11 Bot items | Read, comment, snooze and done have different effects, and newer activity stops them. | yes | yes | – | Trunk: the four effects. Unit: newer activity |
| O12 Access request | Reviewed on the phone, deferred safely, and granted only as it was read. | yes | partly | – | Trunk: only a request that is gone |
| O13 Review an approval | Exact command, separate choices, safe default, and one press is one decision. | yes | yes | yes | Only Allow once has been sent to a host |
| O14 Answer two questions | One and several choices, sent together, with the exact answers received. | – | yes | – |  |
| O15 Answered elsewhere | Select reports it was handled and sends nothing. | – | yes | – |  |
| O16 Queue or steer | Text and timing survive Back. The host shows the real queue or steer. | partly | partly | – | Not covered: an agent that takes a steer without ending its turn |
| O17 Partial paste | No second paste. Enter alone or a clear, each checked, and a changed or closed pane gets nothing. | yes | partly | – | The paste and repairs are real; the lost receipt is set up by the test |
| O18 Stop one turn | Cancel once, then stop once. Repeats do nothing. | – | partly | – | That siblings keep working is not checked |
| O19 Create a workspace | From an issue or branch, with a taken name shown and no chat started. | yes | partly | – | From an issue: unit only |
| O20 Launch a chat | Appears once in Active, Projects and Threads. A refusal is explained. | partly | partly | – | A refused launch is not covered |
| O21 Review a diff | Real files and hunks. Staging and committing stop if anything changed. | – | yes | partly | App: reading, not staging |
| O22 Browser preview | Open, resize and tap a page. With no page, say so. | – | yes | – |  |
| O23 Account quota | Fresh account state, and continuing only when valid. | yes | partly | – | A scripted agent can't reach a real limit |
| O24 Automation | The run's record beside its worker now, unchanged. | yes | partly | – | Orca's sleep action is not offered. Related items and pull requests are not shown |
| X01 Disconnect in launch | Before sending, nothing is locked. After, the one chat made is matched and none is added. | yes | yes | – | Trunk: after |
| X02 Reply while paused | The reason and the account task are shown. Nothing is sent. | yes | – | – |  |
| X03 A revised command | New words under the same revision void the old press and need a fresh review. | yes | – | – | Trunk never revises a request in place |
| X04 Hold a tool open | Leave and reopen on the same line with two new, then Latest follows with none. | yes | yes | – |  |
