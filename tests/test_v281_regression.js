// v2.8.1 线上问题与红队确认 bug 回归测试：真实脱敏 fixture + content/inject 同桥沙箱 + 协议 v3 WASM 对拍
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert');

const contentPath = process.argv[2];
const injectPath = process.argv[3];
const wasmPath = process.argv[4];
if (!contentPath || !injectPath || !wasmPath) {
  throw new Error('Usage: node tests/test_v281_regression.js extension/content.js extension/inject-main.js extension/optimizer_core.wasm');
}
const contentCode = fs.readFileSync(contentPath, 'utf8');
const injectCode = fs.readFileSync(injectPath, 'utf8');
const wasmBytes = fs.readFileSync(wasmPath);
const FIX_DIR = path.join(__dirname, 'fixtures');
const loadFixture = (name) => JSON.parse(fs.readFileSync(path.join(FIX_DIR, name), 'utf8'));

let seed = 20261227;
function rand() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
const round2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;

function makeStorage(seedObj) {
  const data = Object.assign({}, seedObj || {});
  const local = {
    get: async (keys) => {
      if (keys == null) return Object.assign({}, data);
      if (typeof keys === 'string') return data[keys] !== undefined ? { [keys]: data[keys] } : {};
      if (Array.isArray(keys)) { const out = {}; for (const k of keys) if (data[k] !== undefined) out[k] = data[k]; return out; }
      if (typeof keys === 'object') { const out = Object.assign({}, keys); for (const k of Object.keys(keys)) if (data[k] !== undefined) out[k] = data[k]; return out; }
      return {};
    },
    set: async (obj) => { for (const k of Object.keys(obj || {})) data[k] = obj[k]; },
    remove: async (keys) => { for (const k of (Array.isArray(keys) ? keys : [keys])) delete data[k]; },
  };
  return { data, local };
}

// content 与 inject 同一沙箱/同一 window 消息总线，真实走 postMessage 桥与 fetch 拦截
function createCombinedSandbox(opts = {}) {
  const origin = opts.origin || 'https://cn.iherb.com';
  const storage = opts.storage || makeStorage(opts.storageSeed || {});
  const winListeners = {};
  const win = {
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const arr = winListeners[type] || [];
      const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type, ev) { for (const fn of (winListeners[type] || []).slice()) fn(ev); },
    postMessage(msg) {
      setTimeout(() => win.dispatch('message', { data: msg, origin, source: null }), 0);
    },
  };
  const sandboxWindow = win;
  const attrs = {};
  const fakeRoot = {
    querySelector: () => null, querySelectorAll: () => [], contains: () => false,
    innerHTML: '', style: {}, getAttribute: () => null, setAttribute() {}, removeAttribute() {},
  };
  const document = {
    cookie: 'ihr-session-id1=x; aid=0123456789abcdef0123456789abcdef',
    readyState: 'complete',
    documentElement: {
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] !== undefined ? attrs[k] : null; },
      appendChild() {},
    },
    head: { appendChild() {} },
    body: null,
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => Object.assign({}, fakeRoot, { classList: { add() {}, remove() {} }, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  const apiCalls = [];
  const fetchImpl = async (url, reqOpts) => {
    const u = String(url);
    const method = (reqOpts && reqOpts.method) || 'GET';
    if (u.includes('optimizer_core.wasm')) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0), text: async () => '' };
    let body = null;
    try { body = reqOpts && reqOpts.body ? JSON.parse(reqOpts.body) : null; } catch { body = reqOpts && reqOpts.body; }
    apiCalls.push({ method, url: u, body });
    const r = opts.apiResponder ? await opts.apiResponder(method, u, body, apiCalls) : { json: {} };
    const status = r && r.status != null ? r.status : 200;
    const json = r && r.json !== undefined ? r.json : {};
    return {
      ok: status >= 200 && status < 300, status,
      text: async () => (typeof json === 'string' ? json : JSON.stringify(json)),
      arrayBuffer: async () => new TextEncoder().encode(typeof json === 'string' ? json : JSON.stringify(json)).buffer,
    };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    URLSearchParams, URL, Headers, Request, Intl, TextDecoder, TextEncoder, AbortController,
    WebAssembly, DataView, Uint8Array, ArrayBuffer, Float64Array, Math, JSON, Date, Number, String, Boolean, Object, Array, Map, Set, Promise, Error, RegExp, TypeError, Infinity, NaN, isFinite, parseFloat, parseInt,
    location: { href: origin + '/cart', origin, hostname: 'cn.iherb.com', reload() {} },
    document,
    navigator: { userAgent: 'v281-regression' },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    getComputedStyle: () => ({ textDecorationLine: '', visibility: 'visible', display: 'block' }),
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    XMLHttpRequest: class { open() {} setRequestHeader() {} send() {} },
    fetch: opts.noFetch ? undefined : fetchImpl,
    chrome: {
      runtime: {
        onMessage: { addListener() {} },
        getURL: (p) => 'chrome-extension://regression-test/' + p,
        lastError: null,
        sendMessage: (msg, cb) => {
          if (opts.sendMessageHook) {
            Promise.resolve(opts.sendMessageHook(msg)).then((r) => { if (cb) cb(r); });
            return;
          }
          if (cb) cb({ ok: false });
          return Promise.resolve({ ok: false });
        },
      },
      storage: { local: storage.local, onChanged: { addListener() {} } },
    },
  };
  sandbox.window = win;
  sandbox.globalThis = sandbox;
  // 在 window 对象自身也挂上 addEventListener/postMessage 等，供直接引用 window 的代码使用
  Object.assign(win, { window: win, self: win });
  vm.createContext(sandbox);
  // 让全局 addEventListener / postMessage（非 window. 前缀调用）同样走 win 总线
  sandbox.addEventListener = win.addEventListener;
  sandbox.removeEventListener = win.removeEventListener;
  sandbox.postMessage = win.postMessage;
  win.document = document;
  win.location = sandbox.location;
  win.chrome = sandbox.chrome;

  // window（win）与全局 sandbox 的 fetch 指向同一属性，使 inject 对 window.fetch 的补丁对裸 fetch 同样生效
  win.fetch = fetchImpl;
  Object.defineProperty(sandbox, 'fetch', {
    configurable: true,
    get() { return win.fetch; },
    set(v) { win.fetch = v; },
  });
  vm.runInContext(injectCode, sandbox, { filename: 'inject-main.js' });
  vm.runInContext(contentCode, sandbox, { filename: 'content.js' });
  const api = sandbox.__cartMaker;
  assert.ok(api, '__cartMaker 测试接口已暴露');

  function bridgeRequest(type, spec) {
    return new Promise((resolve, reject) => {
      const requestId = 't-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      const onMsg = (ev) => {
        const d = ev.data;
        if (!d || d.cart_maker !== 'response' || d.requestId !== requestId) return;
        win.removeEventListener('message', onMsg);
        if (d.error) reject(new Error(d.error)); else resolve(d.result);
      };
      win.addEventListener('message', onMsg);
      win.postMessage({ cart_maker: 'request', requestId, type, spec: spec || {} }, origin);
      setTimeout(() => { win.removeEventListener('message', onMsg); reject(new Error('bridge timeout ' + type)); }, 5000);
    });
  }
  return { sandbox, api, storage, bridgeRequest, apiCalls, win };
}

