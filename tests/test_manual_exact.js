// v2.8.0 手动交互 / 持久缓存离线回放 / 取消恢复原码 / 计价边界 / 15限次码不折叠 与 独立暴力对拍回归测试
'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert');

const contentPath = process.argv[2];
if (!contentPath) throw new Error('Usage: node tests/test_manual_exact.js extension/content.js');
const code = fs.readFileSync(contentPath, 'utf8');
const round2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;

let passed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ---------- 通用 VM 沙箱（支持跨实例共享 chrome.storage.local 持久化数据） ----------
function createSandbox({ sharedStorage, bridge, persistentMeta }) {
  const storageData = sharedStorage || {};
  const sessionMap = new Map();
  const winListeners = new Map();
  const sandbox = {
    console: { log() {}, info() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Uint8Array, Int16Array, Float64Array, Int32Array, DataView, ArrayBuffer,
    TextDecoder, TextEncoder, WebAssembly, URLSearchParams, Intl, AbortController,
    Date, Math, JSON, Number, String, Object, Array, Map, Set, WeakMap, Error, RegExp,
    sessionStorage: {
      getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
      setItem: (k, v) => { sessionMap.set(k, String(v)); },
      removeItem: (k) => { sessionMap.delete(k); },
    },
    chrome: {
      runtime: {
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage(msg, cb) {
          const r = msg && msg.type === 'optimizeModel'
            ? { ok: false, error: 'unit-test-no-wasm' }
            : { ok: false, status: 0, text: '' };
          if (typeof cb === 'function') { cb(r); return undefined; }
          return Promise.resolve(r);
        },
        getURL: (p) => 'chrome-extension://test/' + p,
      },
      storage: {
        local: {
          get(key, cb) {
            const keys = typeof key === 'string' ? [key] : Array.isArray(key) ? key : Object.keys(storageData);
            const out = {};
            for (const k of keys) if (Object.prototype.hasOwnProperty.call(storageData, k)) out[k] = JSON.parse(JSON.stringify(storageData[k]));
            if (typeof cb === 'function') { cb(out); return undefined; }
            return Promise.resolve(out);
          },
          set(obj, cb) {
            for (const [k, v] of Object.entries(obj || {})) storageData[k] = JSON.parse(JSON.stringify(v));
            if (typeof cb === 'function') { cb(); return undefined; }
            return Promise.resolve();
          },
          remove(key, cb) {
            for (const k of (Array.isArray(key) ? key : [key])) delete storageData[k];
            if (typeof cb === 'function') cb();
          },
        },
      },
    },
    document: {
      cookie: '', readyState: 'complete',
      documentElement: { getAttribute: (k) => (k === 'data-cart-maker-ready' ? '1' : null), setAttribute() {}, style: {} },
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {}, addEventListener() {} }),
      head: { appendChild() {} }, body: { appendChild() {} },
    },
    location: { href: 'https://checkout2.iherb.com/cart', origin: 'https://checkout2.iherb.com', hostname: 'checkout2.iherb.com', pathname: '/cart', reload() {} },
    navigator: { userAgent: 'node-vm-test', language: 'zh-CN' },
    getComputedStyle: () => ({ textDecorationLine: '', visibility: 'visible', display: 'block' }),
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; } },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const vmWindow = vm.runInContext('window', sandbox);
  const dispatchWindowMessage = (data) => {
    for (const fn of [...(winListeners.get('message') || [])]) {
      try { fn({ source: vmWindow, origin: 'https://checkout2.iherb.com', data }); } catch {}
    }
  };
  sandbox.addEventListener = (type, fn) => {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    winListeners.get(type).add(fn);
  };
  sandbox.removeEventListener = (type, fn) => {
    if (winListeners.has(type)) winListeners.get(type).delete(fn);
  };
  sandbox.postMessage = (msg) => {
    if (!msg || msg.cart_maker !== 'request') return;
    setTimeout(async () => {
      try {
        const result = await bridge(msg.type, msg.spec || {});
        dispatchWindowMessage({ cart_maker: 'response', requestId: msg.requestId, result });
      } catch (err) {
        dispatchWindowMessage({ cart_maker: 'response', requestId: msg.requestId, error: String((err && err.message) || err) });
      }
    }, 0);
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInContext(code, sandbox);
  return { api: sandbox.__cartMaker, state: sandbox.__cartMaker.getState(), sandbox };
}

