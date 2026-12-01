# Pull sessions from the WSL disk image during Refresh

Status: awaiting approval. Size: small change.

## Intent

The WSL `SessionEnd` hook can be cut off when Windows shuts down, which leaves the
newest sessions only inside the distro's `ext4.vhdx`. After booting into Linux,
opening the session manager should collect them without a terminal or sudo.

## Goals

- Refresh (and page load) copies every transcript that is missing from the mirror,
  or longer in the image than in the mirror.
- No root, no extra step, no delay before the page shows what is already on disk.
- An unchanged image costs one `stat`.

## Non-goals

- Fixing the WSL hook. It becomes optional for viewing on Linux.
- Running on Windows or inside WSL, where the image is in use. Skipped there.
- Replacing `bin/pull-wsl-offline.sh`. It stays as the manual fallback.

## Anti-goals

- Writing to a disk image, for any reason.
- Deleting from the mirror, or replacing a file with a shorter one.
- A failed or interrupted pull leaving a truncated transcript behind, or being
  recorded as done.

## Constraints

- Node with no dependencies; the helper uses Python's standard library.
- System tools: `qemu-img`, `qemu-io`, `qemu-storage-daemon` (qemu-utils),
  `debugfs`, `e2fsck` (e2fsprogs) and FUSE.
- The server is a systemd user service, so everything runs unprivileged.

## Approaches

| Approach | Trade-off | |
| --- | --- | --- |
| A. Read the image during Refresh without root | Most new code | **Picked** |
| B. Only warn that the manual script is needed | Needs the same detection, and still a terminal | Rejected |
| C. Refresh runs the script through passwordless sudo | Little code, but anything running as the user could edit the script and gain root | Rejected |

## How it works

A new helper, `bin/wsl-image-sync.py`, does one pass and prints a JSON summary.

1. **Find images.** `WSL_IMAGE` if set; otherwise `<mount>/WSL/<name>/ext4.vhdx`
   on mounted NTFS drives, plus the usual `AppData` locations on a mounted Windows
   partition. The same places the manual script looks.
2. **Skip unchanged.** Compare each image's size and modification time with
   `~/.session-manager-wsl.json`. Equal means nothing to do.
3. **Open safely.** Always put a temporary qcow2 overlay on the image, replaying a
   pending VHDX log into it (`vhdx-overlay.py`). Then replay the ext4 journal into
   the overlay (`e2fsck -E journal_only`), so the last bytes before shutdown are
   included. All writes land in the overlay.
4. **Read.** Export the overlay as a file through FUSE and read it with `debugfs`:
   every `.jsonl` under each `/home/<user>/.claude/projects` and `.codex/sessions`.
5. **Copy** what is missing or longer into `remote/windows-wsl/{claude,codex}`,
   through a temporary file that is renamed when complete, keeping the image's
   modification time.
6. **Record** the image as done only if every file succeeded. Always stop the
   export and remove temporary files, also when killed.

## In the app

- `syncRemotes()` in `src/actions.mjs` runs the helper alongside the SSH pulls and
  reports it as one more remote, so the existing "remotes synced (n/n)" line, the
  failure toast and the rescan work unchanged.
- Only one pass runs at a time; a second request waits for the same result.
- It has its own timeout of 10 minutes, since a first pull copies large files.
- No image found means no entry at all. An image with missing tools is reported as
  a failure naming the tool.
- README and `CLAUDE.md` describe the new behaviour.

## Choices made here (change any)

- The ext4 journal is replayed (the manual script skips it).
- The mirror name is `windows-wsl`, overridable with `SESSION_WSL_HOST`. Several
  distros share it, as with the manual script.
- Tests go in `test/`, using small real VHDX and ext4 images built without root.

## Left to the builder

How `debugfs` is driven, the JSON shape, and the layout of the state file.
