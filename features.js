// Feature table (Rule Language §2). Each feature: event types counted, key shared with the
// current event, window in minutes (null = latest earlier event), aggregation, filter, and
// whether the current event counts.
const OUT4 = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const KEY = {
  account: e => e.account_id,
  customer: e => e.customer && e.customer.id,
  card: e => e.card_id,
  device: e => e.device_id,
  payee: e => e.counterparty && e.counterparty.account_id,
};
const failed = e => e.success === false;
const F = {};
const def = (name, types, key, win, agg, opt = {}) => { F[name] = { types, key, win, agg, ...opt }; };

def('f.agents_90m', ['MFS_CASHOUT'], 'account', 90, { distinct: e => e.agent_id }, { inc: true });
def('f.bills_20m', ['BILL_PAY'], 'account', 20, 'count');
def('f.card_30m', ['CARD_TXN'], 'card', 30, 'count');
def('f.card_cnt_5m', ['CARD_TXN'], 'card', 5, 'count');
def('f.card_count_10m', ['CARD_TXN'], 'card', 10, 'count');
def('f.card_max_120m', ['CARD_TXN'], 'card', 120, 'max', { inc: true });
def('f.card_max_30m', ['CARD_TXN'], 'card', 30, 'max');
def('f.card_txn_15m', ['CARD_TXN'], 'card', 15, 'count');
def('f.cash_count_60m', ['MFS_CASHOUT'], 'customer', 60, 'count');
def('f.cash_max_45m', ['MFS_CASHOUT'], 'account', 45, 'max');
def('f.cashouts_10m', ['MFS_CASHOUT'], 'account', 10, 'count');
def('f.cp_senders_30m', ['TRANSFER'], 'payee', 30, { distinct: e => e.account_id }, { inc: true });
def('f.cust_amt_60m', ['TRANSFER', 'LOGIN'], 'customer', 60, 'sum');
def('f.dev_big_60m', ['TRANSFER', 'MFS_CASHOUT'], 'device', 60, 'count', { filter: e => typeof e.amount === 'number' && e.amount >= 10000 });
def('f.dev_fail_30m', ['LOGIN'], 'device', 30, 'count', { filter: failed });
def('f.dev_people_60m', ['LOGIN', 'TRANSFER'], 'device', 60, { distinct: e => e.customer && e.customer.id });
def('f.devices_60m', ['LOGIN'], 'customer', 60, { distinct: e => e.device_id });
def('f.failed_25m', ['LOGIN'], 'customer', 25, 'count', { filter: failed });
for (const n of [20, 30, 45, 60]) def(`f.failed_logins_${n}m`, ['LOGIN'], 'customer', n, 'count', { filter: failed });
def('f.last_memo', ['TRANSFER'], 'account', null, { field: 'memo' });
def('f.last_out_memo', ['TRANSFER', 'MFS_CASHOUT'], 'account', null, { field: 'memo' });
def('f.last_reset_method', ['PASSWORD_RESET'], 'customer', null, { field: 'method' });
def('f.mins_since_device_change', ['DEVICE_CHANGE'], 'customer', null, 'mins');
def('f.mins_since_fail', ['LOGIN'], 'customer', null, 'mins', { filter: failed });
def('f.mins_since_login', ['LOGIN'], 'customer', null, 'mins', { filter: e => e.success === true });
def('f.mins_since_out', OUT4, 'account', null, 'mins');
def('f.mins_since_reset', ['PASSWORD_RESET'], 'customer', null, 'mins');
def('f.mins_since_sim_swap', ['SIM_SWAP'], 'customer', null, 'mins');
def('f.new_device', ['DEVICE_CHANGE'], 'customer', null, { field: 'new_device_id' });
def('f.out_cnt_60m', OUT4, 'account', 60, 'count');
for (const n of [10, 15, 20, 25, 30]) def(`f.out_count_${n}m`, OUT4, 'account', n, 'count');
def('f.out_new_sum_90m', ['TRANSFER'], 'account', 90, 'sum', { filter: e => !e.counterparty || e.counterparty.first_seen == null });
def('f.out_sum_30m_inc', OUT4, 'account', 30, 'sum', { inc: true });
for (const n of [15, 30, 60, 90]) def(`f.out_sum_${n}m`, OUT4, 'account', n, 'sum');
def('f.payers_60m', ['TRANSFER'], 'payee', 60, { distinct: e => e.account_id });
def('f.senders_15m', ['TRANSFER'], 'payee', 15, { distinct: e => e.account_id }, { inc: true });
def('f.senders_to_cp_60m', ['TRANSFER'], 'payee', 60, { distinct: e => e.account_id }, { inc: true });
def('f.small_card_10m', ['CARD_TXN'], 'card', 10, 'count', { filter: e => typeof e.amount === 'number' && e.amount <= 100 });
def('f.tr_max_60m', ['TRANSFER'], 'account', 60, 'max');

const tms = e => Date.parse(e.ts);

// history: earlier processed events in seq order. Returns null for "missing".
function computeFeature(name, ev, history) {
  const d = F[name];
  if (!d) return null;
  const keyOf = KEY[d.key];
  const k = keyOf(ev);
  if (k === undefined || k === null) return null;
  const t = tms(ev);
  const ok = e => d.types.includes(e.type) && keyOf(e) === k && (!d.filter || d.filter(e));
  if (d.win === null) {
    for (let i = history.length - 1; i >= 0; i--) {
      const e = history[i];
      if (!ok(e)) continue;
      if (d.agg === 'mins') return Math.floor((t - tms(e)) / 60000);
      const v = e[d.agg.field];
      return v === undefined ? null : v;
    }
    return null;
  }
  const from = t - d.win * 60000;
  const set = history.filter(e => ok(e) && tms(e) >= from && tms(e) <= t);
  if (d.inc && ok(ev)) set.push(ev);
  if (d.agg === 'count') return set.length;
  if (d.agg === 'sum') return set.reduce((s, e) => s + (typeof e.amount === 'number' ? e.amount : 0), 0);
  if (d.agg === 'max') {
    const a = set.filter(e => typeof e.amount === 'number').map(e => e.amount);
    return a.length ? Math.max(...a) : null;
  }
  if (d.agg.distinct) {
    const s = new Set();
    for (const e of set) { const v = d.agg.distinct(e); if (v !== undefined && v !== null) s.add(JSON.stringify(v)); }
    return s.size;
  }
  return null;
}

module.exports = { F, OUT4, computeFeature };