// ---------- 模拟 iHerb MAIN world 购物车与试码接口 ----------
function createSimBridge(spec) {
  const sim = {
    currentCode: spec.initialCode || null,
    applyLog: [],       // 每次 applyCoupon 请求的 code 与时间
    removeCalls: 0,
    applyDelayMs: spec.applyDelayMs || 0,
  };
  const phys = spec.items; // 无券物理行：{productId, quantity, listPrice, autoPct, brandCode, title}
  const codeRules = spec.codeRules;

  function cartFor(codeApplied) {
    const rule = codeApplied ? codeRules[codeApplied] : null;
    const appliedOk = !!(rule && !rule.invalid && rule.status !== 429 && rule.status !== 503);
    const activeRule = appliedOk ? rule : null;
    const subTotal = round2(phys.reduce((s, l) => s + l.listPrice * l.quantity, 0));
    let totalDisc = 0;
    let hasFixedOnly = true, fixedOnlySum = 0, maxPct = 0;
    if (activeRule) {
      if (activeRule.type === 'fixed') {
        fixedOnlySum = activeRule.amount; maxPct = 0;
        totalDisc = activeRule.amount;
      } else {
        hasFixedOnly = false;
        maxPct = activeRule.pct;
        totalDisc = round2(subTotal * activeRule.pct / 100);
      }
    }
    const lineItems = phys.map((l) => {
      const lineBase = l.listPrice * l.quantity;
      const autoDiscAmt = round2(lineBase * (l.autoPct || 0) / 100);
      const lineAutoAdj = round2(lineBase - autoDiscAmt);
      const lineCouponDisc = activeRule
        ? (activeRule.type === 'fixed'
          ? (l === phys[0] ? activeRule.amount : 0)
          : round2(lineBase * activeRule.pct / 100))
        : 0;
      const discounts = [];
      if (l.autoPct) discounts.push({ type: 1, amount: autoDiscAmt, value: l.autoPct, valueType: 0, displayType: `${l.autoPct}% 优惠` });
      if (lineCouponDisc > 0) discounts.push({ type: 50, amount: lineCouponDisc, value: activeRule.type === 'fixed' ? activeRule.amount : activeRule.pct, valueType: activeRule.type === 'fixed' ? 1 : 0 });
      return {
        productId: l.productId,
        quantity: l.quantity,
        title: l.title || 'Item' + l.productId,
        brandCode: l.brandCode || 'NOW',
        listPrice: l.listPrice,
        adjustedTotal: round2(lineAutoAdj - lineCouponDisc),
        discounts,
      };
    });
    const preCouponAdj = round2(lineItems.reduce((s, li) => s + li.adjustedTotal + (li.discounts.find((d) => d.type === 50) || { amount: 0 }).amount, 0));
    const adjustedSubTotal = round2(preCouponAdj - (activeRule && activeRule.type === 'fixed' ? activeRule.amount : (activeRule ? totalDisc : 0)));
    const cartDiscount = activeRule
      ? [activeRule.type === 'fixed'
        ? { discountType: 50, discountValue: activeRule.amount, discountValueType: 1, discountMessage: `立减 ${activeRule.amount}` }
        : { discountType: 50, discountValue: activeRule.pct, discountValueType: 0, discountMessage: `${activeRule.pct}% off` }]
      : [];
    return {
      ok: !!codeApplied,
      status: rule ? (rule.status || 200) : 200,
      reason: activeRule || !codeApplied ? '' : (rule && rule.status === 429 ? 'rate-limited' : 'invalid code'),
      applied: codeApplied ? { code: codeApplied, validApplied: appliedOk, rawAmount: appliedOk ? (activeRule.type === 'fixed' ? activeRule.amount : round2(subTotal * activeRule.pct / 100)) : 0, invalidMessage: appliedOk ? '' : 'code invalid' } : null,
      cart: {
        currencyCode: spec.currencyCode || 'CNY',
        country: spec.country || 'CN',
        promoCode: codeApplied || null,
        promoDiscount: activeRule ? { couponCode: codeApplied, validApplied: true, rawAmount: activeRule.type === 'fixed' ? activeRule.amount : round2(subTotal * activeRule.pct / 100) } : null,
        subTotal,
        adjustedSubTotal: appliedOk ? adjustedSubTotal : round2(subTotal - phys.reduce((s, l) => s + round2(l.listPrice * l.quantity * (l.autoPct || 0) / 100), 0)),
        cartTotal: appliedOk ? adjustedSubTotal : subTotal,
        cartDiscount,
        invalidPromoCodeMessage: codeApplied && !appliedOk ? '优惠码无效或不可用' : '',
        lineItems,
      },
    };
  }

  const bridge = async (type, p) => {
    if (type === 'getCartState') return { ok: true, cart: cartFor(sim.currentCode).cart };
    if (type === 'removeCoupon') {
      sim.removeCalls += 1;
      sim.currentCode = null;
      await new Promise((r) => setTimeout(r, 8));
      return { ok: true, cart: cartFor(null).cart };
    }
    if (type === 'applyCoupon') {
      const code = String((p && p.code) || '').trim().toUpperCase();
      sim.applyLog.push({ code, t: Date.now() });
      if (sim.applyDelayMs > 0) await new Promise((r) => setTimeout(r, sim.applyDelayMs));
      const res = cartFor(code);
      sim.currentCode = res.applied && res.applied.validApplied ? code : null;
      return { ok: res.ok, status: res.status, reason: res.reason, applied: res.applied, cart: res.cart };
    }
    return { ok: false };
  };
  return { sim, bridge, cartFor };
}

function baseModel(items, profiles, settings = {}) {
  return {
    items, isCN: settings.isCN !== false, currencyCode: 'CNY', taxRate: 0.13,
    taxFreeMax: settings.taxFreeMax != null ? settings.taxFreeMax : 384,
    freeShippingMin: settings.freeShippingMin != null ? settings.freeShippingMin : 288,
    shippingFee: settings.shippingFee != null ? settings.shippingFee : 20,
    brandPromoMin: settings.brandPromoMin != null ? settings.brandPromoMin : 0,
    profiles, invalid: [], conditionals: [],
  };
}
function mkIt(id, listUnit, baseUnit, qty, extra = {}) {
  return {
    id: 'p-' + id, pid: String(id), name: 'Item' + id, qty, listUnit, baseUnit,
    brandCode: extra.brandCode || 'NOW', isSpecial: !!extra.isSpecial, baseRule: extra.baseRule || null,
    qual: extra.qual === true, qualUnitPrice: extra.qualUnitPrice != null ? extra.qualUnitPrice : null,
  };
}
function mkProf(code, items, opts = {}) {
  const tiers = opts.tiers || [{ min: opts.threshold != null ? opts.threshold : 0, pct: opts.pct != null ? opts.pct : 20 }];
  const elig = opts.eligible || items.map(() => true);
  return {
    code, rateModel: opts.rateModel !== false, discountBase: opts.discountBase || 'list',
    tiers, appliedPct: opts.pct != null ? opts.pct : (tiers[tiers.length - 1].pct || null),
    eligible: elig,
    unitPrice: opts.unitPrice || items.map((it, i) => !elig[i] ? it.baseUnit : (opts.fixedOff ? it.baseUnit - opts.fixedOff : it.listUnit * (1 - (tiers[0].pct || 0) / 100))),
    fixedOff: opts.fixedOff || 0,
    capAmount: opts.capAmount || 0,
    threshold: opts.threshold != null ? opts.threshold : Math.min(...tiers.map((t) => Number(t.min) || 0)),
    pct: tiers[0].pct || 0, firstOrderOnly: !!opts.firstOrderOnly, maxUses: opts.maxUses || 0,
    totalDiscount: 1, totalBase: 0, totalWith: 0, netDiscount: 0, summary: '', meta: {},
  };
}

