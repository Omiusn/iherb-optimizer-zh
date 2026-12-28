// v2.8.3 优惠码与拆单深度审计回归测试
// 覆盖三类线上痛点：
// 1) 假可用/虚报优惠：特价被换贴成 type 50 导致零实减行被标 eligible、od.rawAmount 虚报、零收益券绿标、固定减门槛未知外推、券助免邮模型失真
// 2) 真可用被误杀：「仅限新客/仅限 App/only valid on orders over」被当成「仅限其它国家」跳过、分档低门槛被整单小计替代、od.message 字段名错配
// 3) 拆单/应用后更差或丢券：超重超承运商上限拆分不可下单、兜底退化成 1 件碎单、整单比拆单更优却返回拆单、应用拆分未验证 validApplied/实付即落盘不回滚
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert');

const contentPath = path.resolve(process.argv[2] || path.join(__dirname, '../extension/content.js'));
const injectPath = path.resolve(process.argv[3] || path.join(__dirname, '../extension/inject-main.js'));
const wasmPath = path.resolve(process.argv[4] || path.join(__dirname, '../extension/optimizer_core.wasm'));
const contentCode = fs.readFileSync(contentPath, 'utf8');
const injectCode = fs.readFileSync(injectPath, 'utf8');
const wasmBytes = fs.readFileSync(wasmPath);

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const loadFx = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

function createContentEnv(storageData, opts) {
  const store = storageData || {};
  const bridgeOpts = opts || {};
  const msgListeners = [];
  const sandbox = {
    console, setTimeout, clearTimeout,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    chrome: {
      runtime: { onMessage: { addListener() {} }, sendMessage: async () => null },
      storage: {
        local: {
          get: async (keys) => {
            if (!keys) return Object.assign({}, store);
            if (typeof keys === 'string') return store[keys] !== undefined ? { [keys]: store[keys] } : {};
            const out = {};
            for (const k of keys) if (store[k] !== undefined) out[k] = store[k];
            return out;
          },
          set: async (obj) => { Object.assign(store, obj); },
          remove: async (keys) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) delete store[k];
          },
        },
      },
    },
    document: {
      cookie: '', querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
      documentElement: { setAttribute() {}, getAttribute: (k) => (k === 'data-cart-maker-ready' ? '1' : null) },
    },
    location: { href: 'https://checkout3.iherb.com/cart', origin: 'https://checkout3.iherb.com', reload() {} },
    getComputedStyle: () => ({ textDecorationLine: '', visibility: 'visible', display: 'block' }),
    URLSearchParams, Intl, TextEncoder, TextDecoder, AbortController, Headers, Request,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const addL = (type, fn) => { if (type === 'message') msgListeners.push(fn); };
  sandbox.addEventListener = addL;
  sandbox.window.addEventListener = addL;
  const rmL = (type, fn) => { const idx = msgListeners.indexOf(fn); if (idx >= 0) msgListeners.splice(idx, 1); };
  sandbox.removeEventListener = rmL;
  sandbox.window.removeEventListener = rmL;
  sandbox.fetch = async () => ({ ok: false, status: 503, text: async () => 'offline' });
  vm.createContext(sandbox);
  vm.runInContext(contentCode, sandbox);
  const innerGlobal = vm.runInContext('globalThis', sandbox);
  sandbox.postMessage = (data) => {
    setTimeout(() => {
      for (const fn of msgListeners.slice()) {
        try { fn({ data, source: innerGlobal, origin: 'https://checkout3.iherb.com' }); } catch {}
      }
    }, 0);
  };
  sandbox.window.postMessage = sandbox.postMessage;
  if (typeof bridgeOpts.bridge === 'function') {
    msgListeners.push((ev) => {
      const d = ev && ev.data;
      if (!d || d.cart_maker !== 'request') return;
      Promise.resolve()
        .then(() => bridgeOpts.bridge(d.type, d.spec || {}))
        .then((result) => sandbox.postMessage({ cart_maker: 'response', requestId: d.requestId, result }))
        .catch((err) => sandbox.postMessage({ cart_maker: 'response', requestId: d.requestId, error: String(err && err.message || err) }));
    });
  }
  const api = sandbox.__cartMaker;
  api.getState().currencyCode = 'CNY';
  api.getState().optimizer.fxRates = {};
  api.getState().currencySymbol = '¥';
  return { api, state: api.getState(), store, sandbox };
}

