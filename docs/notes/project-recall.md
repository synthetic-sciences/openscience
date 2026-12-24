# On-demand project recall

`recall` reads saved conversations only when the model calls it. The `all`, `history` and `outputs` scopes keep their
current-session meaning. Past sessions are listed or searched with `scope: "project"`, and opened or searched one at a time
with `session`.

## One transcript

`recall-transcript.ts` turns a session's stored messages into entries, and both search and open read those entries.
**Whatever open shows, search can find, and every match can be opened.** Keep it that way: a rule added to one side only is
how an early finding in a long turn became unreachable (#1216, #1227).

An entry is one message: its ID, turn, role, visible text, one line per tool call (name, title, status), and for a reply a
label: `final`, `interim`, `failed` or `unfinished`. Tool output, reasoning, compaction summaries, internal prompts and
ignored or synthetic parts are left out. A turn starts at a visible request and includes the runtime continuations that
follow it. Messages are read with SQL in batches of 200, selecting only these fields.

## Addresses

`from` means "start here" and is always copied from earlier output: a message ID, `msg_…@offset` inside a message longer
than a page (offsets count redacted text), or a session ID to continue a project search or list. It needs no server state.
The value also appears as `next` in the result's JSON header and metadata, because message text can quote anything.

## Selection and bounds

`Session.peers()` returns the project's main sessions from every folder, without archived and reverted ones, newest update
first. `Session.peer()` reads one. Both are read-only: they do not mark a session as validated for this folder, so writes
keep the folder check. The caller's own session and every session it descends from are excluded, so a subagent cannot read
the conversation it came from; forks of that conversation are excluded too, matched by their first message's time and
text. Unknown, archived, reverted, subagent and other-project sessions all give the same "not found" error.

| Call                      | Limit                                                              |
| ------------------------- | ------------------------------------------------------------------ |
| Open or read on           | 32 KiB, whole entries; only an entry longer than a page is split   |
| Outline of a long session | 16 KiB: the first turn and the newest                              |
| Search                    | 16 KiB, `limit` matches (default 20, maximum 100), one per message |
| Project search            | also 5 matches per session and about 2 s                           |

The limits cover the whole output, header and closing line included.

Within a session, the rarest matched words come first, each once, then the newest matches: a word that matches every step
must not bury the one that matches once. With `from`, matches are in message order. Forks copy messages under new IDs; in one
project search a copy is shown once, compared by role, times and full text.

A project search that stops early names the session to continue from. A session that alone uses up the time budget is named
and passed over, so the next page moves on. The deadline is checked between units of work; a running JavaScript regex
cannot be interrupted.

Simple patterns (`recall-regex-width.ts`) have a known maximum width and search whole messages in 64 KiB windows. Other
expressions search the first 65,536 UTF-16 units of each message, and the result says when that cut something off. This is
the one exception to the rule above.

Listing, opening and searching ask for the `recall` permission with the pattern `project`. Secrets are blanked before text
is cut. `OPENSCIENCE_DISABLE_PROJECT_MEMORY` and `OPENSCIENCE_DISABLE_PROJECT_CONFIG` turn all of it off.

## Automatic project memory

`automaticExcerpts` serves `project-memory.ts`. Nobody asked for these excerpts, so the rules are stricter: completed
exchanges only, the current folder only, 250 ms, and nothing whose excerpt held a secret.

## Verification

- Existing recall tests retain current-session history and saved-output behavior.
- Session tests check that every message shown is found, that following `next` returns each once, and that counts are exact.
- Project tests exercise query matching, persistence, isolation, source removal, labels, limits, continuing, Unicode, and
  disable switches.
- A local deterministic provider drives real `SessionPrompt` runs in independent
  processes: record a fact, make an unrelated request, then emit a project recall
  tool call. The fact is absent from the first request and system text, appears
  only in the tool response, and system messages/tool definitions remain identical
  across the sessions and tool steps. This tests routing and caching invariants,
  not a commercial model's decision to invoke recall.
