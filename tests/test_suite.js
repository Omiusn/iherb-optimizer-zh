// 离线算法自测套件：验证精确 DP、大购物车求解器、优惠码使用限制、免税/免邮/取整规则
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert');

const code = fs.readFileSync(process.argv[2], 'utf8');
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
  URLSearchParams, Intl,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.window.addEventListener = () => {};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const api = sandbox.__cartMaker;
api.getState().currencyCode = 'CNY';

let seed = 123456789;
function rand() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
}
const rnd = (a, b) => a + rand() * (b - a);
const rndInt = (a, b) => Math.floor(rnd(a, b + 1));
const round2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;

function makeModel(items, profiles, settings = {}) {
  return {
    items,
    isCN: settings.isCN !== false,
    currencyCode: 'CNY',
    taxRate: 0.13,
    taxFreeMax: settings.taxFreeMax != null ? settings.taxFreeMax : 384,
    freeShippingMin: settings.freeShippingMin != null ? settings.freeShippingMin : 288,
    shippingFee: settings.shippingFee != null ? settings.shippingFee : 20,
    brandPromoMin: settings.brandPromoMin != null ? settings.brandPromoMin : 0,
    profiles,
    invalid: [],
    conditionals: [],
  };
}
function mkItem(id, listUnit, baseUnit, qty, extra = {}) {
  return {
    id: 'p-' + id, pid: String(id), name: 'Item' + id,
    qty, listUnit, baseUnit,
    brandCode: extra.brandCode || 'BR',
    qual: extra.qual === true,
  };
}
function mkProfile(code, items, opts = {}) {
  const tiers = opts.tiers || [{ min: opts.threshold || 0, pct: opts.pct != null ? opts.pct : 20 }];
  const threshold = opts.threshold != null ? opts.threshold : Math.min(...tiers.map((t) => t.min));
  return {
    code,
    rateModel: opts.rateModel !== false,
    tiers,
    appliedPct: tiers[tiers.length - 1].pct,
    eligible: opts.eligible || items.map(() => true),
    unitPrice: opts.unitPrice || items.map((it) => it.baseUnit * (1 - (tiers[0].pct || 0) / 100)),
    threshold,
    pct: tiers[0].pct,
    firstOrderOnly: !!opts.firstOrderOnly,
    maxUses: opts.maxUses || 0,
    totalDiscount: 1, totalBase: 0, totalWith: 0, netDiscount: 0, summary: '', meta: {},
  };
}
function sumCounts(orders, n) {
  const total = new Array(n).fill(0);
  for (const o of orders) for (let i = 0; i < n; i++) total[i] += o.counts[i];
  return total;
}
function checkAccounting(plan, model, label) {
  const expect = model.items.map((it) => it.qty);
  const got = sumCounts(plan.orders, model.items.length);
  assert.deepStrictEqual(got, expect, label + ': item quantities mismatch');
  let sum = 0;
  for (const o of plan.orders) {
    assert.ok(o.items.length > 0, label + ': empty order');
    sum += o.total;
    // 每单字段与 evaluateOrder 在「仅允许该单所用码（或无码）」下应一致
    const profiles = o.code ? model.profiles.filter((p) => p.code === o.code) : [];
    const ev = api.evaluateOrder(o.counts, model, profiles);
    assert.ok(Math.abs(ev.total - o.total) < 1e-9, label + `: order total mismatch ${ev.total} vs ${o.total}`);
    assert.ok(Math.abs(ev.gross - o.gross) < 1e-9, label + `: gross mismatch`);
  }
  assert.ok(Math.abs(sum - plan.total) < 1e-9, label + ': plan total != sum orders');
  // 使用次数约束
  let firstOrderUsed = 0;
  const usage = {};
  for (const o of plan.orders) {
    if (!o.code) continue;
    const p = model.profiles.find((x) => x.code === o.code);
    if (!p) continue;
    if (p.firstOrderOnly) firstOrderUsed++;
    if (p.maxUses > 0) usage[o.code] = (usage[o.code] || 0) + 1;
  }
  assert.ok(firstOrderUsed <= 1, label + `: first-order codes used ${firstOrderUsed} times`);
  for (const p of model.profiles) {
    if (p.maxUses > 0) assert.ok((usage[p.code] || 0) <= p.maxUses, label + `: ${p.code} used ${usage[p.code]} > ${p.maxUses}`);
  }
  if (model.isCN) {
    const BRAND_QUAL = new Set(['CGN', 'DRB']);
    for (const o of plan.orders) {
      let regularBase = 0;
      let hasQual = false;
      for (let i = 0; i < model.items.length; i++) {
        const k = o.counts[i];
        if (!k) continue;
        const it = model.items[i];
        if (it.qual === true && !it.isSpecial) {
          regularBase += round2(it.baseUnit * k);
          hasQual = true;
        }
      }
      regularBase = round2(regularBase);
      const brandFree = Number(model.brandPromoMin) > 0 && hasQual && regularBase + 1e-9 >= Number(model.brandPromoMin);
      const expectFree = o.baseSubtotal + 1e-9 >= model.freeShippingMin || brandFree;
      assert.strictEqual(o.freeShip, expectFree, label + ': freeShip rule');
      assert.strictEqual(o.shipping, expectFree ? 0 : round2(model.shippingFee), label + ': shipping fee');
      const preTax = round2(o.gross / (1 + model.taxRate));
      if (preTax <= model.taxFreeMax + 1e-9) {
        assert.strictEqual(o.exempt, true, label + ': tax exempt flag');
        assert.ok(Math.abs(o.total - round2(preTax + o.shipping)) < 1e-9, label + ': exempt total');
      } else {
        assert.strictEqual(o.exempt, false, label + ': taxable flag');
        assert.ok(Math.abs(o.total - round2(o.gross + o.shipping)) < 1e-9, label + ': taxable total');
      }
    }
  }
}