function makeInjectEnv(responder) {
  const calls = [];
  let lastResponse = null;
  const listeners = {};
  class FakeXHR {}
  FakeXHR.prototype.open = function () {};
  FakeXHR.prototype.setRequestHeader = function () {};
  FakeXHR.prototype.send = function () {};
  const sandbox = {
    console, setTimeout, clearTimeout, URLSearchParams, Headers, Request, URL, Intl, AbortController,
    location: { href: 'https://checkout3.iherb.com/cart', origin: 'https://checkout3.iherb.com', reload() {} },
    document: {
      cookie: 'ih-exp-user-id=exp-v283',
      documentElement: { setAttribute() {}, getAttribute() { return '1'; } },
      addEventListener() {},
    },
    XMLHttpRequest: FakeXHR,
    __NEXT_DATA__: {
      props: {
        pageProps: {
          cartId: 'cart-fixture-placeholder',
          initialState: {
            global: {
              pref: { language: 'zh-CN', country: 'CN', currency: 'CNY', storeId: 0, weight: '2' },
            },
          },
        },
      },
    },
    fetch: async (url, opts) => {
      const method = (opts && opts.method) || 'GET';
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.push({ method, url: String(url), body });
      const r = await responder(method, String(url), body, calls);
      const status = r.status == null ? 200 : r.status;
      const json = r.json !== undefined ? r.json : {};
      return { ok: status >= 200 && status < 300, status, text: async () => (typeof json === 'string' ? json : JSON.stringify(json)) };
    },
    addEventListener(type, fn) { listeners[type] = fn; },
    postMessage(msg) { if (msg && msg.cart_maker === 'response') lastResponse = msg; },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(injectCode, sandbox);
  async function request(type, spec, origin) {
    lastResponse = null;
    const data = { cart_maker: 'request', requestId: 'req-' + Math.random().toString(36).slice(2), type, spec: spec || {} };
    const originArg = origin === undefined ? 'https://checkout3.iherb.com' : origin;
    await listeners.message({ data, origin: originArg });
    assert.ok(lastResponse, 'expected bridge response for ' + type);
    if (lastResponse.error) throw new Error(lastResponse.error);
    return lastResponse.result;
  }
  return { sandbox, calls, request };
}

async function compactViaBridge(rawCart) {
  const env = makeInjectEnv(async (method) => {
    if (method === 'GET') return { json: rawCart };
    return { json: rawCart };
  });
  const res = await env.request('getCartState', {});
  assert.ok(res && res.ok && res.cart, 'getCartState 桥接成功');
  return res.cart;
}

// 状态化 mock 购物车：模拟「移出到稍后购买 / 改数量 / 加回购物车 / 应用与删除优惠码」后由接口真实计算的响应
function makeStatefulApplyEnv(opts) {
  const options = opts || {};
  const origLines = options.lines || { 101: 2, 102: 2 };
  const unitList = { 101: 150, 102: 100 };
  const state = {
    lines: Object.assign({}, origLines),
    saved: {},
    coupon: options.initialCoupon === undefined ? { code: 'ORIG10', pct: 0.10, valid: true } : options.initialCoupon,
    shipFreeOverride: null,
  };
  const couponTable = Object.assign({
    ORIG10: { code: 'ORIG10', pct: 0.10, valid: true },
    GOOD25: { code: 'GOOD25', pct: 0.25, valid: true },
    BADCODE: { code: 'BADCODE', pct: 0.25, valid: false },
    PARTIAL: { code: 'PARTIAL', pct: 0.10, valid: true, shipFree: false },
  }, options.couponTable || {});
  const savedDeletes = [];
  let applyCalls = 0;

  function cartJson() {
    const items = [];
    let grossList = 0;
    let adjSub = 0;
    let discSum = 0;
    for (const pid of Object.keys(state.lines).map(Number).sort((a, b) => a - b)) {
      const q = state.lines[pid];
      if (!q || q <= 0) continue;
      const listLine = q * (unitList[pid] || 100);
      const useCoupon = state.coupon && state.coupon.valid;
      const lineDisc = useCoupon ? round2(listLine * state.coupon.pct) : 0;
      const lineAdj = round2(listLine - lineDisc);
      grossList += listLine;
      adjSub += lineAdj;
      discSum += lineDisc;
      items.push({
        productId: Number(pid),
        quantity: q,
        selected: true,
        isAvailable: true,
        displayName: 'MockItem' + pid,
        brandCode: 'TEST',
        listPriceRawAmount: unitList[pid] || 100,
        priceRawAmount: unitList[pid] || 100,
        adjustedTotalRawAmount: lineAdj,
        lineItemDiscount: lineDisc > 0 ? [{ discountType: 50, discountValue: state.coupon.pct * 100, discountValueType: 0, amount: lineDisc, discountedQuantity: q }] : [],
      });
    }
    const shipFree = state.shipFreeOverride != null ? state.shipFreeOverride : !!(state.coupon && state.coupon.shipFree);
    const shipAmt = shipFree ? 0 : 20;
    const od = state.coupon ? {
      couponCode: state.coupon.code,
      couponCodeType: 1,
      rawAmount: state.coupon.valid ? round2(discSum) : 0,
      validApplied: !!state.coupon.valid,
      appliedToProductsCount: state.coupon.valid ? items.length : 0,
      discountMessage: state.coupon.valid ? '优惠码已使用' : '',
    } : null;
    return {
      currencyCode: 'CNY',
      languageCode: 'zh-CN',
      subTotalRawAmount: round2(grossList),
      adjustedSubTotalRawAmount: round2(adjSub),
      orderTotalAmount: round2(adjSub + shipAmt),
      shippingTotalDecimal: shipAmt,
      freeShippingLocalCurrencyThreshold: 288,
      proceedToCheckout: true,
      promoCode: state.coupon && state.coupon.valid ? state.coupon.code : null,
      appliedCouponCodeType: state.coupon && state.coupon.valid ? 1 : 3,
      orderDiscount: od,
      cartDiscount: state.coupon && state.coupon.valid ? [{ discountType: 50, discountValue: state.coupon.pct * 100, discountValueType: 0 }] : [],
      shippingMethodList: [{ isSelected: true, isFree: shipFree, availableStatus: 0, shippingCost: { rawAmount: shipAmt } }],
      lineItems: items,
    };
  }

  const env = makeInjectEnv(async (method, url, body) => {
    if (method === 'GET') return { json: cartJson() };
    if (method === 'PUT' && url.includes('/lineitem')) {
      if (options.failPutOnce && options.failPutOnce.remaining > 0) {
        options.failPutOnce.remaining--;
        return { status: 500, json: { message: 'mock put failure' } };
      }
      const pid = Number(body.productId);
      state.lines[pid] = Number(body.quantity);
      return { json: cartJson() };
    }
    if (method === 'POST' && url.includes('/api/Carts/v1/savedForLater/products')) {
      for (const pid of body.productIds || []) {
        state.saved[pid] = state.lines[pid] || 0;
      }
      return { json: { ok: true } };
    }
    if (method === 'DELETE' && url.includes('/lineitems/products')) {
      const pids = (body.lineItems || []).map((x) => Number(typeof x === 'object' ? x.productId : x));
      for (const pid of pids) delete state.lines[pid];
      return { json: cartJson() };
    }
    if (method === 'POST' && url.includes('/lineItems/savedForLater')) {
      for (const pid of body.productIds || []) {
        const restored = state.saved[pid] != null ? state.saved[pid] : (origLines[pid] || 1);
        state.lines[pid] = (state.lines[pid] || 0) + restored;
        delete state.saved[pid];
      }
      return { json: cartJson() };
    }
    if (method === 'DELETE' && url.includes('/savedForLater/products')) {
      savedDeletes.push(body);
      return { json: { ok: true } };
    }
    if (method === 'POST' && url.includes('/catalog/lineItems')) {
      for (const li of body.lineItems || []) {
        const pid = Number(li.productId);
        state.lines[pid] = (state.lines[pid] || 0) + Number(li.quantity || 0);
      }
      return { json: cartJson() };
    }
    if (method === 'POST' && url.includes('/applyCoupon')) {
      applyCalls++;
      if (options.onApplyCustom) {
        const custom = options.onApplyCustom(body.couponCode, state, applyCalls);
        if (custom) {
          if (custom.stateMut) custom.stateMut(state);
          return { status: custom.status || 200, json: custom.json || cartJson() };
        }
      }
      const entry = couponTable[String(body.couponCode || '').toUpperCase()] || { code: body.couponCode, pct: 0.2, valid: false };
      state.coupon = Object.assign({}, entry);
      return { json: cartJson() };
    }
    if (method === 'DELETE' && url.includes('/promoCode')) {
      state.coupon = null;
      return { json: cartJson() };
    }
    return { json: cartJson() };
  });
  return { env, state, savedDeletes, origLines };
}

function findQty(cart, pid) {
  let q = 0;
  for (const l of (cart && cart.lineItems) || []) if (String(l.productId) === String(pid)) q += Number(l.quantity) || 0;
  return q;
}

function runRawWasm(api, wasmB, model) {
  const ex = new WebAssembly.Instance(new WebAssembly.Module(wasmB), {}).exports;
  const input = api.encodeModelBinary(model);
  const ptr = ex.alloc(input.length);
  try {
    new Uint8Array(ex.memory.buffer, ptr, input.length).set(input);
    ex.solve(ptr, input.length);
    const outPtr = ex.result_ptr();
    const outLen = ex.result_len();
    const st = new Uint8Array(ex.memory.buffer, outPtr, 1)[0];
    assert.strictEqual(st, 0, 'WASM solve status=0');
    return api.decodePlanBinary(new Uint8Array(ex.memory.buffer, outPtr, outLen).slice(), model.items.length);
  } finally { try { ex.dealloc(ptr, input.length); } catch {} }
}

// 独立暴力枚举（子集商品分配 + 全局优惠码次数约束，仅用于小模型对拍）
function bruteBestTotal(api, model) {
  const items = model.items;
  const q = items.map((it) => it.qty);
  const profs = model.profiles || [];
  // 递归把所有单位商品分配到至多 m 单（Bell 数剪枝：非空规范递增首现标记）
  const m = items.length;
  const unitSlots = [];
  for (let g = 0; g < m; g++) for (let k = 0; k < q[g]; k++) unitSlots.push(g);
  const nU = unitSlots.length;
  let best = Infinity;
  const assign = new Array(nU).fill(0);
  function countVectors() {
    const maxOrd = Math.max.apply(null, assign) + 1;
    const v = new Array(maxOrd).fill(0);
    for (let u = 0; u < nU; u++) v[assign[u]]++;
    return v;
  }
  function evalPart(parts) {
    let sum = 0;
    for (const counts of parts) {
      let bestO = Infinity;
      for (let pi = -1; pi < profs.length; pi++) {
        const p = pi >= 0 ? profs[pi] : null;
        const ev = api.evaluateOrder(counts, model, p ? [p] : []);
        if (ev.feasible === false) continue;
        // 单码在每个 profile 内部已受 maxUses 约束：多代码在订单集合层面的配额单独核验
        if (ev.total < bestO) bestO = ev.total;
      }
      if (!Number.isFinite(bestO)) return Infinity;
      sum = round2(sum + bestO);
    }
    return sum;
  }
  // 精确多码配额：暴力遍历「每单的候选 (profIdx) 组合」会很大；改为对每个非空划分使用全局 mcmf 可行近似 -> 为严格独立验证，直接枚举「划分+每单用码组合（仅对无 cap 冲突或 maxUses=0/1 的小码集）」
  function recAssign(u, maxUsedOrd) {
    if (u === nU) {
      const k = maxUsedOrd + 1;
      // 枚举每单选哪个 profile（含 -1 不用码），检查 maxUses>0 配额不被超用
      const cnt = new Array(profs.length).fill(0);
      const sel = new Array(k).fill(-1);
      const partsCounts = [];
      for (let o = 0; o < k; o++) {
        const c = new Array(m).fill(0);
        for (let uu = 0; uu < nU; uu++) if (assign[uu] === o) c[unitSlots[uu]]++;
        partsCounts.push(c);
      }
      function pickProf(oIdx) {
        if (oIdx === k) {
          let tot = 0;
          for (let o = 0; o < k; o++) {
            const p = sel[o] >= 0 ? profs[sel[o]] : null;
            const ev = api.evaluateOrder(partsCounts[o], model, p ? [p] : []);
            if (ev.feasible === false) return;
            tot = round2(tot + ev.total);
          }
          if (tot < best) best = tot;
          return;
        }
        for (let pi = -1; pi < profs.length; pi++) {
          if (pi >= 0) {
            const mu = Number(profs[pi].maxUses) || 0;
            const fo = !!profs[pi].firstOrderOnly;
            if ((mu > 0 && cnt[pi] + 1 > mu) || (fo && cnt[pi] + 1 > 1)) continue;
            cnt[pi]++;
          }
          sel[oIdx] = pi;
          pickProf(oIdx + 1);
          if (pi >= 0) cnt[pi]--;
        }
      }
      if (k <= 6 && profs.length <= 3) pickProf(0);
      else best = Math.min(best, evalPart(partsCounts));
      return;
    }
    for (let ord = 0; ord <= Math.min(maxUsedOrd + 1, 5); ord++) {
      assign[u] = ord;
      recAssign(u + 1, Math.max(maxUsedOrd, ord));
    }
  }
  recAssign(0, -1);
  return best;
}

const settings = { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 };
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ---------- 1. 真可用被误杀：地区限制过滤过宽 ----------
test('地区限制过滤：「仅限新客/仅限 App/only on orders over」不跳过实测，明确非中国国家才跳过', () => {
  const { api } = createContentEnv();
  const notRegion = [
    { desc: '仅限新用户使用' },
    { desc: '仅限 App 下单' },
    { desc: '仅限部分商品参加' },
    { desc: 'Only valid on orders over $50' },
    { desc: 'Only for new customers' },
    { desc: 'Valid only on selected items' },
    { desc: 'Новым клиентам только' },
  ];
  for (const m of notRegion) {
    assert.strictEqual(api.isRegionRestrictedForCN(m), false, '不应误判地区限制跳过实测: ' + m.desc);
  }
  const isRegion = [
    { desc: 'US only' },
    { desc: 'Only available in United States' },
    { desc: '仅限美国' },
    { desc: 'Только для США' },
    { desc: 'Valid only for UK customers' },
  ];
  for (const m of isRegion) {
    assert.strictEqual(api.isRegionRestrictedForCN(m), true, '明确非中国地区限制应识别: ' + m.desc);
  }
  assert.strictEqual(api.isRegionRestrictedForCN({ desc: '仅限美国，但中国大陆也可使用' }), false, '含中国可用的保护优先生效');
});

// ---------- 2. 假可用：纯特价换贴 type 50，商品零实减，却按 od.rawAmount 虚报 ----------
test('纯 25% 特价车用 25% 券：商品零额外减免不虚报 -40.17，券的真实免邮收益准确建模（接口真值 106.64）', async () => {
  const { api } = createContentEnv();
  const base = await compactViaBridge(loadFx('v283-pure-special-base.json'));
  const afterRaw = loadFx('v283-pure-special-after-yr26end.json');
  const after = await compactViaBridge(afterRaw);
  assert.strictEqual(base.adjustedSubTotal, 120.5, '基线商品小计 120.50');
  assert.strictEqual(after.adjustedSubTotal, 120.5, '用券后商品小计仍 120.50（商品一分未减）');
  assert.strictEqual(Number(afterRaw.orderTotalAmount), 106.64, '接口真实实付 106.64（省了 34.68 运费）');
  const probe = {
    code: 'YR26END', ok: true, status: 200, probedAt: Date.now(),
    applied: { code: 'YR26END', validApplied: true, rawAmount: after.promoDiscount.rawAmount, couponCodeType: 1 },
    cart: after,
  };
  const m = api.buildModelFromProbes(base, [probe], settings);
  const prof = m.profiles.find((p) => p.code === 'YR26END');
  assert.ok(prof, '该券有真实免邮收益应保留在可用列表（不进 invalid）');
  assert.ok(Array.from(prof.eligible).every((v) => v === false), '纯特价行真实增量为 0，eligible 必须全 false，实际=' + JSON.stringify(prof.eligible));
  assert.ok(Number(prof.totalDiscount || 0) <= 0.01, `券的商品增量减免 totalDiscount 不得虚报 40.17，实际 ${prof.totalDiscount}`);
  const ev = api.evaluateOrder(m.items.map((it) => it.qty), m, [prof]);
  assert.ok(Math.abs(ev.total - 106.64) < 0.05, `含券整单实付模型总额应等于接口 106.64，实际 ${ev.total}（gross=${ev.gross}, shipping=${ev.shipping}, freeShip=${ev.freeShip}）`);
});

test('券 validApplied=true 且 od.rawAmount>0，但商品与运费相对无券车都未减少：归入 invalid 不给绿标', async () => {
  const { api } = createContentEnv();
  const base = await compactViaBridge(loadFx('v283-pure-special-base.json'));
  const after = await compactViaBridge(loadFx('v283-pure-special-after-yr26end.json'));
  // 构造：运费也没减（与基线同为 34.68），只保留 type 50 换贴折扣的 validApplied/rawAmount>0 假象
  after.shippingTotalDecimal = base.shippingTotalDecimal;
  after.shippingFree = false;
  after.shippingMethodFree = false;
  const probe = {
    code: 'YR26END', ok: true, status: 200, probedAt: Date.now(),
    applied: { code: 'YR26END', validApplied: true, rawAmount: 40.17, couponCodeType: 1 },
    cart: after,
  };
  const m = api.buildModelFromProbes(base, [probe], settings);
  assert.strictEqual(m.profiles.length, 0, '零真实收益的伪生效券不得进可用 profile');
  assert.ok((m.invalid || []).some((x) => x.code === 'YR26END' && /实|无额外|未减少|重叠/.test(x.reason || '')), '应进入 invalid 并写明无实际收益原因: ' + JSON.stringify(m.invalid));
});

// ---------- 3. 非 25% 折扣叠加：min(base, list*pct) 精确行公式 + 真实增量 eligible/totalDiscount ----------
test('非 25% 特价混合车加 25% 券：仅 32041 从 33.70 降到 28.36（增量 5.34），40% 特价行不虚标不抬价', async () => {
  const { api } = createContentEnv();
  const base = await compactViaBridge(loadFx('v283-non25-base.json'));
  const after = await compactViaBridge(loadFx('v283-non25-after-yr26end.json'));
  assert.strictEqual(base.adjustedSubTotal, 136.59);
  assert.strictEqual(after.adjustedSubTotal, 131.25, '接口券后商品小计 131.25');
  const probe = {
    code: 'YR26END', ok: true, status: 200, probedAt: Date.now(),
    applied: { code: 'YR26END', validApplied: true, rawAmount: after.promoDiscount.rawAmount, couponCodeType: 1 },
    cart: after,
  };
  assert.strictEqual(after.promoDiscount.rawAmount, 9.45, '接口 od.rawAmount 虚报 9.45 用作对照');
  const m = api.buildModelFromProbes(base, [probe], settings);
  const prof = m.profiles.find((p) => p.code === 'YR26END');
  assert.ok(prof, 'YR26END 有真实商品减免 5.34 应可用');
  assert.deepStrictEqual(Array.from(prof.eligible), [true, false, false, false], '只有 32041 真实降价，40% 特价行不能标 eligible');
  assert.ok(Math.abs(Number(prof.totalDiscount) - 5.34) < 0.011, `绿标减免金额应为真实增量 5.34 而非账面 9.45，实际 ${prof.totalDiscount}`);
  assert.strictEqual(prof.rateModel, true);
  assert.strictEqual(prof.discountBase, 'list', '券按 list 原价折扣给出 28.36（比基线 33.70 更低）');
  const evFull = api.evaluateOrder([1, 1, 1, 1], m, [prof]);
  assert.ok(Math.abs(evFull.gross - 131.25) < 0.02, `整单券后商品小计模型值应为 131.25，实际 ${evFull.gross}`);
  const evSpecialOnly = api.evaluateOrder([0, 1, 0, 0], m, [prof]);
  assert.ok(Math.abs(evSpecialOnly.gross - 34.20) < 0.011, `40% 特价品单独子单绝不可被券抬价到 list*0.75=42.75，应保持 34.20，实际 ${evSpecialOnly.gross}`);
});

// ---------- 4. od.discountMessage 字段名修复 + 分档门槛按当前档匹配 ----------
test('档位门槛：读取 od.discountMessage/promoProgressBar 提示，当前档门槛不超过实测小计且不写无依据的 min:0', () => {
  const { api } = createContentEnv();
  api.getState().optimizer.catalogMetas = {};
  const baseCart = {
    currencyCode: 'CNY', country: 'CN', subTotal: 348.01, adjustedSubTotal: 348.01,
    lineItems: [
      { productId: 1, quantity: 2, adjustedTotal: 240, listPrice: 120, discounts: [] },
      { productId: 2, quantity: 1, adjustedTotal: 108.01, listPrice: 108.01, discounts: [] },
    ],
  };
  // 真实 25SFQ4 提示风格：当前 15% 已生效，下一档「只差 ¥54.66 享 25%」（348.01+54.66=402.67）
  const probe = {
    code: '25SFQ4', ok: true, status: 200, probedAt: Date.now(),
    applied: { code: '25SFQ4', validApplied: true, rawAmount: 52.2, couponCodeType: 1 },
    cart: {
      subTotal: 348.01, adjustedSubTotal: 295.81, currencyCode: 'CNY',
      promoDiscount: { couponCode: '25SFQ4', rawAmount: 52.2, validApplied: true, discountMessage: '15% 优惠，可节省 <b>¥28.10</b> ！只差 <b>¥54.66</b> 即享 25.0% 优惠！' },
      promoProgressBar: { code: '25SFQ4', message: '只差 <b>¥54.66</b> 即可使用折扣码 25SFQ4 立享 25.0% 优惠', tooltip: '' },
      cartDiscount: [{ discountType: 50, discountValue: 15, discountValueType: 0, discountMessage: '15%' }],
      lineItems: [
        { productId: 1, quantity: 2, adjustedTotal: 204, listPrice: 120, discounts: [{ type: 50, amount: 36, value: 15, valueType: 0 }] },
        { productId: 2, quantity: 1, adjustedTotal: 91.81, listPrice: 108.01, discounts: [{ type: 50, amount: 16.2, value: 15, valueType: 0 }] },
      ],
    },
  };
  const m = api.buildModelFromProbes(baseCart, [probe], settings);
  assert.strictEqual(m.profiles.length, 1);
  const tiers = m.profiles[0].tiers;
  assert.ok(tiers.some((t) => Number(t.pct) === 15 && Number(t.min) > 0 && Number(t.min) <= 348.02), '15% 当前档门槛必须 >0 且不超过实测小计 348.01: ' + JSON.stringify(tiers));
  assert.ok(tiers.some((t) => Number(t.pct) === 25 && Math.abs(Number(t.min) - 402.67) < 0.05), '下一档 25% 的 402.67 门槛应保留: ' + JSON.stringify(tiers));

  // 无门槛文本证据时不得把未配对 collapse 产生的 min:0 当成无门槛外推到小单
  api.getState().optimizer.catalogMetas = { UNCLEAR20: { title: '', desc: '20% off selected items (special offer)', note: '' } };
  const probe2 = Object.assign({}, probe, {
    code: 'UNCLEAR20',
    applied: { code: 'UNCLEAR20', validApplied: true, rawAmount: 69.6, couponCodeType: 1 },
    cart: Object.assign({}, probe.cart, {
      promoDiscount: { couponCode: 'UNCLEAR20', rawAmount: 69.6, validApplied: true, discountMessage: '20% off' },
      promoProgressBar: null,
      cartDiscount: [{ discountType: 50, discountValue: 20, discountValueType: 0, discountMessage: '20%' }],
      adjustedSubTotal: 278.41,
      lineItems: [
        { productId: 1, quantity: 2, adjustedTotal: 192, listPrice: 120, discounts: [{ type: 50, amount: 48, value: 20, valueType: 0 }] },
        { productId: 2, quantity: 1, adjustedTotal: 86.41, listPrice: 108.01, discounts: [{ type: 50, amount: 21.6, value: 20, valueType: 0 }] },
      ],
    }),
  });
  const m2 = api.buildModelFromProbes(baseCart, [probe2], settings);
  assert.strictEqual(m2.profiles.length, 1);
  assert.ok(m2.profiles[0].tiers.every((t) => Number(t.min) > 0), '无明确无门槛文案时 tiers 不得含 min:0 外推: ' + JSON.stringify(m2.profiles[0].tiers));
});

// ---------- 5. 固定减券门槛未知时不外推到小拆单 ----------
test('固定减券：门槛未知时回退为实测可用小计而非 0（小拆单不乱减 ¥50），已知文本门槛保持 560 不回退', () => {
  const { api } = createContentEnv();
  api.getState().optimizer.catalogMetas = { FIXNOMIN: { title: '', desc: '优惠券立减50元', note: '' } };
  const baseCart = {
    currencyCode: 'CNY', subTotal: 300, adjustedSubTotal: 300,
    lineItems: [
      { productId: 1, quantity: 1, adjustedTotal: 200, listPrice: 200, discounts: [] },
      { productId: 2, quantity: 1, adjustedTotal: 100, listPrice: 100, discounts: [] },
    ],
  };
  const pFix = {
    code: 'FIXNOMIN', ok: true, status: 200, probedAt: Date.now(),
    applied: { code: 'FIXNOMIN', validApplied: true, rawAmount: 50, couponCodeType: 1 },
    cart: {
      subTotal: 300, adjustedSubTotal: 250, currencyCode: 'CNY',
      promoDiscount: { couponCode: 'FIXNOMIN', rawAmount: 50, validApplied: true },
      cartDiscount: [{ discountType: 50, discountValue: 50, discountValueType: 1 }],
      lineItems: [
        { productId: 1, quantity: 1, adjustedTotal: 166.67, listPrice: 200, discounts: [{ type: 50, amount: 33.33, value: 50, valueType: 1 }] },
        { productId: 2, quantity: 1, adjustedTotal: 83.33, listPrice: 100, discounts: [{ type: 50, amount: 16.67, value: 50, valueType: 1 }] },
      ],
    },
  };
  const m = api.buildModelFromProbes(baseCart, [pFix], settings);
  assert.strictEqual(m.profiles.length, 1);
  const pf = m.profiles[0];
  assert.strictEqual(pf.rateModel, false);
  assert.ok(Number(pf.threshold) >= 290, `固定减未知门槛不得为 0，应回退实测小计 ~300，实际 threshold=${pf.threshold}`);
  const evSmall = api.evaluateOrder([0, 1], m, [pf]); // 仅 ¥100 小单
  assert.ok(Math.abs(evSmall.gross - 100) < 0.02, `¥100 小拆单不应直接减 ¥50，实际 gross=${evSmall.gross}`);
  const evFull = api.evaluateOrder([1, 1], m, [pf]); // ¥300 整单
  assert.ok(Math.abs(evFull.gross - 250) < 0.02, `¥300 整单仍应正常减 ¥50 得 250，实际 gross=${evFull.gross}`);
});

// ---------- 6. 重量/金额上限与配送不可用识别（真实 9.94kg 超重车 fixture） ----------
test('超重超承运金额上限车：shippingTotalDecimal=0 不误判免邮；解析 9.07kg/¥1758.86 上限；拆单每包均不超限', async () => {
  const { api } = createContentEnv();
  const rawW = loadFx('v283-overweight-cart.json');
  const wc = await compactViaBridge(rawW);
  assert.strictEqual(wc.shippingFree, false, '配送方式不可用（unavailNotes 非空）不得判为免邮');
  assert.strictEqual(wc.shippingUnavailable, true, 'compactCart 应导出 shippingUnavailable=true');
  assert.ok(Number(wc.weightKg) > 9.9, '导出总重 weightKg');
  const it0 = (wc.lineItems || []).find((l) => Number(l.productId) === 76479);
  assert.ok(it0 && Math.abs(Number(it0.unitWeightKg) - 2.35) < 0.001, '行导出 unitWeightKg=2.35，实际=' + (it0 && it0.unitWeightKg));
  const m = api.buildModelFromProbes(wc, [], settings);
  assert.ok(Math.abs(Number(m.shipMaxWeightKg) - 9.07) < 0.05, `应解析出承运重量上限 9.07kg，实际 ${m.shipMaxWeightKg}`);
  assert.ok(Math.abs(Number(m.shipMaxAmount) - 1758.86) < 1, `应优先解析接口 unavailNotes 金额上限 1758.86，实际 ${m.shipMaxAmount}`);
  assert.ok(m.shippingFee > 0, '超重不可配送的 0 运费不能当成免邮样本写进模型运费');

  // 纯 JS 求解：每个拆单都满足重量与金额上限（即具备正常配送与结算资格）
  const jsPlan = api.optimizePartition(m);
  assert.ok(jsPlan && Array.isArray(jsPlan.orders) && jsPlan.orders.length >= 2, '9.94kg/¥3503 超上限整单不可发，必须拆成多包');
  for (const o of jsPlan.orders) {
    assert.ok(Number(o.weightKg) > 0 && Number(o.weightKg) <= Number(m.shipMaxWeightKg) + 1e-6, `子单重量 ${o.weightKg} 超出上限 ${m.shipMaxWeightKg}`);
    assert.ok(Number(o.baseSubtotal) <= Number(m.shipMaxAmount) + 0.02, `子单券前小计 ${o.baseSubtotal} 超出金额上限 ${m.shipMaxAmount}`);
    assert.notStrictEqual(o.shipLimitOk, false);
  }

  // WASM 内核同一模型拆出的包裹同样不超限且与 JS 评估总价一致
  const wDec = runRawWasm(api, wasmBytes, m);
  assert.ok(wDec.orders.length >= 2);
  for (const wo of wDec.orders) {
    const ev = api.evaluateOrder(wo.counts, m, []);
    assert.ok(ev.shipLimitOk !== false, 'WASM 求解不能产出超承运重量/金额上限的订单');
    assert.ok(Math.abs(ev.total - wo.total) < 0.02, `WASM 子单总额 ${wo.total} 与 JS 重算 ${ev.total} 一致`);
  }
});

// ---------- 7. 券助免邮 codeFreeShip 与 min 行价保护，WASM/JS 与暴力最优对拍 ----------
test('券助免邮 codeFreeShip + 随机新字段（unitWeightKg / shipMaxWeightKg / shipMaxAmount）：WASM、JS 与暴力最优一致', () => {
  const { api } = createContentEnv();
  // 定向：低于 288 免邮门槛的子单，含券且达券门槛时触发券助免邮；无 eligible 商品子单不触发
  const model = {
    items: [
      { id: 'a', pid: '1', name: 'A', qty: 2, listUnit: 100, baseUnit: 100, brandCode: 'X', isSpecial: false, baseRule: null, unitWeightKg: 1.0 },
      { id: 'b', pid: '2', name: 'B', qty: 2, listUnit: 60, baseUnit: 60, brandCode: 'Y', isSpecial: false, baseRule: null, unitWeightKg: 0.5 },
    ],
    isCN: true, currencyCode: 'CNY', taxRate: 0.13, taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20, brandPromoMin: 0,
    shipMaxWeightKg: 0, shipMaxAmount: 0,
    profiles: [{
      code: 'FS10', rateModel: true, discountBase: 'base', tiers: [{ min: 150, pct: 10 }], appliedPct: 10,
      eligible: [true, false], unitPrice: [90, 60], threshold: 150, maxUses: 0, firstOrderOnly: false,
      fixedOff: 0, capAmount: 0, codeFreeShip: true,
    }],
    invalid: [], conditionals: [],
  };
  const evSingle = api.evaluateOrder([1, 1], model, [model.profiles[0]]);
  assert.strictEqual(evSingle.freeShip, true, '达到券门槛的子单使用 codeFreeShip 券应免邮');
  assert.strictEqual(evSingle.shipBasis, 'code');
  const mCap = Object.assign({}, model, { shipMaxWeightKg: 2.0, shipMaxAmount: 150, profiles: [] });
  const evOverW = api.evaluateOrder([2, 1], mCap, []); // A 2kg + B 0.5kg = 2.5kg > 2.0kg 上限（券前 260 > 150 也超金额上限）
  assert.strictEqual(evOverW.feasible, false, '超过单包承运重量/金额上限的子单必须判为不可行（feasible=false）');
  assert.strictEqual(evOverW.shipLimitOk, false, 'evaluateOrder 应透出 shipLimitOk=false 字段');

  let seed = 202612283 >>> 0;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let iter = 0; iter < 36; iter++) {
    const mCnt = 2 + Math.floor(rnd() * 2);
    const items = [];
    for (let g = 0; g < mCnt; g++) {
      const listUnit = round2(15 + rnd() * 50);
      const baseUnit = round2(listUnit * (0.65 + rnd() * 0.35));
      items.push({
        id: 'g' + g, pid: String(900 + g), name: 'I' + g, qty: 1 + Math.floor(rnd() * 2),
        listUnit, baseUnit, brandCode: 'B' + g, isSpecial: false,
        baseRule: baseUnit < listUnit ? { kind: 'linear', steps: [{ pct: round2((1 - baseUnit / listUnit) * 100) }] } : null,
        unitWeightKg: rnd() < 0.2 ? 0 : round2(0.3 + rnd() * 2.0),
      });
    }
    const pCnt = 1 + Math.floor(rnd() * 2);
    const profiles = [];
    for (let p = 0; p < pCnt; p++) {
      const pct = 10 + Math.floor(rnd() * 3) * 5;
      const th = round2(40 + rnd() * 120);
      profiles.push({
        code: 'P' + p, rateModel: true, discountBase: rnd() < 0.5 ? 'base' : 'list',
        tiers: [{ min: th, pct }], appliedPct: pct,
        eligible: items.map(() => rnd() < 0.65),
        unitPrice: items.map((it) => round2(Math.min(it.baseUnit, it.listUnit * (1 - pct / 100)))),
        threshold: th, maxUses: rnd() < 0.5 ? 0 : 1, firstOrderOnly: false, fixedOff: 0, capAmount: 0,
        codeFreeShip: rnd() < 0.4,
      });
    }
    const rm = {
      items, isCN: true, currencyCode: 'CNY', taxRate: 0.13, taxFreeMax: 384,
      freeShippingMin: 100 + round2(rnd() * 100), shippingFee: 15 + round2(rnd() * 10), brandPromoMin: 0,
      shipMaxWeightKg: rnd() < 0.6 ? round2(2.5 + rnd() * 3) : 0,
      shipMaxAmount: rnd() < 0.5 ? round2(100 + rnd() * 160) : 0,
      profiles, invalid: [], conditionals: [],
    };
    const wDec = runRawWasm(api, wasmBytes, rm);
    let wSum = 0;
    for (const wo of wDec.orders) {
      const p = wo.profileIndex >= 0 ? rm.profiles[wo.profileIndex] : null;
      const ev = api.evaluateOrder(wo.counts, rm, p ? [p] : []);
      assert.ok(ev.shipLimitOk !== false, `iter ${iter} WASM 产出超限子单`);
      assert.ok(Math.abs(round2(ev.total) - wo.total) < 0.011, `iter ${iter} WASM 单总额 ${wo.total} != JS ${ev.total}`);
      wSum = round2(wSum + wo.total);
    }
    assert.ok(Math.abs(wSum - wDec.total) < 0.011, `iter ${iter} WASM 计划总额 ${wDec.total} 与子单和 ${wSum} 一致`);

    const jsPlan = api.optimizePartition(rm);
    assert.ok(Math.abs(round2(jsPlan.total) - wDec.total) < 0.011, `iter ${iter} JS optimizePartition=${jsPlan.total} 与 WASM=${wDec.total} 不一致`);
    // 小模型暴力全局最优核验（总单位 <=6 且 profile<=3 时精确枚举）
    const totUnits = items.reduce((s, it) => s + it.qty, 0);
    if (totUnits <= 6) {
      const bf = bruteBestTotal(api, rm);
      assert.ok(Math.abs(round2(bf) - round2(jsPlan.total)) < 0.011, `iter ${iter} JS 启发式 ${jsPlan.total} != 暴力最优 ${bf}（Wasm ${wDec.total}）`);
    }
  }
});

