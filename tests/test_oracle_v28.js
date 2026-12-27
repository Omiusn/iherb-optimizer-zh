// v2.8.0 Rust WASM 核心协议 v2（fixedOff/capAmount 尾部）+ 独立暴力全局最优对拍 + 非CN拒绝 + 确定性测试
'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert');

const contentPath = process.argv[2];
const wasmPath = process.argv[3];
if (!contentPath || !wasmPath) throw new Error('Usage: node tests/test_oracle_v28.js extension/content.js extension/optimizer_core.wasm');
const code = fs.readFileSync(contentPath, 'utf8');
const wasmBytes = fs.readFileSync(wasmPath);

const sandbox = {
  console, setTimeout, clearTimeout,
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async () => null }, storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } },
  document: { cookie: '', querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
  location: { href: 'https://checkout2.iherb.com/cart', reload() {} },
  getComputedStyle: () => ({ textDecorationLine: '', visibility: 'visible', display: 'block' }),
  URLSearchParams, Intl, TextDecoder, TextEncoder,
};
sandbox.window = sandbox; sandbox.globalThis = sandbox; sandbox.window.addEventListener = () => {};
vm.createContext(sandbox); vm.runInContext(code, sandbox);
const api = sandbox.__cartMaker;
api.getState().currencyCode = 'CNY';

const ex = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
function rawSolveBytes(model) {
  const input = api.encodeModelBinary(model);
  const ptr = ex.alloc(input.length);
  let out;
  try {
    new Uint8Array(ex.memory.buffer, ptr, input.length).set(input);
    ex.solve(ptr, input.length);
  } finally {
    try { ex.dealloc(ptr, input.length); } catch {}
  }
  const op = ex.result_ptr(), ol = ex.result_len();
  return new Uint8Array(ex.memory.buffer, op, ol).slice();
}

function round2(x) { return Math.round((x + Number.EPSILON) * 100) / 100; }
function mkIt(id, listUnit, baseUnit, qty, extra = {}) {
  return { id: 'p-' + id, pid: String(id), name: 'I' + id, qty, listUnit, baseUnit, brandCode: extra.brandCode || 'NOW', isSpecial: !!extra.isSpecial, baseRule: extra.baseRule || null, qual: extra.qual !== undefined ? extra.qual === true : extra.brandCode === 'CGN' };
}
function mkProf(code, items, opts = {}) {
  const tiers = opts.tiers || [{ min: opts.threshold != null ? opts.threshold : 0, pct: opts.pct != null ? opts.pct : 20 }];
  const elig = opts.eligible || items.map(() => true);
  return {
    code, rateModel: opts.rateModel !== false, discountBase: opts.discountBase || 'list',
    tiers, appliedPct: opts.pct != null ? opts.pct : (tiers[tiers.length - 1].pct || null),
    eligible: elig,
    unitPrice: items.map((it, i) => !elig[i] ? it.baseUnit : (opts.fixedOff ? Math.max(0, it.baseUnit - opts.fixedOff) : it.listUnit * (1 - (tiers[0].pct || 0) / 100))),
    fixedOff: opts.fixedOff || 0, capAmount: opts.capAmount || 0,
    threshold: opts.threshold != null ? opts.threshold : Math.min(...tiers.map((t) => Number(t.min) || 0)),
    pct: tiers[0].pct || 0, firstOrderOnly: !!opts.firstOrderOnly, maxUses: opts.maxUses || 0,
    totalDiscount: 1, totalBase: 0, totalWith: 0, netDiscount: 0, summary: '', meta: {},
  };
}
function baseModel(items, profiles) {
  return { items, isCN: true, currencyCode: 'CNY', taxRate: 0.13, taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20, brandPromoMin: 140, profiles, invalid: [], conditionals: [] };
}

function verifyWasmPlan(model, decoded, label) {
  assert.strictEqual(typeof decoded.exact, 'boolean', label + ' exact bool');
  assert.ok(Array.isArray(decoded.orders) && decoded.orders.length >= 1, label + ' 订单非空');
  const used = new Array(model.items.length).fill(0);
  const useByCode = new Map();
  let sum = 0;
  for (const o of decoded.orders) {
    assert.ok(Number.isInteger(o.profileIndex) && o.profileIndex >= -1 && o.profileIndex < model.profiles.length, `${label} profileIndex 合法: ${o.profileIndex}`);
    const prof = o.profileIndex >= 0 ? model.profiles[o.profileIndex] : null;
    o.counts.forEach((c, i) => { assert.ok(Number.isInteger(c) && c >= 0); used[i] += c; });
    const ev = api.evaluateOrder(o.counts, model, prof ? [prof] : []);
    assert.notStrictEqual(ev.feasible, false, label + ' 订单可行');
    assert.strictEqual(ev.code || null, prof ? prof.code : null, `${label} 禁止静默换码`);
    assert.ok(Math.abs(ev.total - o.total) < 0.011, `${label} 每单总价重算一致 ${ev.total} vs ${o.total}`);
    sum += ev.total;
    if (prof) useByCode.set(prof.code, (useByCode.get(prof.code) || 0) + 1);
  }
  model.items.forEach((it, i) => assert.strictEqual(used[i], it.qty, `${label} 件数守恒`));
  assert.ok(Math.abs(sum - decoded.total) < 0.011, `${label} 总成本与逐单和一致`);
  for (const [cName, cnt] of useByCode.entries()) {
    const p = model.profiles.find((x) => x.code === cName);
    const mu = p && Number(p.maxUses) > 0 && Number(p.maxUses) < 1000000 ? Number(p.maxUses) : Infinity;
    assert.ok(cnt <= mu, `${label} 码 ${cName} 使用 ${cnt} 超 maxUses=${mu}`);
    if (p && p.firstOrderOnly) assert.ok(cnt <= 1, `${label} 首单码不超 1 单`);
  }
}