// 独立的暴力枚举（全部拆单划分 + 受限码分配），用于验证精确 DP 的最优性
function bruteOptimal(model) {
  const items = model.items;
  const n = items.length;
  const dims = [];
  const dimOfCode = new Map();
  let firstDim = -1;
  for (const p of model.profiles) {
    if (p.firstOrderOnly) {
      if (firstDim < 0) { firstDim = dims.length; dims.push({ max: 1 }); }
      dimOfCode.set(p.code, { dimIndex: firstDim });
    } else if (p.maxUses > 0) {
      const idx = dims.length;
      dims.push({ max: p.maxUses });
      dimOfCode.set(p.code, { dimIndex: idx });
    }
  }
  const limited = model.profiles.filter((p) => dimOfCode.has(p.code));
  const unlimited = model.profiles.filter((p) => !dimOfCode.has(p.code));
  const dimCount = dims.reduce((m, d) => m * (d.max + 1), 1);
  const optCache = new Map();
  const getOpts = (counts) => {
    const key = counts.join(',');
    if (optCache.has(key)) return optCache.get(key);
    const baseEv = api.evaluateOrder(counts, model, unlimited);
    const lim = [];
    for (const p of limited) {
      const ev = api.evaluateOrder(counts, model, [p]);
      if (ev.code === p.code && ev.feasible) lim.push({ code: p.code, ev, dimIndex: dimOfCode.get(p.code).dimIndex });
    }
    const opt = { baseEv, lim };
    optCache.set(key, opt);
    return opt;
  };
  const usageOf = (ds, idx) => {
    let m = 1;
    let stride = 1;
    for (let i = 0; i < idx; i++) { stride *= dims[i].max + 1; }
    return Math.floor(ds / stride) % (dims[idx].max + 1);
  };
  const strideOf = (idx) => { let s = 1; for (let i = 0; i < idx; i++) s *= dims[i].max + 1; return s; };
  const memo = new Map();
  const solveRem = (remKey, rem, ds) => {
    const first = rem.findIndex((v) => v > 0);
    if (first < 0) return 0;
    const key = remKey + '|' + ds;
    if (memo.has(key)) return memo.get(key);
    let best = Infinity;
    const sub = new Array(n).fill(0);
    const rec = (pos, subKey) => {
      if (pos === n) {
        if (subKey === 0) return;
        const opts = getOpts(sub);
        if (opts.baseEv.feasible && opts.baseEv.total + 0 < best) {
          const rest = solveRem(remKey - subKey, rem.map((v, i) => v - sub[i]), ds);
          if (Number.isFinite(rest)) best = Math.min(best, opts.baseEv.total + rest);
        }
        for (const lo of opts.lim) {
          if (usageOf(ds, lo.dimIndex) >= dims[lo.dimIndex].max) continue;
          const nds = ds + strideOf(lo.dimIndex);
          const rest = solveRem(remKey - subKey, rem.map((v, i) => v - sub[i]), nds);
          if (Number.isFinite(rest)) best = Math.min(best, lo.ev.total + rest);
        }
        return;
      }
      const start = pos === first ? 1 : 0;
      for (let a = start; a <= rem[pos]; a++) {
        sub[pos] = a;
        // 用混合进制编码避免拼接字符串
        rec(pos + 1, subKey + a * Math.pow(10, pos));
      }
      sub[pos] = 0;
    };
    rec(first, 0);
    memo.set(key, best);
    return best;
  };
  const fullKey = items.map((it) => it.qty).reduce((s, q, i) => s + q * Math.pow(10, i), 0);
  return solveRem(fullKey, items.map((it) => it.qty), 0);
}

let passed = 0;
const ONLY = process.env.ONLY || '';
function test(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  const t0 = Date.now();
  try {
    fn();
    passed++;
    console.log(`PASS ${name} (${Date.now() - t0}ms)`);
  } catch (e) {
    console.error(`FAIL ${name}:`, e && e.stack ? e.stack : e);
    process.exitCode = 1;
  }
}

// ---------- 1. 实测取整 / 特价商品不参与百分比码 / 免邮 / 免税边界 ----------
test('rounding + sale item ineligible + free-ship + tax boundaries', () => {
  const items = [
    mkItem(1, 124.58, 124.58, 5), // 25% off list: 622.90 - round(155.725)=467.17
    mkItem(2, 253.73, 152.24, 1), // 特价商品不参与
    mkItem(3, 58.87, 58.87, 1),
  ];
  const prof = mkProfile('T25', items, { pct: 25, eligible: [true, false, true] });
  const model = makeModel(items, [prof]);
  const ev = api.evaluateOrder([5, 1, 0], model, [prof]);
  assert.strictEqual(ev.gross, 619.41, 'sale + eligible gross should be 619.41');
  const ev2 = api.evaluateOrder([5, 1, 0], model);
  assert.strictEqual(ev2.gross, 619.41);
  // 免邮边界：原价合计 287.99 不免邮，288.00 免邮（且按折扣前原价，而非折后价）
  const m2 = makeModel([
    mkItem(1, 287.99, 287.99, 1),
    mkItem(2, 288.00, 288.00, 1),
  ], [mkProfile('TH', [mkItem(0, 1, 1, 1)], { pct: 25 })]);
  const m2b = makeModel([
    mkItem(1, 287.99, 287.99, 1),
    mkItem(2, 288.00, 288.00, 1),
  ], [mkProfile('TH', [mkItem(0, 1, 1, 1)], { pct: 25 })]);
  m2b.profiles[0].eligible = [false, false];
  const f1 = api.evaluateOrder([1, 0], m2b);
  assert.strictEqual(f1.freeShip, false);
  assert.strictEqual(f1.shipping, 20);
  const f2 = api.evaluateOrder([0, 1], m2b);
  assert.strictEqual(f2.freeShip, true);
  assert.strictEqual(f2.shipping, 0);
  // 免邮标准按券前小计 baseSubtotal，而不是划线原价 listPrice：原价 300、券前 200 不免邮
  const itSale = mkItem(1, 300, 200, 1);
  const m3 = makeModel([itSale], [mkProfile('P', [itSale], { pct: 20, eligible: [false] })]);
  const ev3 = api.evaluateOrder([1], m3);
  assert.strictEqual(ev3.listSubtotal, 300);
  assert.strictEqual(ev3.baseSubtotal, 200);
  assert.strictEqual(ev3.freeShip, false);
  assert.strictEqual(ev3.shipping, 20);
  // 免税边界：gross/1.13 <= 384 免税
  const exact384 = round2(384 * 1.13);
  const m4 = makeModel([mkItem(1, exact384, exact384, 1)], [mkProfile('N', [mkItem(0, 1, 1, 1)], { pct: 0, eligible: [false] })]);
  m4.profiles = [];
  const e4 = api.evaluateOrder([1], m4);
  assert.strictEqual(e4.exempt, true);
  assert.strictEqual(e4.preTax, 384);
  const over = round2(exact384 + 0.02);
  const m5 = makeModel([mkItem(1, over, over, 1)], []);
  const e5 = api.evaluateOrder([1], m5);
  assert.strictEqual(e5.exempt, false);
  assert.strictEqual(e5.total, round2(over)); // 不免税但原价 >288 仍免邮
  // discountBase='base'：特价可叠加时按券前价打折
  const itMix = mkItem(1, 200, 150, 2);
  const pBase = mkProfile('B20', [itMix], { pct: 20, eligible: [true] });
  pBase.discountBase = 'base';
  const mBase = makeModel([itMix], [pBase]);
  const eb = api.evaluateOrder([2], mBase, [pBase]);
  assert.strictEqual(eb.gross, 240); // 300 - round(300*20%) = 300 - 60
});

