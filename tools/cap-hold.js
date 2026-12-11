'use strict'
// tools/cap-hold.js - HOLD ALL LEASING WHILE THE PLAN IS AT ITS 5-HOUR LIMIT (2026-12-11).
//
// WHY THIS EXISTS
// The fleet runs on one Claude plan. When it hits its 5-hour limit, Claude Code writes a
// synthetic assistant message into every live session ("You've hit your 5-hour limit ·
// resets 2:30pm (Australia/Brisbane)") and every chat stops mid-task. Measured 2026-12-11
// over 4 days of transcripts: 149 sessions ended on that banner, 100 of them FoodFilled
// build chats, across five cap windows (12-10 07:36, 08:44, 15:02, 19:11Z; 12-11 00:35Z).
// The scheduler kept leasing straight into the cap: from 19:11 to 23:27Z it opened a new
// worker tab every 3 to 4 minutes and each one died on the banner the moment it started.
//
// The signal existed and nothing on the lease path read it:
//   - the usage endpoint carries a 5-hour (session) row ONLY while that cap binds: the
//     failover canary read tate@ used_5h 1.0, capped, at 2026-12-10T22:17Z, and after the
//     lift at 01:20Z on 12-11 the `limits` list held only the two weekly rows with
//     five_hour at 0 and no reset. The pace governor brakes on the weekly figure alone,
//     so that reading never reached a lease decision;
//   - real-limit-watch.js, the only 5-hour watcher, runs inside usage-poller, which is
//     held down on purpose (board 2502a396), and its regex matched
//     /You've hit your (session|weekly) limit/ while the banner now says "5-hour limit".
// The banner in the transcripts is the most direct signal (it also carries the reset
// time), and this module reads it.
//
// WHAT IT DOES
// scan() reads the tail of every transcript touched in the last WINDOW_MS and returns the
// newest synthetic cap banner plus the newest REAL (non-synthetic) assistant message.
// decide() holds while the banner's reset time is in the future, and lifts early the
// moment any chat produces real output after the banner (the cap lifted: a plan change,
// extra usage, or a reset that came early). Fail-OPEN: any error means no hold.

const fs = require('fs')
const path = require('path')
const os = require('os')

const WINDOW_MS = 6 * 3600e3          // a 5-hour window plus slack
const TAIL_BYTES = 96 * 1024          // a cap banner is the last event of a capped session
const LIFT_MARGIN_MS = 60 * 1000      // a response already streaming when the cap hit may land just after it
const FALLBACK_HOLD_MS = 5 * 3600e3   // unparseable reset text: assume a full window
const MAX_HOLD_MS = 8 * 24 * 3600e3   // never trust a parsed reset further out than a week and a bit
const CACHE_TTL_MS = 60 * 1000
const CAP_RE = /You['’]ve hit your ([A-Za-z0-9 -]+?) limit/
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 }
// Fixed-offset zones only. Brisbane has no daylight saving, and it is the host zone.
const ZONE_OFFSET_MIN = { 'Australia/Brisbane': 600, 'UTC': 0, 'Etc/UTC': 0 }

function syntheticCapText(obj) {
  if (!obj || obj.type !== 'assistant') return ''
  const m = obj.message || {}
  if (m.model !== '<synthetic>') return ''
  const c = m.content
  const t = typeof c === 'string' ? c
    : Array.isArray(c) ? c.map((x) => (x && typeof x.text === 'string') ? x.text : '').join(' ') : ''
  return CAP_RE.test(t) ? t : ''
}

function isRealAssistant(obj) {
  return !!(obj && obj.type === 'assistant' && obj.message && obj.message.model &&
    obj.message.model !== '<synthetic>')
}

// "resets 2:30pm (Australia/Brisbane)", "resets 9am", "resets Dec 15, 9pm (Australia/Brisbane)"
// -> epoch ms of the next such wall-clock time at or after bannerMs. NaN when unparseable.
function parseResetAt(text, bannerMs) {
  const m = /resets\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i.exec(String(text || ''))
  if (!m || !Number.isFinite(bannerMs)) return NaN
  const zone = m[6] || 'Australia/Brisbane'
  if (!(zone in ZONE_OFFSET_MIN)) return NaN
  const off = ZONE_OFFSET_MIN[zone] * 60e3
  let h = Number(m[3]) % 12
  if (/pm/i.test(m[5])) h += 12
  const min = m[4] ? Number(m[4]) : 0
  const local = new Date(bannerMs + off)   // banner instant expressed in the zone, read with UTC getters
  let y = local.getUTCFullYear(), mo = local.getUTCMonth(), d = local.getUTCDate()
  if (m[1]) {
    const mon = MONTHS[m[1].toLowerCase()]
    if (mon === undefined) return NaN
    mo = mon; d = Number(m[2])
    if (mo < local.getUTCMonth() - 6) y += 1
  }
  let at = Date.UTC(y, mo, d, h, min) - off
  if (!m[1]) while (at <= bannerMs) at += 24 * 3600e3
  return at
}

