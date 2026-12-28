(() => {
  'use strict';

  // 防止扩展重载后 popup 兜底再次注入导致 fetch/XHR 被重复包裹、同一请求被处理两次
  try {
    if (window.__cartMakerMainInjected) return;
    window.__cartMakerMainInjected = true;
  } catch {}

  // 页面自身发出的购物车请求头，作为首选来源（最贴近真实页面请求）
  const HEADER_KEYS = ['pref', 'customerid', 'ih-exp-user-id', 'apiseed'];
  const RETRY_DELAYS = [500, 1000, 2000];
  const REQUEST_TIMEOUT_MS = 8000;
  const QTY_GAP_MS = 220;
  const MUTATION_DEADLINE_MS = 150000;

  const captured = Object.create(null);

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function rememberHeader(lowerKey, value) {
    if (!value) return;
    if (HEADER_KEYS.includes(lowerKey)) captured[lowerKey] = String(value);
  }

  function getNextData() {
    try {
      const props = window.__NEXT_DATA__ && window.__NEXT_DATA__.props;
      const pp = props && props.pageProps;
      const init = (props && props.initialState) || (pp && pp.initialState);
      return {
        pp: pp || null,
        init: init || null,
        pref: (init && init.global && init.global.pref) || null,
        cfg: (init && init.global && init.global.config) || null,
      };
    } catch {
      return { pp: null, init: null, pref: null, cfg: null };
    }
  }

  function rememberApiUrl(url) {
    const u = String(url || '');
    // 忽略 v1 savedForLater 与 v2 工具接口（light/share-url/setShipping/subscribe），避免污染真实购物车 API 版本
    const m = u.match(/\/api\/Carts\/(v[23])\/(?!savedForLater\b|light\/|share-url\b|setShipping\b|subscribe\b)/i);
    if (m) captured.__version = m[1].toLowerCase();
    if (/\/api\/Carts(\/|$)/i.test(u)) {
      try {
        const abs = new URL(u, typeof location !== 'undefined' ? location.href : 'https://checkout3.iherb.com/');
        if ((abs.protocol === 'http:' || abs.protocol === 'https:') && /(^|\.)iherb\.com$/i.test(abs.hostname)) {
          captured.__cartOrigin = abs.origin;
        }
      } catch {}
    }
  }

  // ---------- 监听页面自身的 fetch / XHR，捕获请求头 ----------
  const nativeFetch = window.fetch;

  window.fetch = function patchedFetch(input, init) {
    try {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input && input.url) || '';
      if (/\/api\/Carts\//i.test(url)) {
        rememberApiUrl(url);
        if (init && init.headers) {
          try {
            new Headers(init.headers).forEach((value, key) => rememberHeader(key.toLowerCase(), value));
          } catch {}
        }
        if (typeof Request !== 'undefined' && input instanceof Request && input.headers) {
          input.headers.forEach((value, key) => rememberHeader(key.toLowerCase(), value));
        }
      }
    } catch {}
    return nativeFetch.apply(this, arguments);
  };

  const XHR = XMLHttpRequest.prototype;
  const nativeOpen = XHR.open;
  const nativeSetHeader = XHR.setRequestHeader;
  const nativeSend = XHR.send;

  XHR.open = function patchedOpen(method, url) {
    try {
      this.__cmUrl = String(url || '');
      this.__cmHeaders = Object.create(null);
      rememberApiUrl(this.__cmUrl);
    } catch {}
    return nativeOpen.apply(this, arguments);
  };

  XHR.setRequestHeader = function patchedSetHeader(key, value) {
    try {
      if (this.__cmHeaders) rememberHeader(String(key).toLowerCase(), value);
      if (this.__cmHeaders && value != null) this.__cmHeaders[String(key).toLowerCase()] = String(value);
    } catch {}
    return nativeSetHeader.apply(this, arguments);
  };

  XHR.send = function patchedSend() {
    try {
      if (this.__cmHeaders && /\/api\/Carts\//i.test(this.__cmUrl || '')) {
        for (const key of HEADER_KEYS) {
          if (this.__cmHeaders[key]) captured[key] = this.__cmHeaders[key];
        }
      }
    } catch {}
    return nativeSend.apply(this, arguments);
  };

  // ---------- 构造请求头（优先用捕获值，缺失时从页面状态重建） ----------
  function cookieValue(name) {
    try {
      const parts = document.cookie ? document.cookie.split(';') : [];
      for (const part of parts) {
        const idx = part.indexOf('=');
        if (idx < 0) continue;
        if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
      }
    } catch {}
    return null;
  }

  function getCartHeaders() {
    const headers = { 'content-type': 'application/json' };
    let customerId = captured.customerid || '';
    let pref = captured.pref || '';
    let expUser = captured['ih-exp-user-id'] || '';
    const apiseed = captured.apiseed || '5';

    try {
      const nd = getNextData();
      const pp = nd.pp;
      const prefData = nd.pref;
      if (!customerId && pp && pp.cartId) customerId = String(pp.cartId);
      if (!pref && prefData) {
        const prefObj = {
          lac: prefData.language || '',
          ctc: prefData.country || '',
          crc: prefData.currency || '',
          crs: 0,
          storeid: prefData.storeId != null ? prefData.storeId : 0,
          som: prefData.weight === '2' ? 'kilograms' : 'pounds',
        };
        const pc = prefData.postalCode || prefData.postal || prefData.pc;
        if (pc) prefObj.pc = String(pc);
        if (prefData.isSplitShipment != null) prefObj.isSplitShipment = !!prefData.isSplitShipment;
        pref = JSON.stringify(prefObj);
      }
    } catch {}

    if (!customerId) {
      const sessionCookie = cookieValue('ihr-session-id1');
      if (sessionCookie) {
        const m = sessionCookie.match(/aid=([0-9a-f-]{16,})/i);
        if (m) customerId = m[1];
      }
    }
    if (!expUser) expUser = cookieValue('ih-exp-user-id') || '';

    if (customerId) headers.CustomerId = customerId;
    if (pref) headers.Pref = pref;
    if (expUser) headers['ih-exp-user-id'] = expUser;
    headers.apiseed = apiseed;
    return headers;
  }

  function getCartApiRoot() {
    try {
      const nd = getNextData();
      if (nd.cfg && nd.cfg.cartApi) return String(nd.cfg.cartApi).replace(/\/+$/, '');
    } catch {}
    if (captured.__cartOrigin) return captured.__cartOrigin;
    // 主站 /pr/、/info/ 页没有 __NEXT_DATA__，相对 /api/Carts 在主站域不可达（实测 CORS/404）；
    // checkout3 购物车 API 已实测允许跨域携带凭证调用，作为绝对地址兜底。
    return 'https://checkout3.iherb.com';
  }

  function inferCurrencyCode(cart, sm, li) {
    try {
      const h = getCartHeaders();
      if (h.Pref) {
        const p = JSON.parse(h.Pref);
        if (p && typeof p.crc === 'string' && /^[A-Z]{3}$/i.test(p.crc)) return p.crc.toUpperCase();
      }
    } catch {}
    const txt = String((cart && (cart.shippingTotal || cart.cartTotal)) || (li && li.listPrice) || '');
    if (/¥|￥/.test(txt)) return 'CNY';
    if (/€/.test(txt)) return 'EUR';
    if (/£/.test(txt)) return 'GBP';
    if (/₩/.test(txt)) return 'KRW';
    if (/\$/.test(txt)) return 'USD';
    return '';
  }

  function getCartVersion() {
    try {
      const nd = getNextData();
      const pref = nd.pref;
      if (pref && pref.isSplitShipment != null) {
        const split = pref.isSplitShipment === true || pref.isSplitShipment === 'true' || pref.isSplitShipment === 1 || pref.isSplitShipment === '1';
        return split ? 'v3' : 'v2';
      }
    } catch {}
    if (captured.__version === 'v3' || captured.__version === 'v2') return captured.__version;
    return 'v2';
  }

  function cartUrl(path) {
    return `${getCartApiRoot()}/api/Carts/${getCartVersion()}${path}`;
  }

  function savedV1Url(path) {
    return `${getCartApiRoot()}/api/Carts/v1${path}`;
  }

  // ---------- HTTP 封装 ----------
  async function apiRequest(method, url, bodyObj) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await nativeFetch.call(window, url, {
        method,
        credentials: 'include',
        headers: getCartHeaders(),
        body: bodyObj != null ? JSON.stringify(bodyObj) : undefined,
        signal: controller.signal,
      });
      let text = '';
      try { text = await res.text(); } catch {}
      let json = null;
      let invalidJson = false;
      const trimmed = String(text || '').trim();
      if (trimmed) {
        try { json = JSON.parse(trimmed); } catch { invalidJson = true; }
      }
      return { status: res.status, ok: res.ok && !invalidJson, json, text, invalidJson };
    } catch (err) {
      return {
        status: 0,
        ok: false,
        json: null,
        text: '',
        networkError: String(err && err.message ? err.message : err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function apiRequestWithRetry(method, url, bodyObj) {
    let last = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      const res = await apiRequest(method, url, bodyObj);
      last = res;
      if ((res.status === 503 || res.status === 429 || res.status === 0 || res.invalidJson) && attempt < RETRY_DELAYS.length) {
        await sleep(res.status === 429 ? RETRY_DELAYS[attempt] * 2 : RETRY_DELAYS[attempt]);
        continue;
      }
      return res;
    }
    return last || { status: 0, ok: false, json: null, text: '', networkError: '请求超时' };
  }

  function failureReason(res, fallback) {
    if (res.networkError) return `网络错误：${res.networkError}`;
    if (res.invalidJson) return '接口返回非 JSON 内容（可能被验证页拦截）';
    if (res.json) {
      if (typeof res.json.message === 'string' && res.json.message) return res.json.message;
      if (typeof res.json.applyFailedReason === 'string' && res.json.applyFailedReason) return res.json.applyFailedReason;
    }
    return fallback || `HTTP ${res.status}`;
  }

  function toProductId(value) {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  function getLineItems(cart) {
    if (!cart || typeof cart !== 'object') return [];
    if (Array.isArray(cart.lineItems)) return cart.lineItems;
    // 拆单发货（v3）购物车把商品放在 shipments[].lineItems 下
    if (Array.isArray(cart.shipments)) {
      const out = [];
      for (const s of cart.shipments) {
        if (s && Array.isArray(s.lineItems)) {
          for (const li of s.lineItems) if (li && typeof li === 'object') out.push(li);
        }
      }
      return out;
    }
    return [];
  }

  function lineProductId(l) {
    if (!l || typeof l !== 'object') return null;
    return toProductId(l.productId)
      || toProductId(l.productInfo && l.productInfo.product && l.productInfo.product.productId)
      || toProductId(l.productInfo && l.productInfo.product && l.productInfo.product.id);
  }

  function findLineItem(cart, productId) {
    return getLineItems(cart).find((l) => lineProductId(l) === productId) || null;
  }

  // 将完整购物车 JSON 压缩为可安全传回内容脚本的精简结构
  function moneyRound2(v) {
    return Math.round((Number(v) || 0) * 100) / 100;
  }

  // 纯函数：判断应用拆分后的结果是否需要回滚（供 applySpec 与离线单测复用）
  function shouldRollbackApplyResult(ctx) {
    const c = ctx || {};
    const reasons = [];
    const errors = Array.isArray(c.errors) ? c.errors : [];
    const missing = Array.isArray(c.missing) ? c.missing : [];
    const extra = Array.isArray(c.extra) ? c.extra : [];
    if (!c.cart) reasons.push('应用后无法读取购物车状态');
    if (missing.length > 0 || extra.length > 0) reasons.push('部分商品数量与拆分目标不一致');
    for (const e of errors) if (e) reasons.push(String(e));
    if (c.wantedCode) {
      if (!c.codeResult || c.codeResult.validApplied !== true) {
        const msg = c.codeResult && c.codeResult.message ? `：${c.codeResult.message}` : '';
        const r = `优惠码 ${c.wantedCode} 未生效${msg}`;
        if (!reasons.some((x) => x.includes('未生效'))) reasons.push(r);
      }
    } else if (c.codeRemovedOk === false) {
      reasons.push('原计划不用券但清除优惠码失败');
    }
    const cart = c.cart || {};
    const finalTotal = cart.orderTotalAmount != null && Number.isFinite(Number(cart.orderTotalAmount))
      ? Number(cart.orderTotalAmount)
      : (cart.cartTotal != null && Number.isFinite(Number(cart.cartTotal)) ? Number(cart.cartTotal) : null);
    const expTotal = c.expectedTotal != null && Number.isFinite(Number(c.expectedTotal)) && Number(c.expectedTotal) > 0
      ? Number(c.expectedTotal) : null;
    const beforeTotal = c.beforeCartTotal != null && Number.isFinite(Number(c.beforeCartTotal)) && Number(c.beforeCartTotal) > 0
      ? Number(c.beforeCartTotal) : null;
    if (finalTotal != null && expTotal != null) {
      const tol = Math.max(0.5, expTotal * 0.02);
      if (finalTotal > expTotal + tol) {
        reasons.push(`接口实测实付 ¥${finalTotal.toFixed(2)} 高于预测 ¥${expTotal.toFixed(2)}（超出容差）`);
      }
    }
    if (finalTotal != null && beforeTotal != null && expTotal != null && expTotal < beforeTotal - 0.05 && finalTotal >= beforeTotal - 0.005) {
      reasons.push(`应用后实付 ¥${finalTotal.toFixed(2)} 不比当前原购物车实付 ¥${beforeTotal.toFixed(2)} 更低，拆分无收益`);
    }
    const uniq = [];
    for (const r of reasons) if (!uniq.includes(r)) uniq.push(r);
    return { rollback: uniq.length > 0, reasons: uniq };
  }

  // 事务回滚：恢复全部原商品数量与原优惠码；绝不调用 removeFromSaved（不删用户原有稍后购买记录）
  async function rollbackApplySnapshot(snap) {
    const rbErrors = [];
    const rbNotes = [];
    const origList = snap.origList || [];

    const readCurMap = async () => {
      const st = await fetchCartState();
      if (!st.ok || !st.cart) return { ok: false, map: new Map(), cart: null };
      const map = new Map();
      for (const l of getLineItems(st.cart)) {
        const pid = lineProductId(l);
        if (pid == null) continue;
        map.set(String(pid), (map.get(String(pid)) || 0) + (Number(l.quantity) || 0));
      }
      return { ok: true, map, cart: st.cart };
    };

    // 1) 已不在购物车里的原商品：先从稍后购买加回；加不回则用商品加购接口兜底补齐
    let cur1 = await readCurMap();
    const missingPids = origList
      .filter((o) => !(cur1.map.get(o.key) > 0))
      .map((o) => o.pid);
    if (missingPids.length > 0) {
      await runForEach(missingPids, (ids) => addBackFromSaved(ids), () => {});
      await sleep(500);
      cur1 = await readCurMap();
      const stillMissing = origList.filter((o) => !(cur1.map.get(o.key) > 0));
      for (const o of stillMissing) {
        try { await addBackFromSaved([o.pid]); } catch {}
      }
      if (stillMissing.length > 0) {
        await sleep(400);
        cur1 = await readCurMap();
      }
    }

    // 2) 把所有原商品数量精确恢复为 origQty；仍不在车里的尝试接口加购
    cur1 = await readCurMap();
    for (const o of origList) {
      const nowQ = cur1.map.get(o.key) || 0;
      if (nowQ !== o.qty) {
        if (nowQ === 0) {
          const ar = await apiRequestWithRetry('POST', cartUrl('/catalog/lineItems'), {
            lineItems: [{ productId: o.pid, quantity: o.qty }],
          });
          if (!ar.ok) {
            await sleep(300);
            await apiRequestWithRetry('POST', cartUrl('/catalog/lineItems'), {
              lineItems: [{ productId: o.pid, quantity: o.qty }],
            });
          }
          await sleep(450);
        } else {
          const pr = await putQuantity(o.pid, o.qty);
          if (!pr.ok || Number(pr.actualQty) !== o.qty) {
            await sleep(350);
            const pr2 = await putQuantity(o.pid, o.qty);
            if (!pr2.ok) rbErrors.push(`回滚恢复商品 ${o.pid} 数量失败`);
          }
          await sleep(QTY_GAP_MS);
        }
      }
    }

    // 3) 恢复原优惠码（严格 validApplied 核验）或恢复为无券
    if (snap.origCode) {
      let okCode = false;
      for (let i = 0; i < 2; i++) {
        try {
          const c = await applyCouponCode(snap.origCode, snap.origCodeType != null ? snap.origCodeType : undefined);
          if (c.ok && c.applied && (c.applied.validApplied === true || (snap.origCodeType === 2 && Number(c.applied.couponCodeType) === 2))) {
            okCode = true;
            break;
          }
        } catch {}
        await sleep(300);
      }
      if (!okCode) rbErrors.push(`原优惠码 ${snap.origCode} 自动恢复失败，请手动重新输入`);
    } else {
      try {
        const rm = await removeCoupon();
        if (!rm.ok) {
          const rm2 = await removeCoupon();
          if (!rm2.ok) rbErrors.push('回滚清理试单优惠码失败');
        }
      } catch { rbErrors.push('回滚清理试单优惠码异常'); }
    }
    await sleep(350);

    // 4) 最终复核数量与优惠码
    const fin = await fetchCartState();
    let finalCart = fin.ok ? fin.cart : null;
    if (!finalCart) {
      rbErrors.push('回滚后读取购物车失败');
    } else {
      const finMap = new Map();
      for (const l of getLineItems(finalCart)) {
        const pid = lineProductId(l);
        if (pid == null) continue;
        finMap.set(String(pid), (finMap.get(String(pid)) || 0) + (Number(l.quantity) || 0));
      }
      for (const o of origList) {
        if ((finMap.get(o.key) || 0) !== o.qty) rbErrors.push(`回滚后商品 ${o.pid} 数量仍为 ${finMap.get(o.key) || 0}（原 ${o.qty}）`);
      }
      const odF = finalCart.orderDiscount || null;
      if (snap.origCode) {
        const odOk = odF && String(odF.couponCode || '').trim().toUpperCase() === snap.origCode
          && (odF.validApplied === true || Number(odF.couponCodeType) === 2 || Number(finalCart.appliedCouponCodeType) === 2);
        if (!odOk) rbErrors.push('回滚后原优惠码复核未生效');
      } else if (odF && odF.validApplied === true && Number(odF.couponCodeType) !== 2 && Number(finalCart.appliedCouponCodeType) !== 2) {
        rbErrors.push('回滚后仍有残留手工优惠码');
      }
    }
    if (snap.hadMovedOrParked) {
      rbNotes.push('商品数量和原优惠码已还原；为防误删您的原有「稍后购买」商品，回滚未自动删除稍后购买记录，如有重复暂存项可在购物车页稍后购买列表手动移除');
    }
    return { rolledBackOk: rbErrors.length === 0, rbErrors, rbNotes, finalCart };
  }

  function compactCart(cart) {
    if (!cart || typeof cart !== 'object') return null;
    const li = getLineItems(cart);
    const duty = cart.dutyAndTax && cart.dutyAndTax.dutiesAndTaxes ? cart.dutyAndTax.dutiesAndTaxes : null;
    const smList = Array.isArray(cart.shippingMethodList) ? cart.shippingMethodList.filter(Boolean) : [];
    const sm = smList.find((m) => m && m.isSelected) || smList[0] || null;
    const od = cart.orderDiscount || null;
    const numOrNull = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
    const thFromCart = numOrNull(cart.freeShippingLocalCurrencyThreshold);
    const thFromSm = sm ? numOrNull(sm.freeShippingLocalCurrencyThreshold) : null;
    const firstLine = li[0] || null;
    // 超重/超承运金额上限时 shippingTotalDecimal 会返回 0，但配送方式不可用（unavailNotes 非空或 availableStatus 非 0），绝不能当成免邮！
    const smUnavailable = !!(sm && (
      sm.unavailNotes != null ||
      (sm.availableStatus != null && Number(sm.availableStatus) !== 0)
    ));
    const isFreeShip = !smUnavailable && (sm && typeof sm.isFree === 'boolean'
      ? sm.isFree
      : (numOrNull(cart.shippingTotalDecimal) === 0 && li.length > 0));
    const stripHtml = (x) => String(x == null ? '' : x).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const smReasons = sm && sm.unavailNotes && Array.isArray(sm.unavailNotes.reasons)
      ? sm.unavailNotes.reasons.map(stripHtml).filter(Boolean) : [];
    const smTexts = [];
    if (sm) {
      if (Array.isArray(sm.shippingRules)) smTexts.push(...sm.shippingRules.map(stripHtml).filter(Boolean));
      if (Array.isArray(sm.additionalInfoList)) smTexts.push(...sm.additionalInfoList.map(stripHtml).filter(Boolean));
    }
    const odEs = od && od.eligibleSubtotal && typeof od.eligibleSubtotal === 'object'
      ? od.eligibleSubtotal.amount : (od ? od.eligibleSubtotalRawAmount : null);
    const odEligibleSub = typeof odEs === 'string'
      ? (Number(odEs.replace(/[^0-9.]/g, '')) || null)
      : numOrNull(odEs);
    return {
      currencyCode: cart.currencyCode || inferCurrencyCode(cart, sm, firstLine),
      country: cart.country && cart.country.countryCode ? String(cart.country.countryCode) : '',
      languageCode: cart.languageCode || '',
      subTotal: numOrNull(cart.subTotalRawAmount),
      adjustedSubTotal: numOrNull(cart.adjustedSubTotalRawAmount),
      cartTotal: numOrNull(cart.orderTotalAmount),
      cartTotalText: cart.cartTotal != null ? String(cart.cartTotal) : null,
      shippingTotal: cart.shippingTotal != null ? String(cart.shippingTotal) : null,
      shippingTotalDecimal: numOrNull(cart.shippingTotalDecimal),
      shippingFree: isFreeShip,
      shippingMethodFree: sm && typeof sm.isFree === 'boolean' ? sm.isFree : null,
      shippingFreeDisplayName: sm && sm.shippingFreeDisplayName ? String(sm.shippingFreeDisplayName) : null,
      freeShippingRatio: numOrNull(cart.freeShippingRatio),
      freeShippingThreshold: (thFromCart && thFromCart > 0) ? thFromCart : ((thFromSm && thFromSm > 0) ? thFromSm : null),
      shippingFee: smUnavailable ? null : (sm && sm.shippingCost ? numOrNull(sm.shippingCost.rawAmount) : numOrNull(cart.shippingTotalDecimal)),
      shippingUnavailable: smUnavailable,
      proceedToCheckout: typeof cart.proceedToCheckout === 'boolean' ? cart.proceedToCheckout : null,
      weightKg: numOrNull(cart.weightTotalKg),
      shippingLimitReasons: smReasons.join(' ｜ ').slice(0, 500),
      shippingAdditionalText: smTexts.join(' ').slice(0, 600),
      promoCode: (Number(cart.appliedCouponCodeType) === 3 && (!od || od.validApplied !== true)) ? null : (cart.promoCode || (od && od.couponCode) || null),
      promoCodeType: od && od.couponCodeType != null
        ? Number(od.couponCodeType)
        : (cart.appliedCouponCodeType === 1 || cart.appliedCouponCodeType === 2 ? Number(cart.appliedCouponCodeType) : null),
      appliedCouponCodeType: cart.appliedCouponCodeType != null ? Number(cart.appliedCouponCodeType) : null,
      promoDiscount: od ? {
        couponCode: od.couponCode || null,
        couponCodeType: od.couponCodeType != null ? Number(od.couponCodeType) : null,
        rawAmount: numOrNull(od.rawAmount) || 0,
        validApplied: !!od.validApplied,
        appliedToProductsCount: numOrNull(od.appliedToProductsCount) || 0,
        discountMessage: od.discountMessage || '',
        discountText: od.discountText || '',
        tooltipTitle: od.discountMessageToolTip && od.discountMessageToolTip.title ? od.discountMessageToolTip.title : '',
        tooltipTexts: od.discountMessageToolTip && Array.isArray(od.discountMessageToolTip.contents)
          ? od.discountMessageToolTip.contents.map((c) => c.text || c.textKey || '').filter(Boolean).join('；').slice(0, 300)
          : '',
        eligibleSubtotal: odEligibleSub,
        reasonKeys: od.discountMessageToolTip && Array.isArray(od.discountMessageToolTip.contents)
          ? od.discountMessageToolTip.contents.map((c) => c.textKey || '').filter(Boolean).join(' ').slice(0, 200)
          : '',
      } : null,
      invalidPromoCodeMessage: cart.invalidPromoCodeMessage || null,
      toastType: cart.toastType != null ? cart.toastType : null,
      cartDiscount: Array.isArray(cart.cartDiscount) ? cart.cartDiscount.map((cd) => ({
        discountType: cd.discountType,
        discountValue: cd.discountValue != null ? Number(cd.discountValue) : null,
        discountValueType: cd.discountValueType,
        discountMessage: cd.discountMessage || '',
        eligibleMessage: cd.eligibleMessage || '',
        warningMsg: cd.warningMessage && cd.warningMessage.warningMsg ? cd.warningMessage.warningMsg : '',
        appliedToProductsCount: cd.appliedToProductsCount != null ? Number(cd.appliedToProductsCount) : 0,
      })) : [],
      autoPromoCode: cart.autoPromoCode ? { code: cart.autoPromoCode.code || '', message: cart.autoPromoCode.message || '' } : null,
      promoProgressBar: cart.promoProgressBar ? {
        code: cart.promoProgressBar.code || '',
        message: cart.promoProgressBar.message || '',
        tooltip: cart.promoProgressBar.tooltip || '',
      } : null,
      duty: duty ? {
        content: duty.content || '',
        discountAmount: numOrNull(duty.discountAmount) || 0,
        rawAmount: numOrNull(duty.rawAmount) || 0,
      } : null,
      taxFreeThreshold: numOrNull(cart.taxFreeLocalCurrencyThreshold != null ? cart.taxFreeLocalCurrencyThreshold : (duty && duty.taxFreeThreshold != null ? duty.taxFreeThreshold : null)),
      lineItems: li.map((l) => {
        const info = l.productInfo || {};
        const prod = info.product || {};
        const rawDiscounts = Array.isArray(l.lineItemDiscounts)
          ? l.lineItemDiscounts
          : (Array.isArray(l.lineItemDiscount) ? l.lineItemDiscount : []);
        return {
          productId: lineProductId(l),
          quantity: Number(l.quantity) || 0,
          // v2 显式 selected:false 才是未勾选；v3 行无 selected 键（undefined !== false => true），不能误判未勾选
          selected: l.selected !== false,
          title: l.displayName || info.displayName || prod.displayName || l.title || '',
          brandName: l.brandName || info.brandName || '',
          brandCode: l.brandCode || prod.brandCode || '',
          partNumber: l.partNumber || info.partNumber || prod.partNumber || '',
          // productInfo.weightKg 为单件公斤数（productInfo.weight 为磅数），转公斤兜底，缺省为 null 不约束
          unitWeightKg: numOrNull(info.weightKg) != null
            ? numOrNull(info.weightKg)
            : (numOrNull(info.weight) != null ? moneyRound2(numOrNull(info.weight) / 2.20462262) : null),
          listPrice: numOrNull(l.listPriceRawAmount) || 0,
          priceRawAmount: numOrNull(l.priceRawAmount) || 0,
          adjustedTotal: numOrNull(l.adjustedTotalRawAmount) || 0,
          maxAvailableQuantity: numOrNull(l.maxAvailableQuantity),
          minBuyQuantity: numOrNull(l.minBuyQuantity),
          available: !(l.isOutOfStock || l.isDiscontinued || l.isInUnavailableGroup || l.isAvailable === false),
          // 仅显式活动参与证据为 true；绝不按品牌名猜测（购物车行无该布尔字段时恒 false，保守不虚报活动免邮）
          qual: l.promoFreeShippingQual === true || l.brandPromoQual === true || l.freeShippingQual === true,
          discounts: rawDiscounts.map((d) => ({
            type: d.discountType,
            amount: Number(d.amount) || 0,
            value: d.discountValue != null ? Number(d.discountValue) : null,
            valueType: d.discountValueType,
            displayType: d.discountDisplayType || '',
            message: d.discountMessage || '',
          })),
        };
      }),
    };
  }

  async function fetchCartState() {
    const res = await apiRequestWithRetry('GET', cartUrl(''), null);
    if (!res.ok || !res.json || typeof res.json !== 'object' || Array.isArray(res.json)) {
      return { ok: false, status: res.status, reason: failureReason(res) };
    }
    return { ok: true, status: res.status, cart: res.json };
  }

  // ---------- 更新单个商品数量 ----------
  async function putQuantity(productId, quantity) {
    const res = await apiRequestWithRetry('PUT', cartUrl('/lineitem'), { productId, quantity });
    if (res.ok && res.json && typeof res.json === 'object') {
      let actualQty = quantity;
      const line = findLineItem(res.json, productId);
      if (line) {
        const n = Number(line.quantity);
        if (Number.isFinite(n)) actualQty = n;
      }
      return {
        productId,
        ok: true,
        status: res.status,
        actualQty,
        ...(actualQty !== quantity ? { reason: `库存限制，实际数量为 ${actualQty}` } : {}),
      };
    }
    return { productId, ok: false, status: res.status, reason: failureReason(res) };
  }

  // ---------- 优惠码接口 ----------
  async function removeCoupon() {
    let isReferral = false;
    let hasPromoPart = false;
    let hasIndependentRewards = false;
    try {
      const cur = await fetchCartState();
      if (cur.ok && cur.cart) {
        const od = cur.cart.orderDiscount;
        const rootType = cur.cart.appliedCouponCodeType != null ? Number(cur.cart.appliedCouponCodeType) : null;
        if (od) hasPromoPart = Number(od.couponCodeType) !== 2;
        if ((od && Number(od.couponCodeType) === 2) || (!od && rootType === 2)) isReferral = true;
        const rwTotal = Number(cur.cart.rewardsDiscountsTotal);
        if (Number.isFinite(rwTotal) && rwTotal > 0) {
          hasIndependentRewards = true;
          isReferral = true;
        }
      }
    } catch {}
    let res;
    if (isReferral) {
      res = await apiRequestWithRetry('DELETE', cartUrl('/rewardsDiscountCode'), null);
      if (!res.ok && !hasPromoPart) {
        res = await apiRequestWithRetry('DELETE', cartUrl('/promoCode'), null);
      }
      if (hasPromoPart || hasIndependentRewards) {
        // 普通促销券与独立 rewards 并存时两类都删，避免残留折扣污染后续试码
        const pr = await apiRequestWithRetry('DELETE', cartUrl('/promoCode'), null);
        if (hasPromoPart && !res.ok && pr.ok) res = pr;
      }
    } else {
      res = await apiRequestWithRetry('DELETE', cartUrl('/promoCode'), null);
    }
    if (res.ok) return { ok: true, status: res.status, cart: res.json || null };
    return { ok: false, status: res.status, reason: failureReason(res), cart: null };
  }

  async function applyCouponCode(code, codeType) {
    const body = { couponCode: code, isChallenge: false };
    const ct = Number(codeType);
    if (ct === 1 || ct === 2) body.couponCodeType = ct;
    const res = await apiRequestWithRetry('POST', cartUrl('/applyCoupon'), body);
    if (res.ok && res.json && typeof res.json === 'object') {
      const od = res.json.orderDiscount || null;
      const rewardsApplied = ct === 2 && Number(res.json.appliedCouponCodeType) === 2 && !(od && od.validApplied === false);
      return {
        ok: true,
        status: res.status,
        applied: od ? {
          code: od.couponCode || code,
          validApplied: !!od.validApplied || rewardsApplied,
          rawAmount: Number(od.rawAmount) || 0,
          appliedToProductsCount: Number(od.appliedToProductsCount) || 0,
          message: od.discountMessage || res.json.invalidPromoCodeMessage || '',
          invalidMessage: res.json.invalidPromoCodeMessage || null,
          toastType: res.json.toastType != null ? res.json.toastType : null,
          couponCodeType: od.couponCodeType != null ? Number(od.couponCodeType) : (ct || null),
        } : {
          code,
          validApplied: rewardsApplied,
          rawAmount: 0,
          appliedToProductsCount: 0,
          message: rewardsApplied ? '奖励折扣已生效' : (res.json.invalidPromoCodeMessage || ''),
          invalidMessage: rewardsApplied ? null : (res.json.invalidPromoCodeMessage || null),
          toastType: res.json.toastType != null ? res.json.toastType : null,
          couponCodeType: ct || null,
        },
        cart: res.json,
      };
    }
    return { ok: false, status: res.status, reason: failureReason(res), applied: null, cart: null };
  }

  // ---------- 稍后购买相关操作 ----------
  async function addToSavedForLater(productIds) {
    return apiRequestWithRetry('POST', savedV1Url('/savedForLater/products'), { productIds });
  }

  async function removeCartLineItems(productIds) {
    const lineItems = getCartVersion() === 'v3'
      ? productIds.map((productId) => ({ productId }))
      : productIds;
    return apiRequestWithRetry('DELETE', cartUrl('/lineitems/products'), {
      lineItems,
      sourceModule: 'CartLists',
    });
  }

  async function addBackFromSaved(productIds) {
    return apiRequestWithRetry('POST', cartUrl('/lineItems/savedForLater'), {
      productIds,
      keepSelectState: false,
    });
  }

  async function removeFromSaved(productIds) {
    return apiRequestWithRetry('DELETE', savedV1Url('/savedForLater/products'), { productIds });
  }

  async function runForEach(productIds, fn, onItemError) {
    if (productIds.length === 0) return;
    const batch = await fn(productIds);
    if (batch.ok) return;
    if (productIds.length === 1) {
      onItemError(productIds[0], batch);
      return;
    }
    for (const pid of productIds) {
      const one = await fn([pid]);
      if (!one.ok) onItemError(pid, one);
      await sleep(150);
    }
  }

  // ---------- 应用拆单（可带指定优惠码） ----------
  // spec.items: [{ productId, quantity, currentQty }]
  //   quantity > 0：该拆单要购买的数量；quantity === 0：移出购物车（暂存到「稍后购买」）
  // spec.code: 该拆单选定的优惠码（可空；为空时移除当前优惠码）
  try { window.__applySpecPureTest = { shouldRollbackApplyResult, compactCart }; } catch {}
  async function applySpec(spec) {
    const errors = [];
    const qtyResults = [];
    const parkedSurplus = [];
    const movedOut = [];
    const savedOkList = [];
    const rawItems = Array.isArray(spec && spec.items) ? spec.items : [];
    const wantedCode = spec && typeof spec.code === 'string' && spec.code.trim() ? spec.code.trim().toUpperCase() : null;
    const emptyResult = (extra) => ({
      ok: false,
      errors,
      qtyResults: [],
      missing: [],
      extra: [],
      movedOut: [],
      parkedSurplus: [],
      savedOk: [],
      codeResult: null,
      cart: null,
      ...extra,
    });
    if (wantedCode && !/^[A-Z0-9]{3,20}$/.test(wantedCode)) {
      errors.push('无效的优惠码格式');
      return emptyResult();
    }
    // 校验并按 productId 去重，防止同一商品出现冲突的 PUT/重复移出
    const itemMap = new Map();
    for (const raw of rawItems) {
      const pid = toProductId(raw && raw.productId);
      if (pid == null) { errors.push(`无效的商品编号：${raw && raw.productId}`); continue; }
      const targetQty = Number(raw.quantity);
      if (!Number.isInteger(targetQty) || targetQty < 0 || targetQty > 999) {
        errors.push(`商品 ${pid} 的目标数量无效：${raw.quantity}`);
        continue;
      }
      let currentQty = Number(raw.currentQty);
      if (!Number.isFinite(currentQty) || currentQty < 0) currentQty = null;
      const prev = itemMap.get(pid);
      if (prev) {
        if (prev.quantity !== targetQty) errors.push(`商品 ${pid} 重复出现且目标数量冲突`);
        continue;
      }
      itemMap.set(pid, { productId: pid, quantity: targetQty, currentQty });
    }
    if (errors.length > 0) return emptyResult();
    const items = Array.from(itemMap.values());
    const startedAt = Date.now();
    const deadlineExceeded = () => Date.now() - startedAt > MUTATION_DEADLINE_MS;

    // 0) 开始前快照原购物车（读取失败则不动车，绝不盲改）
    const beforeState = await fetchCartState();
    if (!beforeState.ok || !beforeState.cart) {
      errors.push(`拆分前读取购物车失败，未执行任何修改：${beforeState.reason || beforeState.status || '未知原因'}`);
      return emptyResult({ errors });
    }
    const origLineList = getLineItems(beforeState.cart);
    const origListMap = new Map();
    for (const l of origLineList) {
      const pid = lineProductId(l);
      if (pid == null) continue;
      const k = String(pid);
      origListMap.set(k, (origListMap.get(k) || 0) + (Number(l.quantity) || 0));
    }
    const origList = [];
    for (const [key, qty] of origListMap.entries()) {
      origList.push({ key, pid: toProductId(key) != null ? toProductId(key) : key, qty });
    }
    const bOd = beforeState.cart.orderDiscount || null;
    const bRootCt = beforeState.cart.appliedCouponCodeType != null ? Number(beforeState.cart.appliedCouponCodeType) : null;
    const origCode = origList.length >= 0 && (
      bRootCt === 1 || bRootCt === 2 || (bOd && bOd.validApplied === true && bRootCt !== 3)
    ) && bOd && bOd.couponCode ? String(bOd.couponCode).trim().toUpperCase() : null;
    const origCodeType = origCode
      ? (bOd.couponCodeType != null ? Number(bOd.couponCodeType) : (bRootCt === 2 ? 2 : 1))
      : null;
    const beforeCartTotal = beforeState.cart.orderTotalAmount != null && Number.isFinite(Number(beforeState.cart.orderTotalAmount))
      ? Number(beforeState.cart.orderTotalAmount)
      : (beforeState.cart.cartTotal != null && Number.isFinite(Number(beforeState.cart.cartTotal)) ? Number(beforeState.cart.cartTotal) : null);

    // 1) 调整拆单内商品数量
    for (const it of items) {
      const pid = it.productId;
      const targetQty = it.quantity;
      if (!(targetQty > 0)) continue;
      const currentQty = it.currentQty;
      if (Number.isInteger(targetQty) && targetQty !== currentQty) {
        if (deadlineExceeded()) { errors.push('操作耗时过长，已中止后续步骤，请刷新页面核对购物车'); break; }
        const r = await putQuantity(pid, targetQty);
        qtyResults.push(r);
        if (r.ok) {
          const actualQty = Number.isFinite(Number(r.actualQty)) ? Number(r.actualQty) : targetQty;
          if (actualQty !== targetQty) {
            errors.push(`商品 ${pid} 库存限制：目标 ${targetQty}，实际 ${actualQty}`);
          }
          if (currentQty == null || actualQty < currentQty) parkedSurplus.push(pid);
        } else {
          errors.push(`商品 ${pid} 的数量更新失败：${r.reason || r.status}`);
        }
        await sleep(QTY_GAP_MS);
      } else {
        qtyResults.push({ productId: pid, ok: true, status: 'skipped', actualQty: targetQty });
      }
    }

    // 2) 不在本次拆单内的商品移到「稍后购买」
    const requestedMovedOut = items.filter((it) => !(it.quantity > 0)).map((it) => it.productId);
    const currentQtyMap = new Map();
    for (const it of items) currentQtyMap.set(it.productId, it.currentQty);
    if (requestedMovedOut.length > 0 && deadlineExceeded()) {
      errors.push('操作耗时过长，已跳过移出商品步骤，请刷新页面核对购物车');
    } else if (requestedMovedOut.length > 0) {
      // 只有确认已移入「稍后购买」且已从购物车移除成功的商品才算真正移出，避免丢商品
      const toSaveOk = [];
      const batchSave = await addToSavedForLater(requestedMovedOut);
      if (batchSave.ok) {
        toSaveOk.push(...requestedMovedOut);
      } else if (requestedMovedOut.length === 1) {
        errors.push(`商品 ${requestedMovedOut[0]} 移入「稍后购买」失败：${failureReason(batchSave)}`);
      } else {
        for (const pid of requestedMovedOut) {
          const one = await addToSavedForLater([pid]);
          if (one.ok) toSaveOk.push(pid);
          else errors.push(`商品 ${pid} 移入「稍后购买」失败：${failureReason(one)}`);
          await sleep(150);
        }
      }
      for (const pid of requestedMovedOut) {
        if (!toSaveOk.includes(pid)) {
          errors.push(`商品 ${pid} 未成功移入「稍后购买」，已保留在购物车中`);
        }
      }
      if (toSaveOk.length > 0) {
        const removeFail = [];
        await runForEach(
          toSaveOk,
          (ids) => removeCartLineItems(ids),
          (pid, res) => {
            removeFail.push(pid);
            errors.push(`商品 ${pid} 移出购物车失败：${failureReason(res)}`);
          }
        );
        // 移出购物车失败的：尝试撤销刚才的暂存，避免同时留在购物车和稍后购买
        for (const pid of removeFail) {
          try { await removeFromSaved([pid]); } catch {}
        }
        for (const pid of toSaveOk) {
          if (!removeFail.includes(pid)) {
            movedOut.push(pid);
            if (!savedOkList.includes(pid)) savedOkList.push(pid);
          }
        }
      }
    }

    // 3) 为有剩余份数的商品在「稍后购买」中暂存一份
    const requestedSurplus = Array.from(new Set(parkedSurplus));
    const actualParkedSurplus = [];
    for (const pid of requestedSurplus) {
      if (deadlineExceeded()) { errors.push('操作耗时过长，已中止后续步骤，请刷新页面核对购物车'); break; }
      const r = await addToSavedForLater([pid]);
      if (!r.ok) {
        errors.push(`商品 ${pid} 暂存到「稍后购买」失败：${failureReason(r)}`);
        // 暂存失败时回滚数量，避免未买完的份数凭空丢失
        const prevQty = currentQtyMap.get(pid);
        if (Number.isInteger(prevQty) && prevQty > 0) {
          const rb = await putQuantity(pid, prevQty);
          if (rb.ok) errors.push(`商品 ${pid} 已回滚为原数量 ${rb.actualQty != null ? rb.actualQty : prevQty}`);
          else errors.push(`商品 ${pid} 数量回滚失败：${rb.reason || rb.status}`);
        }
      } else {
        actualParkedSurplus.push(pid);
        if (!savedOkList.includes(pid)) savedOkList.push(pid);
      }
      await sleep(150);
    }

    // 4) 应用或清除优惠码
    let codeResult = null;
    if (deadlineExceeded()) {
      errors.push('操作耗时过长，已跳过优惠码处理，请刷新页面核对购物车');
    } else if (wantedCode) {
      const c = await applyCouponCode(wantedCode, spec.codeType != null ? Number(spec.codeType) : undefined);
      if (!c.ok) {
        errors.push(`优惠码 ${wantedCode} 应用失败：${c.reason || c.status}`);
        codeResult = { code: wantedCode, validApplied: false, rawAmount: 0, message: c.reason || '' };
      } else {
        codeResult = {
          code: wantedCode,
          validApplied: !!(c.applied && c.applied.validApplied),
          rawAmount: c.applied ? c.applied.rawAmount : 0,
          message: c.applied ? (c.applied.invalidMessage || c.applied.message) : '',
        };
        if (!codeResult.validApplied) {
          errors.push(`优惠码 ${wantedCode} 在该订单中未生效${codeResult.message ? `：${codeResult.message}` : ''}`);
        }
      }
    } else {
      const rm = await removeCoupon();
      if (!rm.ok) errors.push(`清除原有优惠码失败：${rm.reason || rm.status}`);
    }

    // 5) 读取最终购物车状态并校验
    const stateRes = await fetchCartState();
    if (!stateRes.ok) errors.push(`读取购物车状态失败：${stateRes.reason}`);
    const cart = stateRes.ok ? stateRes.cart : null;
    const actualItems = getLineItems(cart);
    const missing = [];
    const extra = [];
    if (cart) {
      const actualMap = new Map();
      for (const l of actualItems) {
        const pid = lineProductId(l);
        if (pid != null) actualMap.set(pid, (actualMap.get(pid) || 0) + (Number(l.quantity) || 0));
      }
      for (const it of items) {
        const pid = it.productId;
        const targetQty = it.quantity;
        const actualQty = actualMap.get(pid) || 0;
        if (targetQty > 0) {
          const qRes = qtyResults.find((q) => q.productId === pid);
          const expectedQty = qRes && Number.isFinite(Number(qRes.actualQty)) ? Number(qRes.actualQty) : targetQty;
          if (actualQty !== expectedQty) missing.push(String(pid));
        } else if (actualQty > 0) {
          extra.push(String(pid));
        }
      }
      const specifiedPids = new Set(items.map((it) => it.productId));
      for (const l of actualItems) {
        const pid = lineProductId(l);
        if (pid != null && !specifiedPids.has(pid) && (Number(l.quantity) || 0) > 0) {
          extra.push(String(pid));
        }
      }
    }
    if (missing.length > 0) errors.push(`以下商品数量与目标不一致：${missing.join('、')}`);
    if (extra.length > 0) errors.push(`以下商品本应移出购物车但仍存在：${extra.join('、')}`);

    const rbCheck = shouldRollbackApplyResult({
      wantedCode,
      codeResult,
      errors,
      missing,
      extra,
      cart,
      expectedTotal: spec.expectedTotal,
      beforeCartTotal,
    });
    if (rbCheck.rollback) {
      const rb = await rollbackApplySnapshot({
        origList,
        origCode,
        origCodeType,
        hadMovedOrParked: movedOut.length > 0 || actualParkedSurplus.length > 0,
      });
      const finalOk = rb.rolledBackOk;
      return {
        ok: false,
        rolledBack: true,
        rolledBackOk: finalOk,
        rollbackReasons: rbCheck.reasons,
        rollbackErrors: rb.rbErrors,
        rollbackNotes: rb.rbNotes,
        errors: Array.from(new Set(errors.concat(rbCheck.reasons))),
        qtyResults,
        missing,
        extra,
        movedOut: movedOut.map(String),
        parkedSurplus: actualParkedSurplus.map(String),
        savedOk: Array.from(new Set(savedOkList)).map(String),
        codeResult,
        cart: compactCart(rb.finalCart || cart),
      };
    }

    return {
      ok: errors.length === 0 && missing.length === 0 && extra.length === 0 && !!cart,
      rolledBack: false,
      errors,
      qtyResults,
      missing,
      extra,
      movedOut: movedOut.map(String),
      parkedSurplus: actualParkedSurplus.map(String),
      savedOk: Array.from(new Set(savedOkList)).map(String),
      codeResult,
      cart: compactCart(cart),
    };
  }

  // ---------- 恢复上次拆单移出的商品 ----------
  async function restoreSpec(spec) {
    const errors = [];
    const before = await fetchCartState();
    if (!before.ok) {
      return {
        ok: false,
        errors: [`读取购物车状态失败：${before.reason || before.status || '未知错误'}`],
        addedBack: [],
        itemResults: [],
        cart: null,
      };
    }
    const currentMap = new Map();
    for (const l of getLineItems(before.cart)) {
      const pid = lineProductId(l);
      if (pid != null) currentMap.set(pid, (currentMap.get(pid) || 0) + (Number(l.quantity) || 0));
    }
    const rawItems = Array.isArray(spec && spec.items) ? spec.items : [];
    const planMap = new Map();
    for (const raw of rawItems) {
      const pid = toProductId(raw && raw.productId);
      if (pid == null) { errors.push(`无效的商品编号：${raw && raw.productId}`); continue; }
      const originalQty = Math.max(1, Math.floor(Number(raw.originalQty) || 1));
      const splitQty = Math.max(0, Math.floor(Number(raw.splitQty) || 0));
      if (splitQty >= originalQty) continue;
      if (planMap.has(pid)) { errors.push(`商品 ${pid} 重复出现`); continue; }
      const remain = originalQty - splitQty;
      const present = currentMap.has(pid);
      const curQty = present ? currentMap.get(pid) : 0;
      let targetQty = null;
      const givenTarget = Number(raw.targetQty);
      if (Number.isInteger(givenTarget) && givenTarget > 0) {
        targetQty = givenTarget;
      } else if (splitQty === 0) {
        targetQty = originalQty;
      } else if (present) {
        // 购物车里还有该商品：qty==splitQty 视为结算前撤销；其它已部分恢复的情况以剩余应补数量为准
        if (curQty === splitQty) targetQty = originalQty;
        else if (curQty === originalQty) targetQty = originalQty;
        else targetQty = Math.max(curQty, remain);
      } else {
        targetQty = remain;
      }
      planMap.set(pid, {
        productId: pid,
        originalQty,
        splitQty,
        targetQty,
        needsAddBack: !present && targetQty > 0,
        addOk: false,
        restored: false,
        removedSaved: false,
        errors: [],
      });
    }
    if (planMap.size === 0) {
      return { ok: errors.length === 0, errors, addedBack: [], itemResults: [], cart: compactCart(before.cart) };
    }
    const plans = Array.from(planMap.values());
    const addedBack = [];
    const startedAt = Date.now();
    const deadlineExceeded = () => Date.now() - startedAt > 180000;

    // 1) 先把需要补回的商品从「稍后购买」移回购物车；失败的保留在稍后购买，绝不提前清理
    const toAdd = plans.filter((p) => p.needsAddBack).map((p) => p.productId);
    if (toAdd.length > 0) {
      const batch = await addBackFromSaved(toAdd);
      if (batch.ok) {
        for (const p of plans) {
          if (p.needsAddBack) { p.addOk = true; addedBack.push(p.productId); }
        }
      } else {
        for (const pid of toAdd) {
          if (deadlineExceeded()) {
            planMap.get(pid).errors.push(`商品 ${pid} 移回购物车超时已中止`);
            continue;
          }
          const one = await addBackFromSaved([pid]);
          const p = planMap.get(pid);
          if (one.ok) { p.addOk = true; addedBack.push(pid); }
          else p.errors.push(`商品 ${pid} 移回购物车失败：${failureReason(one)}`);
          await sleep(150);
        }
      }
      if (addedBack.length > 0) await sleep(700);
    }

    // 2) 读取当前购物车并按每项目标数量调整
    const mid = await fetchCartState();
    if (!mid.ok) errors.push(`读取购物车状态失败：${mid.reason}`);
    if (mid.ok) {
      const midMap = new Map();
      for (const l of getLineItems(mid.cart)) {
        const pid = lineProductId(l);
        if (pid != null) midMap.set(pid, (midMap.get(pid) || 0) + (Number(l.quantity) || 0));
      }
      for (const p of plans) {
        if (p.needsAddBack && !p.addOk) continue;
        if (!midMap.has(p.productId)) {
          p.errors.push(`商品 ${p.productId} 不在购物车中`);
          continue;
        }
        const curQty = midMap.get(p.productId);
        if (curQty !== p.targetQty) {
          if (deadlineExceeded()) {
            p.errors.push(`商品 ${p.productId} 数量恢复超时已中止`);
            continue;
          }
          const r = await putQuantity(p.productId, p.targetQty);
          if (!r.ok) {
            p.errors.push(`商品 ${p.productId} 数量恢复失败：${r.reason || r.status}`);
          } else {
            const actualQty = Number.isFinite(Number(r.actualQty)) ? Number(r.actualQty) : p.targetQty;
            if (actualQty !== p.targetQty) {
              p.errors.push(`商品 ${p.productId} 库存限制，实际数量为 ${actualQty}，期望 ${p.targetQty}`);
            }
          }
          await sleep(QTY_GAP_MS);
        }
      }
    }

    // 3) 最终校验：只有确认已恢复且数量正确的商品才清理「稍后购买」记录
    const final = await fetchCartState();
    if (!final.ok) errors.push(`读取购物车状态失败：${final.reason}`);
    if (final.ok) {
      const finalMap = new Map();
      for (const l of getLineItems(final.cart)) {
        const pid = lineProductId(l);
        if (pid != null) finalMap.set(pid, (finalMap.get(pid) || 0) + (Number(l.quantity) || 0));
      }
      for (const p of plans) {
        const present = finalMap.has(p.productId);
        const curQty = present ? finalMap.get(p.productId) : 0;
        const okQty = present && curQty === p.targetQty;
        if (okQty && p.errors.length === 0) {
          p.restored = true;
        } else {
          if (!present) p.errors.push(`商品 ${p.productId} 恢复后不在购物车中`);
          else if (curQty !== p.targetQty) p.errors.push(`商品 ${p.productId} 恢复后数量为 ${curQty}，期望 ${p.targetQty}`);
        }
      }
      const removable = plans.filter((p) => p.restored).map((p) => p.productId);
      if (removable.length > 0) {
        const removedSet = new Set();
        const r = await removeFromSaved(removable);
        if (r.ok) {
          for (const pid of removable) removedSet.add(pid);
        } else if (removable.length === 1) {
          planMap.get(removable[0]).errors.push(`从「稍后购买」清理失败：${failureReason(r)}`);
        } else {
          for (const pid of removable) {
            if (deadlineExceeded()) {
              planMap.get(pid).errors.push(`商品 ${pid} 清理稍后购买超时已中止`);
              continue;
            }
            const one = await removeFromSaved([pid]);
            if (one.ok) removedSet.add(pid);
            else planMap.get(pid).errors.push(`商品 ${pid} 从「稍后购买」清理失败：${failureReason(one)}`);
            await sleep(120);
          }
        }
        for (const pid of removable) {
          if (removedSet.has(pid)) planMap.get(pid).removedSaved = true;
        }
      }
    }
    const itemResults = plans.map((p) => ({
      productId: p.productId,
      targetQty: p.targetQty,
      restored: p.restored,
      removedSaved: p.removedSaved,
      errors: p.errors.slice(),
    }));
    for (const p of plans) for (const e of p.errors) errors.push(e);
    const complete = plans.every((p) => p.restored && p.removedSaved);
    return {
      ok: errors.length === 0 && complete,
      errors,
      addedBack: addedBack.map(String),
      itemResults,
      cart: compactCart(final.ok ? final.cart : null),
    };
  }

  // ---------- 统一消息入口 ----------
  async function handleRequest(type, spec) {
    if (type === 'apply') return applySpec(spec);
    if (type === 'restore') return restoreSpec(spec);
    if (type === 'getCartState') {
      const s = await fetchCartState();
      return { ok: s.ok, status: s.status, reason: s.reason || null, cart: s.ok ? compactCart(s.cart) : null };
    }
    if (type === 'removeCoupon') {
      const r = await removeCoupon();
      let cart = r.cart;
      if (!cart) {
        const s = await fetchCartState();
        cart = s.ok ? s.cart : null;
      }
      return { ok: r.ok, status: r.status, reason: r.reason || null, cart: compactCart(cart) };
    }
    if (type === 'applyCoupon') {
      const code = spec && spec.code ? String(spec.code).trim().toUpperCase() : '';
      if (!code) return { ok: false, status: 0, reason: '优惠码为空', applied: null, cart: null };
      const r = await applyCouponCode(code, spec && spec.codeType);
      let cart = r.cart;
      if (!cart) {
        const s = await fetchCartState();
        cart = s.ok ? s.cart : null;
      }
      return { ok: r.ok, status: r.status, reason: r.reason || null, applied: r.applied || null, cart: compactCart(cart) };
    }
    throw new Error(`未知请求类型：${type}`);
  }

  function bridgeOrigin() {
    try {
      if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') return location.origin;
    } catch {}
    return '*';
  }

  const CODE_RE = /^[A-Z0-9]{3,20}$/;
  function validateSpec(type, spec) {
    if (type === 'getCartState' || type === 'removeCoupon') return null;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return '请求参数格式错误';
    if (type === 'apply') {
      if (spec.code != null && spec.code !== '' && (typeof spec.code !== 'string' || !CODE_RE.test(spec.code.trim().toUpperCase()))) return '优惠码格式无效';
      if (!Array.isArray(spec.items) || spec.items.length > 500) return '商品列表无效';
      for (const it of spec.items) {
        if (!it || typeof it !== 'object') return '商品项无效';
        if (toProductId(it.productId) == null) return '商品编号无效';
        const q = Number(it.quantity);
        if (!Number.isInteger(q) || q < 0 || q > 999) return '商品数量无效';
        if (it.currentQty != null) {
          const c = Number(it.currentQty);
          if (!Number.isInteger(c) || c < 0 || c > 9999) return '当前数量无效';
        }
      }
      if (spec.expectedTotal != null && (!Number.isFinite(Number(spec.expectedTotal)) || Number(spec.expectedTotal) < 0)) return '预期实付金额无效';
      if (spec.codeType != null && Number(spec.codeType) !== 1 && Number(spec.codeType) !== 2) return '优惠码类型无效';
      return null;
    }
    if (type === 'restore') {
      if (!Array.isArray(spec.items) || spec.items.length > 500) return '恢复列表无效';
      for (const it of spec.items) {
        if (!it || typeof it !== 'object') return '商品项无效';
        if (toProductId(it.productId) == null) return '商品编号无效';
        const o = Number(it.originalQty);
        if (!Number.isInteger(o) || o < 1 || o > 9999) return '原始数量无效';
        const s = Number(it.splitQty);
        if (!Number.isInteger(s) || s < 0 || s > o) return '拆分数量无效';
        if (it.targetQty != null) {
          const t = Number(it.targetQty);
          if (!Number.isInteger(t) || t < 1 || t > 9999) return '目标数量无效';
        }
      }
      return null;
    }
    if (type === 'applyCoupon') {
      if (typeof spec.code !== 'string' || !CODE_RE.test(spec.code.trim().toUpperCase())) return '优惠码格式无效';
      if (spec.codeType != null && Number(spec.codeType) !== 1 && Number(spec.codeType) !== 2) return '优惠码类型无效';
      return null;
    }
    return '未知操作';
  }

  // 所有请求串行执行，避免 apply/restore/优惠码探测互相穿插导致购物车状态竞争
  let requestChain = Promise.resolve();
  window.addEventListener('message', (event) => {
    // 只接受当前窗口（内容脚本 => MAIN world）发来的消息，拒绝 iframe 等其它窗口
    if (event.source && event.source !== window) return;
    const origin = bridgeOrigin();
    if (event.origin && origin !== '*' && event.origin !== origin) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.cart_maker !== 'request') return;
    if (typeof data.requestId !== 'string') return;
    const allowed = ['apply', 'restore', 'getCartState', 'removeCoupon', 'applyCoupon'];
    if (!allowed.includes(data.type)) return;
    const requestId = data.requestId;
    const post = (payload) => {
      try { window.postMessage(payload, origin); } catch { try { window.postMessage(payload, '*'); } catch {} }
    };
    const spec = data.spec || {};
    const invalid = validateSpec(data.type, spec);
    if (invalid) {
      post({ cart_maker: 'response', requestId, error: invalid });
      return Promise.resolve();
    }
    const task = requestChain.then(async () => {
      try {
        const result = await handleRequest(data.type, spec);
        post({ cart_maker: 'response', requestId, result });
      } catch (err) {
        post({ cart_maker: 'response', requestId, error: String(err && err.message ? err.message : err) });
      }
    }).catch(() => {});
    requestChain = task;
    return task;
  });

  function markReady() {
    try {
      if (document.documentElement) document.documentElement.setAttribute('data-cart-maker-ready', '1');
    } catch {}
    try {
      window.postMessage({ cart_maker: 'ready' }, bridgeOrigin());
    } catch {}
  }

  if (document.documentElement) markReady();
  else document.addEventListener('DOMContentLoaded', markReady, { once: true });
})();