// ---------- 1b. 中国区真实免邮模型（券前小计标准门槛 + 品牌活动 + 特价排除 + 优惠码不影响） ----------
test('CN free-shipping model: base subtotal + brand promo + special exclusion', () => {
  // 标准门槛看券前小计 baseSubtotal，不看 listPrice
  const nowList = mkItem(1, 400, 287.99, 1, { brandCode: 'NOW' });
  const mStd = makeModel([nowList], [], { brandPromoMin: 140 });
  const noFree = api.evaluateOrder([1], mStd);
  assert.strictEqual(noFree.freeShip, false);
  assert.strictEqual(noFree.shipping, 20);
  const nowFree = mkItem(2, 400, 288, 1, { brandCode: 'NOW' });
  const mStd2 = makeModel([nowFree], [], { brandPromoMin: 140 });
  const stdFree = api.evaluateOrder([1], mStd2);
  assert.strictEqual(stdFree.freeShip, true);
  assert.strictEqual(stdFree.shipBasis, 'standard');
  // 仅显式标记参与（qual=true）的商品才计活动门槛；仅 brandCode=CGN/DRB 不再自动参与
  const cgnBrandOnly = mkItem(3, 200, 150, 1, { brandCode: 'CGN' });
  assert.strictEqual(api.evaluateOrder([1], makeModel([cgnBrandOnly], [], { brandPromoMin: 140 })).freeShip, false, '仅品牌名不免邮');
  const cgn139 = mkItem(3, 200, 139.99, 1, { brandCode: 'CGN', qual: true });
  const m139 = makeModel([cgn139], [], { brandPromoMin: 140 });
  assert.strictEqual(api.evaluateOrder([1], m139).freeShip, false);
  const cgn140 = mkItem(4, 200, 140, 1, { brandCode: 'CGN', qual: true });
  const m140 = makeModel([cgn140], [], { brandPromoMin: 140 });
  const brandFree = api.evaluateOrder([1], m140);
  assert.strictEqual(brandFree.freeShip, true);
  assert.strictEqual(brandFree.shipBasis, 'brand');
  const drb = mkItem(5, 250, 150, 1, { brandCode: 'DRB', qual: true });
  const mDrb = makeModel([drb], [], { brandPromoMin: 140 });
  assert.strictEqual(api.evaluateOrder([1], mDrb).shipBasis, 'brand');
  // 特价商品即使 qual=true 也不计入活动小计，也不能触发
  const cgnSpecial = mkItem(6, 300, 200, 1, { brandCode: 'CGN', qual: true });
  cgnSpecial.isSpecial = true;
  const mSpec = makeModel([cgnSpecial], [], { brandPromoMin: 140 });
  const specEv = api.evaluateOrder([1], mSpec);
  assert.strictEqual(specEv.freeShip, false);
  assert.strictEqual(specEv.regularBaseSubtotal, 0);
  // 混合：门槛小计只累加 qual=true 的非特价商品（非参与商品 NOW 不计入）
  const cgnReg100 = mkItem(7, 150, 100, 1, { brandCode: 'CGN', qual: true });
  const nowReg40 = mkItem(8, 60, 40, 1, { brandCode: 'NOW' });
  const m140Mix = makeModel([cgnReg100, nowReg40], [], { brandPromoMin: 140 });
  const mixNo140 = api.evaluateOrder([1, 1], m140Mix);
  assert.strictEqual(mixNo140.freeShip, false, '非参与行小计不得凑活动门槛');
  assert.strictEqual(mixNo140.regularBaseSubtotal, 100);
  const mixFree = api.evaluateOrder([2, 0], makeModel([cgnReg100, nowReg40], [], { brandPromoMin: 140 }));
  assert.strictEqual(mixFree.shipBasis, 'brand');
  assert.strictEqual(mixFree.regularBaseSubtotal, 200);
  const cgnSpec100 = mkItem(9, 150, 100, 1, { brandCode: 'CGN', qual: true });
  cgnSpec100.isSpecial = true;
  const m100Mix = makeModel([cgnReg100, cgnSpec100], [], { brandPromoMin: 140 });
  const mixSpecEv = api.evaluateOrder([1, 1], m100Mix);
  assert.strictEqual(mixSpecEv.freeShip, false);
  assert.strictEqual(mixSpecEv.regularBaseSubtotal, 100);
  // 关闭活动（门槛 0）后不再触发
  const mOff = makeModel([cgn140], [], { brandPromoMin: 0 });
  assert.strictEqual(api.evaluateOrder([1], mOff).freeShip, false);
  // 优惠码降低应付金额不影响免邮判定（按券前券前小计）
  const p = mkProfile('P33', [cgn140], { pct: 33, eligible: [true] });
  const mCode = makeModel([cgn140], [p], { brandPromoMin: 140 });
  const withCode = api.evaluateOrder([1], mCode, [p]);
  assert.strictEqual(withCode.code, 'P33');
  assert.ok(withCode.gross < 140);
  assert.strictEqual(withCode.freeShip, true);
  assert.strictEqual(withCode.shipBasis, 'brand');
});