function readTail(fp, bytes) {
  let fd
  try {
    fd = fs.openSync(fp, 'r')
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - bytes)
    const buf = Buffer.allocUnsafe(size - start)
    fs.readSync(fd, buf, 0, size - start, start)
    return buf.toString('utf8')
  } catch (_) { return '' } finally { if (fd != null) try { fs.closeSync(fd) } catch (_) {} }
}

// Pure over a list of transcript tails: [{ file, text }]. Entries stamped after `asOf`
// are ignored, so the same scan can be replayed against a past instant.
function scanTexts(tails, asOf) {
  const limit = Number.isFinite(asOf) ? asOf : Infinity
  let banner = null
  let lastRealTs = 0
  for (const { file, text } of tails) {
    if (!text) continue
    for (const ln of text.split('\n')) {
      if (ln.indexOf('"assistant"') === -1) continue
      let obj
      try { obj = JSON.parse(ln) } catch (_) { continue }
      const ts = Date.parse(obj.timestamp || '')
      if (!Number.isFinite(ts) || ts > limit) continue
      const capText = syntheticCapText(obj)
      if (capText) {
        if (!banner || ts > banner.ts) banner = { ts, text: capText.slice(0, 200), file }
      } else if (isRealAssistant(obj) && ts > lastRealTs) {
        lastRealTs = ts
      }
    }
  }
  return { banner, lastRealTs: lastRealTs || null }
}

function scan(opts) {
  opts = opts || {}
  const dir = opts.projectsDir || path.join(os.homedir(), '.claude', 'projects')
  const now = opts.now || Date.now()
  const cutoff = now - (opts.windowMs || WINDOW_MS)
  const tails = []
  let projs = []
  try { projs = fs.readdirSync(dir) } catch (_) { return { banner: null, lastRealTs: null, files: 0 } }
  for (const p of projs) {
    const pdir = path.join(dir, p)
    let files
    try { files = fs.readdirSync(pdir) } catch (_) { continue }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue
      const fp = path.join(pdir, f)
      let st
      try { st = fs.statSync(fp) } catch (_) { continue }
      if (!st.isFile() || st.mtimeMs < cutoff) continue
      tails.push({ file: fp, text: readTail(fp, TAIL_BYTES) })
    }
  }
  const r = scanTexts(tails, now)
  r.files = tails.length
  return r
}

// Pure. { banner, lastRealTs } + now -> { hold, until, reason }
function decide(s, now) {
  const b = s && s.banner
  if (!b) return { hold: false, until: null, reason: 'no cap banner in the window' }
  if (s.lastRealTs && s.lastRealTs > b.ts + LIFT_MARGIN_MS) {
    return { hold: false, until: null, reason: 'cap lifted: a chat answered after the banner' }
  }
  let until = parseResetAt(b.text, b.ts)
  if (!Number.isFinite(until)) until = b.ts + FALLBACK_HOLD_MS
  until = Math.min(until, b.ts + MAX_HOLD_MS)
  if (until <= now) return { hold: false, until, reason: 'cap window has reset' }
  const kind = (CAP_RE.exec(b.text) || [])[1] || 'usage'
  return { hold: true, until, kind, bannerAt: b.ts,
    reason: kind + ' limit hit ' + new Date(b.ts).toISOString() + ', resets ' + new Date(until).toISOString() }
}

let _cache = null
function evaluateCached(opts) {
  const now = (opts && opts.now) || Date.now()
  if (_cache && now - _cache.at < CACHE_TTL_MS) return _cache.result
  let result
  try { result = decide(scan(opts), now) } catch (e) {
    result = { hold: false, until: null, reason: 'scan failed (' + ((e && e.message) || e) + '), fail-open' }
  }
  _cache = { at: now, result }
  return result
}
function _reset() { _cache = null }

module.exports = { WINDOW_MS, LIFT_MARGIN_MS, FALLBACK_HOLD_MS, CAP_RE,
  syntheticCapText, isRealAssistant, parseResetAt, scanTexts, scan, decide, evaluateCached, _reset }