function bridgeOnlyEnv(injectSrc, fixtureOrFn, opts = {}) {
  const calls = [];
  const listeners = {};
  let lastResp = null;
  const attrs = { 'data-cart-maker-ready': '1' };
  const sb = {
    console, setTimeout, clearTimeout, URLSearchParams, Headers, Request, URL, Intl, AbortController, TextEncoder,
    location: { href: 'https://cn.iherb.com/cart', origin: 'https://cn.iherb.com', reload() {} },
    document: {
      cookie: 'ihr-session-id1=x',
      documentElement: { setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return attrs[k]; } },
      addEventListener() {},
    },
    __NEXT_DATA__: { props: { pageProps: { cartId: 'FIXTURE_CART_ID', initialState: { global: { pref: { language: 'zh-CN', country: 'CN', currency: opts.currency || 'CNY', storeId: 0, weight: '2' }, config: { cartApi: 'https://checkout3.iherb.com' } } } } } },
    XMLHttpRequest: class { open() {} setRequestHeader() {} send() {} },
    fetch: async (url, o) => {
      const method = (o && o.method) || 'GET';
      const body = o && o.body ? JSON.parse(o.body) : null;
      calls.push({ method, url: String(url), body });
      const r = typeof fixtureOrFn === 'function' ? await fixtureOrFn(method, String(url), body) : { json: fixtureOrFn };
      const status = r.status == null ? 200 : r.status;
      return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(r.json !== undefined ? r.json : {}) };
    },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    postMessage(msg) { if (msg && msg.cart_maker === 'response') lastResp = msg; },
  };
  sb.window = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(injectSrc, sb);
  async function fire(data) {
    for (const fn of (listeners.message || [])) await fn({ data });
  }
  async function request(type, spec) {
    lastResp = null;
    await fire({ cart_maker: 'request', requestId: 'r1', type, spec });
    if (lastResp && lastResp.error) throw new Error(lastResp.error);
    return lastResp ? lastResp.result : null;
  }
  async function rawRequest(type, spec) {
    lastResp = null;
    await fire({ cart_maker: 'request', requestId: 'r2', type, spec });
    return lastResp;
  }
  return { request, rawRequest, calls };
}

// 直接调用 WASM solve 取输出字节（供模拟 SW optimizeModel 回包）
function makeHostWasmRunner(wasmBuf) {
  const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBuf), {});
  const ex = inst.exports;
  return (inBytes) => {
    const ptr = ex.alloc(inBytes.length);
    let out;
    try {
      new Uint8Array(ex.memory.buffer, ptr, inBytes.length).set(inBytes);
      ex.solve(ptr, inBytes.length);
      out = new Uint8Array(ex.memory.buffer, ex.result_ptr(), ex.result_len()).slice();
    } finally { try { ex.dealloc(ptr, inBytes.length); } catch {} }
    return out;
  };
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// =====================================================================
// 1. 58903 铁证 fixture：v2/v3 compactCart 字段与保守运费/不虚报活动免邮
// =====================================================================
test('fixture 58903（DRB）v2/v3：compactCart 字段完整、默认模型活动免邮关闭且按接口实收 11.89 计运费', async () => {
  const fxV2 = loadFixture('cart-58903-drb-v2.json');
  const env = bridgeOnlyEnv(injectCode, fxV2);
  const res = await env.request('getCartState', {});
  assert.ok(res && res.ok && res.cart, 'getCartState 成功');
  const c = res.cart;
  assert.strictEqual(c.lineItems.length, 1);
  const l = c.lineItems[0];
  assert.strictEqual(String(l.productId), '58903');
  assert.strictEqual(l.brandCode, 'DRB', 'brandCode 从 productInfo.product.brandCode 回退');
  assert.strictEqual(l.selected, true);
  assert.strictEqual(l.available, true);
  assert.strictEqual(l.qual, false, '行无显式活动字段时 qual=false，不按品牌猜');
  assert.strictEqual(l.listPrice, 257.62);
  assert.strictEqual(c.freeShippingThreshold, 288);
  assert.strictEqual(c.shippingTotalDecimal, 11.89);
  assert.strictEqual(c.shippingFee, 11.89);
  assert.strictEqual(c.shippingFree, false);

  const c2 = createCombinedSandbox({ apiResponder: async () => ({ json: fxV2 }) }).api;
  const st = c2.getState();
  st.currencyCode = 'CNY';
  st.settings = { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20, brandPromoMin: 0, brandPromoManual: false, freeShippingManual: false, shippingFeeManual: false };
  const m = c2.buildModelFromProbes(c, [], st.settings);
  assert.strictEqual(m.brandPromoMin, 0, '默认 brandPromoMin=0');
  assert.strictEqual(m.freeShippingMin, 288);
  assert.strictEqual(m.shippingFee, 11.89, '未达免邮运费优先取接口实测 shippingTotalDecimal 11.89');
  const ev = c2.evaluateOrder([1], m, []);
  assert.strictEqual(ev.freeShip, false);
  assert.notStrictEqual(ev.shipBasis, 'brand');
  assert.strictEqual(ev.shipping, 11.89, '未达免邮计入 11.89 实收运费，不虚报免邮');

  // v3 结构：shipments[].lineItems、行无 selected、顶层无 currencyCode
  const fxV3 = loadFixture('cart-58903-drb-v3.json');
  const env3 = bridgeOnlyEnv(injectCode, fxV3);
  const r3 = await env3.request('getCartState', {});
  assert.ok(r3.ok && r3.cart.lineItems.length === 1, 'v3 行从 shipments 提取');
  assert.strictEqual(r3.cart.lineItems[0].selected, true, 'v3 行无 selected 字段时默认勾选 true');
  assert.strictEqual(r3.cart.currencyCode, 'CNY', 'v3 无顶层 currencyCode 时经 Pref/价格符号回退推断 CNY');
  assert.strictEqual(r3.cart.country, 'CN');
});