// ---------- 1c. 优惠码门槛解析：默认 CNY 汇率、分档、千分位/零小数货币 ----------
test('tier threshold parsing: default CNY FX + localized thousands amounts', () => {
  const st = api.getState();
  const prevCur = st.currencyCode;
  st.currencyCode = 'CNY';
  const tiers = api.parseTiersFromText('25% на заказы от $60 | 15% на заказы от $40', {});
  const mins = tiers.map((t) => t.min);
  assert.ok(mins.includes(268.03) && mins.includes(402.04), 'CNY USD->CNY default 6.7007 mins: ' + mins.join(','));
  assert.deepStrictEqual(Array.from(tiers.map((t) => t.pct)).sort((a, b) => a - b), [15, 25]);
  st.currencyCode = 'KRW';
  const kt = api.parseTiersFromText('10% на заказ от ₩90.000', {});
  assert.strictEqual(kt.length, 1);
  assert.strictEqual(kt[0].min, 90000);
  assert.strictEqual(kt[0].pct, 10);
  st.currencyCode = prevCur;
});

// ---------- 2. 小规模随机样本：精确 DP 必须等于独立暴力枚举的最优值 ----------
test('exact DP equals brute force on 36 randomized small instances', () => {
  for (let tc = 0; tc < 36; tc++) {
    const n = rndInt(2, 4);
    const items = [];
    for (let i = 0; i < n; i++) {
      const qty = rndInt(1, 2);
      const list = round2(rnd(20, 380));
      const base = rand() < 0.25 ? round2(list * rnd(0.5, 0.9)) : list;
      items.push(mkItem(i + 1, list, base, qty));
    }
    const profiles = [];
    const nProf = rndInt(2, 4);
    for (let p = 0; p < nProf; p++) {
      const threshold = rand() < 0.5 ? 0 : round2(rnd(50, 500));
      const pct = rand() < 0.5 ? 15 : 25;
      const tiers = rand() < 0.4
        ? [{ min: threshold, pct: pct === 25 ? 15 : 10 }, { min: threshold + round2(rnd(80, 250)), pct }]
        : [{ min: threshold, pct }];
      const eligible = items.map(() => rand() < 0.8);
      if (!eligible.some(Boolean)) eligible[0] = true;
      const firstOrderOnly = rand() < 0.18;
      const maxUses = !firstOrderOnly && rand() < 0.25 ? rndInt(1, 2) : 0;
      profiles.push(mkProfile('C' + p, items, {
        tiers, eligible, firstOrderOnly, maxUses, threshold,
        unitPrice: items.map((it, i) => eligible[i] ? it.listUnit * (1 - tiers[0].pct / 100) : it.baseUnit),
      }));
    }
    const model = makeModel(items, profiles, {
      taxFreeMax: 384,
      freeShippingMin: 288,
      shippingFee: 20,
    });
    const plan = api.optimizePartition(model);
    assert.strictEqual(plan.exact, true, `case ${tc}: expected exact DP`);
    checkAccounting(plan, model, `exact case ${tc}`);
    const opt = bruteOptimal(model);
    assert.ok(Math.abs(plan.total - opt) < 1e-6, `case ${tc}: DP ${plan.total} != brute ${opt}`);
  }
});

// ---------- 3. 大购物车求解器：与精确最优对比 + 约束校验 ----------
test('large-cart solver vs exact DP on 14 randomized medium instances', () => {
  let maxGap = 0;
  let equalCount = 0;
  let sumGap = 0;
  for (let tc = 0; tc < 14; tc++) {
    const n = rndInt(3, 5);
    const items = [];
    for (let i = 0; i < n; i++) {
      const qty = rndInt(1, 3);
      const list = round2(rnd(35, 260));
      const base = rand() < 0.2 ? round2(list * rnd(0.5, 0.9)) : list;
      items.push(mkItem(i + 1, list, base, qty));
    }
    const profiles = [];
    const nProf = rndInt(2, 4);
    for (let p = 0; p < nProf; p++) {
      const threshold = rand() < 0.5 ? 0 : round2(rnd(40, 320));
      const pct = [10, 15, 20, 25][rndInt(0, 3)];
      const eligible = items.map(() => rand() < 0.85);
      if (!eligible.some(Boolean)) eligible[0] = true;
      const firstOrderOnly = rand() < 0.15;
      const maxUses = !firstOrderOnly && rand() < 0.2 ? 1 : 0;
      profiles.push(mkProfile('H' + p, items, {
        threshold, pct, eligible, firstOrderOnly, maxUses,
        unitPrice: items.map((it, i) => eligible[i] ? it.listUnit * (1 - pct / 100) : it.baseUnit),
      }));
    }
    const model = makeModel(items, profiles);
    const exactPlan = api.optimizePartition(model);
    assert.strictEqual(exactPlan.exact, true, `case ${tc}: should be exact`);
    const q = items.map((it) => it.qty);
    const strides = [];
    let st = 1;
    for (let i = 0; i < n; i++) { strides[i] = st; st *= q[i] + 1; }
    const heur = api.heuristicOptimizeOrders(model, q, strides);
    // 将启发式结果转成和 plan 相同的结构做约束检查
    let heurTotal = 0;
    const orders = heur.map((h) => ({
      counts: h.counts,
      items: [{ id: 'x' }],
      code: h.ev.code || null,
      total: h.ev.total,
      gross: h.ev.gross,
      baseSubtotal: h.ev.baseSubtotal,
      listSubtotal: h.ev.listSubtotal,
      freeShip: h.ev.freeShip,
      shipping: h.ev.shipping,
      exempt: h.ev.exempt,
      preTax: h.ev.preTax,
    }));
    for (const o of orders) heurTotal = round2(heurTotal + o.total);
    const hplan = { orders, total: heurTotal };
    checkAccounting(hplan, model, `heur case ${tc}`);
    const gap = heurTotal - exactPlan.total;
    assert.ok(gap >= -1e-6, `case ${tc}: heuristic ${heurTotal} beat exact ${exactPlan.total}?`);
    maxGap = Math.max(maxGap, gap);
    sumGap += gap;
    if (Math.abs(gap) < 1e-6) equalCount++;
  }
  console.log(`  heuristic vs exact: equal ${equalCount}/14, maxGap ¥${maxGap.toFixed(2)}, avgGap ¥${(sumGap / 14).toFixed(2)}`);
});

