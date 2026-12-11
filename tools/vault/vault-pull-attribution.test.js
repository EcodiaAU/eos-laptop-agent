// vault-pull-attribution.test.js - unit test for resolveBankCsvAccount, the bank-feed multi-capture
// attribution logic. BA names every export StatementCsv.csv and the CSV body has no account column,
// so a captured CSV is attributed from (1) an explicit valid account tag, else (2) the on-screen
// account number in the hash-bound pageContext, and NEVER guessed when ambiguous. A wrong tag would
// silently corrupt world-model cash truth, so every unresolved case must return null.
const crypto = require('crypto')
const { resolveBankCsvAccount, accountFromCsvContent, BA_ACCOUNT_MAP, BA_CSV_ACCOUNTS } = require('./vault-pull.js')

let pass = 0, fail = 0
function eq(got, want, label) {
  if (got === want) { pass++ }
  else { fail++; console.error(`  FAIL ${label}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`) }
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
// A realistic statement-page context: BA shows the account number somewhere in the page text.
const page = (num) => `Bank Australia\nTransactions\nAccount ${num}\nEffective Date Entered Date Description Amount Balance\n01/08/2026 01/08/2026 Osko Payment $50.00 $1,234.00`

// 1. explicit valid tag wins (legacy per-account link)
eq(resolveBankCsvAccount({ account: 'ba_ecodia' }).account, 'ba_ecodia', 'valid tag -> account')
eq(resolveBankCsvAccount({ account: 'ba_ecodia' }).via, 'tag', 'valid tag -> via=tag')

// 2. every known account number resolves to its source_account via pageContext
for (const [num, acct] of Object.entries(BA_ACCOUNT_MAP)) {
  const ctx = page(num)
  const r = resolveBankCsvAccount({ account: '', pageContext: ctx, pageContextSha256: sha(ctx) })
  eq(r.account, acct, `pageContext ${num} -> ${acct}`)
}

// 3. ambiguous: two known numbers on the page -> null (never guess)
{
  const ctx = `${page('12566110')}\nInternal transfer to ${'12566111'}`
  const r = resolveBankCsvAccount({ account: '', pageContext: ctx, pageContextSha256: sha(ctx) })
  eq(r.account, null, 'two account numbers -> null')
}

// 4. no known number on the page -> null
{
  const ctx = 'Bank Australia\nWelcome\nNothing account-identifying here'
  eq(resolveBankCsvAccount({ account: '', pageContext: ctx, pageContextSha256: sha(ctx) }).account, null, 'no number -> null')
}

// 5. pageContext hash mismatch -> null (integrity: the text was altered vs what the phone signed)
{
  const ctx = page('12579148')
  const r = resolveBankCsvAccount({ account: '', pageContext: ctx, pageContextSha256: sha('DIFFERENT') })
  eq(r.account, null, 'hash mismatch -> null')
  eq(r.via, 'pageContext hash mismatch', 'hash mismatch -> via')
}

// 6. no tag and no pageContext -> null
eq(resolveBankCsvAccount({ account: '' }).account, null, 'nothing -> null')

// 7. an INVALID tag falls through to pageContext resolution (does not short-circuit)
{
  const ctx = page('12566111')
  const r = resolveBankCsvAccount({ account: 'ba_bogus', pageContext: ctx, pageContextSha256: sha(ctx) })
  eq(r.account, 'ba_personal_savings', 'invalid tag falls through to pageContext')
}

// 8. pageContext with NO sha still resolves (sha is optional; presence-only signature already gated)
{
  const ctx = page('12579151')
  eq(resolveBankCsvAccount({ account: '', pageContext: ctx }).account, 'ba_ecodia_savings', 'pageContext without sha still resolves')
}

// 9. every resolved account is a member of BA_CSV_ACCOUNTS (import will accept it)
for (const num of Object.keys(BA_ACCOUNT_MAP)) {
  const ctx = page(num)
  const r = resolveBankCsvAccount({ account: '', pageContext: ctx, pageContextSha256: sha(ctx) })
  eq(BA_CSV_ACCOUNTS.includes(r.account), true, `${r.account} is importable`)
}

// ---- Build 29: navDom hidden-account-field attribution (the reliable key when pageContext is ambiguous). retry-ok ----
const nav = (nums) => JSON.stringify({ url: 'https://digital.bankaust.com.au/accounts/history/', els:
  [{ tag: 'BUTTON', id: 'qs-submit', text: 'Search' }].concat(nums.map(n => ({ tag: 'INPUT', type: 'hidden', text: n }))) })

// 10. navDom carrying exactly one BA account number (a hidden input value) -> resolves
{
  const nd = nav(['12566110'])
  const r = resolveBankCsvAccount({ account: '', navDom: nd, navDomSha256: sha(nd) })
  eq(r.account, 'ba_personal', 'navDom single hidden account -> ba_personal')
  eq(r.via, 'navDom-hidden-account-field', 'via names navDom')
}

// 11. THE build-29 case: navDom (1 account) WINS over an ambiguous pageContext (3 account numbers)
{
  const nd = nav(['12566110'])
  const ctx = `Everyday 12566110 ... Saver 12566111 ... Commercial 12579148 ...`
  const r = resolveBankCsvAccount({ account: '', navDom: nd, navDomSha256: sha(nd), pageContext: ctx, pageContextSha256: sha(ctx) })
  eq(r.account, 'ba_personal', 'navDom beats ambiguous pageContext')
}

// 12. a valid explicit tag STILL beats navDom (precedence unchanged)
{
  const nd = nav(['12566110'])
  eq(resolveBankCsvAccount({ account: 'ba_ecodia', navDom: nd, navDomSha256: sha(nd) }).account, 'ba_ecodia', 'tag beats navDom')
}

// 13. navDom hash MISMATCH is ignored -> falls through to pageContext
{
  const nd = nav(['12566110'])
  const ctx = page('12579151')
  const r = resolveBankCsvAccount({ account: '', navDom: nd, navDomSha256: 'deadbeef', pageContext: ctx, pageContextSha256: sha(ctx) })
  eq(r.account, 'ba_ecodia_savings', 'tampered navDom ignored, pageContext used')
}

// 14. navDom with MULTIPLE distinct BA numbers -> not trusted (ambiguous) -> falls through
{
  const nd = nav(['12566110', '12579148'])
  const ctx = page('12566111')
  eq(resolveBankCsvAccount({ account: '', navDom: nd, navDomSha256: sha(nd), pageContext: ctx, pageContextSha256: sha(ctx) }).account, 'ba_personal_savings', 'ambiguous navDom falls through to pageContext')
}

// 15. navDom with NO account number -> null when nothing else resolves
{
  const nd = JSON.stringify({ url: 'x', els: [{ tag: 'BUTTON', text: 'Search' }] })
  eq(resolveBankCsvAccount({ account: '', navDom: nd, navDomSha256: sha(nd) }).account, null, 'navDom with no account -> null')
}

// ---- CSV-CONTENT-TIER (2026-12-11, bankfeed lane F1): the statement's own evidence. ----
// Synthetic fixtures only. Each reproduces the SIGNAL SET of a real 2026-12-10 capture (card
// suffixes, transfer counterparties, page numbers, a 4-number navDom) without carrying any real
// transaction. The real payloads are replayed read-only at the bottom (VAULT_LIVE_REPLAY=1).
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64')
const csvOf = (descs) => b64('Effective Date,Entered Date,Transaction Description,Amount,Balance\n' +
  descs.map((d, i) => `"0${(i % 9) + 1}/12/2026","0${(i % 9) + 1}/12/2026","${d}","-$1.00","$10.00"`).join('\n') + '\n')
const card = (sfx) => `VISA-SOME MERCHANT          SYDNEY       AU#${sfx}(Ref.74940546001)`
const xferTo = (n) => `Transfer to SAV ${n} to Someone -`
const recvFrom = (n) => `Received from SAV ${n} Transfer from Someone -`
// BA page: the selected-account header first, then (on picker pages) every account, then history.
const pageWith = (selected, others) => `Help\nConditions of use\nSelected Account\nAcc ${selected}\nAvail. $1.00\nCurr. $1.00\n\nShow\n` +
  others.map(n => `Other\nAcc ${n}\nAvail. $1.00\n`).join('') + 'Search\nHistory row'
const picker4 = nav(['12566110', '12579148', '12566111', '12579151'])   // navDom: all 4, so tier 2 abstains
const msgOf = ({ descs, ctx, navDom = picker4 }) => ({ account: '', value: csvOf(descs), navDom, navDomSha256: sha(navDom),
  ...(ctx != null ? { pageContext: ctx, pageContextSha256: sha(ctx) } : {}) })

// 16. ba_ecodia shape (e5990bb5): card #6773, counterparty 12566110 only, page lists all 4.
//     Includes the two near-miss "#" shapes that must NOT read as a card.
{
  const ctx = pageWith('12579148', ['12566110', '12579148', '12566111', '12579151'])
  const r = resolveBankCsvAccount(msgOf({ descs: [card('6773'), recvFrom('12566110'), xferTo('12566110'), 'Insufficient funds #51 - CAPGO +1', 'POS #12123350-ECODIA PTY LTD'], ctx }))
  eq(r.account, 'ba_ecodia', 'ecodia shape -> ba_ecodia')
  eq(r.via, 'csv-content:card#6773+header', 'ecodia shape via card+header (page has 3 survivors, so page abstains)')
}
// 17. ba_personal shape (b100b518): card #4451, counterparties 12579148 + 12566111, page shows own + 12579148.
{
  const ctx = pageWith('12566110', []) + '\nTransfer to SAV 12579148'
  const r = resolveBankCsvAccount(msgOf({ descs: [card('4451'), card('4451'), xferTo('12579148'), recvFrom('12579148'), xferTo('12566111')], ctx }))
  eq(r.account, 'ba_personal', 'personal shape -> ba_personal')
  eq(r.via, 'csv-content:card#4451+page-minus-counterparties+header', 'personal shape: three signals agree')
}
// 18. ba_personal_savings shape (0116f0ea): NO card, counterparties 12566110 + 12579148 leave two
//     survivors (both savers), and only the page numbers minus those counterparties separate them.
{
  const ctx = pageWith('12566111', []) + '\nTransfer to SAV 12566110\nTransfer to SAV 12579148'
  const r = resolveBankCsvAccount(msgOf({ descs: [xferTo('12566110'), recvFrom('12566110'), xferTo('12579148'), recvFrom('12579148'), 'Osko Payment To Someone Ref#123'], ctx }))
  eq(r.account, 'ba_personal_savings', 'personal saver shape -> ba_personal_savings')
  eq(r.via, 'csv-content:page-minus-counterparties+header', 'saver resolves by page minus counterparties, header corroborating')
}
// 19. NEGATIVE CONTROL (f84f0984 shape): no card suffix, two surviving accounts, picker page with all
//     4 numbers. Nothing separates the two savers, so it stays unattributed. NEVER guess.
{
  const ctx = pageWith('12579151', ['12566110', '12579148', '12566111', '12579151'])
  const r = resolveBankCsvAccount(msgOf({ descs: [xferTo('12566110'), recvFrom('12579148')], ctx }))
  eq(r.account, null, 'no card + two survivors -> null')
  eq(/^ambiguous \(4 account numbers on page\); csv-content: no resolving signal/.test(r.via), true, 'null names both tiers: ' + r.via)
}
// 20. the header NEVER resolves alone, even when it names an account cleanly.
eq(accountFromCsvContent(Buffer.from(csvOf(['Osko Payment To Someone']), 'base64').toString(), pageWith('12579151', ['12566110', '12579148', '12566111', '12579151'])).account, null, 'header alone -> null')
// 21. two known cards on one statement -> conflict -> null.
eq(resolveBankCsvAccount(msgOf({ descs: [card('6773'), card('4451')] })).account, null, 'conflicting cards -> null')
// 22. a card whose own account the statement lists as a counterparty is a contradiction -> null.
{
  const r = resolveBankCsvAccount(msgOf({ descs: [card('6773'), xferTo('12579148')] }))
  eq(r.account, null, 'card contradicts counterparty -> null')
  eq(r.via.includes('which this statement lists as a counterparty'), true, 'contradiction named: ' + r.via)
}
// 23. the header disagreeing with the card vetoes it -> null (a page/layout mismatch costs an
//     unattributed CSV, never a wrong one).
eq(resolveBankCsvAccount(msgOf({ descs: [card('4451')], ctx: pageWith('12579148', ['12566110', '12579148', '12566111', '12579151']) })).account, null, 'header vetoes card -> null')
// 24. an UNKNOWN card suffix is no evidence (a replacement card must not be guessed at).
{
  const r = resolveBankCsvAccount(msgOf({ descs: [card('9999'), xferTo('12566110')] }))
  eq(r.account, null, 'unknown card only -> null')
  eq(r.via.includes('cards=[9999?]'), true, 'unknown suffix surfaced for triage: ' + r.via)
}
// 25. exclusion alone resolves when the statement names the other three accounts.
eq(resolveBankCsvAccount(msgOf({ descs: [xferTo('12566110'), xferTo('12579148'), recvFrom('12566111')] })).via, 'csv-content:excl', 'three counterparties -> the fourth via excl')
eq(resolveBankCsvAccount(msgOf({ descs: [xferTo('12566110'), xferTo('12579148'), recvFrom('12566111')] })).account, 'ba_ecodia_savings', 'excl names ba_ecodia_savings')
// 26. a pageContext hash mismatch is still a STOP: the content is not read even with a clean card.
{
  const m = msgOf({ descs: [card('4451')], ctx: pageWith('12566110', []) })
  m.pageContextSha256 = sha('TAMPERED')
  eq(resolveBankCsvAccount(m).account, null, 'hash mismatch stops before content')
  eq(resolveBankCsvAccount(m).via, 'pageContext hash mismatch', 'hash mismatch via unchanged')
}
// 27. no pageContext at all: the card still resolves from the body.
eq(resolveBankCsvAccount({ account: '', value: csvOf([card('4451')]) }).via, 'csv-content:card#4451', 'no page, card alone resolves')
// 28. a non-BA body is no evidence.
eq(resolveBankCsvAccount({ account: '', value: b64('Date,Desc\n1,#6773(Ref.1)') }).account, null, 'non-BA body -> null')
// 29. the tier never shadows the tiers above it.
eq(resolveBankCsvAccount({ ...msgOf({ descs: [card('6773')] }), navDom: nav(['12566110']), navDomSha256: sha(nav(['12566110'])) }).via, 'navDom-hidden-account-field', 'navDom still precedes content')

function finish() {
  if (fail === 0) console.log(`vault-pull attribution unit: ${pass}/${pass} - tag precedence, navDom hidden-field (beats ambiguous pageContext, hash-gated), per-account resolve, ambiguity->null, hash integrity, invalid-tag fallthrough, csv-content tier (card / counterparty exclusion / page minus counterparties, header veto, never guesses)`)
  else { console.error(`vault-pull attribution unit: ${fail} FAILED (${pass} passed)`); process.exit(1) }
}

// ---- LIVE REPLAY of the real 2026-12-10 payloads, READ-ONLY (a SELECT; nothing is imported). ----
// These are the three CSVs vault-pull left 'bank-csv-unattributed' and bookkeeping lane R4 had to
// attribute by hand. Run with VAULT_LIVE_REPLAY=1 to make it a gate: unreachable then FAILS rather
// than skipping. Without it, an unreachable database prints SKIPPED and the unit result stands.
const LIVE = [
  ['e5990bb5-f815-4774-8e15-2dbd0e9c47ce', 'ba_ecodia'],
  ['b100b518-f4b1-47a5-bc42-7257dc4770e3', 'ba_personal'],
  ['0116f0ea-c069-41a1-b823-ce069f8cac24', 'ba_personal_savings'],
]
async function liveReplay() {
  const required = process.env.VAULT_LIVE_REPLAY === '1'
  let db
  try { db = require('/Users/ecodia/.code/ecodiaos/backend/continuity/lib.cjs').db() }
  catch (e) { if (required) { fail++; console.error('  FAIL live replay: no db (' + e.message + ')') } else console.log('  live replay SKIPPED (no db)'); return }
  try {
    const ids = LIVE.map(x => x[0])
    const rows = await db`SELECT id::text AS id, payload FROM public.vault_inbox WHERE id = ANY(${ids}::uuid[])`
    eq(rows.length, 3, 'live: all three payloads present')
    for (const [id, want] of LIVE) {
      const row = rows.find(r => r.id === id)
      if (!row) { fail++; console.error('  FAIL live: missing ' + id); continue }
      const r = resolveBankCsvAccount(row.payload)
      eq(r.account, want, `live ${id.slice(0, 8)} -> ${want}`)
      eq(r.via.startsWith('csv-content:'), true, `live ${id.slice(0, 8)} attributed by the NEW tier (${r.via}), not an older one`)
      console.log(`  live ${id.slice(0, 8)}: ${r.account} via ${r.via}`)
    }
    // Real negative control: the 2026-12-10 ecodia-saver capture. Its body alone (no card, two
    // surviving savers) must stay null; navDom is what attributes it, and still does.
    const neg = await db`SELECT id::text AS id, payload FROM public.vault_inbox WHERE id::text LIKE 'f84f0984%' AND payload->>'kind' = 'bank-csv'`
    eq(neg.length, 1, 'live: negative-control payload present')
    if (neg[0]) {
      const p = neg[0].payload
      const body = Buffer.from(String(p.value || ''), 'base64').toString('utf8')
      eq(accountFromCsvContent(body, String(p.pageContext || '')).account, null, 'live negative control: saver body alone stays null')
      eq(resolveBankCsvAccount(p).account, 'ba_ecodia_savings', 'live negative control: navDom still attributes it')
    }
  } catch (e) {
    if (required) { fail++; console.error('  FAIL live replay: ' + e.message) } else console.log('  live replay SKIPPED (' + e.message + ')')
  } finally { try { await db.end({ timeout: 2 }) } catch (_e) {} }
}
liveReplay().then(finish, (e) => { console.error(e); process.exit(1) })
