const state = {
  data: null,
  selected: new Set(),
  filters: { search: '', agent: '', location: '', status: '' },
  contentSearch: { query: '', results: null, running: false },
  detailedView: loadPref('detailedView', false),
  showHits: loadPref('showHits', true),
  sortBy: loadPref('sortBy', 'relevance'), // 'relevance' | 'newest' — only matters while searching
  expandedHits: new Set(),
  hideSubagents: true,
  expanded: null,
  transcripts: new Map(),
  lastRefresh: null,
}

function loadPref(key, fallback) {
  try {
    const raw = localStorage.getItem(`session-manager.${key}`)
    return raw === null ? fallback : JSON.parse(raw)
  } catch {
    return fallback
  }
}

function savePref(key, value) {
  try {
    localStorage.setItem(`session-manager.${key}`, JSON.stringify(value))
  } catch {
    /* private windows and blocked site data are fine; the preference just won't stick */
  }
}

const $ = (id) => document.getElementById(id)

const STATE_LABEL = {
  synced: 'Synced',
  'local-only': 'Not synced',
  'local-newer': 'Local ahead',
  'remote-newer': 'OneDrive ahead',
  'remote-only': 'OneDrive only',
  mirror: 'Mirror (read-only)',
}

// What you asked, not how many records it took to answer: one prompt is one row of
// conversation, and the assistant side is roughly a fixed multiple of it. Counting
// replies instead just measures how tool-heavy a session was.
function formatMessages(m) {
  if (!m || !m.user) return '<span class="dim">—</span>'
  return `<span title="${m.user} from you, ${m.assistant} in reply — ${m.total} messages total">${m.user}</span>`
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatWhen(iso) {
  if (!iso) return '—'
  const then = new Date(iso)
  if (Number.isNaN(then.getTime())) return '—'
  const mins = Math.round((Date.now() - then.getTime()) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  if (mins < 60 * 24) return `${Math.round(mins / 60)}h ago`
  if (mins < 60 * 24 * 30) return `${Math.round(mins / 1440)}d ago`
  return then.toLocaleDateString()
}

function toast(message, isError = false) {
  const el = $('toast')
  el.textContent = message
  el.classList.toggle('error', isError)
  el.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => {
    el.hidden = true
  }, 6000)
}

async function api(pathname, body) {
  const res = await fetch(pathname, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json()
  if (!res.ok) throw new Error(json.error || res.statusText)
  return json
}

function visibleSessions() {
  const { search, agent, location, status } = state.filters
  const needle = search.trim().toLowerCase()
  const content = state.contentSearch
  const metaHits = []
  const contentHits = []
  for (const s of state.data.sessions) {
    if (agent && s.agent !== agent) continue
    if (location && s.locationId !== location) continue
    if (status && s.status !== status) continue
    if (state.hideSubagents && s.isSubagentThread) continue
    if (!needle) {
      metaHits.push(s)
      continue
    }
    const meta = [s.title, s.cwd, s.id, s.project, s.locationLabel].filter(Boolean).join(' ').toLowerCase()
    if (meta.includes(needle)) metaHits.push(s)
    else if (state.showHits && content.query === needle && content.results?.[s.key]) contentHits.push(s)
  }
  if (!needle) return metaHits

  // state.data.sessions is already newest first.
  if (state.sortBy === 'newest') {
    const order = new Map(state.data.sessions.map((s, i) => [s.key, i]))
    return metaHits.concat(contentHits).sort((a, b) => order.get(a.key) - order.get(b.key))
  }

  // Relevance. While the full-text search is still streaming, rank only the
  // instant title/path matches and append the rest in arrival order, so rows
  // don't reshuffle under the cursor; the final ordering happens once it ends.
  const byScore = (list, withContent) =>
    list
      .map((s) => ({ s, score: relevance(s, needle, withContent ? content.results?.[s.key] : null).score }))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.s)
  if (content.running) return byScore(metaHits, false).concat(contentHits)
  return byScore(metaHits.concat(contentHits), true)
}

/**
 * The hidden relevance rank. Every weight lives here so tuning is one edit;
 * hover a result's title while searching to see how its score was built.
 */
const RANK = {
  title: 6, // query appears in the session title
  path: 2, // ...in the working directory / project
  id: 10, // query is a prefix of the session id
  wholeWord: 1.5, // multiplier on title/path when it is a whole word there
  userHit: 2, // per log2 step of matching messages *you* wrote
  agentHit: 1, // per log2 step of matching agent messages
  substringOnly: 0.5, // text matches only inside longer words count this much
  lengthDamp: 0.25, // how strongly long transcripts are damped
  early: 1.5, // bonus when one of your first prompts mentions it
  earlyWithin: 12, // ..."first" = within this many records
  recency: 1.5, // bonus for a session updated just now...
  halfLifeDays: 30, // ...halving every this many days
}

const WORD_CHAR = /[\p{L}\p{N}_]/u
function wholeWordIn(lower, needle) {
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
    if (!WORD_CHAR.test(lower[at - 1] || '') && !WORD_CHAR.test(lower[at + needle.length] || '')) return true
  }
  return false
}