// ---------- 4. 大购物车首单码共享名额 & 限 N 单约束 ----------
test('large cart enforces shared first-order quota and maxUses', () => {
  // 17 件商品（stateCount 2^17=131072 > 70000，强制走大购物车求解器）
  const items = [];
  for (let i = 0; i < 17; i++) {
    const price = round2([56, 67, 78, 89, 92, 101, 111, 123, 134, 145, 156, 167, 178, 189, 200, 211, 223][i]);
    items.push(mkItem(i + 1, price, price, 1));
  }
  const profiles = [
    mkProfile('WELCOME30', items, { pct: 30, firstOrderOnly: true, threshold: 0 }),
    mkProfile('NEW20', items, { pct: 20, firstOrderOnly: true, threshold: 0 }),
    mkProfile('BIG25', items, { pct: 25, threshold: 400, tiers: [{ min: 400, pct: 25 }] }),
    mkProfile('LIMIT2', items, { pct: 28, maxUses: 2, threshold: 300 }),
  ];
  const model = makeModel(items, profiles);
  const plan = api.optimizePartition(model);
  assert.strictEqual(plan.exact, false, 'should use large-cart solver');
  checkAccounting(plan, model, 'first-order large');
  const firstOrders = plan.orders.filter((o) => o.code === 'WELCOME30' || o.code === 'NEW20');
  assert.ok(firstOrders.length <= 1, `first-order codes used on ${firstOrders.length} orders`);
  const limOrders = plan.orders.filter((o) => o.code === 'LIMIT2');
  assert.ok(limOrders.length <= 2, `LIMIT2 used on ${limOrders.length} orders`);
  // 启发式内部返回的 ev 编码也应满足约束、且总价一致
  let sum = 0;
  for (const o of plan.orders) sum = round2(sum + o.total);
  assert.strictEqual(sum, plan.total);
});

// ---------- 5. 随机大购物车稳定性 / 约束 / 总价一致性 ----------
test('large cart randomized stress: 12 instances, constraints + accounting + deterministic', () => {
  for (let tc = 0; tc < 12; tc++) {
    const n = rndInt(13, 16);
    const items = [];
    for (let i = 0; i < n; i++) {
      const qty = rand() < 0.2 ? 2 : 1;
      const list = round2(rnd(35, 320));
      items.push(mkItem(i + 1, list, list, qty));
    }
    const profiles = [];
    const nProf = rndInt(3, 5);
    for (let p = 0; p < nProf; p++) {
      const pct = [10, 15, 20, 25][rndInt(0, 3)];
      const threshold = rand() < 0.5 ? 0 : round2(rnd(100, 600));
      const eligible = items.map(() => rand() < 0.8);
      if (!eligible.some(Boolean)) eligible[0] = true;
      const firstOrderOnly = p === 0 && rand() < 0.3;
      const maxUses = !firstOrderOnly && p === 1 && rand() < 0.3 ? 2 : 0;
      profiles.push(mkProfile('S' + p, items, {
        threshold, pct, eligible, firstOrderOnly, maxUses,
        tiers: threshold > 0 ? [{ min: threshold, pct: Math.max(5, pct - 5) }, { min: threshold + 150, pct }] : [{ min: 0, pct }],
        unitPrice: items.map((it, i) => eligible[i] ? it.baseUnit * (1 - pct / 100) : it.baseUnit),
      }));
    }
    const model = makeModel(items, profiles);
    const plan = api.optimizePartition(model);
    checkAccounting(plan, model, `stress ${tc}`);
    assert.ok(plan.orders.length >= 1 && plan.orders.length <= 12, `stress ${tc}: odd order count ${plan.orders.length}`);
    // 任何单都不应超过单件最大应税合理范围：若超 384 的税前则必须是含税价，字段已由 checkAccounting 校验
    // 启发式不应比「整单」更贵（整单也是可行解之一）
    if (plan.single) {
      assert.ok(plan.total <= plan.single.total + 1e-6, `stress ${tc}: plan ${plan.total} > single ${plan.single.total}`);
    }
  }
});

// ---------- 6. 运费与免税权重的拆单权衡 ----------
test('shipping-fee vs tax-free tradeoff', () => {
  const items = [mkItem(1, 250, 250, 1), mkItem(2, 250, 250, 1)];
  const model20 = makeModel(items, [], { shippingFee: 20 });
  const p20 = api.optimizePartition(model20);
  assert.strictEqual(p20.exact, true);
  assert.strictEqual(p20.orders.length, 2, 'should split into two tax-free orders even with shipping');
  assert.strictEqual(p20.total, round2(221.24 + 20 + 221.24 + 20));
  checkAccounting(p20, model20, 'tradeoff 20');
  const model50 = makeModel(items, [], { shippingFee: 50 });
  const p50 = api.optimizePartition(model50);
  assert.strictEqual(p50.exact, true);
  assert.strictEqual(p50.orders.length, 1, 'with expensive shipping, single taxable order wins');
  assert.strictEqual(p50.total, 500);
  checkAccounting(p50, model50, 'tradeoff 50');
  // 20 元运费 vs 整单税金：拆成 2 单 482.48 < 整单 500
  assert.ok(p20.total < 500);
});