// 严格核验方案：件数守恒、逐单 evaluateOrder 重算一致、不静默换码、maxUses 与首单码不超用
function assertPlanStrict(plan, model, api, label = '') {
  assert.ok(plan && Array.isArray(plan.orders) && plan.orders.length >= 1, `${label} 方案订单数组非空`);
  const totalsByIdx = new Array(model.items.length).fill(0);
  const useByCode = new Map();
  let sumTotal = 0;
  for (const o of plan.orders) {
    assert.strictEqual(o.counts.length, model.items.length, `${label} 单件数向量长度`);
    o.counts.forEach((c, i) => {
      assert.ok(Number.isInteger(c) && c >= 0, `${label} 件数为非负整数`);
      totalsByIdx[i] += c;
    });
    let prof = null;
    if (o.profileIndex != null && o.profileIndex >= 0) prof = model.profiles[o.profileIndex];
    else if (o.code) prof = model.profiles.find((p) => p.code === o.code) || null;
    const ev = api.evaluateOrder(o.counts, model, prof ? [prof] : []);
    assert.notStrictEqual(ev.feasible, false, `${label} 订单不可行`);
    assert.strictEqual(ev.code || null, prof ? prof.code : null, `${label} 禁止静默换码或无码冒充`);
    assert.ok(Math.abs(ev.total - o.total) < 0.011, `${label} 单总价重算不符: ${ev.total} vs ${o.total}`);
    sumTotal += ev.total;
    if (prof) {
      useByCode.set(prof.code, (useByCode.get(prof.code) || 0) + 1);
    }
  }
  model.items.forEach((it, i) => assert.strictEqual(totalsByIdx[i], it.qty, `${label} 商品 ${it.pid} 件数守恒`));
  assert.ok(Math.abs(sumTotal - plan.total) < 0.011, `${label} 方案总价与逐单和一致: ${sumTotal} vs ${plan.total}`);
  for (const [codeName, cnt] of useByCode.entries()) {
    const prof = model.profiles.find((p) => p.code === codeName);
    const mu = prof && Number(prof.maxUses) > 0 && Number(prof.maxUses) < 1000000 ? Number(prof.maxUses) : Infinity;
    assert.ok(cnt <= mu, `${label} 码 ${codeName} 使用 ${cnt} 次超过 maxUses=${mu}`);
    if (prof && prof.firstOrderOnly) assert.ok(cnt <= 1, `${label} 首单码 ${codeName} 不得用于超过 1 单`);
  }
  return sumTotal;
}

// 独立暴力全局最优：枚举所有非空商品子集作为一单 × 每个可用码（含无码），记忆化剩余件数+限次状态+首单码已用状态
function bruteForceBest(model, api) {
  const items = model.items.filter((it) => it.qty > 0);
  const m = items.length;
  const profs = model.profiles;
  const codesUsedForState = profs.map((p) => (Number(p.maxUses) > 0 && Number(p.maxUses) < 1000000) ? p : null);
  const limitedIdx = codesUsedForState.map((p, i) => (p ? i : -1)).filter((i) => i >= 0);
  const cache = new Map();
  const evCache = new Map();
  const evOrder = (counts) => {
    const ck = counts.join(',');
    return evCache.get(ck) || (() => {
      const best = null; // per-order best handled outside with explicit code
      return null;
    })();
  };
  // 子集计数枚举（按非零剩余项位置限界去重子集，避免排列爆炸）
  const subsetCache = new Map();
  function subsetsFrom(rem) {
    const rk = rem.join(',');
    if (subsetCache.has(rk)) return subsetCache.get(rk);
    const list = [];
    const cur = new Array(m).fill(0);
    const gen = (pos) => {
      if (pos === m) {
        if (cur.some((x) => x > 0)) list.push(cur.slice());
        return;
      }
      for (let c = 0; c <= rem[pos]; c++) { cur[pos] = c; gen(pos + 1); }
      cur[pos] = 0;
    };
    gen(0);
    subsetCache.set(rk, list);
    return list;
  }
  const fullQty = items.map((it) => it.qty);
  const fullCounts = (subset) => {
    const out = new Array(model.items.length).fill(0);
    let gi = 0;
    for (let i = 0; i < model.items.length; i++) {
      if (model.items[i].qty > 0) { out[i] = subset[gi]; gi++; }
    }
    return out;
  };
  function dfs(rem, limUses, firstUsed) {
    if (rem.every((x) => x === 0)) return { cost: 0, orders: 0 };
    const key = rem.join(',') + '|' + limUses.join(',') + '|' + (firstUsed ? 1 : 0);
    if (cache.has(key)) return cache.get(key);
    let best = { cost: Infinity, orders: 0 };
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
        const ev = api.evaluateOrder(fullC, model, p ? [p] : []);
        if (ev.feasible === false) continue;
        if (ev.code !== (p ? p.code : null)) continue;
        const subCost = dfs(sub.map((c, k) => rem[k] - c), nlim, firstUsed || !!(p && p.firstOrderOnly));
        const cost = ev.total + subCost.cost;
        if (cost < best.cost - 1e-9) best = { cost, orders: 1 + subCost.orders };
      }
    }
    cache.set(key, best);
    return best;
  }
  const best = dfs(fullQty.slice(), limitedIdx.map(() => 0), false);
  return best;
}

// 把 E1/E2/E3 手算铁证模型读入并内嵌为常量（来自蜂群独立 Oracle 验证过的 hand-cases.json）
const handCases = JSON.parse(fs.readFileSync('C:/Users/Song/DoubaoWork/chats/2026-12-26/new-chat-8/swarm-notes/oracle-bench/hand-cases.json', 'utf8'))
  .map((h) => ({ tag: h.tag, handOpt: h.handOpt, model: h.model }));