// ---------- 8. 整单更优不硬拆 + 拆单总价绝不高于整单最优 ----------
test('方案保底：整单用券已最优时不硬拆；任何情况下拆单方案总价不高于整单最优', () => {
  const { api } = createContentEnv();
  const mkItem = (id, listU, baseU, qty) => ({ id: 'p' + id, pid: String(id), name: 'I' + id, qty, listUnit: listU, baseUnit: baseU, brandCode: 'X', isSpecial: false, baseRule: null });
  // 场景 A：无券且整单已免邮，拆单只会增加运费 -> 必须返回 1 单整单
  const mA = {
    items: [mkItem(1, 160, 160, 1), mkItem(2, 170, 170, 1)],
    isCN: true, currencyCode: 'CNY', taxRate: 0.13, taxFreeMax: 384, freeShippingMin: 288, shippingFee: 25, brandPromoMin: 0,
    profiles: [], invalid: [], conditionals: [],
  };
  const pA = api.optimizePartition(mA);
  assert.strictEqual(pA.orders.length, 1, '整单免邮已最省时不得拆成两单收两份运费，orders=' + pA.orders.length);
  assert.ok(Math.abs(pA.total - pA.single.total) < 0.011);

  // 场景 B：拆单最优不超整单，且返回值契约包含 single / planNotWorseThanSingle
  const mB = {
    items: [mkItem(1, 200, 200, 2), mkItem(2, 180, 180, 2)],
    isCN: true, currencyCode: 'CNY', taxRate: 0.13, taxFreeMax: 384, freeShippingMin: 288, shippingFee: 25, brandPromoMin: 0,
    profiles: [{
      code: 'BIG30', rateModel: true, discountBase: 'base', tiers: [{ min: 500, pct: 30 }], appliedPct: 30,
      eligible: [true, true], unitPrice: [140, 126], threshold: 500, maxUses: 0, firstOrderOnly: false, fixedOff: 0, capAmount: 0,
    }],
    invalid: [], conditionals: [],
  };
  const pB = api.optimizePartition(mB);
  assert.ok(pB.orders.length >= 1);
  assert.ok(pB.total <= pB.single.total + 0.011, `拆单总价 ${pB.total} 不得高于整单 ${pB.single.total}`);
  assert.ok(Array.isArray(pB.lineProposals) || pB.planNotWorseThanSingle !== false, '整单保底回退标记不破坏向后兼容');
});

