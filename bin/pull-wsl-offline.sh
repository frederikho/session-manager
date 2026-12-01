#!/usr/bin/env bash
# Pull Claude and Codex transcripts out of a WSL distro that lives on a Windows
# install this machine is *not* currently booted into (dual boot), and mirror them
# into remote/<host>/ like any other machine.
#
#   sudo bin/pull-wsl-offline.sh              # -> remote/windows-wsl
#   sudo bin/pull-wsl-offline.sh laptop-wsl   # -> remote/laptop-wsl
#
# Distro images are looked for on the Windows partition and, for distros that were
# moved elsewhere, in <drive>/WSL/<name>/ext4.vhdx on every mounted NTFS drive. To
# pick one yourself:
#
#   sudo WSL_IMAGE=/path/to/ext4.vhdx bin/pull-wsl-offline.sh
#
# Nothing is ever written to the Windows disk or to a distro image: the Windows
# partition is mounted ro, qemu-nbd runs --read-only, and the ext4 filesystem is
# mounted `ro,noload` so its dirty journal is left alone rather than replayed. WSL
# rarely shuts down cleanly, which also leaves the VHDX itself with a pending log;
# vhdx-overlay.py replays that into a temporary overlay, not into the image.
#
# This is a fallback, not the workflow. The intended path is a SessionEnd hook
# inside WSL that rsyncs to shared storage while the distro is running; see
# SETUP-WSL-SESSION-SYNC.md on the shared partition. Use this when that hook was
# missing and the sessions are stranded on a disk that isn't running.
set -euo pipefail

host=${1:-windows-wsl}
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script="$root/bin/$(basename "${BASH_SOURCE[0]}")"
mirror_root=${SESSION_MIRROR_ROOT:-$root/remote}
dest="$mirror_root/$host"

# Everything below needs root: modprobe, mount, qemu-nbd.
if [ "$(id -u)" -ne 0 ]; then
  exec sudo --preserve-env=WSL_IMAGE,WINDOWS_PART,SESSION_MIRROR_ROOT -- "$script" "$@"
fi

# Copy as the invoking user, not as root, so the mirror doesn't end up root-owned.
as_user() {
  if [ -n "${SUDO_USER:-}" ]; then sudo -u "$SUDO_USER" -- "$@"; else "$@"; fi
}

win_mnt=$(mktemp -d /tmp/pull-wsl-win.XXXXXX)
wsl_mnt=$(mktemp -d /tmp/pull-wsl-fs.XXXXXX)
overlay_dir=$(mktemp -d /tmp/pull-wsl-ov.XXXXXX)
nbd=""

cleanup() {
  mountpoint -q "$wsl_mnt" && umount "$wsl_mnt"
  [ -n "$nbd" ] && qemu-nbd --disconnect "$nbd" >/dev/null 2>&1
  [ "${win_owned:-0}" = 1 ] && mountpoint -q "$win_mnt" && umount "$win_mnt"
  rmdir "$wsl_mnt" 2>/dev/null || true
  rm -rf "$overlay_dir"
  [[ $win_mnt == /tmp/pull-wsl-win.* ]] && rmdir "$win_mnt" 2>/dev/null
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
  echo "→ no Windows partition found (set WINDOWS_PART=/dev/nvmeXnYpZ if there is one)"
  return 1
}

# --- 2. Find the distro images ------------------------------------------------
images=()
if [ -n "${WSL_IMAGE:-}" ]; then
  [ -f "$WSL_IMAGE" ] || { echo "WSL_IMAGE=$WSL_IMAGE is not a file" >&2; exit 1; }
  images=("$WSL_IMAGE")
else
  shopt -s nullglob
  # Not fatal: a distro moved off the system drive is found without it.
  if mount_windows; then
    images+=("$win_mnt"/Users/*/AppData/Local/Packages/*/LocalState/ext4.vhdx
             "$win_mnt"/Users/*/AppData/Local/wsl/*/ext4.vhdx)
  fi
  # `wsl --import` / `wsl --manage --move` targets. Only <drive>/WSL/<name>/, so
  # that backups kept elsewhere are not mistaken for live distros.
  while IFS= read -r mp; do
    [ -n "$mp" ] && images+=("$mp"/WSL/*/ext4.vhdx)
  done < <(findmnt -ln -t ntfs,ntfs3,fuseblk -o TARGET)
  shopt -u nullglob
fi
if [ ${#images[@]} -eq 0 ]; then
  echo "no WSL distro image (ext4.vhdx) found; is the drive holding it mounted?" >&2
  echo "otherwise name it: sudo WSL_IMAGE=/path/to/ext4.vhdx $script" >&2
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
n=0
for image in "${images[@]}"; do
  echo "→ $image ($(du -h --apparent-size "$image" | cut -f1))"

  n=$((n + 1)); overlay="$overlay_dir/$n.qcow2"
  if ! python3 -I "$root/bin/vhdx-overlay.py" "$image" "$overlay"; then
    echo "  ! cannot read $image, skipping" >&2
    continue
  fi
  if [ -e "$overlay" ]; then
    source=(--image-opts "driver=vhdx,file.driver=qcow2,file.file.filename=$overlay")
  else
    source=(-f vhdx "$image")
  fi

  nbd=$(free_nbd)
  if ! qemu-nbd --read-only --connect="$nbd" "${source[@]}"; then
    echo "  ! cannot attach $image, skipping" >&2
    nbd=""
    continue
  fi
  # The kernel needs a moment to size the device before it can be mounted.
  for _ in $(seq 20); do [ "$(cat "/sys/block/$(basename "$nbd")/size")" != "0" ] && break; sleep 0.2; done

  # WSL images are a bare ext4 filesystem; older layouts put it in a partition.
  if ! mount -o ro,noload "$nbd" "$wsl_mnt" 2>/dev/null &&
     ! mount -o ro,noload "${nbd}p1" "$wsl_mnt" 2>/dev/null; then
    echo "  ! cannot mount $image read-only, skipping" >&2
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
      # WSL can't take its only surviving copy with it. --update: nor can an older
      # image overwrite a newer copy with a shorter one.
      as_user rsync -a --update --prune-empty-dirs \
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