// =====================================================================
// 测试组
// =====================================================================

test('v2.8.1 版本、缓存键/TTL 默认值与手动代码静态契约', () => {
  const { api } = createSandbox({ bridge: async () => ({ ok: false }) });
  assert.strictEqual(api.PROBE_CACHE_KEY, 'cart_maker.probeCache.v3');
  assert.strictEqual(api.DEFAULT_CACHE_TTL_MIN, 45);
  assert.deepStrictEqual(Array.from(api.CACHE_TTL_CHOICES), [15, 30, 45, 60, 120]);
  assert.strictEqual(api.cmTtlMs(45), 45 * 60 * 1000);
  assert.strictEqual(api.cmTtlMs(999), 45 * 60 * 1000); // 非白名单回退默认 45

  // 指纹忽略 type-50 券折扣，但对券前 listPrice 与自动折扣敏感
  const lineA = { productId: 100, quantity: 2, listPrice: 120, adjustedTotal: 192, brandCode: 'CGN', discounts: [{ type: 102, amount: 48, value: 20, valueType: 0 }] };
  const withCoupon = { ...lineA, adjustedTotal: 154, discounts: [{ type: 102, amount: 48, value: 20, valueType: 0 }, { type: 50, amount: 38, value: 20, valueType: 0 }] };
  assert.strictEqual(api.cmCartFingerprint([lineA]), api.cmCartFingerprint([withCoupon]));
  assert.notStrictEqual(api.cmCartFingerprint([lineA]), api.cmCartFingerprint([{ ...lineA, listPrice: 121 }]));
  assert.notStrictEqual(api.cmCartFingerprint([lineA]), api.cmCartFingerprint([{ ...lineA, quantity: 3 }]));

  // 新鲜度：429/网络异常 0 不算新鲜；TTL 内 200 新鲜
  const now = Date.now();
  assert.ok(!api.cmProbeFresh({ status: 503, probedAt: now - 1000 }, now, api.cmTtlMs(45)), '503 不可当新鲜缓存回放');
  assert.ok(api.cmProbeFresh({ status: 200, probedAt: now - 1000 }, now, api.cmTtlMs(45)));
  assert.ok(!api.cmProbeFresh({ status: 429, probedAt: now - 1000 }, now, api.cmTtlMs(45)));
  assert.ok(!api.cmProbeFresh({ status: 0, probedAt: now - 1000 }, now, api.cmTtlMs(45)));
  assert.ok(!api.cmProbeFresh({ status: 200, probedAt: now - api.cmTtlMs(45) - 1 }, now, api.cmTtlMs(45)));

  // 差集与 LRU 淘汰
  const entry = { probes: { A: { status: 200, probedAt: now }, B: { status: 429, probedAt: now }, C: { status: 200, probedAt: now - api.cmTtlMs(60) - 5 } } };
  const diff = api.cmDiffProbes(entry, ['A', 'B', 'C', 'D'], now, api.cmTtlMs(45));
  assert.deepStrictEqual(Array.from(diff.reuse), ['A']);
  assert.deepStrictEqual(Array.from(diff.expired).sort(), ['B', 'C']);
  assert.deepStrictEqual(Array.from(diff.missing), ['D']);

  const store = {};
  for (let i = 0; i < 23; i++) store['k' + i] = { savedAt: now - (23 - i) * 1000, pad: 'x' };
  const evicted = api.cmEvictLru(store, now);
  assert.ok(Object.keys(evicted).length <= 20, 'LRU 数量淘汰 <= 20');
  assert.ok(!evicted.k0 && evicted.k22, '最旧的先被淘汰');

  // 静态检查：addCustomCode / refreshCart 源码不含自动 runOptimizer 或 applyCoupon
  const fnBody = (name) => {
    const i = code.indexOf(`function ${name}(`);
    assert.ok(i >= 0, `found ${name}`);
    const j = code.indexOf('\n  function ', i + 20);
    return code.slice(i, j > i ? j : i + 3000);
  };
  assert.ok(!fnBody('addCustomCode').includes('runOptimizer('), 'addCustomCode 不得自动触发 runOptimizer');
  assert.ok(!fnBody('refreshCart').includes('runOptimizer('), 'refreshCart 不得自动触发 runOptimizer');
  assert.ok(!fnBody('refreshCart').includes("'applyCoupon'"), 'refreshCart 不得发送 applyCoupon');
  assert.ok(!fnBody('applySplit').includes('cmCartFingerprint') ? false : true, 'applySplit 有券前指纹校验');
});

test('缓存纯函数：cmBuildEntry/cmPruneProbe 保留折扣与行信息、cmMatchesBaseline 匹配券后当前车', () => {
  const { api } = createSandbox({ bridge: async () => ({ ok: false }) });
  const baseCart = {
    country: 'CN', currencyCode: 'CNY', subTotal: 1000, adjustedSubTotal: 900, promoCode: null,
    lineItems: [{ productId: 11, quantity: 2, listPrice: 300, adjustedTotal: 510, brandCode: 'CGN', discounts: [{ type: 102, amount: 90, value: 15, valueType: 0 }] }],
  };
  const probes = [{ code: 'P20', status: 200, ok: true, probedAt: Date.now(), applied: { validApplied: true, rawAmount: 102 }, cart: { subTotal: 1000, adjustedSubTotal: 408, currencyCode: 'CNY', lineItems: [{ productId: 11, quantity: 2, listPrice: 300, adjustedTotal: 408, discounts: [{ type: 50, amount: 102 }] }] } }];
  const e = api.cmBuildEntry({ scope: 'cn', country: 'CN', currencyCode: 'CNY', baseCart, catalog: { candidates: [{ code: 'P20' }] }, probes, originalCode: 'ORIG', now: Date.now(), metas: { P20: { desc: '20% off' } }, fxRates: {} });
  assert.ok(e.probes.P20.cart.lineItems.length === 1, '缓存探针保留 lineItems');
  assert.ok(e.probes.P20.cart.lineItems[0].discounts.length === 1, '缓存探针保留 type-50 discounts');
  assert.ok(baseCart.lineItems[0].discounts[0].type === 102, '原 baseCart 未被修改');

  // 当前购物车挂着 ORIG 券（type 50 折扣 + 更低 adjustedTotal）：指纹仍应匹配券前基线
  const curWithOrig = { country: 'CN', currencyCode: 'CNY', promoCode: 'ORIG', lineItems: [{ ...baseCart.lineItems[0], adjustedTotal: 458, discounts: [...baseCart.lineItems[0].discounts, { type: 50, amount: 52, valueType: 0, value: 10 }] }] };
  assert.ok(api.cmMatchesBaseline(e, curWithOrig), '带原券购物车应与券前基线缓存匹配');
  curWithOrig.lineItems[0] = { ...curWithOrig.lineItems[0], listPrice: 310 };
  assert.ok(!api.cmMatchesBaseline(e, curWithOrig), '券前涨价后应拒绝匹配旧缓存');
});