function relevance(s, needle, found) {
  const parts = {}
  const field = (name, text, weight) => {
    const lower = String(text || '').toLowerCase()
    if (lower.includes(needle)) parts[name] = weight * (wholeWordIn(lower, needle) ? RANK.wholeWord : 1)
  }
  field('title', s.title, RANK.title)
  field('path', [s.cwd, s.project].filter(Boolean).join(' '), RANK.path)
  if (String(s.id || '').toLowerCase().startsWith(needle)) parts.id = RANK.id

  if (found?.hits) {
    const r = found.rank || {}
    const user = r.userHits || 0
    const agentHits = found.hits - user
    let text = RANK.userHit * Math.log2(1 + user) + RANK.agentHit * Math.log2(1 + agentHits)
    const wordShare = r.wordHits != null ? r.wordHits / found.hits : 1
    text *= RANK.substringOnly + (1 - RANK.substringOnly) * wordShare
    text /= 1 + RANK.lengthDamp * Math.log2(1 + (r.records || 0) / 500)
    parts.text = text
    if (r.firstUserHitIdx != null && r.firstUserHitIdx < RANK.earlyWithin) parts.early = RANK.early
  }

  const ageDays = s.updatedAt ? (Date.now() - Date.parse(s.updatedAt)) / 864e5 : Infinity
  if (Number.isFinite(ageDays)) parts.recent = RANK.recency * 0.5 ** (Math.max(0, ageDays) / RANK.halfLifeDays)

  const score = Object.values(parts).reduce((a, b) => a + b, 0)
  return { score, parts }
}

function rankTooltip(s) {
  const needle = state.filters.search.trim().toLowerCase()
  if (needle.length < 2) return ''
  const found = state.contentSearch.query === needle ? state.contentSearch.results?.[s.key] : null
  const { score, parts } = relevance(s, needle, found)
  const detail = Object.entries(parts)
    .map(([k, v]) => `${k} ${v.toFixed(2)}`)
    .join(' + ')
  return ` title="relevance ${score.toFixed(2)}${detail ? ` = ${detail}` : ''}"`
}

function renderStats() {
  const sessions = state.data.sessions
  const count = (status) => sessions.filter((s) => s.status === status).length
  const unsynced = count('local-only') + count('local-newer')
  $('stats').innerHTML = `
    <div class="stat"><b>${sessions.length}</b><span>sessions</span></div>
    <div class="stat ok"><b>${count('synced')}</b><span>synced</span></div>
    <div class="stat warn"><b>${unsynced}</b><span>need upload</span></div>
    <div class="stat accent"><b>${count('remote-only')}</b><span>only on OneDrive</span></div>
    <div class="stat"><b>${state.data.locations.length}</b><span>locations</span></div>
    ${state.data.emptySkipped ? `<div class="stat"><b>${state.data.emptySkipped}</b><span>empty, hidden</span></div>` : ''}`
}

/**
 * Just enough markdown for a readable conversation: fenced code, inline code,
 * bold/italic, headings and bullets. Everything is escaped first, so the
 * replacements below can never introduce markup from the transcript itself.
 */
const SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

/** Column alignment from the `|:---|---:|:--:|` row. */
function alignments(line) {
  return splitRow(line).map((cell) => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) return ' style="text-align:center"'
    if (right) return ' style="text-align:right"'
    return ''
  })
}

/** A pipe table, or null when the block is not one. */
function renderTable(lines) {
  const sep = lines.findIndex((l) => SEPARATOR.test(l))
  if (sep === -1 || sep > 1) return null
  if (!lines.some((l) => l.includes('|'))) return null

  const align = alignments(lines[sep])
  const header = sep === 1 ? splitRow(lines[0]) : null
  const body = lines.slice(sep + 1).filter((l) => l.trim())
  if (!header && !body.length) return null

  const cell = (tag, values) =>
    `<tr>${values.map((v, i) => `<${tag}${align[i] || ''}>${v}</${tag}>`).join('')}</tr>`

  const head = header ? `<thead>${cell('th', header)}</thead>` : ''
  const rows = body.map((l) => cell('td', splitRow(l))).join('')
  return `<div class="md-table-wrap"><table class="md-table">${head}<tbody>${rows}</tbody></table></div>`
}

function renderMarkdown(text) {
  const blocks = []
  let html = escapeHtml(text)

  // Pull fenced code out first so its contents are never touched by inline rules.
  html = html.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push(`<pre class="code"${lang ? ` data-lang="${lang}"` : ''}><code>${code.replace(/\n$/, '')}</code></pre>`)
    return `@@CODEBLOCK${blocks.length - 1}@@`
  })

  html = html
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|\W)\*([^*\n]+)\*/g, '$1<em>$2</em>')

  // Real block structure: spacing comes from margins alone. Mixing preserved
  // newlines (pre-wrap) with block margins is what doubled the gaps around
  // headings and lists.
  const out = html
    .split(/\n{2,}/)
    .map((block) => {
      const trimmed = block.trim()
      if (!trimmed) return ''
      if (/^@@CODEBLOCK\d+@@$/.test(trimmed)) return trimmed

      const lines = trimmed.split('\n')

      const table = renderTable(lines)
      if (table) return table

      if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
        return `<ul>${lines.map((l) => `<li>${l.replace(/^\s*[-*]\s+/, '')}</li>`).join('')}</ul>`
      }

      const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed)
      if (heading && lines.length === 1) return `<p class="md-h">${heading[2]}</p>`

      return `<p>${lines.map((l) => l.replace(/^(#{1,6})\s+/, '')).join('<br>')}</p>`
    })
    .filter(Boolean)
    .join('')

  return out.replace(/@@CODEBLOCK(\d+)@@/g, (_, i) => blocks[Number(i)])
}