// =====================================================================
// 2. 活动免邮门槛小计只算确认参与行；交叉校验压制假免邮；设置改 0 即时生效
// =====================================================================
test('活动免邮门槛小计精确只算 qual=true 非特价行（数量组合逐项手算核对）', async () => {
  const { api } = createCombinedSandbox({});
  const baseSettings = { taxFreeMax: 384, freeShippingMin: 1000, shippingFee: 20, brandPromoMin: 140, brandPromoManual: true, freeShippingManual: true, shippingFeeManual: true };
  const baseCart = {
    currencyCode: 'CNY', country: 'CN', subTotal: 400, adjustedSubTotal: 400, shippingTotalDecimal: 0, shippingFree: true, freeShippingThreshold: 1000,
    lineItems: [
      { productId: 1, quantity: 2, adjustedTotal: 160, listPrice: 80, brandCode: 'CGN', qual: true, selected: true, discounts: [] },
      { productId: 2, quantity: 3, adjustedTotal: 200, listPrice: 100, brandCode: 'DRB', qual: false, selected: true, discounts: [] },
      { productId: 3, quantity: 1, adjustedTotal: 50, listPrice: 100, brandCode: 'CGN', qual: true, selected: true, discounts: [{ type: 1, amount: 50, value: 50, valueType: 0 }] },
    ],
  };
  const m = api.buildModelFromProbes(baseCart, [], baseSettings);
  assert.strictEqual(m.items.length, 3);
  assert.strictEqual(m.items[2].isSpecial, true, 'type 1 特价行识别为 isSpecial');
  for (const [qa, qb, qs] of [[1, 0, 0], [2, 0, 0], [1, 3, 1], [2, 3, 1]]) {
    const ev = api.evaluateOrder([qa, qb, qs], m, []);
    const expectReg = 80 * qa; // 只有非特价 qual 行 A 计入（B 非 qual，C 特价）
    assert.strictEqual(ev.regularBaseSubtotal, round2(expectReg), `reg_base 只算 qual 非特价 (${qa},${qb},${qs})`);
    const expectBrand = expectReg >= 140;
    assert.strictEqual(ev.shipBasis === 'brand', expectBrand, `shipBasis 品牌活动判定 (${qa},${qb},${qs})`);
  }

  // 交叉校验：即使手动开启 140 且行带 qual=true，接口基线实收运费>0 且未免邮 → 强制压制假活动免邮
  const conflictBase = {
    currencyCode: 'CNY', country: 'CN', subTotal: 200, adjustedSubTotal: 200, shippingTotalDecimal: 11.89, shippingFree: false, freeShippingThreshold: 288,
    lineItems: [{ productId: 1, quantity: 1, adjustedTotal: 200, listPrice: 200, brandCode: 'CGN', qual: true, selected: true, discounts: [] }],
  };
  const mConflict = api.buildModelFromProbes(conflictBase, [], baseSettings);
  assert.strictEqual(mConflict.brandPromoSuppressed, true, '基线实收运费 11.89 冲突触发交叉校验压制');
  assert.strictEqual(mConflict.brandPromoMin, 0);
  assert.strictEqual(mConflict.shippingFee, 11.89);
  assert.strictEqual(api.evaluateOrder([1], mConflict, []).freeShip, false);

  // brandPromoMin 改 0 即时生效（同一份行数据、settings 变化后重新建模立即关闭）
  const s2 = Object.assign({}, baseSettings, { brandPromoManual: false, brandPromoMin: 0 });
  const mZero = api.buildModelFromProbes(baseCart, [], s2);
  assert.strictEqual(mZero.brandPromoMin, 0);
  assert.strictEqual(api.evaluateOrder([2, 0, 0], mZero, []).shipBasis, 'none');

  // 未勾选/不可用行不进模型
  const mixedSel = JSON.parse(JSON.stringify(baseCart));
  mixedSel.lineItems[1].selected = false;
  mixedSel.lineItems[2].available = false;
  const mSel = api.buildModelFromProbes(mixedSel, [], s2);
  assert.strictEqual(mSel.items.length, 1, 'selected=false 与 available=false 行均被排除');
});

test('真实正/负样本 fixtures 回读运费状态一致（DRB/CGN 同品牌部分免邮部分不免，混合车免邮）', async () => {
  const checks = [
    ['cart-71026-cgn-free-v2.json', true, 0],
    ['cart-87124-drb-free-v2.json', true, 0],
    ['cart-mixed-71026-62118-free-v2.json', true, 0],
    ['cart-10930-drb-nonfree-v2.json', false, 12.7],
  ];
  for (const [file, expFree, expShip] of checks) {
    const env = bridgeOnlyEnv(injectCode, loadFixture(file));
    const r = await env.request('getCartState', {});
    assert.ok(r.ok, file + ' getCartState ok');
    assert.strictEqual(r.cart.shippingFree, expFree, file + ' shippingFree');
    assert.strictEqual(round2(r.cart.shippingTotalDecimal), expShip, file + ' shippingTotalDecimal');
    assert.strictEqual(r.cart.freeShippingThreshold, 288, file + ' 接口门槛恒为 288');
  }
});

