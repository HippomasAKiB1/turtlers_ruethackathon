// Replays a Night file against a base URL and diffs every response.
// usage: node test/replay.js [night.json] [baseUrl]
const fs = require('fs');
const file = process.argv[2] || __dirname + '/Night_Watch_Night_0.json';
const base = process.argv[3] || 'http://localhost:3000';
const night = JSON.parse(fs.readFileSync(file, 'utf8'));
const sid = 'T-' + Date.now();

(async () => {
  let pass = 0, fail = 0;
  const ds = night.deliveries;
  for (let i = 0; i < ds.length;) {
    // deliver an out-of-order wave concurrently, everything else one by one
    const group = [ds[i]];
    if (ds[i].wave === 'ooo') while (ds[i + group.length] && ds[i + group.length].wave === 'ooo' && ds[i + group.length].block === ds[i].block) group.push(ds[i + group.length]);
    const order = night.waves.find(w => w.kind === 'ooo');
    const sorted = ds[i].wave === 'ooo' && order ? order.order.map(s => group.find(g => g.event.seq === s)).filter(Boolean) : group;
    const t0 = Date.now();
    const results = await Promise.all(sorted.map(async (d, k) => {
      await new Promise(r => setTimeout(r, k * 50));
      const r = await fetch(base + '/decide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...d.event, session_id: sid }) });
      return [d, r.status, await r.json()];
    }));
    for (const [d, status, body] of results) {
      const exp = d.body, bad = [];
      if (status !== d.status) bad.push(`status ${status} != ${d.status}`);
      for (const k of Object.keys(exp)) if (k !== 'explanation' && JSON.stringify(body[k]) !== JSON.stringify(exp[k])) bad.push(`${k}: got ${JSON.stringify(body[k])} want ${JSON.stringify(exp[k])}`);
      if (bad.length) { fail++; console.log('FAIL seq', d.event.seq, bad.join('; ')); } else pass++;
    }
    console.log(`seqs ${sorted.map(d => d.event.seq)} in ${Date.now() - t0}ms`);
    i += group.length;
  }
  console.log(`${pass}/${pass + fail} deliveries match`);
  process.exit(fail ? 1 : 0);
})();