// ---------- 9. 恢复优惠码严格核验 validApplied ----------
test('recoverPendingMarker：applyCoupon 返回 ok 但 validApplied=false 时不判成功、不清 marker', async () => {
  const PKEY = 'cart_maker.pendingCoupon.v1';
  const store1 = {};
  const marker1 = { originalCode: 'ORIG10', originalCodeType: 1, owner: 'owner-test-1', updatedAt: Date.now() - 1000 };
  store1[PKEY] = marker1;
  const { api: api1 } = createContentEnv(store1, {
    bridge: async (type) => {
      if (type === 'applyCoupon') return { ok: true, status: 200, applied: { code: 'ORIG10', validApplied: false, rawAmount: 0 }, cart: { promoCode: 'ORIG10', promoDiscount: { validApplied: false } } };
      if (type === 'getCartState') return { ok: true, cart: { promoCode: null, appliedCouponCodeType: 3, promoDiscount: null, lineItems: [] } };
      return { ok: true, cart: { lineItems: [] } };
    },
  });
  const r1 = await api1.recoverPendingMarker(marker1);
  assert.strictEqual(r1, false, '券未真实生效（validApplied=false）时自动恢复不得返回 true');
  assert.ok(store1[PKEY] && store1[PKEY].originalCode === 'ORIG10', '恢复未成功时不得清除 pending marker');

  const store2 = {};
  const marker2 = { originalCode: 'ORIG10', originalCodeType: 1, owner: 'owner-test-2', updatedAt: Date.now() - 1000 };
  store2[PKEY] = marker2;
  const { api: api2 } = createContentEnv(store2, {
    bridge: async (type) => {
      if (type === 'applyCoupon') return { ok: true, status: 200, applied: { code: 'ORIG10', validApplied: true, rawAmount: 50 }, cart: { promoCode: 'ORIG10', promoDiscount: { couponCode: 'ORIG10', validApplied: true, rawAmount: 50 } } };
      if (type === 'getCartState') return { ok: true, cart: { promoCode: 'ORIG10', appliedCouponCodeType: 1, promoDiscount: { couponCode: 'ORIG10', validApplied: true, rawAmount: 50 }, lineItems: [] } };
      return { ok: true, cart: { lineItems: [] } };
    },
  });
  const r2 = await api2.recoverPendingMarker(marker2);
  assert.strictEqual(r2, true, '券真实恢复成功时应返回 true');
  assert.strictEqual(store2[PKEY], undefined, '恢复成功后应清除 pending marker');
});

