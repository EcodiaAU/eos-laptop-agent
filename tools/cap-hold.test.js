'use strict'
// tools/cap-hold.test.js - the five-hour cap hold (2026-12-11).
//
// Hermetic except the --replay section, which reads the real transcript corpus at the
// five cap instants measured on 2026-12-10/11 and is skipped unless asked for.
//   node tools/cap-hold.test.js            # unit + wiring
//   node tools/cap-hold.test.js --replay   # also replay the real cap windows

const cap = require('./cap-hold')
const gov = require('./pace-governor')
const scheduler = require('./scheduler')
const CFG = require('/Users/ecodia/.code/ecodiaos/backend/src/config/cronAusterity')

let pass = 0, fail = 0
function ok(c, label) { if (c) { pass++; console.log('  ok   ' + label) } else { fail++; console.log('  FAIL ' + label) } }

// The banner exactly as Claude Code wrote it into lane W1's transcript at 2026-12-11T00:36:20Z.
const BANNER = "You've hit your 5-hour limit · resets 2:30pm (Australia/Brisbane)"
const line = (o) => JSON.stringify(o)
const synth = (ts, text) => line({ type: 'assistant', timestamp: ts, isApiErrorMessage: true, error: 'rate_limit',
  message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] } })
const real = (ts, text) => line({ type: 'assistant', timestamp: ts,
  message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: text || 'working' }] } })
const T = (iso) => Date.parse(iso)

// ── detection ────────────────────────────────────────────────────────────────
ok(!!cap.syntheticCapText(JSON.parse(synth('2026-12-11T00:36:20.271Z', BANNER))),
  'D1. the real 5-hour banner is detected')
ok(!/You've hit your (session|weekly) limit/.test(BANNER),
  'D2. control: the old real-limit-watch alternation is blind to it (the defect this fixes)')
ok(!!require('./real-limit-watch').detectFreshRealLimit(synth('2026-12-11T00:36:20.271Z', BANNER), T('2026-12-11T00:40:00Z')),
  'D3. real-limit-watch REAL_LIMIT_RE now matches the 5-hour banner')
ok(!cap.syntheticCapText(JSON.parse(synth('2026-12-11T00:36:20Z',
  'API Error: Server is temporarily limiting requests (not your usage limit)'))),
  'D4. negative: transient server throttling is not a cap')
ok(!cap.syntheticCapText(JSON.parse(real('2026-12-11T00:40:00Z', 'W1 printed ' + BANNER + ' and stopped'))),
  'D5. negative: a real assistant message QUOTING the banner is not a cap')

// ── reset parsing (Brisbane is UTC+10, no daylight saving) ──────────────────────
ok(cap.parseResetAt(BANNER, T('2026-12-11T00:36:20Z')) === T('2026-12-11T04:30:00Z'),
  'R1. "resets 2:30pm" at 10:36 AEST -> 14:30 AEST the same day')
ok(cap.parseResetAt("You've hit your 5-hour limit · resets 9:30am (Australia/Brisbane)", T('2026-12-10T19:11:00Z')) === T('2026-12-10T23:30:00Z'),
  'R2. "resets 9:30am" at 05:11 AEST -> 09:30 AEST the same day')
ok(cap.parseResetAt("You've hit your 5-hour limit · resets 3:30am (Australia/Brisbane)", T('2026-12-10T15:02:00Z')) === T('2026-12-10T17:30:00Z'),
  'R3. "resets 3:30am" at 01:02 AEST -> 03:30 AEST the same day')
ok(cap.parseResetAt("You've hit your 5-hour limit · resets 10:30pm (Australia/Brisbane)", T('2026-12-10T08:44:00Z')) === T('2026-12-10T12:30:00Z'),
  'R4. "resets 10:30pm" at 18:44 AEST -> 22:30 AEST the same day')
ok(Number.isNaN(cap.parseResetAt("You've hit your 5-hour limit", T('2026-12-10T08:44:00Z'))),
  'R5. no reset text -> NaN (decide() then holds a full window)')

// ── decision ─────────────────────────────────────────────────────────────────
const at = (iso, tails) => cap.decide(cap.scanTexts(tails, T(iso)), T(iso))
const capped = [{ file: 'w1', text: [real('2026-12-11T00:35:00Z'), synth('2026-12-11T00:36:20.271Z', BANNER)].join('\n') }]
let d = at('2026-12-11T00:50:00Z', capped)
ok(d.hold === true && d.until === T('2026-12-11T04:30:00Z'), 'C1. capped, nothing answered since -> HOLD until the reset')
d = at('2026-12-11T04:31:00Z', capped)
ok(d.hold === false, 'C2. after the reset -> no hold')
d = at('2026-12-11T01:05:00Z', capped.concat([{ file: 'tate', text: real('2026-12-11T01:01:42Z', 'Deploy READY') }]))
ok(d.hold === false && /lifted/.test(d.reason), 'C3. a chat answered after the banner -> the cap lifted, no hold')
d = at('2026-12-11T00:36:50Z', capped.concat([{ file: 'x', text: real('2026-12-11T00:36:40Z') }]))
ok(d.hold === true, 'C4. a response landing inside the 60s margin does not lift the hold')
d = at('2026-12-11T00:50:00Z', [{ file: 'a', text: real('2026-12-11T00:49:00Z') }])
ok(d.hold === false, 'C5. no banner -> no hold')
d = at('2026-12-11T00:30:00Z', capped)
ok(d.hold === false, 'C6. as-of before the banner -> the banner is not seen yet')

