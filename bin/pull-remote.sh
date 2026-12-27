#!/usr/bin/env bash
# Mirror another machine's Claude and Codex transcripts into remote/<host>/ so the
# session manager can list and search them alongside the local ones.
#
#   bin/pull-remote.sh solar-panels-h
#
# A second Claude account on the same machine lives in its own config dir
# (CLAUDE_CONFIG_DIR, e.g. ~/.claude-farhan). Name it as <host>+<config-dir>, without the leading dot:
#
#   bin/pull-remote.sh 'solar-panels-h-cmd+claude-farhan'
#
# which mirrors ~/.claude-farhan/projects into remote/solar-panels-h-cmd+claude-farhan/claude.
# Only Claude transcripts are pulled for such accounts; Codex stays with the default.
#
# The mirror is read-only: the tool refuses to restore into it, and --delete means
# a session removed upstream disappears here too.
set -euo pipefail

if [ -z "${1:-}" ]; then
  echo "usage: $(basename "$0") <ssh-host>[+<config-dir>] [more-hosts...]" >&2
  exit 1
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Non-interactive: a GUI-triggered pull has no tty to answer a password or
# host-key prompt, so fail fast with a clear error instead of hanging until
# the caller's timeout kills us.
ssh_opts="ssh -o ConnectTimeout=10 -o BatchMode=yes"

for name in "$@"; do
  if [[ "$name" == *+* ]]; then
    # Second Claude account: <ssh-host>+<config-dir under the remote home>.
    host=${name%%+*}
    config_dir=.${name#*+}
    if [ -z "$host" ] || [ "$config_dir" = "." ] || [[ "$config_dir" == */* ]]; then
      echo "✗ $name: expected <ssh-host>+<config-dir>, e.g. solar-panels-h-cmd+claude-farhan" >&2
      exit 1
    fi
    dest="$root/remote/$name"
    mkdir -p "$dest/claude"

    echo "→ $name: Claude transcripts from ~/$config_dir"
    rsync -az --delete --prune-empty-dirs \
      -e "$ssh_opts" \
      --include='*/' --include='*.jsonl' --exclude='*' \
      "$host:$config_dir/projects/" "$dest/claude/"

    echo "✓ $name mirrored into remote/$name"
    continue
  fi

  host=$name
  dest="$root/remote/$host"
  mkdir -p "$dest/claude" "$dest/codex"

  echo "→ $host: Claude transcripts"
  rsync -az --delete --prune-empty-dirs \
    -e "$ssh_opts" \
    --include='*/' --include='*.jsonl' --exclude='*' \
    "$host:.claude/projects/" "$dest/claude/"

  echo "→ $host: Codex transcripts"
  rsync -az --delete --prune-empty-dirs \
    -e "$ssh_opts" \
    --include='*/' --include='*.jsonl' --exclude='*' \
    "$host:.codex/sessions/" "$dest/codex/"

  echo "✓ $host mirrored into remote/$host"
done
