// English rule text -> compiled rule (Rule Language §1.7 conventions + §2 keyword table).
// shortcut: hand-written pattern parser, covers the desk's conventions and the keyword table phrases;
// an unrecognised clause becomes a missing fact (leaf false) instead of failing the whole ruleset.

const REASONS = [
  [/account takeover/, 'ACCOUNT_TAKEOVER'], [/mule activity/, 'MULE_ACTIVITY'],
  [/social engineering scam/, 'SOCIAL_ENGINEERING_SCAM'], [/card testing/, 'CARD_TESTING'],
  [/dormant reactivation/, 'DORMANT_REACTIVATION'], [/no fraud reason/, 'NONE'],
];
const SEGMENTS = { student: 'STUDENT', salaried: 'SALARIED', business: 'BUSINESS', elderly: 'ELDERLY', 'expat famil': 'EXPAT_FAMILY', general: 'GENERAL' };
const TYPE_WORDS = [
  [/mfs cash-?outs?/, 'MFS_CASHOUT'], [/card payments?/, 'CARD_TXN'], [/bill payments?/, 'BILL_PAY'], [/transfers?/, 'TRANSFER'],
  [/salary credits?/, 'SALARY_CREDIT'], [/(incoming )?remittances?/, 'REMITTANCE_IN'], [/logins?/, 'LOGIN'], [/sim swaps?/, 'SIM_SWAP'],
  [/password resets?/, 'PASSWORD_RESET'], [/device changes?/, 'DEVICE_CHANGE'], [/beneficiary adds?/, 'BENEFICIARY_ADD'],
];

