# Session Import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `sessions import <id-or-prefix>` makes a mirrored Claude Code conversation resumable on this machine without ever losing work on it.

**Architecture:** Read-only planning (compare transcripts, decide every file operation) is separate from applying the plan (backup, temporary file, rename). The CLI only formats the result.

**Tech Stack:** Node 18+ ES modules, `node:test`, no dependencies.

**Spec:** `docs/superpowers/specs/2026-12-01-session-import-design.md`

## Global Constraints

- No dependencies. Runs on Ubuntu and inside WSL; refuses on `win32`.
- Never write to a mirror (`remote/`) or a disk image. Never delete a destination file.
- Never run `git add` or `git commit` (project `CLAUDE.md`). There are no commit steps.
- The working tree has unrelated uncommitted changes. Leave them intact.
- Tests use temporary folders through `CLAUDE_CONFIG_DIR` and `SESSION_MIRROR_ROOT`; they never touch `~/.claude`.
- Backups: `<claude home>/session-import-backups/<time>-<id>/`.

## Review Focus

Each has a test in the task named.

1. Folder names with spaces and `&` map to the right project folder (Task 3).
2. A round-tripped transcript holds both `/mnt/d` and `/mnt/data1` working directories; the one matching the source's project folder counts (Task 3).
3. Look-alike paths such as `/mnt/data10` are not swapped (Task 3).
4. A leftover entry from a crashed Claude does not block an import (Task 3).
5. Imported files get a fresh modification time, so Claude's age-based cleanup does not remove them, and mode `600`, not the mirror's permissions (Task 4).

---

### Task 1: Confirm a moved transcript resumes

No product code. This comes first because a failure stops the whole plan.

- [ ] **Step 1: Pick a conversation.** The smallest `.jsonl` over 10 KB in `remote/windows-wsl/claude/*/` whose project path exists under `/mnt/data1` and whose ID is nowhere under `~/.claude/projects`.
- [ ] **Step 2: Copy** it with `cp -n` (and its session folder, if any) into the `-mnt-data1-…` project folder.
- [ ] **Step 3: Resume as a fork**, from the project's working directory, with hooks off so nothing is synced to the shared partition:

Run: `claude -p --resume <id> --fork-session --settings '{"disableAllHooks":true}' --tools "" --output-format json "Reply with the single word ok"`
Expected: exit 0, `result` is `ok`, `session_id` differs from `<id>`.

- [ ] **Step 4: Check it carried the history:** the fork's `.jsonl` contains the first message uuid of the original.
- [ ] **Step 5: Remove** only the files created in steps 2 and 3. Confirm neither ID exists under `~/.claude/projects` or `/mnt/media/claude-sessions/ubuntu-encrypted`.

If step 3 or 4 fails, stop and report the output. Do not rewrite transcript contents.

### Task 2: Compare two transcripts

**Files:**
- Create: `src/transcriptDiff.mjs`, `test/transcriptDiff.test.mjs`, `test/helpers.mjs`
- Modify: `package.json` (add `"scripts": { "test": "node --test test/*.test.mjs" }`)

**Interfaces:**
- Consumes: `isNoise(text)` from `src/parse.mjs`.
- Produces:
  - `readMessages(file): Promise<{ messages: Map<string, {role, at, text}>, badLine: number | null }>`: records of type `user` or `assistant` that have a `uuid`, in file order; sidechain and meta records included. `badLine` is the 1-based number of the first non-blank line that is not JSON.
  - `relate(source, destination): 'same' | 'dest-ahead' | 'dest-behind' | 'diverged'`
  - `newSide(mine, other): { count, lastAt, firstPrompt }`: messages in `mine` missing from `other`; `firstPrompt` is the first such user text that is not noise, else `null`.
  - `test/helpers.mjs`: `msg(uuid, role, text, extra)` returns a record; `writeJsonl(file, records)`; `tempEnv()` returns `{ home, mirrors, cleanup }` and sets both environment variables.

- [ ] **Step 1: Write the failing tests**