test('端到端模拟：手动实测→恢复原码→跨页面实例离线缓存回放（0 试码/不改码）→TTL 过期不自动实测→智能匹配只补测 429 码', async () => {
  const sharedStorage = {};
  const spec = {
    initialCode: 'ORIG10',
    currencyCode: 'CNY', country: 'CN',
    items: [
      { productId: 101, quantity: 4, listPrice: 120, autoPct: 0, brandCode: 'CGN', title: 'A' },
      { productId: 102, quantity: 2, listPrice: 200, autoPct: 0, brandCode: 'NOW', title: 'B' },
      { productId: 103, quantity: 1, listPrice: 90, autoPct: 0, brandCode: 'DRB', title: 'C' },
    ],
    codeRules: {
      ORIG10: { pct: 10 },
      C20: { pct: 20 },
      FIX25: { type: 'fixed', amount: 25 },
      BADCODE: { invalid: true, status: 200 },
      RATE429: { status: 429 },
    },
  };
  const sb = createSimBridge(spec);
  const ctx1 = createSandbox({ sharedStorage, bridge: sb.bridge });
  const api1 = ctx1.api, st1 = ctx1.state;
  st1.currencyCode = 'CNY';
  st1.mounted = true; // 面板挂载态（renderUI 因 rootEl 为空安全空操作）
  st1.customCodes = ['C20', 'FIX25', 'BADCODE', 'RATE429'];

  const t0 = Date.now();
  const completed = await api1.runOptimizer({ scope: 'cn', forceProbe: true, forceCatalog: true, ttlMin: 45 });
  const elapsed = Date.now() - t0;
  assert.strictEqual(completed, true, `手动强制重测完整完成 status=${st1.optimizer.status} err=${st1.optimizer.error} applyLog=${sb.sim.applyLog.map((x) => x.code).join(',')} restoreFailed=${st1.optimizer.restoreFailed} notice=${st1.optimizer.notice}`);
  assert.strictEqual(st1.optimizer.status, 'done');
  assert.ok(sb.sim.applyLog.length >= 4, '确实逐码实测了候选码');
  assert.strictEqual(sb.sim.currentCode, 'ORIG10', '实测结束后已自动恢复原优惠码 ORIG10');
  assert.ok(st1.optimizer.plan, '产出了优化方案');
  assertPlanStrict(st1.optimizer.plan, st1.optimizer.model, api1, '实测方案');

  const cacheKey = api1.PROBE_CACHE_KEY;
  assert.ok(sharedStorage[cacheKey] && Object.keys(sharedStorage[cacheKey]).length >= 1, '已写入 chrome.storage.local 持久缓存');

  // 模拟刷新：新建完全独立的 JS 上下文（内存全空），共享同一个 chrome.storage.local
  const applyCountBeforeReplay = sb.sim.applyLog.length;
  const removeBeforeReplay = sb.sim.removeCalls;
  const ctx2 = createSandbox({ sharedStorage, bridge: sb.bridge });
  const api2 = ctx2.api, st2 = ctx2.state;
  st2.currencyCode = 'CNY';
  st2.mounted = true;
  st2.customCodes = ['C20', 'FIX25', 'BADCODE', 'RATE429'];
  st2.optimizer.cacheTtlMin = 45;
  const replayed = await api2.tryOfflineCacheReplay(true);
  assert.strictEqual(replayed, true, '刷新后应命中未过期缓存并离线回放');
  assert.strictEqual(sb.sim.applyLog.length, applyCountBeforeReplay, '离线回放 applyCoupon 次数增量必须为 0');
  assert.strictEqual(sb.sim.removeCalls, removeBeforeReplay, '离线回放 removeCoupon 次数增量必须为 0');
  assert.strictEqual(sb.sim.currentCode, 'ORIG10', '离线回放不修改用户当前优惠码');
  assert.strictEqual(st2.optimizer.cacheInfo.hit, true);
  assert.strictEqual(st2.optimizer.cacheInfo.offline, true);
  assertPlanStrict(st2.optimizer.plan, st2.optimizer.model, api2, '离线回放方案');

  // 缓存回放 profile 与首次实测后新鲜构建的 profile 数值完全一致
  const snapProf = (model) => model.profiles.map((p) => ({
    code: p.code, rateModel: p.rateModel, discountBase: p.discountBase,
    fixedOff: Number(p.fixedOff || 0), capAmount: Number(p.capAmount || 0),
    maxUses: p.maxUses, firstOrderOnly: !!p.firstOrderOnly,
    threshold: round2(p.threshold || 0),
    tiers: (p.tiers || []).map((t) => ({ min: round2(Number(t.min) || 0), pct: t.pct == null ? null : round2(Number(t.pct)) })),
    eligible: Array.from(p.eligible || []),
    unitPrice: (p.unitPrice || []).map((v) => (Number.isFinite(Number(v)) ? round2(Number(v)) : null)),
  }));
  const s1 = snapProf(st1.optimizer.model), s2 = snapProf(st2.optimizer.model);
  for (let i = 0; i < Math.max(s1.length, s2.length); i++) {
    if (JSON.stringify(s1[i]) !== JSON.stringify(s2[i])) {
      console.log('DIFF profile idx', i, '\n  fresh=', JSON.stringify(s1[i]), '\n  replay=', JSON.stringify(s2[i]));
    }
  }
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s2)), JSON.parse(JSON.stringify(s1)), '缓存回放重建 profile 与新鲜探测逐字段一致');
  console.log(`  [缓存闭环] 首次实测 ${st1.optimizer.probes.length} 码耗时 ${elapsed}ms，离线回放方案总价 ¥${st2.optimizer.plan.total.toFixed(2)}（回放新增试码=0）`);

  // 手动「智能匹配」二次执行：新鲜码全部复用，只补测 429 临时失败码
  sb.sim.applyLog.length = 0;
  await api2.runOptimizer({ scope: 'cn', forceProbe: false, forceCatalog: false });
  const probedCodes2 = sb.sim.applyLog.map((x) => x.code).filter((c) => c !== 'ORIG10');
  assert.deepStrictEqual(probedCodes2, ['RATE429'], `智能匹配应只重测 429 临时失败码，实际重测: ${probedCodes2.join(',')}`);
  assert.strictEqual(sb.sim.currentCode, 'ORIG10', '智能匹配后也恢复原码');
  assert.strictEqual(st2.optimizer.cacheInfo.reuseCount, 4, '智能匹配应精确复用其余 4 个新鲜缓存探针（含当前原码 ORIG10）');

  // 过期缓存（savedAt 超过 45 分钟）：离线回放拒绝且 0 试码
  const store = sharedStorage[cacheKey];
  const k = Object.keys(store)[0];
  store[k].savedAt = Date.now() - 50 * 60 * 1000;
  const applyBeforeExpired = sb.sim.applyLog.length;
  const ctx3 = createSandbox({ sharedStorage, bridge: sb.bridge });
  ctx3.state.currencyCode = 'CNY'; ctx3.state.mounted = true;
  const replayedOld = await ctx3.api.tryOfflineCacheReplay(true);
  assert.strictEqual(replayedOld, false, '过期缓存不得离线回放');
  assert.strictEqual(sb.sim.applyLog.length, applyBeforeExpired, '缓存过期也不得自动发起试码');
});

