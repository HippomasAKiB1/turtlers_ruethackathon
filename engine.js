// Per-night state, ordering, ledger and the decision pipeline (Problem Statement §6, §10).
const { OUT4, computeFeature } = require('./features');
const { compileRuleset } = require('./compile');

const MONEY_IN = ['SALARY_CREDIT', 'REMITTANCE_IN'];
const ACK = () => ({ decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
const SEVERITY = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

const sessions = new Map();

// Canonical payload for duplicate detection: everything except received_at.
function payloadKey(ev) {
  const sort = v => Array.isArray(v) ? v.map(sort)
    : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => (o[k] = sort(v[k]), o), {}) : v;
  const { received_at, ...rest } = ev;
  return JSON.stringify(sort(rest));
}

// ---------- condition evaluation (Rule Language §1.3-1.4) ----------
const jtype = v => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
function leaf(fv, op, val) {
  if (op === 'is_missing') return fv === undefined || fv === null;
  if (fv === undefined || fv === null) return false;
  switch (op) {
    case 'eq': return jtype(fv) === jtype(val) && fv === val;
    case 'neq': return jtype(fv) === jtype(val) && fv !== val;
    case 'gt': case 'gte': case 'lt': case 'lte':
      if (typeof fv !== 'number' || typeof val !== 'number') return false;
      return op === 'gt' ? fv > val : op === 'gte' ? fv >= val : op === 'lt' ? fv < val : fv <= val;
    case 'in': case 'not_in': {
      if (!Array.isArray(val)) return false;
      const hit = val.some(x => jtype(x) === jtype(fv) && x === fv);
      return op === 'in' ? hit : !hit;
    }
    case 'contains_any': {
      if (typeof fv !== 'string' || !Array.isArray(val) || !val.length) return false;
      const s = fv.normalize('NFC').toLowerCase();
      return val.some(x => typeof x === 'string' && s.includes(x.normalize('NFC').toLowerCase()));
    }
  }
  return false;
}
function evalCond(c, get) {
  if (!c || typeof c !== 'object') return false;
  if (c.all) return c.all.every(x => evalCond(x, get));
  if (c.any) return c.any.some(x => evalCond(x, get));
  if (c.not) return !evalCond(c.not, get);
  return leaf(get(c.fact), c.op, c.value);
}
function factsOf(c, out) {
  if (!c || typeof c !== 'object') return out;
  if (c.all || c.any) (c.all || c.any).forEach(x => factsOf(x, out));
  else if (c.not) factsOf(c.not, out);
  else if (c.fact) out.add(c.fact);
  return out;
}

// ---------- facts ----------
function eventPath(ev, path) {
  let v = ev;
  for (const p of path.split('.')) { if (v === null || typeof v !== 'object' || Array.isArray(v)) return null; v = v[p]; }
  return v === undefined || Array.isArray(v) || (v && typeof v === 'object') ? null : v;
}
function builtin(s, ev, name) {
  const isT = ev.type === 'TRANSFER';
  const cp = ev.counterparty || {};
  switch (name) {
    case 'account.balance': return s.balances.get(ev.account_id);
    case 'txn.hour': return parseInt(ev.ts.slice(11, 13), 10);
    case 'txn.geo_is_home': return typeof ev.geo === 'string' ? ev.geo === ev.customer.home_geo : null;
    case 'txn.amount_pct_of_monthly_avg': return Math.floor(ev.amount * 100 / Math.max(1, ev.customer.avg_monthly_out));
    case 'counterparty.is_new': return isT ? cp.first_seen === null : null;
    case 'counterparty.first_seen_days':
      if (!isT || cp.first_seen == null) return null;
      return Math.round((Date.parse(ev.ts.slice(0, 10)) - Date.parse(cp.first_seen)) / 86400000);
    case 'counterparty.confirmed_fraud': return isT ? s.fraudPayees.has(cp.account_id) : null;
    case 'counterparty.mins_since_beneficiary_add': {
      if (!isT) return null;
      for (let i = s.history.length - 1; i >= 0; i--) {
        const e = s.history[i];
        if (e.type === 'BENEFICIARY_ADD' && e.customer.id === ev.customer.id && e.beneficiary.account_id === cp.account_id)
          return Math.floor((Date.parse(ev.ts) - Date.parse(e.ts)) / 60000);
      }
      return null;
    }
  }
  return null;
}
function getFact(s, ev, name) {
  if (name.startsWith('event.')) return eventPath(ev, name.slice(6));
  if (name.startsWith('f.')) return computeFeature(name, ev, s.history);
  return builtin(s, ev, name);
}

// ---------- rule engine (step 4) ----------
function runRules(s, ev) {
  const rs = s.ruleset;
  const rules = rs.rules.filter(r => r.enabled !== false);
  const cache = new Map();
  const get = n => { if (!cache.has(n)) { const v = getFact(s, ev, n); cache.set(n, v === undefined ? null : v); } return cache.get(n); };
  const facts = {};
  for (const r of rules) for (const f of factsOf(r.when, new Set())) if (!f.startsWith('event.') && f !== 'unknown') facts[f] = get(f);
  const matched = [];
  for (const r of rules) {
    if (evalCond(r.when, get)) { matched.push(r); if (r.stop) break; }
  }
  let decision, reasons;
  if (!matched.length) { decision = rs.default.decision; reasons = [rs.default.reason]; }
  else {
    decision = matched.reduce((d, r) => SEVERITY[r.then.decision] > SEVERITY[d] ? r.then.decision : d, 'APPROVE');
    reasons = [...new Set(matched.filter(r => r.then.decision === decision).map(r => r.then.reason))];
    if (reasons.length > 1) reasons = reasons.filter(r => r !== 'NONE');
  }
  return { decision, reasons, matched, facts };
}

const hourKey = ev => ev.ts.slice(0, 13);

function moneyOut(s, ev) {
  const avail = s.balances.get(ev.account_id);
  const base = { matched_rules: [], actions: [] };
  if (s.frozen.has(ev.account_id))
    return { decision: 'DECLINE', reason_codes: ['ACCOUNT_FROZEN'], ...base, balance_after: avail, explanation: 'DECLINE: account is frozen.' };
  if (avail < ev.amount)
    return { decision: 'DECLINE', reason_codes: ['INSUFFICIENT_FUNDS'], ...base, balance_after: avail, explanation: `DECLINE: available balance ${avail} is lower than amount ${ev.amount}.` };
  const { decision: d0, reasons, matched, facts } = runRules(s, ev);
  let decision = d0, reason_codes = reasons;
  if (decision === 'HOLD') {
    const hk = hourKey(ev), used = s.holdsUsed.get(hk) || 0;
    if (used >= s.config.hold_capacity_per_hour) { decision = 'APPROVE'; reason_codes = ['HOLD_CAPACITY_EXCEEDED']; }
    else s.holdsUsed.set(hk, used + 1);
  }
  let actions = [];
  if (decision === 'DECLINE' && matched.some(r => r.then.decision === 'DECLINE' && r.then.freeze)) {
    actions = [{ type: 'FREEZE', account_id: ev.account_id }];
    s.frozen.add(ev.account_id);
  }
  const internalTo = ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' ? ev.counterparty.account_id : null;
  if (decision === 'APPROVE') {
    s.balances.set(ev.account_id, avail - ev.amount);
    if (internalTo && s.balances.has(internalTo)) s.balances.set(internalTo, s.balances.get(internalTo) + ev.amount);
  } else if (decision === 'HOLD') {
    s.balances.set(ev.account_id, avail - ev.amount);
    s.holds.set(ev.seq, { account: ev.account_id, amount: ev.amount, internalTo, open: true });
  }
  const ids = matched.map(r => r.id);
  const fs = Object.entries(facts).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
  const explanation = `${decision}${ids.length ? ' by ' + ids.join(', ') : ' (no rule matched, default)'} (${reason_codes.join(', ')}); facts: ${fs || 'none'}.`;
  return { decision, reason_codes, matched_rules: ids, actions, balance_after: s.balances.get(ev.account_id), facts, explanation };
}

function verdict(s, ev) {
  const ref = s.bySeq.get(ev.ref_seq);
  if (!ref) return;
  const h = s.holds.get(ev.ref_seq);
  if (h && h.open) {
    h.open = false;
    if (ev.verdict === 'FRAUD') s.balances.set(h.account, s.balances.get(h.account) + h.amount);
    else if (h.internalTo && s.balances.has(h.internalTo)) s.balances.set(h.internalTo, s.balances.get(h.internalTo) + h.amount);
  }
  if (ev.verdict === 'FRAUD' && ref.type === 'TRANSFER') s.fraudPayees.add(ref.counterparty.account_id);
}

// Process one event in its seq turn. Returns {status, body}.
function processEvent(s, ev) {
  let res;
  if (ev.type === 'RULES_UPDATE') {
    const rs = compileRuleset(ev.rules);
    if (rs) { s.ruleset = rs; res = { status: 200, body: ACK() }; }
    else res = { status: 422, body: { error: 'COMPILATION_FAILED' } };
  } else if (MONEY_IN.includes(ev.type)) {
    s.balances.set(ev.account_id, s.balances.get(ev.account_id) + ev.amount);
    res = { status: 200, body: { decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [], balance_after: s.balances.get(ev.account_id), facts: {}, explanation: `APPROVE: incoming ${ev.type} of ${ev.amount} credited.` } };
  } else if (OUT4.includes(ev.type)) {
    res = { status: 200, body: moneyOut(s, ev) };
  } else {
    if (ev.type === 'ANALYST_VERDICT') verdict(s, ev);
    res = { status: 200, body: ACK() };
  }
  s.history.push(ev);
  s.bySeq.set(ev.seq, ev);
  return res;
}

function newSession(ev) {
  const rs = compileRuleset(ev.config.rules);
  const s = {
    config: ev.config,
    ruleset: rs || { default: ev.config.rules.default, rules: [] },
    balances: new Map(ev.config.accounts.map(a => [a.account_id, a.balance])),
    frozen: new Set(), holds: new Map(), holdsUsed: new Map(), fraudPayees: new Set(),
    history: [ev], bySeq: new Map([[1, ev]]),
    results: new Map(), pending: new Map(), next: ev.seq + 1, timer: null, timerSeq: null,
  };
  s.results.set(ev.seq, { key: payloadKey(ev), res: rs ? { status: 200, body: ACK() } : { status: 422, body: { error: 'COMPILATION_FAILED' } } });
  return s;
}

// Process every buffered event whose turn has come; arm the gap timer for a hole.
function drain(s) {
  while (s.pending.has(s.next)) {
    const p = s.pending.get(s.next);
    s.pending.delete(s.next);
    let res;
    try { res = processEvent(s, p.ev); } catch (e) { console.error(e); res = { status: 200, body: ACK() }; }
    s.results.set(s.next, { key: p.key, res });
    p.waiters.forEach(w => w(res));
    s.next++;
  }
  if (s.pending.size && s.timerSeq !== s.next) {
    clearTimeout(s.timer);
    const gapSeq = s.next;
    s.timerSeq = gapSeq;
    s.timer = setTimeout(() => {
      if (s.next !== gapSeq) return;
      s.results.set(gapSeq, { givenUp: true });
      s.next++;
      s.timerSeq = null;
      drain(s);
    }, s.config.gap_timeout_ms || 1500);
  } else if (!s.pending.size) { clearTimeout(s.timer); s.timerSeq = null; }
}

// Entry point for a validated event. Resolves to {status, body}.
function submit(ev) {
  const key = payloadKey(ev);
  let s = sessions.get(ev.session_id);
  if (ev.type === 'SESSION_START' && !s) {
    s = newSession(ev);
    sessions.set(ev.session_id, s);
    return Promise.resolve(s.results.get(ev.seq).res);
  }
  if (!s) return Promise.resolve({ status: 400, body: { error: 'UNKNOWN_SESSION' } });
  const done = s.results.get(ev.seq);
  if (done) {
    if (done.givenUp) return Promise.resolve({ status: 409, body: { error: 'STALE_SEQ' } });
    if (done.key !== key) return Promise.resolve({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    return Promise.resolve(done.res);
  }
  if (ev.seq < s.next) return Promise.resolve({ status: 409, body: { error: 'STALE_SEQ' } });
  const p = s.pending.get(ev.seq);
  if (p) {
    if (p.key !== key) return Promise.resolve({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    return new Promise(r => p.waiters.push(r));
  }
  return new Promise(r => {
    s.pending.set(ev.seq, { ev, key, waiters: [r] });
    drain(s);
  });
}

module.exports = { submit, sessions, evalCond, leaf, runRules };