```js
// m(...) builds a messages Map from uuids
test('relate', () => {
  assert.equal(relate(m('a', 'b'), m('a', 'b')), 'same')
  assert.equal(relate(m('a', 'b'), m('a')), 'dest-behind')
  assert.equal(relate(m('a'), m('a', 'b')), 'dest-ahead')
  assert.equal(relate(m('a', 'b'), m('a', 'c')), 'diverged')
})
test('bookkeeping records are not messages', async () => {
  // file: msg a, {type:'mode'}, {type:'system', uuid:'s'}, msg b
  assert.deepEqual([...(await readMessages(file)).messages.keys()], ['a', 'b'])
})
test('a truncated last line is reported', async () => {
  // two valid lines followed by '{"type":"user","uu'
  assert.equal((await readMessages(file)).badLine, 3)
})
test('newSide skips tool results for the first prompt', () => {
  // mine: a, tool-result user t, user c "carry on"; other: a
  assert.deepEqual(newSide(mine, other), { count: 2, lastAt: C_TIME, firstPrompt: 'carry on' })
})
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the interfaces. Stream with `node:readline`; transcripts reach 200 MB. Keep only the first 160 characters of each text.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.

### Task 3: Plan an import (read-only)

**Files:**
- Create: `src/running.mjs`, `src/importSession.mjs`, `test/importPlan.test.mjs`
- Modify: `src/paths.mjs` (export `claudeHome()` and use it in `discoverLocations`)

**Interfaces:**
- Consumes: Task 2; `discoverLocations()`, `encodeProjectDir(cwd)`; `parseClaudeSession(file, stat)`.
- Produces:
  - `runningPid(home, sessionId): number | null`: from `<home>/sessions/*.json`. Alive means the process exists and, where `/proc/<pid>/stat` and `procStart` are available, the start time (field 22) matches.
  - `mapCwd(cwd): string`: swaps `/mnt/d` and `/mnt/data1` on whole path segments.
  - `class ImportStop extends Error { reason; details }`
  - `planImport(idOrPrefix, { cwd } = {}): Promise<Plan>`
  - `Plan = { id, title, source: { host, file, lastAt }, destination: { file, cwd }, action: 'copy' | 'update' | 'unchanged', relation: 'none' | 'same' | 'dest-ahead' | 'dest-behind', ahead: newSide result | null, files: [{ from, to, expect: { size, mtimeMs } | null }] }`
  - `files` is empty for `unchanged`, lists the main transcript last, and has `expect: null` for files absent at the destination. `ahead` is set for `dest-ahead`.

Rules (spec, "How it works"):

- Sources are Claude locations with `readOnly`; the prefix is resolved among them only. The local copy is then looked up by full ID in every project folder under `claudeHome()/projects`.
- Of several source copies, use one containing all messages of the others; on a tie, the first whose destination folder exists.
- A copy's working directory is the recorded `cwd` whose `encodeProjectDir` equals its project folder name. No match, or an encoded name over 200 characters: stop `no-folder` and suggest `--cwd`.
- Session folder `.jsonl` files follow `relate`; `dest-behind` is replaced, `same` and `dest-ahead` kept, `diverged` stops everything. A `.jsonl` with no messages on either side counts as an other file. Other files: identical skipped, otherwise included.

Stop reasons: `unsupported-platform`, `not-found`, `ambiguous` (details: candidate IDs), `mirrors-diverged`, `unreadable` (any transcript read, session folder included), `empty`, `no-folder` (details: `{ cwd }`, the folder looked for), `several-local`, `cwd-conflict` (`--cwd` differs from an existing local copy's folder), `running`, `diverged` (details: `{ source, destination }` from `newSide`).

- [ ] **Step 1: Write the failing tests.** Each builds a mirror and, where needed, a local copy with `tempEnv()`. Working directories are real temporary folders passed as `cwd`, except in the mapping tests.

```js
test('no local copy', ...)        // action 'copy', relation 'none', main transcript last, every expect null
test('local behind', ...)         // 'update', 'dest-behind'; main file expect equals its stat
test('local equal', ...)          // 'unchanged', 'same', files []
test('local ahead', ...)          // 'unchanged', 'dest-ahead', ahead.count 1
test('both continued', ...)       // rejects {reason:'diverged'}, details counts 1 and 2
test('existing local copy in another folder is the destination', ...)
test('stops', ...)                // one case per reason above except unsupported-platform and diverged
test('running conversation stops even when unchanged', ...)  // entry with process.pid
test('session folder', ...)       // new file included; identical skipped; differing meta included;
                                  // dest-ahead subagent excluded; diverged subagent rejects
test('best mirror copy wins', ...) // mirror B holds a superset of mirror A -> source.host 'B'
test('mapCwd', () => {
  assert.equal(mapCwd('/mnt/d/A & B/Solar peer effects'), '/mnt/data1/A & B/Solar peer effects')
  assert.equal(mapCwd('/mnt/data1/Code'), '/mnt/d/Code')
  assert.equal(mapCwd('/mnt/data10/x'), '/mnt/data10/x')
  assert.equal(mapCwd('/home/u'), '/home/u')
})
test('round-tripped transcript uses the folder-matching cwd', ...)
  // mirror folder encodes '/mnt/data1/p q'; records hold '/mnt/d/p q' first, then '/mnt/data1/p q'
  // -> rejects {reason:'no-folder'} with details.cwd '/mnt/d/p q'
test('a dead process does not block', ...)  // entry with pid of an exited child -> resolves
```

- [ ] **Step 2: Run** `npm test`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** `runningPid`, `mapCwd` and `planImport`. `planImport` writes nothing. Scan folders directly, not with `scanAll()`, which hides empty sessions and writes a cache.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.

### Task 4: Apply a plan

**Files:**
- Modify: `src/importSession.mjs`
- Test: `test/importApply.test.mjs`

**Interfaces:**
- Produces: `applyImport(plan): { backupDir: string | null }`. Throws `ImportStop` with reason `running` or `changed`.

Order: check every destination against `expect` and check `runningPid`; then for each file back up an existing destination (path relative to the projects folder), copy to `<to>.import-tmp`, set mode `0o600` and the current time, rename. Repeat both checks immediately before the main transcript's rename. Remove the temporary file on any failure.

- [ ] **Step 1: Write the failing tests**

```js
test('copy makes an identical transcript and session folder', ...)  // bytes equal; backupDir null
test('update backs up what it replaces', ...)   // backup holds the old bytes
test('destination-only files survive', ...)
test('mirror is untouched', ...)                // bytes and mtimes of every source file unchanged
test('destination changed after planning', ...) // append a line; throws 'changed'; nothing written
test('file appeared after planning', ...)       // 'changed'
test('started running after planning', ...)     // 'running'; nothing written
test('failure midway leaves main transcript intact and a rerun completes', ...)
  // delete one planned source file before apply; assert old main bytes, no *.import-tmp; restore, replan, apply
test('fresh mtime and mode 600', ...)
  // source mtime 2020-01-01, mode 0o755 -> mtime within 60 s of now, (mode & 0o777) === 0o600
```

- [ ] **Step 2: Run** `npm test`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** `applyImport`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.

### Task 5: Command and documentation

**Files:**
- Modify: `bin/sessions.mjs` (command and `--help`), `README.md`, `CLAUDE.md`
- Test: `test/importCli.test.mjs`

**Interfaces:**
- Consumes: `planImport`, `applyImport`, `ImportStop`.
- Produces: `sessions import <id-or-prefix> [--cwd <path>]`, plain text.

Output, in order: title; `<host> → this machine`; `Folder:`; `Last message in source:` (local time); one outcome line (`Copied. No earlier copy here.` / `Updated. Backup: <dir>` / `Already up to date. Nothing changed.` / `This copy has <n> newer messages. Nothing changed.`); `Continue with:  cd '<cwd>' && claude --resume <id>`, shell-quoted.

A stop prints the reason to stderr and exits 1. `diverged` also prints, for source and destination, the count, last time and first new prompt, then `Nothing changed.`

- [ ] **Step 1: Write the failing tests** (spawn `bin/sessions.mjs` with the temporary environment)

```js
test('import copies and prints the resume command', ...)
  // status 0; stdout has 'Copied. No earlier copy here.' and `claude --resume ${id}`
test('second run changes nothing', ...)     // status 0; 'Already up to date. Nothing changed.'
test('diverged exits 1 and reports both sides', ...)  // stderr has both first prompts and 'Nothing changed.'
test('missing id', ...)                     // status 1; stderr starts with 'Usage: sessions import'
```

- [ ] **Step 2: Run** `npm test`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** `cmdImport` beside `cmdGet`; handle `import` before the server starts.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Document.** README: a section with the command, run it on the destination, the result table, backups, what is not carried over, and from WSL `cd /mnt/d/Code/session-manager && node bin/sessions.mjs import <id>`. `CLAUDE.md`: a short entry; note that this command writes, unlike `get` and `search`.
- [ ] **Step 6: Check against real data without writing to `~/.claude`.**

Run: `CLAUDE_CONFIG_DIR=<empty scratch folder> node bin/sessions.mjs import 5ab88acb`
Expected: `Copied. No earlier copy here.`, folder `/mnt/data1/Meine-Dateien/Promotion/Projekte/Solar peer effects`; the copied `.jsonl` matches the mirror under `cmp`.