test('实测中可随时取消：立即中止后续试码并在结束时恢复原优惠码', async () => {
  const spec = {
    initialCode: 'ORIG10', currencyCode: 'CNY', country: 'CN',
    items: [
      { productId: 201, quantity: 3, listPrice: 150, autoPct: 0, brandCode: 'NOW', title: 'A' },
      { productId: 202, quantity: 2, listPrice: 180, autoPct: 5, brandCode: 'CGN', title: 'B' },
    ],
    codeRules: { ORIG10: { pct: 10 }, C1: { pct: 20 }, C2: { pct: 21 }, C3: { pct: 22 }, C4: { pct: 23 }, C5: { pct: 24 }, C6: { pct: 25 }, C7: { pct: 26 } },
    applyDelayMs: 45,
  };
  const sb = createSimBridge(spec);
  const ctx = createSandbox({ sharedStorage: {}, bridge: sb.bridge });
  ctx.api.getState().currencyCode = 'CNY';
  ctx.api.getState().mounted = true;
  ctx.state.customCodes = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'];

  const p = ctx.api.runOptimizer({ scope: 'all', forceProbe: true, forceCatalog: true });
  await new Promise((r) => setTimeout(r, 170)); // 大约实测完 1~3 个码时取消
  assert.strictEqual(ctx.api.cancelProbeRun(), true, '运行中调用取消返回 true');
  const before = sb.sim.applyLog.length;
  await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('取消后 8s 未结束')), 8000))]);
  const atEnd = sb.sim.applyLog.length;
  await new Promise((r) => setTimeout(r, 400));
  assert.strictEqual(sb.sim.applyLog.length, atEnd, '取消完成后不再继续发送试码请求');
  assert.ok(atEnd < 7, `取消确实提前终止了后续试码（实测请求 ${atEnd} 次 < 7）`);
  assert.strictEqual(sb.sim.currentCode, 'ORIG10', '取消后已恢复原优惠码 ORIG10');
  assert.notStrictEqual(ctx.state.optimizer.status, 'running');
  assert.ok(ctx.state.optimizer.canceledNote, '有明确取消提示文案说明已恢复原码');
  if (ctx.state.optimizer.plan && ctx.state.optimizer.model) {
    assertPlanStrict(ctx.state.optimizer.plan, ctx.state.optimizer.model, ctx.api, '取消后的部分参考方案');
  }
  console.log(`  [取消实测] 取消前已测请求 ${before} 次，最终总 applyCoupon 请求 ${atEnd} 次，已恢复原码 ORIG10`);
});