// ---------- 10. applySpec 快照-验证-回滚事务（真实 inject-main.js 桥接） ----------
test('apply 事务 A：券接口返回 200 但 validApplied=false，自动回滚数量与原码 ORIG10（不删稍后购买）', async () => {
  const h = makeStatefulApplyEnv({});
  const origTotal = 475 + 20 - 25; // qty: 101*2=300, 102*2=200 -> 500 gross, ORIG10 10% -> 50 off -> 450 adjSub + 20 ship = 470
  const res = await h.env.request('apply', {
    items: [
      { productId: 101, quantity: 0, currentQty: 2 },
      { productId: 102, quantity: 1, currentQty: 2 },
    ],
    code: 'BADCODE',
    expectedTotal: 240,
  });
  assert.strictEqual(res.ok, false, '券未生效时 apply 必须返回 ok:false');
  assert.strictEqual(res.rolledBack, true, '券未生效时 apply 必须标记 rolledBack=true');
  assert.strictEqual(res.rolledBackOk, true, `回滚应完整成功，rollbackErrors=${JSON.stringify(res.rollbackErrors || [])}, errors=${JSON.stringify(res.errors || [])}`);
  const afterCart = res.cart;
  assert.strictEqual(findQty(afterCart, 101), 2, '商品 101 数量必须恢复为 2');
  assert.strictEqual(findQty(afterCart, 102), 2, '商品 102 数量必须恢复为 2');
  assert.ok(afterCart.promoDiscount && afterCart.promoDiscount.couponCode === 'ORIG10' && afterCart.promoDiscount.validApplied === true,
    '原优惠码 ORIG10 必须恢复且 validApplied=true，实际=' + JSON.stringify(afterCart.promoDiscount));
  assert.strictEqual(round2(Number(afterCart.cartTotal)), round2(470), `原实付 470 必须恢复，实际 ${afterCart.cartTotal} (expected orig ${origTotal})`);
  assert.strictEqual(h.savedDeletes.length, 0, '回滚全过程绝不调用 DELETE /savedForLater/products 删用户稍后购买');
});

