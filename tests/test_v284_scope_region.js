// v2.8.4 国区/全区范围隔离、多语地区过滤、缓存白名单裁剪与 partial/scope 状态同步回归测试
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const contentPath = path.resolve(process.argv[2] || path.join(__dirname, '../extension/content.js'));
const manifestPath = path.resolve(__dirname, '../extension/manifest.json');
const contentCode = fs.readFileSync(contentPath, 'utf8');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function makeLine(productId, qty, listPrice, adjustedTotal, extra = {}) {
  return Object.assign({
    productId, quantity: qty, listPrice,
    adjustedTotal: adjustedTotal != null ? adjustedTotal : listPrice * qty,
    brandCode: 'NOW', title: 'Item' + productId,
    discounts: adjustedTotal != null && adjustedTotal < listPrice * qty ? [{ type: 50, amount: listPrice * qty - adjustedTotal }] : [],
    unitWeightKg: 0.2,
  }, extra);
}
function makeBaseCart(opts = {}) {
  const lines = opts.lineItems || [makeLine(101, 2, 100, 200), makeLine(102, 1, 150, 150)];
  return {
    country: 'CN', currencyCode: 'CNY',
    subTotal: lines.reduce((s, l) => s + l.listPrice * l.quantity, 0),
    adjustedSubTotal: lines.reduce((s, l) => s + l.adjustedTotal, 0),
    promoCode: opts.promoCode || null,
    promoCodeType: opts.promoCode ? 1 : null,
    shippingFree: false, shippingMethodFree: false, shippingTotal: 20,
    weightKg: 0.6,
    lineItems: lines,
    autoPromoCode: opts.autoPromoCode || null,
    promoProgressBar: opts.promoProgressBar || null,
  };
}
function makeProbe(code, opts = {}) {
  const base = opts.baseCart || makeBaseCart();
  const discount = opts.discount != null ? opts.discount : 20;
  const valid = opts.valid !== false;
  const cart = {
    country: 'CN', currencyCode: 'CNY',
    subTotal: base.subTotal,
    adjustedSubTotal: base.adjustedSubTotal - (valid ? discount : 0),
    promoCode: code, promoCodeType: 1,
    shippingFree: false, shippingMethodFree: false, shippingTotal: 20,
    weightKg: 0.6,
    lineItems: base.lineItems.map((l, i) => Object.assign({}, l, {
      adjustedTotal: i === 0 && valid ? l.adjustedTotal - discount : l.adjustedTotal,
      discounts: i === 0 && valid ? (l.discounts || []).concat([{ type: 50, amount: discount }]) : (l.discounts || []),
    })),
  };
  return {
    code, ok: true, status: 200, probedAt: opts.probedAt || Date.now(),
    applied: { validApplied: valid, rawAmount: valid ? discount : 0, message: valid ? '' : '优惠码不适用' },
    reason: valid ? '' : '优惠码不适用', cart,
  };
}