function outcome(t) {
  const l = t.toLowerCase();
  const m = l.match(/\b(decline|hold|approve)\b/);
  const decision = m ? m[1].toUpperCase() : null;
  let reason = 'NONE';
  for (const [re, r] of REASONS) if (re.test(l)) { reason = r; break; }
  return {
    then: { decision, reason, freeze: /freeze the account/.test(l) },
    stop: /(don'?t|do not|dont)\s+check any (further|more|other)/.test(l),
  };
}

function stripOutcome(t) {
  return t
    .replace(/\b(then\s+)?(decline|hold|approve)\s+(it|the (payment|event|transaction))(\s+for (the )?analysts?)?/gi, ' ')
    .replace(/\bas (an? )?(account takeover|mule activity|social engineering scam|card testing|dormant reactivation)\b/gi, ' ')
    .replace(/\bwith no fraud reason\b/gi, ' ')
    .replace(/,?\s*(and\s+)?(then\s+)?freeze the account/gi, ' ')
    .replace(/(once (that|this|it) matches,?\s*)?,?\s*(and\s+)?(then\s+)?(don'?t|do not|dont) check any (further|more|other) rules?/gi, ' ')
    .replace(/,?\s*(and\s+)?(then\s+)?keep checking the rest( of the rules)?/gi, ' ');
}

// Quoted strings -> placeholders so commas/"or" inside them don't split clauses.
function protect(t) {
  const qs = [];
  t = t.replace(/[“"]([^"”]*)[”"]/g, (_, s) => { qs.push(s); return ` QQ${qs.length - 1}QQ `; });
  // A list of quoted values (or of numbers after "one of"/"none of") becomes one placeholder holding an array.
  t = t.replace(/QQ\d+QQ(?:\s*,?\s*(?:and|or)?\s*QQ\d+QQ)+/g, m => { qs.push(m.match(/QQ(\d+)QQ/g).map(x => qs[+x.slice(2, -2)])); return ` QQ${qs.length - 1}QQ `; });
  t = t.replace(/((?:one|none) of(?: these| the following)?:?\s*)((?:the number\s+)?-?\d+(?:\s*,?\s*(?:and|or)?\s*(?:the number\s+)?-?\d+)+)/gi, (_, p, m) => { qs.push(m.match(/-?\d+/g).map(Number)); return `${p} QQ${qs.length - 1}QQ `; });
  t = t.replace(/\([^)]*\)/g, m => (/transfer|cash-?out|card|bill/i.test(m) ? ' OUTKINDS ' : ' '));
  t = t.replace(/\bor more\b/gi, 'ORMORE').replace(/\bor less\b/gi, 'ORLESS').replace(/\bmissing or null\b/gi, 'MISSINGORNULL');
  return { t, qs };
}

// Split on separators, then re-attach fragments that only continue the previous clause
// ("..., counting this one, is 3 or more").
function splitTop(t, sep) {
  const out = [];
  for (const x of t.split(sep).filter(x => typeof x === 'string').map(x => x.trim()).filter(Boolean)) {
    if (out.length && /^(counting|including|not counting|excluding|is|was|are|were|has|have|had|ignoring|which|that (?:sent|paid|made|used|were|was|is|are|has|have|had)|this one|in the \d+|over the|during)\b/i.test(x)) out[out.length - 1] += ', ' + x;
    else out.push(x);
  }
  return out;
}

function clean(t) {
  return t.replace(/^[\s,.;:]+|[\s,.;:]+$/g, '')
    .replace(/^(when|if|once) (they|it|that|this|these|those|both|all of them) (do|does|happen|happens|are true|is true|match|matches|hold|holds|come together)\b.*$/i, '')
    .replace(/^(it|this|that|the rule) (only )?(applies|happens|is used|holds|matches|fires)( only)? (when|if)\s+/i, '')
    .replace(/^(the condition( is)?|this is when|this is for)\s*:?\s*/i, '')
    .replace(/^(and|or|if|when|then|also)\s+/i, '')
    .replace(/^(on top of (both of )?(those|that|these),?\s*)/i, '')
    .replace(/^(\w+ things (come together|are true|hold|all hold)|all of these( are true)?|the following( are true)?)\s*:?\s*/i, '')
    .trim();
}

function parseCond(t, qs) {
  t = clean(t);
  let m;
  if ((m = t.match(/^it is not the case that\s+(.*)$/i)) || (m = t.match(/^it's not the case that\s+(.*)$/i)))
    return { not: parseCond(m[1], qs) };
  if (/one of an empty list of conditions|any one of an empty list/i.test(t)) return { any: [] };
  if (/all of an empty list of conditions/i.test(t)) return { all: [] };
  // "or" / "," only separate clauses when a new clause starts after them, so lists of
  // event kinds ("transfers or MFS cash-outs") stay inside one leaf.
  const C = '(?=(?:it|its|it.s|the|their|this|that|these|those|they|there|his|her|what|how|a|an|either|both|whether|all of|any one of|on top|-?\\d+)\\b)';
  const OR = new RegExp('\\s*;\\s*|,?\\s+or\\s+' + C + '|,\\s*' + C, 'i');
  const AND = new RegExp('\\s*;\\s*|,?\\s+and\\s+' + C + '|,\\s*' + C, 'i');
  const sub = p => (/^(either|any one of|any of these|at least one of|both|all of|it is not|it's not)/i.test(p) || OR.test(p) ? parseCond(p, qs) : parseLeaf(p, qs));
  if ((m = t.match(/^(either|any one of these:?|any of these:?|at least one of these:?)\s+(.*)$/i))) {
    // "either A or B, and C": the either-group ends at ", and"
    const chunks = m[2].split(/,\s*and\s+/i);
    const parts = splitTop(chunks[0], OR).map(clean).filter(Boolean);
    const grp = parts.length > 1 ? { any: parts.map(sub) } : sub(chunks[0]);
    if (chunks.length === 1) return grp;
    return { all: [grp, ...chunks.slice(1).flatMap(x => splitTop(x, AND).map(clean).filter(Boolean)).map(sub)] };
  }
  if ((m = t.match(/^(both|all of these:?)\s+(.*)$/i))) {
    const parts = splitTop(m[2], AND).map(clean).filter(Boolean);
    return parts.length > 1 ? { all: parts.map(sub) } : parseCond(m[2], qs);
  }
  // Top level: an "either ... " group runs to the end of the clause; split the rest on commas / "and".
  const ei = t.search(/\b(either|any one of these)\b/i);
  let head = t, tail = null;
  if (ei > 0) { head = t.slice(0, ei); tail = t.slice(ei); }
  // A bare "A or B" with no either/and-list (the desk never mixes them) is an any.
  if (!tail && !/,\s*and\s+/i.test(head)) {
    const ors = splitTop(head, new RegExp(',?\\s+or\\s+' + C, 'i')).map(clean).filter(Boolean);
    if (ors.length > 1) return { any: ors.map(sub) };
  }
  const parts = splitTop(head, AND).map(clean).filter(Boolean);
  if (tail) parts.push(tail);
  if (parts.length === 1 && !tail) return parseLeaf(parts[0], qs);
  if (parts.length === 1) return parseCond(parts[0], qs);
  return { all: parts.map(sub) };
}

function parseValue(s, qs) {
  s = s.trim().replace(/[.,;]+$/, '');
  let m;
  if ((m = s.match(/^(?:the string\s+)?QQ(\d+)QQ/i))) return qs[+m[1]];
  if ((m = s.match(/^(?:the number\s+)?(-?\d+)/i))) return Number(m[1]);
  if (/^true\b/i.test(s)) return true;
  if (/^false\b/i.test(s)) return false;
  if (/^null\b/i.test(s)) return null;
  return s;
}
function parseList(s, qs) {
  if (/empty list/i.test(s)) return [];
  const out = [];
  const re = /(the string\s+)?QQ(\d+)QQ|(the number\s+)?(-?\d+)|\b(true|false|null)\b/gi;
  let m;
  while ((m = re.exec(s))) {
    if (m[2] !== undefined) { const v = qs[+m[2]]; Array.isArray(v) ? out.push(...v) : out.push(v); }
    else if (m[4] !== undefined) out.push(Number(m[4]));
    else out.push(m[5].toLowerCase() === 'true' ? true : m[5].toLowerCase() === 'false' ? false : null);
  }
  if (!out.length) out.push(...s.split(/,\s*|\s+or\s+|\s+and\s+/).map(x => x.trim().toUpperCase().replace(/\s+/g, '_')).filter(Boolean));
  return out;
}

// Comparator + value from a clause. Returns {op, value} or null.
function comparator(t, qs) {
  let m;
  const N = '(?:the number\\s+)?(-?\\d+)';
  if (/MISSINGORNULL/.test(t)) return { op: 'is_missing', value: null };
  if ((m = t.match(/contains any of (these|the following)[^:]*:?\s*(.*)$/i))) return { op: 'contains_any', value: parseList(m[2], qs) };
  if ((m = t.match(/is none of( these| the following)?:?\s*(.*)$/i))) return { op: 'not_in', value: parseList(m[2], qs) };
  if ((m = t.match(/is one of( these| the following)?:?\s*(.*)$/i))) return { op: 'in', value: parseList(m[2], qs) };
  if ((m = t.match(new RegExp(N + '\\s*(?:taka|minutes?|times?|percent|%|days?|payments?|[a-z -]*?)?\\s*ORMORE', 'i')))) return { op: 'gte', value: +m[1] };
  if ((m = t.match(new RegExp('at least\\s+' + N, 'i')))) return { op: 'gte', value: +m[1] };
  if ((m = t.match(new RegExp(N + '\\s*(?:taka|minutes?|times?|percent|%|days?|[a-z -]*?)?\\s*ORLESS', 'i')))) return { op: 'lte', value: +m[1] };
  if ((m = t.match(new RegExp('no more than\\s+' + N, 'i')))) return { op: 'lte', value: +m[1] };
  if ((m = t.match(new RegExp('(?:more|greater|higher|larger|bigger) than\\s+' + N, 'i')))) return { op: 'gt', value: +m[1] };
  if ((m = t.match(new RegExp('(?:less|fewer|lower|smaller) than\\s+' + N, 'i')))) return { op: 'lt', value: +m[1] };
  if ((m = t.match(/(?:is not equal to|is something other than|does not equal|is not)\s+(.*)$/i))) return { op: 'neq', value: parseValue(m[1], qs) };
  if ((m = t.match(/(?:equals|is equal to|is exactly|is)\s+((?:the (?:string|number)\s+)?(?:QQ\d+QQ|-?\d+|true|false|null))/i))) return { op: 'eq', value: parseValue(m[1], qs) };
  return null;
}

const win = t => { const m = t.match(/(\d+)\s*minutes?\s*(before|prior)/i) || t.match(/(?:last|past|previous)\s+(\d+)\s*minutes?/i); return m ? +m[1] : null; };
const counting = t => /\b(how many|number of|times|count|\d+ ORMORE|at least \d+|more than \d+|fewer than|less than \d+ (outgoing|card|transfer|mfs|bill|login|failed))/i.test(t) || /\b(made|sent|had|has|did)\b.*\bpayments?\b/i.test(t);
const summing = t => /\b(total|sum|added up|in all|altogether|combined)\b/i.test(t);
const including = t => !/(not|without) (counting|including)|excluding|does not count|doesn't count|not included/i.test(t) && /(including|counting|together with) (this|the current)|this one (included|counts)|as well as this|also counts/i.test(t);
const largest = t => /\b(largest|biggest|highest|maximum|max)\b/i.test(t);

function factOf(t) {
  const l = t.toLowerCase();
  const W = win(l);
  if (/(the |whether the )login (worked|succeeded|was successful)|whether the login|\bits success\b|\bsuccess (is|was|equals)\b/.test(l)) return 'event.success';
  if (/could still spend|available balance/.test(l)) return 'account.balance';
  if (/sim/.test(l) && /swap/.test(l)) return 'f.mins_since_sim_swap';
  if (/password/.test(l) && /reset/.test(l)) return /minutes?\b.*\bago|minutes since|since .*reset/.test(l) && !/method|how|by\b/.test(l) ? 'f.mins_since_reset' : 'f.last_reset_method';
  if (/device/.test(l) && /(change|moved|switch)/.test(l)) return /minutes/.test(l) ? 'f.mins_since_device_change' : 'f.new_device';
  if (/(fail|unsuccessful|wrong)/.test(l) && /log ?(in|on)|login/.test(l)) {
    if (/device/.test(l) && !/customer/.test(l)) return 'f.dev_fail_30m';
    if (W !== null && !/ago|since the/.test(l)) return W === 25 ? 'f.failed_25m' : `f.failed_logins_${W}m`;
    return 'f.mins_since_fail';
  }
  if (/(successful|succeeded|logged in successfully|last logged in|last login)/.test(l)) return 'f.mins_since_login';
  if (/different (devices|device)/.test(l)) return 'f.devices_60m';
  if (/different (customers|people|persons)/.test(l)) return 'f.dev_people_60m';
  if (/different (agents|mfs agents)/.test(l)) return 'f.agents_90m';
  if (/different (accounts|senders|payers|customers' accounts)|accounts? (have|has) (sent|paid)/.test(l)) {
    if (W === 15) return 'f.senders_15m';
    if (W === 30) return 'f.cp_senders_30m';
    return including(l) ? 'f.senders_to_cp_60m' : 'f.payers_60m';
  }
  if (/confirmed|fraudster/.test(l)) return 'counterparty.confirmed_fraud';
  if (/beneficiar|saved .*payee|added .*payee/.test(l)) return 'counterparty.mins_since_beneficiary_add';
  if (/first paid|days? (ago|since).*paid|paid .* first/.test(l) && /days?/.test(l)) return 'counterparty.first_seen_days';
  if (/transfer/.test(l) && (summing(l) || /taka .*in transfers|in transfers to/.test(l)) && /(new|never paid|not paid|first time)/.test(l)) return 'f.out_new_sum_90m';
  // "the sum of their amounts in the N minutes before" refers back to outgoing payments
  if (/sum of their amounts|their (total|combined) amount|total of their amounts/.test(l) && W) return `f.out_sum_${W}m`;
  if (/\b(paid|made) .*\bbills?\b/.test(l) && W) return 'f.bills_20m';
  if (/verdict/.test(l)) return 'event.verdict';
  if (/never paid|not paid .* before|new payee|first time .* pa(y|id)|paid before|has paid|payee is (not )?new|payee (is|was) (not )?(a )?new/.test(l)) return 'counterparty.is_new';
  if (/memo/.test(l) && /(last|latest|previous|earlier)/.test(l)) return /cash-?out|OUTKINDS/i.test(t) || /outgoing/.test(l) ? 'f.last_out_memo' : 'f.last_memo';
  if (/(percent|%)/.test(l) && /month/.test(l)) return 'txn.amount_pct_of_monthly_avg';
  if (/outgoing|OUTKINDS/i.test(t) && !/monthly/.test(l)) {
    if (/minutes? (since|ago)|since (the|their|its) (last|latest|previous)/.test(l) && !counting(l)) return 'f.mins_since_out';
    if (summing(l) || /\bamount\b.*\bpayments\b|\btaka\b.*\bpayments\b/.test(l)) return W === 30 && including(l) ? 'f.out_sum_30m_inc' : `f.out_sum_${W}m`;
    return W === 60 ? 'f.out_cnt_60m' : `f.out_count_${W}m`;
  }
  if (/card/.test(l) && /(payment|charge|purchase|transaction|used)/.test(l) && !/merchant|entry|online|point of sale/.test(l)) {
    if (largest(l)) return W === 120 ? 'f.card_max_120m' : 'f.card_max_30m';
    if (/(small|100( taka)? ORLESS|at most 100|no more than 100)/i.test(t)) return 'f.small_card_10m';
    return { 5: 'f.card_cnt_5m', 10: 'f.card_count_10m', 15: 'f.card_txn_15m', 30: 'f.card_30m' }[W] || null;
  }
  if (/device/.test(l) && /(10000|big|large)/.test(l) && /(transfer|cash-?out)/.test(l)) return 'f.dev_big_60m';
  if (/cash-?out/.test(l) && !/agent who/.test(l)) {
    if (largest(l)) return 'f.cash_max_45m';
    if (/customer/.test(l) || W === 60) return 'f.cash_count_60m';
    return 'f.cashouts_10m';
  }
  if (/bill payments/.test(l)) return 'f.bills_20m';
  if (/transfer/.test(l) && largest(l)) return 'f.tr_max_60m';
  if (/transfer/.test(l) && /(new payee|never paid|not paid|first_seen|payees? .* never)/.test(l) && summing(l)) return 'f.out_new_sum_90m';
  if (/device/.test(l) && /(10000|big|large)/.test(l)) return 'f.dev_big_60m';
  if (/(transfers and logins|transfers or logins|logins and transfers)/.test(l)) return 'f.cust_amt_60m';
  if (/hour/.test(l)) return 'txn.hour';
  if (/home|usual (city|district|place)/.test(l) && /(made|from|place|city|district|where|geo|location)/.test(l)) return 'txn.geo_is_home';
  if (/balance/.test(l)) return 'account.balance';
  if (/average monthly|monthly average|usually sends|monthly outgoing/.test(l)) return 'event.customer.avg_monthly_out';
  if (/account (was )?opened|account age|since .*opened|old is the account/.test(l)) return 'event.customer.account_age_days';
  if (/last active|inactive|last activity/.test(l)) return 'event.customer.last_active_days';
  if (/age band|aged|years old/.test(l)) return 'event.customer.age_band';
  if (/segment|customers?\b.*\b(student|salaried|business|elderly|expat|general)|(student|salaried|business|elderly|expat|general)\b.*customer/.test(l)) return 'event.customer.segment';
  if (/rail|sent by|sent over|sent via|by (npsb|beftn|rtgs)|internal/.test(l)) return 'event.rail';
  if (/memo/.test(l)) return 'event.memo';
  if (/merchant/.test(l) && /country/.test(l)) return 'event.merchant.country';
  if (/merchant/.test(l) && /(categor|sells|kind)/.test(l)) return 'event.merchant.category';
  if (/merchant/.test(l)) return 'event.merchant.id';
  if (/entry mode|online|point of sale|\bpos\b|in person/.test(l)) return 'event.entry_mode';
  if (/bill/.test(l)) return 'event.biller_category';
  if (/remittance|source country|came from/.test(l)) return 'event.source_country';
  if (/agent/.test(l)) return 'event.agent_id';
  if (/salary .*paid|employer|who paid/.test(l)) return 'event.source';
  if (/payee'?s? bank|bank of the payee/.test(l)) return 'event.counterparty.bank';
  if (/payee'?s? name|name of the payee/.test(l)) return 'event.counterparty.name';
  if (/payee'?s? account|payee account/.test(l)) return 'event.counterparty.account_id';
  if (/device/.test(l)) return 'event.device_id';
  if (/(city|district|place|geo|location|where)/.test(l)) return 'event.geo';
  if (/amount/.test(l)) return 'event.amount';
  return null;
}

function enumValue(fact, t, qs) {
  const l = t.toLowerCase();
  if (fact === 'event.customer.segment') for (const [w, v] of Object.entries(SEGMENTS)) if (l.includes(w)) return v;
  if (fact === 'event.rail') { const m = l.match(/\b(npsb|beftn|rtgs|internal)\b/); if (m) return m[1].toUpperCase(); }
  if (fact === 'event.verdict') { const m = l.match(/\b(fraud|legit)/); if (m) return m[1].toUpperCase(); }
  if (fact === 'event.entry_mode') return /online/.test(l) ? 'ONLINE' : 'POS';
  if (fact === 'event.customer.age_band') {
    const m = t.match(/(\d+)\s*ORMORE|60\+/); if (m || /60\+/.test(t)) return '60+';
    const r = t.match(/(\d+)\s*(?:-|to)\s*(\d+)/); if (r) return `${r[1]}-${r[2]}`;
  }
  return undefined;
}

function parseLeaf(t, qs) {
  t = clean(t);
  const l = t.toLowerCase();
  const neg = /\b(isn't|is not|are not|wasn't|was not|did not|didn't|does not|doesn't|not)\b/.test(l) && !/is not equal to|something other/.test(l);
  // whole-clause event type: "it's a transfer" / "it's an MFS cash-out"
  const tm = l.match(/^(?:it'?s|it is|this is|the event is)\s+(?:a|an)\s+([a-z -]+)$/);
  if (tm) for (const [re, v] of TYPE_WORDS) if (new RegExp('^' + re.source + '$').test(tm[1].trim())) return { fact: 'event.type', op: 'eq', value: v };
  const fact = factOf(t);
  if (!fact) return { fact: 'unknown', op: 'eq', value: t };
  // A typed value ("the number 1", the string "x") is compared literally, even against a boolean fact.
  if (/the (number|string)\s/i.test(t) && /^(counterparty\.|txn\.geo_is_home|event\.success)/.test(fact)) { const c = comparator(t, qs); if (c) return { fact, ...c }; }
  if (fact === 'counterparty.is_new') {
    const isNew = /never paid|first time|not paid .* before|has not paid|hasn't paid/.test(l) || (/\bnew\b/.test(l) && !/\bnot (a )?new\b|isn't new/.test(l));
    return { fact, op: 'eq', value: isNew };
  }
  if (fact === 'counterparty.confirmed_fraud' || fact === 'txn.geo_is_home') {
    const c = comparator(t, qs);
    if (c && typeof c.value === 'boolean') return { fact, ...c };
    return { fact, op: 'eq', value: !neg && !/outside|away from|other than|differs?/.test(l) };
  }
  if (fact === 'f.dev_big_60m') t = t.replace(/(of |worth )?(at least )?10000( taka)?( ORMORE)?/i, ' ');
  if (fact === 'f.small_card_10m') t = t.replace(/(of )?(at most |no more than )?100( taka)?( ORLESS)?/i, ' ');
  const c = comparator(t, qs);
  const ev = enumValue(fact, t, qs);
  if (ev !== undefined && (!c || ['gte', 'lte'].includes(c.op) && fact === 'event.customer.age_band' || typeof c.value !== 'string' || c.value.length > 20))
    return { fact, op: neg && !c ? 'neq' : (c && c.op === 'neq' ? 'neq' : 'eq'), value: ev };
  if (!c) {
    const q = t.match(/QQ(\d+)QQ/);
    if (q && !Array.isArray(qs[+q[1]])) return { fact, op: neg ? 'neq' : 'eq', value: qs[+q[1]] };
    return { fact: 'unknown', op: 'eq', value: t };
  }
  if (fact === 'event.customer.segment' && Array.isArray(c.value)) c.value = c.value.map(v => (typeof v === 'string' ? (Object.entries(SEGMENTS).find(([w]) => v.toLowerCase().startsWith(w)) || [0, v])[1] : v));
  return { fact, ...c };
}

function compileRule(r) {
  const { then, stop } = outcome(r.text);
  if (!then.decision) throw new Error('no decision in ' + r.id);
  const { t, qs } = protect(stripOutcome(r.text));
  // Sentences: condition may be split across sentences; join them as one all-group.
  const body = t.split(/\.\s+|\.$/).map(clean).filter(x => x && !/^QQ/.test(x) || x).filter(Boolean).join(', and ');
  const when = body ? parseCond(body, qs) : { all: [] };
  return { id: r.id, priority: r.priority, enabled: r.enabled, when, then: { ...then, freeze: then.decision === 'DECLINE' && then.freeze }, stop };
}

function compileRuleset(rs) {
  try {
    const rules = rs.rules.map(r => {
      try { return compileRule(r); } catch (e) { console.error('compile', r.id, e.message); return { id: r.id, priority: r.priority, enabled: r.enabled, when: { any: [] }, then: { decision: 'APPROVE', reason: 'NONE' }, stop: false }; }
    });
    rules.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { version: rs.version, default: rs.default, rules };
  } catch (e) { console.error(e); return null; }
}

module.exports = { compileRuleset, compileRule };