test('计价硬边界：免税 384（gross/1.13）差 1 分、免邮 288、品牌 140、固定额按单减与封顶按单封顶', () => {
  const { api } = createSandbox({ bridge: async () => ({ ok: false }) });
  api.getState().currencyCode = 'CNY';
  const exact384 = round2(384 * 1.13); // 433.92
  const m384 = baseModel([mkIt(1, exact384, exact384, 1)], [], { freeShippingMin: 10000, brandPromoMin: 0 });
  const e384 = api.evaluateOrder([1], m384, []);
  assert.strictEqual(e384.exempt, true);
  assert.strictEqual(e384.preTax, 384);
  const mOver = baseModel([mkIt(1, round2(exact384 + 0.02), round2(exact384 + 0.02), 1)], [], { freeShippingMin: 10000, brandPromoMin: 0 });
  assert.strictEqual(api.evaluateOrder([1], mOver, []).exempt, false, '超免税线 0.02 不免税');

  // 免邮 288（baseSubtotal >= 288 且非特价）
  const m288 = baseModel([mkIt(1, 288, 288, 1)], [], { brandPromoMin: 0 });
  assert.strictEqual(api.evaluateOrder([1], m288, []).freeShip, true);
  assert.strictEqual(api.evaluateOrder([1], baseModel([mkIt(1, 287.99, 287.99, 1)], [], { brandPromoMin: 0 }), []).freeShip, false);
  const mSpecial = baseModel([mkIt(1, 300, 200, 1)], [], { brandPromoMin: 0 });
  assert.strictEqual(api.evaluateOrder([1], mSpecial, []).freeShip, false, '划线原价300但券前价200不免邮（按券前 baseSubtotal）');
  const mSpecialBrand = baseModel([mkIt(1, 200, 200, 1, { brandCode: 'CGN', isSpecial: true })], [], { freeShippingMin: 288, brandPromoMin: 140 });
  assert.strictEqual(api.evaluateOrder([1], mSpecialBrand, []).shipBasis, 'none', '特价品不计入 CGN/DRB 品牌活动免邮');

  // 活动免邮只认显式 qual=true（品牌名不再自动触发），且门槛小计只算 qual 非特价行
  const mBrandOnly = baseModel([mkIt(1, 140, 140, 1, { brandCode: 'CGN' })], [], { freeShippingMin: 288, brandPromoMin: 140 });
  assert.strictEqual(api.evaluateOrder([1], mBrandOnly, []).freeShip, false, 'brandCode=CGN 未标 qual=true 不免邮');
  const mBrand = baseModel([mkIt(1, 140, 140, 1, { brandCode: 'CGN', qual: true })], [], { freeShippingMin: 288, brandPromoMin: 140 });
  const eb = api.evaluateOrder([1], mBrand, []);
  assert.strictEqual(eb.freeShip, true);
  assert.strictEqual(eb.shipBasis, 'brand');

  // 固定额每单只减一次（qty 2 减 30 而不是 60），上限不超 base；maxUses=1 限次方案合法
  const itF = mkIt(2, 100, 100, 4);
  const pFix = mkProf('FIX30', [itF], { rateModel: false, fixedOff: 30, maxUses: 2 });
  const ef2 = api.evaluateOrder([2], baseModel([itF], [pFix]), [pFix]);
  assert.strictEqual(ef2.baseSubtotal, 200);
  assert.strictEqual(ef2.gross, 170);
  assert.strictEqual(ef2.codeSavings, 30);
  const mFix4 = baseModel([itF], [pFix]);
  const pFixPlan = api.optimizePartition(mFix4);
  assertPlanStrict(pFixPlan, mFix4, api, '固定额 maxUses=2 方案');

  // 封顶码 capAmount=15：25% 折扣在 2 件 200 时本为 50，封顶后只减 15
  const pCap = mkProf('CAP25', [itF], { tiers: [{ min: 0, pct: 25 }], capAmount: 15 });
  const ec = api.evaluateOrder([2], baseModel([itF], [pCap]), [pCap]);
  assert.strictEqual(ec.gross, 185);
  assert.strictEqual(ec.codeSavings, 15);
});

