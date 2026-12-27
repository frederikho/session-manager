# Session Manager

GUI + CLI for browsing Claude Code and Codex transcripts across every machine (local,
WSL, SSH mirrors under `remote/`, and the shared OneDrive folder). See `README.md` for
the full picture.

## Looking up a conversation

If you're asked about a specific conversation — by session id (a uuid, or a short
prefix of one) — or need to find one by content, use the CLI directly. Don't start the
GUI server and don't pipe `sessions --json` through `jq` to filter it yourself; both of
these exist precisely to avoid that:

```
sessions get <id-or-prefix>     # -> { session, transcript } for exactly that session
  [--full]                        include boilerplate messages + the model field
                                   (both are stripped by default to save context)
  [--from-idx <n>] [--to-idx <n>]
  [--from-time <iso>] [--to-time <iso>]
                                   slice by idx or timestamp instead of the default
                                   head+tail sample; combinable with --full
sessions search "<query>" [--host <name>] [--limit <n>]
                                 # -> compact per-session snippets across every host
```

`get` searches every location (this machine, WSL distros, SSH mirrors, shared folder) by
id, so a session id from another machine's conversation still resolves here. If the
prefix is ambiguous it prints the candidates instead of guessing — pass a longer prefix.

By default `get` drops boilerplate messages (injected skill text, CLAUDE.md dumps,
system reminders — harness plumbing, not conversation content) and omits the
`boilerplate`/`model` fields from what remains, since in most sessions they're either
always-false or always-the-same-value noise repeated on every message. Pass `--full`
for the untrimmed transcript, e.g. to audit why a message was classified boilerplate,
or to see per-message model in a session that mixed models. `idx` is always present —
it's assigned in one pass over the whole file before any trimming or windowing, so
it's a stable coordinate for `--from-idx`/`--to-idx` across calls.

A large session (the default `get` still samples head + tail, not the whole file) is
better sliced with `--from-idx`/`--to-idx` or `--from-time`/`--to-time` than dumped
whole — check `transcript.total` in a first response to see how big the full file is
before deciding whether the default sample is enough.

`search` returns snippets, not full transcripts, so it stays small even with many hits;
follow up with `get <id>` on the specific session once you know which one you want.

Both are read-only, require no running server, and print only JSON to stdout.


## Moving a conversation between WSL and Ubuntu

```
sessions import <id-or-prefix> [--cwd <folder>]    # run on the machine you move TO
```

Unlike `get` and `search`, this one **writes** (into `~/.claude/projects`, never into a
mirror). It is built not to lose work: it only adds or updates a copy that is strictly
behind, backs up what it replaces, and stops without changing anything if both sides
have new messages or the conversation is open. Details in the README.

## Rescuing sessions from a Windows/WSL disk that isn't booted

Sessions written inside WSL live in the distro's `ext4.vhdx`, which no `SessionEnd`
hook can reach once you have rebooted into Linux. If that hook was missing and the
transcripts are stranded there:

```
sudo bin/pull-wsl-offline.sh [host]      # host defaults to windows-wsl
```

It attaches every `ext4.vhdx` it finds on the Windows partition (under
`Users/*/AppData/Local/`) and, for distros moved to another drive, in
`<drive>/WSL/<name>/` on any mounted NTFS drive, then rsyncs each distro user's
`.claude/projects` and `.codex/sessions` into `remote/<host>/`, where the normal
mirror discovery picks them up. Set `WSL_IMAGE=/path/to/ext4.vhdx` to name the
image yourself, or `WINDOWS_PART=/dev/nvmeXnYpZ` if the partition is guessed wrong.

Read-only at every layer (Windows NTFS `ro`, `qemu-nbd --read-only`, ext4
`ro,noload` so a dirty journal is left unreplayed; a VHDX with a pending log is
replayed into a temporary overlay by `bin/vhdx-overlay.py`, never into the image)
and it never `--delete`s or overwrites a newer file, so it cannot damage the
Windows install and cannot shrink the mirror. It is still a fallback:
the intended mechanism is the WSL-side `SessionEnd` hook in
`SETUP-WSL-SESSION-SYNC.md` on the shared partition, which copies transcripts out
while the distro is running.

## Notes
- never run git commands like git add or git commit yourself unless speficially asked for by the user. git add and commit is the user domain. 
