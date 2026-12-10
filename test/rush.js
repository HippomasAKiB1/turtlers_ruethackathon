// Rush hour: 30 withdrawals for one account sent at once in shuffled order. node test/rush.js [baseUrl]
const base = process.argv[2] || 'http://localhost:3000';
const S = 'R-' + Date.now();
const cust = { id: 'C-1', segment: 'GENERAL', age_band: '26-35', account_age_days: 100, last_active_days: 1, avg_monthly_out: 1000, home_geo: 'Dhaka' };
const t = s => `2026-12-10T23:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}+06:00`;
const post = b => fetch(base + '/decide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(async r => [r.status, await r.json()]);
(async () => {
  await post({ session_id: S, seq: 1, type: 'SESSION_START', ts: t(0), received_at: t(0), config: { night_start: t(0), night_end: t(3000), hold_capacity_per_hour: 5, gap_timeout_ms: 1500, accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 10000 }], rules: { version: 'R', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] } } });
  const seqs = Array.from({ length: 30 }, (_, i) => i + 2).sort(() => Math.random() - 0.5);
  const t0 = Date.now(), lat = [];
  const res = await Promise.all(seqs.map(seq => { const s0 = Date.now(); return post({ session_id: S, seq, type: 'MFS_CASHOUT', ts: t(seq), received_at: t(seq), customer: cust, account_id: 'A-1', amount: 1000, agent_id: 'AG', geo: 'Dhaka' }).then(r => (lat.push(Date.now() - s0), [seq, ...r])); }));
  res.sort((a, b) => a[0] - b[0]);
  const approved = res.filter(r => r[2].decision === 'APPROVE').map(r => r[0]);
  const ok = approved.length === 10 && approved.every((s, i) => s === i + 2) && res[res.length - 1][2].balance_after === 0;
  lat.sort((a, b) => a - b);
  console.log(ok ? 'rush ok' : 'RUSH FAIL', 'approved seqs', approved.join(','), 'p95', lat[Math.floor(lat.length * 0.95)], 'ms total', Date.now() - t0, 'ms');
})();