// =====================================================================
// 3. GOLDCN 真实 fixture：orderDiscount / type 50 行折扣 / 券前门槛与缓存指纹忽略券 50
// =====================================================================
test('GOLDCN fixture：promoCode/promoCodeType 读取正确，type 50 变化不扰动指纹而 adjustedTotal 单独变化扰动', async () => {
  const fx = loadFixture('cart-58903-goldcn-applied-v2.json');
  const env = bridgeOnlyEnv(injectCode, fx);
  const r = await env.request('getCartState', {});
  assert.ok(r.ok);
  assert.strictEqual(r.cart.promoCode, 'GOLDCN');
  assert.strictEqual(r.cart.promoCodeType, 1);
  assert.ok(r.cart.promoDiscount && r.cart.promoDiscount.validApplied === true);
  assert.ok(r.cart.lineItems[0].discounts.some((d) => d.type === 50), 'compactCart 保留行内 type 50 折扣');

  const { api } = createCombinedSandbox({});
  const baseLine = { productId: 100, quantity: 2, listPrice: 120, adjustedTotal: 192, discounts: [{ type: 102, amount: 48, value: 20, valueType: 0 }], selected: true };
  const withType50 = Object.assign({}, baseLine, { adjustedTotal: 154, discounts: [...baseLine.discounts, { type: 50, amount: 38, value: 20, valueType: 0 }] });
  assert.strictEqual(api.cmCartFingerprint([baseLine]), api.cmCartFingerprint([withType50]), '券 50 不改变券前指纹');
  assert.notStrictEqual(api.cmCartFingerprint([baseLine]), api.cmCartFingerprint([Object.assign({}, baseLine, { adjustedTotal: 190 })]), '无券 50 时 adjustedTotal 变化进入指纹');
  assert.notStrictEqual(api.cmCartFingerprint([baseLine]), api.cmCartFingerprint([Object.assign({}, baseLine, { selected: false })]), 'selected 勾选变化进入指纹');
});

// =====================================================================
// 4. 协议 v3 编码 + WASM 解码对拍（含 qualUnitPrice 覆盖、v1/v2 向后兼容、坏包拒收）
// =====================================================================
test('协议 v4（向后兼容 v3）：encodeModelBinary 写版本 4 且含 v3 qualUnitPrice 尾与 v4 重量/上限尾；WASM 与 JS 结果一致', async () => {
  const { api } = createCombinedSandbox({});
  api.getState().currencyCode = 'CNY';
  const mkIt = (id, listUnit, baseUnit, qty, extra) => Object.assign({
    id: 'p' + id, pid: String(id), name: 'I' + id, qty, listUnit, baseUnit, brandCode: 'DRB', isSpecial: false, baseRule: null,
  }, extra || {});
  const items = [
    mkIt(1, 100, 90, 3, { qual: true, qualUnitPrice: 80.3333 }),
    mkIt(2, 120, 100, 2, { qual: false, brandCode: 'CGN', qualUnitPrice: 50 }), // 非 qual：qualUnitPrice 不应让其享受门槛
    mkIt(3, 90, 85, 2, { qual: true, isSpecial: true, qualUnitPrice: 10 }),     // 特价：也不计活动门槛
    mkIt(4, 110, 95, 1, { qual: true }),                                       // 无覆盖：回退 lineBase
  ];
  const model = {
    items, isCN: true, currencyCode: 'CNY', taxRate: 0.13, taxFreeMax: 384, freeShippingMin: 288, shippingFee: 12.7,
    brandPromoMin: 140, profiles: [], invalid: [], conditionals: [],
  };
  const buf = api.encodeModelBinary(model);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  assert.strictEqual(Buffer.from(buf.slice(0, 8)).toString('ascii'), 'IHOPT001');
  assert.strictEqual(dv.getUint32(8, true), 4, '协议版本号写 4');
  // v3 兼容：截去 v4 尾部 (n_items*8 + 16) 字节并将版本字节改 3，必须仍是合法 v3 且 WASM 可正常解码求解
  const v3Compat = buf.slice(0, buf.length - (items.length * 8 + 16));
  new DataView(v3Compat.buffer, v3Compat.byteOffset).setUint32(8, 3, true);
  assert.ok(buf.length >= items.length * 8, '尾部含 qualUnitPrice 区');

  // 直接 WASM 原始调用检查状态字节 + decodePlanBinary 与 JS optimizePartition 对拍
  const ex = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
  const solveRaw = (bytes) => {
    const ptr = ex.alloc(bytes.length);
    try {
      new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
      ex.solve(ptr, bytes.length);
      const st = new Uint8Array(ex.memory.buffer, ex.result_ptr(), 1)[0];
      return { status: st, out: new Uint8Array(ex.memory.buffer, ex.result_ptr(), ex.result_len()).slice() };
    } finally { try { ex.dealloc(ptr, bytes.length); } catch {} }
  };
  const w = solveRaw(buf);
  assert.strictEqual(w.status, 0, 'WASM 解码 v4 成功');
  assert.strictEqual(solveRaw(v3Compat).status, 0, 'WASM 向后兼容解码 v3 包成功');
  const dec = api.decodePlanBinary(w.out, items.length);
  const jsPlan = api.optimizePartition(model);
  const evalPlanTotal = (orders) => {
    let sum = 0;
    for (const o of orders) {
      const ev = api.evaluateOrder(o.counts, model, []);
      sum = round2(sum + ev.total);
    }
    return sum;
  };
  assert.ok(Math.abs(round2(dec.total) - evalPlanTotal(dec.orders)) < 0.02, 'WASM 订单逐单按 JS evaluateOrder 重算总价一致（qualUnitPrice 两端公式同口径）');
  assert.ok(Math.abs(round2(jsPlan.total) - round2(dec.total)) < 1.5, `WASM 与 JS 求解总价接近: wasm=${dec.total} js=${jsPlan.total}`);

  // qualUnitPrice 确实影响活动门槛：只买 1 件 item1，base=90 <140 但 qualUnitPrice=160 时 reg_base=160 >=140
  const mQp = { items: [mkIt(1, 100, 90, 2, { qual: true, qualUnitPrice: 160 })], isCN: true, currencyCode: 'CNY', taxRate: 0.13, taxFreeMax: 384, freeShippingMin: 1000, shippingFee: 12.7, brandPromoMin: 140, profiles: [], invalid: [], conditionals: [] };
  assert.strictEqual(api.evaluateOrder([1], mQp, []).shipBasis, 'brand', 'qualUnitPrice=160 覆盖门槛单价 80/90 触发活动免邮');
  assert.strictEqual(api.evaluateOrder([1], mQp, []).regularBaseSubtotal, 160);
  const decQp = api.decodePlanBinary(solveRaw(api.encodeModelBinary(mQp)).out, 1);
  for (const o of decQp.orders) {
    const evQ = api.evaluateOrder(o.counts, mQp, []);
    assert.ok(Math.abs(evQ.total - o.total) < 0.02, 'WASM 订单总价与 JS 按 qualUnitPrice 重算一致');
    assert.strictEqual(evQ.shipBasis, 'brand', 'WASM 拆单方案中单行按 qualUnitPrice=160 达活动门槛免邮');
  }

  // 尾部篡改与非法版本拒收
  const badVer = buf.slice(); new DataView(badVer.buffer).setUint32(8, 99, true);
  assert.notStrictEqual(solveRaw(badVer).status, 0, '非法版本号 99 被拒绝');
  const trunc = buf.slice(0, buf.length - 8); // 少一个 f64 尾部
  assert.notStrictEqual(solveRaw(trunc).status, 0, '截掉 v3 尾部被拒收');
});