function bruteForceBest(model, api) {
  const items = model.items.filter((it) => it.qty > 0);
  const m = items.length;
  const profs = model.profiles;
  const limitedIdx = profs.map((p, i) => (Number(p.maxUses) > 0 && Number(p.maxUses) < 1000000 ? i : -1)).filter((i) => i >= 0);
  const cache = new Map(), subsetCache = new Map(), evCache = new Map();
  function subsetsFrom(rem) {
    const rk = rem.join(',');
    if (subsetCache.has(rk)) return subsetCache.get(rk);
    const list = [], cur = new Array(m).fill(0);
    (function gen(pos) {
      if (pos === m) { if (cur.some((x) => x > 0)) list.push(cur.slice()); return; }
      for (let c = 0; c <= rem[pos]; c++) { cur[pos] = c; gen(pos + 1); }
      cur[pos] = 0;
    })(0);
    subsetCache.set(rk, list);
    return list;
  }
  function fullCounts(sub) {
    const out = new Array(model.items.length).fill(0);
    let gi = 0;
    for (let i = 0; i < model.items.length; i++) if (model.items[i].qty > 0) out[i] = sub[gi++];
    return out;
  }
  function evFor(fullC, p) {
    const k = fullC.join(',') + '@' + (p ? p.code : '');
    if (evCache.has(k)) return evCache.get(k);
    const ev = api.evaluateOrder(fullC, model, p ? [p] : []);
    evCache.set(k, ev);
    return ev;
  }
  function dfs(rem, limUses, firstUsed) {
    if (rem.every((x) => x === 0)) return 0;
    const key = rem.join(',') + '|' + limUses.join(',') + '|' + (firstUsed ? 1 : 0);
    if (cache.has(key)) return cache.get(key);
    let best = Infinity;
    for (const sub of subsetsFrom(rem)) {
      const fullC = fullCounts(sub);
      for (let pi = -1; pi < profs.length; pi++) {
        const p = pi >= 0 ? profs[pi] : null;
        if (p && p.firstOrderOnly && firstUsed) continue;
        let nlim = limUses;
        if (p && Number(p.maxUses) > 0 && Number(p.maxUses) < 1000000) {
          const li = limitedIdx.indexOf(pi);
          if (limUses[li] + 1 > Number(p.maxUses)) continue;
          nlim = limUses.slice(); nlim[li]++;
        }
        const ev = evFor(fullC, p);
        if (ev.feasible === false || ev.code !== (p ? p.code : null)) continue;
        const cost = ev.total + dfs(sub.map((c, k) => rem[k] - c), nlim, firstUsed || !!(p && p.firstOrderOnly));
        if (cost < best) best = cost;
      }
    }
    cache.set(key, best);
    return best;
  }
  return dfs(items.map((it) => it.qty), limitedIdx.map(() => 0), false);
}

// 1) 非 CN 底层返回 status=1
{
  const m = baseModel([mkIt(1, 100, 100, 1)], []);
  m.isCN = false;
  const raw = rawSolveBytes(m);
  assert.strictEqual(raw[0], 1, '非中国区模型 WASM 首字节 status=1');
  console.log('PASS 非中国区模型返回 status=1');
}

// 2) 协议 v2 fixedOff / capAmount 尾部在 WASM 精确求解与计价中真实生效（不被忽略）
{
  const it = mkIt(1, 100, 100, 2);
  const pFix = mkProf('VFIX30', [it], { rateModel: false, fixedOff: 30, maxUses: 2 });
  const pCap = mkProf('VCAP25', [it], { tiers: [{ min: 0, pct: 25 }], capAmount: 15 });
  const m = baseModel([it], [pFix, pCap]);
  const evF = api.evaluateOrder([2], m, [pFix]);
  assert.strictEqual(evF.gross, 170); // 固定减 30 而非按件 60
  assert.strictEqual(evF.codeSavings, 30);
  const evC = api.evaluateOrder([2], m, [pCap]);
  assert.strictEqual(evC.gross, 185); // 25% of 200 = 50，封顶 15
  assert.strictEqual(evC.codeSavings, 15);
  const dec = api.decodePlanBinary(rawSolveBytes(m), m.items.length);
  verifyWasmPlan(m, dec, 'v2 fixed/cap');
  assert.strictEqual(dec.exact, true);
  const brute = bruteForceBest(m, api);
  assert.ok(Math.abs(dec.total - brute) < 0.005, `v2 fixed/cap WASM 精确最优 ${dec.total} == 暴力 ${brute}`);
  // 精确预期：两单各用一次 VFIX30（2件或1件）不如一单 VFIX30 减30 + 一单 VFIX30 减30（每单仅减一次，拆单不放大固定减）
  // 2件整单 170 比 2 个单件 70+70=140？ 不：单件 base=100 减30=70，两单各1件用 FIX30 各减30 -> 70+70=140（maxUses=2 允许用两次）！
  console.log(`PASS 协议 v2 fixedOff/capAmount 尾部生效（WASM 最优 ${dec.total.toFixed(2)}，订单数 ${dec.orders.length}）`);
}