test('buildModelFromProbes：固定额码不伪造百分比、封顶文案码模型折扣不超真实减免且门槛不回退整单价', () => {
  const { api } = createSandbox({ bridge: async () => ({ ok: false }) });
  const st = api.getState();
  st.currencyCode = 'CNY';
  st.optimizer.fxRates = { 'USD:CNY': 7.0 };
  st.optimizer.catalogMetas = {
    FIXUSD: { title: '', desc: '$15 off orders over $80', note: '' },
    CAPDESC: { title: '', desc: 'До 25% на весь заказ', note: '' },
  };
  const baseCart = {
    currencyCode: 'CNY', subTotal: 840, adjustedSubTotal: 760, promoCode: null,
    lineItems: [{ productId: 1, quantity: 2, adjustedTotal: 760, listPrice: 420, discounts: [], brandCode: 'NOW', title: 'X' }],
  };
  // FIXUSD：固定减 105（约 $15），门槛文本含 $80 -> 门槛应折算 ~560 而非整单 840
  const pFixProbe = {
    code: 'FIXUSD', ok: true, status: 200, probedAt: Date.now(),
    applied: { validApplied: true, rawAmount: 105 },
    cart: {
      subTotal: 840, adjustedSubTotal: 655, currencyCode: 'CNY',
      promoDiscount: { couponCode: 'FIXUSD', rawAmount: 105, validApplied: true },
      cartDiscount: [{ discountType: 50, discountValue: 105, discountValueType: 1, discountMessage: '$15 off' }],
      lineItems: [{ productId: 1, quantity: 2, adjustedTotal: 655, listPrice: 420, discounts: [{ type: 50, amount: 105, valueType: 1, value: 105 }] }],
    },
  };
  const mFix = api.buildModelFromProbes(baseCart, [pFixProbe], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
  assert.strictEqual(mFix.profiles.length, 1);
  const pf = mFix.profiles[0];
  assert.strictEqual(pf.rateModel, false, '固定额码 rateModel=false');
  assert.ok(Number(pf.fixedOff) >= 100 && Number(pf.fixedOff) <= 110, `固定减额接近实测减免: ${pf.fixedOff}`);
  assert.ok(Number(pf.threshold || 0) < 800, `固定额门槛不得回退整单原价 840: ${pf.threshold}`);
  const evFix = api.evaluateOrder([2], mFix, [pf]);
  assert.ok(Math.abs(evFix.gross - 655) < 1.5, `整单固定额模型复现探针券后价: ${evFix.gross} vs 655`);

  // 封顶文案码：模型折扣永不超过真实减免（保守性）
  const pCapProbe = {
    code: 'CAPDESC', ok: true, status: 200, probedAt: Date.now(),
    applied: { validApplied: true, rawAmount: 85 },
    cart: {
      subTotal: 840, adjustedSubTotal: 675, currencyCode: 'CNY',
      promoDiscount: { couponCode: 'CAPDESC', rawAmount: 85, validApplied: true },
      cartDiscount: [{ discountType: 50, discountValue: 25, discountValueType: 0, discountMessage: 'До 25%' }],
      lineItems: [{ productId: 1, quantity: 2, adjustedTotal: 675, listPrice: 420, discounts: [{ type: 50, amount: 85 }] }],
    },
  };
  const mCap = api.buildModelFromProbes(baseCart, [pCapProbe], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
  assert.strictEqual(mCap.profiles.length, 1, '封顶码构造唯一自洽 profile');
  const pc = mCap.profiles[0];
  const evCap = api.evaluateOrder([2], mCap, [pc]);
  assert.ok(evCap.codeSavings <= 85 + 0.02, `封顶模型折扣 (${evCap.codeSavings}) 不得超过实测真实减免 85`);
});

test('手算铁证 E1/E2/E3 与独立暴力全局最优（含 exact=true 证明完备性抽查）', () => {
  const { api } = createSandbox({ bridge: async () => ({ ok: false }) });
  api.getState().currencyCode = 'CNY';
  for (const h of handCases) {
    const plan = api.optimizePartition(h.model);
    assertPlanStrict(plan, h.model, api, h.tag);
    assert.ok(Math.abs(plan.total - h.handOpt) < 0.011, `${h.tag} 总价 ${plan.total} 应等于手算最优 ${h.handOpt}`);
    const brute = bruteForceBest(h.model, api);
    assert.ok(Math.abs(brute.cost - h.handOpt) < 0.011, `${h.tag} 独立暴力最优 ${brute.cost} 与手算 ${h.handOpt} 一致`);
  }

  // 50 组随机小模型（含 maxUses、firstOrderOnly、固定额、封顶、特价、品牌活动）与独立暴力 DP 对拍
  let seed = 20261226;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const rndInt = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  let exactCount = 0, heuristicCount = 0, exactBad = 0, worseThanBrute = 0;
  const t0 = Date.now();
  for (let c = 0; c < 50; c++) {
    const n = rndInt(2, 3);
    const items = [];
    for (let i = 0; i < n; i++) {
      items.push(mkIt(1000 + i, round2(60 + rnd() * 260), round2(55 + rnd() * 250), rndInt(1, 2), {
        brandCode: rnd() < 0.4 ? 'CGN' : 'NOW',
        isSpecial: rnd() < 0.15,
      }));
    }
    const np = rndInt(1, 4);
    const profiles = [];
    for (let k = 0; k < np; k++) {
      const kind = rndInt(0, 3);
      const opts = {
        firstOrderOnly: rnd() < 0.15,
        maxUses: rnd() < 0.45 ? 1 : (rnd() < 0.2 ? 2 : 0),
        eligible: items.map(() => rnd() < 0.85),
      };
      if (kind === 0) opts.tiers = [{ min: 0, pct: rndInt(10, 30) }];
      else if (kind === 1) opts.tiers = [{ min: round2(150 + rnd() * 250), pct: rndInt(15, 35) }];
      else if (kind === 2) { opts.rateModel = false; opts.fixedOff = rndInt(10, 45); opts.threshold = rndInt(0, 180); opts.tiers = [{ min: opts.threshold, pct: null }]; }
      else { opts.tiers = [{ min: 0, pct: 25 }]; opts.capAmount = rndInt(12, 35); }
      if (opts.tiers[0].pct == null) opts.pct = null;
      profiles.push(mkProf('C' + k, items, opts));
    }
    const model = baseModel(items, profiles);
    const plan = api.optimizePartition(model);
    assertPlanStrict(plan, model, api, `rand#${c}`);
    const brute = bruteForceBest(model, api);
    if (plan.exact === true) {
      exactCount++;
      if (Math.abs(plan.total - brute.cost) >= 0.005) exactBad++;
    } else {
      heuristicCount++;
    }
    if (plan.total < brute.cost - 0.02 || plan.total > brute.cost + 1.0) worseThanBrute++;
  }
  assert.strictEqual(exactBad, 0, '所有 exact=true 的 JS 结果必须与独立暴力全局最优一致');
  assert.ok(worseThanBrute === 0, '小实例上方案不应显著偏离暴力全局最优');
  console.log(`  [暴力对拍] 3 手算样例 + 50 随机小模型：exact=true ${exactCount} 例（偏差≥0.005: ${exactBad}），启发式 ${heuristicCount} 例全部接近最优，耗时 ${Date.now() - t0}ms`);
});

test('核心铁证：15 个 maxUses=1 限次码维度溢出（2^15>20000）绝不超用或折叠整单 ¥840，解出合法 ¥743.36', () => {
  const { api } = createSandbox({ bridge: async () => ({ ok: false }) });
  api.getState().currencyCode = 'CNY';
  const items = [];
  for (let i = 0; i < 12; i++) items.push(mkIt(i, 100, 100, 1, 'NOW' && { brandCode: 'NOW' }));
  const profiles = [];
  for (let p = 0; p < 15; p++) profiles.push(mkProf('ONE' + p, items, { pct: 30, maxUses: 1, threshold: 0 }));
  const model = baseModel(items, profiles);
  const t0 = Date.now();
  const plan = api.optimizePartition(model);
  const ms = Date.now() - t0;
  assertPlanStrict(plan, model, api, '15码溢出反例');
  assert.ok(plan.orders.length >= 2, `拆分单数应 >=2（实际 ${plan.orders.length}），绝不折叠成 1 单`);
  assert.ok(plan.total <= 743.36 + 0.01, `总价应 <=743.36（实际 ${plan.total}），远低于折叠价 ¥840`);
  console.log(`  [15码反例] orders=${plan.orders.length}, total=¥${plan.total.toFixed(2)}, exact=${plan.exact}, ms=${ms}`);
});

(async () => {
  const tStart = Date.now();
  for (const t of tests) {
    const s = Date.now();
    await t.fn();
    passed++;
    console.log(`PASS ${t.name} (${Date.now() - s}ms)`);
  }
  console.log(`\nAll ${passed} manual/exact tests passed in ${Date.now() - tStart}ms.`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