// =====================================================================
// 5. 缓存 v3 与旧 v2 一次性隔离清理、prune 字段保留、503 判过期
// =====================================================================
test('缓存 v3：一次性清理并隔离旧 v2 键，绝不回放 v2；cmPruneProbe 保留新校准字段', async () => {
  const v2Key = 'cart_maker.probeCache.v2';
  const v3Key = 'cart_maker.probeCache.v3';
  const fakeV2 = { 'cmv2:cn:CN:CNY:deadbeef': { savedAt: Date.now(), scope: 'cn', probes: { FAKE20: { code: 'FAKE20', status: 200, ok: true, probedAt: Date.now(), applied: { validApplied: true, rawAmount: 20 }, cart: { lineItems: [] } } } } };
  const storage = makeStorage({ [v2Key]: fakeV2, [v3Key]: { keep: { savedAt: Date.now() } } });
  const { api } = createCombinedSandbox({ storage });
  assert.strictEqual(api.PROBE_CACHE_KEY, v3Key);
  assert.ok(api.cmBuildCacheKey({ scope: 'cn', country: 'CN', currencyCode: 'CNY', fingerprint: 'abc' }).startsWith('cmv3:'));
  await api.cleanupLegacyProbeCache();
  assert.strictEqual(storage.data[v2Key], undefined, '旧 v2 缓存键已被一次性删除');
  assert.strictEqual(storage.data['cart_maker.probeCache.v2.cleanedForV3'], true, '一次性清理标记已写入');
  assert.ok(storage.data[v3Key] && storage.data[v3Key].keep, 'v3 缓存键完好保留');

  // 只有 v2 有伪造缓存时，离线回放绝不读它
  const storage2 = makeStorage({ [v2Key]: fakeV2 });
  const sb2 = createCombinedSandbox({ storage: storage2, apiResponder: async () => ({ json: loadFixture('cart-58903-drb-v2.json') }) });
  sb2.api.getState().mounted = true;
  const replayed = await sb2.api.tryOfflineCacheReplay(true);
  assert.strictEqual(replayed, false, '离线回放绝不命中 v2 旧缓存');
  assert.strictEqual(storage2.data[v2Key], undefined, '回放路径触发旧 v2 键清理');

  const pr = api.cmPruneProbe({
    code: 'X20', ok: true, status: 200, probedAt: Date.now(), title: 'T', brandName: 'BN', partNumber: 'PN',
    applied: { validApplied: true, rawAmount: 20 },
    cart: { subTotal: 200, adjustedSubTotal: 180, shippingTotalDecimal: 11.89, shippingFee: 11.89, shippingFree: false, freeShippingThreshold: 288, lineItems: [{ productId: 1, quantity: 1, listPrice: 200, priceRawAmount: 200, adjustedTotal: 180, selected: false, available: true, qual: true, title: 'T', brandName: 'BN', partNumber: 'PN', discounts: [] }] },
  });
  assert.strictEqual(pr.cart.shippingTotalDecimal, 11.89);
  assert.strictEqual(pr.cart.freeShippingThreshold, 288);
  assert.strictEqual(pr.cart.shippingFree, false);
  assert.strictEqual(pr.cart.lineItems[0].selected, false);
  assert.strictEqual(pr.cart.lineItems[0].title, 'T');
  assert.strictEqual(pr.cart.lineItems[0].brandName, 'BN');
  assert.strictEqual(pr.cart.lineItems[0].partNumber, 'PN');
  assert.strictEqual(pr.title, 'T');
});

