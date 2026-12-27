// Rust/WASM 优化核心与 JS 求解器交叉验证：精确 DP 逐分一致 + 大购物车质量/约束/性能
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert');

const contentPath = process.argv[2];
const wasmPath = process.argv[3];
const code = fs.readFileSync(contentPath, 'utf8');
const wasmBytes = fs.readFileSync(wasmPath);

const sandbox = {
  console, setTimeout, clearTimeout,
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  chrome: {
    runtime: { onMessage: { addListener() {} }, sendMessage: async () => null },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  },
  document: { cookie: '', querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
  location: { href: 'https://checkout2.iherb.com/cart', reload() {} },
  getComputedStyle: () => ({ textDecorationLine: '', visibility: 'visible', display: 'block' }),
  URLSearchParams, Intl, TextDecoder, TextEncoder,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.window.addEventListener = () => {};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const api = sandbox.__cartMaker;
api.getState().currencyCode = 'CNY';

let seed = 987654321;
function rand() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
const rnd = (a, b) => a + rand() * (b - a);
const rndInt = (a, b) => Math.floor(rnd(a, b + 1));
const round2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;

function mkItem(id, listUnit, baseUnit, qty, extra = {}) {
  return {
    id: 'p-' + id, pid: String(id), name: 'Item' + id,
    qty, listUnit, baseUnit,
    brandCode: extra.brandCode || 'NOW',
    isSpecial: !!extra.isSpecial,
    baseRule: extra.baseRule || null,
    qual: extra.qual === true,
    qualUnitPrice: extra.qualUnitPrice !== undefined ? extra.qualUnitPrice : null,
  };
}
function mkProfile(code, items, opts = {}) {
  const tiers = opts.tiers || [{ min: opts.threshold || 0, pct: opts.pct != null ? opts.pct : 20 }];
  return {
    code,
    rateModel: opts.rateModel !== false,
    discountBase: opts.discountBase || 'list',
    tiers,
    appliedPct: tiers[tiers.length - 1].pct,
    eligible: opts.eligible || items.map(() => true),
    unitPrice: opts.unitPrice || items.map((it, i) => (opts.eligible ? opts.eligible[i] : true) ? it.listUnit * (1 - tiers[0].pct / 100) : it.baseUnit),
    threshold: opts.threshold != null ? opts.threshold : Math.min(...tiers.map((t) => t.min)),
    pct: tiers[0].pct,
    firstOrderOnly: !!opts.firstOrderOnly,
    maxUses: opts.maxUses || 0,
    totalDiscount: 1, totalBase: 0, totalWith: 0, netDiscount: 0, summary: '', meta: {},
  };
}
function makeModel(items, profiles, settings = {}) {
  return {
    items, isCN: settings.isCN !== false, currencyCode: 'CNY', taxRate: 0.13,
    taxFreeMax: settings.taxFreeMax != null ? settings.taxFreeMax : 384,
    freeShippingMin: settings.freeShippingMin != null ? settings.freeShippingMin : 288,
    shippingFee: settings.shippingFee != null ? settings.shippingFee : 20,
    brandPromoMin: settings.brandPromoMin != null ? settings.brandPromoMin : 140,
    profiles, invalid: [], conditionals: [],
  };
}

const wasmModule = new WebAssembly.Module(wasmBytes);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const ex = wasmInstance.exports;

function runRust(model) {
  const input = api.encodeModelBinary(model);
  const ptr = ex.alloc(input.length);
  new Uint8Array(ex.memory.buffer, ptr, input.length).set(input);
  ex.solve(ptr, input.length);
  ex.dealloc(ptr, input.length);
  const outPtr = ex.result_ptr();
  const outLen = ex.result_len();
  const out = new Uint8Array(ex.memory.buffer, outPtr, outLen).slice();
  const decoded = api.decodePlanBinary(out, model.items.length);
  const orders = [];
  for (const o of decoded.orders) {
    const prof = o.profileIndex >= 0 ? model.profiles[o.profileIndex] : null;
    const ev = prof ? api.evaluateOrder(o.counts, model, [prof]) : api.evaluateOrder(o.counts, model, []);
    assert.ok(Math.abs(ev.total - o.total) < 0.011, 'rust order total mismatch ' + o.total + ' vs ' + ev.total);
    orders.push(api.buildOrderObject(model, model.items, o.counts, ev));
  }
  orders.sort((a, b) => b.listSubtotal - a.listSubtotal || b.total - a.total);
  const total = round2(orders.reduce((s, o) => s + o.total, 0));
  assert.ok(Math.abs(total - decoded.total) < 0.011, 'rust plan total mismatch ' + total + ' vs ' + decoded.total);
  return { decoded, orders, total, exact: decoded.exact };
}

function validatePlan(plan, model, label) {
  const n = model.items.length;
  const sums = new Array(n).fill(0);
  let sum = 0;
  let firstUsed = 0;
  const usage = {};
  for (const o of plan.orders) {
    assert.ok(o.items.length > 0, label + ': empty order');
    for (let i = 0; i < n; i++) sums[i] += o.counts[i];
    sum += o.total;
    if (o.code) {
      const p = model.profiles.find((x) => x.code === o.code);
      if (p) {
        if (p.firstOrderOnly) firstUsed++;
        if (p.maxUses > 0) usage[p.code] = (usage[p.code] || 0) + 1;
      }
    }
  }
  for (let i = 0; i < n; i++) assert.strictEqual(sums[i], model.items[i].qty, label + ': count mismatch item ' + i);
  assert.ok(Math.abs(round2(sum) - plan.total) < 1e-9, label + ': total sum mismatch');
  assert.ok(firstUsed <= 1, label + ': first-order code used ' + firstUsed + ' times');
  for (const p of model.profiles) if (p.maxUses > 0) assert.ok((usage[p.code] || 0) <= p.maxUses, label + ': maxUses exceeded');
}

let passed = 0;
function test(name, fn) {
  const t0 = Date.now();
  fn();
  passed++;
  console.log(`PASS ${name} (${Date.now() - t0}ms)`);
}

test('wasm exact DP matches JS exact DP on 40 randomized small instances (incl. brand promo / special / base mode)', () => {
  for (let tc = 0; tc < 40; tc++) {
    const n = rndInt(2, 4);
    const items = [];
    for (let i = 0; i < n; i++) {
      const qty = rndInt(1, 2);
      const list = round2(rnd(30, 360));
      const base = rand() < 0.35 ? round2(list * rnd(0.5, 0.95)) : list;
      const brand = ['CGN', 'DRB', 'NOW', 'BR'][rndInt(0, 3)];
      let baseRule = null;
      if (rand() < 0.35) {
        const steps = [];
        const nSteps = rndInt(1, 2);
        for (let s = 0; s < nSteps; s++) steps.push({ pct: [10, 15, 25, 40][rndInt(0, 3)] });
        baseRule = { steps };
      }
      items.push(mkItem(i + 1, list, base, qty, { brandCode: brand, isSpecial: rand() < 0.2, baseRule, qual: rand() < 0.5, qualUnitPrice: rand() < 0.3 ? round2(list * 0.87) : null }));
    }
    const profiles = [];
    const nProf = rndInt(1, 4);
    for (let p = 0; p < nProf; p++) {
      const threshold = rand() < 0.5 ? 0 : round2(rnd(50, 420));
      const pct = [10, 15, 20, 25, 30][rndInt(0, 4)];
      const tiers = rand() < 0.4
        ? [{ min: threshold, pct: Math.max(5, pct - 10) }, { min: threshold + round2(rnd(80, 220)), pct }]
        : [{ min: threshold, pct }];
      const eligible = items.map(() => rand() < 0.85);
      if (!eligible.some(Boolean)) eligible[0] = true;
      const firstOrderOnly = rand() < 0.15;
      const maxUses = !firstOrderOnly && rand() < 0.2 ? rndInt(1, 2) : 0;
      const discountBase = rand() < 0.15 ? 'base' : 'list';
      profiles.push(mkProfile('P' + p, items, {
        tiers, eligible, firstOrderOnly, maxUses, threshold, discountBase,
        unitPrice: items.map((it, i) => eligible[i] ? (discountBase === 'base' ? it.baseUnit : it.listUnit) * (1 - tiers[0].pct / 100) : it.baseUnit),
      }));
    }
    const model = makeModel(items, profiles, { brandPromoMin: rand() < 0.5 ? 140 : 0 });
    const jsPlan = api.optimizePartition(model);
    const rustPlan = runRust(model);
    assert.strictEqual(jsPlan.exact, true, `case ${tc}: JS expected exact`);
    assert.strictEqual(rustPlan.exact, true, `case ${tc}: Rust expected exact`);
    assert.ok(Math.abs(jsPlan.total - rustPlan.total) < 0.001, `case ${tc}: total JS ${jsPlan.total} vs Rust ${rustPlan.total}`);
    validatePlan(rustPlan, model, `wasm exact ${tc}`);
  }
});

test('wasm 18-item synthetic cart (heuristic): quality + constraints + timing', () => {
  const rows = [
    [58.87, 1, true], [57.79, 1, true], [131.47, 1, false], [80.65, 1, true], [35.07, 1, false],
    [64.75, 2, true], [49.36, 1, false], [362.95, 2, true], [70.79, 1, false], [36.22, 1, true],
    [37.29, 1, true], [131.16, 1, true], [105.89, 1, true], [66.75, 1, false], [75.58, 1, false],
    [103.44, 1, true], [144.24, 1, false], [183.30, 2, true],
  ];
  const items = rows.map(([line, qty, cgn], i) => mkItem(1000 + i, line / qty, line / qty, qty, { brandCode: cgn ? 'CGN' : 'NOW' }));
  const profiles = [
    mkProfile('25SFQ4', items, { tiers: [{ min: 268.03, pct: 15 }, { min: 402.04, pct: 25 }] }),
    mkProfile('HAYLEY25', items, { tiers: [{ min: 469.05, pct: 25 }] }),
    mkProfile('DEC26HB', items, { tiers: [{ min: 0, pct: 25 }], eligible: rows.map((r) => r[2]) }),
  ];
  const model = makeModel(items, profiles, { brandPromoMin: 140 });
  const t0 = Date.now();
  const rustPlan = runRust(model);
  const ms = Date.now() - t0;
  validatePlan(rustPlan, model, 'wasm 18');
  console.log(`  Rust 18-item: ${ms}ms exact=${rustPlan.exact} orders=${rustPlan.orders.length} total=${rustPlan.total} codes=${rustPlan.orders.map(o => o.code).join(',')}`);
  console.log('  orders:', rustPlan.orders.map(o => ({ code: o.code, base: o.baseSubtotal, total: o.total, shipBasis: o.shipBasis, free: o.freeShip })));
  assert.ok(rustPlan.total <= 1210, '18-item total should be near optimum, got ' + rustPlan.total);
  assert.ok(ms < 30000, '18-item runtime too slow: ' + ms);
});

test('wasm heuristic on limited-code heavy 17-item cart respects constraints & comparable to JS', () => {
  const items = [];
  for (let i = 0; i < 17; i++) {
    const price = round2(56 + i * 11.3);
    items.push(mkItem(i + 1, price, price, 1, { brandCode: i % 3 === 0 ? 'CGN' : 'NOW' }));
  }
  const profiles = [
    mkProfile('FIRST', items, { pct: 33, firstOrderOnly: true, threshold: 0 }),
    mkProfile('ONCE', items, { pct: 25, maxUses: 1, threshold: 100 }),
    mkProfile('TWICE', items, { pct: 15, maxUses: 2, threshold: 0 }),
  ];
  const model = makeModel(items, profiles, { brandPromoMin: 140 });
  const rustPlan = runRust(model);
  validatePlan(rustPlan, model, 'wasm 17 limited');
  const jsPlan = api.optimizePartition(model);
  validatePlan(jsPlan, model, 'js 17 limited');
  console.log('  Rust 17-item limited total=' + rustPlan.total + ' orders=' + rustPlan.orders.length + ' codes=' + rustPlan.orders.map(o => o.code || '-').join(','));
  console.log('  JS   17-item limited total=' + jsPlan.total + ' exact=' + jsPlan.exact);
  assert.ok(rustPlan.total <= jsPlan.total + 1.5, `Rust ${rustPlan.total} should be comparable to JS ${jsPlan.total}`);
});

test('wasm heuristic quality on 6 randomized large carts vs JS time-budgeted SA', () => {
  let maxDiff = -Infinity;
  let sumDiff = 0;
  for (let tc = 0; tc < 6; tc++) {
    const n = rndInt(14, 17);
    const items = [];
    for (let i = 0; i < n; i++) {
      const qty = rand() < 0.25 ? 2 : 1;
      const list = round2(rnd(35, 320));
      const base = rand() < 0.15 ? round2(list * rnd(0.55, 0.9)) : list;
      const brand = ['CGN', 'DRB', 'NOW', 'BR'][rndInt(0, 3)];
      items.push(mkItem(i + 1, list, base, qty, { brandCode: brand, isSpecial: rand() < 0.15 }));
    }
    const profiles = [];
    const nProf = rndInt(3, 5);
    for (let p = 0; p < nProf; p++) {
      const pct = [10, 15, 20, 25][rndInt(0, 3)];
      const threshold = rand() < 0.5 ? 0 : round2(rnd(100, 600));
      const eligible = items.map(() => rand() < 0.82);
      if (!eligible.some(Boolean)) eligible[0] = true;
      const firstOrderOnly = p === 0 && rand() < 0.25;
      const maxUses = !firstOrderOnly && p === 1 && rand() < 0.25 ? 2 : 0;
      profiles.push(mkProfile('S' + p, items, {
        threshold, pct, eligible, firstOrderOnly, maxUses,
        tiers: threshold > 0 ? [{ min: threshold, pct: Math.max(5, pct - 5) }, { min: threshold + 150, pct }] : [{ min: 0, pct }],
        unitPrice: items.map((it, i) => eligible[i] ? it.baseUnit * (1 - pct / 100) : it.baseUnit),
      }));
    }
    const model = makeModel(items, profiles, { brandPromoMin: 140 });
    const t0 = Date.now();
    const rustPlan = runRust(model);
    const rustMs = Date.now() - t0;
    validatePlan(rustPlan, model, `wasm large ${tc}`);
    const jsPlan = api.optimizePartition(model);
    validatePlan(jsPlan, model, `js large ${tc}`);
    const diff = rustPlan.total - jsPlan.total;
    maxDiff = Math.max(maxDiff, diff);
    sumDiff += diff;
    console.log(`  case ${tc}: n=${n} Rust=${rustPlan.total} (${rustMs}ms) JS=${jsPlan.total} diff=${diff.toFixed(2)}`);
    assert.ok(diff <= 2.0, `case ${tc}: Rust ${rustPlan.total} much worse than JS ${jsPlan.total}`);
  }
  console.log(`  avg diff=${(sumDiff / 6).toFixed(2)}, max diff=${maxDiff.toFixed(2)}`);
});

test('rust core hardening: depth cap, huge maxUses, non-CN reject, NaN/17-step parity', () => {
  function rawSolve(model) {
    const input = api.encodeModelBinary(model);
    const ptr = ex.alloc(input.length);
    new Uint8Array(ex.memory.buffer, ptr, input.length).set(input);
    let trap = null;
    try { ex.solve(ptr, input.length); } catch (e) { trap = e; } finally { ex.dealloc(ptr, input.length); }
    if (trap) throw trap;
    const status = new Uint8Array(ex.memory.buffer, ex.result_ptr(), 1)[0];
    const bytes = new Uint8Array(ex.memory.buffer, ex.result_ptr(), ex.result_len()).slice();
    return { status, bytes };
  }
  {
    const items = [mkItem(1, 1, 1, 2000)];
    const m = makeModel(items, [mkProfile('C20', items, { pct: 20 })]);
    const r = rawSolve(m);
    assert.strictEqual(r.status, 0);
    const dec = api.decodePlanBinary(r.bytes, 1);
    assert.strictEqual(dec.exact, false);
    assert.strictEqual(dec.orders.reduce((s, o) => s + o.counts[0], 0), 2000);
  }
  {
    const items = [mkItem(1, 100, 100, 1), mkItem(2, 100, 100, 1)];
    const p = mkProfile('ONCE', items, { pct: 25 }); p.maxUses = 1e9;
    const m = makeModel(items, [p]);
    const r = rawSolve(m);
    assert.strictEqual(r.status, 0);
    const dec = api.decodePlanBinary(r.bytes, 2);
    assert.strictEqual(dec.orders.length, 1);
  }
  {
    const items = [mkItem(1, 100, 100, 1)];
    const m = makeModel(items, [mkProfile('C20', items)], { isCN: false });
    const r = rawSolve(m);
    assert.strictEqual(r.status, 1);
  }
  {
    const items = [mkItem(1, 10, 10, 1), mkItem(2, 1000, 1000, 1)];
    const p = mkProfile('NAN', items, { pct: 20 });
    p.unitPrice = [NaN, 800];
    const m = makeModel(items, [p]);
    const r = rawSolve(m);
    assert.strictEqual(r.status, 0);
    const dec = api.decodePlanBinary(r.bytes, 2);
    const js = api.optimizePartition(m);
    assert.ok(Math.abs(dec.total - js.total) < 0.011, `NaN parity ${dec.total} vs ${js.total}`);
  }
  {
    const steps = Array.from({ length: 17 }, () => ({ pct: 10 }));
    const items = [mkItem(1, 100, 100, 1, { baseRule: { steps } })];
    const m = makeModel(items, [mkProfile('C20', items, { pct: 20 })]);
    const r = rawSolve(m);
    assert.strictEqual(r.status, 0);
    const dec = api.decodePlanBinary(r.bytes, 1);
    const js = api.optimizePartition(m);
    assert.ok(Math.abs(dec.total - js.total) < 0.011, `steps parity ${dec.total} vs ${js.total}`);
  }
});

test('rust heuristic performance stays bounded on 100-item cart with limited codes', () => {
  let seed = 42;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const items = [];
  for (let i = 0; i < 100; i++) {
    const list = Math.round((20 + rand() * 180) * 100) / 100;
    const base = Math.round(list * (0.8 + rand() * 0.2) * 100) / 100;
    items.push(mkItem(i + 1, list, base, 1, { brandCode: rand() < 0.3 ? 'CGN' : 'NOW' }));
  }
  const mk = (code, pct, extra = {}) => mkProfile(code, items, { pct, threshold: extra.threshold || 0, firstOrderOnly: !!extra.firstOrderOnly, maxUses: extra.maxUses || 0, eligible: items.map(() => true) });
  const model = makeModel(items, [mk('P20', 20, { threshold: 200 }), mk('P25', 25, { threshold: 350 }), mk('BRAND', 22, { threshold: 150 }), mk('FIRST', 30, { firstOrderOnly: true }), mk('ONCE', 28, { maxUses: 1 })]);
  const input = api.encodeModelBinary(model);
  const ptr = ex.alloc(input.length);
  new Uint8Array(ex.memory.buffer, ptr, input.length).set(input);
  const t0 = Date.now();
  ex.solve(ptr, input.length);
  const ms = Date.now() - t0;
  ex.dealloc(ptr, input.length);
  const dec = api.decodePlanBinary(new Uint8Array(ex.memory.buffer, ex.result_ptr(), ex.result_len()).slice(), 100);
  assert.strictEqual(dec.exact, false);
  const sums = new Array(100).fill(0);
  for (const o of dec.orders) for (let i = 0; i < 100; i++) sums[i] += o.counts[i];
  assert.ok(sums.every((s) => s === 1), 'all units must be preserved');
  assert.ok(ms < 15000, '100-item solve too slow: ' + ms + 'ms');
  console.log(`  100-item limited Rust heuristic: ${ms}ms orders=${dec.orders.length} total=${dec.total}`);
});

(async () => {
  // Mock background WASM bridge and test content.js optimizePartitionWithCore end-to-end.
  sandbox.chrome.runtime.lastError = null;
  sandbox.chrome.runtime.sendMessage = (msg, cb) => {
    try {
      if (!msg || msg.type !== 'optimizeModel') { cb({ ok: false, error: 'bad type' }); return; }
      const input = api.base64ToBytes(msg.binary);
      const ptr = ex.alloc(input.length);
      new Uint8Array(ex.memory.buffer, ptr, input.length).set(input);
      ex.solve(ptr, input.length);
      ex.dealloc(ptr, input.length);
      const outPtr = ex.result_ptr();
      const outLen = ex.result_len();
      const out = new Uint8Array(ex.memory.buffer, outPtr, outLen).slice();
      cb({ ok: true, binary: api.bytesToBase64(out) });
    } catch (e) { cb({ ok: false, error: String(e) }); }
  };
  const items = [
    mkItem(1, 124.58, 105.892, 2, { brandCode: 'CGN', baseRule: { steps: [{ pct: 15 }] } }),
    mkItem(2, 253.73, 152.24, 1, { brandCode: 'CGN', isSpecial: true, baseRule: { steps: [{ pct: 40 }] } }),
    mkItem(3, 96.05, 81.6425, 2, { brandCode: 'NOW', baseRule: { steps: [{ pct: 15 }] } }),
  ];
  const profiles = [
    mkProfile('P25', items, { tiers: [{ min: 268.03, pct: 15 }, { min: 402.04, pct: 25 }] }),
    mkProfile('FIRST', items, { pct: 30, firstOrderOnly: true, threshold: 0 }),
  ];
  const model = makeModel(items, profiles, { brandPromoMin: 140 });
  const corePlan = await api.optimizePartitionWithCore(model);
  assert.ok(corePlan, 'corePlan should not be null');
  validatePlan(corePlan, model, 'bridge exact');
  const jsPlan = api.optimizePartition(model);
  assert.ok(Math.abs(corePlan.total - jsPlan.total) < 0.001, `bridge total ${corePlan.total} vs ${jsPlan.total}`);
  assert.strictEqual(corePlan.exact, true);
  console.log('PASS content.js WASM bridge (encode -> background mock -> decode -> plan)');

  // Load actual background.js in a VM and verify optimizeModel message handler + WASM loader.
  const path = require('node:path');
  const bgCode = fs.readFileSync(path.join(path.dirname(contentPath), 'background.js'), 'utf8');
  let bgListener = null;
  const bgSandbox = {
    console, setTimeout, clearTimeout, Uint8Array, Int16Array, DataView, WebAssembly, TextDecoder, TextEncoder, AbortController,
    chrome: { runtime: { getURL: (f) => 'ext://' + f, onMessage: { addListener: (fn) => { bgListener = fn; } } } },
    fetch: async (url) => {
      if (String(url).endsWith('optimizer_core.wasm')) {
        const b = fs.readFileSync(wasmPath);
        return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
      }
      return { ok: true, status: 200, text: async () => '<html>ok</html>', url: String(url) };
    },
  };
  bgSandbox.globalThis = bgSandbox;
  vm.createContext(bgSandbox);
  vm.runInContext(bgCode, bgSandbox);
  assert.ok(bgListener, 'background listener registered');
  const bgPlan = await new Promise((resolve, reject) => {
    const handled = bgListener({ type: 'optimizeModel', binary: api.bytesToBase64(api.encodeModelBinary(model)) }, {}, (resp) => {
      try {
        assert.ok(resp && resp.ok, 'background optimize failed: ' + JSON.stringify(resp));
        const dec = api.decodePlanBinary(api.base64ToBytes(resp.binary), model.items.length);
        resolve(dec);
      } catch (e) { reject(e); }
    });
    assert.strictEqual(handled, true, 'background listener must keep channel open');
    setTimeout(() => reject(new Error('background timeout')), 5000);
  });
  assert.ok(Math.abs(bgPlan.total - jsPlan.total) < 0.001, 'background plan total mismatch');
  console.log('PASS background.js WASM loader + optimizeModel message handler');
})().catch((e) => { console.error('FAIL wasm bridge', e && e.stack ? e.stack : e); process.exitCode = 1; });

console.log(`\n${passed} wasm test groups passed.`);