/** The plain conversation: what each side actually said, nothing else. */
function renderPlainMessage(m, idx) {
  if (m.role !== 'user' && m.role !== 'assistant') return ''
  if (m.boilerplate) return ''
  const text = (m.parts || [])
    .filter((p) => p.kind === 'text')
    .map((p) => p.text)
    .join('\n\n')
    .trim()
  if (!text) return ''

  return `<div class="turn ${m.role}" data-msg-idx="${idx}">
    <div class="turn-who">${m.role === 'user' ? 'You' : 'Assistant'}${m.at ? `<span class="turn-at">${new Date(m.at).toLocaleString()}</span>` : ''}</div>
    <div class="turn-body">${renderMarkdown(text)}</div>
  </div>`
}

/** Everything the transcript holds: reasoning, tool calls and tool output too. */
function renderMessage(m, idx) {
  if (m.role === 'meta') return `<div class="msg meta-msg">${escapeHtml(m.text)}</div>`
  if (m.role === 'tool-result') return `<div class="msg tool-result"><pre>${escapeHtml(m.text)}</pre></div>`

  const parts = (m.parts || [])
    .map((p) => {
      if (p.kind === 'text') return `<div class="part">${escapeHtml(p.text)}</div>`
      if (p.kind === 'thinking') return `<div class="part thinking">${escapeHtml(p.text)}</div>`
      return `<div class="part tool"><b>${escapeHtml(p.text)}</b> <span>${escapeHtml(p.detail || '')}</span></div>`
    })
    .join('')

  return `<div class="msg ${m.role}" data-msg-idx="${idx}">
    <div class="who">${m.role === 'user' ? 'You' : 'Assistant'}${m.at ? ` · ${new Date(m.at).toLocaleString()}` : ''}</div>
    ${parts}
  </div>`
}

function renderTranscript(session) {
  const entry = state.transcripts.get(session.key)
  if (!entry) return '<div class="transcript loading">Loading transcript…</div>'
  if (entry.error) return `<div class="transcript error-text">${escapeHtml(entry.error)}</div>`

  const detailed = state.detailedView

  // Long conversations load only their head and tail, plus whatever slices were
  // fetched later (a search jump, or "load more"). Mark each hole between loaded
  // ranges where it sits in the original numbering.
  const gaps = rangeGaps(entry.ranges || [])
  const body = []
  let shown = 0
  let g = 0
  for (const m of entry.messages) {
    while (g < gaps.length && m.idx > gaps[g].to) body.push(renderGap(session.key, gaps[g++]))
    const html = detailed ? renderMessage(m, m.idx) : renderPlainMessage(m, m.idx)
    if (html) {
      body.push(html)
      shown += 1
    }
  }
  while (g < gaps.length) body.push(renderGap(session.key, gaps[g++]))

  const note = detailed
    ? `${entry.total} messages`
    : `${shown} turn${shown === 1 ? '' : 's'} shown · ${entry.total} records`

  return `<div class="transcript ${detailed ? 'detailed' : 'plain'}">
    <div class="transcript-head">
      <span>${note} · ${formatSize(entry.bytes)} · <code class="sid">${escapeHtml(session.id)}</code><button class="copy-id" data-copy="${escapeHtml(session.id)}" title="Copy session id">⧉</button></span>
      <span class="path">${escapeHtml(session.file)}</span>
    </div>
    ${body.join('') || '<div class="loading">Nothing readable in this transcript.</div>'}
  </div>`
}

const LOAD_CHUNK = 200
const JUMP_PAD = 40

/** Sorted, merged [from, to] idx ranges. */
function mergeRanges(ranges) {
  const sorted = ranges.map((r) => [...r]).sort((a, b) => a[0] - b[0])
  const out = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
    else out.push(r)
  }
  return out
}

function rangeGaps(ranges) {
  const gaps = []
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i][0] > ranges[i - 1][1] + 1) gaps.push({ from: ranges[i - 1][1] + 1, to: ranges[i][0] - 1 })
  }
  return gaps
}

function renderGap(key, gap) {
  const n = gap.to - gap.from + 1
  const both = n > LOAD_CHUNK
  const btn = (from, to, label) =>
    `<button class="gap-load" data-gap-key="${escapeHtml(key)}" data-gap-from="${from}" data-gap-to="${to}">${label}</button>`
  const buttons = both
    ? `${btn(gap.from, gap.from + LOAD_CHUNK - 1, `↓ next ${LOAD_CHUNK}`)}${btn(gap.to - LOAD_CHUNK + 1, gap.to, `↑ previous ${LOAD_CHUNK}`)}`
    : btn(gap.from, gap.to, 'load all')
  return `<div class="msg meta-msg gap">… ${n} message${n === 1 ? '' : 's'} not loaded … ${buttons}</div>`
}