// ── wiring: governor + scheduler ────────────────────────────────────────────
;(async () => {
  const NOW = T('2026-12-11T00:50:00Z')
  const deps = (capResult) => ({
    registry: { enabled: () => ['tate'], get: () => ({}) },
    probe: async () => ({ utilization_7d: 0.1, resets_at_7d: '2026-12-15T11:00:00Z', probed_at: new Date(NOW).toISOString(), probe_status: 'ok' }),
    now: () => NOW, log: () => {}, capHold: () => capResult,
  })
  gov._setDeps(deps({ hold: true, until: T('2026-12-11T04:30:00Z'), reason: '5-hour limit hit, resets 2026-12-11T04:30:00.000Z' }))
  let st = await gov.evaluate({ austerityCfg: CFG })
  ok(st.active && st.defer && st.holdAll && st.rule === 'five-hour-cap' && /held/.test(st.signature),
    'W1. governor: a held cap returns holdAll with a visible signature')
  gov._setDeps(deps({ hold: false }))
  st = await gov.evaluate({ austerityCfg: CFG })
  ok(st.active && !st.holdAll && st.defer === false, 'W2. governor: no cap -> the weekly governor runs as before')
  gov._setDeps(deps(null)); st = await gov.evaluate({ austerityCfg: CFG })
  ok(!st.holdAll, 'W3. governor: a cap check that returns nothing fails open')

  scheduler._setPaceGovernor(gov)
  scheduler._setAusterityCfg(CFG)
  const pool = () => {
    const q = []
    return { q, async query(sql, params) {
      const s = String(sql).replace(/\s+/g, ' ').trim(); q.push({ sql: s, params: params || [] })
      if (/^SELECT name, type, prompt FROM os_scheduled_tasks/.test(s)) {
        return { rows: [{ name: 'gmail-inbox-poll', type: 'cron', prompt: 'x' }], rowCount: 1 }
      }
      if (/count\(\*\)/i.test(s)) return { rows: [{ c: 0 }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    } }
  }
  gov._setDeps(deps({ hold: true, until: T('2026-12-11T04:30:00Z'), reason: '5-hour limit hit' }))
  let p = pool(); scheduler._setPool(p)
  const rows = await scheduler.leaseDueRows(5)
  ok(Array.isArray(rows) && rows.length === 0 && !p.q.some(x => /^WITH due AS/.test(x.sql)),
    'W4. scheduler: while held, NOTHING is leased (the due query never runs)')
  ok(p.q.some(x => /^UPDATE os_scheduled_tasks d SET last_error = \$1/.test(x.sql) && /held/.test(x.params[0]) &&
    !/AND NOT/.test(x.sql) && !/next_run_at =/.test(x.sql.split('WHERE')[0])),
    'W5. scheduler: every due row gets the hold signature, core rows included, no schedule column touched')
  p = pool(); scheduler._setPool(p)
  const released = await scheduler.paceDispatchGate(p, { id: 'r1', leased_by: 'L' })
  ok(released === true, 'W6. dispatch-time twin: a core cron already leased is released while the plan is capped')
  gov._setDeps(deps({ hold: false })); p = pool(); scheduler._setPool(p)
  await scheduler.leaseDueRows(5)
  ok(p.q.some(x => /^WITH due AS/.test(x.sql)), 'W7. control: no cap -> the due query runs as normal')

  // ── replay against the real corpus ──────────────────────────────────────────
  if (process.argv.includes('--replay')) {
    cap._reset()
    const cases = [
      ['2026-12-10T19:40:00Z', true, 'inside the 19:11Z cap (the 3-4 minute dispatch storm)'],
      ['2026-12-10T23:45:00Z', false, 'after the 09:30 AEST reset'],
      ['2026-12-11T00:45:00Z', true, 'inside the 00:35Z cap'],
    ]
    for (const [iso, want, why] of cases) {
      const r = cap.decide(cap.scan({ now: T(iso), windowMs: 6 * 3600e3 }), T(iso))
      ok(r.hold === want, 'X. replay ' + iso + ' (' + why + '): hold=' + r.hold + ' :: ' + r.reason)
    }
  }
  console.log('cap-hold: pass=' + pass + ' fail=' + fail)
  process.exit(fail ? 1 : 0)
})()
