// HTTP layer: GET /health, POST /decide with validation (Problem Statement §5, §7, §8.4).
const http = require('http');
const { submit, sessions } = require('./engine');

const TYPES = ['ANALYST_VERDICT', 'BENEFICIARY_ADD', 'BILL_PAY', 'CARD_TXN', 'DEVICE_CHANGE', 'LOGIN', 'MFS_CASHOUT',
  'PASSWORD_RESET', 'REMITTANCE_IN', 'RULES_UPDATE', 'SALARY_CREDIT', 'SESSION_END', 'SESSION_START', 'SIM_SWAP', 'TRANSFER'];
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isInt = v => Number.isInteger(v);
const str = v => typeof v === 'string';
// Date.parse rolls impossible dates over (Feb 30 -> Mar 2), so round-trip the calendar fields.
const realDate = d => { const [y, m, dd] = d.split('-').map(Number); const x = new Date(Date.UTC(y, m - 1, dd)); return x.getUTCFullYear() === y && x.getUTCMonth() === m - 1 && x.getUTCDate() === dd; };
const ts = v => str(v) && TS.test(v) && realDate(v.slice(0, 10)) && +v.slice(11, 13) < 24 && +v.slice(14, 16) < 60 && +v.slice(17, 19) < 60;
const oneOf = (...a) => v => a.includes(v);
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const posInt = v => isInt(v) && v > 0;
const nonNegInt = v => isInt(v) && v >= 0;

const CUSTOMER = {
  id: str, segment: oneOf('STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL'),
  age_band: oneOf('18-25', '26-35', '36-45', '46-59', '60+'), account_age_days: nonNegInt, last_active_days: nonNegInt,
  avg_monthly_out: nonNegInt, home_geo: str,
};
const PARTY = { account_id: str, bank: str, name: str };
const SPEC = {
  ANALYST_VERDICT: { ref_seq: posInt, verdict: oneOf('FRAUD', 'LEGIT') },
  BENEFICIARY_ADD: { customer: CUSTOMER, beneficiary: PARTY },
  BILL_PAY: { customer: CUSTOMER, account_id: str, amount: posInt, biller_category: str },
  CARD_TXN: { customer: CUSTOMER, account_id: str, amount: posInt, card_id: str, merchant: { id: str, category: str, country: str }, entry_mode: oneOf('ONLINE', 'POS') },
  DEVICE_CHANGE: { customer: CUSTOMER, old_device_id: str, new_device_id: str },
  LOGIN: { customer: CUSTOMER, device_id: str, geo: str, success: v => typeof v === 'boolean' },
  MFS_CASHOUT: { customer: CUSTOMER, account_id: str, amount: posInt, agent_id: str, geo: str },
  PASSWORD_RESET: { customer: CUSTOMER, device_id: str, method: str },
  REMITTANCE_IN: { customer: CUSTOMER, account_id: str, amount: posInt, source_country: str },
  RULES_UPDATE: { rules: obj },
  SALARY_CREDIT: { customer: CUSTOMER, account_id: str, amount: posInt, source: str },
  SESSION_END: {},
  SESSION_START: { config: { night_start: ts, night_end: ts, hold_capacity_per_hour: nonNegInt, gap_timeout_ms: nonNegInt, accounts: Array.isArray, rules: obj } },
  SIM_SWAP: { customer: CUSTOMER },
  TRANSFER: { customer: CUSTOMER, account_id: str, amount: posInt, rail: oneOf('NPSB', 'BEFTN', 'RTGS', 'INTERNAL'), device_id: str, geo: str, counterparty: PARTY },
};

// Returns an error code or null. MISSING_FIELD for absent/null, INVALID_FIELD for wrong type/value.
function check(o, spec) {
  for (const [k, t] of Object.entries(spec)) {
    const v = o[k];
    if (v === undefined || v === null) return 'MISSING_FIELD';
    if (typeof t === 'function') { if (!t(v)) return 'INVALID_FIELD'; }
    else { if (!obj(v)) return 'INVALID_FIELD'; const e = check(v, t); if (e) return e; }
  }
  return null;
}

function validate(ev) {
  if (!obj(ev)) return 'MALFORMED_JSON';
  for (const k of ['session_id', 'seq', 'type', 'ts', 'received_at']) if (ev[k] === undefined || ev[k] === null) return 'MISSING_FIELD';
  if (!str(ev.type)) return 'INVALID_FIELD';
  if (!TYPES.includes(ev.type)) return 'UNKNOWN_TYPE';
  if (!str(ev.session_id) || !posInt(ev.seq) || !ts(ev.ts) || !ts(ev.received_at)) return 'INVALID_FIELD';
  const e = check(ev, SPEC[ev.type]);
  if (e) return e;
  if (ev.type === 'TRANSFER') {
    if (!('first_seen' in ev.counterparty)) return 'MISSING_FIELD';
    const fs = ev.counterparty.first_seen;
    if (fs !== null && !(str(fs) && DATE.test(fs) && realDate(fs))) return 'INVALID_FIELD';
  }
  if ((ev.type === 'TRANSFER' || ev.type === 'MFS_CASHOUT') && ev.memo !== undefined && ev.memo !== null && !str(ev.memo)) return 'INVALID_FIELD';
  if (ev.type === 'SESSION_START') {
    for (const a of ev.config.accounts) {
      if (!obj(a)) return 'INVALID_FIELD';
      const ae = check(a, { account_id: str, customer_id: str, balance: isInt });
      if (ae) return ae;
    }
    return null;
  }
  const s = sessions.get(ev.session_id);
  if (!s) return 'UNKNOWN_SESSION';
  if (SPEC[ev.type].account_id && !s.balances.has(ev.account_id)) return 'UNKNOWN_ACCOUNT';
  if (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' && !s.balances.has(ev.counterparty.account_id)) return 'UNKNOWN_ACCOUNT';
  return null;
}

const send = (res, status, body) => {
  const b = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
};

const server = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && (path === '/health' || path === '/')) return send(res, 200, { status: 'ok' });
  if (req.method !== 'POST' || path !== '/decide') return send(res, 404, { error: 'NOT_FOUND' });
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    let ev;
    try { ev = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'MALFORMED_JSON' }); }
    try {
      const err = validate(ev);
      if (err) return send(res, 400, { error: err });
      const r = await submit(ev);
      send(res, r.status, r.body);
    } catch (e) {
      console.error(e);
      send(res, 200, { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
    }
  });
});
server.keepAliveTimeout = 65000;
server.listen(process.env.PORT || 3000, () => console.log('listening on', process.env.PORT || 3000));

// Keep-alive: hit our own public URL (through the host's proxy) so an idle free instance never sleeps
// and loses in-memory night state. RENDER_EXTERNAL_URL is set by Render; no-op elsewhere.
const selfUrl = process.env.RENDER_EXTERNAL_URL || process.env.KEEPALIVE_URL;
if (selfUrl) setInterval(() => fetch(selfUrl + '/health').catch(() => {}), 5 * 60 * 1000).unref();
module.exports = { validate };