test('apply 事务 B：券虽生效但真实实付显著超出 expectedTotal 时自动回滚，不留给用户买单', async () => {
  // GOOD25 25% 让 2*150+1*100=400 减到 300 + 20 = 320；传 expectedTotal=200 模拟模型严重低估
  const h = makeStatefulApplyEnv({});
  const res = await h.env.request('apply', {
    items: [
      { productId: 101, quantity: 2, currentQty: 2 },
      { productId: 102, quantity: 1, currentQty: 2 },
    ],
    code: 'GOOD25',
    expectedTotal: 200,
  });
  assert.strictEqual(res.ok, false, '实付远超 expectedTotal 不得返回 ok:true');
  assert.strictEqual(res.rolledBack, true);
  assert.strictEqual(res.rolledBackOk, true, `rollbackErrors=${JSON.stringify(res.rollbackErrors || [])}`);
  assert.strictEqual(findQty(res.cart, 101), 2);
  assert.strictEqual(findQty(res.cart, 102), 2, '多拆出的 1 件商品必须补回车里');
  assert.ok(res.cart.promoDiscount && res.cart.promoDiscount.couponCode === 'ORIG10', '原码 ORIG10 恢复');
  assert.strictEqual(round2(Number(res.cart.cartTotal)), 470);
  assert.strictEqual(h.savedDeletes.length, 0);
});