// =====================================================================
// 6. 红队解析器复现：英文固定额门槛、全角逗号多档顺序、未过门槛券不入可用 profiles
// =====================================================================
test('解析器红队复现：off orders over 门槛非 0；中文全角逗号两档/三档顺序不错配', async () => {
  const { api } = createCombinedSandbox({});
  const st = api.getState();
  const prevCur = st.currencyCode;
  const prevFx = st.optimizer.fxRates;
  try {
    st.currencyCode = 'CNY';
    st.optimizer.fxRates = { 'USD:CNY': 7 };
    assert.strictEqual(api.parseThresholdText('¥30 off orders over ¥150'), 150);
    assert.strictEqual(api.parseThresholdText('满 ¥150 减 ¥30'), 150);
    assert.strictEqual(api.parseThresholdText('满150减30'), 150);
    st.currencyCode = 'USD';
    st.optimizer.fxRates = {};
    assert.strictEqual(api.parseThresholdText('$15 off orders over $80'), 80);
    st.currencyCode = 'CNY';
    st.optimizer.fxRates = { 'USD:CNY': 7 };
    const t2 = api.parseTiersFromText('满 ¥200 享 20%，满 ¥300 享 25%', {});
    assert.deepStrictEqual(JSON.parse(JSON.stringify(t2)), [{ min: 200, pct: 20 }, { min: 300, pct: 25 }]);
    const t3 = api.parseTiersFromText('满 ¥100 享 10%，满 ¥200 享 20%，满 ¥300 享 30%', {});
    assert.deepStrictEqual(JSON.parse(JSON.stringify(t3)), [{ min: 100, pct: 10 }, { min: 200, pct: 20 }, { min: 300, pct: 30 }]);
  } finally {
    st.currencyCode = prevCur;
    st.optimizer.fxRates = prevFx;
    st.optimizer.catalogMetas = {};
  }

  // 固定额券 metaText='¥30 off orders over ¥150'：profile fixedOff=30 且 threshold=150（不能回落 0）
  const metaSt = st;
  metaSt.currencyCode = 'CNY';
  st.optimizer.catalogMetas = { FIX30CN: { title: '', desc: '¥30 off orders over ¥150', note: '' } };
  try {
    const b = { currencyCode: 'CNY', country: 'CN', subTotal: 200, adjustedSubTotal: 200, lineItems: [{ productId: 1, quantity: 2, adjustedTotal: 200, listPrice: 100, discounts: [] }] };
    const p = {
      code: 'FIX30CN', ok: true, status: 200, applied: { validApplied: true, rawAmount: 30 },
      cart: { subTotal: 200, adjustedSubTotal: 170, promoDiscount: { couponCode: 'FIX30CN', rawAmount: 30, validApplied: true }, cartDiscount: [{ discountType: 50, discountValue: 30, discountValueType: 1 }], lineItems: [{ productId: 1, quantity: 2, adjustedTotal: 170, listPrice: 100, discounts: [{ type: 50, amount: 30, value: 30, valueType: 1 }] }] },
    };
    const m = api.buildModelFromProbes(b, [p], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
    assert.strictEqual(m.profiles.length, 1);
    assert.strictEqual(m.profiles[0].fixedOff, 30);
    assert.strictEqual(m.profiles[0].threshold, 150, '英文 off orders over 门槛解析为 150 而非 0');
  } finally { st.optimizer.catalogMetas = {}; }

  // 条件码规则修正：未通过实测的券不进入 model.profiles 可用候选池（拆单不会降低门槛，品牌范围也未知）
  const condBase = { currencyCode: 'CNY', country: 'CN', subTotal: 500, adjustedSubTotal: 580, freeShippingMin: 288, lineItems: [{ productId: 1, quantity: 1, adjustedTotal: 580, listPrice: 580, discounts: [] }] };
  const pNull = { code: 'X15', ok: true, status: 200, applied: { validApplied: false, rawAmount: 0 }, cart: { subTotal: null, lineItems: [], invalidPromoCodeMessage: '再买 ¥50.00 即可解锁 15%' } };
  const mc = api.buildModelFromProbes(condBase, [pNull], { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 });
  assert.strictEqual(mc.profiles.length, 0, '未过门槛券绝不进入可用 profiles 参与拆单');
  assert.ok(mc.invalid.some((x) => x.code === 'X15'), '未过门槛券进入不可用列表');
  const evBase = api.evaluateOrder([1], mc, []);
  assert.strictEqual(evBase.pctUsed || 0, 0, '无实测可用券时订单不使用任何折扣码');
});

// =====================================================================
// 7. rewards 删除/恢复归因（红队 C3/C4/C6 + 无券态 appliedCouponCodeType=3 不误判）
// =====================================================================
test('rewards 删券归因：C3/C6 走 rewards 端点，C4 并存两类都删，无券态 3 只删 promo，普通券只删一次 promo', async () => {
  function makeCartState(od, rootType, rewardsTotal) {
    return { lineItems: [{ productId: 1, quantity: 1 }], orderDiscount: od || null, appliedCouponCodeType: rootType != null ? rootType : 3, rewardsDiscountsTotal: rewardsTotal || 0, subTotalRawAmount: 100, shippingTotalDecimal: 10, shippingMethodList: [{ isFree: false }] };
  }
  async function runRemove(st0) {
    let st = JSON.parse(JSON.stringify(st0));
    const deletes = [];
    const env = bridgeOnlyEnv(injectCode, async (method, url) => {
      if (method === 'DELETE') {
        deletes.push(url);
        if (url.includes('/rewardsDiscountCode')) { st.rewardsDiscountsTotal = 0; if (st.appliedCouponCodeType === 2) st.appliedCouponCodeType = 3; }
        if (url.includes('/promoCode')) { st.orderDiscount = null; if (st.appliedCouponCodeType === 1) st.appliedCouponCodeType = 3; }
        return { json: st };
      }
      if (method === 'GET' && url.includes('/api/Carts')) return { json: st };
      return { json: st };
    });
    const r = await env.request('removeCoupon', {});
    assert.ok(r && r.ok !== false);
    return deletes;
  }
  // C3：orderDiscount=null + appliedCouponCodeType=2
  let d = await runRemove(makeCartState(null, 2, 0));
  assert.ok(d.some((u) => u.includes('/rewardsDiscountCode')), 'C3 命中 /rewardsDiscountCode: ' + d.join(','));
  assert.ok(!d.some((u) => u.includes('/promoCode')), 'C3 不误发 /promoCode');
  // C4：普通券 orderDiscount type1 + 独立 rewardsDiscountsTotal>0 → 两个端点都删
  d = await runRemove(makeCartState({ couponCode: 'P10', couponCodeType: 1, validApplied: true, rawAmount: 10 }, 1, 5));
  assert.ok(d.some((u) => u.includes('/rewardsDiscountCode')) && d.some((u) => u.includes('/promoCode')), 'C4 并存两类均删: ' + d.join(','));
  // C6：orderDiscount=null 且类型缺省，但 rewardsDiscountsTotal>0
  d = await runRemove(makeCartState(null, undefined, 5));
  assert.ok(d.some((u) => u.includes('/rewardsDiscountCode')), 'C6 独立 rewards 字段命中 rewards 端点: ' + d.join(','));
  // 无券态：真实实测根字段 appliedCouponCodeType=3、orderDiscount=null → 只发一次 /promoCode
  d = await runRemove(makeCartState(null, 3, 0));
  assert.strictEqual(d.filter((u) => u.includes('/promoCode')).length, 1, '普通无券态只发一次 /promoCode: ' + d.join(','));
  assert.ok(!d.some((u) => u.includes('/rewardsDiscountCode')), '无券态 3 不误删 rewards 端点');
  // 普通券 type 1：只删 promo
  d = await runRemove(makeCartState({ couponCode: 'P10', couponCodeType: 1, validApplied: true, rawAmount: 10 }, 1, 0));
  assert.strictEqual(d.length, 1);
  assert.ok(d[0].includes('/promoCode'));
});

test('applyCoupon 携带 codeType 与 rewards 回灌兼容；非法 codeType 被 validateSpec 拒绝且零网络请求', async () => {
  let postedBody = null;
  let curCart = { lineItems: [{ productId: 1, quantity: 1 }], orderDiscount: null, appliedCouponCodeType: 3 };
  const env = bridgeOnlyEnv(injectCode, async (method, url, body) => {
    if (method === 'POST' && url.includes('/applyCoupon')) {
      postedBody = body;
      curCart = { lineItems: [{ productId: 1, quantity: 1 }], orderDiscount: null, appliedCouponCodeType: 2 };
      return { json: curCart };
    }
    if (method === 'GET' && url.includes('/api/Carts')) return { json: curCart };
    return { json: curCart };
  });
  const r = await env.request('applyCoupon', { code: 'rwd123', codeType: 2 });
  assert.ok(postedBody && postedBody.couponCode === 'RWD123' && postedBody.couponCodeType === 2, 'applyCoupon body 带 codeType=2: ' + JSON.stringify(postedBody));
  assert.ok(r.applied && r.applied.validApplied === true, 'type 2 无 orderDiscount 但 appliedCouponCodeType=2 时判为已应用（不触发误重试）');

  const before = env.calls.length;
  const raw = await env.rawRequest('applyCoupon', { code: 'RWD123', codeType: 9 });
  assert.ok(raw && raw.error && /类型/.test(raw.error), '非法 codeType=9 返回校验错误');
  assert.strictEqual(env.calls.length, before, '非法 codeType 不发出任何网络请求');
});

// =====================================================================
// 8. 原码恢复类型透传 + 跨标签页 marker 二次核验（BUG-03 + UI BUG-07）
// =====================================================================
test('pending marker 存取 originalCodeType，恢复透传 codeType；marker 被其它标签页刷新后旧恢复拒绝执行', async () => {
  const fxBase = loadFixture('cart-58903-drb-v2.json');
  const sb = createCombinedSandbox({ apiResponder: async (method, url) => {
    if (method === 'POST' && url.includes('/applyCoupon')) {
      const b = arguments;
      return { json: Object.assign({}, fxBase, { orderDiscount: null, appliedCouponCodeType: 2 }) };
    }
    return { json: fxBase };
  } });
  const { api, storage, apiCalls } = sb;
  await api.writePendingMarker('RWD123', 'owner-x', 2);
  const stored = storage.data['cart_maker.pendingCoupon.v1'];
  assert.strictEqual(stored.originalCodeType, 2, 'marker 持久化 originalCodeType=2');

  // TOCTOU：传入旧 marker（updatedAt=T），storage 已被其它标签页刷新成 T+10000 → 拒绝且 0 请求
  const oldMarker = { owner: 'owner-old', originalCode: 'RWD123', originalCodeType: 2, updatedAt: Date.now() - 50000 };
  storage.data['cart_maker.pendingCoupon.v1'] = { owner: 'owner-other', originalCode: 'NEWCODE', originalCodeType: 1, updatedAt: Date.now() };
  const callsBefore = apiCalls.length;
  const okOld = await api.recoverPendingMarker(oldMarker);
  assert.strictEqual(okOld, false, '过期/已被接管的 marker 不执行恢复');
  assert.strictEqual(apiCalls.length, callsBefore, '被拒恢复不发出 applyCoupon/removeCoupon 网络请求');

  // 正常路径：存储与入参一致 → applyCoupon 携带 codeType=2
  const goodMarker = { owner: 'owner-x', originalCode: 'RWD123', originalCodeType: 2, updatedAt: Date.now() };
  storage.data['cart_maker.pendingCoupon.v1'] = goodMarker;
  const okGood = await api.recoverPendingMarker(goodMarker);
  assert.strictEqual(okGood, true, '正常 marker 恢复成功');
  const applyPost = apiCalls.find((c) => c.method === 'POST' && c.url.includes('/applyCoupon'));
  assert.ok(applyPost && applyPost.body && applyPost.body.couponCode === 'RWD123' && applyPost.body.couponCodeType === 2, '恢复请求 POST body 含 couponCodeType=2: ' + JSON.stringify(applyPost && applyPost.body));
});

// =====================================================================
// 9. 候选含当前原码（source:'current'）与设置迁移清理旧默认 140
// =====================================================================
test('collectCandidateCodes 收当前车 promoCode 且标 source=current；loadSettings 清掉 v2.8.0 默认 140 但保留手动设置', async () => {
  const sb = createCombinedSandbox({});
  const st = sb.api.getState();
  st.currencyCode = 'CNY';
  st.customCodes = ['MY10'];
  st.optimizer.catalogMetas = {};
  const cands = sb.api.collectCandidateCodes([{ promoCode: 'CUR50', lineItems: [] }]);
  const cur = cands.find((c) => c.code === 'CUR50');
  assert.ok(cur && cur.source === 'current', '当前车原码作为候选并标 source=current');

  // v2.8.0 默认 140 未标手动 → 清为 0
  sb.storage.data['cart_maker.settings.v4'] = { CNY: { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20, brandPromoMin: 140 } };
  await sb.api.loadSettings();
  assert.strictEqual(st.settings.brandPromoMin, 0, '未显式手动设置的旧 140 被清回 0');
  assert.strictEqual(st.settings.brandPromoManual, false);

  // 用户显式手动 140（brandPromoManual=true）→ 保留
  sb.storage.data['cart_maker.settings.v4'] = { CNY: { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20, brandPromoMin: 140, brandPromoManual: true } };
  await sb.api.loadSettings();
  assert.strictEqual(st.settings.brandPromoMin, 140, '显式手动设置的活动门槛保留');
});

// =====================================================================
// 10. recomputeOptimization 乱序完成竞态（BUG-01）：旧序号完成后不得覆盖新 model 留下混搭
// =====================================================================
test('recomputeOptimization 序号守卫：慢速旧请求晚于新请求返回时，opt.model 与 opt.plan 同属最新序号', async () => {
  const wasmRun = makeHostWasmRunner(wasmBytes);
  const pendingDelays = [140, 15]; // 第 1 次求解慢（140ms），第 2 次快（15ms），确保第 1 次后完成
  let callIdx = 0;
  const sb = createCombinedSandbox({
    sendMessageHook: (msg) => new Promise((resolve) => {
      if (!msg || msg.type !== 'optimizeModel') { resolve({ ok: false }); return; }
      const inBytes = new Uint8Array(Buffer.from(msg.binary, 'base64'));
      const outBytes = wasmRun(inBytes);
      const myCall = callIdx++;
      const delay = pendingDelays[myCall] != null ? pendingDelays[myCall] : 5;
      setTimeout(() => resolve({ ok: true, binary: Buffer.from(outBytes).toString('base64') }), delay);
    }),
  });
  const { api } = sb;
  const opt = api.getState().optimizer;
  const base1 = { currencyCode: 'CNY', country: 'CN', subTotal: 100, adjustedSubTotal: 100, shippingTotalDecimal: 20, shippingFree: false, lineItems: [{ productId: 1, quantity: 1, adjustedTotal: 100, listPrice: 100, discounts: [] }] };
  const base2 = { currencyCode: 'CNY', country: 'CN', subTotal: 300, adjustedSubTotal: 300, shippingTotalDecimal: 20, shippingFree: false, lineItems: [{ productId: 1, quantity: 2, adjustedTotal: 200, listPrice: 100, discounts: [] }, { productId: 2, quantity: 1, adjustedTotal: 100, listPrice: 100, discounts: [] }] };
  opt.baseline = base1;
  opt.probes = [];
  const p1 = api.recomputeOptimization();
  await new Promise((r) => setTimeout(r, 15));
  opt.baseline = base2;
  opt.probes = [];
  const p2 = api.recomputeOptimization();
  await Promise.all([p1, p2]);

  assert.strictEqual(opt.model.items.length, 2, '最终 opt.model 应对应第 2 次（最新）输入的 2 个商品，不能被第 1 次慢求解覆盖成 1 个');
  assert.ok(opt.plan && Array.isArray(opt.plan.orders), 'opt.plan 非空');
  for (const o of opt.plan.orders) {
    assert.strictEqual(o.counts.length, opt.model.items.length, 'opt.plan 每单 counts 长度与 opt.model.items 一致（无 model/plan 混搭）');
  }
});

test('R3 税项口径：基线已计税状态与接口数值免税门槛感知、缓存剪枝保留 duty', () => {
  const { api } = createCombinedSandbox({});
  api.getState().currencyCode = 'CNY';
  const fx = loadFixture('cart-58903-drb-v2.json');
  const m0 = api.buildModelFromProbes(fx, [], { taxFreeMax: 384, taxFreeManual: true });
  assert.strictEqual(m0.baselineTaxed, false, '58903 真实基线 rawAmount=0 未计税');
  assert.strictEqual(m0.taxFreeMax, 384);

  const taxedBase = Object.assign({}, fx, { duty: { content: '¥30.00', rawAmount: 30, discountAmount: 0 }, taxFreeThreshold: 400 });
  const m1 = api.buildModelFromProbes(taxedBase, [], { taxFreeMax: 384 });
  assert.strictEqual(m1.baselineTaxed, true, 'duty.rawAmount=30 标记基线已计税');
  assert.strictEqual(m1.taxFreeMax, 400, '未手动锁定免税额时优先接口数值门槛 400');
  assert.strictEqual(m1.taxFreeSource, 'api-observed');
  const m2 = api.buildModelFromProbes(taxedBase, [], { taxFreeMax: 384, taxFreeManual: true });
  assert.strictEqual(m2.taxFreeMax, 384, '手动设置优先于接口门槛');

  const pruned = api.cmPruneBaseCart(taxedBase);
  assert.strictEqual(pruned.duty.rawAmount, 30);
  assert.strictEqual(pruned.taxFreeThreshold, 400);
});

(async () => {
  let passed = 0;
  const failures = [];
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('PASS ' + t.name);
    } catch (e) {
      failures.push({ name: t.name, err: e });
      console.log('FAIL ' + t.name + ': ' + (e && e.message ? e.message : String(e)));
    }
  }
  console.log(`\n${passed} passed, ${failures.length} failed (total ${tests.length})`);
  process.exit(failures.length ? 1 : 0);
})();
