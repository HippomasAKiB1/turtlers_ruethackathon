// Edge cases against a running server: node test/edge.js [baseUrl]
const base = process.argv[2] || 'http://localhost:3000';
const S = 'E-' + Date.now();
const cust = { id: 'C-1', segment: 'GENERAL', age_band: '26-35', account_age_days: 100, last_active_days: 1, avg_monthly_out: 1000, home_geo: 'Dhaka' };
const t = m => `2026-12-10T23:${String(m).padStart(2, '0')}:00+06:00`;
const ev = (seq, type, extra) => ({ session_id: S, seq, type, ts: t(seq), received_at: t(seq), ...extra });
const tr = (seq, amount, extra = {}) => ev(seq, 'TRANSFER', { customer: cust, account_id: 'A-1', amount, rail: 'NPSB', device_id: 'D1', geo: 'Dhaka', counterparty: { account_id: 'X-9', bank: 'B', name: 'N', first_seen: null }, ...extra });
const post = async b => { const r = await fetch(base + '/decide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof b === 'string' ? b : JSON.stringify(b) }); return [r.status, await r.json()]; };
let fails = 0;
const eq = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) fails++; console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : JSON.stringify(got) + ' want ' + JSON.stringify(want)); };
(async () => {
  const rules = { version: 'R', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [
    { id: 'R1', priority: 1, enabled: true, text: 'If the amount is more than 5000 Taka, decline it as mule activity, freeze the account, and keep checking the rest.' },
    { id: 'R2', priority: 2, enabled: true, text: 'Hold it for the analysts as a social engineering scam when the amount is at least 3000 Taka, and keep checking the rest.' } ] };
  eq('start', await post(ev(1, 'SESSION_START', { config: { night_start: t(0), night_end: t(59), hold_capacity_per_hour: 1, gap_timeout_ms: 1500, accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 10000 }], rules } })), [200, { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] }]);
  eq('malformed', await post('{bad'), [400, { error: 'MALFORMED_JSON' }]);
  eq('unknown type', await post(ev(2, 'NOPE', {})), [400, { error: 'UNKNOWN_TYPE' }]);
  eq('unknown session', await post({ ...tr(2, 10), session_id: 'nope' }), [400, { error: 'UNKNOWN_SESSION' }]);
  eq('bad amount', await post(tr(2, -5)), [400, { error: 'INVALID_FIELD' }]);
  eq('missing memo ok / missing rail', await post({ ...tr(2, 10), rail: null }), [400, { error: 'MISSING_FIELD' }]);
  eq('unknown account', await post({ ...tr(2, 10), account_id: 'A-404' }), [400, { error: 'UNKNOWN_ACCOUNT' }]);
  let [s, b] = await post(tr(2, 1000));
  eq('approve', [s, b.decision, b.balance_after, b.reason_codes], [200, 'APPROVE', 9000, ['NONE']]);
  eq('dup', (await post({ ...tr(2, 1000), received_at: t(9) }))[1].balance_after, 9000);
  eq('mismatch', await post(tr(2, 999)), [409, { error: 'PAYLOAD_MISMATCH' }]);
  [s, b] = await post(tr(3, 4000));
  eq('hold', [b.decision, b.balance_after, b.matched_rules, b.reason_codes], ['HOLD', 5000, ['R2'], ['SOCIAL_ENGINEERING_SCAM']]);
  [s, b] = await post(tr(4, 3500));
  eq('hold capacity', [b.decision, b.reason_codes, b.matched_rules, b.balance_after], ['APPROVE', ['HOLD_CAPACITY_EXCEEDED'], ['R2'], 1500]);
  eq('insufficient', (await post(tr(5, 6000)))[1].reason_codes, ['INSUFFICIENT_FUNDS']);
  eq('verdict fraud', (await post(ev(6, 'ANALYST_VERDICT', { ref_seq: 3, verdict: 'FRAUD' })))[1].decision, 'ACK');
  [s, b] = await post(tr(7, 5500));
  eq('decline+freeze, strictest wins', [b.decision, b.matched_rules, b.reason_codes, b.actions, b.balance_after], ['DECLINE', ['R1', 'R2'], ['MULE_ACTIVITY'], [{ type: 'FREEZE', account_id: 'A-1' }], 5500]);
  eq('frozen', (await post(tr(8, 10)))[1].reason_codes, ['ACCOUNT_FROZEN']);
  eq('credit into frozen', (await post(ev(9, 'SALARY_CREDIT', { customer: cust, account_id: 'A-1', amount: 100, source: 'X' })))[1].balance_after, 5600);
  // lost seq 10: 11 waits for the gap timeout, then late 10 is stale
  const t0 = Date.now(); [s, b] = await post(ev(11, 'SIM_SWAP', { customer: cust }));
  eq('gap timeout', [s, Date.now() - t0 >= 1400], [200, true]);
  eq('stale', await post(ev(10, 'SIM_SWAP', { customer: cust })), [409, { error: 'STALE_SEQ' }]);
  console.log(fails ? fails + ' FAILED' : 'all edge cases pass');
})();