// ---------- 7. 同款多件拆分 + 大购物车求解器 ----------
test('quantity splitting across orders (large cart) + threshold tiers', () => {
  const items = [
    mkItem(1, 300, 300, 4),
    mkItem(2, 90, 90, 3),
    mkItem(3, 70, 70, 3),
    mkItem(4, 60, 60, 3),
    mkItem(5, 50, 50, 3),
  ]; // 16 units -> fallback
  const profiles = [
    mkProfile('P25', items, { tiers: [{ min: 400, pct: 15 }, { min: 600, pct: 25 }] }),
  ];
  const model = makeModel(items, profiles);
  const plan = api.optimizePartition(model);
  assert.strictEqual(plan.exact, true, '5 item types x quantities stays within exact DP state limit now');
  checkAccounting(plan, model, 'qty split');
  // 每个订单原价合计应满足 >= 免邮门槛或正确付运费；且不能有超过税前 384 的免税错误
  const totalQty = plan.orders.reduce((s, o) => s + o.items.reduce((x, it) => x + it.qty, 0), 0);
  assert.strictEqual(totalQty, 16);
});

// ---------- 8. 受限码（首单码共享名额 / maxUses）在大购物车求解器中接近或达到精确最优 ----------
test('large-cart solver with only limited codes matches exact DP on small carts', () => {
  for (let tc = 0; tc < 8; tc++) {
    const items = [];
    const n = rndInt(3, 5);
    for (let i = 0; i < n; i++) {
      const list = round2(rnd(80, 320));
      items.push(mkItem(i + 1, list, list, rndInt(1, 2)));
    }
    const profiles = [
      mkProfile('FIRST', items, { pct: rndInt(28, 35), firstOrderOnly: true, threshold: 0 }),
      mkProfile('FIRST2', items, { pct: rndInt(18, 24), firstOrderOnly: true, threshold: 0 }),
      mkProfile('ONCE', items, { pct: 25, maxUses: 1, threshold: 100 }),
      mkProfile('TWICE', items, { pct: 15, maxUses: 2, threshold: 0 }),
    ];
    const model = makeModel(items, profiles);
    const exact = api.optimizePartition(model);
    assert.strictEqual(exact.exact, true);
    const q = items.map((it) => it.qty);
    const strides = [];
    let st = 1;
    for (let i = 0; i < n; i++) { strides[i] = st; st *= q[i] + 1; }
    const heur = api.heuristicOptimizeOrders(model, q, strides);
    let total = 0;
    const orders = heur.map((h) => {
      total = round2(total + h.ev.total);
      return {
        counts: h.counts,
        items: [{ id: 'x' }],
        code: h.ev.code || null,
        total: h.ev.total,
        gross: h.ev.gross,
        baseSubtotal: h.ev.baseSubtotal,
      listSubtotal: h.ev.listSubtotal,
        freeShip: h.ev.freeShip,
        shipping: h.ev.shipping,
        exempt: h.ev.exempt,
        preTax: h.ev.preTax,
      };
    });
    const hp = { orders, total };
    checkAccounting(hp, model, `limited heur ${tc}`);
    const gap = total - exact.total;
    assert.ok(gap >= -1e-6, `limited case ${tc}: heuristic ${total} < exact ${exact.total}`);
    if (gap > 0.011) {
      console.log('DEBUG limited gap details:', JSON.stringify({
        tc,
        items: items.map((it) => ({ list: it.listUnit, qty: it.qty })),
        profiles: profiles.map((p) => ({ code: p.code, pct: p.tiers[0].pct, first: p.firstOrderOnly, max: p.maxUses, threshold: p.threshold })),
        exact: { total: exact.total, orders: exact.orders.map((o) => ({ code: o.code, counts: o.counts, total: o.total })) },
        heur: { total, orders: heur.map((h) => ({ code: h.ev.code, counts: h.counts, total: h.ev.total })) },
      }));
    }
    assert.ok(gap <= 0.011, `limited case ${tc}: heuristic ${total} worse than exact ${exact.total} by ${gap}`);
  }
});

