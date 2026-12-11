// scheduler-live-worker-cap.test.js - the live-worker ceiling in leaseDueRows.
//
// Tate 2026-12-11: "there's a lot of tabs that are spawning for very little
// reason". Before this, nothing bounded how many worker tabs ran at once. This
// proves the ceiling with a fake pool: at the ceiling no lease query is issued;
// below it the lease LIMIT is shrunk to the free room; a count error fails open.
//
//   node tools/scheduler-live-worker-cap.test.js

'use strict'

process.env.SCHEDULER_MAX_LIVE_WORKERS = '6'
const scheduler = require('./scheduler.js')

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) { passed++; console.log('PASS ' + name) } else { failed++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

function fakePool(liveCount, opts = {}) {
  const calls = []
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ sql, params })
      if (/count\(\*\)::int AS c FROM os_scheduled_tasks/.test(sql)) {
        if (opts.countThrows) throw new Error('boom')
        return { rows: [{ c: liveCount }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  }
}

function leaseCall(pool) {
  return pool.calls.find(c => /UPDATE os_scheduled_tasks t\s+SET status = 'dispatching'/.test(c.sql))
}

;(async () => {
  check('ceiling reads 6 from env', scheduler.MAX_LIVE_WORKERS === 6, String(scheduler.MAX_LIVE_WORKERS))

  // At the ceiling: nothing leased, no lease query issued.
  let p = fakePool(6)
  scheduler._setPool(p)
  let rows = await scheduler.leaseDueRows(5)
  check('at ceiling returns no rows', Array.isArray(rows) && rows.length === 0)
  check('at ceiling issues no lease query', !leaseCall(p))

  // Over the ceiling (zombies inside the 3h window): same.
  p = fakePool(9)
  scheduler._setPool(p)
  await scheduler.leaseDueRows(5)
  check('over ceiling issues no lease query', !leaseCall(p))

  // Below the ceiling: LIMIT shrinks to the free room (6 - 4 = 2, not 5).
  p = fakePool(4)
  scheduler._setPool(p)
  await scheduler.leaseDueRows(5)
  const lc = leaseCall(p)
  check('below ceiling issues a lease query', !!lc)
  check('below ceiling LIMIT is the free room', lc && lc.params[0] === 2, lc && JSON.stringify(lc.params[0]))

  // Plenty of room: LIMIT stays at the requested batch.
  p = fakePool(0)
  scheduler._setPool(p)
  await scheduler.leaseDueRows(5)
  const lc2 = leaseCall(p)
  check('empty fleet keeps the batch limit', lc2 && lc2.params[0] === 5, lc2 && JSON.stringify(lc2.params[0]))

  // Count error: fail open, lease proceeds with the batch limit.
  p = fakePool(0, { countThrows: true })
  scheduler._setPool(p)
  await scheduler.leaseDueRows(5)
  const lc3 = leaseCall(p)
  check('count error fails open', lc3 && lc3.params[0] === 5, lc3 && JSON.stringify(lc3.params[0]))

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