test('apply 事务 C：原本无券车券失败后回滚到「无券+原数量」，不会残留失败券码', async () => {
  const h = makeStatefulApplyEnv({ initialCoupon: null }); // 原本无券：4 件商品 gross 500 + ship 20 = 520
  const res = await h.env.request('apply', {
    items: [
      { productId: 101, quantity: 1, currentQty: 2 },
      { productId: 102, quantity: 2, currentQty: 2 },
    ],
    code: 'BADCODE',
    expectedTotal: 380,
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.rolledBack, true);
  assert.strictEqual(res.rolledBackOk, true, `rollbackErrors=${JSON.stringify(res.rollbackErrors || [])}`);
  assert.strictEqual(findQty(res.cart, 101), 2);
  assert.strictEqual(findQty(res.cart, 102), 2);
  assert.ok(!res.cart.promoDiscount || res.cart.promoDiscount.validApplied !== true, '原车无券，回滚后不应残留生效券: ' + JSON.stringify(res.cart.promoDiscount));
  assert.strictEqual(round2(Number(res.cart.cartTotal)), 520, `回滚后应恢复无券实付 520，实际 ${res.cart.cartTotal}`);
  assert.strictEqual(h.savedDeletes.length, 0);
});

test('apply 事务 D：正常达标且券生效的方案不回滚（不误杀好方案）', async () => {
  const h = makeStatefulApplyEnv({});
  // 101*1=150, 102*1=100 -> gross 250, GOOD25 25% 减 62.5 -> 187.5 adjSub；ship=20 -> 207.5
  const res = await h.env.request('apply', {
    items: [
      { productId: 101, quantity: 1, currentQty: 2 },
      { productId: 102, quantity: 1, currentQty: 2 },
    ],
    code: 'GOOD25',
    expectedTotal: 208, // 预测 208，接口 207.5，差 0.5 在 2% 容差内
  });
  assert.strictEqual(res.ok, true, `正常方案不应回滚，errors=${JSON.stringify(res.errors || [])}, rolledBack=${res.rolledBack}`);
  assert.notStrictEqual(res.rolledBack, true);
  assert.strictEqual(findQty(res.cart, 101), 1);
  assert.strictEqual(findQty(res.cart, 102), 1);
  assert.ok(res.cart.promoDiscount && res.cart.promoDiscount.couponCode === 'GOOD25' && res.cart.promoDiscount.validApplied);
  assert.strictEqual(h.savedDeletes.length, 0);
});

test('GOLDCN 短差门槛以 cart.subTotal 原价合计为基数（348.01 + 151.99 = 500）', async () => {
  const { api } = createContentEnv();
  const shortRaw = loadFx('v283-goldcn-shortfall.json');
  const c = await compactViaBridge(shortRaw);
  assert.strictEqual(c.subTotal, 348.01, 'compactCart subTotal 取 subTotalRawAmount 348.01');
  assert.ok(Math.abs(Number(c.promoDiscount.eligibleSubtotal) - 348.01) < 0.01, 'compactCart 透出 od.eligibleSubtotal 数值 348.01');
  const msg = c.promoDiscount.discountMessage || c.invalidPromoCodeMessage || '';
  const sf = api.parseShortfallThreshold(msg, c.subTotal);
  assert.ok(sf != null && Math.abs(Number(sf) - 500.0) < 0.05, `短差门槛应为 348.01+151.99=500，实际 ${sf}（msg=${msg}）`);
  const m = api.buildModelFromProbes(c, [probeShort(c)], settings);
  assert.strictEqual(m.profiles.length, 0);
  assert.ok((m.invalid || []).some((x) => x.code === 'GOLDCN'));
});

function probeShort(c) {
  return { code: 'GOLDCN', ok: true, status: 200, probedAt: Date.now(), applied: { code: 'GOLDCN', validApplied: false, rawAmount: 0 }, cart: c };
}

(async () => {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('PASS ' + t.name);
    } catch (e) {
      console.error('FAIL ' + t.name + '\n  ' + (e && e.message ? e.message : String(e)));
      process.exitCode = 1;
    }
  }
  console.log(`SUMMARY v283 audit: ${passed}/${tests.length} passed`);
  process.exit(process.exitCode || 0);
})();