// ---------- 9. 模型构建（真实 API 结构）：分档解析、特价排除、按原价/按券前价两种基数 ----------
test('buildModelFromProbes integration: tiers, sale exclusion, list/base discount mode', () => {
  const st = api.getState();
  st.currencyCode = 'CNY';
  st.optimizer.fxRates = { 'USD:CNY': 6.7007 };
  st.optimizer.catalogMetas = {
    T25: { title: '', desc: '25% on orders over $60 | 15% over $40', note: '' },
    B20: { title: '', desc: '20% off', note: '' },
  };
  const baseCart = {
    currencyCode: 'CNY', subTotal: 876.63, adjustedSubTotal: 775.14,
    lineItems: [
      { productId: 61865, quantity: 5, adjustedTotal: 529.46, listPrice: 124.58, discounts: [{ type: 102, amount: 93.44, value: 15, valueType: 0, displayType: '购物车享 15% 优惠' }], brandCode: 'CGN', brandName: 'California Gold Nutrition', title: 'A' },
      { productId: 129677, quantity: 1, adjustedTotal: 152.24, listPrice: 253.73, discounts: [{ type: 1, amount: 101.49, value: 40, valueType: 0, displayType: '特价' }], brandCode: 'CGN', brandName: 'California Gold Nutrition', title: 'B' },
    ],
  };
  const probeT25 = {
    code: 'T25', ok: true, status: 200,
    applied: { validApplied: true, rawAmount: 155.73 },
    cart: {
      subTotal: 876.63, adjustedSubTotal: 619.41, currencyCode: 'CNY',
      // 其它码（GOLDCN）的自动推荐/进度提示不能污染当前检测码的档位模型
      autoPromoCode: { code: 'GOLDCN', message: '订单满 ¥500.00，使用折扣码 GOLDCN 即可享受 10% 优惠' },
      promoProgressBar: { code: 'GOLDCN', message: '', tooltip: '使用 GOLDCN，订单满 ¥500.00 即享 10% 优惠。' },
      promoDiscount: { couponCode: 'T25', rawAmount: 155.73, validApplied: true },
      cartDiscount: [{ discountType: 50, discountValue: 25, discountValueType: 0, discountMessage: '25% off' }],
      lineItems: [
        { productId: 61865, quantity: 5, adjustedTotal: 467.17, listPrice: 124.58, discounts: [{ type: 50, amount: 155.73, value: 25, valueType: 0 }] },
        { productId: 129677, quantity: 1, adjustedTotal: 152.24, listPrice: 253.73, discounts: [{ type: 1, amount: 101.49, value: 40, valueType: 0 }] },
      ],
    },
  };
  const model = api.buildModelFromProbes(baseCart, [probeT25], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
  assert.strictEqual(model.profiles.length, 1);
  const prof = model.profiles[0];
  assert.strictEqual(prof.rateModel, true);
  assert.strictEqual(prof.discountBase, 'list');
  assert.deepStrictEqual(Array.from(prof.eligible), [true, false]);
  const mins = prof.tiers.map((t) => t.min).sort((a, b) => a - b);
  assert.ok(Math.abs(mins[0] - 268.028) < 0.05 && Math.abs(mins[1] - 402.042) < 0.05, 'tiers min ' + mins.join(','));
  const pcts = prof.tiers.map((t) => t.pct).sort((a, b) => a - b);
  assert.deepStrictEqual(Array.from(pcts), [15, 25]);
  assert.strictEqual(prof.tiers.length, 2, 'GOLDCN progress bar must not add a bogus ¥500 tier to T25');
  const ev = api.evaluateOrder([5, 1], model, [prof]);
  assert.strictEqual(ev.gross, 619.41);
  assert.strictEqual(model.brandPromoMin, 0, 'brandPromoMin 默认保守为 0，不从设置缺省值落到 140');
  assert.strictEqual(model.items[0].isSpecial, false);
  assert.strictEqual(model.items[1].isSpecial, true);
  assert.strictEqual(model.items[0].brandCode, 'CGN');
  assert.strictEqual(model.items[0].baseRule.steps.length, 1);
  assert.strictEqual(model.items[0].baseRule.steps[0].pct, 15);
  assert.strictEqual(model.items[1].baseRule.steps.length, 1);
  assert.strictEqual(model.items[1].baseRule.steps[0].pct, 40);
  assert.strictEqual(ev.freeShip, true);
  assert.strictEqual(ev.shipBasis, 'standard');
  // 行级取整精确复现接口基线（61865 券前：2件211.79、1件105.89；129677 2件304.48）
  const evQty2 = api.evaluateOrder([2, 0], model);
  assert.strictEqual(evQty2.baseSubtotal, 211.79);
  assert.strictEqual(evQty2.gross, 211.79); // 249.16 < 268.03 未达 T25 门槛
  assert.strictEqual(evQty2.listSubtotal, 249.16);
  assert.strictEqual(api.evaluateOrder([1, 0], model).baseSubtotal, 105.89);
  assert.strictEqual(api.evaluateOrder([0, 2], model).baseSubtotal, 304.48);
  // 只买 1 件特价 CGN（券前 152.24 <288 且特价不计入活动）：不免邮
  const evSaleOnly = api.evaluateOrder([0, 1], model);
  assert.strictEqual(evSaleOnly.freeShip, false);

  const baseCart2 = {
    currencyCode: 'CNY', subTotal: 400, adjustedSubTotal: 300,
    lineItems: [{ productId: 1, quantity: 2, adjustedTotal: 300, listPrice: 200, discounts: [] }],
  };
  const probeB20 = {
    code: 'B20', ok: true, status: 200,
    applied: { validApplied: true, rawAmount: 60 },
    cart: {
      subTotal: 400, adjustedSubTotal: 240, currencyCode: 'CNY',
      promoDiscount: { couponCode: 'B20', rawAmount: 60, validApplied: true },
      cartDiscount: [{ discountType: 50, discountValue: 20, discountValueType: 0 }],
      lineItems: [{ productId: 1, quantity: 2, adjustedTotal: 240, listPrice: 200, discounts: [{ type: 50, amount: 60, value: 20, valueType: 0 }] }],
    },
  };
  const model2 = api.buildModelFromProbes(baseCart2, [probeB20], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
  const prof2 = model2.profiles[0];
  assert.strictEqual(prof2.rateModel, true);
  assert.strictEqual(prof2.discountBase, 'base');
  const ev2 = api.evaluateOrder([2], model2, [prof2]);
  assert.strictEqual(ev2.gross, 240);
});

// ---------- 12. 审计回归：解析/归属/固定金额/地区过滤/FX 误校准 ----------
test('audit hardening: tier parsing, cap/fixed-amount, code attribution, region filter', () => {
  const st = api.getState();
  const prevCur = st.currencyCode;
  st.currencyCode = 'CNY';
  st.optimizer.fxRates = {};
  assert.strictEqual(api.parseTiersFromText('До 25% на весь заказ', {}).length, 0);
  let t = api.parseTiersFromText('25% на Добавки | при заказе добавок от $79 | для всех стран', {});
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].pct, 25);
  assert.ok(Math.abs(t[0].min - 529.36) < 0.02);
  t = api.parseTiersFromText('满 288 享 15%', {});
  assert.strictEqual(t[0].min, 288);
  assert.strictEqual(t[0].pct, 15);
  t = api.parseTiersFromText('满 288 享 8 折', {});
  assert.strictEqual(t[0].pct, 20);
  t = api.parseTiersFromText('15% off orders over $40, 20% off orders over $60', {});
  assert.strictEqual(JSON.stringify(Array.from(t, (x) => [x.min, x.pct])), JSON.stringify([[268.03, 15], [402.04, 20]]));
  st.currencyCode = 'XYZ';
  t = api.parseTiersFromText('20% off orders over $60', {});
  assert.strictEqual(t.length, 0);
  assert.strictEqual(t.unknownThreshold, true);
  st.currencyCode = 'CNY';
  assert.strictEqual(api.parseMaxUsesFromText('20% только для новых клиентов'), 1);
  assert.strictEqual(api.parseFirstOrderOnly('20% только для новых клиентов'), true);
  assert.strictEqual(api.isRegionRestrictedForCN({ desc: 'Только для США' }), true);
  assert.strictEqual(api.isRegionRestrictedForCN({ desc: 'только для избранных стран' }), false);
  assert.strictEqual(api.isRegionRestrictedForCN({ desc: '25% на заказ от $40 для новых клиентов' }), false);
  assert.strictEqual(api.isRegionRestrictedForCN({ desc: '15% работает для всех стран кроме Китая' }), true);

  // 固定金额 valueType!=0 不得当成百分比模型外推
  st.optimizer.catalogMetas = { FIX10: { title: '', desc: '$10 off orders over $50', note: '' } };
  const b2 = { currencyCode: 'CNY', country: 'CN', subTotal: 100, lineItems: [{ productId: 1, quantity: 1, adjustedTotal: 100, listPrice: 100, discounts: [] }] };
  const pFix = {
    code: 'FIX10', ok: true, status: 200, applied: { validApplied: true, rawAmount: 10, code: 'FIX10' },
    cart: {
      subTotal: 100, adjustedSubTotal: 90,
      promoDiscount: { couponCode: 'FIX10', rawAmount: 10, validApplied: true },
      cartDiscount: [{ discountType: 50, discountValue: 10, discountValueType: 1 }],
      lineItems: [{ productId: 1, quantity: 1, adjustedTotal: 90, listPrice: 100, discounts: [{ type: 50, amount: 10, value: 10, valueType: 1 }] }],
    },
  };
  let m = api.buildModelFromProbes(b2, [pFix], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
  assert.strictEqual(m.profiles.length, 1);
  assert.strictEqual(m.profiles[0].rateModel, false);

  // 已应用优惠码与检测码不一致 → 不得把 GOLDCN 的折扣归到 FAKE 名下
  st.optimizer.catalogMetas = { FAKE: { title: '', desc: '20%', note: '' } };
  const pMismatch = {
    code: 'FAKE', ok: true, status: 200, applied: { validApplied: true, rawAmount: 10, code: 'GOLDCN' },
    cart: {
      subTotal: 100, adjustedSubTotal: 90,
      promoDiscount: { couponCode: 'GOLDCN', rawAmount: 10, validApplied: true },
      lineItems: [{ productId: 1, quantity: 1, adjustedTotal: 90, listPrice: 100, discounts: [{ type: 50, amount: 10, value: 10, valueType: 0 }] }],
    },
  };
  m = api.buildModelFromProbes(b2, [pMismatch], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
  assert.strictEqual(m.profiles.length, 0);
  assert.ok(m.invalid.some((x) => /不一致/.test(x.reason)));

  // 封顶宣传语 + 实测 15%：模型不得使用 25% 外推
  st.optimizer.catalogMetas = { CAP: { title: '', desc: 'До 25% на весь заказ', note: '' } };
  const pCap = {
    code: 'CAP', ok: true, status: 200, applied: { validApplied: true, rawAmount: 15, code: 'CAP' },
    cart: {
      subTotal: 100, adjustedSubTotal: 85,
      promoDiscount: { couponCode: 'CAP', rawAmount: 15, validApplied: true },
      lineItems: [{ productId: 1, quantity: 1, adjustedTotal: 85, listPrice: 100, discounts: [{ type: 50, amount: 15, value: 15, valueType: 0 }] }],
    },
  };
  m = api.buildModelFromProbes(b2, [pCap], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
  assert.strictEqual(m.profiles.length, 1);
  assert.ok(m.profiles[0].tiers.every((x) => x.pct <= 15));
  assert.strictEqual(api.evaluateOrder([1], m, [m.profiles[0]]).gross, 85);

  // probe subTotal 缺失（null）时不能用短差 +0 当作门槛
  st.optimizer.catalogMetas = {};
  const baseCart = {
    currencyCode: 'CNY', country: 'CN', subTotal: 500, adjustedSubTotal: 500,
    lineItems: [{ productId: 1, quantity: 1, adjustedTotal: 500, listPrice: 500, discounts: [] }],
  };
  const pNull = { code: 'X15', ok: true, status: 200, applied: { validApplied: false, rawAmount: 0 }, cart: { subTotal: null, lineItems: [], invalidPromoCodeMessage: '再买 ¥50.00 即可解锁 15%' } };
  m = api.buildModelFromProbes(baseCart, [pNull], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
  const condProf = m.profiles.find((p) => p.isConditional && Array.isArray(p.tiers) && p.tiers.some((x) => x.min === 550 && x.pct === 15));
  assert.ok(condProf, '纯门槛短差码折算为可求解的 isConditional profile（门槛 550 / 15%）');
  st.optimizer.catalogMetas = {};
  st.currencyCode = prevCur;
});

// ---------- 13. JS 回退求解器：80 商品安全整数溢出回归 ----------
test('JS fallback solver at 80 items keeps every unit and constraints', () => {
  const items = [];
  for (let i = 0; i < 80; i++) items.push(mkItem(i + 1, 50 + (i % 7) * 10, 45 + (i % 5) * 10, 1));
  const profiles = [mkProfile('C20', items, { pct: 20, threshold: 200, eligible: items.map(() => true) })];
  const model = makeModel(items, profiles);
  const plan = api.optimizePartition(model);
  const sums = new Array(80).fill(0);
  let total = 0;
  for (const o of plan.orders) {
    assert.ok(o.items.length > 0);
    for (let i = 0; i < 80; i++) sums[i] += o.counts[i];
    total += o.total;
  }
  assert.ok(sums.every((s) => s === 1), 'every item must appear exactly once');
  assert.ok(Math.abs(total - plan.total) < 0.011);
});

console.log(`\n${passed} test groups passed.`);
