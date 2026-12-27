# Import a conversation between WSL and Ubuntu

Status: approved 2026-12-01. Size: small change.

## Intent

Move a Claude Code conversation from one system to the other and keep working on
it, without ever losing work already done on either side.

## Goals

- `sessions import <id-or-prefix>`, run on the destination, makes a mirrored
  conversation resumable there and prints the resume command.
- Works in both directions, including repeated round trips.

## Non-goals

- Codex, a button in the app, native Windows.
- Merging two histories.
- Project memory, `/rewind` checkpoints, settings, project files.
- Refreshing the mirror. The command uses what the mirror already holds.

## Anti-goals

- Losing or shortening anything on the destination.
- Writing to a mirror or a disk image.
- Leaving a half-written transcript.

## Constraints

Node 18+ with no dependencies, on both systems. In WSL it runs from the shared
checkout and reads `remote/ubuntu-encrypted`.

## Approaches

| Approach | Trade-off | |
| --- | --- | --- |
| 1. Command only | Smallest, easiest to test; needs the ID | **Picked** |
| 2. Command plus app button | More convenient; more server and UI work, can follow later | Not now |

Extending Restore was ruled out (built around OneDrive, has an overwrite switch),
as was automatic importing (writes without being asked).

## How it works

**Source:** the copy of the ID in a mirror. If several mirrors hold it, the one
containing all messages of the others; if none does, stop.

**Destination:** an existing local copy of the ID, wherever it is. Otherwise the
local project folder for the mapped working directory: `/mnt/d` and `/mnt/data1`
swap, other paths stay, `--cwd <path>` overrides. Stop if that folder does not
exist, or if there are several local copies.

**Comparison:** by the IDs of user and assistant messages.

| Destination compared with source | Result |
| --- | --- |
| No copy | Copy |
| Only behind | Back up, then update |
| Same, or ahead | Change nothing |
| Both have new messages | Change nothing; for each side show the count, last time and first new prompt |

**Always stop** if the conversation is running here (`~/.claude/sessions`), or if
either transcript has an unreadable line or the source has no messages.

**Session folder** (subagents, tool results, title): touched only when copying or
updating. Missing files are added and nothing is deleted. A differing subagent
transcript follows the table above, and a conflict stops the whole import.
Other differing files are backed up and replaced.

**Writing:** decide everything first, then write. Each file goes through a
temporary file and a rename, with the main transcript last, so an interrupted
import can simply be run again. Right before replacing it, check again that the
destination is unchanged and not running.

**Backups:** `~/.claude/session-import-backups/<time>-<id>/`.

**Output:** title, source and destination, folder, source's last message time,
what happened, and the resume command. Exit code 0 unless it stopped.

## Checks

- Tests in `test/` on temporary folders cover every row and every stop.
- One real check: import a small WSL conversation, resume it as a fork, then
  remove both copies. Resuming a moved file is **not yet verified**. If it needs
  paths rewritten inside the transcript, work stops and we discuss it.
- README and `CLAUDE.md` describe the command.

## Left to the builder

Module layout, message wording, how a running process is confirmed.
