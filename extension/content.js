(() => {
  'use strict';
  // 幂等保护：扩展重载后 popup 兜底注入与 manifest 自动注入可能先后执行同一脚本
  if (globalThis.__cartMakerLoaded) return;
  globalThis.__cartMakerLoaded = true;

  // ======================================================================
  // 常量
  // ======================================================================
  const SETTINGS_KEY = 'cart_maker.settings.v4';
  const LEGACY_SETTINGS_KEY = 'cart_maker.settings';
  const LAST_APPLY_KEY = 'cart_maker.lastApply';
  const LAST_RESTORE_KEY = 'cart_maker.lastRestore';
  const PARKED_KEY = 'cart_maker.parked.v1';
  const PROMO_CATALOG_KEY = 'cart_maker.promoCodes.v1';
  const CUSTOM_CODES_KEY = 'cart_maker.customCodes.v1';
  const REOPEN_KEY = 'cart_maker.reopen';
  const PENDING_COUPON_KEY = 'cart_maker.pendingCoupon.v1';
  const PENDING_STALE_MS = 15000;
  const PAGE_OWNER = `cm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const HOST_ID = 'cart-maker-overlay-host';
  const APPLY_TIMEOUT_MS = 60000;
  const LONG_OP_TIMEOUT_MS = 240000;
  const CN_VAT_RATE = 0.13; // 中国区商品价格为含税价：税前付款额 = 含税价 / 1.13
  const PROBE_GAP_MS = 90;
  const BEEHERB_URL = 'https://www.beeherb.ru/';
  // 仅用于把外文优惠码说明里的美元门槛换算成本地货币；中国区实测汇率为 6.7007，可被探测结果自动校准
  const DEFAULT_USD_TO_LOCAL = {
    USD: 1, CNY: 6.7007, JPY: 150, KRW: 1350, TWD: 32, HKD: 7.8, EUR: 0.92, GBP: 0.79,
    SGD: 1.35, AUD: 1.52, CAD: 1.38, NZD: 1.65, MYR: 4.5, THB: 34, PHP: 57, VND: 25000,
    INR: 84, AED: 3.67, SAR: 3.75, PLN: 4.0, CZK: 23, SEK: 10.5, NOK: 10.8, DKK: 6.9,
    CHF: 0.88, BRL: 5.2, MXN: 18, TRY: 34, RUB: 95, UAH: 41, KZT: 470, ZAR: 18, IDR: 16000,
  };

  const ZERO_DECIMAL_CURRENCIES = new Set([
    'JPY', 'KRW', 'VND', 'CLP', 'COP', 'HUF', 'TWD', 'IDR', 'ISK',
    'UGX', 'RWF', 'XAF', 'XOF', 'XPF', 'PYG', 'KMF', 'DJF', 'GNF', 'VUV', 'BIF',
  ]);

  const CURRENCY_SYMBOLS = {
    USD: '$', EUR: '€', GBP: '£', JPY: '¥', CNY: '¥', HKD: 'HK$', TWD: 'NT$',
    KRW: '₩', INR: '₹', ILS: '₪', AUD: 'A$', CAD: 'C$', SGD: 'S$', NZD: 'NZ$',
    MYR: 'RM', THB: '฿', VND: '₫', PHP: '₱', RUB: '₽', UAH: '₴', TRY: '₺',
    BRL: 'R$', MXN: 'MX$', PLN: 'zł', CZK: 'Kč', SEK: 'kr', NOK: 'kr', DKK: 'kr',
    CHF: 'CHF', ZAR: 'R', AED: 'AED', SAR: 'SAR', KZT: '₸', IDR: 'Rp',
  };

  const SIGN_TO_CURRENCY = {
    'US$': 'USD', 'HK$': 'HKD', 'NT$': 'TWD', 'NZ$': 'NZD', 'A$': 'AUD', 'C$': 'CAD',
    'S$': 'SGD', 'R$': 'BRL', 'MX$': 'MXN', 'RM': 'MYR', 'Rp': 'IDR', 'CHF': 'CHF',
    'zł': 'PLN', 'Kč': 'CZK', 'kr': 'SEK', 'R': 'ZAR',
    '$': 'USD', '€': 'EUR', '£': 'GBP', '₩': 'KRW', '₹': 'INR', '₪': 'ILS',
    '฿': 'THB', '₫': 'VND', '₱': 'PHP', '₽': 'RUB', '₴': 'UAH', '₺': 'TRY',
    '₸': 'KZT',
  };

  // 各币种的默认「免税上限 / 免邮下限 / 未达免邮时的运费 / 品牌活动免邮门槛」。
  // 中国区（2026-12 实测）：
  //  - 免税：折后税前付款额 ≤ 384 元自动免税（含税价 = 税前价 × 1.13）；
  //  - 标准免邮：券前小计（商品折扣后、优惠码前）≥ ¥288 免邮，与优惠码无关；
  //  - 品牌活动免邮：订单含指定品牌（实测 CGN / DRB）的非特价商品，且非特价商品券前小计 ≥ ¥140 免邮；
  //    特价商品（折扣类型 1）不计入活动小计、也不能单独触发；0 表示关闭该活动规则。
  //  - 未达免邮时运费按 10~30 元区间中值默认 ¥20 预估，可手动修改。
  const CURRENCY_DEFAULTS = {
    CNY: { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20, brandPromoMin: 140 },
    USD: { taxFreeMax: 75, freeShippingMin: 65, shippingFee: 0, brandPromoMin: 0 },
    JPY: { taxFreeMax: 16666, freeShippingMin: 6000, shippingFee: 460, brandPromoMin: 0 },
    TWD: { taxFreeMax: 2000, freeShippingMin: 1000, shippingFee: 0, brandPromoMin: 0 },
    KRW: { taxFreeMax: 200000, freeShippingMin: 40000, shippingFee: 0, brandPromoMin: 0 },
    ILS: { taxFreeMax: 280, freeShippingMin: 200, shippingFee: 0, brandPromoMin: 0 },
  };

  const DEFAULT_RULE = { taxFreeMax: 75, freeShippingMin: 65, shippingFee: 0, brandPromoMin: 0 };
  function defaultRuleForCurrency(code) {
    if (CURRENCY_DEFAULTS[code]) return CURRENCY_DEFAULTS[code];
    const rate = Number(DEFAULT_USD_TO_LOCAL[code]);
    if (Number.isFinite(rate) && rate > 0 && rate !== 1) {
      const d = CURRENCY_DEFAULTS.USD;
      return {
        taxFreeMax: Math.round(d.taxFreeMax * rate),
        freeShippingMin: Math.round(d.freeShippingMin * rate),
        shippingFee: 0,
        brandPromoMin: 0,
      };
    }
    return DEFAULT_RULE;
  }
  // iHerb 品牌活动免邮的「指定品牌」：目前实测确认 CGN（California Gold Nutrition）、DRB（Doctor's Best）普通商品触发。
  const CN_BRAND_PROMO_BRANDS = new Set(['CGN', 'DRB']);

  // 各站点内置的常见优惠码（后台抓取活动页失败时的兜底；最终以接口实测结果为准）
  const BUILTIN_CODES = {
    CN: ['DEC26HB', 'DEC26NC', 'NEW20', 'GOLDCN', 'MYAPP15'],
    JP: ['DECSUP20', 'DEC26HB', 'DEC26NC', 'MYAPP15', 'GOLDJP', 'NEW20'],
    US: ['NEW20', 'GOLDUS'],
  };

  // 各国家/地区对应的主站域名（用于抓取「促销与优惠」活动页）
  const STOREFRONT_HOSTS = {
    CN: 'cn.iherb.com',
    JP: 'jp.iherb.com',
    KR: 'kr.iherb.com',
    TW: 'tw.iherb.com',
    HK: 'hk.iherb.com',
    SG: 'sg.iherb.com',
    MY: 'my.iherb.com',
    AU: 'au.iherb.com',
    CA: 'ca.iherb.com',
    GB: 'uk.iherb.com',
    US: 'www.iherb.com',
  };

  const SELECTORS = {
    cartItem: [
      '[data-qa-element="line-item"]',
      '[data-qa-element="cart-product"]',
      '.cart-product-item',
      '.product-cart-item',
      'li.cart-item',
    ],
    name: [
      '[data-qa-element="product-item-title"]',
      '[data-qa-element="cart-product-name"]',
      'a[href*="/pr/"]',
      '.product-link',
      '.product-name',
    ],
    price: [
      '[data-qa-element="product-item-price"]',
      '[data-qa-element="cart-product-price"]',
      '.product-price',
      '.price',
    ],
    qty: [
      '[data-qa-element="product-quantity-select"] [class*="singleValue"]',
      '[data-qa-element="product-quantity-select"] select',
      'input[name="quantity"]',
      'input[type="number"]',
      '[data-qa-element="cart-quantity"] input',
      '[data-qa-element="product-quantity-select"]',
    ],
    image: [
      '[data-qa-element="product-item-image"] img',
      'img.product-image',
      'img',
    ],
    pcode: [
      '[data-qa-element="product-display-name-part-number"]',
    ],
  };

  // 货币符号 / 币种代码匹配（长符号在前，避免被短符号截断）
  const SYMBOL_ALT = 'US\\$|HK\\$|NT\\$|NZ\\$|A\\$|C\\$|S\\$|R\\$|MX\\$|RM|Rp|CHF|zł|Kč|kr|[$¥￥€£₪₹₩₽₴₫฿₱₺₦₵₡₲₸]';
  const CODE_ALT = 'USD|EUR|GBP|JPY|CNY|RMB|HKD|TWD|KRW|INR|ILS|AUD|CAD|SGD|NZD|MYR|THB|VND|PHP|RUB|UAH|TRY|BRL|MXN|PLN|CZK|SEK|NOK|DKK|CHF|ZAR|AED|SAR|KZT|IDR';
  const NUMBER_PART = '([0-9][0-9.,\\s\\u00a0\\u202f]*[0-9]|[0-9])';

  const PREFIX_SYMBOL_RE = new RegExp(`(${SYMBOL_ALT})\\s*${NUMBER_PART}`);
  const SUFFIX_SYMBOL_RE = new RegExp(`${NUMBER_PART}\\s*(${SYMBOL_ALT})`);
  const PREFIX_CODE_RE = new RegExp(`\\b(${CODE_ALT})\\s*${NUMBER_PART}`, 'i');
  const SUFFIX_CODE_RE = new RegExp(`${NUMBER_PART}\\s*(${CODE_ALT})\\b`, 'i');

  // ======================================================================
  // 基础工具
  // ======================================================================
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function qs(root, selectors) {
    for (const sel of selectors) {
      const el = root.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function readCookie(name) {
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

  function symToCurrency(symbol, ctx) {
    if (symbol === '¥' || symbol === '￥') {
      const code = ctx && ctx.currencyCode;
      if (code === 'JPY' || code === 'CNY') return code;
      const loc = String((ctx && ctx.locale) || '').toLowerCase();
      if (loc.startsWith('zh')) return 'CNY';
      return 'JPY';
    }
    return SIGN_TO_CURRENCY[symbol] || '';
  }

  function parseNumeric(numStr) {
    const s = String(numStr || '').replace(/[\s]/g, '');
    if (!s) return NaN;
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    if (lastComma >= 0 && lastDot >= 0) {
      if (lastComma > lastDot) return parseFloat(s.replace(/\./g, '').replace(',', '.'));
      return parseFloat(s.replace(/,/g, ''));
    }
    if (lastComma >= 0) {
      const parts = s.split(',');
      if (parts.length === 2 && parts[1].length >= 1 && parts[1].length <= 2) return parseFloat(`${parts[0]}.${parts[1]}`);
      return parseFloat(parts.join(''));
    }
    if (lastDot >= 0) {
      const parts = s.split('.');
      if (parts.length === 2 && parts[1].length === 3 && parts[0].length <= 3) return parseFloat(parts.join(''));
      if (parts.length > 2 && parts[parts.length - 1].length === 3) return parseFloat(parts.join(''));
      return parseFloat(s);
    }
    return parseFloat(s);
  }

  function parseMoney(text, ctx) {
    if (!text) return null;
    const src = String(text).replace(/\u00a0|\u202f/g, ' ');
    let m = null;
    let symbol = '';
    let code = '';
    let numStr = '';
    let index = 0;

    if ((m = src.match(PREFIX_SYMBOL_RE))) {
      symbol = m[1];
      numStr = m[2];
      code = symToCurrency(symbol, ctx);
      index = m.index;
    } else if ((m = src.match(SUFFIX_SYMBOL_RE))) {
      numStr = m[1];
      symbol = m[2];
      code = symToCurrency(symbol, ctx);
      index = m.index;
    } else if ((m = src.match(PREFIX_CODE_RE))) {
      code = m[1].toUpperCase();
      numStr = m[2];
      symbol = CURRENCY_SYMBOLS[code] || code;
      index = m.index;
    } else if ((m = src.match(SUFFIX_CODE_RE))) {
      numStr = m[1];
      code = m[2].toUpperCase();
      symbol = CURRENCY_SYMBOLS[code] || code;
      index = m.index;
    } else {
      return null;
    }

    if (code === 'RMB') code = 'CNY';
    const amount = parseNumeric(numStr);
    if (!Number.isFinite(amount)) return null;
    const before = src.slice(0, index).replace(/\s+$/, '');
    const negative = /[-−]\s*$/.test(before) || /^\s*[-−]/.test(src);
    return { amount, currency: code, symbol, negative, raw: m[0] };
  }

  function formatMoney(amount, ctx) {
    const code = (ctx && ctx.currencyCode) || state.currencyCode || '';
    const sym = (ctx && ctx.currencySymbol) || state.currencySymbol || CURRENCY_SYMBOLS[code] || '';
    const decimals = ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
    const n = Number(amount) || 0;
    let num;
    try {
      num = n.toLocaleString('en-US', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });
    } catch {
      num = decimals ? n.toFixed(2) : String(Math.round(n));
    }
    return `${sym}${num}`;
  }

  function toFiniteNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  // ======================================================================
  // 页面上下文（币种 / 免邮门槛）
  // ======================================================================
  function findFirstPriceText() {
    const scope = document.querySelector('[data-qa-element="line-item"]') || document.body;
    if (!scope) return '';
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const t = (node.nodeValue || '').trim();
      if (!t || t.length > 40) continue;
      if (/^[-−]/.test(t)) continue;
      if (PREFIX_SYMBOL_RE.test(t) || SUFFIX_SYMBOL_RE.test(t) || PREFIX_CODE_RE.test(t) || SUFFIX_CODE_RE.test(t)) {
        return t;
      }
    }
    return '';
  }

  function detectFreeShippingThreshold(ctx) {
    const texts = [];
    document.querySelectorAll('[data-qa-element="free-shipping-threshold"]').forEach((el) => {
      const t = (el.textContent || '').trim();
      if (t) texts.push(t);
    });
    document.querySelectorAll('a[href*="/shipping"]').forEach((el) => {
      const t = (el.textContent || '').trim();
      if (t && t.length < 90 && /免运费|免運|免费送货|free shipping|送料無料|免費/i.test(t)) texts.push(t);
    });
    for (const text of texts) {
      const m = parseMoney(text, ctx);
      if (m && m.amount > 0) return m.amount;
    }
    return null;
  }

  function detectPageContext() {
    const ctx = {
      currencyCode: '',
      currencySymbol: '',
      locale: '',
      country: '',
      freeShippingThreshold: null,
      cartId: '',
    };

    // 1) Next.js 页面初始状态
    try {
      const pp = window.__NEXT_DATA__ && window.__NEXT_DATA__.props && window.__NEXT_DATA__.props.pageProps;
      const pref = pp && pp.initialState && pp.initialState.global && pp.initialState.global.pref;
      if (pref) {
        if (pref.currency) ctx.currencyCode = String(pref.currency).toUpperCase();
        if (pref.language) ctx.locale = String(pref.language);
        if (pref.country) ctx.country = String(pref.country);
      }
      if (pp && pp.cartId) ctx.cartId = String(pp.cartId);
    } catch {}

    // 2) ih-preference Cookie（兼容 JSON 与 query string 两种格式）
    const prefCookie = readCookie('ih-preference');
    if (prefCookie) {
      try {
        let prefObj = null;
        if (/^\s*\{/.test(prefCookie)) {
          try { prefObj = JSON.parse(prefCookie); } catch {}
        }
        if (!prefObj) {
          const params = new URLSearchParams(prefCookie);
          prefObj = {
            currency: params.get('currency'),
            language: params.get('language'),
            country: params.get('country'),
          };
        }
        const curVal = prefObj.currency || prefObj.crc;
        const langVal = prefObj.language || prefObj.lac;
        const countryVal = prefObj.country || prefObj.ctc;
        if (!ctx.currencyCode && curVal) ctx.currencyCode = String(curVal).toUpperCase();
        if (!ctx.locale && langVal) ctx.locale = String(langVal);
        if (!ctx.country && countryVal) ctx.country = String(countryVal).toUpperCase();
      } catch {}
    }

    // 2b) 域名兜底（__NEXT_DATA__ 与 Cookie 都缺失时，避免把中国区 ¥ 误判为 JPY）
    const host = (() => {
      try { return String(location.hostname || '').toLowerCase(); } catch { return ''; }
    })();
    const hostCountry = host.startsWith('cn.') ? ['CN', 'CNY', 'zh-CN']
      : host.startsWith('jp.') ? ['JP', 'JPY', 'ja-JP']
        : host.startsWith('kr.') ? ['KR', 'KRW', 'ko-KR']
          : host.startsWith('tw.') ? ['TW', 'TWD', 'zh-TW']
            : host.startsWith('hk.') ? ['HK', 'HKD', 'zh-HK']
              : host.startsWith('sg.') ? ['SG', 'SGD', 'en-SG']
                : host.startsWith('my.') ? ['MY', 'MYR', 'en-MY']
                  : host.startsWith('au.') ? ['AU', 'AUD', 'en-AU']
                    : host.startsWith('ca.') ? ['CA', 'CAD', 'en-CA']
                      : host.startsWith('uk.') ? ['GB', 'GBP', 'en-GB']
                        : null;
    if (hostCountry) {
      if (!ctx.country) ctx.country = hostCountry[0];
      if (!ctx.currencyCode) ctx.currencyCode = hostCountry[1];
      if (!ctx.locale) ctx.locale = hostCountry[2];
    }

    // 3) 从页面价格文本推断币种符号 / 代码
    const sampleText = findFirstPriceText();
    if (sampleText) {
      const m = parseMoney(sampleText, ctx);
      if (m) {
        if (!ctx.currencyCode && m.currency) ctx.currencyCode = m.currency;
        if (!ctx.currencySymbol && m.symbol) ctx.currencySymbol = m.symbol;
      }
    }

    if (!ctx.currencyCode) {
      ctx.currencyCode = (ctx.locale || '').toLowerCase().startsWith('zh') ? 'CNY' : 'USD';
    }
    if (!ctx.currencySymbol) ctx.currencySymbol = CURRENCY_SYMBOLS[ctx.currencyCode] || ctx.currencyCode;
    ctx.freeShippingThreshold = detectFreeShippingThreshold(ctx);
    return ctx;
  }

  // ======================================================================
  // 抓取购物车商品
  // ======================================================================
  function getReactItem(el) {
    try {
      const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactProps$'));
      if (!key) return null;
      let fiber = el[key];
      for (let i = 0; i < 12 && fiber; i++) {
        const props = fiber.memoizedProps;
        if (props && typeof props === 'object' && props.item && typeof props.item === 'object'
          && (props.item.productId != null || props.item.priceRawAmount != null)) {
          return props.item;
        }
        fiber = fiber.return;
      }
    } catch {}
    return null;
  }

  function findLineItemElements() {
    for (const sel of SELECTORS.cartItem) {
      const els = Array.from(document.querySelectorAll(sel));
      if (els.length > 0) return els;
    }
    return [];
  }

  function extractName(el) {
    for (const sel of SELECTORS.name) {
      for (const node of el.querySelectorAll(sel)) {
        const text = (node.getAttribute('aria-label') || node.textContent || '').trim();
        if (text && !/^https?:/i.test(text)) return text;
      }
    }
    const fiber = getReactItem(el);
    if (fiber && typeof fiber.title === 'string' && fiber.title.trim()) return fiber.title.trim();
    return '';
  }

  function extractPid(el) {
    const cb = el.querySelector('input[data-qa-element^="checkbox-pid-"]');
    if (cb) {
      const m = (cb.getAttribute('data-qa-element') || '').match(/^checkbox-pid-(\d+)/);
      if (m) return m[1];
    }
    const titleLink = el.querySelector('[data-qa-element="product-item-title"]') || el.querySelector('a[href*="/pr/"]');
    if (titleLink) {
      const m = (titleLink.getAttribute('href') || '').match(/\/(\d+)(?:[?#]|$)/);
      if (m) return m[1];
    }
    const disc = el.querySelector('[data-qa-element^="discount-item-"]');
    if (disc) {
      const m = (disc.getAttribute('data-qa-element') || '').match(/^discount-item-(\d+)-/);
      if (m) return m[1];
    }
    const fiber = getReactItem(el);
    if (fiber && fiber.productId != null) return String(fiber.productId);
    return null;
  }

  function extractPcode(el) {
    const pcodeEl = qs(el, SELECTORS.pcode);
    if (pcodeEl) {
      const m = (pcodeEl.textContent || '').match(/[A-Z]{2,5}-\d{3,}/);
      if (m) return m[0];
    }
    const fiber = getReactItem(el);
    if (fiber && typeof fiber.partNumber === 'string' && fiber.partNumber) return fiber.partNumber;
    return undefined;
  }

  function extractQty(el) {
    // 1) react-select 当前值
    const single = el.querySelector('[data-qa-element="product-quantity-select"] [class*="singleValue"]');
    if (single) {
      const n = parseInt((single.textContent || '').trim(), 10);
      if (Number.isInteger(n) && n > 0) return n;
    }
    // 2) 原生 select / input / 容器文本
    for (const sel of SELECTORS.qty) {
      if (sel.includes('singleValue')) continue;
      const node = el.querySelector(sel);
      if (!node) continue;
      let n = NaN;
      if (node.tagName === 'SELECT') {
        n = parseInt(node.value, 10);
        if (!(n > 0) && node.selectedOptions && node.selectedOptions[0]) {
          n = parseInt((node.selectedOptions[0].textContent || '').trim(), 10);
        }
      } else if (node.tagName === 'INPUT') {
        n = parseInt(node.value, 10);
      } else {
        const match = (node.textContent || '').trim().match(/^\d+/);
        n = match ? parseInt(match[0], 10) : NaN;
      }
      if (Number.isInteger(n) && n > 0) return n;
    }
    // 3) react-select 容器内可见的纯数字叶子节点
    const wrap = el.querySelector('[data-qa-element="product-quantity-select"]');
    if (wrap) {
      for (const node of wrap.querySelectorAll('*')) {
        if (node.children.length > 0) continue;
        if (!node.getClientRects().length) continue;
        if (/a11yText/i.test(node.className || '')) continue;
        const t = (node.textContent || '').trim();
        if (/^\d{1,3}$/.test(t)) {
          const n = parseInt(t, 10);
          if (n > 0) return n;
        }
      }
    }
    // 4) React fiber 兜底
    const fiber = getReactItem(el);
    if (fiber && Number.isInteger(fiber.quantity) && fiber.quantity > 0) return fiber.quantity;
    return 1;
  }

  function isExcludedPriceNode(node, root) {
    const parent = node.parentElement;
    if (!parent || !root.contains(parent)) return true;
    if (!parent.getClientRects().length) return true;
    if (parent.closest('del, s, [data-qa-element="ss-discount"], [data-qa-element^="discount-item-"], [data-qa-element="product-quantity-select"], [data-qa-element="autoship-save"]')) {
      return true;
    }
    let cur = parent;
    for (let i = 0; i < 6 && cur; i++) {
      if (/a11yText/i.test(cur.className || '')) return true;
      let cs = null;
      try { cs = getComputedStyle(cur); } catch {}
      if (cs) {
        if (cs.textDecorationLine && cs.textDecorationLine.includes('line-through')) return true;
        if (cs.visibility === 'hidden' || cs.display === 'none') return true;
      }
      if (cur === root) break;
      cur = cur.parentElement;
    }
    const text = (node.nodeValue || '').trim();
    if (/^[-−]/.test(text)) return true;
    return false;
  }

  function findPriceInText(itemEl, ctx) {
    const walker = document.createTreeWalker(itemEl, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const raw = (node.nodeValue || '').trim();
      if (!raw) continue;
      const parsed = parseMoney(raw, ctx);
      if (!parsed || parsed.negative || !(parsed.amount > 0)) continue;
      if (isExcludedPriceNode(node, itemEl)) continue;
      return parsed;
    }
    return null;
  }

  function extractLineTotal(itemEl, ctx) {
    // 1) 显式价格选择器（兼容旧版 iHerb 购物车）
    for (const sel of SELECTORS.price) {
      const node = itemEl.querySelector(sel);
      if (!node) continue;
      const m = parseMoney(node.textContent || '', ctx);
      if (m && !m.negative && m.amount > 0) return m;
    }
    // 2) 文本节点扫描（新版购物车：普通 <span> 里显示折后价，删除线为原价）
    const scanned = findPriceInText(itemEl, ctx);
    if (scanned) return scanned;
    // 3) React fiber 兜底
    const fiber = getReactItem(itemEl);
    if (fiber) {
      for (const field of ['totalPrice', 'realDiscountedPrice']) {
        const v = fiber[field];
        if (typeof v === 'string') {
          const m = parseMoney(v, ctx);
          if (m && !m.negative && m.amount > 0) return m;
        }
      }
    }
    return null;
  }

  function extractSelected(el) {
    const cb = el.querySelector('input[data-qa-element^="checkbox-pid-"]');
    if (cb) return !!cb.checked;
    const fiber = getReactItem(el);
    if (fiber && typeof fiber.selected === 'boolean') return fiber.selected;
    return true;
  }

  function scrapeItems(ctx) {
    const els = findLineItemElements();
    const out = [];
    for (const el of els) {
      const name = extractName(el) || '(未命名商品)';
      const pid = extractPid(el);
      const pcode = extractPcode(el);
      const qty = extractQty(el);
      const money = extractLineTotal(el, ctx);
      const hasPrice = !!(money && money.amount > 0);
      const lineTotal = hasPrice ? money.amount : 0;
      const unitPrice = hasPrice && qty > 0 ? lineTotal / qty : 0;
      const imgEl = qs(el, SELECTORS.image);
      const imgUrl = imgEl ? imgEl.src : undefined;
      const selected = extractSelected(el);
      const id = pid ? `p-${pid}` : `r-${Math.random().toString(36).slice(2, 10)}`;
      out.push({ id, pid, name, pcode, qty, unitPrice, lineTotal, imgUrl, selected, hasPrice });
    }
    return out;
  }

  // ======================================================================
  // 拆单算法
  // ======================================================================
  function expandUnits(items) {
    const units = [];
    for (const it of items) {
      for (let i = 0; i < it.qty; i++) {
        units.push({ itemId: it.id, price: it.unitPrice, source: it });
      }
    }
    return units;
  }

  function sumUnits(units) {
    return units.reduce((total, u) => total + u.price, 0);
  }

  function collapseUnits(units) {
    const map = new Map();
    for (const u of units) {
      const prev = map.get(u.itemId);
      if (prev) prev.count += 1;
      else map.set(u.itemId, { item: u.source, count: 1 });
    }
    return Array.from(map.values()).map(({ item, count }) => ({ ...item, qty: count }));
  }

  function buildPlan(items, settings) {
    const EPS = 1e-6;
    const max = Math.max(0, toFiniteNumber(settings.taxFreeMax));
    const min = Math.max(0, toFiniteNumber(settings.freeShippingMin));
    const warnings = [];

    const priced = items.filter((it) => it.hasPrice && it.qty > 0);
    const unpriced = items.filter((it) => !it.hasPrice && it.qty > 0);
    if (unpriced.length > 0) {
      warnings.push(`有 ${unpriced.length} 项商品未能识别价格，暂未纳入拆单——请点击右上角“重新抓取购物车”重试。`);
    }
    if (min > max + EPS) {
      warnings.push('免邮下限高于免税上限，无法同时满足两个条件，请调整限额设置。');
    }

    const units = expandUnits(priced);
    const overLimit = [];
    const fit = [];
    for (const u of units) {
      if (u.price > max + EPS) overLimit.push(u);
      else fit.push(u);
    }
    if (overLimit.length > 0) {
      warnings.push(`${overLimit.length} 件商品单价已超过免税上限，无法归入任何拆单——可跳过它们或接受税费。`);
    }

    const sorted = fit.slice().sort((a, b) => b.price - a.price);
    const bins = [];
    for (const u of sorted) {
      let placed = false;
      for (const bin of bins) {
        if (sumUnits(bin) + u.price <= max + EPS) {
          bin.push(u);
          placed = true;
          break;
        }
      }
      if (!placed) bins.push([u]);
    }

    const carts = [];
    const remain = [];
    for (const bin of bins) {
      const total = sumUnits(bin);
      if (total >= min - EPS) carts.push({ units: bin, total });
      else remain.push(bin);
    }

    let merged = true;
    while (merged && remain.length > 1) {
      merged = false;
      outer:
      for (let i = 0; i < remain.length; i++) {
        for (let j = i + 1; j < remain.length; j++) {
          const total = sumUnits(remain[i]) + sumUnits(remain[j]);
          if (total <= max + EPS) {
            remain[i] = [...remain[i], ...remain[j]];
            remain.splice(j, 1);
            if (total >= min - EPS) {
              carts.push({ units: remain[i], total });
              remain.splice(i, 1);
            }
            merged = true;
            break outer;
          }
        }
      }
    }

    if (remain.length > 0) {
      const count = remain.reduce((n, bin) => n + bin.length, 0);
      warnings.push(`${count} 件商品无法凑满免邮门槛——可与其他商品一起下单、继续加购，或接受运费。`);
    }

    const leftoverUnits = [...overLimit, ...remain.flat()];
    const finalCarts = carts
      .map((c) => ({ items: collapseUnits(c.units), total: c.total }))
      .sort((a, b) => b.total - a.total);

    return { carts: finalCarts, leftover: collapseUnits(leftoverUnits), warnings };
  }

  // ======================================================================
  // 状态
  // ======================================================================
  const state = {
    mounted: false,
    mounting: false,
    minimized: false,
    host: null,
    shadow: null,
    rootEl: null,
    pageCtx: null,
    currencyCode: '',
    currencySymbol: '¥',
    settingsMap: null,
    settings: { taxFreeMax: 0, freeShippingMin: 0, shippingFee: 0, brandPromoMin: 0 },
    items: [],
    plan: { carts: [], leftover: [], warnings: [] },
    customCodes: [],
    promoCatalog: null,
    optimizer: {
      status: 'idle', // idle | running | done | error
      progress: { done: 0, total: 0, code: '' },
      error: null,
      baseline: null,
      probes: [],
      catalogMetas: {},
      model: null,
      plan: null,
      single: null,
      testedSig: '',
      initialCart: null,
      fxRates: {},
      catalogSources: { offers: 0, beeherb: 0, bundled: false },
      testAllCodes: true,
      fullCatalogCount: 0,
      skippedCodes: [],
      runId: 0,
      pendingRerun: false,
      pendingForceCatalog: false,
    },
    applying: null,
    restoring: false,
    restoreError: null,
    parked: null,
    lastApply: null,
    lastRestore: null,
    lastScrapeSig: '',
    emptyRetries: 0,
  };

  let saveTimer = null;
  let emptyRetryTimer = null;
  let mountToken = 0;
  let cartObserver = null;
  let cartObserverTarget = null;
  let observerTimer = null;
  let settingsRecomputeTimer = null;
  let recomputeOptimizationSeq = 0;

  // ======================================================================
  // 设置持久化（按币种分别保存）
  // ======================================================================
  function saveSettingsNow() {
    if (!state.settingsMap) return;
    state.settingsMap[state.currencyCode] = { ...state.settings };
    try {
      chrome.storage.local.set({ [SETTINGS_KEY]: state.settingsMap });
    } catch {}
  }

  function saveSettingsDebounced() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveSettingsNow, 250);
  }

  async function loadSettings() {
    let map = {};
    try {
      const stash = await chrome.storage.local.get([SETTINGS_KEY, LEGACY_SETTINGS_KEY]);
      if (stash && stash[SETTINGS_KEY] && typeof stash[SETTINGS_KEY] === 'object') {
        map = { ...stash[SETTINGS_KEY] };
      }
      const legacy = stash && stash[LEGACY_SETTINGS_KEY];
      if (!map.USD && legacy && typeof legacy === 'object' && Number.isFinite(Number(legacy.taxFreeMaxUSD))) {
        map.USD = {
          taxFreeMax: Number(legacy.taxFreeMaxUSD),
          freeShippingMin: Number(legacy.freeShippingMinUSD),
        };
      }
    } catch {}

    state.settingsMap = map;
    const code = state.currencyCode || 'USD';
    let cur = map[code];
    let isNew = false;
    if (!cur || !Number.isFinite(Number(cur.taxFreeMax)) || !Number.isFinite(Number(cur.freeShippingMin))) {
      const def = defaultRuleForCurrency(code);
      cur = {
        taxFreeMax: def.taxFreeMax,
        freeShippingMin: state.pageCtx && state.pageCtx.freeShippingThreshold
          ? state.pageCtx.freeShippingThreshold
          : def.freeShippingMin,
        shippingFee: def.shippingFee != null ? def.shippingFee : 0,
        brandPromoMin: def.brandPromoMin != null ? def.brandPromoMin : 0,
      };
      map[code] = cur;
      isNew = true;
    } else {
      const def = defaultRuleForCurrency(code);
      if (!Number.isFinite(Number(cur.shippingFee))) {
        cur.shippingFee = def.shippingFee != null ? def.shippingFee : 0;
        isNew = true;
      }
      if (!Number.isFinite(Number(cur.brandPromoMin))) {
        cur.brandPromoMin = def.brandPromoMin != null ? def.brandPromoMin : 0;
        isNew = true;
      }
    }
    state.settings = {
      taxFreeMax: Number(cur.taxFreeMax),
      freeShippingMin: Number(cur.freeShippingMin),
      shippingFee: Number(cur.shippingFee) || 0,
      brandPromoMin: Number(cur.brandPromoMin) || 0,
    };
    if (isNew) saveSettingsNow();
  }

  async function loadCustomCodes() {
    try {
      const stash = await chrome.storage.local.get(CUSTOM_CODES_KEY);
      const list = stash && stash[CUSTOM_CODES_KEY];
      state.customCodes = Array.isArray(list)
        ? list.map((c) => String(c || '').trim().toUpperCase()).filter((c) => /^[A-Z0-9]{3,20}$/.test(c))
        : [];
    } catch {
      state.customCodes = [];
    }
  }

  async function saveCustomCodes() {
    try {
      await chrome.storage.local.set({ [CUSTOM_CODES_KEY]: state.customCodes });
    } catch {}
  }

  // ======================================================================
  // 「待恢复商品」持久化（拆单后移出/剩余的商品记录）
  // ======================================================================
  async function loadParked() {
    let parked = null;
    try {
      const stash = await chrome.storage.local.get(PARKED_KEY);
      parked = stash && stash[PARKED_KEY];
    } catch {}
    if (!parked || !Array.isArray(parked.items) || parked.items.length === 0) {
      try {
        const raw = sessionStorage.getItem(PARKED_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.items) && parsed.items.length > 0) parked = parsed;
        }
      } catch {}
    }
    state.parked = parked && Array.isArray(parked.items) && parked.items.length > 0 ? parked : null;
  }

  async function saveParked(parked) {
    state.parked = parked;
    let stored = false;
    try {
      if (parked) await chrome.storage.local.set({ [PARKED_KEY]: parked });
      else await chrome.storage.local.remove(PARKED_KEY);
      stored = true;
    } catch {}
    // chrome.storage 失败时用 sessionStorage 兜底，至少保证刷新后仍能恢复暂存记录
    try {
      if (parked) sessionStorage.setItem(PARKED_KEY, JSON.stringify(parked));
      else sessionStorage.removeItem(PARKED_KEY);
    } catch {}
    return stored;
  }

  // ======================================================================
  // 优惠码探测期间的崩溃/关页恢复（心跳标记）
  // ======================================================================
  async function readPendingMarker() {
    try {
      const stash = await chrome.storage.local.get(PENDING_COUPON_KEY);
      const m = stash && stash[PENDING_COUPON_KEY];
      if (m && typeof m === 'object' && Number.isFinite(Number(m.updatedAt))) return m;
    } catch {}
    return null;
  }

  async function writePendingMarker(originalCode, owner) {
    try {
      await chrome.storage.local.set({
        [PENDING_COUPON_KEY]: {
          owner: owner || PAGE_OWNER,
          originalCode: originalCode || null,
          updatedAt: Date.now(),
        },
      });
    } catch {}
  }

  async function clearPendingMarker(owner) {
    try {
      const cur = await readPendingMarker();
      if (!cur || !owner || cur.owner === owner) await chrome.storage.local.remove(PENDING_COUPON_KEY);
    } catch {}
  }

  let recoveryTimer = null;
  let recoveryBusy = false;
  let recoveryFailures = 0;

  function schedulePendingRecovery(delayMs) {
    clearTimeout(recoveryTimer);
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      tryRecoverPendingCoupon().catch(() => {});
    }, Math.max(500, delayMs));
  }

  async function recoverPendingMarker(marker) {
    const ready = await waitMainWorldReady(1500);
    if (!ready) return false;
    const code = marker.originalCode ? String(marker.originalCode).trim().toUpperCase() : null;
    const r = code
      ? await requestMain('applyCoupon', { code })
      : await requestMain('removeCoupon', {});
    if (r && r.ok) {
      await clearPendingMarker(marker.owner);
      state.lastScrapeSig = '';
      state.optimizer.testedSig = '';
      return true;
    }
    return false;
  }

  async function tryRecoverPendingCoupon() {
    if (recoveryBusy || state.optimizer.status === 'running' || state.restoring || (state.applying && state.applying.status === 'pending')) {
      return false;
    }
    const marker = await readPendingMarker();
    if (!marker) { recoveryFailures = 0; return false; }
    const age = Date.now() - Number(marker.updatedAt);
    if (age < PENDING_STALE_MS) {
      schedulePendingRecovery(PENDING_STALE_MS - age + 500);
      return false;
    }
    recoveryBusy = true;
    try {
      if (await recoverPendingMarker(marker)) {
        recoveryFailures = 0;
        return true;
      }
    } catch {
    } finally {
      recoveryBusy = false;
    }
    if (recoveryFailures < 10) {
      recoveryFailures += 1;
      schedulePendingRecovery(3000);
    }
    return false;
  }

  // ======================================================================
  // 与 inject-main.js 通信（MAIN world）
  // ======================================================================
  function isMainWorldReady() {
    try {
      return document.documentElement && document.documentElement.getAttribute('data-cart-maker-ready') === '1';
    } catch {
      return false;
    }
  }

  async function waitMainWorldReady(timeoutMs = 1200) {
    const start = Date.now();
    while (!isMainWorldReady()) {
      if (Date.now() - start > timeoutMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return true;
  }

  function bridgeOrigin() {
    try {
      if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') return location.origin;
    } catch {}
    return '*';
  }

  function requestMain(type, spec, timeoutMs) {
    return new Promise((resolve, reject) => {
      const requestId = `cm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const origin = bridgeOrigin();
      const onMessage = (ev) => {
        if (ev.source && ev.source !== window) return;
        if (origin !== '*' && ev.origin && ev.origin !== origin) return;
        const data = ev.data;
        if (!data || data.cart_maker !== 'response' || data.requestId !== requestId) return;
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        if (data.error) reject(new Error(data.error));
        else if (data.result) resolve(data.result);
        else reject(new Error('操作失败：页面返回的数据格式异常。'));
      };
      const waitMs = timeoutMs || APPLY_TIMEOUT_MS;
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMessage);
        reject(new Error('操作超时：等待页面响应超时，请刷新 iHerb 页面后重试。'));
      }, waitMs);
      window.addEventListener('message', onMessage);
      window.postMessage({ cart_maker: 'request', requestId, type, spec }, origin);
    });
  }

  async function applySplit(orderIdx) {
    if ((state.applying && state.applying.status === 'pending') || state.restoring) return;
    const opt = state.optimizer;
    if (opt.status === 'running') return;
    const model = opt.model;
    const order = opt.plan && opt.plan.orders && opt.plan.orders[orderIdx];
    if (!model || !order) return;
    // 上一次拆单还有商品暂存在「稍后购买」时禁止直接应用新拆分，否则新记录会覆盖旧记录导致无法一键移回
    if (state.parked && Array.isArray(state.parked.items) && state.parked.items.length > 0) {
      state.applying = {
        cartIdx: orderIdx,
        status: 'error',
        error: '上次拆单还有暂存商品未移回购物车，请先点「移回购物车」或「忽略此记录」后再应用此拆分。',
      };
      renderUI();
      return;
    }

    state.applying = { cartIdx: orderIdx, status: 'pending' };
    state.restoreError = null;
    renderUI();

    try {
      const ready = await waitMainWorldReady();
      if (!ready) {
        throw new Error('页面脚本尚未就绪，请刷新 iHerb 购物车页面后重试。');
      }
      // 应用前校验当前购物车与优化时的模型一致，避免优化后购物车被改动导致误操作
      const curResp = await requestMain('getCartState', {});
      if (!curResp || !curResp.ok || !curResp.cart) {
        throw new Error('无法读取当前购物车状态，请稍后重试。');
      }
      const curMap = new Map();
      for (const li of curResp.cart.lineItems || []) curMap.set(String(li.productId), Number(li.quantity) || 0);
      const modelMap = new Map();
      for (const it of model.items) modelMap.set(String(it.pid), Number(it.qty) || 0);
      let cartChanged = curMap.size !== modelMap.size;
      if (!cartChanged) {
        for (const [pid, qty] of modelMap.entries()) {
          if (curMap.get(pid) !== qty) { cartChanged = true; break; }
        }
      }
      if (cartChanged) {
        throw new Error('购物车内容在优化后发生了变化，请点「重新优化」后再应用此拆分。');
      }

      const originalItems = model.items.map((it) => ({ ...it }));
      const spec = {
        items: model.items.map((it, idx) => ({
          productId: it.pid,
          quantity: order.counts[idx] || 0,
          currentQty: it.qty,
        })),
        code: order.code || null,
        expectedTotal: order.total,
      };
      if (spec.items.some((it) => !it.productId)) {
        throw new Error('部分商品缺少商品编号（productId），无法自动更新购物车。');
      }

      const result = await requestMain('apply', spec, LONG_OP_TIMEOUT_MS);
      if (!result || !result.cart || !Array.isArray(result.cart.lineItems)) {
        const errs = result && Array.isArray(result.errors) && result.errors.length > 0
          ? result.errors.join('；')
          : '无法读取应用后的购物车状态';
        throw new Error(`${errs}。购物车可能已部分更新，请刷新页面核对购物车。`);
      }

      // 以接口返回的最终购物车与“确认已进入稍后购买”的商品为准生成待恢复记录，避免按计划误判
      const actualQtyMap = new Map();
      for (const li of result.cart.lineItems || []) {
        const pid = li && li.productId != null ? String(li.productId) : '';
        if (!pid) continue;
        actualQtyMap.set(pid, (actualQtyMap.get(pid) || 0) + (Number(li.quantity) || 0));
      }
      const savedSet = new Set((Array.isArray(result.savedOk) ? result.savedOk : []).map((x) => String(x)));
      const parkedItems = [];
      for (const it of originalItems) {
        if (!it.pid) continue;
        const pid = String(it.pid);
        const actualQty = actualQtyMap.get(pid) || 0;
        const savedSuccess = savedSet.has(pid);
        if (actualQty !== it.qty || savedSuccess) {
          parkedItems.push({
            productId: it.pid,
            name: it.name,
            originalQty: it.qty,
            splitQty: actualQty,
          });
        }
      }
      const parked = parkedItems.length > 0
        ? { ts: Date.now(), currencyCode: state.currencyCode, cartIdx: orderIdx, items: parkedItems }
        : null;
      await saveParked(parked);

      try {
        sessionStorage.removeItem(LAST_RESTORE_KEY);
        sessionStorage.setItem(LAST_APPLY_KEY, JSON.stringify({
          ts: Date.now(),
          cartIdx: orderIdx,
          expectedTotal: order.total,
          expected: {
            code: order.code || null,
            codeSavings: order.codeSavings || 0,
            taxSaving: order.taxSaving || 0,
            shipping: order.shipping || 0,
            exempt: !!order.exempt,
            isCN: !!model.isCN,
          },
          result,
        }));
        sessionStorage.setItem(REOPEN_KEY, '1');
      } catch {}
      location.reload();
    } catch (err) {
      state.applying = {
        cartIdx: orderIdx,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
      renderUI();
    }
  }

  async function restoreParked() {
    if (state.restoring || (state.applying && state.applying.status === 'pending') || state.optimizer.status === 'running') return;
    const parked = state.parked;
    if (!parked || !Array.isArray(parked.items) || parked.items.length === 0) return;
    state.restoring = true;
    state.restoreError = null;
    renderUI();
    try {
      const ready = await waitMainWorldReady();
      if (!ready) throw new Error('页面脚本尚未就绪，请刷新 iHerb 购物车页面后重试。');
      const spec = {
        items: parked.items.map((it) => ({
          productId: it.productId,
          originalQty: it.originalQty,
          splitQty: it.splitQty,
          ...(Number.isInteger(Number(it.targetQty)) && Number(it.targetQty) > 0 ? { targetQty: Number(it.targetQty) } : {}),
        })),
      };
      const result = await requestMain('restore', spec, LONG_OP_TIMEOUT_MS);
      if (!result || !result.ok) {
        // 部分成功时只保留未完全恢复的条目，并记录已解析的目标数量，重试时不会把已买数量多补回
        if (result && Array.isArray(result.itemResults) && result.itemResults.length > 0) {
          const byPid = new Map(result.itemResults.map((r) => [String(r.productId), r]));
          const remaining = [];
          for (const it of parked.items) {
            const r = byPid.get(String(it.productId));
            if (!r) {
              if (Number(it.splitQty) < Number(it.originalQty)) remaining.push(it);
              continue;
            }
            if (r.restored && r.removedSaved) continue;
            remaining.push({
              ...it,
              ...(Number.isInteger(Number(r.targetQty)) && Number(r.targetQty) > 0 ? { targetQty: Number(r.targetQty) } : {}),
            });
          }
          await saveParked(remaining.length > 0 ? { ...parked, items: remaining } : null);
        }
        const errs = result && Array.isArray(result.errors) && result.errors.length > 0
          ? result.errors.join('；')
          : '商品未完全恢复到购物车，请检查购物车后重试';
        throw new Error(errs);
      }
      await saveParked(null);
      try {
        sessionStorage.removeItem(LAST_APPLY_KEY);
        sessionStorage.setItem(LAST_RESTORE_KEY, JSON.stringify({ ts: Date.now(), result }));
        sessionStorage.setItem(REOPEN_KEY, '1');
      } catch {}
      location.reload();
    } catch (err) {
      state.restoreError = err instanceof Error ? err.message : String(err);
      state.restoring = false;
      renderUI();
    }
  }

  async function dismissParked() {
    if (state.restoring || (state.applying && state.applying.status === 'pending') || state.optimizer.status === 'running') return;
    await saveParked(null);
    state.restoreError = null;
    renderUI();
  }

  // ======================================================================
  // 刷新 / 扫描
  // ======================================================================
  function refreshCart(force, forceCatalog) {
    const ctx = detectPageContext();
    state.pageCtx = ctx;
    if (ctx.currencyCode) state.currencyCode = ctx.currencyCode;
    if (ctx.currencySymbol) state.currencySymbol = ctx.currencySymbol;
    const effectiveCtx = {
      ...ctx,
      currencyCode: state.currencyCode,
      currencySymbol: state.currencySymbol,
    };
    const items = scrapeItems(effectiveCtx);
    const sig = items.map((i) => `${i.id}:${i.name}:${i.qty}:${i.lineTotal}:${i.hasPrice}`).join('|');
    if (!force && sig === state.lastScrapeSig) return;
    state.lastScrapeSig = sig;
    state.items = items;
    renderUI();
    if (items.length === 0) {
      if (state.optimizer.status === 'running') {
        // 探测/计算进行中购物车变空：不打断恢复流程，等当前运行结束后排队重跑
        state.optimizer.pendingRerun = true;
        state.optimizer.pendingForceCatalog = !!forceCatalog;
        scheduleEmptyRetry();
        return;
      }
      const opt = state.optimizer;
      opt.status = 'idle';
      opt.error = null;
      opt.progress = { done: 0, total: 0, code: '' };
      opt.baseline = null;
      opt.probes = [];
      opt.initialCart = null;
      opt.plan = null;
      opt.model = null;
      opt.single = null;
      opt.testedSig = '';
      renderUI();
      scheduleEmptyRetry();
      return;
    }
    state.emptyRetries = 0;
    runOptimizer(false, !!forceCatalog);
  }

  // ======================================================================
  // 优惠码抓取 / 实测 / 拆单 + 优惠码联合优化
  // ======================================================================
  function moneyRound(amount) {
    const decimals = ZERO_DECIMAL_CURRENCIES.has(state.currencyCode) ? 0 : 2;
    const m = Math.pow(10, decimals);
    return Math.round((Number(amount) + Number.EPSILON) * m) / m;
  }

  function parseThresholdText(text) {
    if (!text) return null;
    const src = String(text).replace(/<[^>]+>/g, ' ').replace(/,/g, '');
    const re = /满\s*(?:人民币|元)?\s*[¥￥$€£]?\s*(\d+(?:\.\d+)?)/g;
    let m; const vals = [];
    while ((m = re.exec(src))) {
      const n = parseFloat(m[1]);
      if (Number.isFinite(n) && n > 0) vals.push(n);
    }
    return vals.length ? Math.max(...vals) : null;
  }

  function parseShortfallThreshold(text, listSubtotal) {
    if (!text || listSubtotal == null || !Number.isFinite(Number(listSubtotal))) return null;
    const src = String(text).replace(/<[^>]+>/g, ' ');
    const m = src.match(/(?:加入|再买|还差|只差)\s*(?:(?:US|HK)\$|USD|CNY|RMB|[$¥￥€£₩₽])?\s*(\d[\d,.]*)\s*(?:元|块|USD|CNY|RMB)?(?!\s*(?:件|个|瓶|盒|罐|袋|种|项))/i);
    if (!m) return null;
    const shortfall = parseFloat(m[1].replace(/,/g, ''));
    if (!Number.isFinite(shortfall) || shortfall <= 0) return null;
    return moneyRound(shortfall + Number(listSubtotal));
  }

  function parsePercentText(text) {
    if (!text) return null;
    const src = String(text).replace(/<[^>]+>/g, ' ');
    const m = src.match(/(\d+(?:\.\d+)?)\s*%/);
    if (m) return parseFloat(m[1]);
    const zm = src.match(/(\d+(?:\.\d+)?)\s*折/);
    if (zm) {
      let z = parseFloat(zm[1]);
      if (z >= 10) z /= 10;
      const pct = 100 - z * 10;
      if (pct > 0 && pct <= 95) return Math.round(pct * 100) / 100;
    }
    return null;
  }

  function parseOffersHtml(html) {
    const out = new Map();
    const add = (code, meta) => {
      const c = String(code || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{4,20}$/.test(c)) return;
      const prev = out.get(c);
      if (!prev) {
        out.set(c, {
          code: c,
          title: (meta && meta.title) || '',
          desc: (meta && meta.desc) || '',
          link: (meta && meta.link) || '',
          expiry: (meta && meta.expiry) || '',
          source: (meta && meta.source) || 'offers',
        });
      } else {
        if (!prev.title && meta && meta.title) prev.title = meta.title;
        if (!prev.desc && meta && meta.desc) prev.desc = meta.desc;
        if (!prev.link && meta && meta.link) prev.link = meta.link;
      }
    };
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      doc.querySelectorAll('.promotion-card').forEach((card) => {
        let code = '';
        const input = card.querySelector('input[value]');
        if (input) code = (input.value || '').trim();
        if (!code) {
          const m = (card.innerHTML || '').match(/pcode=([A-Z0-9]{3,20})/i);
          if (m) code = m[1];
        }
        if (!code) return;
        const title = (card.querySelector('img[alt]')?.getAttribute('alt')
          || card.querySelector('a[aria-label]')?.getAttribute('aria-label') || '').trim();
        const desc = (card.querySelector('.promo-text-content')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220);
        const link = card.querySelector('a[href]')?.href || '';
        const expiry = (card.querySelector('.promo-expires-at')?.textContent || '').trim();
        add(code, { title, desc, link, expiry, source: 'offers' });
      });
      const bodyText = (doc.body?.textContent || '').replace(/\s+/g, ' ');
      for (const m of bodyText.matchAll(/(?:折扣码|优惠码|折扣代码|使用代码|promo code|use code)[：: ]*\s*([A-Z][A-Z0-9]{3,14})/gi)) {
        const code = m[1].toUpperCase();
        const ctx = bodyText.slice(Math.max(0, m.index - 90), m.index + 160).trim();
        add(code, { desc: ctx.slice(0, 220), source: 'text' });
      }
      for (const m of html.matchAll(/pcode=([A-Z0-9]{3,20})/gi)) add(m[1], { source: 'link' });
    } catch {}
    return Array.from(out.values()).slice(0, 30);
  }

  // 解析 beeherb.ru 的优惠码卡片（每个 .def-col-mini 是一张卡片）
  function parseBeeherbHtml(html) {
    const out = [];
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      doc.querySelectorAll('.def-col-mini').forEach((card) => {
        const a = card.querySelector('.p-bold a, p.p-bold a, a.link');
        const code = a ? (a.textContent || '').trim().toUpperCase() : '';
        if (!/^[A-Z0-9]{3,20}$/.test(code)) return;
        const ps = Array.from(card.querySelectorAll('p.p'))
          .map((p) => (p.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        const mini = card.querySelector('p.mini');
        const note = mini ? (mini.textContent || '').replace(/\s+/g, ' ').trim() : '';
        const desc = ps.filter((t) => t !== note).join(' | ').slice(0, 260);
        const labelEl = card.querySelector('.label');
        const label = labelEl ? (labelEl.textContent || '').trim() : '';
        const link = a ? a.getAttribute('href') || '' : '';
        // 排除推荐码（beeherb 自己的 рефкод）与已知非优惠码
        if (/рефкод/i.test(label) || /[?&]rcode=/i.test(link) || code.toLowerCase() === 'app123') return;
        out.push({
          code,
          title: desc || note || '',
          desc,
          note,
          label,
          link,
          source: 'beeherb',
        });
      });
    } catch {}
    return out;
  }

  function rememberCatalogCodes(codes) {
    if (!Array.isArray(codes)) return;
    for (const item of codes) {
      const code = String(item.code || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{3,20}$/.test(code)) continue;
      const prev = state.optimizer.catalogMetas[code] || {};
      const titles = [];
      for (const t of [prev.title, item.title]) {
        if (t && !titles.some((x) => x === t || x.includes(t))) titles.push(t);
      }
      const descs = [];
      for (const t of [prev.desc, item.desc, prev.note, item.note]) {
        if (t && !descs.some((x) => x === t || x.includes(t))) descs.push(t);
      }
      state.optimizer.catalogMetas[code] = {
        code,
        title: titles.join(' ; ').slice(0, 300),
        desc: descs.join(' ; ').slice(0, 480),
        note: prev.note || item.note || '',
        link: prev.link || item.link || '',
        expiry: prev.expiry || item.expiry || '',
        label: prev.label || item.label || '',
        source: prev.source || item.source || 'catalog',
      };
    }
  }

  function rememberAutoPromo(p) {
    if (!p || !p.code) return;
    const code = String(p.code).trim().toUpperCase();
    if (!/^[A-Z0-9]{3,20}$/.test(code)) return;
    const meta = state.optimizer.catalogMetas[code] || { code };
    if (!meta.desc && p.message) meta.desc = String(p.message).replace(/<[^>]+>/g, ' ').slice(0, 220);
    state.optimizer.catalogMetas[code] = meta;
  }

  async function bgFetchText(url, marker) {
    try {
      if (!chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return null;
      return await chrome.runtime.sendMessage({ type: 'fetchText', url, marker });
    } catch {
      return null;
    }
  }

  function getBundledCodes() {
    try {
      const b = globalThis.__CART_MAKER_BUNDLED_CODES;
      if (b && typeof b === 'object') {
        return {
          beeherb: Array.isArray(b.beeherb) ? b.beeherb : [],
          offers: Array.isArray(b.offers) ? b.offers : [],
          fetchedAt: b.fetchedAt || '',
        };
      }
    } catch {}
    return { beeherb: [], offers: [], fetchedAt: '' };
  }

  async function fetchPromoCatalog(force) {
    const country = (state.pageCtx && state.pageCtx.country) || '';
    const now = Date.now();
    const freshMs = 6 * 3600 * 1000;
    const bundled = getBundledCodes();
    let cached = null;
    try {
      const stash = await chrome.storage.local.get(PROMO_CATALOG_KEY);
      cached = stash && stash[PROMO_CATALOG_KEY] ? stash[PROMO_CATALOG_KEY] : null;
    } catch {}
    const sameCountry = !!(cached && cached.country === country);
    const cachedOffers = sameCountry && Array.isArray(cached.offers) && cached.offers.length ? cached.offers : null;
    const cachedBeeherb = sameCountry && Array.isArray(cached.beeherb) && cached.beeherb.length ? cached.beeherb : null;
    let offers = cachedOffers ? cachedOffers.slice() : bundled.offers.slice();
    let beeherb = cachedBeeherb ? cachedBeeherb.slice() : bundled.beeherb.slice();
    let offersTs = sameCountry ? cached.offersTs || 0 : 0;
    let beeherbTs = sameCountry ? cached.beeherbTs || 0 : 0;
    let offersAttemptTs = sameCountry ? cached.offersAttemptTs || 0 : 0;
    let beeherbAttemptTs = sameCountry ? cached.beeherbAttemptTs || 0 : 0;
    const bundledSources = { offers: !cachedOffers, beeherb: !cachedBeeherb };

    // 仅静默后台抓取（不打开标签页）；beeherb 失败后 30 分钟内不重复尝试，直接用内置快照
    const needOffers = force || (now - offersTs > freshMs && now - offersAttemptTs > 30 * 60 * 1000);
    const needBeeherb = force || (now - beeherbTs > freshMs && now - beeherbAttemptTs > 30 * 60 * 1000);
    const tasks = [];
    if (needOffers) {
      const host = STOREFRONT_HOSTS[country] || 'www.iherb.com';
      const url = `https://${host}/info/sales-and-offers`;
      tasks.push(bgFetchText(url, 'promotion-card').then((resp) => {
        offersAttemptTs = now;
        if (resp && resp.ok && typeof resp.text === 'string' && resp.text.length > 500) {
          const parsed = parseOffersHtml(resp.text);
          if (parsed.length > 0) {
            offers = parsed;
            offersTs = now;
            bundledSources.offers = false;
          }
        }
      }));
    }
    if (needBeeherb) {
      tasks.push(bgFetchText(BEEHERB_URL, 'def-col-mini').then((resp) => {
        beeherbAttemptTs = now;
        if (resp && resp.ok && typeof resp.text === 'string' && resp.text.length > 500) {
          const parsed = parseBeeherbHtml(resp.text);
          if (parsed.length > 0) {
            beeherb = parsed;
            beeherbTs = now;
            bundledSources.beeherb = false;
          }
        }
      }));
    }
    if (tasks.length) {
      try { await Promise.all(tasks); } catch {}
    }

    const map = new Map();
    const addItem = (item) => {
      if (!item || !item.code) return;
      const c = String(item.code).trim().toUpperCase();
      if (!/^[A-Z0-9]{3,20}$/.test(c)) return;
      const prev = map.get(c);
      if (!prev) {
        map.set(c, { ...item, code: c });
      } else {
        const descs = [];
        for (const t of [prev.desc, item.desc]) if (t && !descs.some((x) => x === t || x.includes(t))) descs.push(t);
        prev.desc = descs.join(' ; ').slice(0, 420);
        if (!prev.note && item.note) prev.note = item.note;
        if (!prev.link && item.link) prev.link = item.link;
        if (!prev.expiry && item.expiry) prev.expiry = item.expiry;
      }
    };
    offers.forEach(addItem);
    beeherb.forEach(addItem);
    const codes = Array.from(map.values());
    // 用本次最新抓取/缓存的目录重建元数据，避免强制刷新后旧描述、旧门槛无限累积污染模型
    state.optimizer.catalogMetas = {};
    rememberCatalogCodes(codes);
    const catalog = {
      ts: now,
      country,
      offers,
      beeherb,
      offersTs,
      beeherbTs,
      offersAttemptTs,
      beeherbAttemptTs,
      codes,
      offersCount: offers.length,
      beeherbCount: beeherb.length,
    };
    state.promoCatalog = catalog;
    state.optimizer.catalogSources = {
      offers: offers.length,
      beeherb: beeherb.length,
      bundled: bundledSources.offers || bundledSources.beeherb,
      bundledAt: bundled.fetchedAt,
    };
    try { chrome.storage.local.set({ [PROMO_CATALOG_KEY]: catalog }); } catch {}
    return catalog;
  }

  function collectDomCodes() {
    const out = [];
    try {
      document.querySelectorAll('a[href*="pcode="]').forEach((a) => {
        const m = (a.getAttribute('href') || '').match(/[?&]pcode=([A-Z0-9]{3,20})/i);
        if (m) out.push({ code: m[1].toUpperCase(), source: 'page' });
      });
      const promoSection = document.querySelector('[data-qa-element="promo-code-section"]');
      if (promoSection) {
        const text = promoSection.textContent || '';
        for (const m of text.matchAll(/\b([A-Z][A-Z0-9]{4,14})\b/g)) {
          if (/^(DEC|NEW|GOLD|MYAPP|WELCOME|VIP)/.test(m[1])) out.push({ code: m[1], source: 'page' });
        }
      }
    } catch {}
    return out;
  }

  // 中国区预过滤：根据 beeherb 卡片里的适用地区说明，跳过明确仅限其它国家/地区的码（最终仍以接口实测为准）
  function isRegionRestrictedForCN(cand) {
    const text = [cand && cand.title, cand && cand.desc, cand && cand.note, cand && cand.label].filter(Boolean).join(' ');
    if (!text) return false;
    const t = String(text);
    // 明确排除中国（即使同时写了“所有国家”）
    if (/(?:кроме|не\s+для|не\s+работает\s+(?:в|для)?|исключая)\s*Кита|excluding\s+(?:mainland\s+)?China|except\s+China|not\s+(?:available|valid|work(?:s)?)\s+in\s+China|不含(?:中国|中国大陆)|不支持(?:中国|中国大陆)|不可用(?:于)?中国/i.test(t)) return true;
    if (/(?:Кита|China|中国)/i.test(t)) return false;
    // 宽泛的“多国/大多数国家/精选国家”等，不视为仅限它国
    if (/(?:\d{2,3}\s*стран|всех\s+стран|все\s+страны|всему\s+миру|избранн[а-яё]*\s+стран|большинств[а-яё]*\s+стран|many\s+countries|most\s+countries|selected\s+countries|worldwide|global)/iu.test(t)) return false;
    // 明确的仅限地区表述（注意不能用裸 «для»，否则 «для новых клиентов» 会被误判）
    return /(?:только\s+(?:для|в|на|по)|действует\s+только|работает\s+только|не\s+работает|valid\s+only|only\s+(?:for|in|available|valid)|exclusive\s+to|restricted\s+to|仅限|仅适用|不适用于|不支持)/iu.test(t);
  }

  function collectCandidateCodes(extraCarts) {
    const map = new Map();
    const add = (code, meta) => {
      const c = String(code || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{3,20}$/.test(c)) return;
      if (!map.has(c)) {
        map.set(c, {
          code: c,
          title: (meta && meta.title) || '',
          desc: (meta && meta.desc) || '',
          note: (meta && meta.note) || '',
          label: (meta && meta.label) || '',
          source: (meta && meta.source) || '',
        });
      } else {
        const cur = map.get(c);
        if (!cur.desc && meta && meta.desc) cur.desc = meta.desc;
        if (!cur.title && meta && meta.title) cur.title = meta.title;
      }
    };
    for (const [code, meta] of Object.entries(state.optimizer.catalogMetas || {})) add(code, meta);
    for (const m of collectDomCodes()) add(m.code, m);
    const country = (state.pageCtx && state.pageCtx.country) || '';
    (BUILTIN_CODES[country] || []).forEach((c) => add(c, { source: 'builtin' }));
    (state.customCodes || []).forEach((c) => add(c, { source: 'custom' }));
    for (const cart of extraCarts || []) {
      if (!cart) continue;
      if (cart.autoPromoCode && cart.autoPromoCode.code) {
        add(cart.autoPromoCode.code, { desc: cart.autoPromoCode.message || '', source: 'api' });
        rememberAutoPromo(cart.autoPromoCode);
      }
      if (cart.promoProgressBar && cart.promoProgressBar.code) {
        const msg = cart.promoProgressBar.tooltip || cart.promoProgressBar.message || '';
        add(cart.promoProgressBar.code, { desc: msg, source: 'api' });
        rememberAutoPromo({ code: cart.promoProgressBar.code, message: msg });
      }
    }
    return Array.from(map.values()).slice(0, 500);
  }

  async function runOptimizer(force, forceCatalog) {
    const opt = state.optimizer;
    if (opt.status === 'running') {
      // 运行中再次点「刷新 / 重新优化」时不打断当前探测，但记录请求，结束后自动重新执行
      if (force || forceCatalog) {
        opt.pendingRerun = true;
        opt.pendingForceCatalog = !!forceCatalog;
      }
      return;
    }
    if (state.restoring || (state.applying && state.applying.status === 'pending')) return;
    const sig = `${state.lastScrapeSig}|${opt.testAllCodes ? 'all' : 'region'}`;
    if (!force && opt.status === 'done' && opt.testedSig === sig && opt.model) return;
    // 在任何 await 之前同步占位，防止同一 tick 内多个入口（刷新/重新优化/观察器回调）同时启动两轮优化
    const runId = ++opt.runId;
    opt.status = 'running';
    opt.error = null;
    opt.progress = { done: 0, total: 0, code: '' };
    renderUI();

    let originalCode = null;
    let needsRestore = false;
    let restoredOriginalCode = false;
    let completed = false;
    let markerLastAt = 0;
    opt.restoreFailed = false;
    const heartbeatMarker = () => {
      if (!needsRestore) return;
      const now = Date.now();
      if (now - markerLastAt < 2000) return;
      markerLastAt = now;
      writePendingMarker(originalCode, PAGE_OWNER);
    };
    const restoreOriginalCode = async () => {
      if (restoredOriginalCode || !needsRestore) return true;
      restoredOriginalCode = true;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = originalCode
            ? await requestMain('applyCoupon', { code: originalCode })
            : await requestMain('removeCoupon', {});
          if (r && r.ok) {
            await clearPendingMarker(PAGE_OWNER);
            return true;
          }
        } catch {}
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
      }
      // 恢复失败时至少移除半途测试的优惠码，避免把测试码留在购物车；保留心跳标记，稍后/下次打开页面还能重试恢复原码
      try { await requestMain('removeCoupon', {}); } catch {}
      opt.restoreFailed = true;
      schedulePendingRecovery(PENDING_STALE_MS + 1000);
      return false;
    };

    try {
      const ready = await waitMainWorldReady();
      if (!ready) throw new Error('页面脚本尚未就绪，请刷新 iHerb 购物车页面后重试。');
      // 0) 若存在上次崩溃/其他标签页留下的优惠码探测标记：活跃中的其它标签页先避让，过期标记先恢复原优惠码
      const pendingMarker = await readPendingMarker();
      if (pendingMarker) {
        const age = Date.now() - Number(pendingMarker.updatedAt);
        if (pendingMarker.owner !== PAGE_OWNER && age < PENDING_STALE_MS) {
          throw new Error('检测到另一个标签页正在检测优惠码（或上次检测刚异常中断），请稍候几秒后再点「重新优化」；原优惠码会自动恢复。');
        }
        const okRecover = await recoverPendingMarker(pendingMarker);
        if (!okRecover) throw new Error('检测到上次优惠码检测异常中断且暂时无法自动恢复原优惠码，请刷新页面后重试。');
      }
      // 1) 优惠码目录（iHerb 活动页 + beeherb.ru 全量优惠码）
      opt.progress = {
        done: 0,
        total: 0,
        code: forceCatalog
          ? '正在强制刷新优惠码列表（iHerb 活动页 + beeherb.ru）…'
          : '正在获取优惠码列表（iHerb 活动页 + beeherb.ru）…',
      };
      renderOptimizerProgress();
      let catalog = null;
      try { catalog = await fetchPromoCatalog(!!forceCatalog); } catch {}
      if (catalog) rememberCatalogCodes(catalog.codes);
      if (runId !== opt.runId || !state.mounted) return;

      // 2) 初始购物车状态（记录原始优惠码，检测后恢复）
      const initResp = await requestMain('getCartState', {});
      const initialCart = initResp && initResp.cart ? initResp.cart : null;
      originalCode = initialCart && initialCart.promoCode ? String(initialCart.promoCode).trim().toUpperCase() : null;
      const allCandidates = collectCandidateCodes([initialCart]);
      const country = (state.pageCtx && state.pageCtx.country) || '';
      let candidates = allCandidates;
      let skipped = [];
      if (country === 'CN' && !opt.testAllCodes) {
        candidates = allCandidates.filter((cand) => !isRegionRestrictedForCN(cand));
        skipped = allCandidates.filter((cand) => isRegionRestrictedForCN(cand)).map((c) => c.code);
      }
      opt.fullCatalogCount = allCandidates.length;
      opt.skippedCodes = skipped;
      if (runId !== opt.runId || !state.mounted) return;

      // 3) 移除优惠码，获取无码基准价格
      needsRestore = true;
      markerLastAt = Date.now();
      await writePendingMarker(originalCode, PAGE_OWNER);
      const baseResp = await requestMain('removeCoupon', {});
      let baseCart = baseResp && baseResp.cart ? baseResp.cart : null;
      if (!baseCart) {
        const s = await requestMain('getCartState', {});
        baseCart = s && s.cart ? s.cart : null;
      }
      if (!baseCart) throw new Error('无法读取购物车当前状态，请刷新 iHerb 页面后重试。');
      if (
        originalCode
        && baseCart.promoCode
        && String(baseCart.promoCode).trim().toUpperCase() === originalCode
        && baseCart.promoDiscount
        && baseCart.promoDiscount.validApplied
      ) {
        throw new Error('无法清除当前优惠码以获取无码基准价格，请稍后重试。');
      }
      // 清除原优惠码后接口新出现的 autoPromoCode / promoProgressBar 也加入本轮实测候选
      for (const cand of collectCandidateCodes([baseCart])) {
        if (candidates.some((c) => c.code === cand.code) || skipped.includes(cand.code)) continue;
        if (country === 'CN' && !opt.testAllCodes && isRegionRestrictedForCN(cand)) {
          skipped.push(cand.code);
        } else {
          candidates.push(cand);
        }
      }
      opt.fullCatalogCount = candidates.length + skipped.length;
      opt.skippedCodes = skipped;

      // 4) 逐个实测优惠码
      opt.progress = { done: 0, total: candidates.length, code: candidates[0] ? candidates[0].code : '' };
      renderUI();
      const probes = [];
      for (let i = 0; i < candidates.length; i++) {
        if (runId !== opt.runId || !state.mounted) return;
        heartbeatMarker();
        const cand = candidates[i];
        opt.progress = { done: i, total: candidates.length, code: cand.code };
        renderOptimizerProgress();
        let r = null;
        try {
          r = await requestMain('applyCoupon', { code: cand.code });
        } catch (e) {
          r = { ok: false, status: 0, reason: String((e && e.message) || e), applied: null, cart: null };
        }
        probes.push({
          code: cand.code,
          ok: !!(r && r.ok),
          status: r ? r.status : 0,
          reason: r ? r.reason || '' : '',
          applied: r ? r.applied || null : null,
          cart: r ? r.cart || null : null,
        });
        calibrateFxFromProbe(probes[probes.length - 1], candidates);
        if (r && r.cart) {
          if (r.cart.autoPromoCode) rememberAutoPromo(r.cart.autoPromoCode);
          if (r.cart.promoProgressBar) rememberAutoPromo({ code: r.cart.promoProgressBar.code, message: r.cart.promoProgressBar.tooltip || r.cart.promoProgressBar.message });
        }
        opt.progress = { done: i + 1, total: candidates.length, code: cand.code };
        await new Promise((resolve) => setTimeout(resolve, PROBE_GAP_MS));
      }
      if (runId !== opt.runId || !state.mounted) return;

      // 4b) 对被限流/网络异常（0/429/503）的优惠码做两轮冷却补测，避免漏掉可用码
      const collectRetryIds = () => {
        const idxs = [];
        for (let i = 0; i < probes.length; i++) {
          if (!probes[i].ok && (probes[i].status === 0 || probes[i].status === 429 || probes[i].status === 503)) idxs.push(i);
        }
        return idxs;
      };
      let retryIdx = collectRetryIds();
      for (let round = 0; round < 2 && retryIdx.length > 0; round++) {
        opt.progress = {
          done: Math.max(0, probes.length - retryIdx.length),
          total: probes.length,
          code: round === 0 ? '接口限流/网络异常，稍候补测…' : '再次补测未完成的优惠码…',
        };
        renderOptimizerProgress();
        await new Promise((resolve) => setTimeout(resolve, round === 0 ? 2500 : 4500));
        for (let k = 0; k < retryIdx.length; k++) {
          if (runId !== opt.runId || !state.mounted) return;
          heartbeatMarker();
          const idx = retryIdx[k];
          const code = probes[idx].code;
          opt.progress = { done: Math.max(0, probes.length - retryIdx.length) + k, total: probes.length, code };
          renderOptimizerProgress();
          let r = null;
          try { r = await requestMain('applyCoupon', { code }); } catch (e) { r = { ok: false, status: 0, reason: String((e && e.message) || e), applied: null, cart: null }; }
          probes[idx] = {
            code,
            ok: !!(r && r.ok),
            status: r ? r.status : 0,
            reason: r ? r.reason || '' : '',
            applied: r ? r.applied || null : null,
            cart: r ? r.cart || null : null,
          };
          calibrateFxFromProbe(probes[idx], candidates);
          await new Promise((resolve) => setTimeout(resolve, round === 0 ? 1200 : 1800));
        }
        if (runId !== opt.runId || !state.mounted) return;
        retryIdx = collectRetryIds();
      }
      if (runId !== opt.runId || !state.mounted) return;

      // 5) 恢复原始优惠码
      await restoreOriginalCode();

      // 6) 保存探测结果并求最优解
      opt.baseline = baseCart;
      opt.probes = probes;
      opt.initialCart = initialCart;
      opt.testedSig = sig;
      opt.progress = { done: probes.length, total: probes.length, code: '正在计算最优拆单与优惠码方案…' };
      renderOptimizerProgress();
      await recomputeOptimization();
      if (runId !== opt.runId || !state.mounted) return;
      completed = true;
      opt.status = 'done';
      renderUI();
    } catch (err) {
      if (runId !== opt.runId) return;
      opt.status = 'error';
      opt.error = err instanceof Error ? err.message : String(err);
      renderUI();
    } finally {
      // 中途关闭面板 / 取消 / 异常退出时也必须恢复原优惠码，避免把半途测试的码留在购物车
      if (!completed) {
        await restoreOriginalCode();
      }
      if (!completed && runId === opt.runId && opt.status === 'running') {
        opt.status = 'idle';
        opt.progress = { done: 0, total: 0, code: '' };
        if (state.mounted) {
          renderUI();
          // 面板在恢复原优惠码期间被重新打开时，自动重新开始优化
          setTimeout(() => {
            if (state.mounted && opt.status === 'idle') runOptimizer(false);
          }, 0);
        }
      }
      if (opt.pendingRerun) {
        const pendingForceCatalog = !!opt.pendingForceCatalog;
        opt.pendingRerun = false;
        opt.pendingForceCatalog = false;
        if (state.mounted && runId === opt.runId) {
          setTimeout(() => {
            if (state.mounted && opt.status !== 'running') runOptimizer(true, pendingForceCatalog);
          }, 0);
        }
      }
    }
  }

  function renderOptimizerProgress() {
    try {
      const opt = state.optimizer;
      const el = state.rootEl && state.rootEl.querySelector('#cm-opt-progress');
      if (el) {
        const p = opt.progress;
        el.textContent = p.total > 0
          ? (p.done >= p.total
            ? (p.code || '正在计算最优方案…')
            : `正在检测优惠码 ${Math.min(p.done + 1, p.total)}/${p.total}：${p.code || ''}`)
          : (p.code || '正在准备…');
      }
      const bar = state.rootEl && state.rootEl.querySelector('#cm-opt-bar-fill');
      if (bar && opt.progress.total > 0) {
        bar.style.width = `${Math.round((opt.progress.done / opt.progress.total) * 100)}%`;
      }
    } catch {}
  }

  async function recomputeOptimization() {
    const opt = state.optimizer;
    const baseCart = opt.baseline;
    if (!baseCart) return null;
    const seq = ++recomputeOptimizationSeq;
    try {
      const model = buildModelFromProbes(baseCart, opt.probes, state.settings);
      opt.model = model;
      let plan = null;
      try { plan = await optimizePartitionWithCore(model); } catch {}
      if (seq !== recomputeOptimizationSeq) return opt.plan;
      if (!plan) plan = optimizePartition(model);
      if (seq !== recomputeOptimizationSeq) return opt.plan;
      opt.plan = plan;
      opt.single = plan ? plan.single : null;
      opt.error = null;
    } catch (err) {
      if (seq === recomputeOptimizationSeq) opt.error = err instanceof Error ? err.message : String(err);
    }
    return opt.plan;
  }

  function fxUsdToLocal(fxRates) {
    const local = String(state.currencyCode || '').toUpperCase();
    if (fxRates && Number.isFinite(Number(fxRates['USD:' + local]))) return Number(fxRates['USD:' + local]);
    return DEFAULT_USD_TO_LOCAL[local] || null;
  }

  function convertThresholdToLocal(amount, curHint, fxRates) {
    const local = String(state.currencyCode || 'USD').toUpperCase();
    let cur = String(curHint || '').trim();
    const upper = cur.toUpperCase();
    if (!cur) cur = 'USD';
    else if (cur === '$' || cur === 'US$' || upper === 'DOLLAR' || upper === 'DOLLARS') cur = 'USD';
    else if (cur === '€') cur = 'EUR';
    else if (cur === '£') cur = 'GBP';
    else if (cur === '¥' || cur === '￥') cur = (local === 'JPY' || local === 'CNY') ? local : 'CNY';
    else if (cur === '₩') cur = 'KRW';
    else if (cur === '₽' || /^РУБ/i.test(cur)) cur = 'RUB';
    else if (/^ГРН/i.test(cur)) cur = 'UAH';
    else if (cur === 'ZŁ') cur = 'PLN';
    else if (cur === '元' || cur === '人民币' || upper === 'RMB') cur = 'CNY';
    else if (cur === 'HK$') cur = 'HKD';
    else cur = upper;
    if (!Number.isFinite(Number(amount))) return null;
    if (cur === local) return moneyRound(Number(amount));
    if (cur === 'USD') {
      const rate = fxUsdToLocal(fxRates);
      if (rate) return moneyRound(Number(amount) * rate);
    }
    return null;
  }

  function normalizeTiers(tiers) {
    const byMin = new Map();
    for (const t of tiers || []) {
      if (!t || !Number.isFinite(Number(t.min)) || !Number.isFinite(Number(t.pct))) continue;
      if (!(Number(t.pct) > 0 && Number(t.pct) <= 95)) continue;
      const min = moneyRound(Math.max(0, Number(t.min)));
      const prev = byMin.get(min);
      if (!prev || Number(t.pct) > prev.pct) byMin.set(min, { min, pct: Number(t.pct) });
    }
    return Array.from(byMin.values()).sort((a, b) => a.min - b.min);
  }

  function addTier(list, min, pct) {
    if (!(Number(pct) > 0 && Number(pct) <= 95)) return;
    if (!Number.isFinite(Number(min)) || Number(min) < 0) return;
    const m = moneyRound(Number(min));
    const existing = list.find((t) => Math.abs(t.min - m) < 0.02);
    if (existing) {
      if (Number(pct) > existing.pct) existing.pct = Number(pct);
    } else {
      list.push({ min: m, pct: Number(pct) });
    }
  }

  // 从优惠码说明中解析「满 X 享 Y%」分档（支持俄语 / 英语 / 中文，包含 折 与多档配对）
  // 返回数组附带 unknownThreshold=true 表示说明里存在无法换算成本地货币的门槛，调用方需保守处理。
  function parseTiersFromText(text, fxRates) {
    if (!text) return [];
    const clean = String(text).replace(/<[^>]+>/g, ' ').replace(/\u00a0/g, ' ');
    const segments = clean.split(/[|;；\n]+|(?<=\d),(?=\s)|(?<!\d),(?!\d)/);
    const localCur = String(state.currencyCode || 'USD').toUpperCase();
    const curCode = '(?:USD|EUR|GBP|CHF|PLN|CNY|RMB|JPY|KRW|HKD|TWD|SGD|AUD|CAD|NZD|MYR|THB|PHP|VND|INR|AED|SAR|BRL|MXN|RUB|UAH|руб\\.?|грн|元|人民币)';
    const pctEntries = [];
    const thEntries = [];
    segments.forEach((rawSeg, segIdx) => {
      const seg = rawSeg.trim();
      if (!seg) return;
      const pctRe = /(\d+(?:[.,]\d+)?)\s*(%|折)/g;
      let m;
      while ((m = pctRe.exec(seg))) {
        const val = parseFloat(m[1].replace(',', '.'));
        let pct;
        if (m[2] === '%') pct = val;
        else {
          let z = val;
          if (z >= 10) z /= 10;
          pct = 100 - z * 10;
        }
        if (!(pct > 0 && pct <= 95)) continue;
        const before = seg.slice(Math.max(0, m.index - 16), m.index);
        // 「до 25% / up to 25% / 最高 25%」是封顶宣传语，不能当成分档保底折扣
        if (/(?:до|up\s*to|最高|最多|至多|max(?:imum)?)\s*$/i.test(before)) continue;
        pctEntries.push({ segIdx, pct, pos: m.index, used: false });
      }
      const thRe = new RegExp(
        '(?:при\\s+заказе[^0-9]{0,30}?(?:от|с)|от|over|above|from|满|\\+)\\s*'
        + '(?:(US\\$|HK\\$|[$€£¥￥₩₽])|(' + curCode + '))?\\s*'
        + '(\\d[\\d\\s.,]*\\d|\\d)'
        + '(?:\\s*(' + curCode + '))?',
        'gi'
      );
      while ((m = thRe.exec(seg))) {
        const before = seg.slice(Math.max(0, m.index - 12), m.index);
        if (/(?:до|under|below|less\s+than|低于|不足|至多)\s*$/i.test(before)) continue;
        const amount = parseNumeric(m[3]);
        if (!Number.isFinite(amount) || amount <= 0) continue;
        let curHint = m[1] || m[2] || m[4] || '';
        if (!curHint) curHint = /满|元|人民币|折/.test(seg) ? localCur : 'USD';
        const min = convertThresholdToLocal(amount, curHint, fxRates);
        const unknown = !(min != null && min > 0);
        thEntries.push({ segIdx, min: unknown ? null : min, unknown, pos: m.index, used: false });
      }
    });
    const pairs = [];
    const pairNearest = (pct, sameSegOnly) => {
      let best = null;
      for (const th of thEntries) {
        if (th.used) continue;
        if (sameSegOnly && th.segIdx !== pct.segIdx) continue;
        const dist = sameSegOnly
          ? Math.abs(th.pos - pct.pos)
          : Math.abs(th.segIdx - pct.segIdx) * 100000 + Math.abs(th.pos - pct.pos);
        if (!best || dist < best.dist) best = { th, dist };
      }
      if (!best) return false;
      best.th.used = true;
      pct.used = true;
      pairs.push({ pct: pct.pct, th: best.th });
      return true;
    };
    for (const pct of pctEntries) pairNearest(pct, true);
    for (const pct of pctEntries) if (!pct.used) pairNearest(pct, false);
    const tiers = [];
    let unknownThreshold = false;
    for (const pct of pctEntries) {
      if (pct.used) continue;
      const hasUnknown = thEntries.some((th) => th.unknown)
        || /(?:от|over|above|from|满)\s*(?:€|£|CHF|PLN|EUR|GBP)/i.test(clean);
      if (hasUnknown) { unknownThreshold = true; continue; }
      tiers.push({ min: 0, pct: pct.pct });
    }
    for (const pr of pairs) {
      if (pr.th.unknown || pr.th.min == null) { unknownThreshold = true; continue; }
      tiers.push({ min: pr.th.min, pct: pr.pct });
    }
    const out = normalizeTiers(tiers);
    try { out.unknownThreshold = unknownThreshold; } catch {}
    return out;
  }

  // 解析使用次数限制：0 表示未注明上限（可重复使用）；1 = 首单/仅 1 单；2 = 可用 2 单
  const FIRST_ORDER_RE = /(?:на\s+перв\p{L}*\s+заказ\p{L}*|перв\p{L}*\s+заказ\p{L}*|перв\p{L}*\s+покупк\p{L}*|首次|首单|新人|新用户|新客|新注册|first[\s-]+(?:order|purchase|time)|new\s+customers?|new\s+users?|нов\p{L}*\s+клиент\p{L}*)/iu;

  function parseMaxUsesFromText(text) {
    if (!text) return 0;
    const t = String(text).replace(/<[^>]+>/g, ' ');
    const m = t.match(/(?:сработает|действует|работает)\s+на\s+(\d+)\s+заказ\p{L}*/iu)
      || t.match(/(?:works?|valid)\s+(?:for|on)\s+(\d+)\s+orders?/iu)
      || t.match(/(?:可用|可以使用|可使用)\s*(\d+)\s*单/u);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isInteger(n) && n > 0 && n <= 100000) return n;
    }
    if (FIRST_ORDER_RE.test(t)) return 1;
    return 0;
  }

  function parseFirstOrderOnly(text) {
    if (!text) return false;
    return FIRST_ORDER_RE.test(String(text));
  }

  function calibrateFxFromProbe(probe, candidates) {
    try {
      const cart = probe && probe.cart;
      if (!cart) return;
      const localCur = String(cart.currencyCode || state.currencyCode || '').toUpperCase();
      if (!localCur || localCur === 'USD') return;
      const cand = (candidates || []).find((c) => c.code === probe.code);
      if (!cand) return;
      const text = [cand.title, cand.desc].filter(Boolean).join(' ');
      // 只接受明确带美元标记的说明，避免把 “от 2 000 руб / 100 CHF” 误当成美元阈值
      const mUsd = text.match(/(?:US\$|\$)\s*(\d[\d\s.,]*\d|\d)/i)
        || text.match(/\bUSD\s*(\d[\d\s.,]*\d|\d)/i)
        || text.match(/(\d[\d\s.,]*\d|\d)\s*USD\b/i);
      if (!mUsd) return;
      const usd = parseNumeric(mUsd[1]);
      if (!Number.isFinite(usd) || usd <= 0) return;
      let localThreshold = null;
      if (cart.invalidPromoCodeMessage && cart.subTotal != null && Number.isFinite(Number(cart.subTotal))) {
        const t = parseShortfallThreshold(cart.invalidPromoCodeMessage, Number(cart.subTotal));
        if (t) localThreshold = t;
      }
      if (localThreshold == null) return;
      const rate = localThreshold / usd;
      if (rate > 0.5 && rate < 500) {
        const key = `USD:${localCur}`;
        const prev = Number(state.optimizer.fxRates[key]);
        if (!Number.isFinite(prev) || Math.abs(prev - rate) > 0.02) {
          state.optimizer.fxRates[key] = Math.round(rate * 10000) / 10000;
        }
      }
    } catch {}
  }

  // 从无码基线行项目反推出精确的行金额折扣规则（特价 type1 / 自动购物车折扣 type102 等百分比折扣）。
  // 若无法用行级规则精确复现接口 adjustedTotal，则返回 null，回退到 adjustedTotal/qty 线性近似。
  function deriveBaseRule(li, listUnit, baseUnit, qty, adjustedTotal) {
    if (!(qty > 0) || !Number.isFinite(adjustedTotal) || adjustedTotal < 0) return null;
    if (!(listUnit > 0)) return null;
    const lineList = moneyRound(listUnit * qty);
    const discounts = Array.isArray(li.discounts) ? li.discounts : [];
    const steps = [];
    for (const d of discounts) {
      const t = Number(d.type);
      // 基线里常见 type1（特价）/ type102（购物车 15% 等自动折扣）；其它行级百分比折扣也纳入候选
      if (t === 50) continue; // 手工优惠码不会出现在无码基线里
      if (d.valueType != null && Number(d.valueType) !== 0) continue;
      const pct = Number(d.value);
      if (!(pct > 0 && pct <= 95)) continue;
      if (!(Number(d.amount) > 0)) continue;
      steps.push({ pct });
    }
    if (steps.length > 16) return null; // 与 Rust/WASM 协议上限保持一致，避免截断造成模型分歧
    const matches = (arr) => {
      let line = lineList;
      for (const st of arr) {
        line = moneyRound(line - moneyRound(line * st.pct / 100));
      }
      return Math.abs(line - adjustedTotal) <= 0.011;
    };
    if (steps.length > 0 && matches(steps)) return { steps };
    if (steps.length > 1) {
      for (const st of steps) if (matches([st])) return { steps: [st] };
      const sumPct = steps.reduce((s, x) => s + x.pct, 0);
      if (sumPct > 0 && sumPct <= 95 && matches([{ pct: sumPct }])) return { steps: [{ pct: sumPct }] };
    }
    // 即使接口字段缺省折扣明细，也尝试从行总额反推整数/两位小数百分比并精确复现
    if (lineList > 0 && adjustedTotal < lineList) {
      const rawPct = (1 - adjustedTotal / lineList) * 100;
      const pInt = Math.round(rawPct);
      if (pInt > 0 && pInt <= 95 && matches([{ pct: pInt }])) return { steps: [{ pct: pInt }] };
      const pDec = Math.round(rawPct * 100) / 100;
      if (pDec > 0 && pDec <= 95 && matches([{ pct: pDec }])) return { steps: [{ pct: pDec }] };
    }
    if (matches([])) return { steps: [] };
    return null;
  }

  function buildModelFromProbes(baseCart, probes, settings) {
    const isCN = baseCart.country === 'CN' || String(baseCart.currencyCode || '').toUpperCase() === 'CNY';
    const domById = new Map();
    for (const it of state.items || []) if (it.pid) domById.set(String(it.pid), it);

    const items = [];
    for (const li of baseCart.lineItems || []) {
      const pid = li.productId != null ? String(li.productId) : null;
      const qty = Math.max(0, Math.floor(Number(li.quantity) || 0));
      if (!pid || qty <= 0) continue;
      const baseUnit = (Number(li.adjustedTotal) || 0) / qty;
      const listUnit = Number(li.listPrice) || 0;
      const domItem = domById.get(pid);
      const name = (domItem && domItem.name) || [li.brandName, li.title].filter(Boolean).join(', ') || li.title || '(未命名商品)';
      const discounts = Array.isArray(li.discounts) ? li.discounts : [];
      // iHerb 的「特价」商品（折扣类型 1）不参与品牌满额免邮活动，也不计入活动小计
      const isSpecial = discounts.some((d) => Number(d.type) === 1 || /特价/.test(String(d.displayType || '')));
      const adjustedTotal = Number(li.adjustedTotal) || 0;
      const baseRule = deriveBaseRule(li, listUnit, baseUnit, qty, adjustedTotal);
      items.push({
        id: 'p-' + pid,
        pid,
        name,
        imgUrl: domItem ? domItem.imgUrl : undefined,
        qty,
        listUnit,
        baseUnit,
        brandCode: li.brandCode || '',
        partNumber: li.partNumber || '',
        isSpecial,
        baseRule,
      });
    }
    const brandPromoMinDefault = isCN ? 140 : 0;
    const brandPromoMin = settings.brandPromoMin != null
      ? Math.max(0, Number(settings.brandPromoMin) || 0)
      : brandPromoMinDefault;
    const model = {
      items,
      isCN,
      currencyCode: baseCart.currencyCode || state.currencyCode,
      taxRate: CN_VAT_RATE,
      taxFreeMax: Math.max(0, Number(settings.taxFreeMax) || 0),
      freeShippingMin: Math.max(0, Number(settings.freeShippingMin) || 0),
      shippingFee: Math.max(0, Number(settings.shippingFee) || 0),
      brandPromoMin: brandPromoMin,
      profiles: [],
      invalid: [],
      conditionals: [],
    };

    const fxRates = state.optimizer.fxRates || {};
    const codeMeta = (code) => (state.optimizer.catalogMetas && state.optimizer.catalogMetas[code]) || {};
    const baseListSubtotal = Number(baseCart.subTotal) || 0;

    for (const probe of probes) {
      const code = probe.code;
      const codeNorm = String(code || '').trim().toUpperCase();
      const meta = codeMeta(code);
      const metaText = [meta.title, meta.desc, meta.note, meta.label].filter(Boolean).join(' ; ');
      const cart = probe.cart;
      const odRaw = cart && cart.promoDiscount ? cart.promoDiscount : null;
      const odCode = odRaw && odRaw.couponCode ? String(odRaw.couponCode).trim().toUpperCase() : '';
      const appliedCode = probe.applied && probe.applied.code ? String(probe.applied.code).trim().toUpperCase() : '';
      const cartCode = cart && cart.promoCode ? String(cart.promoCode).trim().toUpperCase() : '';
      const primaryAppliedCode = odCode || appliedCode || cartCode;
      // 防御：接口返回的已应用码必须就是正在检测的码，避免把上一枚码/GOLDCN 的折扣归到当前码头上
      const codeMismatch = !!primaryAppliedCode && primaryAppliedCode !== codeNorm;
      const od = odRaw && (!odCode || odCode === codeNorm) ? odRaw : null;
      const cartDiscounts = cart && Array.isArray(cart.cartDiscount) ? cart.cartDiscount : [];
      const cdRaw = cartDiscounts.find((cd) => cd && Number(cd.discountType) === 50) || null;
      const cd0 = cdRaw && !codeMismatch ? cdRaw : null;
      // 只采纳与当前检测优惠码同码的自动推荐/进度提示，避免把 GOLDCN 等其它码的满额/折扣写进当前码的模型
      const autoPromoForCode = cart && cart.autoPromoCode && String(cart.autoPromoCode.code || '').trim().toUpperCase() === codeNorm
        ? cart.autoPromoCode : null;
      const progressForCode = cart && cart.promoProgressBar && String(cart.promoProgressBar.code || '').trim().toUpperCase() === codeNorm
        ? cart.promoProgressBar : null;
      const cartSub = cart ? cart.subTotal : null;
      const probeListSubtotal = cartSub != null && Number.isFinite(Number(cartSub)) ? Number(cartSub) : baseListSubtotal;
      const messages = [
        cart && cart.invalidPromoCodeMessage,
        od && od.message,
        od && od.invalidMessage,
        cd0 && cd0.eligibleMessage,
        cd0 && cd0.discountMessage,
        autoPromoForCode && autoPromoForCode.message,
        progressForCode && progressForCode.tooltip,
      ].filter(Boolean).join(' ');

      // 1) 分档：说明文字（如 “25% на заказы от $60 | 15% ... от $40”）
      let tiers = parseTiersFromText(metaText, fxRates);
      let unknownTierThreshold = !!tiers.unknownThreshold;

      // 2) API 提示里的本地货币门槛（最准确）
      const shortfallMsg = (cart && cart.invalidPromoCodeMessage) || (od && od.invalidMessage) || (od && od.message) || '';
      let apiThresholdAdded = false;
      const tShort = parseShortfallThreshold(shortfallMsg, probeListSubtotal);
      if (tShort) {
        const pm = shortfallMsg.match(/解锁\s*(?:<[^>]+>)?\s*(\d+(?:\.\d+)?)\s*%/) || shortfallMsg.match(/(\d+(?:\.\d+)?)\s*%/);
        const pctShort = pm ? parseFloat(pm[1]) : (cd0 && Number(cd0.discountValueType) === 0 ? Number(cd0.discountValue) : parsePercentText(metaText));
        addTier(tiers, tShort, pctShort);
        apiThresholdAdded = true;
      }
      // “只差 ¥X 即享 Y% 优惠” → 更高一档
      const nextM = messages.match(/只差\s*(?:<[^>]+>)?\s*[¥￥$€£]?\s*([\d,.]+)[^%]*?(\d+(?:\.\d+)?)\s*%/);
      if (nextM) {
        const diff = parseFloat(nextM[1].replace(/,/g, ''));
        const nextPct = parseFloat(nextM[2]);
        if (Number.isFinite(diff) && diff > 0) {
          addTier(tiers, probeListSubtotal + diff, nextPct);
          apiThresholdAdded = true;
        }
      }
      // 直接“满 ¥X / 享 Y% 或 Y 折”提示：按分句配对，避免把「已享 10%，满 ¥300 享 20%」配成 300→10%
      const msgParts = [
        cart && cart.invalidPromoCodeMessage,
        autoPromoForCode && autoPromoForCode.message,
        progressForCode && progressForCode.tooltip,
      ].filter(Boolean);
      let tMsgAny = null;
      for (const rawMsg of msgParts) {
        const plainMsg = String(rawMsg).replace(/<[^>]+>/g, ' ');
        const clauses = plainMsg.split(/[，,;；|]+/);
        let matchedClause = null;
        let thresholdVal = null;
        for (const cl of clauses) {
          const tv = parseThresholdText(cl);
          if (tv != null) { matchedClause = cl; thresholdVal = tv; break; }
        }
        if (thresholdVal == null) continue;
        tMsgAny = thresholdVal;
        const pctForT = (matchedClause && parsePercentText(matchedClause))
          || parsePercentText(plainMsg)
          || (cd0 && Number(cd0.discountValueType) === 0 ? Number(cd0.discountValue) : null)
          || parsePercentText(metaText);
        addTier(tiers, thresholdVal, pctForT);
        apiThresholdAdded = true;
      }
      const tMsg = tMsgAny;
      // 若 API 已给出本地货币门槛，优先信任 API 档位，取消“门槛币种不可换算”的保守标记
      if (apiThresholdAdded) unknownTierThreshold = false;
      tiers = normalizeTiers(tiers);

      const validApplied = !!(probe.ok && probe.applied && probe.applied.validApplied && Number(probe.applied.rawAmount) > 0 && cart && !codeMismatch);
      if (validApplied) {
        const cartLines = new Map();
        for (const li of cart.lineItems || []) {
          if (li.productId != null) cartLines.set(String(li.productId), li);
        }
        const anchorUnit = new Array(items.length).fill(0);
        const eligible = new Array(items.length).fill(false);
        let appliedPct = null;
        let hasNonPctType50 = false;
        for (let idx = 0; idx < items.length; idx++) {
          const it = items[idx];
          const li = cartLines.get(it.pid);
          let unit = it.baseUnit;
          if (li && Number(li.quantity) > 0) {
            const u = (Number(li.adjustedTotal) || 0) / Number(li.quantity);
            if (Number.isFinite(u) && u > 0) unit = Math.min(it.baseUnit, u);
            for (const d of li.discounts || []) {
              if (Number(d.type) !== 50) continue;
              if (Number(d.amount) > 0) eligible[idx] = true;
              // 百分比折扣必须明确 valueType === 0；固定金额/其它类型不能当百分比外推
              if (d.valueType != null && Number(d.valueType) !== 0) {
                hasNonPctType50 = true;
              } else if (Number(d.valueType) === 0 && Number(d.value) > 0) {
                appliedPct = Number(d.value);
              }
            }
          }
          anchorUnit[idx] = unit;
        }
        if (cd0 && cd0.discountValueType != null && Number(cd0.discountValueType) !== 0) hasNonPctType50 = true;
        if (appliedPct == null && cd0 && cd0.discountValueType != null && Number(cd0.discountValueType) === 0 && Number(cd0.discountValue) > 0) {
          appliedPct = Number(cd0.discountValue);
        }
        const appliedPctNumber = appliedPct != null && appliedPct > 0 && appliedPct <= 95 ? Number(appliedPct) : null;
        const capWording = /(?:до|up\s*to|最高|最多|至多|max(?:imum)?)\s*\d+(?:[.,]\d+)?\s*%|封顶|cap(?:ped)?\s*at/i.test(metaText);

        // 用整单实测校验百分比模型：优先按原价打折（iHerb 常态），若特价商品也可叠加则尝试按券前价打折，
        // 选与实测总额更接近的基数规则；固定金额/封顶/不匹配则退化为“整单实测单价线性外推”。
        let usePctModel = false;
        let discountBase = 'list';
        if (appliedPctNumber && eligible.some(Boolean) && !hasNonPctType50 && !capWording) {
          const actualGross = Number(cart.adjustedSubTotal);
          const zeroDec = ZERO_DECIMAL_CURRENCIES.has(state.currencyCode) ? 1 : 0;
          // 行级取整后逐行求和应与接口一致；只允许每行几分的舍入误差，避免把有封顶/特殊规则的码误判成普通百分比模型
          const tol = Math.max(0.06, 0.012 * Math.max(1, items.length), zeroDec);
          let bestDiff = Infinity;
          for (const mode of ['list', 'base']) {
            let predGross = 0;
            for (let idx = 0; idx < items.length; idx++) {
              const it = items[idx];
              predGross += lineGrossWithPct(it, it.qty, eligible[idx], appliedPctNumber, mode);
            }
            predGross = moneyRound(predGross);
            if (!Number.isFinite(actualGross)) continue;
            const diff = Math.abs(predGross - actualGross);
            if (diff <= tol && diff < bestDiff) {
              bestDiff = diff;
              usePctModel = true;
              discountBase = mode;
            }
          }
        }

        if (usePctModel) {
          if (unknownTierThreshold) {
            // 说明里的门槛币种无法换算：保守地只保留以实测购物车原价为门槛的当前档位
            tiers = [{ min: probeListSubtotal > 0 ? moneyRound(probeListSubtotal) : 0, pct: appliedPctNumber }];
          } else {
            tiers = tiers.map((t) => ({ ...t }));
            let probeHit = null;
            for (const t of tiers) {
              if (t.pct == null) continue;
              if (probeListSubtotal + 1e-9 >= t.min && (!probeHit || t.min >= probeHit.min)) probeHit = t;
            }
            // 实测 appliedPct 是当前规模下的真实折扣，若说明解析出的档位在实测规模下与之不符，以实测为准
            if (!probeHit || Math.abs(probeHit.pct - appliedPctNumber) > 0.01) {
              if (probeHit && probeHit.pct > appliedPctNumber) {
                probeHit.pct = appliedPctNumber;
              } else {
                addTier(tiers, probeListSubtotal > 0 ? probeListSubtotal : 0, appliedPctNumber);
              }
              tiers = normalizeTiers(tiers);
            }
          }
        } else {
          // 非百分比 / 固定金额 / 封顶 / 特殊规则：退化为“整单实测单价线性外推”模型
          const matchTier = tiers.find((t) => t.pct === appliedPctNumber);
          const minTier = matchTier
            ? matchTier.min
            : (tiers.length ? Math.min(...tiers.map((t) => t.min)) : (probeListSubtotal > 0 ? moneyRound(probeListSubtotal) : 0));
          tiers = [{ min: minTier, pct: null }];
        }

        const totalBase = items.reduce((t, it) => t + lineBaseTotal(it, it.qty), 0);
        const totalWith = items.reduce((t, it, idx) => t + moneyRound(anchorUnit[idx] * it.qty), 0);
        model.profiles.push({
          code,
          rateModel: usePctModel,
          discountBase,
          tiers,
          appliedPct: appliedPctNumber,
          eligible,
          unitPrice: anchorUnit,
          threshold: tiers.length ? Math.min(...tiers.map((t) => t.min)) : 0,
          pct: appliedPctNumber,
          firstOrderOnly: parseFirstOrderOnly(metaText),
          maxUses: parseMaxUsesFromText(metaText),
          totalDiscount: Number(probe.applied.rawAmount) || 0,
          totalBase: moneyRound(totalBase),
          totalWith: moneyRound(totalWith),
          netDiscount: moneyRound(totalBase - totalWith),
          summary: od && od.message ? String(od.message).replace(/<[^>]+>/g, '') : '',
          meta,
        });
      } else {
        let reason = '';
        if (probe.applied && probe.applied.invalidMessage) reason = String(probe.applied.invalidMessage).replace(/<[^>]+>/g, '');
        else if (codeMismatch) reason = `接口返回的已应用优惠码为 ${primaryAppliedCode}，与检测码 ${codeNorm} 不一致`;
        else if (probe.applied && probe.applied.validApplied && !(Number(probe.applied.rawAmount) > 0)) reason = '当前购物车没有可优惠的商品';
        else if (od && od.message) reason = String(od.message).replace(/<[^>]+>/g, '');
        else if (!probe.ok && (probe.status === 0 || probe.status === 429 || probe.status === 503)) reason = '接口限流或网络异常，未完成检测（点“重新优化”可重试）';
        else if (!probe.ok && probe.reason) reason = String(probe.reason).replace(/<[^>]+>/g, '');
        else if (cd0 && cd0.eligibleMessage) reason = String(cd0.eligibleMessage).replace(/<[^>]+>/g, '');
        else if (probe.ok) reason = '当前购物车不可用';
        else reason = '无效的优惠码';
        const pctVal = parsePercentText(messages)
          || (cd0 && Number(cd0.discountValueType) === 0 && Number(cd0.discountValue) > 0 ? Number(cd0.discountValue) : null)
          || parsePercentText(reason);
        const isThresholdOnly = tiers.length > 0 && !(probe.applied && probe.applied.validApplied) && /满|加入|条件|尚未满足|解锁|от\s|over/i.test(`${messages} ${reason}`);
        model.invalid.push({ code, reason: reason.slice(0, 86), threshold: tiers.length ? tiers[0].min : 0, pct: pctVal, tiers, meta });
        if (isThresholdOnly) model.conditionals.push({ code, threshold: tiers[0].min, pct: pctVal, tiers, reason: reason.slice(0, 86) });
      }
    }
    model.profiles.sort((a, b) => b.totalDiscount - a.totalDiscount || a.code.localeCompare(b.code));
    return model;
  }

  // 基线（无手工优惠码时）商品行金额：iHerb 的自动折扣（如 15% 购物车优惠 / 特价 40%）也是
  // 按「行小计 × 折扣率」四舍五入后再从行小计扣除，不能简单用 adjustedTotal/qty 线性乘件数
  // （实测 61865 券前价：1 件 105.89、2 件 211.79、3 件 317.68、5 件 529.46，线性外推会差 1 分）。
  function lineBaseTotal(it, k) {
    if (!k) return 0;
    const rule = it.baseRule;
    if (rule && Array.isArray(rule.steps)) {
      const basePrice = it.listUnit > 0 ? it.listUnit : it.baseUnit;
      let line = moneyRound(basePrice * k);
      // 与二进制协议最多 16 步保持一致
      for (const step of rule.steps.slice(0, 16)) {
        const pct = Number(step && step.pct);
        if (!(pct > 0 && pct <= 95)) continue;
        const disc = moneyRound(line * pct / 100);
        line = moneyRound(line - disc);
      }
      return line;
    }
    return moneyRound(it.baseUnit * k);
  }

  // iHerb 实测的折扣行金额算法：适用商品先按折扣基数行小计 × 折扣率并四舍五入得到折扣额，
  // 再用基数行小计减去折扣额（例：原价 ¥622.90、25% → 折扣 ¥155.73 → 实付 ¥467.17）。
  // discountBase: 'list'（默认，按原价 listPrice 打折）或 'base'（按券前价打折，兼容特价可叠加的码）。
  function lineGrossWithPct(it, k, eligible, pct, discountBase) {
    if (!eligible || pct == null) return lineBaseTotal(it, k);
    const useBase = discountBase === 'base';
    if (useBase) {
      const lineBase = lineBaseTotal(it, k);
      const disc = moneyRound(lineBase * pct / 100);
      return moneyRound(lineBase - disc);
    }
    const basePrice = it.listUnit > 0 ? it.listUnit : it.baseUnit;
    const lineBase = moneyRound(basePrice * k);
    const disc = moneyRound(lineBase * pct / 100);
    return moneyRound(lineBase - disc);
  }

  function computeOrderFinal(gross, baseSubtotal, listSubtotal, model, maxItemQty, promo) {
    let preTax = gross, exempt = false, taxSaving = 0, goodsCost = gross;
    if (model.isCN) {
      preTax = moneyRound(gross / (1 + model.taxRate));
      if (preTax <= model.taxFreeMax + 1e-9) {
        exempt = true;
        goodsCost = preTax;
        taxSaving = moneyRound(gross - preTax);
      } else {
        taxSaving = 0;
      }
    }
    // 免邮规则（2026-12 在真实中国区购物车接口上逐项实测校准）：
    //  1) 标准免邮：券前小计 baseSubtotal（商品折扣/自动优惠后、手动优惠码前，接口 adjustedSubTotal）≥ 免邮门槛；
    //  2) 品牌活动免邮：订单含指定品牌（实测 CGN / DRB）的普通（非特价）商品，且非特价商品券前小计 ≥ 品牌活动门槛（实测 ¥140）。
    //  两者都以优惠码前的券前金额计算；特价商品（折扣类型 1）不计入活动小计、也不能触发。
    let freeShip = false;
    let shipBasis = 'none';
    if (baseSubtotal + 1e-9 >= model.freeShippingMin) {
      freeShip = true;
      shipBasis = 'standard';
    } else if (
      model.isCN
      && Number(model.brandPromoMin) > 0
      && promo
      && promo.hasBrandQualifier
      && promo.regularBaseSubtotal + 1e-9 >= Number(model.brandPromoMin)
    ) {
      freeShip = true;
      shipBasis = 'brand';
    }
    const shipping = freeShip ? 0 : moneyRound(model.shippingFee);
    return {
      total: moneyRound(goodsCost + shipping),
      goodsCost: moneyRound(goodsCost),
      shipping,
      exempt,
      taxSaving,
      freeShip,
      shipBasis,
      regularBaseSubtotal: promo ? moneyRound(promo.regularBaseSubtotal) : 0,
      hasBrandQualifier: !!(promo && promo.hasBrandQualifier),
      gross: moneyRound(gross),
      preTax: moneyRound(preTax),
    };
  }

  function evaluateOrder(counts, model, profilesOverride) {
    const items = model.items;
    const profiles = profilesOverride || model.profiles;
    let listSubtotal = 0;
    let baseSubtotal = 0;
    let regularBaseSubtotal = 0;
    let hasBrandQualifier = false;
    let maxItemQty = 0;
    for (let i = 0; i < items.length; i++) {
      const k = counts[i];
      if (!k) continue;
      const it = items[i];
        listSubtotal += moneyRound(it.listUnit * k);
        const lineBase = lineBaseTotal(it, k);
        baseSubtotal += lineBase;
      if (!it.isSpecial) {
        regularBaseSubtotal += lineBase;
        if (CN_BRAND_PROMO_BRANDS.has(String(it.brandCode || '').toUpperCase())) hasBrandQualifier = true;
      }
      if (k > maxItemQty) maxItemQty = k;
    }
    listSubtotal = moneyRound(listSubtotal);
    baseSubtotal = moneyRound(baseSubtotal);
    regularBaseSubtotal = moneyRound(regularBaseSubtotal);
    const promoInfo = { regularBaseSubtotal, hasBrandQualifier };
    const noneFinal = computeOrderFinal(baseSubtotal, baseSubtotal, listSubtotal, model, maxItemQty, promoInfo);
    let best = {
      code: null,
      codeSavings: 0,
      baseSubtotal,
      listSubtotal,
      pctUsed: null,
      ...noneFinal,
      feasible: model.isCN || baseSubtotal <= model.taxFreeMax + 1e-9,
    };
    const better = (cand, cur) => {
      if (!cand.feasible) return false;
      if (!cur.feasible) return true;
      if (cand.total < cur.total - 1e-9) return true;
      if (Math.abs(cand.total - cur.total) <= 1e-9 && cand.codeSavings > cur.codeSavings + 1e-9) return true;
      return false;
    };
    for (const prof of profiles) {
      let pct = null;
      if (prof.rateModel && Array.isArray(prof.tiers) && prof.tiers.length) {
        let hit = null;
        for (const t of prof.tiers) {
          if (t.pct == null) continue;
          if (listSubtotal + 1e-9 >= t.min && (!hit || t.min >= hit.min)) hit = t;
        }
        if (!hit) continue;
        pct = hit.pct;
      } else if (prof.threshold && listSubtotal + 1e-9 < prof.threshold) {
        continue;
      }
      let gross = 0;
      if (prof.rateModel && pct != null) {
        for (let i = 0; i < items.length; i++) {
          const k = counts[i];
          if (!k) continue;
          gross += lineGrossWithPct(items[i], k, !!(prof.eligible && prof.eligible[i]), pct, prof.discountBase);
        }
      } else {
        for (let i = 0; i < items.length; i++) {
          const k = counts[i];
          if (!k) continue;
          const rawUnit = prof.unitPrice ? Number(prof.unitPrice[i]) : NaN;
          const unit = Number.isFinite(rawUnit) ? rawUnit : items[i].baseUnit;
          gross += moneyRound(unit * k);
        }
      }
      gross = moneyRound(gross);
      const final = computeOrderFinal(gross, baseSubtotal, listSubtotal, model, maxItemQty, promoInfo);
      const cand = {
        code: prof.code,
        codeSavings: moneyRound(baseSubtotal - gross),
        baseSubtotal,
        listSubtotal,
        pctUsed: pct,
        ...final,
        feasible: model.isCN || final.gross <= model.taxFreeMax + 1e-9,
      };
      if (better(cand, best)) best = cand;
    }
    return best;
  }

  function heuristicOrderIndices(subModel, q, strides) {
    const items = subModel.items;
    const n = items.length;
    const evalCounts = (counts) => evaluateOrder(counts, subModel);
    const orders = [];
    const units = [];
    for (let i = 0; i < n; i++) for (let k = 0; k < q[i]; k++) units.push(i);
    units.sort((a, b) => items[b].baseUnit - items[a].baseUnit);
    for (const i of units) {
      let best = null;
      for (let oi = 0; oi < orders.length; oi++) {
        const prev = orders[oi];
        const prevEval = evalCounts(prev);
        prev[i] += 1;
        const nextEval = evalCounts(prev);
        prev[i] -= 1;
        if (!nextEval.feasible) continue;
        const delta = nextEval.total - prevEval.total;
        if (!best || delta < best.delta) best = { type: 'add', oi, delta };
      }
      const single = new Array(n).fill(0);
      single[i] = 1;
      const singleEval = evalCounts(single);
      if (singleEval.feasible && (!best || singleEval.total < best.delta)) best = { type: 'new', delta: singleEval.total };
      if (!best) {
        const forced = new Array(n).fill(0);
        forced[i] = 1;
        orders.push(forced);
      } else if (best.type === 'add') {
        orders[best.oi][i] += 1;
      } else {
        const fresh = new Array(n).fill(0);
        fresh[i] = 1;
        orders.push(fresh);
      }
    }
    const evalList = (list) => {
      let t = 0;
      for (const o of list) {
        const e = evalCounts(o);
        if (!e.feasible) return Infinity;
        t += e.total;
      }
      return t;
    };
    let bestTotal = evalList(orders);
    for (let iter = 0; iter < 20; iter++) {
      let improved = false;
      for (let a = 0; a < orders.length && !improved; a++) {
        for (let b = a + 1; b < orders.length; b++) {
          const merged = orders[a].map((v, i) => v + orders[b][i]);
          const me = evalCounts(merged);
          if (!me.feasible) continue;
          const oldSum = evalCounts(orders[a]).total + evalCounts(orders[b]).total;
          if (bestTotal - oldSum + me.total < bestTotal - 1e-9) {
            orders.splice(b, 1);
            orders[a] = merged;
            bestTotal = bestTotal - oldSum + me.total;
            improved = true;
            break;
          }
        }
      }
      if (!improved) break;
    }
    // 直接返回计数向量：商品种类很多时 stateCount 会超过 Number.MAX_SAFE_INTEGER，编码成单一 Number 会丢件
    return orders.map((counts) => counts.slice());
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // 大规模购物车（商品多、状态空间超出精确 DP）的求解器：
  // 1) 对每个订单子集精确求解「受使用次数限制的优惠码（首单码共享 1 单名额 / 限 N 单码）」分配；
  // 2) 多起点按免税容量装箱 + 模拟退火（移动/交换/拆分/合并/同款归拢）+ 确定性局部打磨，
  //    能量函数始终是「精确分配优惠码后的总实付」，避免把只用一次的首单码重复计入多单。
  function heuristicOptimizeOrders(subModel, q, strides, limitInfoInput) {
    const items = subModel.items;
    const n = items.length;
    const units = [];
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < q[i]; k++) units.push(i);
    }
    const U = units.length;
    if (U === 0) return [];

    const limitInfo = limitInfoInput || buildLimitDims(subModel);
    const dims = limitInfo.dims;
    const dimCount = limitInfo.dimCount;
    const dimOfCode = limitInfo.dimOfCode;
    const limitedProfiles = [];
    const unlimitedProfiles = [];
    for (const p of subModel.profiles || []) {
      if (dimOfCode.has(p.code)) limitedProfiles.push(p);
      else unlimitedProfiles.push(p);
    }

    const countsOfUnits = (unitList) => {
      const c = new Array(n).fill(0);
      for (const ui of unitList) c[units[ui]] += 1;
      return c;
    };
    const cloneSol = (sol) => sol.map((o) => o.slice());

    // 每个「订单商品数量组合」的候选码：不限次最优（含无码） + 每个受限码的最优结果
    const optionCache = new Map();
    const getOptions = (counts) => {
      const key = counts.join(',');
      let opt = optionCache.get(key);
      if (opt) return opt;
      const baseEv = evaluateOrder(counts, subModel, unlimitedProfiles);
      const limited = [];
      for (const p of limitedProfiles) {
        const ev = evaluateOrder(counts, subModel, [p]);
        if (ev.code === p.code && ev.feasible) {
          const info = dimOfCode.get(p.code);
          limited.push({
            code: p.code,
            ev,
            dimIndex: info.dimIndex,
            stride: dims[info.dimIndex].stride,
          });
        }
      }
      opt = { baseEv, limited };
      optionCache.set(key, opt);
      return opt;
    };

    // 给定拆单方案（unitList 数组），精确求最优优惠码分配（遵守首单码共享名额 / 限 N 单约束）
    const solveAssignment = (sol) => {
      const k = sol.length;
      const optsList = new Array(k);
      for (let j = 0; j < k; j++) {
        optsList[j] = sol[j] && sol[j].length ? getOptions(countsOfUnits(sol[j])) : null;
      }
      if (!limitedProfiles.length) {
        let cost = 0;
        const choices = new Array(k).fill(null);
        for (let j = 0; j < k; j++) {
          const opts = optsList[j];
          if (!opts) continue;
          cost += opts.baseEv.total;
          choices[j] = { ev: opts.baseEv, code: opts.baseEv.code || null };
        }
        return { cost, choices };
      }
      const S = dimCount;
      let cur = new Array(S).fill(Infinity);
      let curChoices = new Array(S).fill(null);
      cur[0] = 0;
      curChoices[0] = [];
      for (let j = 0; j < k; j++) {
        const opts = optsList[j];
        if (!opts) continue;
        const nxt = new Array(S).fill(Infinity);
        const nxtChoices = new Array(S).fill(null);
        for (let ds = 0; ds < S; ds++) {
          if (!(cur[ds] < Infinity)) continue;
          const prevChoices = curChoices[ds];
          // 选项 1：无码或不限次数的优惠码（内含最优选择）
          const baseCost = cur[ds] + opts.baseEv.total;
          if (baseCost < nxt[ds] - 1e-9) {
            nxt[ds] = baseCost;
            const arr = prevChoices.slice();
            arr.push({ ev: opts.baseEv, code: opts.baseEv.code || null });
            nxtChoices[ds] = arr;
          }
          // 选项 2：受使用次数限制的优惠码
          for (const lo of opts.limited) {
            if (!limitDimCanUse(ds, dims, lo.dimIndex)) continue;
            const nds = ds + lo.stride;
            const c = cur[ds] + lo.ev.total;
            if (c < nxt[nds] - 1e-9) {
              nxt[nds] = c;
              const arr = prevChoices.slice();
              arr.push({ ev: lo.ev, code: lo.code });
              nxtChoices[nds] = arr;
            }
          }
        }
        cur = nxt;
        curChoices = nxtChoices;
      }
      let bestDs = 0;
      let bestCost = Infinity;
      for (let ds = 0; ds < S; ds++) {
        if (cur[ds] < bestCost - 1e-12) {
          bestCost = cur[ds];
          bestDs = ds;
        }
      }
      return { cost: bestCost, choices: curChoices[bestDs] || [] };
    };

    const basePrice = items.map((it) => it.baseUnit);
    const listPrice = items.map((it) => (it.listUnit > 0 ? it.listUnit : it.baseUnit));
    const capBase = subModel.isCN ? subModel.taxFreeMax * (1 + subModel.taxRate) : subModel.taxFreeMax;
    const minShipList = subModel.freeShippingMin;

    function ffd(mode, cap, seed) {
      const rng = seed ? mulberry32(seed) : null;
      const idx = Array.from({ length: U }, (_, i) => i);
      if (mode === 'list') idx.sort((a, b) => listPrice[units[b]] - listPrice[units[a]]);
      else if (mode === 'base') idx.sort((a, b) => basePrice[units[b]] - basePrice[units[a]]);
      else {
        for (let i = U - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          [idx[i], idx[j]] = [idx[j], idx[i]];
        }
        idx.sort((a, b) => basePrice[units[b]] - basePrice[units[a]] + (rng() - 0.5) * 20);
      }
      const orders = [];
      const sums = [];
      for (const ui of idx) {
        const it = units[ui];
        const w = basePrice[it];
        const lw = listPrice[it];
        let bestOi = -1;
        let bestScore = Infinity;
        for (let oi = 0; oi < orders.length; oi++) {
          if (sums[oi] + w <= cap + 1e-9) {
            const beforeGap = Math.max(0, minShipList - orders[oi].listSum);
            const afterGap = Math.max(0, minShipList - (orders[oi].listSum + lw));
            const score = ((sums[oi] + w) / cap) * 10 - (beforeGap - afterGap) * 0.05;
            if (score < bestScore) { bestScore = score; bestOi = oi; }
          }
        }
        if (bestOi >= 0) {
          orders[bestOi].units.push(ui);
          sums[bestOi] += w;
          orders[bestOi].listSum += lw;
        } else {
          orders.push({ units: [ui], listSum: lw });
          sums.push(w);
        }
      }
      return orders.map((o) => o.units);
    }

    // 真实成本贪心插入起点：逐件选「加入现有单 / 新建单」中真实总价增量最小的方案（含码/税/运费）
    const unitIdsByItem = Array.from({ length: n }, () => []);
    for (let ui = 0; ui < U; ui++) unitIdsByItem[units[ui]].push(ui);
    const unitsOfCounts = (counts) => {
      const out = [];
      for (let i = 0; i < n; i++) {
        for (let k = 0; k < counts[i]; k++) out.push(unitIdsByItem[i][k]);
      }
      return out;
    };
    const greedyStart = heuristicOrderIndices(subModel, q, strides)
      .map((counts) => unitsOfCounts(counts))
      .filter((u) => u.length);

    const startSolutions = [
      ffd('base', capBase, 0),
      ffd('list', capBase, 0),
      ffd('random', capBase, 12345),
      ffd('random', capBase, 67890),
      ffd('random', capBase, 24680),
      ffd('random', capBase, 13579),
      greedyStart,
      // 整单方案也作为一个起点，保证启发式结果不会比整单更差
      [Array.from({ length: U }, (_, i) => i)],
    ].filter((s) => s && s.length);

    // 用户要求质量优先：给大购物车更充分的搜索时间（数秒级，不影响前面的优惠码实测）
    const totalBudgetMs = U <= 12 ? 1800 : (U <= 26 ? 5000 : 7000);
    // 同时设最少迭代次数：保证在快机器上不会因时间片过短而错过更优拆法（质量优先）
    const minIterations = U <= 12 ? 8000 : (U <= 26 ? 5000 : 2500);
    const searchStart = Date.now();

    function anneal(initial, budgetMs, seed) {
      const rng = mulberry32(seed);
      let sol = initial.map((o) => o.slice()).filter((o) => o.length);
      let cur = solveAssignment(sol);
      let best = cloneSol(sol);
      let bestCost = cur.cost;
      const t0 = Date.now();
      const tEnd = t0 + budgetMs;
      const T0 = Math.max(6, cur.cost * 0.025);
      const T1 = 0.3;
      let iter = 0;
      while (true) {
        if ((iter & 63) === 0 && Date.now() > tEnd && iter >= minIterations) break;
        iter += 1;
        if (!sol.length) break;
        const elapsedFrac = Math.max(0, (Date.now() - t0) / budgetMs);
        // 两次升降温循环：中途回到高温，帮助跳出「把多件塞进一个大单」等局部最优
        const frac = elapsedFrac >= 1 ? 1 : (elapsedFrac * 2) % 1;
        const T = T0 * Math.pow(T1 / T0, frac);
        const r = rng();
        const cand = cloneSol(sol);
        let valid = false;
        if (r < 0.34) {
          // 移动一件商品到另一个订单或新订单
          const a = Math.floor(rng() * cand.length);
          if (cand[a].length > 1) {
            const idx = Math.floor(rng() * cand[a].length);
            const ui = cand[a][idx];
            const dest = Math.floor(rng() * (cand.length + 1));
            if (dest !== a) {
              if (dest < cand.length) {
                cand[a].splice(idx, 1);
                cand[dest].push(ui);
                valid = true;
              } else {
                cand[a].splice(idx, 1);
                cand.push([ui]);
                valid = true;
              }
            }
          }
        } else if (r < 0.64) {
          // 交换两个订单里的商品
          if (cand.length >= 2) {
            const a = Math.floor(rng() * cand.length);
            const b = Math.floor(rng() * cand.length);
            if (a !== b && cand[a].length && cand[b].length) {
              const ia = Math.floor(rng() * cand[a].length);
              const ib = Math.floor(rng() * cand[b].length);
              if (units[cand[a][ia]] !== units[cand[b][ib]]) {
                const tmp = cand[a][ia];
                cand[a][ia] = cand[b][ib];
                cand[b][ib] = tmp;
                valid = true;
              }
            }
          }
        } else if (r < 0.79) {
          // 把一个订单拆成两个
          const a = Math.floor(rng() * cand.length);
          if (cand[a] && cand[a].length >= 2) {
            const arr = cand[a].slice();
            let p1;
            let p2;
            if (rng() < 0.5) {
              arr.sort((x, y) => listPrice[units[y]] - listPrice[units[x]]);
              const k = 1 + Math.floor(rng() * (arr.length - 1));
              p1 = arr.slice(0, k);
              p2 = arr.slice(k);
            } else {
              p1 = [];
              p2 = [];
              for (const x of arr) (rng() < 0.5 ? p1 : p2).push(x);
            }
            if (p1.length && p2.length) {
              cand[a] = p1;
              cand.push(p2);
              valid = true;
            }
          }
        } else if (r < 0.9) {
          // 合并两个订单
          if (cand.length >= 2) {
            const a = Math.floor(rng() * cand.length);
            const b = Math.floor(rng() * cand.length);
            if (a !== b) {
              cand[a] = cand[a].concat(cand[b]);
              cand.splice(b, 1);
              valid = true;
            }
          }
        } else {
          // 同款商品归拢到同一订单（方便凑数量/品牌门槛）
          if (cand.length >= 2) {
            const a = Math.floor(rng() * cand.length);
            if (cand[a].length) {
              const ui = cand[a][Math.floor(rng() * cand[a].length)];
              const it = units[ui];
              const moving = cand[a].filter((x) => units[x] === it);
              const remain = cand[a].filter((x) => units[x] !== it);
              if (remain.length) {
                const b = Math.floor(rng() * cand.length);
                if (a !== b) {
                  cand[a] = remain;
                  cand[b] = cand[b].concat(moving);
                  valid = true;
                }
              }
            }
          }
        }
        if (!valid) continue;
        const res = solveAssignment(cand);
        const delta = res.cost - cur.cost;
        if (delta < 0 || rng() < Math.exp(-delta / T)) {
          sol = cand;
          cur = res;
          if (res.cost < bestCost - 1e-9) {
            bestCost = res.cost;
            best = cloneSol(sol);
          }
        }
      }
      return { orders: best, cost: bestCost };
    }

    const ranked = startSolutions
      .map((sol) => ({ sol, cost: solveAssignment(sol).cost }))
      .sort((a, b) => a.cost - b.cost);
    let bestSol = cloneSol(ranked[0].sol);
    let bestCost = ranked[0].cost;
    let bestAssign = solveAssignment(bestSol);
    const runInputs = ranked.slice(0, Math.min(3, ranked.length)).map((r) => r.sol);
    // 额外一次随机划分起点，增加跳出局部最优的概率
    {
      const rng = mulberry32(424242);
      const idx = Array.from({ length: U }, (_, i) => i);
      for (let i = U - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [idx[i], idx[j]] = [idx[j], idx[i]];
      }
      const groupCount = Math.max(2, Math.min(U, 2 + Math.floor(rng() * 3)));
      const groups = Array.from({ length: groupCount }, () => []);
      idx.forEach((ui, k) => groups[k % groupCount].push(ui));
      const randSol = groups.filter((g) => g.length);
      if (randSol.length) runInputs.push(randSol);
    }
    const runCount = runInputs.length;
    const perBudget = Math.max(200, Math.floor(totalBudgetMs * 0.68 / runCount));
    for (let si = 0; si < runCount; si++) {
      const res = anneal(runInputs[si], perBudget, 20261218 + si * 977);
      if (res.cost < bestCost - 1e-9) {
        bestCost = res.cost;
        bestSol = res.orders;
        bestAssign = solveAssignment(bestSol);
      }
    }

    // 确定性局部打磨（同样用精确分配成本评估）：单件移动 / 合并 / 交换 / 拆出一件
    const polishEnd = Math.max(Date.now() + 180, searchStart + totalBudgetMs);
    const tryCandidate = (cand) => {
      if (!cand.length || cand.some((o) => !o.length)) return false;
      const as = solveAssignment(cand);
      if (as.cost < bestCost - 1e-6) {
        bestCost = as.cost;
        bestSol = cand;
        bestAssign = as;
        return true;
      }
      return false;
    };
    let improved = true;
    while (improved && Date.now() < polishEnd) {
      improved = false;
      // 1) 单件移动到其它订单或新订单
      outerMove:
      for (let a = 0; a < bestSol.length; a++) {
        if (bestSol[a].length <= 1) continue;
        for (let i = 0; i < bestSol[a].length; i++) {
          const ui = bestSol[a][i];
          for (let b = 0; b < bestSol.length; b++) {
            if (b === a) continue;
            const cand = cloneSol(bestSol);
            cand[a].splice(i, 1);
            cand[b].push(ui);
            if (tryCandidate(cand)) { improved = true; break outerMove; }
          }
          const cand = cloneSol(bestSol);
          cand[a].splice(i, 1);
          cand.push([ui]);
          if (tryCandidate(cand)) { improved = true; break outerMove; }
        }
      }
      if (improved) continue;
      // 2) 合并订单
      outerMerge:
      for (let a = 0; a < bestSol.length; a++) {
        for (let b = a + 1; b < bestSol.length; b++) {
          const cand = cloneSol(bestSol);
          cand[a] = cand[a].concat(cand[b]);
          cand.splice(b, 1);
          if (tryCandidate(cand)) { improved = true; break outerMerge; }
        }
      }
      if (improved) continue;
      // 3) 交换两单中的各一件商品
      outerSwap:
      for (let a = 0; a < bestSol.length; a++) {
        for (let b = a + 1; b < bestSol.length; b++) {
          for (let i = 0; i < bestSol[a].length; i++) {
            for (let j = 0; j < bestSol[b].length; j++) {
              if (units[bestSol[a][i]] === units[bestSol[b][j]]) continue;
              const cand = cloneSol(bestSol);
              const tmp = cand[a][i];
              cand[a][i] = cand[b][j];
              cand[b][j] = tmp;
              if (tryCandidate(cand)) { improved = true; break outerSwap; }
            }
          }
        }
      }
      if (improved) continue;
      // 4) 从一个订单拆出一件商品单独成单
      outerSplit:
      for (let a = 0; a < bestSol.length; a++) {
        if (bestSol[a].length < 2) continue;
        for (let i = 0; i < bestSol[a].length; i++) {
          const ui = bestSol[a][i];
          const cand = cloneSol(bestSol);
          cand[a].splice(i, 1);
          cand.push([ui]);
          if (tryCandidate(cand)) { improved = true; break outerSplit; }
        }
      }
    }

    const finalAssign = solveAssignment(bestSol);
    const assign = finalAssign.choices ? finalAssign : bestAssign;
    const results = [];
    for (let j = 0; j < bestSol.length; j++) {
      if (!bestSol[j].length) continue;
      const counts = countsOfUnits(bestSol[j]);
      const ch = assign.choices && assign.choices[j] ? assign.choices[j] : null;
      const ev = ch && ch.ev ? ch.ev : getOptions(counts).baseEv;
      results.push({ counts, ev });
    }
    return results;
  }

  const MAX_LIMIT_DIM_COUNT = 20000;
  function buildLimitDims(model) {
    const dims = [];
    const dimOfCode = new Map();
    const totalUnits = Math.max(1, (model.items || []).reduce((sum, it) => sum + Math.max(0, Math.floor(Number(it.qty) || 0)), 0));
    let dimCount = 1;
    let firstOrderDim = -1;
    let firstOrderTried = false;
    const addDim = (key, maxUses, code, firstOrder) => {
      const max = Math.max(1, Math.min(Math.floor(Number(maxUses) || 1), totalUnits));
      if (dimCount * (max + 1) > MAX_LIMIT_DIM_COUNT) return -1;
      const idx = dims.length;
      dims.push({ key, max, stride: dimCount });
      dimOfCode.set(code, { dimIndex: idx, firstOrder: !!firstOrder, max });
      dimCount *= (max + 1);
      return idx;
    };
    for (const p of model.profiles || []) {
      if (p.firstOrderOnly) {
        // 所有「首单码」共享一个维度：整个方案里最多只有一单能用首单码
        if (!firstOrderTried) {
          firstOrderTried = true;
          firstOrderDim = addDim('__FIRST_ORDER__', 1, p.code, true);
        } else if (firstOrderDim >= 0) {
          dimOfCode.set(p.code, { dimIndex: firstOrderDim, firstOrder: true, max: dims[firstOrderDim].max });
        }
      } else if (p.maxUses && p.maxUses > 0) {
        // 使用次数不会超过总件数；同时限制约束维度乘积，避免异常元数据导致内存爆炸（超限时该码按不限次处理）
        addDim(p.code, p.maxUses, p.code, false);
      }
    }
    return { dims, dimCount, dimOfCode };
  }

  function limitDimCanUse(dimState, dims, dimIndex) {
    const d = dims[dimIndex];
    return Math.floor(dimState / d.stride) % (d.max + 1) < d.max;
  }

  function buildOrderObject(model, activeItems, counts, ev) {
    const prof = ev.code ? model.profiles.find((p) => p.code === ev.code) : null;
    const itemsInOrder = [];
    for (let i = 0; i < activeItems.length; i++) {
      if (!counts[i]) continue;
      const it = activeItems[i];
      let lineTotal;
      if (prof && prof.rateModel && ev.pctUsed != null) {
        lineTotal = lineGrossWithPct(it, counts[i], !!(prof.eligible && prof.eligible[i]), ev.pctUsed, prof.discountBase);
      } else if (prof && prof.unitPrice && Number.isFinite(Number(prof.unitPrice[i]))) {
        lineTotal = moneyRound(Number(prof.unitPrice[i]) * counts[i]);
      } else {
        lineTotal = lineBaseTotal(it, counts[i]);
      }
      itemsInOrder.push({
        id: it.id,
        pid: it.pid,
        name: it.name,
        imgUrl: it.imgUrl,
        qty: counts[i],
        totalQty: it.qty,
        lineTotal,
        baseUnit: it.baseUnit,
        listUnit: it.listUnit,
      });
    }
    return {
      counts: counts.slice(),
      items: itemsInOrder,
      code: ev.code || null,
      codeSavings: ev.codeSavings,
      baseSubtotal: ev.baseSubtotal,
      listSubtotal: ev.listSubtotal,
      gross: ev.gross,
      preTax: ev.preTax,
      exempt: ev.exempt,
      taxSaving: ev.taxSaving,
      shipping: ev.shipping,
      freeShip: ev.freeShip,
      shipBasis: ev.shipBasis,
      regularBaseSubtotal: ev.regularBaseSubtotal,
      hasBrandQualifier: ev.hasBrandQualifier,
      total: ev.total,
    };
  }

  // ======================================================================
  // Rust/WASM 优化核心桥接（二进制协议与 iherb_optimizer_rs/src/lib.rs 保持一致）
  // ======================================================================
  const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function bytesToBase64(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i];
      const has1 = i + 1 < bytes.length;
      const has2 = i + 2 < bytes.length;
      const b1 = has1 ? bytes[i + 1] : 0;
      const b2 = has2 ? bytes[i + 2] : 0;
      out += B64_ALPHABET[b0 >> 2];
      out += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
      out += has1 ? B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
      out += has2 ? B64_ALPHABET[b2 & 63] : '=';
    }
    return out;
  }
  function base64ToBytes(str) {
    const s = String(str || '').replace(/[^A-Za-z0-9+/=]/g, '');
    if (s.length % 4 !== 0) throw new Error('无效 base64');
    const lookup = new Int16Array(256).fill(-1);
    for (let i = 0; i < B64_ALPHABET.length; i++) lookup[B64_ALPHABET.charCodeAt(i)] = i;
    const out = [];
    for (let i = 0; i < s.length; i += 4) {
      const c0 = lookup[s.charCodeAt(i)];
      const c1 = lookup[s.charCodeAt(i + 1)];
      const c2 = s[i + 2] === '=' ? -2 : lookup[s.charCodeAt(i + 2)];
      const c3 = s[i + 3] === '=' ? -2 : lookup[s.charCodeAt(i + 3)];
      if (c0 < 0 || c1 < 0) throw new Error('无效 base64');
      out.push(((c0 << 2) | (c1 >> 4)) & 255);
      if (c2 >= 0) out.push((((c1 & 15) << 4) | (c2 >> 2)) & 255);
      if (c2 >= 0 && c3 >= 0) out.push((((c2 & 3) << 6) | c3) & 255);
    }
    return new Uint8Array(out);
  }
  function encodeModelBinary(model) {
    const items = model.items || [];
    const profiles = model.profiles || [];
    const chunks = [];
    let total = 0;
    const push = (arr) => { chunks.push(arr); total += arr.length; };
    const encU32 = (v) => { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, Number(v) >>> 0, true); return a; };
    const encF64 = (v) => { const a = new Uint8Array(8); new DataView(a.buffer).setFloat64(0, Number(v), true); return a; };
    const encBytes = (arr) => { const a = new Uint8Array(arr.length); for (let i = 0; i < arr.length; i++) a[i] = arr[i] & 255; return a; };
    push(encBytes([0x49, 0x48, 0x4f, 0x50, 0x54, 0x30, 0x30, 0x31])); // IHOPT001
    push(encU32(1));
    const curCode = String(state.currencyCode || model.currencyCode || '').toUpperCase();
    const decimals = ZERO_DECIMAL_CURRENCIES.has(curCode) ? 0 : 2;
    push(encBytes([model.isCN ? 1 : 0, decimals, 0, 0]));
    push(encF64(Number(model.taxRate) || 0));
    push(encF64(Number(model.taxFreeMax) || 0));
    push(encF64(Number(model.freeShippingMin) || 0));
    push(encF64(Number(model.shippingFee) || 0));
    push(encF64(Number(model.brandPromoMin) || 0));
    push(encU32(items.length));
    for (const it of items) {
      push(encU32(Math.max(0, Math.floor(Number(it.qty) || 0))));
      push(encF64(Number(it.listUnit) || 0));
      push(encF64(Number(it.baseUnit) || 0));
      const qual = !it.isSpecial && CN_BRAND_PROMO_BRANDS.has(String(it.brandCode || '').toUpperCase());
      push(encBytes([(it.isSpecial ? 1 : 0) | (qual ? 2 : 0), 0, 0, 0]));
      const hasRule = !!(it.baseRule && Array.isArray(it.baseRule.steps));
      const steps = hasRule ? it.baseRule.steps.slice(0, 16) : [];
      push(encBytes([hasRule ? 1 : 0, steps.length, 0, 0]));
      for (const st of steps) push(encF64(Number(st && st.pct) || 0));
    }
    push(encU32(profiles.length));
    for (const p of profiles) {
      const flags = (p.rateModel ? 1 : 0) | (p.discountBase === 'base' ? 2 : 0) | (p.firstOrderOnly ? 4 : 0);
      push(encBytes([flags, 0, 0, 0]));
      push(encU32(Math.min(1000000, Math.max(0, Math.floor(Number(p.maxUses) || 0)))));
      push(encF64(Number(p.threshold) || 0));
      const tiers = Array.isArray(p.tiers) ? p.tiers : [];
      push(encU32(tiers.length));
      for (const t of tiers) {
        const minVal = Number(t.min);
        push(encF64(Number.isFinite(minVal) ? minVal : NaN));
        push(encF64(t.pct == null ? NaN : Number(t.pct)));
      }
      const elig = new Uint8Array(items.length);
      for (let i = 0; i < items.length; i++) elig[i] = p.eligible && p.eligible[i] ? 1 : 0;
      push(elig);
      for (let i = 0; i < items.length; i++) {
        const v = p.unitPrice && p.unitPrice[i] != null && Number.isFinite(Number(p.unitPrice[i])) ? Number(p.unitPrice[i]) : NaN;
        push(encF64(v));
      }
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }
  function decodePlanBinary(bytes, nItems) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;
    const need = (n) => { if (pos + n > bytes.byteLength) throw new Error('优化核心返回数据截断'); };
    need(1);
    const status = bytes[pos++];
    if (status === 1) {
      need(4); const len = view.getUint32(pos, true); pos += 4; need(len);
      let msg = '';
      try {
        msg = typeof TextDecoder !== 'undefined'
          ? new TextDecoder().decode(bytes.subarray(pos, pos + len))
          : String.fromCharCode.apply(null, bytes.subarray(pos, pos + len));
      } catch {}
      throw new Error('优化核心错误：' + msg);
    }
    if (status !== 0) throw new Error('优化核心未知状态');
    need(1); const exact = bytes[pos++] !== 0;
    need(4); const nOrders = view.getUint32(pos, true); pos += 4;
    const orders = [];
    for (let j = 0; j < nOrders; j++) {
      need(4); const profileIndex = view.getInt32(pos, true); pos += 4;
      const counts = new Array(nItems);
      for (let i = 0; i < nItems; i++) { need(4); counts[i] = view.getUint32(pos, true); pos += 4; }
      need(8); const total = view.getFloat64(pos, true); pos += 8;
      orders.push({ counts, profileIndex, total });
    }
    need(8); const total = view.getFloat64(pos, true); pos += 8;
    if (pos !== bytes.byteLength) throw new Error('优化核心返回数据长度不符');
    return { exact, orders, total };
  }
  async function optimizePartitionWithCore(model) {
    if (!model || !model.isCN) return null;
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return null;
    let resp = null;
    try {
      const b64 = bytesToBase64(encodeModelBinary(model));
      resp = await new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const done = (v) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(v); } };
        timer = setTimeout(() => done({ ok: false, error: 'timeout' }), 20000);
        try {
          chrome.runtime.sendMessage({ type: 'optimizeModel', binary: b64 }, (r) => {
            try {
              if (chrome.runtime.lastError) {
                done({ ok: false, error: String(chrome.runtime.lastError.message || chrome.runtime.lastError) });
                return;
              }
            } catch {}
            done(r || { ok: false, error: 'empty response' });
          });
        } catch (err) {
          done({ ok: false, error: String((err && err.message) || err) });
        }
      });
    } catch { return null; }
    if (!resp || !resp.ok || typeof resp.binary !== 'string') return null;
    try {
      const decoded = decodePlanBinary(base64ToBytes(resp.binary), model.items.length);
      const items = model.items;
      const n = items.length;
      if (!n || !Array.isArray(decoded.orders) || decoded.orders.length === 0) return null;
      const sums = new Array(n).fill(0);
      const orders = [];
      for (const o of decoded.orders) {
        if (!o.counts || o.counts.length !== n) return null;
        if (!o.counts.some((v) => Number.isInteger(v) && v > 0)) return null;
        let profP = null;
        if (o.profileIndex >= 0) {
          profP = model.profiles[o.profileIndex];
          if (!profP) return null;
        }
        for (let i = 0; i < n; i++) sums[i] += o.counts[i];
        const ev = profP ? evaluateOrder(o.counts, model, [profP]) : evaluateOrder(o.counts, model, []);
        if (!Number.isFinite(ev.total) || Math.abs(ev.total - o.total) > 0.011) return null;
        orders.push(buildOrderObject(model, items, o.counts, ev));
      }
      for (let i = 0; i < n; i++) if (sums[i] !== items[i].qty) return null;
      // 防御性校验：核验首单码共享名额与限 N 单约束，任何异常都回退 JS 求解器
      let firstOrderUsed = 0;
      const codeUsage = new Map();
      for (const o of orders) {
        if (!o.code) continue;
        const prof = model.profiles.find((p) => p.code === o.code);
        if (!prof) return null;
        if (prof.firstOrderOnly) firstOrderUsed += 1;
        if (prof.maxUses > 0) codeUsage.set(prof.code, (codeUsage.get(prof.code) || 0) + 1);
      }
      if (firstOrderUsed > 1) return null;
      for (const p of model.profiles) {
        if (p.maxUses > 0 && (codeUsage.get(p.code) || 0) > p.maxUses) return null;
      }
      orders.sort((a, b) => b.listSubtotal - a.listSubtotal || b.total - a.total);
      const totalPay = moneyRound(orders.reduce((s, o) => s + o.total, 0));
      if (Math.abs(totalPay - decoded.total) > 0.011) return null;
      const fullCounts = items.map((it) => it.qty);
      const singleEval = evaluateOrder(fullCounts, model);
      const single = singleEval && singleEval.feasible ? { ...singleEval } : null;
      return {
        orders,
        total: totalPay,
        single,
        leftover: [],
        savingsVsSingle: single ? moneyRound(single.total - totalPay) : 0,
        exact: !!decoded.exact,
      };
    } catch { return null; }
  }

  function optimizePartition(model) {
    const allItems = model.items;
    if (!allItems.length) return { orders: [], total: 0, single: null, leftover: [], exact: true };
    const leftover = [];
    let activeItems = allItems;
    if (!model.isCN) {
      const cap = model.taxFreeMax;
      activeItems = allItems.filter((it) => {
        if (it.baseUnit > cap + 1e-9) { leftover.push(it); return false; }
        return true;
      });
    }
    if (!activeItems.length) return { orders: [], total: 0, single: null, leftover, exact: true };
    const subModel = { ...model, items: activeItems };
    const q = activeItems.map((it) => it.qty);
    const radices = q.map((v) => v + 1);
    const strides = [];
    let stateCount = 1;
    for (let i = 0; i < activeItems.length; i++) {
      strides[i] = stateCount;
      stateCount *= radices[i];
    }
    let pairCount = 1;
    for (const qi of q) pairCount *= ((qi + 1) * (qi + 2)) / 2;

    const limitInfo = buildLimitDims(model);
    const limitedProfiles = model.profiles.filter((p) => limitInfo.dimOfCode.has(p.code));
    const unlimitedProfiles = model.profiles.filter((p) => !limitInfo.dimOfCode.has(p.code));

    const countsFromIdx = (idx) => {
      const c = new Array(activeItems.length);
      for (let i = 0; i < activeItems.length; i++) c[i] = Math.floor(idx / strides[i]) % radices[i];
      return c;
    };
    const optionCache = new Map();
    const getOrderOptions = (idx, counts) => {
      let opt = optionCache.get(idx);
      if (opt) return opt;
      const cs = counts || countsFromIdx(idx);
      // 不限次数可用的码（或无码）中的最优选择
      const baseEval = evaluateOrder(cs, subModel, unlimitedProfiles);
      const limited = [];
      for (const p of limitedProfiles) {
        const ev = evaluateOrder(cs, subModel, [p]);
        if (ev.code === p.code && ev.feasible) limited.push({ code: p.code, ev });
      }
      opt = { baseEval, limited };
      optionCache.set(idx, opt);
      return opt;
    };

    const fullCounts = q.slice();
    const fullIdx = stateCount - 1;
    const singleEval = evaluateOrder(fullCounts, subModel);
    const totalUnits = q.reduce((s, v) => s + v, 0);

    let orderSelections = null; // [{ idx, code: null | string }]
    const combinedStates = stateCount * limitInfo.dimCount;
    // 质量优先：状态空间允许时坚持全局精确 DP（约 16 个独立商品以内可在数秒内求数学最优），
    // 超过规模、总件数过深（递归深度保护）或状态数超出安全整数范围时退回多起点模拟退火 + 精确码分配启发式。
    const canExact = stateCount <= 70000 && pairCount <= 50000000 && combinedStates <= 1000000 && totalUnits <= 800;

    if (canExact) {
      let memo = null, choiceSub = null, choiceCode = null;
      try {
      memo = new Array(combinedStates).fill(null);
      choiceSub = new Array(combinedStates).fill(0);
      choiceCode = new Array(combinedStates).fill(null);
      memo[0] = 0;
      const solve = (stateIdx, dimState) => {
        const comb = stateIdx + stateCount * dimState;
        const cached = memo[comb];
        if (cached !== null) return cached;
        const counts = countsFromIdx(stateIdx);
        let first = -1;
        for (let i = 0; i < activeItems.length; i++) {
          if (counts[i] > 0) { first = i; break; }
        }
        if (first < 0) { memo[comb] = 0; return 0; }
        let bestCost = Infinity;
        let bestSub = 0;
        let bestCode = null;
        const subCounts = new Array(activeItems.length).fill(0);
        const rec = (pos, subIdx) => {
          if (pos === activeItems.length) {
            if (subIdx === 0) return;
            const opts = getOrderOptions(subIdx, subCounts);
            const nextState = stateIdx - subIdx;
            // 1) 无码 / 不限次数的优惠码
            if (opts.baseEval.feasible) {
              const rest = solve(nextState, dimState);
              if (Number.isFinite(rest)) {
                const cost = opts.baseEval.total + rest + 1e-7;
                if (cost < bestCost - 1e-9) {
                  bestCost = cost;
                  bestSub = subIdx;
                  bestCode = null;
                }
              }
            }
            // 2) 受使用次数限制的码（首单码 / 限 N 单码）
            for (const lo of opts.limited) {
              const info = limitInfo.dimOfCode.get(lo.code);
              if (!info) continue;
              if (!limitDimCanUse(dimState, limitInfo.dims, info.dimIndex)) continue;
              const newDim = dimState + limitInfo.dims[info.dimIndex].stride;
              const rest = solve(nextState, newDim);
              if (!Number.isFinite(rest)) continue;
              const cost = lo.ev.total + rest + 1e-7;
              if (cost < bestCost - 1e-9) {
                bestCost = cost;
                bestSub = subIdx;
                bestCode = lo.code;
              }
            }
            return;
          }
          const start = pos === first ? 1 : 0;
          const max = counts[pos];
          for (let a = start; a <= max; a++) {
            subCounts[pos] = a;
            rec(pos + 1, subIdx + a * strides[pos]);
          }
          subCounts[pos] = 0;
        };
        rec(first, 0);
        if (bestSub === 0) {
          memo[comb] = Infinity;
          return Infinity;
        }
        memo[comb] = bestCost;
        choiceSub[comb] = bestSub;
        choiceCode[comb] = bestCode;
        return bestCost;
      };
      const fullComb = fullIdx + stateCount * 0;
      solve(fullIdx, 0);
      if (Number.isFinite(memo[fullComb])) {
        const sel = [];
        let cur = fullIdx;
        let dim = 0;
        let guard = 0;
        while (cur > 0 && guard < totalUnits + 2) {
          const comb = cur + stateCount * dim;
          const sub = choiceSub[comb];
          if (!sub) break;
          const code = choiceCode[comb];
          sel.push({ idx: sub, code: code || null });
          if (code) {
            const info = limitInfo.dimOfCode.get(code);
            if (info) dim += limitInfo.dims[info.dimIndex].stride;
          }
          cur -= sub;
          guard += 1;
        }
        if (cur === 0) orderSelections = sel;
      }
      } catch {}
    }

    let usedFallback = false;
    let heurOrders = null;
    if (!orderSelections) {
      usedFallback = true;
      // 商品件数太多时的求解：多起点装箱 + 模拟退火 + 局部打磨；
      // 求解器内部已对每单精确分配受限优惠码，返回 { counts, ev }
      heurOrders = heuristicOptimizeOrders(subModel, q, strides, limitInfo);
    }

    const buildOrder = (counts, ev) => buildOrderObject(model, activeItems, counts, ev);

    let orders = [];
    if (usedFallback) {
      for (const h of heurOrders || []) {
        orders.push(buildOrder(h.counts, h.ev));
      }
    } else {
      for (const sel of orderSelections) {
        const counts = countsFromIdx(sel.idx);
        const opts = getOrderOptions(sel.idx, counts);
        let ev;
        if (sel.code) {
          const hit = opts.limited.find((x) => x.code === sel.code);
          ev = hit ? hit.ev : opts.baseEval;
        } else {
          ev = opts.baseEval;
        }
        orders.push(buildOrder(counts, ev));
      }
    }
    // 防御性校验：任何求解路径的结果都必须完整覆盖所有商品件数并满足首单码/限次约束
    const validateOrders = (list) => {
      if (!Array.isArray(list) || list.length === 0) return false;
      const nItems = activeItems.length;
      const sums = new Array(nItems).fill(0);
      let firstUsed = 0;
      const usage = new Map();
      for (const o of list) {
        if (!o || !Array.isArray(o.counts) || o.counts.length !== nItems) return false;
        if (!o.counts.some((v) => Number.isInteger(v) && v > 0)) return false;
        for (let i = 0; i < nItems; i++) {
          const k = o.counts[i];
          if (!Number.isInteger(k) || k < 0) return false;
          sums[i] += k;
        }
        if (o.code) {
          const prof = (model.profiles || []).find((p) => p.code === o.code);
          if (!prof) return false;
          if (prof.firstOrderOnly) firstUsed += 1;
          if (prof.maxUses > 0) usage.set(prof.code, (usage.get(prof.code) || 0) + 1);
        }
      }
      for (let i = 0; i < nItems; i++) if (sums[i] !== activeItems[i].qty) return false;
      if (firstUsed > 1) return false;
      for (const p of model.profiles || []) {
        if (p.maxUses > 0 && (usage.get(p.code) || 0) > p.maxUses) return false;
      }
      return true;
    };
    let planValidated = validateOrders(orders);
    if (!planValidated) {
      // 极端情况的兜底：整单方案保证不丢商品且总数可复现
      const fallbackEval = evaluateOrder(q.slice(), subModel);
      orders = [buildOrder(q.slice(), fallbackEval)];
      usedFallback = true;
      planValidated = validateOrders(orders);
    }
    orders.sort((a, b) => b.listSubtotal - a.listSubtotal || b.total - a.total);
    const totalPay = moneyRound(orders.reduce((sum, o) => sum + o.total, 0));
    const single = singleEval && singleEval.feasible ? { ...singleEval } : null;
    return {
      orders,
      total: totalPay,
      single,
      leftover,
      savingsVsSingle: single ? moneyRound(single.total - totalPay) : 0,
      exact: canExact && !usedFallback && planValidated,
    };
  }

  function scheduleEmptyRetry() {
    clearTimeout(emptyRetryTimer);
    if (!state.mounted || state.items.length > 0 || state.emptyRetries >= 12) return;
    emptyRetryTimer = setTimeout(() => {
      if (!state.mounted || state.items.length > 0) return;
      state.emptyRetries += 1;
      refreshCart(true);
    }, 800);
  }

  function getObserveTarget() {
    // 优先观察购物车列表容器；找不到时观察 body（避免观察单行商品节点，节点被替换后观察器就失效）
    return document.querySelector('[data-qa-element="cart-product-list-wrapper"]')
      || document.querySelector('[data-qa-element="cart-product-list"]')
      || document.body;
  }

  function startCartObserver() {
    if (cartObserver) return;
    const target = getObserveTarget();
    if (!target) return;
    cartObserverTarget = target;
    cartObserver = new MutationObserver(() => {
      if (!state.mounted || (state.applying && state.applying.status === 'pending')) return;
      if (state.optimizer.status === 'running' || state.restoring) return;
      clearTimeout(observerTimer);
      observerTimer = setTimeout(() => {
        if (!state.mounted) return;
        if (state.applying && state.applying.status === 'pending') return;
        if (state.optimizer.status === 'running' || state.restoring) return;
        // 若购物车容器被 React 重新渲染替换，先重新挂载观察器再刷新
        try {
          if (!cartObserverTarget || !document.contains(cartObserverTarget)) {
            if (cartObserver) cartObserver.disconnect();
            cartObserver = null;
            cartObserverTarget = null;
            startCartObserver();
          }
        } catch {}
        refreshCart(false);
      }, 600);
    });
    cartObserver.observe(target, { childList: true, subtree: true, characterData: true });
  }

  // ======================================================================
  // 面板 UI
  // ======================================================================
  const LOGO_SVG = `<div class="cm-logo" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M3 6h18l-2 11a2 2 0 0 1-2 1.7H7a2 2 0 0 1-2-1.7L3 6Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"></path><path d="M9 6V4a3 3 0 0 1 6 0v2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"></path><path d="M9 11l2 2 4-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"></path></svg></div>`;

  const ICON_REFRESH = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M21 12a9 9 0 1 1-3.5-7.1M21 4v5h-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"></path></svg>`;
  const ICON_MINUS = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M5 12h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"></path></svg>`;
  const ICON_CLOSE = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"></path></svg>`;

  const STYLES = `
:host {
  all: initial;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', Roboto, sans-serif;
  color: #0f172a;
}

* { box-sizing: border-box; }

button {
  font: inherit;
  cursor: pointer;
}

input {
  font: inherit;
}

.cm-panel {
  position: fixed;
  top: 16px;
  right: 16px;
  bottom: 16px;
  width: 420px;
  max-width: calc(100vw - 32px);
  background: #ffffff;
  border-radius: 16px;
  box-shadow:
    0 30px 60px -20px rgba(15, 23, 42, 0.25),
    0 12px 24px -12px rgba(15, 23, 42, 0.18),
    0 0 0 1px rgba(15, 23, 42, 0.06);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  z-index: 2147483647;
  animation: cm-slide-in 320ms cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes cm-slide-in {
  from {
    transform: translateX(24px);
    opacity: 0;
  }
  to {
    transform: translateX(0);
    opacity: 1;
  }
}

/* ---------- 最小化胶囊 ---------- */
.cm-pill {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 2147483647;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px 8px 8px;
  background: #ffffff;
  border: none;
  border-radius: 999px;
  box-shadow:
    0 12px 24px -10px rgba(15, 23, 42, 0.25),
    0 4px 8px -4px rgba(15, 23, 42, 0.15),
    0 0 0 1px rgba(15, 23, 42, 0.06);
  font: inherit;
  color: #0f172a;
  cursor: pointer;
  animation: cm-pill-in 280ms cubic-bezier(0.16, 1, 0.3, 1);
  transition: transform 120ms ease, box-shadow 120ms ease;
}
.cm-pill:hover {
  transform: translateY(-1px);
  box-shadow:
    0 18px 32px -10px rgba(15, 23, 42, 0.32),
    0 6px 12px -4px rgba(15, 23, 42, 0.18),
    0 0 0 1px rgba(15, 23, 42, 0.08);
}
@keyframes cm-pill-in {
  from {
    transform: scale(0.92);
    opacity: 0;
  }
  to {
    transform: scale(1);
    opacity: 1;
  }
}
.cm-pill-label {
  font-size: 13px;
  font-weight: 600;
  color: #0f172a;
  letter-spacing: -0.01em;
}
.cm-pill-count {
  font-size: 12px;
  color: #64748b;
  padding-left: 8px;
  border-left: 1px solid #e2e8f0;
  margin-left: 2px;
  font-variant-numeric: tabular-nums;
}

/* ---------- 头部 ---------- */
.cm-header {
  padding: 16px 18px;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  border-bottom: 1px solid #f1f5f9;
  background: linear-gradient(180deg, #f8fafc 0%, #ffffff 100%);
}
.cm-brand {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  flex: 1;
  min-width: 0;
}
.cm-logo {
  flex: 0 0 36px;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: linear-gradient(135deg, #2563eb 0%, #4f46e5 100%);
  color: #ffffff;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 4px 12px -4px rgba(79, 70, 229, 0.5);
}
.cm-brand h1 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.cm-brand p {
  margin: 2px 0 0;
  font-size: 12px;
  color: #64748b;
  line-height: 1.4;
}
.cm-header-actions {
  display: flex;
  gap: 4px;
}
.cm-icon-btn {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  border: none;
  background: transparent;
  color: #64748b;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 120ms, color 120ms;
}
.cm-icon-btn:hover {
  background: #f1f5f9;
  color: #0f172a;
}

/* ---------- 主体 ---------- */
.cm-body {
  flex: 1;
  overflow-y: auto;
  padding: 16px 18px 24px;
  display: flex;
  flex-direction: column;
  gap: 18px;
  position: relative;
}
.cm-body::-webkit-scrollbar { width: 8px; }
.cm-body::-webkit-scrollbar-thumb {
  background: #e2e8f0;
  border-radius: 4px;
}
.cm-body::-webkit-scrollbar-thumb:hover { background: #cbd5e1; }

/* ---------- 区块 ---------- */
.cm-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cm-section-head h2 {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: #475569;
}
.cm-section-head p {
  margin: 2px 0 0;
  font-size: 12px;
  color: #64748b;
  line-height: 1.5;
}
.cm-currency-tag {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 6px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: #2563eb;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  border-radius: 999px;
  vertical-align: middle;
}

/* ---------- 限额 ---------- */
.cm-thresholds {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.cm-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.cm-field-label {
  font-size: 12px;
  color: #475569;
  font-weight: 500;
}
.cm-field-input {
  display: flex;
  align-items: center;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 6px 10px;
  transition: border-color 120ms, background 120ms;
}
.cm-field-input:focus-within {
  border-color: #2563eb;
  background: #ffffff;
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
}
.cm-prefix {
  color: #94a3b8;
  font-size: 14px;
  margin-right: 4px;
}
.cm-field-input input {
  border: none;
  background: transparent;
  outline: none;
  width: 100%;
  font-size: 14px;
  color: #0f172a;
  font-weight: 500;
  min-width: 0;
}

/* ---------- 商品列表 ---------- */
.cm-items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cm-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px;
  border: 1px solid #f1f5f9;
  border-radius: 10px;
  background: #ffffff;
}
.cm-item-thumb {
  flex: 0 0 36px;
  width: 36px;
  height: 36px;
  object-fit: contain;
  border-radius: 6px;
  background: #f8fafc;
}
.cm-item-thumb-empty { background: #f1f5f9; }
.cm-item-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.cm-item-name {
  font-size: 13px;
  color: #0f172a;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cm-item-detail {
  font-size: 11px;
  color: #64748b;
  margin-top: 2px;
}
.cm-item-line {
  font-size: 13px;
  font-weight: 600;
  color: #0f172a;
  white-space: nowrap;
}

/* ---------- 空状态 ---------- */
.cm-empty {
  padding: 14px;
  border: 1px dashed #e2e8f0;
  border-radius: 10px;
  text-align: center;
  color: #64748b;
  font-size: 13px;
}
.cm-empty p { margin: 0 0 8px; }
.cm-link-btn {
  background: transparent;
  border: none;
  color: #2563eb;
  font-size: 13px;
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 3px;
}

/* ---------- 警告 ---------- */
.cm-warning {
  margin: 0;
  font-size: 12px;
  color: #b45309;
  background: #fef3c7;
  border: 1px solid #fde68a;
  border-radius: 8px;
  padding: 8px 10px;
  line-height: 1.4;
}

/* ---------- 建议拆单 ---------- */
.cm-carts {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cm-cart {
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  padding: 12px;
  background: #ffffff;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cm-cart-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}
.cm-cart-title {
  font-size: 13px;
  font-weight: 600;
  color: #0f172a;
}
.cm-cart-total {
  font-size: 16px;
  font-weight: 700;
  color: #2563eb;
  font-variant-numeric: tabular-nums;
}
.cm-cart-items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}
.cm-cart-items li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
  font-size: 12px;
  border-top: 1px solid #f1f5f9;
}
.cm-cart-items li:first-child {
  border-top: none;
}
.cm-cart-item-name {
  flex: 1;
  min-width: 0;
  color: #334155;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cm-cart-item-price {
  font-weight: 600;
  color: #0f172a;
  font-variant-numeric: tabular-nums;
}
.cm-qty {
  font-size: 11px;
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.cm-qty-split {
  color: #b45309;
  background: #fef3c7;
  padding: 2px 6px;
  border-radius: 4px;
  font-weight: 500;
}

/* ---------- 应用按钮 ---------- */
.cm-apply-btn {
  background: linear-gradient(135deg, #2563eb 0%, #4f46e5 100%);
  color: #ffffff;
  border: none;
  border-radius: 10px;
  padding: 10px 14px;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.01em;
  box-shadow: 0 4px 12px -4px rgba(79, 70, 229, 0.4);
  transition: transform 120ms, box-shadow 120ms;
}
.cm-apply-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  box-shadow: 0 8px 16px -4px rgba(79, 70, 229, 0.5);
}
.cm-apply-btn:active:not(:disabled) {
  transform: translateY(0);
}
.cm-apply-btn:disabled {
  opacity: 0.65;
  cursor: default;
}

/* ---------- 应用结果 ---------- */
.cm-outcome {
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
}
.cm-outcome-ok {
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  color: #065f46;
}
.cm-outcome-warn {
  background: #fef3c7;
  border: 1px solid #fde68a;
  color: #b45309;
}
.cm-outcome-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}
.cm-outcome-row strong {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

/* ---------- 应用中遮罩 ---------- */
.cm-applying-veil {
  position: absolute;
  inset: 0;
  background: rgba(255, 255, 255, 0.78);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10;
  animation: cm-fade-in 220ms ease-out;
}
@keyframes cm-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.cm-applying-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 22px 24px;
  text-align: center;
  max-width: 320px;
}
.cm-applying-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: #0f172a;
}
.cm-applying-hint {
  margin: 0;
  font-size: 12px;
  color: #64748b;
  line-height: 1.5;
}
.cm-spinner {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  border: 3px solid #e2e8f0;
  border-top-color: #4f46e5;
  animation: cm-spin 800ms linear infinite;
}
@keyframes cm-spin {
  to { transform: rotate(360deg); }
}

/* ---------- 未纳入拆单 ---------- */
.cm-leftover {
  border: 1px dashed #fde68a;
  border-radius: 12px;
  padding: 12px;
  background: #fffbeb;
}
.cm-leftover h3 {
  margin: 0 0 6px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: #b45309;
}

/* ---------- 优惠码优化 ---------- */
.cm-thresholds-3 {
  grid-template-columns: 1fr 1fr 1fr;
  gap: 8px;
}
.cm-thresholds-3 .cm-field-input { padding: 6px 8px; }
.cm-thresholds-3 .cm-field-input input { font-size: 13px; }
.cm-thresholds-4 {
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.cm-thresholds-4 .cm-field-input { padding: 6px 8px; }
.cm-thresholds-4 .cm-field-input input { font-size: 13px; }
.cm-opt-progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cm-opt-bar {
  height: 6px;
  border-radius: 999px;
  background: #e2e8f0;
  overflow: hidden;
}
.cm-opt-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #2563eb, #4f46e5);
  transition: width 180ms ease;
}
.cm-opt-progress-text {
  margin: 0;
  font-size: 12px;
  color: #475569;
  font-variant-numeric: tabular-nums;
}
.cm-opt-summary {
  margin: 0;
  font-size: 12px;
  color: #475569;
  line-height: 1.5;
}
.cm-opt-note {
  margin: 0;
  font-size: 12px;
  color: #64748b;
}
.cm-code-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.cm-code-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  border: 1px solid transparent;
  cursor: default;
  font-variant-numeric: tabular-nums;
}
.cm-code-chip b { font-weight: 700; }
.cm-code-ok {
  color: #15803d;
  background: #ecfdf5;
  border-color: #a7f3d0;
}
.cm-code-no {
  color: #94a3b8;
  background: #f8fafc;
  border-color: #e2e8f0;
  text-decoration: line-through;
}
.cm-code-add {
  display: flex;
  align-items: center;
  gap: 8px;
}
.cm-code-add input {
  flex: 1;
  min-width: 0;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
  color: #0f172a;
  background: #f8fafc;
  outline: none;
}
.cm-code-add input:focus {
  border-color: #2563eb;
  background: #ffffff;
}
.cm-code-badge {
  display: inline-block;
  margin-left: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.03em;
  color: #15803d;
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  vertical-align: middle;
}
.cm-code-badge-none {
  color: #94a3b8;
  background: #f8fafc;
  border-color: #e2e8f0;
  font-weight: 600;
}
.cm-breakdown {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border-radius: 8px;
  background: #f8fafc;
  border: 1px solid #f1f5f9;
  font-size: 12px;
}
.cm-breakdown-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  color: #475569;
}
.cm-breakdown-row span:last-child {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.cm-breakdown-row.cm-green { color: #15803d; }
.cm-breakdown-row.cm-warn { color: #b45309; }
.cm-breakdown-row.cm-muted { color: #64748b; font-size: 11.5px; }
.cm-breakdown-row.cm-total {
  margin-top: 3px;
  padding-top: 5px;
  border-top: 1px dashed #e2e8f0;
  color: #0f172a;
  font-weight: 700;
  font-size: 13px;
}

/* ---------- 深色模式 ---------- */
@media (prefers-color-scheme: dark) {
  :host { color: #e2e8f0; }
  .cm-panel {
    background: #0f172a;
    box-shadow:
      0 30px 60px -20px rgba(0, 0, 0, 0.6),
      0 0 0 1px rgba(148, 163, 184, 0.1);
  }
  .cm-header {
    background: linear-gradient(180deg, #1e293b 0%, #0f172a 100%);
    border-bottom-color: #1e293b;
  }
  .cm-brand h1 { color: #f8fafc; }
  .cm-brand p { color: #94a3b8; }
  .cm-icon-btn { color: #94a3b8; }
  .cm-icon-btn:hover { background: #1e293b; color: #f8fafc; }
  .cm-section-head h2 { color: #cbd5e1; }
  .cm-section-head p { color: #94a3b8; }
  .cm-currency-tag {
    color: #93c5fd;
    background: rgba(37, 99, 235, 0.18);
    border-color: rgba(96, 165, 250, 0.35);
  }
  .cm-field-label { color: #cbd5e1; }
  .cm-field-input { background: #1e293b; border-color: #334155; }
  .cm-field-input:focus-within {
    background: #0f172a; border-color: #6366f1;
    box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.2);
  }
  .cm-field-input input { color: #f1f5f9; }
  .cm-prefix { color: #64748b; }
  .cm-item { background: #0f172a; border-color: #1e293b; }
  .cm-item-thumb, .cm-item-thumb-empty { background: #1e293b; }
  .cm-item-name, .cm-item-line { color: #f1f5f9; }
  .cm-item-detail { color: #94a3b8; }
  .cm-empty { background: #0f172a; border-color: #334155; color: #94a3b8; }
  .cm-warning {
    background: rgba(180, 83, 9, 0.15);
    border-color: rgba(180, 83, 9, 0.4);
    color: #fcd34d;
  }
  .cm-cart { background: #0f172a; border-color: #1e293b; }
  .cm-cart-title { color: #f1f5f9; }
  .cm-cart-total { color: #818cf8; }
  .cm-cart-items li { border-top-color: #1e293b; }
  .cm-cart-item-name { color: #cbd5e1; }
  .cm-cart-item-price { color: #f1f5f9; }
  .cm-qty { color: #64748b; }
  .cm-qty-split { background: rgba(180, 83, 9, 0.2); color: #fcd34d; }
  .cm-outcome-ok {
    background: rgba(6, 95, 70, 0.2);
    border-color: rgba(6, 95, 70, 0.5);
    color: #6ee7b7;
  }
  .cm-outcome-warn {
    background: rgba(180, 83, 9, 0.2);
    border-color: rgba(180, 83, 9, 0.4);
    color: #fcd34d;
  }
  .cm-leftover {
    background: rgba(180, 83, 9, 0.08);
    border-color: rgba(180, 83, 9, 0.4);
  }
  .cm-leftover h3 { color: #fcd34d; }
  .cm-body::-webkit-scrollbar-thumb { background: #1e293b; }
  .cm-body::-webkit-scrollbar-thumb:hover { background: #334155; }
  .cm-pill {
    background: #0f172a;
    color: #e2e8f0;
    box-shadow:
      0 12px 24px -10px rgba(0, 0, 0, 0.6),
      0 0 0 1px rgba(148, 163, 184, 0.12);
  }
  .cm-pill:hover {
    box-shadow:
      0 18px 32px -10px rgba(0, 0, 0, 0.7),
      0 0 0 1px rgba(148, 163, 184, 0.2);
  }
  .cm-pill-label { color: #f1f5f9; }
  .cm-pill-count {
    color: #94a3b8;
    border-left-color: #1e293b;
  }
  .cm-applying-veil {
    background: rgba(15, 23, 42, 0.78);
  }
  .cm-applying-title { color: #f1f5f9; }
  .cm-applying-hint { color: #94a3b8; }
  .cm-spinner {
    border-color: #1e293b;
    border-top-color: #818cf8;
  }
  .cm-opt-bar { background: #1e293b; }
  .cm-opt-progress-text, .cm-opt-summary, .cm-opt-note { color: #94a3b8; }
  .cm-code-ok { color: #6ee7b7; background: rgba(6, 95, 70, 0.25); border-color: rgba(6, 95, 70, 0.5); }
  .cm-code-no { color: #64748b; background: #1e293b; border-color: #334155; }
  .cm-code-add input { background: #1e293b; border-color: #334155; color: #f1f5f9; }
  .cm-code-add input:focus { background: #0f172a; border-color: #6366f1; }
  .cm-code-badge { color: #6ee7b7; background: rgba(6, 95, 70, 0.25); border-color: rgba(6, 95, 70, 0.5); }
  .cm-code-badge-none { color: #94a3b8; background: #1e293b; border-color: #334155; }
  .cm-breakdown { background: #111c32; border-color: #1e293b; }
  .cm-breakdown-row { color: #94a3b8; }
  .cm-breakdown-row.cm-green { color: #6ee7b7; }
  .cm-breakdown-row.cm-warn { color: #fcd34d; }
  .cm-breakdown-row.cm-muted { color: #94a3b8; }
  .cm-breakdown-row.cm-total { color: #f1f5f9; border-top-color: #334155; }
}
`;

  function getOrigQtyMap() {
    const map = new Map();
    for (const it of state.items) map.set(it.id, it.qty);
    return map;
  }

  function renderQtyBadge(item, origMap) {
    const orig = origMap.has(item.id) ? origMap.get(item.id) : item.qty;
    const split = orig > item.qty;
    if (item.qty === 1 && !split) return '';
    return `<span class="cm-qty${split ? ' cm-qty-split' : ''}">× ${item.qty}${split ? ` / 共 ${orig}` : ''}</span>`;
  }

  function renderHeader() {
    return `
      <header class="cm-header">
        <div class="cm-brand">
          ${LOGO_SVG}
          <div>
            <h1>iHerb 智能拆单助手</h1>
            <p>拆单免邮免税 + 每单自动匹配最优优惠码。</p>
          </div>
        </div>
        <div class="cm-header-actions">
          <button class="cm-icon-btn" data-action="refresh" title="重新抓取购物车" aria-label="重新抓取购物车">${ICON_REFRESH}</button>
          <button class="cm-icon-btn" data-action="minimize" title="最小化" aria-label="最小化拆单面板">${ICON_MINUS}</button>
          <button class="cm-icon-btn" data-action="close" title="关闭" aria-label="关闭拆单面板">${ICON_CLOSE}</button>
        </div>
      </header>`;
  }

  function renderSettings() {
    const code = state.currencyCode ? `<span class="cm-currency-tag">${esc(state.currencyCode)}</span>` : '';
    const sym = esc(state.currencySymbol || '');
    const isCN = state.optimizer.model ? state.optimizer.model.isCN : ((state.pageCtx && state.pageCtx.country) === 'CN' || state.currencyCode === 'CNY');
    const desc = isCN
      ? `中国区实测规则：折后税前付款额 ≤ 免税上限自动免税（税额会从总额扣除）；标准免邮按「券前小计」（商品折扣后、优惠码前）满免邮下限；此外含 CGN / DRB 普通（非特价）商品且普通商品券前小计满品牌活动门槛时也免邮（0=关闭）。未达免邮运费随商品多少变化，这里按 10~30 元区间预估（默认 20，可改）。`
      : '每个拆单的金额保持在这个区间内；低于免邮下限会加收运费。';
    return `
      <section class="cm-section">
        <div class="cm-section-head">
          <h2>限额设置${code}</h2>
          <p>${esc(desc)}</p>
        </div>
        <div class="cm-thresholds cm-thresholds-4">
          <label class="cm-field">
            <span class="cm-field-label">免税上限</span>
            <span class="cm-field-input">
              <span class="cm-prefix">${sym}</span>
              <input type="number" min="0" step="1" data-field="taxFreeMax" data-focus-key="taxFreeMax" value="${esc(state.settings.taxFreeMax)}">
            </span>
          </label>
          <label class="cm-field">
            <span class="cm-field-label">免邮下限（券前小计）</span>
            <span class="cm-field-input">
              <span class="cm-prefix">${sym}</span>
              <input type="number" min="0" step="1" data-field="freeShippingMin" data-focus-key="freeShippingMin" value="${esc(state.settings.freeShippingMin)}">
            </span>
          </label>
          <label class="cm-field">
            <span class="cm-field-label">未达免邮运费（估）</span>
            <span class="cm-field-input">
              <span class="cm-prefix">${sym}</span>
              <input type="number" min="0" step="1" data-field="shippingFee" data-focus-key="shippingFee" value="${esc(state.settings.shippingFee)}">
            </span>
          </label>
          <label class="cm-field" title="订单含 CGN / DRB 等指定品牌的普通（非特价）商品，且普通商品券前小计达到此金额时免邮；填 0 关闭">
            <span class="cm-field-label">品牌活动免邮（${isCN ? 'CN' : '关'}）</span>
            <span class="cm-field-input">
              <span class="cm-prefix">${sym}</span>
              <input type="number" min="0" step="1" data-field="brandPromoMin" data-focus-key="brandPromoMin" value="${esc(state.settings.brandPromoMin != null ? state.settings.brandPromoMin : 0)}">
            </span>
          </label>
        </div>
      </section>`;
  }

  function getDisplayItems() {
    const model = state.optimizer.model;
    if (model && Array.isArray(model.items) && model.items.length > 0) {
      return model.items.map((it) => ({
        id: it.id,
        name: it.name,
        imgUrl: it.imgUrl,
        qty: it.qty,
        unitPrice: it.baseUnit,
        lineTotal: lineBaseTotal(it, it.qty),
        hasPrice: it.baseUnit > 0,
      }));
    }
    return state.items;
  }

  function renderItems() {
    const items = getDisplayItems();
    const hasModel = !!(state.optimizer.model && state.optimizer.model.items && state.optimizer.model.items.length);
    if (items.length === 0) {
      return `
        <section class="cm-section">
          <div class="cm-section-head"><h2>购物车商品</h2></div>
          <div class="cm-empty">
            <p>未在当前页面检测到商品。</p>
            <button class="cm-link-btn" data-action="refresh">重新扫描</button>
          </div>
        </section>`;
    }
    const total = items.reduce((sum, it) => sum + (it.hasPrice ? it.lineTotal : 0), 0);
    const rows = items.map((it) => {
      const thumb = it.imgUrl
        ? `<img class="cm-item-thumb" src="${esc(it.imgUrl)}" alt="">`
        : '<div class="cm-item-thumb cm-item-thumb-empty"></div>';
      let detail;
      let line;
      if (!it.hasPrice) {
        detail = '价格未识别';
        line = '—';
      } else {
        detail = it.qty > 1 ? `${it.qty} × ${esc(formatMoney(it.unitPrice))}` : esc(formatMoney(it.unitPrice));
        line = esc(formatMoney(it.lineTotal));
      }
      return `
        <li class="cm-item">
          ${thumb}
          <div class="cm-item-meta">
            <span class="cm-item-name" title="${esc(it.name)}">${esc(it.name || '(未命名商品)')}</span>
            <span class="cm-item-detail">${detail}</span>
          </div>
          <span class="cm-item-line">${line}</span>
        </li>`;
    }).join('');
    return `
      <section class="cm-section">
        <div class="cm-section-head">
          <h2>购物车商品</h2>
          <p>${items.length} 项商品 · ${hasModel ? '券前合计' : '合计'} <strong>${esc(formatMoney(total))}</strong></p>
        </div>
        <ul class="cm-items">${rows}</ul>
      </section>`;
  }

  function renderOptimizerSection() {
    const opt = state.optimizer;
    const model = opt.model;
    let body = '';
    if (opt.status === 'running') {
      const p = opt.progress || { done: 0, total: 0, code: '' };
      const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
      body = `
        <div class="cm-opt-progress">
          <div class="cm-opt-bar"><div class="cm-opt-bar-fill" id="cm-opt-bar-fill" style="width:${pct}%"></div></div>
          <p class="cm-opt-progress-text" id="cm-opt-progress">${p.total > 0 ? (p.done >= p.total ? esc(p.code || '正在计算最优方案…') : `正在检测优惠码 ${Math.min(p.done + 1, p.total)}/${p.total}：${esc(p.code)}`) : esc(p.code || '正在读取购物车并准备优惠码…')}</p>
        </div>`;
    } else if (opt.status === 'error' && opt.error) {
      body = `<p class="cm-warning">⚠ ${esc(opt.error)}</p>
        <button class="cm-link-btn" data-action="reoptimize">重试优化</button>`;
    } else if (opt.status === 'done' && model) {
      const tierText = (p) => {
        if (!Array.isArray(p.tiers) || p.tiers.length === 0) return '';
        const parts = p.tiers.filter((t) => t.pct != null).map((t) => (t.min > 0 ? `满 ${formatMoney(t.min)} 享 ${t.pct}%` : `${t.pct}% 无门槛`));
        return parts.length ? `；分档：${parts.join(' / ')}` : '';
      };
      const validChips = model.profiles.map((p) => {
        const net = p.netDiscount != null ? p.netDiscount : moneyRound(p.totalBase - p.totalWith);
        const title = `${p.code}：相对券前价净省 ${formatMoney(net)}（官方折扣 ${formatMoney(p.totalDiscount)}）${tierText(p)}${p.summary ? `\n${p.summary}` : ''}`;
        return `<span class="cm-code-chip cm-code-ok" title="${esc(title)}">${esc(p.code)} <b>-${esc(formatMoney(net))}</b></span>`;
      }).join('');
      const invalidChips = model.invalid.slice(0, 80).map((p) => {
        const title = `${p.code}：${p.reason || '不可用'}${tierText(p)}`;
        return `<span class="cm-code-chip cm-code-no" title="${esc(title)}">${esc(p.code)}</span>`;
      }).join('');
      const uncertain = model.invalid.filter((p) => /接口限流|未完成检测/.test(String(p.reason || '')));
      const uncertainNote = uncertain.length > 0
        ? `<p class="cm-warning">⚠ 有 ${uncertain.length} 个优惠码因接口限流/网络异常未完成检测（${uncertain.map((p) => esc(p.code)).slice(0, 8).join('、')}${uncertain.length > 8 ? ' 等' : ''}），当前方案可能漏掉可用码；请稍后点“重新优化”重试。</p>`
        : '';
      const customList = (state.customCodes || []).length > 0
        ? `<p class="cm-opt-note">自定义优惠码：${(state.customCodes || []).map((c) => esc(c)).join('、')}</p>`
        : '';
      const src = state.optimizer.catalogSources || { offers: 0, beeherb: 0 };
      const tested = model.profiles.length + model.invalid.length;
      const fullCount = state.optimizer.fullCatalogCount || tested;
      const skipped = state.optimizer.skippedCodes || [];
      const allMode = !!state.optimizer.testAllCodes;
      const srcNote = `优惠码来源：iHerb 活动页 ${src.offers || 0} 个 + beeherb.ru ${src.beeherb || 0} 个${src.bundled ? '（内置快照）' : ''} + 其它补充；共 ${fullCount} 个码`;
      let skipNote = '';
      if (skipped.length > 0) skipNote = `；另有 ${skipped.length} 个码按地区说明仅限其它国家/地区，已跳过检测`;
      const toggleBtn = (skipped.length > 0 || allMode)
        ? `<button class="cm-link-btn" data-action="toggle-all-codes">${allMode ? '只检测中国区相关码（更快）' : `检测全部 ${fullCount} 个优惠码（约 30~60 秒）`}</button>`
        : '';
      const reoptBtn = '<button class="cm-link-btn" data-action="reoptimize">重新优化（强制刷新优惠码列表）</button>';
      body = `
        <p class="cm-opt-summary">已实测 ${tested} 个优惠码：<strong>${model.profiles.length}</strong> 个可用，${model.invalid.length} 个不可用（悬停查看原因）${esc(skipNote)}</p>
        <p class="cm-opt-note">${esc(srcNote)}</p>
        ${uncertainNote}
        ${toggleBtn}
        ${reoptBtn}
        <div class="cm-code-chips">${validChips || '<span class="cm-opt-note">当前购物车没有可用的优惠码</span>'}${invalidChips}</div>
        ${customList}
        <div class="cm-code-add">
          <input type="text" id="cm-custom-code-input" data-focus-key="customCode" placeholder="手动添加优惠码，例如 NEW20" maxlength="20" autocomplete="off">
          <button class="cm-link-btn" data-action="add-code">添加并检测</button>
        </div>`;
    } else if (opt.status === 'idle') {
      body = '<p class="cm-opt-note">打开面板后将自动检测全部优惠码（约 60 个，首次约 30~60 秒，进度实时显示）并计算最优拆单方案。</p>';
    }
    const restoreWarn = opt.restoreFailed
      ? '<p class="cm-warning">⚠ 未能恢复购物车原优惠码，请手动检查并重新应用原优惠码。</p>'
      : '';
    return `
      <section class="cm-section">
        <div class="cm-section-head">
          <h2>优惠码优化</h2>
          <p>自动尝试当前站点可用的优惠码，并结合免税、免邮与拆单一起计算总价最低的方案。</p>
        </div>
        ${restoreWarn}
        ${body}
      </section>`;
  }

  function renderOrderCard(order, idx) {
    const opt = state.optimizer;
    const applying = state.applying;
    const busy = !!(applying && applying.status === 'pending') || state.restoring || opt.status === 'running';
    const isPending = !!(applying && applying.status === 'pending' && applying.cartIdx === idx);
    const isError = applying && applying.cartIdx === idx && applying.status === 'error';
    const model = opt.model;
    const isCN = !!(model && model.isCN);
    const rows = order.items.map((it) => {
      const orig = it.totalQty || it.qty;
      const split = orig > it.qty;
      const badge = (it.qty === 1 && !split) ? '' : `<span class="cm-qty${split ? ' cm-qty-split' : ''}">× ${it.qty}${split ? ` / 共 ${orig}` : ''}</span>`;
      return `
        <li>
          <span class="cm-cart-item-name" title="${esc(it.name)}">${esc(it.name || '(未命名商品)')}</span>
          ${badge}
          <span class="cm-cart-item-price">${esc(formatMoney(it.lineTotal))}</span>
        </li>`;
    }).join('');
    const usedProfile = order.code && model ? model.profiles.find((p) => p.code === order.code) : null;
    let codeTag = '';
    let codeTitle = '';
    if (usedProfile) {
      if (usedProfile.firstOrderOnly) {
        codeTag = '（首单码）';
        codeTitle = '此优惠码为首单码：整个拆分方案最多 1 单可用';
      } else if (usedProfile.maxUses === 1) {
        codeTag = '（限 1 单）';
        codeTitle = '此优惠码限用 1 单';
      } else if (usedProfile.maxUses > 1) {
        codeTitle = `此优惠码限用 ${usedProfile.maxUses} 单`;
      }
    }
    const codeBadge = order.code
      ? `<span class="cm-code-badge"${codeTitle ? ` title="${esc(codeTitle)}"` : ''}>${esc(order.code)}${codeTag}</span>`
      : '<span class="cm-code-badge cm-code-badge-none">无优惠码</span>';
    const breakdown = [];
    breakdown.push(`<div class="cm-breakdown-row"><span>商品券前小计（商品折扣后、优惠码前）</span><span>${esc(formatMoney(order.baseSubtotal))}</span></div>`);
    if (Math.abs((order.listSubtotal || 0) - (order.baseSubtotal || 0)) > 0.004) {
      breakdown.push(`<div class="cm-breakdown-row cm-muted"><span>商品原价合计（仅优惠码门槛判定用）</span><span>${esc(formatMoney(order.listSubtotal || 0))}</span></div>`);
    }
    if (order.code && order.codeSavings > 0) {
      breakdown.push(`<div class="cm-breakdown-row cm-green"><span>优惠码 ${esc(order.code)}</span><span>-${esc(formatMoney(order.codeSavings))}</span></div>`);
    }
    if (isCN) {
      if (order.exempt && order.taxSaving > 0) {
        breakdown.push(`<div class="cm-breakdown-row cm-green"><span>免税扣除（税前 ${esc(formatMoney(order.preTax))} ≤ ${esc(formatMoney(model.taxFreeMax))}）</span><span>-${esc(formatMoney(order.taxSaving))}</span></div>`);
      } else {
        breakdown.push(`<div class="cm-breakdown-row cm-warn"><span>未达免税（税前 ${esc(formatMoney(order.preTax))} &gt; ${esc(formatMoney(model.taxFreeMax))}）</span><span>含税</span></div>`);
      }
    }
    const regularBase = order.regularBaseSubtotal != null ? order.regularBaseSubtotal : order.baseSubtotal;
    let shipDetail;
    if (order.freeShip) {
      if (order.shipBasis === 'brand') {
        shipDetail = `品牌活动免邮：普通商品券前小计 ${formatMoney(regularBase)} ≥ ${formatMoney(model.brandPromoMin || 0)}`;
      } else {
        shipDetail = `券前小计 ${formatMoney(order.baseSubtotal)} ≥ ${formatMoney(model.freeShippingMin)}`;
      }
    } else {
      shipDetail = `券前小计 ${formatMoney(order.baseSubtotal)} 未达 ${formatMoney(model.freeShippingMin)}`;
      if (isCN && Number(model.brandPromoMin) > 0) {
        shipDetail += `；品牌活动门槛 ${formatMoney(model.brandPromoMin)}（普通商品券前 ${formatMoney(regularBase)}，需含 CGN/DRB 普通商品）`;
      }
      shipDetail += '，按预估计入';
    }
    breakdown.push(`<div class="cm-breakdown-row"><span>运费（${esc(shipDetail)}）</span><span>${order.shipping > 0 ? esc(formatMoney(order.shipping)) : '免费'}</span></div>`);
    breakdown.push(`<div class="cm-breakdown-row cm-total"><span>预计实付</span><span>${esc(formatMoney(order.total))}</span></div>`);
    return `
      <div class="cm-cart">
        <div class="cm-cart-head">
          <span class="cm-cart-title">拆单 ${idx + 1} ${codeBadge}</span>
          <span class="cm-cart-total">${esc(formatMoney(order.total))}</span>
        </div>
        <ul class="cm-cart-items">${rows}</ul>
        <div class="cm-breakdown">${breakdown.join('')}</div>
        <button class="cm-apply-btn" data-action="apply" data-cart-idx="${idx}" ${busy ? 'disabled' : ''}>${isPending ? '应用中…' : (order.code ? `应用此拆分（用码 ${esc(order.code)}）` : '应用此拆分')}</button>
        ${isError ? `<p class="cm-warning">⚠ ${esc(applying.error)}</p>` : ''}
      </div>`;
  }

  function renderPlanSection() {
    const opt = state.optimizer;
    if (opt.status === 'running') {
      return `
        <section class="cm-section">
          <div class="cm-section-head"><h2>最优拆单 + 优惠码方案</h2></div>
          <div class="cm-empty"><p>正在实测优惠码并计算最优拆单方案…</p></div>
        </section>`;
    }
    if (opt.status === 'error' || opt.error) {
      return `
        <section class="cm-section">
          <div class="cm-section-head"><h2>最优拆单 + 优惠码方案</h2></div>
          <p class="cm-warning">⚠ ${esc(opt.error || '优化失败')}</p>
          <button class="cm-link-btn" data-action="reoptimize">重新优化</button>
        </section>`;
    }
    const plan = opt.plan;
    const model = opt.model;
    if (!plan || !model) return '';
    if (!plan.orders.length) {
      return `
        <section class="cm-section">
          <div class="cm-section-head"><h2>最优拆单 + 优惠码方案</h2></div>
          <div class="cm-empty"><p>暂无可拆分的商品。</p></div>
        </section>`;
    }
    const warnings = [];
    if (opt.initialCart && opt.initialCart.promoCode && opt.initialCart.promoDiscount && opt.initialCart.promoDiscount.validApplied) {
      // 不影响警告
    }
    for (const it of plan.leftover || []) {
      warnings.push(`商品「${it.name}」券前单价 ${formatMoney(it.baseUnit)} 已超过免税上限，无法参与拆单，请单独处理。`);
    }
    if (plan.orders.some((o) => !o.exempt) && model.isCN) {
      warnings.push(`有拆单的税前金额超过 ${formatMoney(model.taxFreeMax)}，该单无法免税（已按含税价计入）。`);
    }
    if (plan.orders.some((o) => !o.freeShip)) {
      warnings.push(`有拆单未达到免邮条件（券前小计门槛 ${formatMoney(model.freeShippingMin)}${model.isCN && Number(model.brandPromoMin) > 0 ? `；品牌活动门槛 ${formatMoney(model.brandPromoMin)}` : ''}），已按设置计入运费（实际运费以 iHerb 结算页为准）。`);
    }
    const savingsParts = [];
    if (opt.initialCart && Number.isFinite(Number(opt.initialCart.cartTotal))) {
      const cur = Number(opt.initialCart.cartTotal);
      if (cur > plan.total + 0.005) savingsParts.push(`比当前购物车省 <strong>${esc(formatMoney(cur - plan.total))}</strong>`);
    }
    if (plan.single && plan.single.total > plan.total + 0.005) {
      savingsParts.push(`比整单最优省 <strong>${esc(formatMoney(plan.single.total - plan.total))}</strong>`);
    }
    const allExempt = model.isCN && plan.orders.length > 0 && plan.orders.every((o) => o.exempt);
    const allFreeShip = plan.orders.length > 0 && plan.orders.every((o) => o.freeShip);
    const summary = `共 ${plan.orders.length} 单 · 预计实付 <strong>${esc(formatMoney(plan.total))}</strong>${allExempt ? ' · 全部免税' : ''}${allFreeShip ? ' · 全部免邮' : ''}${savingsParts.length ? ` · ${savingsParts.join(' · ')}` : ''}${plan.exact ? ' · 已全局精确求解' : ' · 多起点优化求解'}`;
    const warningHtml = warnings.map((w) => `<p class="cm-warning">${esc(w)}</p>`).join('');
    const cards = plan.orders.map((o, idx) => renderOrderCard(o, idx)).join('');
    return `
      <section class="cm-section">
        <div class="cm-section-head">
          <h2>最优拆单 + 优惠码方案</h2>
          <p>${summary}</p>
        </div>
        ${warningHtml}
        <div class="cm-carts">${cards}</div>
      </section>`;
  }

  function renderLastApply() {
    const la = state.lastApply;
    if (!la || !la.result) return '';
    const res = la.result;
    const cart = res.cart || {};
    const expected = toFiniteNumber(la.expectedTotal);
    const actualTotal = cart.cartTotal != null && Number.isFinite(Number(cart.cartTotal)) ? Number(cart.cartTotal) : null;
    const drift = (res.missing ? res.missing.length : 0) + (res.extra ? res.extra.length : 0);
    const decimals = ZERO_DECIMAL_CURRENCIES.has(state.currencyCode) ? 0 : 2;
    const tol = Math.max(decimals === 0 ? 2 : 0.05, expected * 0.01);
    const match = actualTotal != null && Math.abs(actualTotal - expected) <= tol;
    const errors = Array.isArray(res.errors) ? res.errors : [];
    const ok = drift === 0 && match && errors.length === 0;
    const cartLabel = la.cartIdx != null ? `拆单 ${la.cartIdx + 1}` : '';
    const errorRows = errors.map((e) => `<p class="cm-warning">⚠ ${esc(e)}</p>`).join('');
    const codeRes = res.codeResult || null;
    const rows = [];
    if (cart.adjustedSubTotal != null) rows.push(`<div class="cm-outcome-row"><span>商品小计（券后）</span><strong>${esc(formatMoney(cart.adjustedSubTotal))}</strong></div>`);
    if (codeRes) {
      const codeText = codeRes.validApplied ? `${codeRes.code} -${formatMoney(codeRes.rawAmount)}` : `${codeRes.code}（未生效）`;
      rows.push(`<div class="cm-outcome-row"><span>优惠码</span><strong>${esc(codeText)}</strong></div>`);
    } else {
      rows.push(`<div class="cm-outcome-row"><span>优惠码</span><strong>未使用</strong></div>`);
    }
    if (cart.duty && cart.duty.content) rows.push(`<div class="cm-outcome-row"><span>关税及税项</span><strong>${esc(cart.duty.content)}</strong></div>`);
    if (cart.shippingTotal != null) rows.push(`<div class="cm-outcome-row"><span>运费</span><strong>${esc(cart.shippingTotal)}</strong></div>`);
    rows.push(`<div class="cm-outcome-row"><span>iHerb 实付</span><strong>${actualTotal != null ? esc(formatMoney(actualTotal)) : '—'}</strong></div>`);
    rows.push(`<div class="cm-outcome-row"><span>预测实付</span><strong>${esc(formatMoney(expected))}</strong></div>`);
    if (drift > 0) rows.push(`<div class="cm-outcome-row"><span>偏差</span><strong>${drift} 项</strong></div>`);
    if (!match && actualTotal != null) rows.push(`<div class="cm-outcome-row"><span>与预测差额</span><strong>${esc(formatMoney(actualTotal - expected))}</strong></div>`);
    return `
      <section class="cm-section">
        <div class="cm-section-head">
          <h2>已应用${esc(cartLabel)}</h2>
          <p>${ok ? '购物车已更新，可直接前往结算。' : '购物车已更新，请核对下方金额。'}</p>
        </div>
        <div class="cm-outcome ${ok ? 'cm-outcome-ok' : 'cm-outcome-warn'}">
          ${rows.join('')}
        </div>
        ${errorRows}
      </section>`;
  }

  function renderLastRestore() {
    const lr = state.lastRestore;
    if (!lr || !lr.result) return '';
    const res = lr.result;
    const cart = res.cart || {};
    const hasSub = cart.adjustedSubTotal != null && Number.isFinite(Number(cart.adjustedSubTotal));
    const liveText = hasSub ? formatMoney(Number(cart.adjustedSubTotal)) : null;
    // liveText 已格式化，下面输出时不再二次转义数字
    const errors = Array.isArray(res.errors) ? res.errors : [];
    const ok = errors.length === 0;
    const errorRows = errors.map((e) => `<p class="cm-warning">⚠ ${esc(e)}</p>`).join('');
    return `
      <section class="cm-section">
        <div class="cm-section-head">
          <h2>已恢复商品</h2>
          <p>${ok ? '上次拆出的商品已移回购物车，可以继续拆单或结算。' : '已尝试恢复商品，请核对购物车内容。'}</p>
        </div>
        <div class="cm-outcome ${ok ? 'cm-outcome-ok' : 'cm-outcome-warn'}">
          <div class="cm-outcome-row"><span>当前小计</span><strong>${esc(liveText || '—')}</strong></div>
        </div>
        ${errorRows}
      </section>`;
  }

  function renderParked() {
    const parked = state.parked;
    if (!parked || !Array.isArray(parked.items) || parked.items.length === 0) return '';
    const busy = state.restoring || (state.applying && state.applying.status === 'pending') || state.optimizer.status === 'running';
    const rows = parked.items.map((it) => {
      const originalQty = Math.max(1, Math.floor(Number(it.originalQty) || 1));
      const splitQty = Math.max(0, Math.floor(Number(it.splitQty) || 0));
      const remain = splitQty === 0 ? originalQty : Math.max(0, originalQty - splitQty);
      const detail = splitQty === 0
        ? `已移出到「稍后购买」 · 共 ${originalQty} 件`
        : `本次拆单买 ${splitQty} 件 · 剩余 ${remain} 件已暂存`;
      return `
        <li class="cm-item">
          <div class="cm-item-thumb cm-item-thumb-empty"></div>
          <div class="cm-item-meta">
            <span class="cm-item-name" title="${esc(it.name || '')}">${esc(it.name || '(未命名商品)')}</span>
            <span class="cm-item-detail">${esc(detail)}</span>
          </div>
          <span class="cm-item-line">× ${remain}</span>
        </li>`;
    }).join('');
    return `
      <section class="cm-section">
        <div class="cm-section-head">
          <h2>待恢复的剩余商品</h2>
          <p>上次拆单未包含或未买完的 ${parked.items.length} 项商品已暂存到「稍后购买」。结算后可点击下方按钮一键移回购物车。</p>
        </div>
        <ul class="cm-items">${rows}</ul>
        <button class="cm-apply-btn" data-action="restore-parked" ${busy ? 'disabled' : ''}>${state.restoring ? '正在移回…' : '移回购物车'}</button>
        <button class="cm-link-btn" data-action="dismiss-parked" ${busy ? 'disabled' : ''}>忽略此记录</button>
        ${state.restoreError ? `<p class="cm-warning">⚠ ${esc(state.restoreError)}</p>` : ''}
      </section>`;
  }

  function renderVeil() {
    if (state.restoring) {
      return `
        <div class="cm-applying-veil" role="status" aria-live="polite">
          <div class="cm-applying-card">
            <div class="cm-spinner" aria-hidden="true"></div>
            <p class="cm-applying-title">正在移回商品…</p>
            <p class="cm-applying-hint">正在把「稍后购买」中的剩余商品移回购物车，并恢复原有数量。<br>请稍候。</p>
          </div>
        </div>`;
    }
    return `
      <div class="cm-applying-veil" role="status" aria-live="polite">
        <div class="cm-applying-card">
          <div class="cm-spinner" aria-hidden="true"></div>
          <p class="cm-applying-title">正在应用拆分…</p>
          <p class="cm-applying-hint">正在更新商品数量、暂存其它商品到「稍后购买」，并应用本单选定的优惠码。<br>通常只需几秒，请稍候。</p>
        </div>
      </div>`;
  }

  function renderPanel() {
    const busy = !!(state.applying && state.applying.status === 'pending') || state.restoring;
    return `
      <aside class="cm-panel" role="dialog" aria-label="iHerb 智能拆单助手面板">
        ${renderHeader()}
        <div class="cm-body" aria-busy="${busy}">
          ${renderLastApply()}
          ${renderLastRestore()}
          ${renderParked()}
          ${renderOptimizerSection()}
          ${renderSettings()}
          ${renderItems()}
          <div id="cm-plan-region">${renderPlanSection()}</div>
          ${busy ? renderVeil() : ''}
        </div>
      </aside>`;
  }

  function renderPill() {
    const plan = state.optimizer.plan;
    const count = plan && plan.orders ? plan.orders.length : 0;
    let label;
    if (state.items.length === 0) label = '未检测到商品';
    else if (state.optimizer.status === 'running') label = '正在优化…';
    else if (count > 0) label = `${count} 单 · ${formatMoney(plan.total)}`;
    else label = '暂无方案';
    return `
      <button class="cm-pill" data-action="restore" title="打开智能拆单面板" aria-label="打开智能拆单面板">
        ${LOGO_SVG}
        <span class="cm-pill-label">iHerb 智能拆单</span>
        <span class="cm-pill-count">${esc(label)}</span>
      </button>`;
  }

  function renderUI() {
    if (!state.mounted || !state.rootEl) return;
    const prevBody = state.rootEl.querySelector('.cm-body');
    const prevScroll = prevBody ? prevBody.scrollTop : 0;
    const active = state.shadow ? state.shadow.activeElement : null;
    const focusKey = active && active.getAttribute ? active.getAttribute('data-focus-key') : null;
    let selStart = null;
    let selEnd = null;
    try {
      if (focusKey && typeof active.selectionStart === 'number') {
        selStart = active.selectionStart;
        selEnd = active.selectionEnd;
      }
    } catch {}

    state.rootEl.innerHTML = state.minimized ? renderPill() : renderPanel();

    const newBody = state.rootEl.querySelector('.cm-body');
    if (newBody) newBody.scrollTop = prevScroll;
    if (focusKey) {
      const el = state.rootEl.querySelector(`[data-focus-key="${focusKey}"]`);
      if (el) {
        try { el.focus(); } catch {}
        try {
          if (selStart != null && typeof el.setSelectionRange === 'function') el.setSelectionRange(selStart, selEnd);
        } catch {}
      }
    }
  }

  function onShadowClick(e) {
    const target = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
    if (!target) return;
    const action = target.getAttribute('data-action');
    if (action === 'close') {
      unmountOverlay();
    } else if (action === 'minimize') {
      state.minimized = true;
      renderUI();
    } else if (action === 'restore') {
      state.minimized = false;
      renderUI();
    } else if (action === 'refresh') {
      state.lastScrapeSig = '';
      state.optimizer.testedSig = '';
      refreshCart(true, true);
    } else if (action === 'reoptimize') {
      // 用户手动点「重新优化」时强制重抓最新优惠码名单（活动页 + beeherb.ru）
      runOptimizer(true, true);
    } else if (action === 'toggle-all-codes') {
      state.optimizer.testAllCodes = !state.optimizer.testAllCodes;
      state.optimizer.testedSig = '';
      runOptimizer(true);
    } else if (action === 'add-code') {
      addCustomCode();
    } else if (action === 'apply') {
      const idx = Number(target.getAttribute('data-cart-idx'));
      if (Number.isInteger(idx)) applySplit(idx);
    } else if (action === 'restore-parked') {
      restoreParked();
    } else if (action === 'dismiss-parked') {
      dismissParked();
    }
  }

  async function addCustomCode() {
    const input = state.rootEl ? state.rootEl.querySelector('#cm-custom-code-input') : null;
    const value = input ? String(input.value || '').trim().toUpperCase() : '';
    if (!/^[A-Z0-9]{3,20}$/.test(value)) return;
    if (!state.customCodes.includes(value)) {
      state.customCodes.push(value);
      await saveCustomCodes();
    }
    if (input) input.value = '';
    state.optimizer.testedSig = '';
    runOptimizer(true);
  }

  function onShadowInput(e) {
    const t = e.target;
    if (!t || typeof t.getAttribute !== 'function') return;
    const field = t.getAttribute('data-field');
    if (field !== 'taxFreeMax' && field !== 'freeShippingMin' && field !== 'shippingFee' && field !== 'brandPromoMin') return;
    if (String(t.value == null ? '' : t.value).trim() === '') return;
    const raw = Number(t.value);
    state.settings[field] = Number.isFinite(raw) && raw >= 0 ? raw : 0;
    if (state.settingsMap) state.settingsMap[state.currencyCode] = { ...state.settings };
    saveSettingsDebounced();
    // 大购物车求解可能需要数秒：输入时防抖，避免每敲一个数字都重新求解卡住面板
    clearTimeout(settingsRecomputeTimer);
    settingsRecomputeTimer = setTimeout(() => {
      settingsRecomputeTimer = null;
      if (!state.mounted) return;
      if (state.optimizer.status === 'running') return;
      const refreshRegion = () => {
        if (!state.mounted) return;
        const region = state.rootEl ? state.rootEl.querySelector('#cm-plan-region') : null;
        if (region) region.innerHTML = renderPlanSection();
      };
      recomputeOptimization().then(refreshRegion, refreshRegion);
    }, 300);
  }

  function mountOverlay() {
    if (state.mounted || state.mounting) return;
    state.mounting = true;
    const token = ++mountToken;
    const finishMount = async () => {
      try {
        if (token !== mountToken) return;
        const stale = document.getElementById(HOST_ID);
        if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
        const host = document.createElement('div');
        host.id = HOST_ID;
        document.body.appendChild(host);
        const shadow = host.attachShadow({ mode: 'open' });
        const styleEl = document.createElement('style');
        styleEl.textContent = STYLES;
        shadow.appendChild(styleEl);
        const rootEl = document.createElement('div');
        shadow.appendChild(rootEl);

        state.host = host;
        state.shadow = shadow;
        state.rootEl = rootEl;
        state.mounted = true;
        state.minimized = false;

        shadow.addEventListener('click', onShadowClick);
        shadow.addEventListener('input', onShadowInput);

        state.pageCtx = detectPageContext();
        state.currencyCode = state.pageCtx.currencyCode || 'USD';
        state.currencySymbol = state.pageCtx.currencySymbol || CURRENCY_SYMBOLS[state.currencyCode] || '$';

        await loadSettings();
        if (!state.mounted || token !== mountToken) return;
        await loadCustomCodes();
        if (!state.mounted || token !== mountToken) return;
        await loadParked();
        if (!state.mounted || token !== mountToken) return;
        refreshCart(true);
        startCartObserver();
      } finally {
        if (token === mountToken) state.mounting = false;
      }
    };
    if (document.body) {
      finishMount();
    } else {
      window.addEventListener('DOMContentLoaded', finishMount, { once: true });
    }
  }

  function unmountOverlay() {
    mountToken += 1;
    state.mounting = false;
    if (cartObserver) {
      cartObserver.disconnect();
      cartObserver = null;
    }
    cartObserverTarget = null;
    state.optimizer.pendingRerun = false;
    state.optimizer.pendingForceCatalog = false;
    clearTimeout(observerTimer);
    clearTimeout(emptyRetryTimer);
    clearTimeout(settingsRecomputeTimer);
    settingsRecomputeTimer = null;
    if (state.host) {
      try { state.host.remove(); } catch {}
    }
    state.host = null;
    state.shadow = null;
    state.rootEl = null;
    state.mounted = false;
  }

  function toggleOverlay() {
    if (state.mounted) {
      unmountOverlay();
      return false;
    }
    mountOverlay();
    return true;
  }

  // ======================================================================
  // 诊断信息（给弹窗的「诊断页面结构」用）
  // ======================================================================
  function diagnose() {
    const ctx = detectPageContext();
    const items = scrapeItems(ctx);
    const itemEls = findLineItemElements();
    const matched = SELECTORS.cartItem.find((sel) => document.querySelectorAll(sel).length > 0) || null;
    const qaCounts = new Map();
    document.querySelectorAll('[data-qa-element]').forEach((el) => {
      const key = el.getAttribute('data-qa-element') || '';
      qaCounts.set(key, (qaCounts.get(key) || 0) + 1);
    });
    const dataQaElements = Array.from(qaCounts.entries())
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 60);
    const selectorHits = {
      cartItem: SELECTORS.cartItem.map((selector) => ({ selector, count: document.querySelectorAll(selector).length })),
      name: SELECTORS.name.map((selector) => ({ selector, count: document.querySelectorAll(selector).length })),
      price: SELECTORS.price.map((selector) => ({ selector, count: document.querySelectorAll(selector).length })),
      qty: SELECTORS.qty.map((selector) => ({ selector, count: document.querySelectorAll(selector).length })),
    };
    let lineThroughPrices = 0;
    itemEls.forEach((el) => {
      el.querySelectorAll('*').forEach((node) => {
        if (!node.children.length && node.getClientRects().length) {
          try {
            if (getComputedStyle(node).textDecorationLine.includes('line-through')) lineThroughPrices += 1;
          } catch {}
        }
      });
    });
    return {
      url: location.href,
      pageTitle: document.title,
      currency: {
        code: ctx.currencyCode,
        symbol: ctx.currencySymbol,
        freeShippingThreshold: ctx.freeShippingThreshold,
      },
      itemCount: itemEls.length,
      matchedCartItemSelector: matched,
      selectorHits,
      scraped: items.map((it) => ({
        pid: it.pid,
        name: it.name,
        qty: it.qty,
        unitPrice: it.unitPrice,
        lineTotal: it.lineTotal,
        hasPrice: it.hasPrice,
        pcode: it.pcode,
      })),
      sampleItemHtml: itemEls[0] ? itemEls[0].outerHTML.slice(0, 2000) : null,
      dataQaElements,
      signals: {
        inputs: document.querySelectorAll('input').length,
        checkboxes: document.querySelectorAll('input[type="checkbox"]').length,
        lineThroughPrices,
        priceNodes: itemEls.length ? itemEls[0].querySelectorAll('span, bdi').length : 0,
      },
    };
  }

  // ======================================================================
  // 扩展消息 / 自动恢复
  // ======================================================================
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    try {
      if (msg && msg.type === 'scrape-cart') {
        const ctx = detectPageContext();
        const items = scrapeItems(ctx);
        sendResponse({
          ok: true,
          type: 'scrape',
          currency: { code: ctx.currencyCode, symbol: ctx.currencySymbol },
          items,
        });
        return true;
      }
      if (msg && msg.type === 'diagnose-cart') {
        sendResponse({ ok: true, type: 'diagnose', diagnosis: diagnose() });
        return true;
      }
      if (msg && msg.type === 'toggle-overlay') {
        const mounted = toggleOverlay();
        sendResponse({ ok: true, type: 'toggle-overlay', mounted });
        return true;
      }
    } catch (err) {
      try { sendResponse({ ok: false, error: String(err && err.message || err) }); } catch {}
      return true;
    }
    return false;
  });

  function tryAutoReopen() {
    let reopen = false;
    let last = null;
    let lastRestore = null;
    try {
      reopen = sessionStorage.getItem(REOPEN_KEY) === '1';
      if (reopen) {
        sessionStorage.removeItem(REOPEN_KEY);
        const raw = sessionStorage.getItem(LAST_APPLY_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Date.now() - parsed.ts < 120000) last = parsed;
        }
        const rawRestore = sessionStorage.getItem(LAST_RESTORE_KEY);
        if (rawRestore) {
          sessionStorage.removeItem(LAST_RESTORE_KEY);
          const parsedRestore = JSON.parse(rawRestore);
          if (parsedRestore && Date.now() - parsedRestore.ts < 120000) lastRestore = parsedRestore;
        }
      }
    } catch {}
    if (reopen) {
      state.lastApply = last;
      state.lastRestore = lastRestore;
      const start = Date.now();
      const tick = () => {
        if (findLineItemElements().length > 0 || Date.now() - start > 15000) {
          mountOverlay();
          return;
        }
        setTimeout(tick, 400);
      };
      tick();
      return;
    }
    tryAutoOpenForParked();
  }

  // 若存在「待恢复商品」且当前购物车为空（例如刚完成上一笔拆分订单），自动弹出面板提示恢复
  async function tryAutoOpenForParked() {
    try {
      const stash = await chrome.storage.local.get(PARKED_KEY);
      const parked = stash && stash[PARKED_KEY];
      if (!parked || !Array.isArray(parked.items) || parked.items.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      if (state.mounted) return;
      if (findLineItemElements().length === 0) {
        state.parked = parked;
        mountOverlay();
      }
    } catch {}
  }

  // 调试 / 自动化测试接口（内容脚本隔离环境中，不影响页面）
  try {
    globalThis.__cartMaker = {
      detectPageContext,
      parseMoney,
      parseNumeric,
      formatMoney,
      scrapeItems,
      buildPlan,
      diagnose,
      refreshCart,
      toggleOverlay,
      applySplit,
      restoreParked,
      dismissParked,
      loadParked,
      runOptimizer,
      recomputeOptimization,
      buildModelFromProbes,
      evaluateOrder,
      computeOrderFinal,
      optimizePartition,
      heuristicOptimizeOrders,
      optimizePartitionWithCore,
      encodeModelBinary,
      decodePlanBinary,
      buildOrderObject,
      bytesToBase64,
      base64ToBytes,
      parseTiersFromText,
      parseShortfallThreshold,
      parseThresholdText,
      parsePercentText,
      parseMaxUsesFromText,
      parseFirstOrderOnly,
      isRegionRestrictedForCN,
      getState: () => state,
    };
  } catch {}

  async function boot() {
    try { await tryRecoverPendingCoupon(); } catch {}
    tryAutoReopen();
  }
  boot();
})();