// 3) 60 组含 fixedOff / cap / maxUses / 首单共享 / 多档 / 特价的随机小模型：WASM 逐单计价核验 + exact 完备性暴力对拍
{
  let seed = 880013;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const rndInt = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  let exactN = 0, exactBad = 0, slowest = 0;
  for (let c = 0; c < 60; c++) {
    const n = rndInt(2, 4);
    const items = [];
    for (let i = 0; i < n; i++) items.push(mkIt(10 + i, round2(70 + rnd() * 240), round2(65 + rnd() * 230), rndInt(1, 2), { brandCode: rnd() < 0.3 ? 'CGN' : 'NOW', isSpecial: rnd() < 0.15 }));
    const np = rndInt(1, 5);
    const profiles = [];
    for (let k = 0; k < np; k++) {
      const kind = rndInt(0, 3);
      const opts = { firstOrderOnly: rnd() < 0.15, maxUses: rnd() < 0.4 ? 1 : (rnd() < 0.2 ? 2 : 0), eligible: items.map(() => rnd() < 0.85) };
      if (kind === 0) opts.tiers = [{ min: 0, pct: rndInt(10, 30) }];
      else if (kind === 1) opts.tiers = [{ min: round2(160 + rnd() * 220), pct: rndInt(15, 35) }, { min: 0, pct: rndInt(8, 12) }];
      else if (kind === 2) { opts.rateModel = false; opts.fixedOff = rndInt(12, 45); opts.threshold = rndInt(0, 150); opts.tiers = [{ min: opts.threshold, pct: null }]; opts.pct = null; }
      else { opts.tiers = [{ min: 0, pct: 25 }]; opts.capAmount = rndInt(12, 32); }
      profiles.push(mkProf('P' + k, items, opts));
    }
    const model = baseModel(items, profiles);
    const t0 = Date.now();
    let raw;
    try { raw = rawSolveBytes(model); } catch (err) {
      console.error(`[test_oracle_v28] 第 ${c} 组模型 WASM 求解抛异常: ${(err && err.message) || err}`);
      console.error('FAIL_MODEL_JSON=' + JSON.stringify(model));
      throw err;
    }
    const dt = Date.now() - t0;
    if (dt > slowest) slowest = dt;
    assert.strictEqual(raw[0], 0, `rand#${c} WASM status=0`);
    const dec = api.decodePlanBinary(raw, items.length);
    verifyWasmPlan(model, dec, `rand#${c}`);
    const brute = bruteForceBest(model, api);
    if (dec.exact) {
      exactN++;
      if (Math.abs(dec.total - brute) >= 0.005) exactBad++;
    } else {
      // 非精确也必须不差于暴力最优
      assert.ok(dec.total <= brute + 0.02, `rand#${c} 非精确解不应劣于暴力最优: ${dec.total} vs ${brute}`);
    }
  }
  assert.strictEqual(exactBad, 0, 'WASM 所有 exact=true 必须与独立暴力全局最优逐分一致');
  console.log(`PASS 60 随机小模型 WASM 对拍：exact=true ${exactN}/60（不符 ${exactBad}），单例最大求解 ${slowest}ms`);

  // 确定性：同一中等模型连跑 3 次，返回原始字节完全一致
  const items = Array.from({ length: 10 }, (_, i) => mkIt(50 + i, 90 + i * 13, 90 + i * 13, 1, { brandCode: i % 3 === 0 ? 'CGN' : 'NOW' }));
  const profiles = [
    mkProf('D15', items, { tiers: [{ min: 200, pct: 15 }] }),
    mkProf('D25', items, { pct: 25, maxUses: 1 }),
    mkProf('DFO', items, { pct: 30, firstOrderOnly: true }),
  ];
  const m = baseModel(items, profiles);
  const r1 = rawSolveBytes(m), r2 = rawSolveBytes(m), r3 = rawSolveBytes(m);
  assert.deepStrictEqual(Buffer.from(r1), Buffer.from(r2), 'WASM 第1/2次返回字节一致');
  assert.deepStrictEqual(Buffer.from(r1), Buffer.from(r3), 'WASM 第1/3次返回字节一致');
  console.log('PASS WASM 重复求解输出字节级确定性');
}