/** Records which idx ranges an initial (head + tail) load covers. */
function initRanges(entry) {
  if (!entry.messages?.length) return (entry.ranges = [])
  if (!entry.dropped) return (entry.ranges = [[0, Math.max(0, entry.total - 1)]])
  const head = entry.messages.slice(0, 60) // server-side HEAD_KEEP
  const tail = entry.messages.slice(60)
  entry.ranges = mergeRanges([
    [0, head[head.length - 1].idx],
    [tail.length ? tail[0].idx : entry.total, entry.total - 1],
  ])
}

function isLoaded(entry, idx) {
  return (entry.ranges || []).some(([a, b]) => idx >= a && idx <= b)
}

/** Fetch messages [from, to] and merge them into the cached transcript. */
async function loadRange(key, from, to) {
  const entry = state.transcripts.get(key)
  const session = state.data.sessions.find((s) => s.key === key)
  if (!entry || !session || entry.error) return
  from = Math.max(0, from)
  to = Math.min(entry.total - 1, to)
  if (to < from) return
  const slice = await api('/api/transcript', { session, fromIdx: from, toIdx: to })
  const byIdx = new Map(entry.messages.map((m) => [m.idx, m]))
  for (const m of slice.messages) byIdx.set(m.idx, m)
  entry.messages = [...byIdx.values()].sort((a, b) => a.idx - b.idx)
  entry.ranges = mergeRanges([...entry.ranges, [from, to]])
}

/** Re-render without losing the reader's place inside an open transcript. */
function renderRowsKeepingScroll() {
  const before = document.querySelector('.transcript')
  const top = before ? before.scrollTop : 0
  const pageY = window.scrollY
  renderRows()
  const after = document.querySelector('.transcript')
  if (after) after.scrollTop = top
  window.scrollTo(0, pageY)
}

function renderMachineBadge(s) {
  const color = state.data.machineColors?.[s.host]
  const style = color ? ` style="background:${color.bg};color:${color.fg}"` : ''
  return `<span class="machine-badge"${style}>${escapeHtml(s.locationLabel)}</span>`
}

const HITS_PREVIEW = 3

function renderHits(key, found, needle) {
  const expanded = state.expandedHits.has(key)
  const shown = expanded ? found.snippets : found.snippets.slice(0, HITS_PREVIEW)

  const snippets = shown
    .map(
      (sn) =>
        `<div class="hit" data-hit-key="${key}" data-hit-idx="${sn.idx}"><span class="hit-role ${sn.role}">${sn.role === 'user' ? 'you' : 'agent'}</span>${highlightNeedle(sn.text, needle)}</div>`
    )
    .join('')

  const toggle =
    found.snippets.length > HITS_PREVIEW
      ? `<button class="hit-toggle ${expanded ? 'open' : ''}" data-hit-toggle="${key}" title="${expanded ? 'Show fewer' : `Show all ${found.snippets.length}`}">▸</button>`
      : ''

  return `<div class="hits"><span class="hit-count">${found.hits} match${found.hits === 1 ? '' : 'es'} in the conversation${toggle}</span>${snippets}</div>`
}

function renderRows() {
  const sessions = visibleSessions()
  const rows = sessions
    .map((s) => {
      const checked = state.selected.has(s.key) ? 'checked' : ''
      const open = state.expanded === s.key
      const sharedNote = s.shared ? `OneDrive: ${s.shared.name}` : ''
      const found = state.showHits ? state.contentSearch.results?.[s.key] : null
      const hits = found ? renderHits(s.key, found, state.contentSearch.query) : ''
      const row = `<tr class="${checked ? 'selected' : ''}" data-key="${s.key}">
        <td class="col-check"><input type="checkbox" data-key="${s.key}" ${checked}></td>
        <td class="col-expand"><button class="expander ${open ? 'open' : ''}" data-expand="${s.key}" title="Show conversation">▶</button></td>
        <td>
          <div class="title"${rankTooltip(s)}><span class="tag ${s.agent}">${s.agent}</span>${escapeHtml(s.title)}</div>
          <div class="meta">
            <code class="sid">${escapeHtml(s.id)}</code><button class="copy-id" data-copy="${escapeHtml(s.id)}" title="Copy session id">⧉</button>
            ${escapeHtml(s.cwd || s.project || '')}${sharedNote ? ` · ${escapeHtml(sharedNote)}` : ''}
          </div>
          ${hits}
        </td>
        <td>${renderMachineBadge(s)}</td>
        <td><span class="state ${s.status}">${STATE_LABEL[s.status]}</span></td>
        <td class="num">${formatMessages(s.messages)}</td>
        <td class="num">${formatSize(s.size)}</td>
        <td>${formatWhen(s.updatedAt)}</td>
      </tr>`

      if (!open) return row
      return `${row}<tr class="detail-row"><td colspan="8">${renderTranscript(s)}</td></tr>`
    })
    .join('')

  $('rows').innerHTML = rows
  renderSearchStatus()
  $('empty').hidden = sessions.length > 0 || state.contentSearch.running
  $('select-all').checked = sessions.length > 0 && sessions.every((s) => state.selected.has(s.key))
  renderActionBar()
}

