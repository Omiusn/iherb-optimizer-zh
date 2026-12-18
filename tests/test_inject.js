// inject-main.js 端到端离线测试：应用/恢复失败保护与校验逻辑
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert');

const code = fs.readFileSync(process.argv[2], 'utf8');

function makeEnv(responder, opts = {}) {
  const calls = [];
  let lastResponse = null;
  const listeners = {};
  class FakeXHR {}
  FakeXHR.prototype.open = function () {};
  FakeXHR.prototype.setRequestHeader = function () {};
  FakeXHR.prototype.send = function () {};
  const sandbox = {
    console, setTimeout, clearTimeout, URLSearchParams, Headers, Request, URL, Intl, AbortController,
    location: { href: 'https://checkout2.iherb.com/cart', origin: 'https://checkout2.iherb.com', reload() {} },
    document: {
      cookie: 'ih-exp-user-id=exp-test',
      documentElement: { setAttribute() {}, getAttribute() { return '1'; } },
      addEventListener() {},
    },
    XMLHttpRequest: FakeXHR,
    __NEXT_DATA__: {
      props: {
        pageProps: {
          cartId: 'cart-test',
          initialState: {
            global: {
              pref: { language: 'zh-CN', country: 'CN', currency: 'CNY', storeId: 0, weight: '2', ...(opts.pref || {}) },
              ...(opts.config ? { config: opts.config } : {}),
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
  vm.runInContext(code, sandbox);
  async function request(type, spec) {
    lastResponse = null;
    await listeners.message({ data: { cart_maker: 'request', requestId: 'req1', type, spec } });
    assert.ok(lastResponse, 'expected response message');
    if (lastResponse.error) throw new Error(lastResponse.error);
    return lastResponse.result;
  }
  async function rawMessage(data) {
    lastResponse = null;
    await listeners.message({ data, origin: 'https://checkout2.iherb.com' });
    return lastResponse;
  }
  return { sandbox, calls, request, rawMessage, getLastResponse: () => lastResponse };
}

(async () => {
  let passed = 0;
  function ok(name) { passed++; console.log('PASS ' + name); }

  // A) movedOut 暂存失败时不得把商品从购物车移出
  {
    const cartLine = (pid, qty) => ({ productId: pid, quantity: qty });
    const env = makeEnv(async (method, url, body, calls) => {
      if (method === 'PUT' && url.includes('/lineitem')) {
        return { json: { lineItems: [cartLine(body.productId, body.quantity)] } };
      }
      if (method === 'POST' && url.includes('/savedForLater/products')) {
        return { status: 500, json: { message: 'mock saved fail' } };
      }
      if (method === 'DELETE' && url.includes('/promoCode')) return { json: {} };
      if (method === 'GET' && url.includes('/api/Carts/v2')) {
        return { json: { lineItems: [cartLine(1, 1), cartLine(2, 2)], cartTotal: '0' } };
      }
      return { json: {} };
    });
    const res = await env.request('apply', {
      items: [
        { productId: 1, quantity: 1, currentQty: 3 },
        { productId: 2, quantity: 0, currentQty: 2 },
      ],
      code: null,
    });
    const removed = env.calls.some((c) => c.method === 'DELETE' && c.url.includes('/lineitems/products'));
    assert.strictEqual(removed, false, 'must not remove cart item when saved-for-later failed');
    assert.ok(res.errors.some((e) => /未成功移入/.test(e)), 'error should explain item kept');
    assert.ok(res.extra.includes('2'), 'item 2 still in cart reported as extra');
    assert.strictEqual(res.ok, false);
    ok('applySpec keeps cart item when saved-for-later fails');
  }

  // B) 部分数量暂存失败时回滚数量
  {
    const env = makeEnv(async (method, url, body, calls) => {
      if (method === 'PUT' && url.includes('/lineitem')) {
        return { json: { lineItems: [{ productId: 1, quantity: body.quantity }] } };
      }
      if (method === 'POST' && url.includes('/savedForLater/products')) {
        return { status: 500, json: { message: 'mock saved fail' } };
      }
      if (method === 'DELETE' && url.includes('/promoCode')) return { json: {} };
      if (method === 'GET' && url.includes('/api/Carts/v2')) {
        // final cart reflects rolled back qty 3
        return { json: { lineItems: [{ productId: 1, quantity: 3 }], cartTotal: '0' } };
      }
      return { json: {} };
    });
    const res = await env.request('apply', {
      items: [{ productId: 1, quantity: 1, currentQty: 3 }],
      code: null,
    });
    const puts = env.calls.filter((c) => c.method === 'PUT' && c.url.includes('/lineitem'));
    assert.strictEqual(puts.length, 2, 'expected initial qty change + rollback PUT');
    assert.deepStrictEqual(puts.map((p) => p.body.quantity), [1, 3]);
    assert.ok(res.errors.some((e) => /回滚/.test(e)), 'rollback error recorded');
    assert.ok(res.missing.includes('1'), 'final qty mismatch reported');
    ok('applySpec rolls back quantity when surplus parking fails');
  }

  // C) restore 成功校验 + 失败时保留错误
  {
    let getCount = 0;
    const env = makeEnv(async (method, url, body, calls) => {
      if (method === 'POST' && url.includes('/lineItems/savedForLater')) return { json: {} };
      if (method === 'DELETE' && url.includes('/savedForLater/products')) return { json: {} };
      if (method === 'GET' && url.includes('/api/Carts/v2')) {
        getCount++;
        if (getCount === 1) return { json: { lineItems: [], cartTotal: '0' } }; // before restore: cart empty
        return { json: { lineItems: [{ productId: 1, quantity: 3 }, { productId: 2, quantity: 1 }], cartTotal: '0' } };
      }
      if (method === 'PUT' && url.includes('/lineitem')) {
        return { json: { lineItems: [{ productId: body.productId, quantity: body.quantity }] } };
      }
      return { json: {} };
    });
    const res1 = await env.request('restore', {
      items: [
        { productId: 1, originalQty: 3, splitQty: 0 },
        { productId: 2, originalQty: 2, splitQty: 1 },
      ],
    });
    assert.strictEqual(res1.ok, true, 'restore ok: ' + JSON.stringify(res1.errors));

    let getCount2 = 0;
    const env2 = makeEnv(async (method, url, body, calls) => {
      if (method === 'POST' && url.includes('/lineItems/savedForLater')) return { json: {} };
      if (method === 'DELETE' && url.includes('/savedForLater/products')) return { json: {} };
      if (method === 'GET' && url.includes('/api/Carts/v2')) {
        getCount2++;
        if (getCount2 === 1) return { json: { lineItems: [], cartTotal: '0' } };
        if (getCount2 === 2) return { json: { lineItems: [{ productId: 1, quantity: 3 }, { productId: 2, quantity: 1 }], cartTotal: '0' } };
        return { json: { lineItems: [{ productId: 1, quantity: 3 }, { productId: 2, quantity: 2 }], cartTotal: '0' } };
      }
      return { json: {} };
    });
    const res2 = await env2.request('restore', {
      items: [
        { productId: 1, originalQty: 3, splitQty: 0 },
        { productId: 2, originalQty: 2, splitQty: 1 },
      ],
    });
    assert.strictEqual(res2.ok, false);
    assert.ok(res2.errors.some((e) => /期望 1/.test(e)), 'quantity verification error expected: ' + res2.errors.join(';'));
    ok('restoreSpec verifies final quantities and surfaces mismatch');
  }

  // D) API 版本不被 v1 savedForLater / v2 工具请求污染；重复 productId 去重只发一次 PUT
  {
    const env = makeEnv(async (method, url, body) => {
      if (method === 'PUT' && url.includes('/lineitem')) return { json: { lineItems: [{ productId: body.productId, quantity: body.quantity }] } };
      if (method === 'POST' && url.includes('/savedForLater/products')) return { json: {} };
      if (method === 'DELETE' && url.includes('/promoCode')) return { json: {} };
      if (method === 'GET' && url.includes('/api/Carts/v2')) return { json: { lineItems: [{ productId: 1, quantity: 1 }], cartTotal: '0' } };
      return { json: {} };
    });
    await env.sandbox.fetch('https://checkout2.iherb.com/api/Carts/v1/savedForLater/products');
    await env.sandbox.fetch('https://checkout2.iherb.com/api/Carts/v2/light/lineitems');
    const res = await env.request('apply', {
      items: [
        { productId: 1, quantity: 1, currentQty: 2 },
        { productId: 1, quantity: 1, currentQty: 2 },
      ],
      code: null,
    });
    const puts = env.calls.filter((c) => c.method === 'PUT' && c.url.includes('/lineitem'));
    assert.strictEqual(puts.length, 1, 'duplicate productId should issue one PUT');
    assert.ok(puts[0].url.includes('/api/Carts/v2/lineitem'), 'version should not be poisoned: ' + puts[0].url);
    assert.strictEqual(res.ok, true, JSON.stringify(res.errors));
    ok('api version not poisoned by v1/utility requests; duplicate pids deduped');
  }

  // E) v3 拆单发货：shipments[].lineItems 扁平结构与 v3 delete payload / PUT 版本
  {
    function v3Cart(qty) {
      return {
        currencyCode: 'CNY', subTotalRawAmount: 240, adjustedSubTotalRawAmount: 200,
        shipments: [{
          lineItems: [{
            productId: 7, quantity: qty, displayName: 'V3 Item', brandCode: 'CGN', brandName: 'CGN',
            listPriceRawAmount: 120, adjustedTotalRawAmount: 100 * qty,
            lineItemDiscounts: [{ discountType: 1, amount: 40, discountValue: 40, discountValueType: 0, discountDisplayType: '特价' }],
          }],
        }],
      };
    }
    let qty = 2;
    const env = makeEnv(async (method, url, body) => {
      if (method === 'GET') return { json: v3Cart(qty) };
      if (method === 'PUT' && url.includes('/lineitem')) { qty = body.quantity; return { json: v3Cart(qty) }; }
      if (method === 'POST' && url.includes('/savedForLater/products')) return { json: {} };
      if (method === 'DELETE' && url.includes('/lineitems/products')) { qty = 0; return { json: {} }; }
      if (method === 'DELETE' && url.includes('/promoCode')) return { json: {} };
      return { json: {} };
    }, { pref: { isSplitShipment: true } });
    const st = await env.request('getCartState', {});
    assert.strictEqual(st.cart.lineItems.length, 1);
    assert.strictEqual(st.cart.lineItems[0].title, 'V3 Item');
    assert.strictEqual(st.cart.lineItems[0].brandCode, 'CGN');
    assert.strictEqual(st.cart.lineItems[0].discounts[0].type, 1);
    const res = await env.request('apply', {
      items: [{ productId: 7, quantity: 1, currentQty: 2 }],
      code: null,
    });
    const put = env.calls.find((c) => c.method === 'PUT');
    assert.ok(put && put.url.includes('/api/Carts/v3/lineitem'), 'v3 PUT url: ' + (put && put.url));
    assert.strictEqual(res.ok, true, 'v3 apply: ' + JSON.stringify(res.errors));
    assert.strictEqual(JSON.stringify(Array.from(res.savedOk)), JSON.stringify(['7']));
    // 清空商品验证 v3 DELETE 使用 [{productId}] 结构
    qty = 1;
    const env2 = makeEnv(async (method, url, body) => {
      if (method === 'GET') return { json: v3Cart(qty) };
      if (method === 'POST' && url.includes('/savedForLater/products')) return { json: {} };
      if (method === 'DELETE' && url.includes('/lineitems/products')) { qty = 0; return { json: {} }; }
      if (method === 'DELETE' && url.includes('/promoCode')) return { json: {} };
      return { json: {} };
    }, { pref: { isSplitShipment: true } });
    await env2.request('apply', { items: [{ productId: 7, quantity: 0, currentQty: 1 }], code: null });
    const del = env2.calls.find((c) => c.method === 'DELETE' && c.url.includes('/lineitems/products'));
    assert.ok(del, 'v3 delete called');
    assert.ok(Array.isArray(del.body.lineItems) && del.body.lineItems[0] && del.body.lineItems[0].productId === 7, 'v3 delete payload: ' + JSON.stringify(del.body));
    assert.ok(del.url.includes('/api/Carts/v3/lineitems/products'), 'v3 delete url: ' + del.url);
    ok('v3 split-shipment schema + v3 PUT/DELETE payloads');
  }

  // F) 消息桥接校验：非法 spec 被拒绝且不触发任何 API 请求
  {
    const env = makeEnv(async () => ({ json: {} }));
    const r1 = await env.rawMessage({ cart_maker: 'request', requestId: 'r1', type: 'apply', spec: { items: [{ productId: 1, quantity: -1 }] } });
    assert.ok(r1 && r1.error && /数量无效/.test(r1.error), 'invalid qty rejected: ' + JSON.stringify(r1));
    const r2 = await env.rawMessage({ cart_maker: 'request', requestId: 'r2', type: 'applyCoupon', spec: { code: 'bad code!' } });
    assert.ok(r2 && r2.error && /优惠码格式无效/.test(r2.error), 'invalid code rejected');
    assert.strictEqual(env.calls.length, 0, 'no API calls for invalid specs');
    ok('bridge rejects malformed specs without side effects');
  }

  // G) removeCoupon 对推荐码类型走 /rewardsDiscountCode
  {
    const env = makeEnv(async (method, url) => {
      if (method === 'GET') return { json: { lineItems: [], orderDiscount: { couponCodeType: 2, validApplied: true, rawAmount: 5 } } };
      if (method === 'DELETE') return { json: { lineItems: [] } };
      return { json: {} };
    });
    await env.request('removeCoupon', {});
    const del = env.calls.find((c) => c.method === 'DELETE');
    assert.ok(del && del.url.includes('/rewardsDiscountCode'), 'referral delete endpoint: ' + (del && del.url));
    ok('removeCoupon uses rewardsDiscountCode for couponCodeType=2');
  }

  // H) restore 部分失败时保留失败项的 saved 记录，重试不会重复补回已恢复数量
  {
    let cart = [];
    const saved = new Set([1, 2]);
    let allow2 = false;
    const env = makeEnv(async (method, url, body) => {
      if (method === 'GET') return { json: { lineItems: cart.map((x) => ({ ...x })) } };
      if (method === 'POST' && url.includes('/lineItems/savedForLater')) {
        const pids = body.productIds;
        if (pids.length > 1) return { status: 500, json: { message: 'batch addBack fail' } };
        const pid = Number(pids[0]);
        if (pid === 2 && !allow2) return { status: 500, json: { message: 'item2 addBack fail' } };
        cart.push({ productId: pid, quantity: 1 });
        return { json: {} };
      }
      if (method === 'PUT' && url.includes('/lineitem')) {
        const line = cart.find((x) => x.productId === body.productId);
        if (line) line.quantity = body.quantity;
        return { json: { lineItems: cart.map((x) => ({ ...x })) } };
      }
      if (method === 'DELETE' && url.includes('/savedForLater/products')) {
        for (const pid of body.productIds || []) saved.delete(Number(pid));
        return { json: {} };
      }
      return { json: {} };
    });
    const r1 = await env.request('restore', {
      items: [
        { productId: 1, originalQty: 3, splitQty: 1 },
        { productId: 2, originalQty: 2, splitQty: 1 },
      ],
    });
    assert.strictEqual(r1.ok, false);
    const savedDeletes1 = env.calls.filter((c) => c.method === 'DELETE' && c.url.includes('/savedForLater/products')).flatMap((c) => c.body.productIds);
    assert.ok(!savedDeletes1.includes(2), 'failed addBack item must stay in saved: ' + JSON.stringify(savedDeletes1));
    assert.ok(savedDeletes1.includes(1), 'restored item cleaned from saved');
    assert.ok(r1.itemResults.find((x) => x.productId === 1).restored);
    assert.ok(!r1.itemResults.find((x) => x.productId === 2).restored);
    assert.strictEqual(cart.find((x) => x.productId === 1).quantity, 2);
    // 重试仅剩的 item2（带 targetQty=1），item1 不应被抬到 3
    allow2 = true;
    const r2 = await env.request('restore', {
      items: [{ productId: 2, originalQty: 2, splitQty: 1, targetQty: 1 }],
    });
    assert.strictEqual(r2.ok, true, 'retry: ' + JSON.stringify(r2.errors));
    assert.strictEqual(cart.find((x) => x.productId === 1).quantity, 2, 'item1 must stay at remaining qty 2');
    assert.strictEqual(cart.find((x) => x.productId === 2).quantity, 1);
    ok('restore partial failure keeps failed item in saved and retry is idempotent');
  }

  console.log(`\n${passed} inject-main tests passed.`);
})().catch((e) => { console.error('FAIL', e && e.stack ? e.stack : e); process.exitCode = 1; });