function createEnv(opts = {}) {
  const store = opts.storage || {};
  const runtimeListeners = [];
  const winListeners = [];
  let cart = opts.cart || makeBaseCart({ promoCode: opts.initialCode || null });
  const applyLog = [];
  const bridge = opts.bridge;

  const sandbox = {
    console: { log() {}, info() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, Uint8Array, Int16Array, Float64Array, Int32Array, DataView, ArrayBuffer,
    TextDecoder, TextEncoder, WebAssembly, URLSearchParams, URL, Headers, Request,
    Intl, AbortController, Event, CustomEvent, DOMParser: opts.DOMParser || class {},
    Date, Math, JSON, Number, String, Boolean, Object, Array, Map, Set, WeakMap,
    Error, RegExp, TypeError, Infinity, NaN, isFinite, parseFloat, parseInt,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { userAgent: 'node-v284-test', language: 'zh-CN' },
    location: { href: 'https://checkout2.iherb.com/cart', origin: 'https://checkout2.iherb.com', hostname: 'checkout2.iherb.com', pathname: '/cart', reload() {} },
    document: {
      cookie: '', readyState: 'complete',
      documentElement: { getAttribute: (k) => (k === 'data-cart-maker-ready' ? '1' : null), setAttribute() {}, style: {} },
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {}, addEventListener() {} }),
      head: { appendChild() {} }, body: { appendChild() {} },
    },
    getComputedStyle: () => ({ textDecorationLine: '', visibility: 'visible', display: 'block' }),
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    XMLHttpRequest: class { open() {} setRequestHeader() {} send() {} },
    chrome: {
      runtime: {
        onMessage: { addListener(fn) { runtimeListeners.push(fn); }, removeListener() {} },
        sendMessage(msg, cb) {
          const r = msg && msg.type === 'optimizeModel' ? { ok: false } : { ok: false, status: 0, text: '' };
          if (typeof cb === 'function') { cb(r); return undefined; }
          return Promise.resolve(r);
        },
        getURL: (p) => 'chrome-extension://v284-test/' + p,
        lastError: null,
      },
      storage: {
        local: {
          get(key) {
            const keys = typeof key === 'string' ? [key] : Array.isArray(key) ? key : Object.keys(store);
            const out = {};
            for (const k of keys) if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = JSON.parse(JSON.stringify(store[k]));
            return Promise.resolve(out);
          },
          set(obj) { for (const [k, v] of Object.entries(obj || {})) store[k] = JSON.parse(JSON.stringify(v)); return Promise.resolve(); },
          remove(key) { for (const k of (Array.isArray(key) ? key : [key])) delete store[k]; return Promise.resolve(); },
        },
        onChanged: { addListener() {} },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const on = (type, fn) => { if (type === 'message') winListeners.push(fn); };
  const off = (type, fn) => { if (type !== 'message') return; const i = winListeners.indexOf(fn); if (i >= 0) winListeners.splice(i, 1); };
  sandbox.addEventListener = on;
  sandbox.removeEventListener = off;
  sandbox.window.addEventListener = on;
  sandbox.window.removeEventListener = off;
  sandbox.postMessage = (msg) => {
    if (!msg || msg.cart_maker !== 'request') return;
    setTimeout(async () => {
      let result = { ok: false };
      try {
        if (bridge) {
          result = await bridge(msg.type, msg.spec || {});
        } else if (msg.type === 'getCartState') {
          result = { ok: true, cart: JSON.parse(JSON.stringify(cart)) };
        } else if (msg.type === 'removeCoupon') {
          cart = Object.assign({}, cart, { promoCode: null, promoCodeType: null });
          result = { ok: true, cart: JSON.parse(JSON.stringify(cart)) };
        } else if (msg.type === 'applyCoupon') {
          applyLog.push(msg.spec.code);
          const valid = opts.validCodes && opts.validCodes.includes(msg.spec.code);
          cart = makeBaseCart({ promoCode: valid ? msg.spec.code : null });
          const p = makeProbe(msg.spec.code, { baseCart: cart, valid, discount: opts.discount || 20 });
          if (valid) {
            p.cart.adjustedSubTotal = baseSubtotal() - (opts.discount || 20);
            p.cart.lineItems[0].adjustedTotal = baseLine0() - (opts.discount || 20);
          }
          result = { ok: valid, status: 200, reason: valid ? '' : '优惠码不适用', applied: p.applied, cart: valid ? p.cart : JSON.parse(JSON.stringify(cart)) };
        }
      } catch (err) {
        result = { ok: false, error: String(err && err.message || err) };
      }
      for (const fn of winListeners.slice()) {
        try { fn({ source: innerGlobal, origin: sandbox.location.origin, data: { cart_maker: 'response', requestId: msg.requestId, result } }); } catch {}
      }
    }, 0);
  };
  function baseSubtotal() { return cart.subTotal; }
  function baseLine0() { return cart.lineItems[0].listPrice * cart.lineItems[0].quantity; }

  vm.createContext(sandbox);
  const innerGlobal = vm.runInContext('globalThis', sandbox);
  vm.runInContext(contentCode, sandbox, { filename: 'content.js' });
  const api = sandbox.__cartMaker;
  const state = api.getState();
  state.currencyCode = 'CNY';
  state.currencySymbol = '¥';
  state.mounted = true;
  state.pageCtx = { country: 'CN', countryCode: 'CN', currencyCode: 'CNY' };
  state.optimizer.catalogMetas = {};

  const sendRuntimeMessage = (msg) => new Promise((resolve) => {
    let handled = false;
    for (const fn of runtimeListeners) {
      const ret = fn(msg, {}, (resp) => { handled = true; resolve(resp); });
      if (ret === true && !handled) {
        // content.js 的 set-opt-scope / optimize-with-scope 均同步 sendResponse
      }
    }
    setTimeout(() => { if (!handled) resolve(null); }, 30);
  });

  return { api, state, store, sandbox, applyLog, sendRuntimeMessage, setCart: (c) => { cart = c; }, getCart: () => cart };
}

function stateProbesSorted(opt) {
  return opt.probes.map((p) => p.code).sort();
}

function seedCatalogCache(store, beeherb, offers = []) {
  const now = Date.now();
  store['cart_maker.promoCodes.v1'] = {
    ts: now, country: 'CN', offers, beeherb,
    offersTs: now, beeherbTs: now, offersAttemptTs: now, beeherbAttemptTs: now,
  };
}

// ---------------------------------------------------------------------
// 1. 解析器与地区规则
// ---------------------------------------------------------------------
test('manifest/缓存 schema 升级到 2.8.4 / schema 5，地区规则版本号独立记录', () => {
  const { api } = createEnv();
  assert.equal(manifest.version, '2.8.4');
  assert.equal(api.CACHE_SCHEMA_VERSION, 5);
  assert.equal(api.REGION_FILTER_RULE_VERSION, 2);
});

test('parseBeeherbHtml 保留全部 p.mini（含第二 mini 的地区枚举），不丢地区信号', () => {
  const cards = [{
    querySelector(sel) {
      if (sel.includes('a')) return { textContent: ' VIACTIV26 ', getAttribute: () => 'https://www.beeherb.ru/go/VIACTIV26' };
      if (sel === '.label') return { textContent: '' };
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'p.p') return [{ textContent: '20% на Viactiv' }, { textContent: 'до 31 декабря' }];
      if (sel === 'p.mini') return [{ textContent: 'для 42 стран' }, { textContent: 'для Японии, Саудовской Аравии, США, ОАЭ' }];
      return [];
    },
  }];
  class FakeDOMParser {
    parseFromString() { return { querySelectorAll: (sel) => (sel === '.def-col-mini' ? cards : []) }; }
  }
  const { api } = createEnv({ DOMParser: FakeDOMParser });
  const items = api.parseBeeherbHtml('<html></html>');
  assert.equal(items.length, 1);
  assert.match(items[0].note, /для 42 стран/);
  assert.match(items[0].note, /для Японии, Саудовской Аравии, США, ОАЭ/);
  // 全量 mini 进入元数据后，VIACTIV26 这类裸枚举地区码在 cn 预跳过
  assert.equal(api.isRegionRestrictedForCN(items[0]), true);
});

test('多语地区过滤：俄文二格/列表、英文 US exclusive、排除中国倒装、含中国保护、非地区限制不误杀', () => {
  const { api } = createEnv();
  const skipCases = [
    'только для Украины', 'только для Великобритании', 'только для Франции', 'только для Швейцарии',
    'только для Польши', 'только для Японии', 'только для Южной Кореи', 'только для Казахстана',
    'только для Беларуси', 'только для Саудовской Аравии, ОАЭ, Катара',
    'для Японии, Саудовской Аравии, США, ОАЭ',
    'для Великобритании, стран Евросоюза, Норвегии, Швейцарии и некоторых Европейских стран',
    'US exclusive', 'US only', 'Only available in United States', 'UK & Canada only', 'valid only for France',
    '仅限美国', '英国专属', '仅限德国',
    'worldwide except China', 'China excluded', 'кроме Китая', 'Китай исключён', '不适用于中国大陆',
  ];
  for (const text of skipCases) {
    assert.equal(api.isRegionRestrictedForCN({ desc: text }), true, `应判海外专属/排除中国跳过: ${text}`);
  }
  assert.equal(api.isRegionRestrictedForCN({ title: 'HOLIDAY26', desc: '22% на заказ от $60', note: 'до 31 декабря | только для США' }), true, 'note 内第二 mini 的美国限制必须识别');

  const keepCases = [
    '仅限新客', 'первый заказ', 'только для новых клиентов', 'Only for new customers',
    '仅限 App', 'только в приложении iHerb', 'Only valid on orders over $60',
    'сработает на 1 заказ', 'limit 2 uses per customer', 'только для избранных стран',
    'для 34 стран', 'для 100 стран', 'для всех стран', 'worldwide',
    'не работает для Израиля', 'не для Бельгии',
    'для США, Канады и Китая', 'для Гонконга, Китая, Макао и Тайваня', 'только для США и Китая',
    '仅限美国，但中国大陆也可使用', '15% на заказ', '',
  ];
  for (const text of keepCases) {
    assert.equal(api.isRegionRestrictedForCN({ desc: text }), false, `不应地区预跳过: ${text}`);
  }
});

test('bundled_codes 内置目录在国区预过滤后回到约二三十个量级，全部海外专属码被拦截，all 不拦截', () => {
  global.window = {};
  const bundledPath = path.resolve(__dirname, '../extension/bundled_codes.js');
  delete require.cache[bundledPath];
  require(bundledPath);
  const bundled = globalThis.__CART_MAKER_BUNDLED_CODES || global.window.__CART_MAKER_BUNDLED_CODES;
  const { api, state } = createEnv();
  state.optimizer.catalogMetas = {};
  for (const item of bundled.offers.concat(bundled.beeherb)) {
    const prev = state.optimizer.catalogMetas[item.code] || {};
    const descs = [];
    for (const t of [prev.desc, item.desc, prev.note, item.note]) if (t && !descs.some((x) => x === t || x.includes(t))) descs.push(t);
    state.optimizer.catalogMetas[item.code] = {
      code: item.code, title: prev.title || item.title || '', desc: descs.join(' ; ').slice(0, 600),
      note: [prev.note, item.note].filter(Boolean).join(' | '), label: prev.label || item.label || '',
      source: item.source || 'beeherb',
    };
  }
  const allCands = api.collectCandidateCodes([{ promoCode: 'CURTEST1', lineItems: [] }]);
  const cn = api.cmSelectCandidates(allCands, 'cn', 'CN', (c) => api.isRegionRestrictedForCN(c));
  const allScope = api.cmSelectCandidates(allCands, 'all', 'CN', (c) => api.isRegionRestrictedForCN(c));
  assert.ok(allScope.candidates.length >= 58, `all 应保留几乎全部内置目录，实际 ${allScope.candidates.length}`);
  assert.ok(cn.candidates.length >= 20 && cn.candidates.length <= 35, `cn 应回到约 20-35 个候选，实际 ${cn.candidates.length}`);
  assert.ok(cn.skipped.length >= 30, `cn 应预跳过 >=30 个明确海外地区码，实际 ${cn.skipped.length}`);
  const mustSkip = ['GOLDUA100', 'GOLDGB', 'GOLDGB100', 'GOLDPL100', 'GOLDCHF120', 'GOLDKR', 'NEWKR15', 'KRNEW20', 'VIBES15', 'STBEANSUK', 'BONUSWAY'];
  for (const c of mustSkip) assert.ok(cn.skipped.includes(c), `海外专属码 ${c} 不应再漏进国区候选`);
});

// ---------------------------------------------------------------------
// 2. 豁免与元数据污染
// ---------------------------------------------------------------------
test('custom/current/builtin/offers/page 来源豁免国区地区预过滤；api 自动促销仍受地区规则约束', () => {
  const { api, state } = createEnv();
  state.customCodes = ['MYUSONLY'];
  state.optimizer.catalogMetas = {
    MYUSONLY: { code: 'MYUSONLY', desc: 'US only', source: 'beeherb' },
    PBUS: { code: 'PBUS', desc: 'US only', source: 'api' },
  };
  const all = api.collectCandidateCodes([{ promoCode: 'CURRENTPIN', lineItems: [], promoProgressBar: { code: 'PBUS', message: 'US only' } }]);
  const cn = api.cmSelectCandidates(all, 'cn', 'CN', (c) => api.isRegionRestrictedForCN(c));
  const cnCodes = cn.candidates.map((c) => c.code);
  for (const code of ['MYUSONLY', 'CURRENTPIN', 'DEC26HB', 'NEW20']) assert.ok(cnCodes.includes(code), `${code} 应豁免保留在 cn`);
  assert.ok(cn.skipped.includes('PBUS'), 'api 来源海外专属码不应豁免');
});

test('autoPromoCode/promoProgressBar 不写入全局 catalogMetas，换普通购物车后不残留', () => {
  const { api, state } = createEnv();
  const cartA = makeBaseCart({
    autoPromoCode: { code: 'TEMPAP1', message: 'AP1 自动促销 US only' },
    promoProgressBar: { code: 'TEMPAP2', tooltip: 'PB2 进度条促销' },
  });
  const first = api.collectCandidateCodes([cartA]).map((c) => c.code);
  assert.ok(first.includes('TEMPAP1') && first.includes('TEMPAP2'));
  assert.equal(state.optimizer.catalogMetas.TEMPAP1, undefined);
  assert.equal(state.optimizer.catalogMetas.TEMPAP2, undefined);
  const second = api.collectCandidateCodes([makeBaseCart()]).map((c) => c.code);
  assert.ok(!second.includes('TEMPAP1') && !second.includes('TEMPAP2'), '临时促销码不应从全局元数据泄漏到下一辆车');
});

// ---------------------------------------------------------------------
// 3. 缓存白名单裁剪、schema 5、partial 持久化
// ---------------------------------------------------------------------
test('缓存 schema 4 旧条目判不新鲜，离线回放不加载旧 50+ 探针', async () => {
  const baseCart = makeBaseCart();
  const probes = Array.from({ length: 52 }, (_, i) => makeProbe('OLD' + String(i).padStart(3, '0'), { baseCart }));
  const entry = {
    schemaVersion: 4, scope: 'cn', country: 'CN', currencyCode: 'CNY', savedAt: Date.now(),
    catalog: { codes: probes.map((p) => p.code), skippedCodes: [] },
    baseCart, probes: Object.fromEntries(probes.map((p) => [p.code, p])), metas: {},
  };
  const fingerprint = createEnv().api.cmCartFingerprint(baseCart.lineItems);
  const key = 'cmv3:cn:CN:CNY:' + fingerprint;
  const store = { ['cart_maker.probeCache.v3']: { [key]: entry } };
  const env = createEnv({ storage: store, bridge: async (type) => (type === 'getCartState' ? { ok: true, cart: baseCart } : { ok: false }) });
  assert.equal(env.api.cmEntryFresh(entry, Date.now(), 45 * 60000), false);
  const replayed = await env.api.tryOfflineCacheReplay(true);
  assert.equal(replayed, false);
  assert.equal(env.state.optimizer.probes.length, 0);
  assert.equal(env.state.optimizer.model, null);
});

test('离线回放与全缓存快捷路径只载入当前候选白名单内的探针，超集探针零泄漏', async () => {
  const baseCart = makeBaseCart();
  const env = createEnv({ cart: baseCart });
  const { api, state } = env;
  const currentCnCandidates = api.cmSelectCandidates(api.collectCandidateCodes([baseCart]), 'cn', 'CN', (c) => api.isRegionRestrictedForCN(c)).candidates.map((c) => c.code);
  const extras = Array.from({ length: 20 }, (_, i) => 'OUTSIDE' + i);
  const allProbes = currentCnCandidates.concat(extras).map((code, i) => makeProbe(code, { baseCart, discount: i % 2 ? 20 : 30 }));
  const fingerprint = api.cmCartFingerprint(baseCart.lineItems);
  const key = api.cmBuildCacheKey({ scope: 'cn', country: 'CN', currencyCode: 'CNY', fingerprint });
  // entry.catalog.codes 故意混入超集（模拟旧逻辑遗留或目录被污染），而 meta.candidateCodes 给出当前白名单
  const entry = api.cmBuildEntry({
    scope: 'cn', country: 'CN', currencyCode: 'CNY', baseCart,
    catalog: { candidates: currentCnCandidates.concat(extras).map((code) => ({ code })) },
    probes: allProbes, now: Date.now(), metas: {},
  });
  state.optimizer.scope = 'cn';
  await api.restoreCachedEntryToOptimizer(entry, { offline: true, candidateCodes: currentCnCandidates, skippedCodes: ['FOREIGN1'], fullCatalogCount: 50 });
  assert.equal(state.optimizer.probes.length, currentCnCandidates.length);
  const loadedCodes = new Set(state.optimizer.probes.map((p) => p.code));
  for (const code of extras) assert.ok(!loadedCodes.has(code), `范围外探针 ${code} 不得载入`);
  const modelCodes = (state.optimizer.model.profiles || []).map((p) => p.code).concat((state.optimizer.model.invalid || []).map((p) => p.code));
  assert.ok(modelCodes.every((c) => currentCnCandidates.includes(c)));
  assert.deepEqual(Array.from(state.optimizer.skippedCodes), ['FOREIGN1']);
  assert.equal(state.optimizer.fullCatalogCount, 50);

  // 再测 runOptimizer 非强制全缓存快捷路径（即便缓存目录/探针是超集，也只载入当前实时候选白名单）
  const expectedNow = ['DEC26HB', 'DEC26NC', 'NEW20', 'GOLDCN', 'MYAPP15', 'OFFERX1'];
  const supersetCodes = expectedNow.concat(extras);
  const entry2 = api.cmBuildEntry({
    scope: 'cn', country: 'CN', currencyCode: 'CNY', baseCart,
    catalog: { candidates: supersetCodes.map((code) => ({ code })) },
    probes: supersetCodes.map((code, i) => makeProbe(code, { baseCart, discount: 10 + (i % 5) })),
    now: Date.now(), metas: {},
  });
  const store = {
    [api.PROBE_CACHE_KEY]: { [key]: entry2 },
  };
  seedCatalogCache(store, [{ code: 'OFFERX1', title: '', desc: '通用码', source: 'beeherb' }], []);
  const env2 = createEnv({ storage: store, cart: baseCart, bridge: async (type) => {
    if (type === 'getCartState') return { ok: true, cart: baseCart };
    if (type === 'removeCoupon') return { ok: true, cart: baseCart };
    env2ApplyLog.push(type);
    return { ok: true, cart: baseCart, applied: { validApplied: false } };
  } });
  const env2ApplyLog = [];
  const completed = await env2.api.runOptimizer({ scope: 'cn', forceProbe: false, forceCatalog: false });
  assert.equal(completed, true, `快捷路径完成: ${env2.state.optimizer.error}`);
  assert.equal(env2ApplyLog.filter((t) => t === 'applyCoupon').length, 0, '全缓存快捷路径应 0 次 applyCoupon');
  assert.equal(stateProbesSorted(env2.state.optimizer).join(','), expectedNow.slice().sort().join(','), '快捷路径只载入当前 6 个实时候选码，超集 20 个全部裁剪');
});

test('partial 持久化与回放：保留 partial/dirty/canceledNote，禁止直接自动应用；补全后自愈合', async () => {
  const baseCart = makeBaseCart();
  const candidates = ['C1', 'C2', 'C3'];
  const partialProbes = [makeProbe('C1', { baseCart, discount: 15 }), makeProbe('C2', { baseCart, discount: 10 })];
  const entry = {
    scope: 'cn', country: 'CN', currencyCode: 'CNY', baseCart,
    catalog: { candidates: candidates.map((code) => ({ code })) },
    probes: partialProbes, now: Date.now(), metas: {}, partial: true, canceledNote: '已取消实测并已恢复原优惠码（部分结果）',
  };
  const built = createEnv().api.cmBuildEntry(entry);
  assert.equal(built.partial, true);
  assert.match(built.canceledNote, /取消/);
  assert.equal(built.schemaVersion, 5);

  const fingerprint = createEnv().api.cmCartFingerprint(baseCart.lineItems);
  const key = 'cmv3:cn:CN:CNY:' + fingerprint;
  const env = createEnv({
    storage: { ['cart_maker.probeCache.v3']: { [key]: built } },
    bridge: async (type) => (type === 'getCartState' ? { ok: true, cart: baseCart } : { ok: false }),
  });
  env.state.optimizer.scope = 'cn';
  const replayed = await env.api.tryOfflineCacheReplay(true);
  assert.equal(replayed, true);
  const opt = env.state.optimizer;
  assert.equal(opt.partial, true);
  assert.equal(opt.dirty, true);
  assert.equal(opt.probes.length, 2);
  assert.match(opt.canceledNote, /取消|部分/);

  // 直接应用被部分结果闸门拦截（即使 dirty 被误清也还有 opt.partial 闸门）
  opt.dirty = false;
  await env.api.applySplit(0);
  assert.equal(env.state.applying.status, 'error');
  assert.match(env.state.applying.error, /部分实测结果/);

  // 补全 C3 后回放同一目录 -> partial/dirty 自动清除
  built.probes.C3 = createEnv().api.cmPruneProbe(makeProbe('C3', { baseCart, discount: 12 }));
  built.partial = false;
  built.canceledNote = '';
  const env2 = createEnv({
    storage: { ['cart_maker.probeCache.v3']: { [key]: built } },
    bridge: async (type) => (type === 'getCartState' ? { ok: true, cart: baseCart } : { ok: false }),
  });
  env2.state.optimizer.scope = 'cn';
  assert.equal(await env2.api.tryOfflineCacheReplay(true), true);
  assert.equal(env2.state.optimizer.partial, false);
  assert.equal(env2.state.optimizer.dirty, false);
  assert.equal(env2.state.optimizer.probes.length, 3);
});

test('缓存剪枝保留 shippingMethodFree 与 qualUnitPrice，回放前后字段一致', () => {
  const baseCart = makeBaseCart();
  baseCart.shippingFree = false;
  baseCart.shippingMethodFree = true;
  baseCart.lineItems[0].qualUnitPrice = 95.5;
  const probe = makeProbe('KEEPF', { baseCart });
  probe.cart.shippingMethodFree = true;
  probe.cart.lineItems[0].qualUnitPrice = 88.25;
  const entry = createEnv().api.cmBuildEntry({
    scope: 'cn', country: 'CN', currencyCode: 'CNY', baseCart,
    catalog: { candidates: [{ code: 'KEEPF' }] }, probes: [probe], now: Date.now(), metas: {},
  });
  assert.equal(entry.baseCart.shippingMethodFree, true);
  assert.equal(entry.baseCart.lineItems[0].qualUnitPrice, 95.5);
  assert.equal(entry.probes.KEEPF.cart.shippingMethodFree, true);
  assert.equal(entry.probes.KEEPF.cart.lineItems[0].qualUnitPrice, 88.25);
});

// ---------------------------------------------------------------------
// 4. scope 切换隔离（真实消息处理器）与运行中禁切
// ---------------------------------------------------------------------
test('set-opt-scope 消息切换 cn↔all：立即隔离旧模型/探针并回放目标范围缓存，不混显不残留', async () => {
  const baseCart = makeBaseCart();
  const fingerprint = createEnv().api.cmCartFingerprint(baseCart.lineItems);
  const tmp = createEnv().api;
  const mkEntry = (scope, codes, foreignCode) => tmp.cmBuildEntry({
    scope, country: 'CN', currencyCode: 'CNY', baseCart,
    catalog: { candidates: codes.map((code) => ({ code })), skippedCodes: scope === 'cn' ? ['FOREIGN1'] : [], fullCatalogCount: 10 },
    probes: codes.map((c, i) => makeProbe(c, { baseCart, discount: 10 + i })),
    now: Date.now(), metas: { [codes[0]]: { desc: '10%' }, ...(foreignCode ? { [foreignCode]: { desc: 'US only' } } : {}) },
  });
  const keyCn = tmp.cmBuildCacheKey({ scope: 'cn', country: 'CN', currencyCode: 'CNY', fingerprint });
  const keyAll = tmp.cmBuildCacheKey({ scope: 'all', country: 'CN', currencyCode: 'CNY', fingerprint });
  const store = {
    ['cart_maker.probeCache.v3']: {
      [keyCn]: mkEntry('cn', ['CN1', 'CN2'], null),
      [keyAll]: mkEntry('all', ['CN1', 'CN2', 'USONLY9'], 'USONLY9'),
    },
  };
  const env = createEnv({
    storage: store, cart: baseCart,
    bridge: async (type) => (type === 'getCartState' ? { ok: true, cart: baseCart } : { ok: false }),
  });
  const { api, state } = env;
  state.optimizer.scope = 'all';
  assert.equal(await api.tryOfflineCacheReplay(true), true);
  assert.ok(state.optimizer.probes.some((p) => p.code === 'USONLY9'));
  assert.equal(state.optimizer.cacheInfo.scope, 'all');

  // 切到 cn：USONLY9 立即消失，cn 缓存回放后只有 CN1,CN2
  const rCn = await env.sendRuntimeMessage({ type: 'set-opt-scope', scope: 'cn' });
  assert.equal(rCn.ok, true);
  await sleep(60);
  assert.equal(state.optimizer.scope, 'cn');
  assert.equal(state.optimizer.cacheInfo.scope, 'cn');
  assert.equal(state.optimizer.modelScope, 'cn');
  assert.ok(!state.optimizer.probes.some((p) => p.code === 'USONLY9'), 'cn 下不得残留 all 范围的 USONLY9 探针');
  assert.equal(state.optimizer.probes.map((p) => p.code).sort().join(','), 'CN1,CN2');

  // 切到没有缓存的新 scope（先删掉 cn 缓存再切走再切回）
  delete store['cart_maker.probeCache.v3'][keyCn];
  await env.sendRuntimeMessage({ type: 'set-opt-scope', scope: 'all' });
  await sleep(60);
  assert.ok(state.optimizer.probes.some((p) => p.code === 'USONLY9'));
  await env.sendRuntimeMessage({ type: 'set-opt-scope', scope: 'cn' });
  assert.equal(state.optimizer.probes.length, 0, '新范围无缓存时不得保留上一范围探针');
  assert.equal(state.optimizer.model, null, '新范围无缓存时不得保留上一范围模型');
  assert.equal(state.optimizer.plan, null, '新范围无缓存时不得保留上一范围方案');
  assert.equal(state.optimizer.cacheInfo.scope, 'cn');

  // 运行中禁止改 scope
  state.optimizer.status = 'running';
  const rBusy = await env.sendRuntimeMessage({ type: 'set-opt-scope', scope: 'all' });
  assert.equal(rBusy.ok, false);
  assert.equal(rBusy.running, true);
  assert.equal(state.optimizer.scope, 'cn');
  state.optimizer.status = 'done';
});

// ---------------------------------------------------------------------
// 5. 端到端模拟实测：国区候选过滤 + 缓存/取消状态一致 + 跨范围独立
// ---------------------------------------------------------------------
test('端到端模拟：国区只测非海外专属候选并写 schema 5 完整缓存，跨刷新回放数量/绿标一致', async () => {
  const baseCart = makeBaseCart();
  const beeherb = [
    { code: 'CNKEEP1', title: '20% off', desc: '20% off', source: 'beeherb' },
    { code: 'UKONLY1', title: '15% off', desc: '15% off | только для Великобритании', note: 'только для Великобритании', source: 'beeherb' },
    { code: 'JPNONLY1', title: '15% off', desc: 'для Японии, США', source: 'beeherb' },
    { code: 'APPONLY1', title: 'App 15% off', desc: 'только в приложении iHerb', note: 'только в приложении iHerb', source: 'beeherb' },
  ];
  const store = {};
  seedCatalogCache(store, beeherb, []);
  const validCodes = ['CNKEEP1'];
  const applyLog = [];
  const env = createEnv({
    storage: store, cart: baseCart,
    bridge: async (type, spec) => {
      if (type === 'getCartState') return { ok: true, cart: baseCart };
      if (type === 'removeCoupon') return { ok: true, cart: baseCart };
      if (type === 'applyCoupon') {
        applyLog.push(spec.code);
        const ok = validCodes.includes(spec.code);
        const p = makeProbe(spec.code, { baseCart, discount: 25, valid: ok });
        return { ok: true, status: 200, applied: p.applied, cart: p.cart, reason: ok ? '' : '不适用于此地区' };
      }
      return { ok: false };
    },
  });
  const done = await env.api.runOptimizer({ scope: 'cn', forceProbe: true, forceCatalog: false, ttlMin: 45 });
  assert.equal(done, true, env.state.optimizer.error || '');
  assert.ok(!applyLog.includes('UKONLY1') && !applyLog.includes('JPNONLY1'), `海外专属码不应在国区实测: ${applyLog.join(',')}`);
  assert.ok(applyLog.includes('CNKEEP1') && applyLog.includes('APPONLY1'), '中国通用码与仅 App 码应在国区实测');
  assert.ok(env.state.optimizer.skippedCodes.includes('UKONLY1') && env.state.optimizer.skippedCodes.includes('JPNONLY1'));
  assert.equal(env.state.optimizer.probes.length, applyLog.length);
  const cacheStore = store[env.api.PROBE_CACHE_KEY];
  const entries = Object.values(cacheStore || {});
  assert.equal(entries.length, 1, '已写入 cn 缓存条目');
  assert.equal(entries[0].schemaVersion, 5);
  assert.equal(entries[0].partial, false);

  // 跨页面实例回放，结果与现算完全一致
  const env2 = createEnv({
    storage: store, cart: baseCart,
    bridge: async (type) => (type === 'getCartState' ? { ok: true, cart: baseCart } : { ok: false }),
  });
  assert.equal(await env2.api.tryOfflineCacheReplay(true), true);
  assert.equal(env2.state.optimizer.probes.length, env.state.optimizer.probes.length);
  assert.equal(
    env2.state.optimizer.model.profiles.map((p) => p.code).sort().join(','),
    env.state.optimizer.model.profiles.map((p) => p.code).sort().join(','),
  );
  assert.equal(Array.from(env2.state.optimizer.skippedCodes).sort().join(','), Array.from(env.state.optimizer.skippedCodes).sort().join(','));
});

test('取消实测后落盘 partial=true 且当前方案标 dirty 不可直接应用', async () => {
  const baseCart = makeBaseCart();
  const beeherb = Array.from({ length: 8 }, (_, i) => ({ code: 'SLOW' + i, title: '', desc: '通用码', source: 'beeherb' }));
  const store = {};
  seedCatalogCache(store, beeherb, []);
  let count = 0;
  const env = createEnv({
    storage: store, cart: baseCart,
    bridge: async (type, spec) => {
      if (type === 'getCartState' || type === 'removeCoupon') return { ok: true, cart: baseCart };
      if (type === 'applyCoupon') {
        count += 1;
        if (count >= 2) env.api.cancelProbeRun();
        await sleep(30);
        const p = makeProbe(spec.code, { baseCart, discount: 15 });
        return { ok: true, status: 200, applied: p.applied, cart: p.cart };
      }
      return { ok: false };
    },
  });
  await env.api.runOptimizer({ scope: 'cn', forceProbe: true, forceCatalog: false });
  assert.equal(env.state.optimizer.partial, true);
  assert.equal(env.state.optimizer.dirty, true);
  const entries = Object.values(store[env.api.PROBE_CACHE_KEY] || {});
  assert.equal(entries.length, 1, '取消的已测部分应写入缓存');
  assert.equal(entries[0].partial, true);
  assert.ok(entries[0].canceledNote.length > 0);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('PASS', t.name);
    } catch (err) {
      failed += 1;
      console.error('FAIL', t.name);
      console.error(err && err.stack || err);
    }
  }
  console.log(`\nSUMMARY v284 scope/region: ${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