function renderSearchStatus() {
  const cs = state.contentSearch
  const status = $('search-status')
  if (!status) return
  const n = Object.keys(cs.results || {}).length
  const found = `${n} session${n === 1 ? '' : 's'}`
  if (cs.running) {
    const pct = cs.totalBytes ? Math.min(99, Math.floor((100 * cs.doneBytes) / cs.totalBytes)) : 0
    status.innerHTML = `<span class="search-progress"><span style="width:${pct}%"></span></span>Searching every transcript… ${pct}%${n ? ` · ${found} so far` : ''}`
  } else if (cs.query && cs.results) {
    status.textContent = `${found} contain "${cs.query}"${cs.took ? ` · ${cs.took} ms` : ''}`
  } else status.textContent = ''
}

/** Escapes `text`, then wraps every occurrence of `needle` in a <mark>. */
function highlightNeedle(text, needle) {
  const escaped = escapeHtml(text)
  if (!needle) return escaped
  const pattern = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return escaped.replace(new RegExp(pattern, 'ig'), (m) => `<mark class="hit-highlight">${m}</mark>`)
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function selectedSessions() {
  return state.data.sessions.filter((s) => state.selected.has(s.key))
}

function renderActionBar() {
  const chosen = selectedSessions()
  $('actionbar').hidden = chosen.length === 0
  $('selection-count').textContent = `${chosen.length} selected`

  const has = (fn) => chosen.some(fn)
  $('actionbar').querySelector('[data-action="push"]').disabled = !has((s) => s.locationId !== 'shared')
  $('actionbar').querySelector('[data-action="pull"]').disabled = !has((s) => s.shared)
  $('actionbar').querySelector('[data-action="rename"]').disabled = chosen.filter((s) => s.shared).length !== 1
  $('actionbar').querySelector('[data-action="delete-shared"]').disabled = !has((s) => s.shared)
}

function renderLocationFilter() {
  const select = $('filter-location')
  const options = state.data.locations.map((l) => `<option value="${l.id}">${escapeHtml(l.label)}</option>`).join('')
  select.innerHTML = `<option value="">All locations</option>${options}<option value="shared">OneDrive only</option>`
  select.value = state.filters.location
}

function renderLastRefresh() {
  const el = $('last-refresh')
  if (!el) return
  if (!state.lastRefresh) {
    el.textContent = ''
    return
  }
  const secs = Math.round((Date.now() - state.lastRefresh) / 1000)
  const text = secs < 5 ? 'refreshed just now' : secs < 60 ? `refreshed ${secs}s ago` : `refreshed ${Math.round(secs / 60)}m ago`
  el.textContent = text
}

/** One-line summary of the remote pull that just ran, or null when nothing to say. */
function remoteSyncNote(sync) {
  if (!sync) return null
  if (sync.skipped) return { text: sync.reason || 'remotes not synced' }
  const total = sync.results.length
  if (!total) return null
  const failed = sync.results.filter((r) => !r.ok)
  if (!failed.length) return { text: `remotes synced (${total}/${total})` }
  return {
    text: `remotes synced (${total - failed.length}/${total})`,
    failed: failed.map((f) => `${f.host}: ${f.error}`).join(' · '),
  }
}

let lastRemoteNote = null
let loadToken = 0

/** Fetch the scan and redraw everything that depends on it. */
async function scan() {
  state.data = await api('/api/scan')
  state.lastRefresh = Date.now()
  const live = new Set(state.data.sessions.map((s) => s.key))
  for (const key of [...state.selected]) if (!live.has(key)) state.selected.delete(key)
  for (const key of [...state.transcripts.keys()]) if (!live.has(key)) state.transcripts.delete(key)
  for (const key of [...state.expandedHits]) if (!live.has(key)) state.expandedHits.delete(key)
  if (state.expanded && !live.has(state.expanded)) state.expanded = null
  renderStats()
  renderLocationFilter()
  renderRowsKeepingScroll()
  renderLastRefresh()
}

function renderSubtitle(extra) {
  if (!state.data) return
  const shared = state.data.shared
  const sharedText = `shared: ${shared.claude ? 'claude-sessions' : 'no claude folder'}, ${shared.codex ? 'codex/sessions' : 'no codex folder'}`
  const parts = [`${state.data.locations.length} locations`, sharedText, extra || lastRemoteNote?.text].filter(Boolean)
  $('subtitle').textContent = parts.join(' · ')
}

/**
 * Show what is already on disk first, then pull the SSH mirrors in the
 * background and rescan. Waiting for the remotes first left the page blank
 * for seconds — or up to the SSH timeout when a host is unreachable.
 */
async function load({ syncRemotes = true } = {}) {
  const token = ++loadToken
  if (!state.data) {
    $('subtitle').textContent = 'Scanning…'
    $('rows').innerHTML = '<tr class="loading-row"><td colspan="8"><span class="spinner"></span>Loading sessions…</td></tr>'
    $('empty').hidden = true
  }
  try {
    await scan()
  } catch (err) {
    $('subtitle').textContent = 'Scan failed'
    if (!state.data) $('rows').innerHTML = ''
    toast(err.message, true)
    return
  }
  if (token !== loadToken) return
  renderSubtitle(syncRemotes ? 'syncing remotes…' : null)
  if (!syncRemotes) return

  let sync = null
  try {
    sync = await api('/api/sync-remotes', {})
  } catch (err) {
    console.warn('Remote sync failed:', err.message)
  }
  if (token !== loadToken) return
  lastRemoteNote = remoteSyncNote(sync)
  if (lastRemoteNote?.failed) {
    console.warn('Remote sync failed:', lastRemoteNote.failed)
    toast(`Remote sync failed — ${lastRemoteNote.failed}`, true)
  }
  // Only rescan if a mirror actually ran; otherwise nothing on disk changed.
  if (sync?.results?.some((r) => r.ok)) {
    try {
      await scan()
    } catch (err) {
      toast(err.message, true)
    }
  }
  if (token === loadToken) renderSubtitle()
}

/**
 * Resolves to null when cancelled, otherwise to the values read out of the
 * extra fields while they are still in the DOM.
 */
function showModal({ title, body, confirmLabel, extraHtml = '', danger = false, read = () => ({}) }) {
  return new Promise((resolve) => {
    $('modal-title').textContent = title
    $('modal-body').textContent = body
    $('modal-extra').innerHTML = extraHtml
    const confirm = $('modal-confirm')
    confirm.textContent = confirmLabel
    confirm.className = danger ? 'btn danger' : 'btn primary'
    $('modal').hidden = false

    const close = (result) => {
      $('modal').hidden = true
      $('modal-extra').innerHTML = ''
      confirm.onclick = null
      $('modal-cancel').onclick = null
      resolve(result)
    }
    confirm.onclick = () => close(read())
    $('modal-cancel').onclick = () => close(null)
  })
}

function summarise(results) {
  const ok = results.filter((r) => r.ok && !r.skipped).length
  const skipped = results.filter((r) => r.skipped)
  const failed = results.filter((r) => !r.ok)
  let message = `${ok} of ${results.length} done.`
  if (skipped.length) message += `\n${skipped.length} skipped (already present — tick overwrite to replace).`
  if (failed.length) message += `\n${failed.length} failed: ${failed[0].error}`
  return { message, isError: failed.length > 0 }
}

async function runAction(action) {
  const chosen = selectedSessions()

  if (action === 'push') {
    const targets = chosen.filter((s) => s.locationId !== 'shared')
    const confirmed = await showModal({
      title: 'Sync to OneDrive',
      body: `Copy ${targets.length} session(s) to the shared folder. Sessions already saved there are updated in place.`,
      confirmLabel: 'Sync',
    })
    if (!confirmed) return
    const { results } = await api('/api/push', { sessions: targets })
    const { message, isError } = summarise(results)
    toast(message, isError)
  }

  if (action === 'pull') {
    const targets = chosen.filter((s) => s.shared)
    const agents = new Set(targets.map((s) => s.agent))
    const options = state.data.locations
      .filter((l) => agents.has(l.agent) && !l.readOnly)
      .map((l) => `<option value="${l.id}">${escapeHtml(l.label)}</option>`)
      .join('')
    if (!options) return toast('No local location matches the agent of the selected sessions.', true)

    const result = await showModal({
      title: 'Restore from OneDrive',
      body: `Copy ${targets.length} session(s) from the shared folder into a local location.`,
      confirmLabel: 'Restore',
      extraHtml: `<label>Restore into<select id="pull-target">${options}</select></label>
        <label class="check"><input type="checkbox" id="pull-overwrite"> Overwrite existing local files</label>`,
      read: () => ({ targetLocationId: $('pull-target').value, overwrite: $('pull-overwrite').checked }),
    })
    if (!result) return
    const { targetLocationId, overwrite } = result
    const { results } = await api('/api/pull', { sessions: targets, targetLocationId, overwrite })
    const { message, isError } = summarise(results)
    toast(message, isError)
  }

  if (action === 'rename') {
    const target = chosen.find((s) => s.shared)
    if (!target) return toast('Only sessions saved to OneDrive can be renamed.', true)
    if (chosen.filter((s) => s.shared).length > 1) return toast('Select a single session to rename.', true)

    const result = await showModal({
      title: 'Rename saved conversation',
      body: `This renames the folder in the shared OneDrive folder. The local transcript keeps its session id as its filename.`,
      confirmLabel: 'Rename',
      extraHtml: `<label>New name<input id="rename-input" type="text" value="${escapeHtml(target.shared.name)}"></label>`,
      read: () => ({ name: $('rename-input').value }),
    })
    if (!result) return
    const renamed = await api('/api/rename', { session: target, name: result.name })
    toast(`Renamed to "${renamed.name}".`)
  }

  if (action === 'delete-shared') {
    const targets = chosen.filter((s) => s.shared)
    const confirmed = await showModal({
      title: 'Delete from OneDrive',
      body: `Permanently delete ${targets.length} saved conversation(s) from the shared folder. This removes them from every machine once OneDrive syncs.`,
      confirmLabel: 'Delete',
      danger: true,
    })
    if (!confirmed) return
    const { results } = await api('/api/delete-shared', { sessions: targets })
    const { message, isError } = summarise(results)
    toast(message, isError)
  }

  state.selected.clear()
  await load({ syncRemotes: false })
}

/** Remove any highlight spans left over from a previous jump. */
function clearMatchMarks() {
  for (const mark of document.querySelectorAll('mark.hit-mark')) {
    const parent = mark.parentNode
    if (!parent) continue
    parent.replaceChild(document.createTextNode(mark.textContent), mark)
    parent.normalize()
  }
}

/**
 * Wrap every occurrence of `needle` inside `el` in a <mark>. Walks text nodes
 * rather than touching innerHTML, so existing markup (code, tables, links)
 * cannot be corrupted by the replacement.
 */
function markMatches(el, needle) {
  if (!needle) return 0
  const target = needle.toLowerCase()
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const nodes = []
  let node
  while ((node = walker.nextNode())) {
    if (node.nodeValue.toLowerCase().includes(target)) nodes.push(node)
  }

  let count = 0
  for (const text of nodes) {
    let rest = text
    for (;;) {
      const at = rest.nodeValue.toLowerCase().indexOf(target)
      if (at === -1) break
      const after = rest.splitText(at)
      const tail = after.splitText(target.length)
      const mark = document.createElement('mark')
      mark.className = 'hit-mark'
      mark.textContent = after.nodeValue
      after.parentNode.replaceChild(mark, after)
      count += 1
      rest = tail
    }
  }
  return count
}

function scrollToMessage(key, idx) {
  const doScroll = (attempt) => {
    const el = document.querySelector(`[data-msg-idx="${idx}"]`)
    if (!el) {
      if (attempt < 5) {
        setTimeout(() => doScroll(attempt + 1), 100)
        return
      }
      toast('Could not find that match in the transcript — it may have changed since the search.', true)
      return
    }
    document.querySelectorAll('.msg-highlight').forEach((e) => e.classList.remove('msg-highlight'))
    clearMatchMarks()
    markMatches(el, state.contentSearch.query)
    const container = el.closest('.transcript')
    if (container && container.scrollHeight > container.clientHeight) {
      const elTop = el.getBoundingClientRect().top
      const cTop = container.getBoundingClientRect().top
      container.scrollTop += elTop - cTop - 40
    } else {
      el.scrollIntoView({ block: 'center' })
    }
    el.classList.add('msg-highlight')
    setTimeout(() => {
      el.classList.remove('msg-highlight')
      document.querySelectorAll('mark.hit-mark').forEach((m) => m.classList.add('fading'))
      setTimeout(clearMatchMarks, 600)
    }, 4000)
  }
  setTimeout(() => doScroll(0), 0)
}

async function toggleExpand(key, scrollToIdx) {
  if (state.expanded === key && scrollToIdx == null) {
    state.expanded = null
    return renderRows()
  }
  state.expanded = key
  renderRows()

  if (!state.transcripts.has(key)) {
    const session = state.data.sessions.find((s) => s.key === key)
    try {
      const entry = await api('/api/transcript', { session })
      initRanges(entry)
      state.transcripts.set(key, entry)
    } catch (err) {
      state.transcripts.set(key, { error: err.message })
    }
    if (state.expanded === key) renderRows()
  }
  if (scrollToIdx == null) return
  // A match in the omitted middle of a long conversation: fetch the stretch
  // around it first, so there is something to scroll to.
  const entry = state.transcripts.get(key)
  if (entry && !entry.error && !isLoaded(entry, scrollToIdx)) {
    await loadRange(key, scrollToIdx - JUMP_PAD, scrollToIdx + JUMP_PAD)
    if (state.expanded === key) renderRows()
  }
  scrollToMessage(key, scrollToIdx)
}

async function copyId(id, button) {
  try {
    await navigator.clipboard.writeText(id)
  } catch {
    // Clipboard API can be blocked; fall back to a temporary selection.
    const field = document.createElement('textarea')
    field.value = id
    document.body.appendChild(field)
    field.select()
    document.execCommand('copy')
    field.remove()
  }
  button.textContent = '✓'
  setTimeout(() => {
    button.textContent = '⧉'
  }, 1200)
}

$('rows').addEventListener('click', (event) => {
  const gapLoad = event.target.closest('[data-gap-from]')
  if (gapLoad) {
    gapLoad.disabled = true
    gapLoad.textContent = 'loading…'
    const { gapKey, gapFrom, gapTo } = gapLoad.dataset
    loadRange(gapKey, Number(gapFrom), Number(gapTo))
      .then(renderRowsKeepingScroll)
      .catch((err) => toast(err.message, true))
    return
  }
  const hitToggle = event.target.closest('[data-hit-toggle]')
  if (hitToggle) {
    const key = hitToggle.dataset.hitToggle
    if (state.expandedHits.has(key)) state.expandedHits.delete(key)
    else state.expandedHits.add(key)
    renderRows()
    return
  }

  const hit = event.target.closest('[data-hit-key]')
  if (hit) {
    const key = hit.dataset.hitKey
    const idx = Number(hit.dataset.hitIdx)
    toggleExpand(key, idx).catch((err) => toast(err.message, true))
    return
  }

  const copy = event.target.closest('[data-copy]')
  if (copy) {
    copyId(copy.dataset.copy, copy).catch(() => toast('Could not copy to the clipboard.', true))
    return
  }

  const expander = event.target.closest('[data-expand]')
  if (expander) {
    toggleExpand(expander.dataset.expand).catch((err) => toast(err.message, true))
    return
  }

  // Only the checkbox (or its cell) changes the selection — clicking the title,
  // path or any other cell must leave it alone.
  const cell = event.target.closest('td.col-check')
  if (!cell) return
  const row = cell.closest('tr[data-key]')
  if (!row) return
  const key = row.dataset.key
  if (state.selected.has(key)) state.selected.delete(key)
  else state.selected.add(key)
  renderRows()
})

$('select-all').addEventListener('change', (event) => {
  for (const s of visibleSessions()) {
    if (event.target.checked) state.selected.add(s.key)
    else state.selected.delete(s.key)
  }
  renderRows()
})

$('clear-selection').addEventListener('click', () => {
  state.selected.clear()
  renderRows()
})

$('actionbar').addEventListener('click', (event) => {
  const action = event.target.dataset.action
  if (action) runAction(action).catch((err) => toast(err.message, true))
})

let searchTimer = null
let searchAbort = null
let renderPending = null

/** Coalesce bursts of streamed hits into one table rebuild. */
function scheduleRender() {
  if (renderPending) return
  renderPending = setTimeout(() => {
    renderPending = null
    renderRows()
  }, 120)
}

function cancelContentSearch() {
  searchAbort?.abort()
  searchAbort = null
}

async function runContentSearch(needle) {
  cancelContentSearch()
  const abort = new AbortController()
  searchAbort = abort
  const cs = { query: needle, results: {}, running: true, doneBytes: 0, totalBytes: 0, took: null }
  state.contentSearch = cs
  renderRows()

  try {
    const res = await fetch('/api/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ q: needle }),
      signal: abort.signal,
    })
    if (!res.ok || !res.body) throw new Error(res.statusText)

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        if (!line) continue
        const event = JSON.parse(line)
        if (event.type === 'start') cs.totalBytes = event.totalBytes
        else if (event.type === 'progress') {
          cs.doneBytes = event.doneBytes
          renderSearchStatus()
        } else if (event.type === 'hit') {
          cs.results[event.key] = event.found
          scheduleRender()
        } else if (event.type === 'done') cs.took = event.took
      }
    }
  } catch {
    if (abort.signal.aborted) return // a newer query took over
  }
  if (state.contentSearch !== cs) return
  cs.running = false
  searchAbort = null
  clearTimeout(renderPending)
  renderPending = null
  renderRows()
}

