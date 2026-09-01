#!/usr/bin/env bash
# Pull Claude and Codex transcripts out of a WSL distro that lives on a Windows
# install this machine is *not* currently booted into (dual boot), and mirror them
# into remote/<host>/ like any other machine.
#
#   sudo bin/pull-wsl-offline.sh              # -> remote/windows-wsl
#   sudo bin/pull-wsl-offline.sh laptop-wsl   # -> remote/laptop-wsl
#
# Nothing is ever written to the Windows disk or to the distro image: the NTFS
# partition is mounted ro, qemu-nbd runs --read-only, and the ext4 filesystem is
# mounted `ro,noload` so its dirty journal is read rather than replayed. That last
# flag is the whole trick — WSL rarely shuts down cleanly, and without it a dirty
# image refuses to open read-only, which is what forced the copy-the-whole-20-GB-
# image-and-repair-it rescue this script replaces.
#
# This is a fallback, not the workflow. The intended path is a SessionEnd hook
# inside WSL that rsyncs to shared storage while the distro is running; see
# SETUP-WSL-SESSION-SYNC.md on the shared partition. Use this when that hook was
# missing and the sessions are stranded on a disk that isn't running.
set -euo pipefail

host=${1:-windows-wsl}
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mirror_root=${SESSION_MIRROR_ROOT:-$root/remote}
dest="$mirror_root/$host"

# Everything below needs root: modprobe, mount, qemu-nbd.
if [ "$(id -u)" -ne 0 ]; then
  exec sudo -- "$0" "$@"
fi

# Copy as the invoking user, not as root, so the mirror doesn't end up root-owned.
as_user() {
  if [ -n "${SUDO_USER:-}" ]; then sudo -u "$SUDO_USER" -- "$@"; else "$@"; fi
}

win_mnt=$(mktemp -d /tmp/pull-wsl-win.XXXXXX)
wsl_mnt=$(mktemp -d /tmp/pull-wsl-fs.XXXXXX)
nbd=""

cleanup() {
  mountpoint -q "$wsl_mnt" && umount "$wsl_mnt"
  [ -n "$nbd" ] && qemu-nbd --disconnect "$nbd" >/dev/null 2>&1
  [ "${win_owned:-0}" = 1 ] && mountpoint -q "$win_mnt" && umount "$win_mnt"
  rmdir "$wsl_mnt" 2>/dev/null || true
  [ "${win_owned:-0}" = 1 ] && rmdir "$win_mnt" 2>/dev/null
  return 0
}
trap cleanup EXIT

# --- 1. Find and mount the Windows partition, read-only -----------------------
# Only unmount at the end what we mounted ourselves: an already-mounted Windows
# partition belongs to the user, not to this run.
win_owned=0
mount_windows() {
  if [ -n "${WINDOWS_PART:-}" ]; then
    mount -o ro "$WINDOWS_PART" "$win_mnt" || { echo "cannot mount $WINDOWS_PART" >&2; return 1; }
    win_owned=1
    return 0
  fi
  local part mp
  # A real Windows install is the NTFS volume with both Users\ and Windows\System32\;
  # the data and recovery partitions look identical to lsblk otherwise.
  while read -r part mp; do
    if [ -n "$mp" ]; then
      [ -d "$mp/Users" ] && [ -d "$mp/Windows/System32" ] || continue
      rmdir "$win_mnt"; win_mnt="$mp"
      echo "→ Windows: $part (already mounted at $mp)"
      return 0
    fi
    mount -o ro "$part" "$win_mnt" 2>/dev/null || continue
    if [ -d "$win_mnt/Users" ] && [ -d "$win_mnt/Windows/System32" ]; then
      win_owned=1
      echo "→ Windows: $part (mounted read-only)"
      return 0
    fi
    umount "$win_mnt"
  done < <(lsblk -rno NAME,FSTYPE,MOUNTPOINT | awk '$2=="ntfs" {print "/dev/"$1, $3}')
  echo "no Windows partition found; set WINDOWS_PART=/dev/nvmeXnYpZ" >&2
  return 1
}
mount_windows

# --- 2. Find the distro images ------------------------------------------------
mapfile -t images < <(ls -1 "$win_mnt"/Users/*/AppData/Local/Packages/*/LocalState/ext4.vhdx 2>/dev/null || true)
if [ ${#images[@]} -eq 0 ]; then
  echo "no WSL distro image (ext4.vhdx) under $win_mnt/Users/*/AppData/Local/Packages/" >&2
  exit 1
fi

modprobe nbd max_part=16
free_nbd() {
  local d
  for d in /dev/nbd*; do
    [ -b "$d" ] || continue
    [ "$(cat "/sys/block/$(basename "$d")/size")" = "0" ] && { echo "$d"; return 0; }
  done
  echo "no free /dev/nbd device" >&2
  return 1
}

copied=0
for image in "${images[@]}"; do
  distro=$(basename "$(dirname "$(dirname "$image")")")
  echo "→ $distro ($(du -h --apparent-size "$image" | cut -f1))"

  nbd=$(free_nbd)
  qemu-nbd --read-only --connect="$nbd" -f vhdx "$image"
  # The kernel needs a moment to size the device before it can be mounted.
  for _ in $(seq 20); do [ "$(cat "/sys/block/$(basename "$nbd")/size")" != "0" ] && break; sleep 0.2; done

  # WSL images are a bare ext4 filesystem; older layouts put it in a partition.
  if ! mount -o ro,noload "$nbd" "$wsl_mnt" 2>/dev/null &&
     ! mount -o ro,noload "${nbd}p1" "$wsl_mnt" 2>/dev/null; then
    echo "  ! cannot mount $distro read-only, skipping" >&2
    qemu-nbd --disconnect "$nbd" >/dev/null; nbd=""
    continue
  fi

  for home in "$wsl_mnt"/home/*; do
    [ -d "$home" ] || continue
    for pair in "claude:.claude/projects" "codex:.codex/sessions"; do
      agent=${pair%%:*}; src="$home/${pair#*:}"
      [ -d "$src" ] || continue
      as_user mkdir -p "$dest/$agent"
      # No --delete: the mirror only ever accumulates, so a session deleted inside
      # WSL can't take its only surviving copy with it.
      as_user rsync -a --prune-empty-dirs \
        --include='*/' --include='*.jsonl' --exclude='*' \
        "$src/" "$dest/$agent/"
      echo "  ✓ $(basename "$home") · $agent: $(find "$dest/$agent" -name '*.jsonl' | wc -l) files in mirror"
      copied=1
    done
  done

  umount "$wsl_mnt"
  qemu-nbd --disconnect "$nbd" >/dev/null; nbd=""
done

[ "$copied" = 1 ] || { echo "found no transcripts in any distro" >&2; exit 1; }
echo "✓ mirrored into $dest — visible as '$host' in the session manager"