$('search').addEventListener('input', (e) => {
  const value = e.target.value
  state.filters.search = value
  const needle = value.trim().toLowerCase()

  clearTimeout(searchTimer)
  if (needle.length < 2) {
    cancelContentSearch()
    state.contentSearch = { query: '', results: null, running: false }
    renderRows()
    return
  }
  // Title/path matches show right away; the full-text results of the previous
  // query no longer apply, so drop them until the new search streams in.
  if (state.contentSearch.query !== needle) {
    cancelContentSearch()
    state.contentSearch = { query: '', results: null, running: false }
  }
  renderRows()
  if (state.contentSearch.query === needle) return // e.g. only whitespace changed
  // Wait for a pause in typing before scanning every transcript.
  searchTimer = setTimeout(() => runContentSearch(needle), 350)
})
for (const [id, key] of [['filter-agent', 'agent'], ['filter-location', 'location'], ['filter-status', 'status']]) {
  $(id).addEventListener('change', (e) => {
    state.filters[key] = e.target.value
    renderRows()
  })
}
$('detailed-view').addEventListener('change', (e) => {
  state.detailedView = e.target.checked
  savePref('detailedView', state.detailedView)
  renderRows()
})

$('hide-subagents').addEventListener('change', (e) => {
  state.hideSubagents = e.target.checked
  renderRows()
})
$('show-hits').addEventListener('change', (e) => {
  state.showHits = e.target.checked
  savePref('showHits', state.showHits)
  renderRows()
})
$('sort-by').addEventListener('change', (e) => {
  state.sortBy = e.target.value
  savePref('sortBy', state.sortBy)
  renderRows()
})
$('refresh').addEventListener('click', () => load())

$('detailed-view').checked = state.detailedView
$('show-hits').checked = state.showHits
$('sort-by').value = state.sortBy
load()
setInterval(renderLastRefresh, 5000)
