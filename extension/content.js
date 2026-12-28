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
  //  - 标准免邮：券前小计（商品折扣后、优惠码前）≥ 免邮下限（默认取接口 freeShippingThreshold，实测 ¥288）免邮；
  //  - 活动免邮（保守默认关闭）：iHerb 低门槛免邮是 SKU 级参与（实测同品牌 DRB 有 ¥168 免邮也有 ¥175 不免费），
  //    购物车行无公开参与布尔字段，因此默认 brandPromoMin=0 绝不猜测品牌活动免邮；仅用户显式开启且商品
  //    具备明确活动参与标记（qual=true）时才判定，且门槛小计只累加确认参与行的非特价小计。
  //  - 未达免邮时运费优先采用当前车/探针接口实测非免邮运费（shippingTotalDecimal）校准，无观测值时回退设置运费。
  const CURRENCY_DEFAULTS = {
    CNY: { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20, brandPromoMin: 0 },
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
      const id = pid ? `p-${pid}` : `r-${out.length}`;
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
      modelScope: null,
      plan: null,
      single: null,
      testedSig: '',
      initialCart: null,
      fxRates: {},
      catalogSources: { offers: 0, beeherb: 0, bundled: false },
      testAllCodes: false,
      scope: 'cn',
      cacheTtlMin: 45,
      abortController: null,
      cancelRequested: false,
      cacheInfo: null,
      dirty: false,
      notice: '',
      partial: false,
      canceledNote: '',
      solverSource: '',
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
  let popupStartPending = false;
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
    const brandManual = cur.brandPromoManual === true;
    const defBrand = defaultRuleForCurrency(code).brandPromoMin != null ? defaultRuleForCurrency(code).brandPromoMin : 0;
    state.settings = {
      taxFreeMax: Number(cur.taxFreeMax),
      freeShippingMin: Number(cur.freeShippingMin),
      shippingFee: Number(cur.shippingFee) || 0,
      // v2.8.0 曾把默认 140 存进本地存储：未显式手动设置过的 140 一律视为旧默认值清回 0（保守关闭）
      brandPromoMin: brandManual ? (Number(cur.brandPromoMin) || 0) : defBrand,
      brandPromoManual: brandManual,
      freeShippingManual: cur.freeShippingManual === true,
      shippingFeeManual: cur.shippingFeeManual === true,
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

  async function writePendingMarker(originalCode, owner, originalCodeType) {
    try {
      await chrome.storage.local.set({
        [PENDING_COUPON_KEY]: {
          owner: owner || PAGE_OWNER,
          originalCode: originalCode || null,
          originalCodeType: originalCodeType != null && Number.isFinite(Number(originalCodeType)) ? Number(originalCodeType) : null,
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
    // 跨标签页二次核验：等待桥接就绪期间标记若被其它标签页刷新/清除，则不覆盖别人正在处理的恢复
    const latest = await readPendingMarker();
    if (!latest || latest.updatedAt !== marker.updatedAt || latest.originalCode !== marker.originalCode) return false;
    const ready = await waitMainWorldReady(1500);
    if (!ready) return false;
    const code = marker.originalCode ? String(marker.originalCode).trim().toUpperCase() : null;
    const codeType = marker.originalCodeType != null ? Number(marker.originalCodeType) : null;
    const r = code
      ? await requestMain('applyCoupon', codeType != null ? { code, codeType } : { code })
      : await requestMain('removeCoupon', {});
    const rOkStrict = !!(r && r.ok && (code
      ? !!(r.applied && r.applied.validApplied === true && String(r.applied.code || code).trim().toUpperCase() === code)
      : true));
    if (rOkStrict) {
      let cartConfirmed = true;
      const cc = r.cart && typeof r.cart === 'object' ? r.cart : null;
      if (cc) {
        if (code) {
          const cod = cc.promoDiscount || null;
          cartConfirmed = !!(cod && cod.validApplied === true && String(cod.couponCode || cc.promoCode || '').trim().toUpperCase() === code)
            || Number(cc.appliedCouponCodeType) === 2;
        } else {
          cartConfirmed = !(cc.promoDiscount && cc.promoDiscount.validApplied === true && Number(cc.promoDiscount.couponCodeType) !== 2);
        }
      }
      if (cartConfirmed) {
        await clearPendingMarker(marker.owner);
        state.lastScrapeSig = '';
        state.optimizer.testedSig = '';
        return true;
      }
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
      // 抢到本地恢复锁后重新读一次 storage，避免两标签页同时判定过期而并发恢复互相覆盖
      const again = await readPendingMarker();
      if (!again || again.updatedAt !== marker.updatedAt || Date.now() - Number(again.updatedAt) < PENDING_STALE_MS) return false;
      if (await recoverPendingMarker(again)) {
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
    if (opt.dirty || opt.partial) {
      state.applying = {
        cartIdx: orderIdx,
        status: 'error',
        error: opt.partial
          ? '当前只是部分实测结果（未覆盖所选范围全部候选码），为避免漏掉更优券不可直接自动应用，请先点「智能匹配」补测完整范围。'
          : '购物车商品或价格已变化，当前方案已过期标灰不可应用，请先重新匹配。',
      };
      renderUI();
      return;
    }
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
        opt.dirty = true;
        renderUI();
        throw new Error('购物车内容在优化后发生了变化，请重新匹配后再应用此拆分。');
      }
      // 价格/小计指纹二次核验（券类型50折扣不影响指纹，因此用户原券不影响校验，价格变动一定会拦截）
      if (opt.baseline && cmCartFingerprint(curResp.cart.lineItems) !== cmCartFingerprint(opt.baseline.lineItems)) {
        opt.dirty = true;
        renderUI();
        throw new Error('购物车商品价格或小计已变化（与实测基线不一致），请重新匹配后再应用。');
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
      if (result && result.rolledBack) {
        const rsn = Array.isArray(result.rollbackReasons) && result.rollbackReasons.length
          ? result.rollbackReasons.slice(0, 2).join('；')
          : (Array.isArray(result.errors) && result.errors.length ? result.errors[0] : '券未生效或实付超出预期');
        try { await refreshCart(true); } catch {}
        opt.dirty = true;
        if (result.rolledBackOk) {
          throw new Error(`该拆分实测未达预期（${rsn}），已自动把商品数量和原优惠码全部还原，原优惠没有丢。请点「强制重测」更新方案后再操作。`);
        }
        const rbErr = Array.isArray(result.rollbackErrors) && result.rollbackErrors.length
          ? result.rollbackErrors.join('；') : '部分项目未能自动核验还原';
        const movedIds = Array.from(new Set((result.movedOut || []).concat(result.parkedSurplus || []))).map(String);
        if (movedIds.length) {
          const curLines = (result.cart && result.cart.lineItems) || [];
          const pItems = movedIds.map((pidStr) => {
            const orig = originalItems.find((it) => String(it.pid) === String(pidStr));
            let aq = 0;
            for (const l of curLines) if (String(l.productId) === String(pidStr)) aq += Number(l.quantity) || 0;
            return { productId: pidStr, name: orig ? orig.name : '', originalQty: orig ? orig.qty : 0, splitQty: aq };
          });
          await saveParked({ ts: Date.now(), currencyCode: state.currencyCode, cartIdx: orderIdx, items: pItems });
        }
        throw new Error(`该拆分未达预期（${rsn}）且部分回滚未完成：${rbErr}。请点「移回购物车」处理或手动核对购物车。`);
      }
      if (!result || result.ok !== true || !result.cart || !Array.isArray(result.cart.lineItems)) {
        const errs = result && Array.isArray(result.errors) && result.errors.length > 0
          ? result.errors.join('；')
          : '应用结果未通过接口核验';
        throw new Error(`${errs}。未把当前状态标记为已应用，请刷新页面核对购物车后再试。`);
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
  async function refreshCart(force, forceCatalog) {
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
    // 稳定指纹：pid/稳定兜底id + 数量 + 归一化单价(分) + 勾选状态；不含易变文案 name 与格式化行总价
    const sig = items.map((i) => `${i.pid || i.id}:${i.qty}:${Math.round((Number(i.unitPrice) || 0) * 100)}:${i.selected !== false ? 1 : 0}`).join('|');
    if (!force && sig === state.lastScrapeSig && state.optimizer.status !== 'idle') return true;
    const prevSig = state.lastScrapeSig;
    state.lastScrapeSig = sig;
    state.items = items;
    const opt = state.optimizer;

    // 实测中只静默记录商品快照，不整树重绘面板、不因页面自绘误判 dirty（完成后按真实券前指纹比对）
    if (opt.status === 'running') return true;

    if (items.length === 0) {
      opt.status = 'idle';
      opt.error = null;
      opt.progress = { done: 0, total: 0, code: '' };
      opt.baseline = null;
      opt.probes = [];
      opt.initialCart = null;
      opt.plan = null;
      opt.model = null;
      opt.modelScope = null;
      opt.single = null;
      opt.partial = false;
      opt.canceledNote = '';
      opt.testedSig = '';
      opt.dirty = false;
      renderUI();
      return false;
    }

    renderUI();

    // 手动或页面刷新 / 面板打开：只尝试未过期缓存离线回放，绝不自动逐个试码
    const cartChanged = force || prevSig !== sig || !opt.baseline;
    if (cartChanged || !opt.cacheInfo || opt.status === 'idle') {
      await tryOfflineCacheReplay(cartChanged);
    }
    return true;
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
    const src = String(text).replace(/<[^>]+>/g, ' ').replace(/(\d),(\d{3})/g, '$1$2');
    const fxRates = (state.optimizer && state.optimizer.fxRates) || {};
    const localCur = String(state.currencyCode || 'CNY').toUpperCase();
    const curCode = '(?:USD|EUR|GBP|CHF|PLN|CNY|RMB|JPY|KRW|HKD|TWD|SGD|AUD|CAD|NZD|MYR|THB|PHP|VND|INR|AED|SAR|BRL|MXN|RUB|UAH|руб\.?|грн|元|人民币)';
    const re = new RegExp(
      '(?:при\\s+заказе[^0-9]{0,30}?(?:от|с)|от|over|above|满)\\s*'
      + '(?:(US\\$|HK\\$|[$€£¥￥₩₽])|(' + curCode + '))?\\s*'
      + '(\\d[\\d\\s.,]*\\d|\\d)(?:\\s*(' + curCode + '))?',
      'gi'
    );
    let m; const vals = [];
    while ((m = re.exec(src))) {
      const before = src.slice(Math.max(0, m.index - 12), m.index);
      if (/(?:до|under|below|less\s+than|低于|不足|至多)\s*$/i.test(before)) continue;
      const amount = parseNumeric(m[3]);
      if (!Number.isFinite(amount) || amount <= 0) continue;
      let curHint = m[1] || m[2] || m[4] || '';
      if (!curHint) curHint = /满|元|人民币/.test(src) ? localCur : 'USD';
      const min = convertThresholdToLocal(amount, curHint, fxRates);
      vals.push(min != null && min > 0 ? min : null);
    }
    const ok = vals.filter((v) => v != null);
    return ok.length ? ok[0] : null;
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
        const minis = Array.from(card.querySelectorAll('p.mini'))
          .map((m) => (m.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        const note = Array.from(new Set(minis)).join(' | ');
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
      const notes = [];
      for (const t of [prev.note, item.note]) {
        if (t && !notes.some((x) => x === t || x.includes(t))) notes.push(t);
      }
      state.optimizer.catalogMetas[code] = {
        code,
        title: titles.join(' ; ').slice(0, 300),
        desc: descs.join(' ; ').slice(0, 600),
        note: notes.join(' | ').slice(0, 260),
        link: prev.link || item.link || '',
        expiry: prev.expiry || item.expiry || '',
        label: prev.label || item.label || '',
        source: prev.source || item.source || 'catalog',
      };
    }
  }

  // 自动促销/进度条码只随当次 cart 上下文进入候选，不写入全局 catalogMetas，避免污染后续普通购物车候选池。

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
        for (const t of [prev.desc, item.desc, prev.note, item.note]) if (t && !descs.some((x) => x === t || x.includes(t))) descs.push(t);
        prev.desc = descs.join(' ; ').slice(0, 600);
        const notes = [];
        for (const n of [prev.note, item.note]) if (n && !notes.some((x) => x === n || x.includes(n))) notes.push(n);
        prev.note = notes.join(' | ').slice(0, 260);
        if (!prev.title && item.title) prev.title = item.title;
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

  // 中国区预过滤（规则版本 2）：只跳过「明确排除中国」或「具名非中国地区锁定/地区枚举不含中国」的码；
  // 新客、App、满额、限次、品牌、含糊多国/精选国家一律保留送接口实测。
  // 同时支持俄文各格词干（Украины/Великобритании/Франции/Японии/Южной Кореи 等）、裸 «для 国家枚举»、英中地区锁定与 China excluded/Китай除外。
  const REGION_FILTER_RULE_VERSION = 2;
  const CN_REGION_STEM_RE = /(?:кита|china|中国|中国大陆|内地)/iu;
  const EXCLUDE_CN_RE = new RegExp([
    '(?:кроме|не\\s+для|не\\s+работает\\s+(?:в|для)?|исключая|за\\s+пределами)\\s*(?:mainland\\s*)?кита',
    '(?:excluding|except|exclusive\\s+of|not\\s+(?:available|valid|work(?:s)?|eligible)\\s+in)\\s+(?:mainland\\s*)?china',
    'china\\s+excluded',
    '(?:不含|不支持|不可用(?:于)?|不适用于|除外|排除)\\s*(?:中国大陆|中国)',
    '(?:中国大陆|中国)\\s*(?:除外|不含|不支持|不可用|不适用)',
    'кита[а-яё]*\\s*(?:除外|исключ[её]н[аы]?|исключения)',
  ].join('|'), 'iu');
  const NON_CN_REGION_STEMS_RU = [
    'казахстан', 'украин', 'великобритани', 'британи', 'англи', 'франци', 'швейцари', 'польш',
    'япон', 'коре', 'беларус', 'росси', 'саудовск', 'арави', 'оаэ', 'эмират', 'катар', 'бахрейн',
    'кувейт', 'оман', 'йемен', 'марокк', 'кипр', 'иордан', 'алжир', 'египет', 'тунис', 'норвег',
    'герман', 'итали', 'испани', 'европ', 'евросоюз', 'штат', 'америк', 'сша', 'гонконг', 'макао',
    'тайван', 'малайз', 'филиппин', 'сингапур', 'таиланд', 'израил', 'канад', 'австрали', 'зеланди',
    'бразил', 'мексик', 'турци', 'индонези', 'вьетнам', 'аргентин', 'чили', 'колумби', 'перу',
    'австри', 'бельги', 'нидерланд', 'голланди', 'швец', 'дани', 'финлянд', 'ирланди', 'португал',
    'греци', 'венгри', 'румыни', 'серби', 'хорват', 'болгари', 'азербайджан', 'грузи', 'армени',
    'молдов', 'молдав', 'узбекистан', 'кыргызстан', 'киргиз', 'таджикистан', 'туркменистан',
  ];
  const NON_CN_REGION_EN = [
    'us', 'usa', 'u\\.s\\.', 'united states', 'uk', 'u\\.k\\.', 'united kingdom', 'britain',
    'canada', 'australia', 'new zealand', 'singapore', 'malaysia', 'thailand', 'japan', 'korea',
    'south korea', 'europe', 'european union', 'eu', 'germany', 'france', 'italy', 'spain',
    'russia', 'poland', 'switzerland', 'norway', 'sweden', 'netherlands', 'belgium', 'austria',
    'ireland', 'portugal', 'denmark', 'finland', 'greece', 'turkey', 'uae', 'united arab emirates',
    'saudi arabia', 'qatar', 'kuwait', 'oman', 'bahrain', 'israel', 'hong kong', 'taiwan', 'macao',
    'macau', 'india', 'indonesia', 'vietnam', 'philippines', 'brazil', 'mexico',
  ];
  const RU_REGION_STEMS_GROUP = NON_CN_REGION_STEMS_RU.join('|');
  const EN_REGION_CC_GROUP = '(?<![a-z])(?:' + NON_CN_REGION_EN.join('|') + ')(?![a-z])';
  const RU_STEM_ANY_RE = new RegExp('(?:' + RU_REGION_STEMS_GROUP + ')', 'iu');
  const RU_SHORT_RF_ANY_RE = /(?<![а-яё])рф(?![а-яё])/iu;
  const RU_BROAD_RE = /(?:\d{1,3}\s*стран|всех\s+стран|все\s+страны|всему\s+миру|избранн[а-яё]*\s+стран|выбранн[а-яё]*\s+стран|большинств[а-яё]*\s+стран|many\s+countries|most\s+countries|selected\s+countries|worldwide|global)/iu;
  const RU_LOCK_RE = new RegExp([
    '(?:только|лишь|исключительно)\\s+(?:для|в|на|по)\\s+(?:' + RU_REGION_STEMS_GROUP + ')',
    '(?:действует|работает|доступен|доступна|применим)\\s+только\\s+(?:для|в|на)?\\s*(?:' + RU_REGION_STEMS_GROUP + ')',
    '(?:только\\s+(?:для|в)\\s+|действует\\s+только\\s+(?:для|в)?\\s*)рф(?![а-яё])',
  ].join('|'), 'iu');
  const EN_LOCK_RE = new RegExp([
    EN_REGION_CC_GROUP + '\\s+only\\b',
    EN_REGION_CC_GROUP + '\\s+exclusive\\b',
    '(?:only\\s+(?:in|for)|only\\s+available\\s+(?:in|for)|available\\s+only\\s+(?:in|for)|valid\\s+only\\s+(?:in|for)|eligible\\s+only\\s+(?:in|for)|exclusive(?:ly)?\\s+(?:to|for)|restricted\\s+to)\\s+(?:the\\s+)?' + EN_REGION_CC_GROUP,
  ].join('|'), 'i');
  const ZH_LOCK_RE = /(?:仅限|仅限于|只限|只适用于|仅适用于|仅开放给)\s*(?:美国|美区|美国本土|英国|欧洲|欧盟|澳洲|澳大利亚|加拿大|日本|韩国|新加坡|马来西亚|俄罗斯|德国|法国|意大利|西班牙|瑞士|波兰|哈萨克斯坦|乌克兰|以色列|土耳其|印度|巴西|墨西哥)|(?:美国|美区|英国|欧洲|欧盟|澳洲|澳大利亚|加拿大|日本|韩国|新加坡|马来西亚|俄罗斯|德国|法国|意大利|西班牙|瑞士|波兰|以色列|土耳其)(?:地区|区域)?(?:专属|专享|限定)/;

  function hasRuBareRegionList(t) {
    const segments = String(t).split(/[|。;；\n]+/);
    const bareRe = /(?:^|[^а-яёa-z])(не\s+(?:работает\s+)?)?для\s+([^|。;；]{0,180})/iu;
    for (const seg of segments) {
      let m;
      const re = new RegExp(bareRe.source, 'giu');
      while ((m = re.exec(seg))) {
        if (m[1]) continue; // «не работает для Израиля» 是排除第三国而非资格锁定，不误跳
        const clause = m[2] || '';
        if (CN_REGION_STEM_RE.test(clause)) continue; // 枚举含中国 → 保留
        if (RU_BROAD_RE.test(clause)) continue; // «для 34 стран» 含糊多国 → 保留
        if (/нов[а-яё]*\s+клиент/iu.test(clause)) continue; // 新客语境 → 保留
        if (RU_STEM_ANY_RE.test(clause) || RU_SHORT_RF_ANY_RE.test(clause)) return true;
      }
    }
    return false;
  }

  function isRegionRestrictedForCN(cand) {
    const text = [cand && cand.title, cand && cand.desc, cand && cand.note, cand && cand.label].filter(Boolean).join(' ; ');
    if (!text) return false;
    const t = String(text);
    // S1：明确排除中国优先（即使同句写了 worldwide / всех стран 也跳过）
    if (EXCLUDE_CN_RE.test(t)) return true;
    // S2：正面包含中国（如列表含 Китая / 中国大陆也可使用）→ 保留实测
    if (CN_REGION_STEM_RE.test(t)) return false;
    // S4：具名非中国地区锁定先于宽限短语（防「42 стран + 英国枚举」被宽限放过）
    if (RU_LOCK_RE.test(t) || EN_LOCK_RE.test(t) || ZH_LOCK_RE.test(t)) return true;
    if (hasRuBareRegionList(t)) return true;
    // 其余（含糊多国、新客、App、满额、限次、品牌或无地区文案）：送接口实测
    return false;
  }

  // 地区预过滤豁免来源：官方活动页 offers、内置 CN 码、页面 pcode、用户自定义码、当前车原码
  const CN_SCOPE_REGION_EXEMPT_SOURCES = ['custom', 'current', 'builtin', 'offers', 'page'];
  function isCnScopeRegionExemptSource(src) {
    return CN_SCOPE_REGION_EXEMPT_SOURCES.indexOf(String(src || '')) >= 0;
  }
  function cmCandidateRegionExempt(cand) {
    if (!cand || typeof cand !== 'object') return false;
    if (cand.pinned === true || isCnScopeRegionExemptSource(cand.source)) return true;
    return Array.isArray(cand.sources) && cand.sources.some(isCnScopeRegionExemptSource);
  }
  function cmShouldSkipCandidateForCN(cand) {
    return !cmCandidateRegionExempt(cand) && isRegionRestrictedForCN(cand);
  }

  function collectCandidateCodes(extraCarts) {
    const map = new Map();
    const add = (code, meta) => {
      const c = String(code || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{3,20}$/.test(c)) return;
      const src = (meta && meta.source) ? String(meta.source) : '';
      if (!map.has(c)) {
        map.set(c, {
          code: c,
          title: (meta && meta.title) || '',
          desc: (meta && meta.desc) || '',
          note: (meta && meta.note) || '',
          label: (meta && meta.label) || '',
          source: src,
          sources: src ? [src] : [],
          pinned: isCnScopeRegionExemptSource(src),
        });
      } else {
        const cur = map.get(c);
        if (!cur.desc && meta && meta.desc) cur.desc = meta.desc;
        if (!cur.title && meta && meta.title) cur.title = meta.title;
        if (!cur.note && meta && meta.note) cur.note = meta.note;
        if (!cur.label && meta && meta.label) cur.label = meta.label;
        if (src && !cur.sources.includes(src)) cur.sources.push(src);
        if (isCnScopeRegionExemptSource(src)) cur.pinned = true;
      }
    };
    for (const [code, meta] of Object.entries(state.optimizer.catalogMetas || {})) add(code, meta);
    for (const m of collectDomCodes()) add(m.code, m);
    const country = (state.pageCtx && state.pageCtx.country) || '';
    (BUILTIN_CODES[country] || []).forEach((c) => add(c, { source: 'builtin' }));
    (state.customCodes || []).forEach((c) => add(c, { source: 'custom' }));
    for (const cart of extraCarts || []) {
      if (!cart) continue;
      if (cart.promoCode) add(cart.promoCode, { source: 'current' });
      if (cart.autoPromoCode && cart.autoPromoCode.code) {
        add(cart.autoPromoCode.code, { desc: cart.autoPromoCode.message || '', source: 'api' });
      }
      if (cart.promoProgressBar && cart.promoProgressBar.code) {
        const msg = cart.promoProgressBar.tooltip || cart.promoProgressBar.message || '';
        add(cart.promoProgressBar.code, { desc: msg, source: 'api' });
      }
    }
    return Array.from(map.values()).slice(0, 500);
  }

  // ========================================================================
  // 手动触发的持久化实测缓存（cart_maker.probeCache.v3，启动/回放一次性清理旧 v2 键）与可取消状态机
  // ========================================================================
  const PROBE_CACHE_KEY = 'cart_maker.probeCache.v3';
  const LEGACY_PROBE_CACHE_KEY = 'cart_maker.probeCache.v2';
  const LEGACY_CACHE_CLEAN_FLAG = 'cart_maker.probeCache.v2.cleanedForV3';
  const CACHE_SCHEMA_VERSION = 5; // v2.8.4 国区地区口径/候选白名单/partial 语义升级：schema 4 的 50+ 探针旧口径条目不复用
  const DEFAULT_CACHE_TTL_MIN = 45;
  const CACHE_TTL_CHOICES = [15, 30, 45, 60, 120];
  const CACHE_MAX_ENTRIES = 20;
  const CACHE_PER_ENTRY_BYTES = 256 * 1024;
  const CACHE_TOTAL_BYTES = 8 * 1024 * 1024;

  function cmTruncate(s, n) {
    const t = s == null ? '' : String(s);
    return t.length > n ? t.slice(0, n) : t;
  }
  function cmByteSize(v) {
    const txt = JSON.stringify(v);
    try {
      if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(txt).length;
    } catch {}
    return txt.length;
  }
  function cmDjb2(str) {
    let h = 5381;
    const s = String(str == null ? '' : str);
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return ('00000000' + h.toString(16)).slice(-8);
  }
  function cmRound2(x) {
    const n = Number(x);
    if (!Number.isFinite(n)) return 0;
    return Math.round((n + Number.EPSILON) * 100) / 100;
  }
  function cmPruneDiscounts(list) {
    if (!Array.isArray(list)) return [];
    return list.map((d) => ({
      type: d && d.type != null ? Number(d.type) : null,
      amount: d && Number.isFinite(Number(d.amount)) ? Number(d.amount) : 0,
      value: d && d.value != null && Number.isFinite(Number(d.value)) ? Number(d.value) : null,
      valueType: d ? d.valueType : null,
      displayType: cmTruncate(d && d.displayType, 24),
    }));
  }
  function cmNormalizeLineItems(lineItems) {
    const out = [];
    for (const li of lineItems || []) {
      if (!li || li.productId == null) continue;
      const qty = Math.max(0, Math.floor(Number(li.quantity) || 0));
      if (qty <= 0) continue;
      const autoDisc = Array.isArray(li.discounts)
        ? li.discounts.reduce((s, d) => s + (Number(d && d.type) !== 50 ? (Number(d && d.amount) || 0) : 0), 0)
        : 0;
      const listUnit = cmRound2(Number(li.listPrice) || 0);
      const hasCoupon50 = Array.isArray(li.discounts) && li.discounts.some((d) => Number(d.type) === 50);
      // 券 50 会改动接口 adjustedTotal；有券 50 时用券前推算额保证忽略券 50，无券 50 时直接读 adjustedTotal 捕捉真实单价变动
      const baseTotal = hasCoupon50
        ? cmRound2(listUnit * qty - autoDisc)
        : cmRound2(li.adjustedTotal != null && Number.isFinite(Number(li.adjustedTotal)) ? Number(li.adjustedTotal) : (listUnit * qty - autoDisc));
      out.push({
        pid: String(li.productId),
        qty,
        listUnit,
        autoDisc: cmRound2(autoDisc),
        baseTotal,
        selected: li.selected !== false ? 1 : 0,
        brandCode: String(li.brandCode || ''),
        isSpecial: !!(Array.isArray(li.discounts) && li.discounts.some((d) => Number(d.type) === 1)),
      });
    }
    out.sort((a, b) => (a.pid < b.pid ? -1 : a.pid > b.pid ? 1 : 0));
    return out;
  }
  function cmCartFingerprint(lineItems) {
    const norm = cmNormalizeLineItems(lineItems);
    const joined = norm.map((n) => `${n.pid}:${n.qty}:${n.listUnit}:${n.autoDisc}:${n.baseTotal}:${n.selected}:${n.brandCode}:${n.isSpecial ? 1 : 0}`).join('|');
    return cmDjb2(joined);
  }
  function cmCartCountry(cart) {
    return String((cart && cart.country) || (typeof state !== 'undefined' && state.pageCtx && (state.pageCtx.countryCode || state.pageCtx.country)) || '').trim().toUpperCase();
  }
  function cmBuildCacheKey({ scope, country, currencyCode, fingerprint }) {
    return `cmv3:${scope === 'all' ? 'all' : 'cn'}:${String(country || '').trim().toUpperCase()}:${String(currencyCode || '').trim().toUpperCase()}:${String(fingerprint || '')}`;
  }
  function cmTtlMs(ttlMin) {
    const m = CACHE_TTL_CHOICES.includes(Number(ttlMin)) ? Number(ttlMin) : DEFAULT_CACHE_TTL_MIN;
    return m * 60 * 1000;
  }
  function cmProbeFresh(p, now, ttlMs) {
    if (!p || !Number.isFinite(Number(p.probedAt)) || Number(now) - Number(p.probedAt) > ttlMs) return false;
    // 网络超时(0)与限流(429)属于临时失败，下次手动智能匹配应自动重试而非直接复用
    if (Number(p.status) === 0 || Number(p.status) === 429 || Number(p.status) === 503) return false;
    return true;
  }
  function cmEntryFresh(entry, now, ttlMs) {
    return !!entry && Number(entry.schemaVersion) === CACHE_SCHEMA_VERSION
      && Number.isFinite(Number(entry.savedAt)) && Number(now) - Number(entry.savedAt) <= ttlMs;
  }
  function cmPruneBaseCart(cart) {
    if (!cart || typeof cart !== 'object') return null;
    return {
      country: String(cart.country || ''),
      currencyCode: String(cart.currencyCode || ''),
      subTotal: cart.subTotal != null && Number.isFinite(Number(cart.subTotal)) ? Number(cart.subTotal) : null,
      adjustedSubTotal: cart.adjustedSubTotal != null && Number.isFinite(Number(cart.adjustedSubTotal)) ? Number(cart.adjustedSubTotal) : null,
      cartTotal: cart.cartTotal != null && Number.isFinite(Number(cart.cartTotal)) ? Number(cart.cartTotal) : null,
      shippingTotalDecimal: cart.shippingTotalDecimal != null && Number.isFinite(Number(cart.shippingTotalDecimal)) ? Number(cart.shippingTotalDecimal) : null,
      shippingFee: cart.shippingFee != null && Number.isFinite(Number(cart.shippingFee)) ? Number(cart.shippingFee) : null,
      shippingFree: cart.shippingFree === true,
      shippingMethodFree: cart.shippingMethodFree,
      shippingUnavailable: cart.shippingUnavailable === true,
      shippingLimitReasons: cmTruncate(cart.shippingLimitReasons || '', 300),
      shippingAdditionalText: cmTruncate(cart.shippingAdditionalText || '', 300),
      weightKg: cart.weightKg != null && Number.isFinite(Number(cart.weightKg)) ? Number(cart.weightKg) : null,
      freeShippingThreshold: cart.freeShippingThreshold != null && Number.isFinite(Number(cart.freeShippingThreshold)) ? Number(cart.freeShippingThreshold) : null,
      taxFreeThreshold: cart.taxFreeThreshold != null && Number.isFinite(Number(cart.taxFreeThreshold)) ? Number(cart.taxFreeThreshold) : null,
      duty: cart.duty ? { content: String(cart.duty.content || ''), rawAmount: Number(cart.duty.rawAmount) || 0, discountAmount: Number(cart.duty.discountAmount) || 0 } : null,
      promoCode: cart.promoCode ? String(cart.promoCode) : null,
      promoCodeType: cart.promoCodeType != null ? Number(cart.promoCodeType) : null,
      lineItems: (cart.lineItems || []).filter((li) => li && li.productId != null && Number(li.quantity) > 0).map((li) => ({
        productId: li.productId,
        quantity: Math.floor(Number(li.quantity) || 0),
        title: cmTruncate(li.title, 90),
        brandName: cmTruncate(li.brandName, 50),
        brandCode: String(li.brandCode || ''),
        partNumber: cmTruncate(li.partNumber, 40),
        listPrice: Number(li.listPrice) || 0,
        priceRawAmount: li.priceRawAmount != null ? Number(li.priceRawAmount) || 0 : undefined,
        adjustedTotal: Number(li.adjustedTotal) || 0,
        unitWeightKg: li.unitWeightKg != null && Number.isFinite(Number(li.unitWeightKg)) ? Number(li.unitWeightKg) : null,
        qualUnitPrice: li.qualUnitPrice != null && Number.isFinite(Number(li.qualUnitPrice)) ? Number(li.qualUnitPrice) : null,
        selected: li.selected !== false,
        available: li.available !== false,
        qual: li.qual === true,
        discounts: cmPruneDiscounts(li.discounts),
      })),
    };
  }
  function cmPruneProbe(probe) {
    if (!probe || !probe.code) return null;
    const cart = probe.cart || null;
    const od = cart && cart.promoDiscount ? cart.promoDiscount : null;
    const cdList = Array.isArray(cart && cart.cartDiscount) ? cart.cartDiscount : [];
    const code = String(probe.code || '').trim().toUpperCase();
    return {
      code,
      probedAt: Number(probe.probedAt || Date.now()),
      ok: !!probe.ok,
      status: Number(probe.status) || 0,
      title: cmTruncate(probe.title || '', 90),
      brandName: cmTruncate(probe.brandName || '', 50),
      partNumber: cmTruncate(probe.partNumber || '', 40),
      reason: cmTruncate(probe.reason || '', 120),
      applied: probe.applied
        ? {
            code: String(probe.applied.code || code),
            validApplied: !!probe.applied.validApplied,
            rawAmount: Number(probe.applied.rawAmount) || 0,
            invalidMessage: cmTruncate(probe.applied.invalidMessage || '', 160),
            message: cmTruncate(probe.applied.message || '', 160),
          }
        : null,
      cart: cart
        ? {
            subTotal: cart.subTotal != null && Number.isFinite(Number(cart.subTotal)) ? Number(cart.subTotal) : null,
            adjustedSubTotal: cart.adjustedSubTotal != null && Number.isFinite(Number(cart.adjustedSubTotal)) ? Number(cart.adjustedSubTotal) : null,
            shippingTotalDecimal: cart.shippingTotalDecimal != null && Number.isFinite(Number(cart.shippingTotalDecimal)) ? Number(cart.shippingTotalDecimal) : null,
            shippingFee: cart.shippingFee != null && Number.isFinite(Number(cart.shippingFee)) ? Number(cart.shippingFee) : null,
            shippingFree: cart.shippingFree === true,
            shippingMethodFree: cart.shippingMethodFree,
            shippingUnavailable: cart.shippingUnavailable === true,
            shippingLimitReasons: cmTruncate(cart.shippingLimitReasons || '', 300),
            shippingAdditionalText: cmTruncate(cart.shippingAdditionalText || '', 300),
            weightKg: cart.weightKg != null && Number.isFinite(Number(cart.weightKg)) ? Number(cart.weightKg) : null,
            freeShippingThreshold: cart.freeShippingThreshold != null && Number.isFinite(Number(cart.freeShippingThreshold)) ? Number(cart.freeShippingThreshold) : null,
            taxFreeThreshold: cart.taxFreeThreshold != null && Number.isFinite(Number(cart.taxFreeThreshold)) ? Number(cart.taxFreeThreshold) : null,
            duty: cart.duty ? { content: String(cart.duty.content || ''), rawAmount: Number(cart.duty.rawAmount) || 0, discountAmount: Number(cart.duty.discountAmount) || 0 } : null,
            currencyCode: String(cart.currencyCode || ''),
            country: String(cart.country || ''),
            promoCode: cart.promoCode ? String(cart.promoCode).trim().toUpperCase() : null,
            invalidPromoCodeMessage: cmTruncate(cart.invalidPromoCodeMessage || '', 160),
            promoDiscount: od
              ? {
                  couponCode: od.couponCode ? String(od.couponCode).trim().toUpperCase() : null,
                  couponCodeType: od.couponCodeType != null ? Number(od.couponCodeType) : null,
                  validApplied: !!od.validApplied,
                  rawAmount: Number(od.rawAmount) || 0,
                  message: cmTruncate(od.message || '', 160),
                  discountMessage: cmTruncate(od.discountMessage || '', 160),
                  discountText: cmTruncate(od.discountText || '', 120),
                  tooltipTexts: cmTruncate(od.tooltipTexts || '', 300),
                  eligibleSubtotal: od.eligibleSubtotal != null && Number.isFinite(Number(od.eligibleSubtotal)) ? Number(od.eligibleSubtotal) : null,
                  reasonKeys: cmTruncate(od.reasonKeys || '', 120),
                }
              : null,
            cartDiscount: cdList.map((cd) => ({
              discountType: cd && cd.discountType != null ? Number(cd.discountType) : null,
              discountValue: cd && Number.isFinite(Number(cd.discountValue)) ? Number(cd.discountValue) : null,
              discountValueType: cd ? cd.discountValueType : null,
              discountMessage: cmTruncate(cd && cd.discountMessage, 120),
              eligibleMessage: cmTruncate(cd && cd.eligibleMessage, 120),
              appliedToProductsCount: cd && Number(cd.appliedToProductsCount) ? Number(cd.appliedToProductsCount) : 0,
            })),
            autoPromoCode: cart.autoPromoCode
              ? { code: String(cart.autoPromoCode.code || ''), message: cmTruncate(cart.autoPromoCode.message || '', 160) }
              : null,
            promoProgressBar: cart.promoProgressBar
              ? {
                  code: String(cart.promoProgressBar.code || ''),
                  message: cmTruncate(cart.promoProgressBar.message || '', 160),
                  tooltip: cmTruncate(cart.promoProgressBar.tooltip || '', 160),
                }
              : null,
            // 必须保留探针 lineItems（含 discounts 与 adjustedTotal），buildModelFromProbes 依赖它们算 eligible/基数
            lineItems: Array.isArray(cart.lineItems)
              ? cart.lineItems.map((li) => ({
                  productId: li.productId,
                  quantity: Number(li.quantity) || 0,
                  title: cmTruncate(li.title || '', 90),
                  brandName: cmTruncate(li.brandName || '', 50),
                  partNumber: cmTruncate(li.partNumber || '', 40),
                  listPrice: Number(li.listPrice) || 0,
                  adjustedTotal: Number(li.adjustedTotal) || 0,
                  unitWeightKg: li.unitWeightKg != null && Number.isFinite(Number(li.unitWeightKg)) ? Number(li.unitWeightKg) : null,
                  qualUnitPrice: li.qualUnitPrice != null && Number.isFinite(Number(li.qualUnitPrice)) ? Number(li.qualUnitPrice) : null,
                  brandCode: String(li.brandCode || ''),
                  selected: li.selected !== false,
                  available: li.available !== false,
                  qual: li.qual === true,
                  discounts: cmPruneDiscounts(li.discounts),
                }))
              : [],
          }
        : null,
    };
  }
  function cmSelectCandidates(allCandidates, scope, country, isRestricted) {
    const candidates = [];
    const skipped = [];
    const restrict = typeof isRestricted === 'function' ? isRestricted : () => false;
    const applyCNFilter = String(country || '').toUpperCase() === 'CN';
    for (const cand of allCandidates || []) {
      const code = String((cand && cand.code) || cand || '').trim().toUpperCase();
      if (!code) continue;
      if (applyCNFilter && scope !== 'all' && !cmCandidateRegionExempt(cand) && restrict(cand)) {
        skipped.push(code);
        continue;
      }
      candidates.push({ ...(typeof cand === 'object' && cand ? cand : {}), code });
    }
    return { candidates, skipped };
  }
  function cmDiffProbes(entry, candidateCodes, now, ttlMs) {
    const reuse = [];
    const missing = [];
    const expired = [];
    const probes = (entry && entry.probes) || {};
    for (const raw of candidateCodes || []) {
      const code = String(raw || '').trim().toUpperCase();
      if (!code) continue;
      const p = probes[code];
      if (!p) missing.push(code);
      else if (cmProbeFresh(p, now, ttlMs)) reuse.push(code);
      else expired.push(code);
    }
    const wantSet = new Set((candidateCodes || []).map((x) => String(x || '').trim().toUpperCase()).filter(Boolean));
    const extra = Object.keys(probes).filter((k) => !wantSet.has(String(k).trim().toUpperCase()));
    return { reuse, missing, expired, extra };
  }
  function cmMatchesBaseline(entry, current) {
    if (!entry || !current) return false;
    if (String(entry.country || '').toUpperCase() !== cmCartCountry(current)) return false;
    const curCur = String(current.currencyCode || (typeof state !== 'undefined' && state.currencyCode) || '').toUpperCase();
    if (String(entry.currencyCode || '').toUpperCase() !== curCur) return false;
    return cmCartFingerprint(current.lineItems) === entry.fingerprint;
  }
  function cmPruneCatalog({ candidates, skippedCodes, fullCatalogCount, catalogSources }) {
    return {
      codes: (candidates || []).map((c) => String((c && c.code) || c || '').trim().toUpperCase()).filter(Boolean),
      skippedCodes: (skippedCodes || []).map((c) => String((c && c.code) || c || '').trim().toUpperCase()).filter(Boolean),
      fullCatalogCount: Number(fullCatalogCount) || 0,
      catalogSources: catalogSources || { offers: 0, beeherb: 0, bundled: false },
    };
  }
  function cmBuildEntry({ scope, country, currencyCode, currencySymbol, baseCart, catalog, probes, originalCode, now, metas, fxRates, partial, canceledNote }) {
    const fingerprint = cmCartFingerprint(baseCart && baseCart.lineItems);
    const prunedProbes = {};
    for (const p of probes || []) {
      const pp = cmPruneProbe(p);
      if (pp) prunedProbes[pp.code] = pp;
    }
    const cleanMetas = {};
    for (const code of Object.keys(prunedProbes)) {
      const m = (metas && metas[code]) || {};
      cleanMetas[code] = {
        title: cmTruncate(m.title || '', 160),
        desc: cmTruncate(m.desc || '', 200),
        note: cmTruncate(m.note || '', 160),
        label: cmTruncate(m.label || '', 120),
      };
    }
    return {
      schemaVersion: CACHE_SCHEMA_VERSION,
      savedAt: Number(now || Date.now()),
      scope: scope === 'all' ? 'all' : 'cn',
      country: String(country || ''),
      currencyCode: String(currencyCode || ''),
      currencySymbol: String(currencySymbol || ''),
      fingerprint,
      originalCode: originalCode ? String(originalCode).trim().toUpperCase() : null,
      partial: !!partial,
      canceledNote: partial ? cmTruncate(canceledNote || '', 260) : '',
      regionRuleVersion: REGION_FILTER_RULE_VERSION,
      baseCart: cmPruneBaseCart(baseCart),
      catalog: cmPruneCatalog(catalog || {}),
      probes: prunedProbes,
      metas: cleanMetas,
      fxRates: Object.assign({}, fxRates || {}),
    };
  }
  function cmEvictLru(entries, now, opts = {}) {
    const maxEntries = opts.maxEntries || CACHE_MAX_ENTRIES;
    const totalBudget = opts.totalBudget || CACHE_TOTAL_BYTES;
    const map = new Map(Object.entries(entries || {}).filter(([, v]) => v && typeof v === 'object'));
    const byAge = [...map.entries()].sort((a, b) => Number(a[1].savedAt || 0) - Number(b[1].savedAt || 0));
    while (map.size > maxEntries && byAge.length) {
      const oldest = byAge.shift();
      map.delete(oldest[0]);
    }
    const sizes = new Map();
    let total = 0;
    for (const [k, v] of map) { const s = cmByteSize(v); sizes.set(k, s); total += s; }
    while (total > totalBudget && map.size > 1) {
      const oldest = [...map.entries()].sort((a, b) => Number(a[1].savedAt || 0) - Number(b[1].savedAt || 0))[0];
      if (!oldest) break;
      total -= sizes.get(oldest[0]) || 0;
      map.delete(oldest[0]);
    }
    const out = {};
    for (const [k, v] of map) out[k] = v;
    return out;
  }

  let legacyCacheCleanPromise = null;
  function cleanupLegacyProbeCache() {
    if (legacyCacheCleanPromise) return legacyCacheCleanPromise;
    legacyCacheCleanPromise = (async () => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return false;
        const got = await chrome.storage.local.get([LEGACY_PROBE_CACHE_KEY, LEGACY_CACHE_CLEAN_FLAG]);
        if (got && got[LEGACY_CACHE_CLEAN_FLAG]) return false;
        const ops = {};
        ops[LEGACY_CACHE_CLEAN_FLAG] = true;
        await chrome.storage.local.set(ops);
        await chrome.storage.local.remove(LEGACY_PROBE_CACHE_KEY);
        return true;
      } catch { return false; }
    })();
    return legacyCacheCleanPromise;
  }
  async function loadProbeCacheStore() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return {};
      await cleanupLegacyProbeCache();
      const got = await chrome.storage.local.get(PROBE_CACHE_KEY);
      const raw = got && got[PROBE_CACHE_KEY];
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        if (raw.entries && typeof raw.entries === 'object') return raw.entries;
        return raw;
      }
    } catch {}
    return {};
  }
  async function saveProbeCacheStore(entries) {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return false;
      await chrome.storage.local.set({ [PROBE_CACHE_KEY]: entries });
      return true;
    } catch (err) {
      try { console.warn('[cart_maker] 缓存写入失败', err); } catch {}
      return false;
    }
  }
  async function persistProbeCacheEntry(cacheKey, entry) {
    if (!cacheKey || !entry) return false;
    let pruned = entry;
    if (cmByteSize(pruned) > CACHE_PER_ENTRY_BYTES) {
      // 超单条预算时截断更激进的文案重试一次；仍超则放弃写入该条
      pruned = JSON.parse(JSON.stringify(entry));
      for (const p of Object.values(pruned.probes || {})) {
        if (p.cart) {
          if (p.cart.invalidPromoCodeMessage) p.cart.invalidPromoCodeMessage = cmTruncate(p.cart.invalidPromoCodeMessage, 60);
          if (p.cart.promoDiscount && p.cart.promoDiscount.tooltipTexts) p.cart.promoDiscount.tooltipTexts = cmTruncate(p.cart.promoDiscount.tooltipTexts, 80);
        }
      }
      if (cmByteSize(pruned) > CACHE_PER_ENTRY_BYTES) return false;
    }
    const store = await loadProbeCacheStore();
    store[cacheKey] = pruned;
    const next = cmEvictLru(store, Date.now());
    return saveProbeCacheStore(next);
  }

  class ProbeAbortError extends Error {
    constructor(msg) {
      super(msg || 'cancelled');
      this.name = 'AbortError';
      this.aborted = true;
    }
  }
  function isProbeAbortErr(err) {
    return !!(err && (err.aborted === true || err.name === 'AbortError'));
  }
  function sleepAbortable(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(new ProbeAbortError()); return; }
      let timer = null;
      const cleanup = () => { if (timer) clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
      const onAbort = () => { cleanup(); reject(new ProbeAbortError()); };
      timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(0, Number(ms) || 0));
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function currentOptScope() {
    const opt = state.optimizer;
    return opt.scope === 'all' || (opt.scope !== 'cn' && opt.testAllCodes) ? 'all' : 'cn';
  }

  function cmUniqueCodes(list) {
    const out = [];
    const seen = new Set();
    for (const raw of list || []) {
      const c = String(raw || '').trim().toUpperCase();
      if (!c || seen.has(c)) continue;
      seen.add(c);
      out.push(c);
    }
    return out;
  }

  function restoreCachedEntryToOptimizer(entry, meta = {}) {
    const opt = state.optimizer;
    const scope = entry.scope === 'all' ? 'all' : 'cn';
    // 目标候选白名单：优先用调用方当前实时计算的候选码，否则用缓存记录的该范围候选目录
    const baseCodes = (entry.catalog && Array.isArray(entry.catalog.codes) && entry.catalog.codes.length)
      ? entry.catalog.codes
      : Object.keys(entry.probes || {});
    const targetCodes = cmUniqueCodes(Array.isArray(meta.candidateCodes) && meta.candidateCodes.length ? meta.candidateCodes : baseCodes);
    const targetSet = new Set(targetCodes);
    const prunedByCode = {};
    for (const [k, p] of Object.entries(entry.probes || {})) {
      if (!p || typeof p !== 'object') continue;
      const code = String(p.code || k).trim().toUpperCase();
      if (targetSet.has(code)) prunedByCode[code] = p;
    }
    opt.baseline = entry.baseCart;
    opt.initialCart = opt.initialCart || entry.baseCart;
    opt.originalCode = originalCodeOverride(meta.originalCode, entry.originalCode);
    opt.probes = targetCodes.map((c) => prunedByCode[c]).filter(Boolean);
    opt.codes = targetCodes.slice();
    opt.skippedCodes = Array.isArray(meta.skippedCodes)
      ? cmUniqueCodes(meta.skippedCodes)
      : cmUniqueCodes((entry.catalog && entry.catalog.skippedCodes) || []);
    const hasFullMeta = meta.fullCatalogCount != null && Number.isFinite(Number(meta.fullCatalogCount));
    opt.fullCatalogCount = hasFullMeta
      ? Number(meta.fullCatalogCount)
      : (entry.catalog && Number(entry.catalog.fullCatalogCount) ? Number(entry.catalog.fullCatalogCount) : opt.codes.length + opt.skippedCodes.length);
    opt.catalogSources = (meta.catalogSources || (entry.catalog && entry.catalog.catalogSources)) || opt.catalogSources;
    opt.fxRates = Object.assign({}, opt.fxRates || {}, entry.fxRates || {});
    const candidateMetas = meta.candidateMetas && typeof meta.candidateMetas === 'object' ? meta.candidateMetas : {};
    opt.catalogMetas = Object.assign({}, opt.catalogMetas || {}, candidateMetas, entry.metas || {});
    opt.probedAt = entry.savedAt;
    // 按「目标候选是否全部有实测探针」判定完整性（自愈合：补测齐全后旧 partial 标记自动消失）
    const missingTargetCount = targetCodes.filter((c) => !prunedByCode[c]).length;
    const isPartial = !!entry.partial || missingTargetCount > 0;
    opt.partial = isPartial;
    opt.dirty = isPartial;
    opt.modelScope = scope;
    opt.canceledNote = isPartial
      ? (entry.canceledNote || meta.canceledNote || `部分结果：当前仅覆盖 ${targetCodes.length - missingTargetCount}/${targetCodes.length} 个当前范围候选码。可点「智能匹配」补测缺失候选码后再应用方案。`)
      : '';
    opt.cacheInfo = {
      hit: true,
      offline: !!meta.offline,
      scope: entry.scope,
      savedAt: entry.savedAt,
      ageMin: Math.max(0, Math.round((Date.now() - entry.savedAt) / 60000)),
      probeCount: opt.probes.length,
      targetCount: targetCodes.length,
      partial: isPartial,
      partialReuse: Number(meta.reusedCount) || 0,
      ttlMin: CACHE_TTL_CHOICES.includes(Number(opt.cacheTtlMin)) ? Number(opt.cacheTtlMin) : DEFAULT_CACHE_TTL_MIN,
    };
    opt.testedSig = state.lastScrapeSig;
    opt.error = null;
    return recomputeOptimization().then(() => {
      opt.modelScope = scope;
      opt.status = opt.error ? 'error' : (opt.plan ? 'done' : 'idle');
      return opt.plan;
    });
  }
  function originalCodeOverride(metaVal, entryVal) {
    if (metaVal !== undefined) return metaVal || null;
    return entryVal ? String(entryVal).trim().toUpperCase() : null;
  }

  let offlineReplaySeq = 0;
  async function tryOfflineCacheReplay(forceCheck = false) {
    const opt = state.optimizer;
    try { await cleanupLegacyProbeCache(); } catch {}
    if (opt.status === 'running') return false;
    const scope = currentOptScope();
    const ttlMin = CACHE_TTL_CHOICES.includes(Number(opt.cacheTtlMin)) ? Number(opt.cacheTtlMin) : DEFAULT_CACHE_TTL_MIN;
    opt.cacheTtlMin = ttlMin;
    const seq = ++offlineReplaySeq;
    let cartResp = null;
    try { cartResp = await requestMain('getCartState', {}); } catch {}
    if (seq !== offlineReplaySeq || opt.status === 'running' || !state.mounted) return false;
    const curCart = cartResp && cartResp.ok && cartResp.cart ? cartResp.cart : null;
    if (!curCart || !curCart.lineItems || !curCart.lineItems.length) {
      opt.cacheInfo = { hit: false, reason: 'cart-unavailable', scope };
      return false;
    }
    const now = Date.now();
    const ttlMs = cmTtlMs(ttlMin);
    const fingerprint = cmCartFingerprint(curCart.lineItems);
    const key = cmBuildCacheKey({ scope, country: cmCartCountry(curCart), currencyCode: curCart.currencyCode || state.currencyCode, fingerprint });
    const store = await loadProbeCacheStore();
    if (seq !== offlineReplaySeq || opt.status === 'running' || !state.mounted) return false;
    opt.lastOfflineKey = key;
    const entry = store[key];
    const fresh = cmEntryFresh(entry, now, ttlMs)
      && String(entry.scope || scope) === scope
      && Object.keys(entry.probes || {}).length > 0
      && cmMatchesBaseline(entry, curCart);
    if (!fresh) {
      const prevModelScope = opt.modelScope || (opt.cacheInfo && opt.cacheInfo.scope) || null;
      opt.cacheInfo = { hit: false, scope, checkedAt: now, ttlMin, hasEntry: !!entry };
      if (prevModelScope && prevModelScope !== scope) {
        // 新范围无新鲜缓存：不混显上一范围的探针/模型/方案
        opt.model = null;
        opt.plan = null;
        opt.single = null;
        opt.modelScope = null;
        opt.probes = [];
        opt.baseline = null;
        opt.codes = [];
        opt.dirty = false;
        opt.partial = false;
        opt.canceledNote = '';
      } else if (opt.baseline && opt.probes.length) {
        opt.dirty = cmCartFingerprint(opt.baseline.lineItems) !== fingerprint;
      } else {
        opt.status = 'idle';
        opt.plan = null;
        opt.model = null;
      }
      if (state.mounted) renderUI();
      return false;
    }
    // 保留当前购物车页面显示签名，不触发任何试码/改码/拆车
    opt.initialCart = opt.initialCart || curCart;
    await restoreCachedEntryToOptimizer(entry, { offline: true });
    opt.cacheInfo.offline = true;
    opt.lastScrapeAtCache = state.lastScrapeSig;
    if (state.mounted) renderUI();
    return true;
  }

  function applyScopeSelection(nextScope) {
    const opt = state.optimizer;
    if (opt.status === 'running') return Promise.resolve(false);
    const scope = nextScope === 'all' ? 'all' : 'cn';
    const prevScope = currentOptScope();
    opt.scope = scope;
    opt.testAllCodes = scope === 'all';
    if (prevScope !== scope || (opt.modelScope && opt.modelScope !== scope)) {
      // 先同步隔离旧范围结果，再异步尝试新范围缓存回放
      opt.model = null;
      opt.plan = null;
      opt.single = null;
      opt.modelScope = null;
      opt.probes = [];
      opt.baseline = null;
      opt.codes = [];
      opt.skippedCodes = [];
      opt.dirty = false;
      opt.partial = false;
      opt.canceledNote = '';
      opt.cacheInfo = { hit: false, scope, checkedAt: Date.now(), hasEntry: false };
    }
    opt.notice = `已切换实测范围为「${scope === 'all' ? '全区全部' : '中国区相关'}」（不会自动实测）；正在尝试回放该范围的未过期缓存…`;
    return tryOfflineCacheReplay(true).catch(() => false).then(() => {
      if (state.mounted) renderUI();
      return currentOptScope() === scope;
    });
  }

  function cancelProbeRun() {
    const opt = state.optimizer;
    if (opt.status !== 'running') return false;
    opt.cancelRequested = true;
    opt.progressText = '正在取消实测并恢复原优惠码…';
    opt.progress = { done: opt.progress ? opt.progress.done : 0, total: opt.progress ? opt.progress.total : 0, code: '正在取消实测并恢复原优惠码…' };
    if (opt.abortController) {
      try { opt.abortController.abort(); } catch {}
    }
    if (state.mounted) renderOptimizerProgress(true);
    return true;
  }

  async function runOptimizer(forceOrOptions, forceCatalogArg) {
    const opt = state.optimizer;
    if (opt.status === 'running') {
      // 运行中不排队、不自动重跑；如需停止请先点「取消实测」
      return opt.runningPromise || Promise.resolve(false);
    }
    if (state.restoring || (state.applying && state.applying.status === 'pending')) return false;

    const runOpts = (forceOrOptions && typeof forceOrOptions === 'object')
      ? forceOrOptions
      : { forceProbe: !!forceOrOptions, forceCatalog: !!forceCatalogArg };
    const scope = runOpts.scope === 'all' || runOpts.scope === 'cn' ? runOpts.scope : currentOptScope();
    const forceProbe = !!runOpts.forceProbe;
    const forceCatalog = runOpts.forceCatalog != null ? !!runOpts.forceCatalog : false;
    opt.scope = scope;
    opt.testAllCodes = scope === 'all';
    opt.cacheTtlMin = CACHE_TTL_CHOICES.includes(Number(runOpts.ttlMin))
      ? Number(runOpts.ttlMin)
      : (CACHE_TTL_CHOICES.includes(Number(opt.cacheTtlMin)) ? Number(opt.cacheTtlMin) : DEFAULT_CACHE_TTL_MIN);
    const ttlMin = opt.cacheTtlMin;
    const ttlMs = cmTtlMs(ttlMin);

    const runId = ++opt.runId;
    offlineReplaySeq += 1; // 使任何进行中的离线缓存回放失效，避免覆盖本轮结果
    const ac = new AbortController();
    opt.abortController = ac;
    opt.cancelRequested = false;
    opt.notice = '';
    opt.status = 'running';
    opt.error = null;
    opt.partial = false;
    opt.canceledNote = '';
    opt.progress = { done: 0, total: 0, code: forceProbe ? '准备强制重测…' : '准备智能匹配…' };
    renderUI();

    let originalCode = null;
    let originalCodeType = null;
    let needsRestore = false;
    let restoredOriginalCode = false;
    let completed = false;
    let canceled = false;
    let offlineShortcutDone = false;
    let markerLastAt = 0;
    let baseCart = null;
    const probesByCode = {};
    let reuseCount = 0;
    let selectedCandidates = [];
    let skippedCodes = [];
    let fullCatalogCount = 0;
    let candidateCodes = [];
    let candidateMetas = {};
    const buildCandidateMetas = (list) => {
      const out = {};
      for (const cand of list || []) {
        const m = (state.optimizer.catalogMetas && state.optimizer.catalogMetas[cand.code]) || {};
        out[cand.code] = {
          title: cand.title || m.title || '',
          desc: cand.desc || m.desc || '',
          note: cand.note || m.note || '',
          label: cand.label || m.label || '',
        };
      }
      return out;
    };
    const sig = state.lastScrapeSig;

    opt.restoreFailed = false;
    const heartbeatMarker = () => {
      if (!needsRestore) return;
      const now = Date.now();
      if (now - markerLastAt < 2000) return;
      markerLastAt = now;
      writePendingMarker(originalCode, PAGE_OWNER, originalCodeType);
    };
    const restoreOriginalCode = async () => {
      if (restoredOriginalCode || !needsRestore) return true;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = originalCode
            ? await requestMain('applyCoupon', originalCodeType != null ? { code: originalCode, codeType: originalCodeType } : { code: originalCode })
            : await requestMain('removeCoupon', {});
          const okRestore = r && r.ok && (!originalCode || (r.applied && r.applied.validApplied === true
            && String(r.applied.code || '').trim().toUpperCase() === originalCode));
          if (okRestore) {
            restoredOriginalCode = true;
            await clearPendingMarker(PAGE_OWNER);
            return true;
          }
        } catch {}
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
      }
      try { await requestMain('removeCoupon', {}); } catch {}
      opt.restoreFailed = true;
      schedulePendingRecovery(PENDING_STALE_MS + 1000);
      return false;
    };

    const job = (async () => {
      try {
        const ready = await waitMainWorldReady();
        if (ac.signal.aborted) throw new ProbeAbortError();
        if (!ready) throw new Error('页面脚本尚未就绪，请刷新 iHerb 购物车页面后重试。');

        // 1) 优惠码目录（只抓网页/接口目录，不发 applyCoupon 试码请求）
        opt.progress = { done: 0, total: 0, code: '正在获取优惠码候选列表（不试码）…' };
        renderOptimizerProgress();
        let catalog = null;
        try { catalog = await fetchPromoCatalog(forceCatalog); } catch {}
        if (catalog) rememberCatalogCodes(catalog.codes);
        if (ac.signal.aborted) throw new ProbeAbortError();

        const initResp = await requestMain('getCartState', {});
        const initialCart = initResp && initResp.cart ? initResp.cart : null;
        const iOd = initialCart && initialCart.promoDiscount ? initialCart.promoDiscount : null;
        const iActType = initialCart && initialCart.appliedCouponCodeType != null
          ? Number(initialCart.appliedCouponCodeType)
          : (initialCart && initialCart.promoCodeType != null ? Number(initialCart.promoCodeType) : null);
        const hasRealOrigCode = !!(initialCart && initialCart.promoCode && iActType !== 3
          && ((iOd && iOd.validApplied) || iActType === 1 || iActType === 2));
        originalCode = hasRealOrigCode ? String(initialCart.promoCode).trim().toUpperCase() : null;
        originalCodeType = originalCode
          ? (initialCart.promoCodeType != null ? Number(initialCart.promoCodeType)
            : (iOd && iOd.couponCodeType != null ? Number(iOd.couponCodeType) : (iActType === 2 ? 2 : 1)))
          : null;
        const allCandidates = collectCandidateCodes([initialCart]);
        for (const cc of state.customCodes || []) {
          if (!allCandidates.some((c) => c.code === cc)) allCandidates.push({ code: cc, title: '', desc: '', label: cc, source: 'custom', pinned: true });
        }
        const country = String((initialCart && initialCart.country) || (state.pageCtx && state.pageCtx.country) || '').toUpperCase();
        const scoped = cmSelectCandidates(allCandidates, scope, country, (c) => isRegionRestrictedForCN(c));
        let candidates = scoped.candidates;
        skippedCodes = scoped.skipped.slice();
        fullCatalogCount = allCandidates.length;
        candidateCodes = candidates.map((c) => c.code);
        candidateMetas = buildCandidateMetas(candidates);

        // 全缓存新鲜快捷路径：在 pendingMarker 恢复与 removeCoupon 之前检查；命中则 0 次改码请求、不写 marker 直接本地重算
        if (!forceProbe && initialCart && Array.isArray(initialCart.lineItems) && initialCart.lineItems.length) {
          const curFp = cmCartFingerprint(initialCart.lineItems);
          const preKey = cmBuildCacheKey({ scope, country: cmCartCountry(initialCart), currencyCode: initialCart.currencyCode || state.currencyCode, fingerprint: curFp });
          const preStore = await loadProbeCacheStore();
          const preEntry = preStore[preKey];
          if (preEntry && cmEntryFresh(preEntry, Date.now(), ttlMs) && cmMatchesBaseline(preEntry, initialCart) && Object.keys(preEntry.probes || {}).length > 0) {
            const preDiff = cmDiffProbes(preEntry, candidates.map((c) => c.code), Date.now(), ttlMs);
            if (preDiff.missing.length === 0 && preDiff.expired.length === 0) {
              if (ac.signal.aborted) throw new ProbeAbortError();
              opt.cacheKey = preKey;
              opt.initialCart = initialCart;
              opt.originalCode = originalCode || preEntry.originalCode || null;
              await restoreCachedEntryToOptimizer(preEntry, {
                offline: true,
                reusedCount: preDiff.reuse.length,
                candidateCodes,
                skippedCodes,
                fullCatalogCount,
                candidateMetas,
                originalCode: originalCode || preEntry.originalCode || null,
              });
              opt.cacheInfo.reuseCount = opt.probes.length;
              opt.notice = `命中未过期缓存：复用 ${opt.probes.length} 个当前范围候选码，未发起任何试码请求。`;
              offlineShortcutDone = true;
              completed = true;
              return completed;
            }
          }
        }

        // 以下路径确实需要改码试测：先检查并恢复遗留 pendingMarker（防多标签页并发/崩溃残留）
        const pendingMarker = await readPendingMarker();
        if (pendingMarker) {
          const age = Date.now() - Number(pendingMarker.updatedAt);
          if (pendingMarker.owner !== PAGE_OWNER && age < PENDING_STALE_MS) {
            throw new Error('检测到另一个标签页正在检测优惠码（或上次检测刚异常中断），请稍候几秒后再试；原优惠码会自动恢复。');
          }
          const okRecover = await recoverPendingMarker(pendingMarker);
          if (!okRecover) throw new Error('上次优惠码检测异常中断且暂时无法自动恢复原优惠码，请刷新页面后重试。');
        }
        if (ac.signal.aborted) throw new ProbeAbortError();

        // 2) 清除当前码以获取无码基准价格（仅限用户显式点击启动的本流程）
        needsRestore = true;
        markerLastAt = Date.now();
        await writePendingMarker(originalCode, PAGE_OWNER, originalCodeType);
        if (ac.signal.aborted) throw new ProbeAbortError();
        const baseResp = await requestMain('removeCoupon', {});
        baseCart = baseResp && baseResp.cart ? baseResp.cart : null;
        if (!baseCart) {
          const s = await requestMain('getCartState', {});
          baseCart = s && s.cart ? s.cart : null;
        }
        if (ac.signal.aborted) throw new ProbeAbortError();
        if (!baseCart) throw new Error('无法读取购物车当前状态，请刷新 iHerb 页面后重试。');
        if (originalCode && baseCart.promoCode && String(baseCart.promoCode).trim().toUpperCase() === originalCode && baseCart.promoDiscount && baseCart.promoDiscount.validApplied) {
          throw new Error('无法清除当前优惠码以获取无码基准价格，请稍后重试。');
        }

        for (const cand of collectCandidateCodes([baseCart])) {
          if (candidates.some((c) => c.code === cand.code) || skippedCodes.includes(cand.code)) continue;
          if (country === 'CN' && scope !== 'all' && cmShouldSkipCandidateForCN(cand)) {
            skippedCodes.push(cand.code);
          } else {
            candidates.push(cand);
          }
        }
        selectedCandidates = candidates;
        candidateCodes = candidates.map((c) => c.code);
        candidateMetas = buildCandidateMetas(candidates);
        fullCatalogCount = candidates.length + skippedCodes.length;
        opt.fullCatalogCount = fullCatalogCount;
        opt.skippedCodes = skippedCodes;

        opt.baseline = baseCart;
        opt.initialCart = initialCart || baseCart;
        opt.originalCode = originalCode;
        opt.testedSig = sig;

        // 3) 查本地持久缓存，按 TTL 复用新鲜探针，只对缺失/过期差集实测
        const fingerprint = cmCartFingerprint(baseCart.lineItems);
        const cacheKey = cmBuildCacheKey({ scope, country: cmCartCountry(baseCart), currencyCode: baseCart.currencyCode || state.currencyCode, fingerprint });
        opt.cacheKey = cacheKey;
        const store = await loadProbeCacheStore();
        const cachedEntry = store[cacheKey];
        const now = Date.now();
        const diff = (!forceProbe && cachedEntry && cmMatchesBaseline(cachedEntry, baseCart))
          ? cmDiffProbes(cachedEntry, candidateCodes, now, ttlMs)
          : { reuse: [], missing: candidateCodes.slice(), expired: [] };
        reuseCount = diff.reuse.length;
        if (!forceProbe && cachedEntry) {
          for (const c of diff.reuse) probesByCode[c] = cachedEntry.probes[c];
        }
        opt.probes = Object.values(probesByCode);
        const toProbeCodes = [...diff.missing, ...diff.expired];
        opt.progress = {
          done: 0,
          total: toProbeCodes.length,
          code: toProbeCodes.length === 0
            ? `命中未过期缓存（复用 ${reuseCount} 码），正在计算方案…`
            : `缓存复用 ${reuseCount} 码，待实测 ${toProbeCodes.length} 码…`,
        };
        renderOptimizerProgress();

        // 4) 逐码实测差集，支持随时取消（取消立即中止等待并进入恢复原码流程）
        for (let i = 0; i < toProbeCodes.length; i++) {
          if (ac.signal.aborted) throw new ProbeAbortError();
          heartbeatMarker();
          const code = toProbeCodes[i];
          opt.progress = { done: i, total: toProbeCodes.length, code: `实测中（复用缓存 ${reuseCount} 码）` };
          opt.progress.code = toProbeCodes.length > 0 ? `${code}（${i + 1}/${toProbeCodes.length}，缓存已复用 ${reuseCount}）` : code;
          renderOptimizerProgress();
          let r = null;
          try {
            r = await requestMain('applyCoupon', { code });
          } catch (e) {
            r = { ok: false, status: 0, reason: String((e && e.message) || e), applied: null, cart: null };
          }
          if (ac.signal.aborted) {
            // 本次请求已发出：先记录结果以便部分方案更完整，然后立刻退出
            if (r && r.cart) {
              probesByCode[code] = {
                code, ok: !!(r && r.ok), status: r ? r.status : 0, reason: r ? r.reason || '' : '',
                applied: r ? r.applied || null : null, cart: r.cart, probedAt: Date.now(),
              };
            }
            throw new ProbeAbortError();
          }
          probesByCode[code] = {
            code,
            ok: !!(r && r.ok),
            status: r ? r.status : 0,
            reason: r ? r.reason || '' : '',
            applied: r ? r.applied || null : null,
            cart: r ? r.cart || null : null,
            probedAt: Date.now(),
          };
          const pList = Object.values(probesByCode);
          calibrateFxFromProbe(probesByCode[code], candidates);
          opt.probes = pList;
          opt.progress = { done: i + 1, total: toProbeCodes.length, code: `${code} · 缓存复用 ${reuseCount} / 新测 ${i + 1}（共需 ${toProbeCodes.length}）` };
          renderOptimizerProgress();
          await sleepAbortable(PROBE_GAP_MS, ac.signal);
        }

        // 4b) 仅对本轮新测且遇到限流/网络异常的码做最多两轮冷却补测（复用缓存码不重测）
        const collectRetryCodes = () => Object.values(probesByCode)
          .filter((p) => !p.ok && (p.status === 0 || p.status === 429 || p.status === 503) && !reuseSetHas(diff.reuse, p.code))
          .map((p) => p.code);
        for (let round = 0; round < 2; round++) {
          const retryCodes = collectRetryCodes();
          if (!retryCodes.length) break;
          opt.progress = { done: 0, total: retryCodes.length, code: round === 0 ? '部分接口限流，稍后自动补测…' : '再次补测未完成优惠码…' };
          renderOptimizerProgress();
          await sleepAbortable(round === 0 ? 2500 : 4500, ac.signal);
          for (let k = 0; k < retryCodes.length; k++) {
            if (ac.signal.aborted) throw new ProbeAbortError();
            heartbeatMarker();
            const code = retryCodes[k];
            opt.progress = { done: k, total: retryCodes.length, code: `补测 ${code}` };
            renderOptimizerProgress();
            let r = null;
            try { r = await requestMain('applyCoupon', { code }); } catch (e) { r = { ok: false, status: 0, reason: String((e && e.message) || e), applied: null, cart: null }; }
            probesByCode[code] = {
              code, ok: !!(r && r.ok), status: r ? r.status : 0, reason: r ? r.reason || '' : '',
              applied: r ? r.applied || null : null, cart: r ? r.cart || null : null, probedAt: Date.now(),
            };
            opt.probes = Object.values(probesByCode);
            await sleepAbortable(round === 0 ? 1200 : 1800, ac.signal);
          }
        }

        completed = true;
        opt.progress = { done: toProbeCodes.length, total: toProbeCodes.length, code: '正在计算最优拆单与优惠码方案…' };
        renderOptimizerProgress();
      } catch (err) {
        if (isProbeAbortErr(err) || ac.signal.aborted) {
          canceled = true;
        } else {
          opt.error = err instanceof Error ? err.message : String(err);
        }
      }
    })();

    opt.runningPromise = job;
    try {
      await job;
    } finally {
      const stillOwner = opt.abortController === ac;
      if (offlineShortcutDone) {
        if (needsRestore) { try { await restoreOriginalCode(); } catch {} }
        if (!stillOwner) return false;
        opt.abortController = null;
        if (opt.runningPromise === job) opt.runningPromise = null;
        opt.status = opt.error ? 'error' : (opt.plan ? 'done' : 'idle');
        if (state.mounted) renderUI();
        return !!opt.plan;
      }
      // 不论完成、取消还是异常，统一在这里恢复一次原优惠码（恢复过程本身不可被中止）
      if (needsRestore) {
        try { await restoreOriginalCode(); } catch {}
      }
      // 若已被新一轮运行接管（abortController 已换人），旧 job 不得覆盖其 probes/baseline/status/缓存
      if (!stillOwner) return false;
      opt.abortController = null;
      if (opt.runningPromise === job) opt.runningPromise = null;
      const isCanceledRun = !!(opt.cancelRequested || canceled);
      if (isCanceledRun) {
        opt.partial = true;
        opt.canceledNote = `已取消实测并已恢复购物车的原优惠码；本次已测结果已写入缓存，点击「智能匹配」可基于缓存继续出方案。`;
      } else if (opt.error && !opt.probes.length) {
        opt.status = 'error';
        if (state.mounted) renderUI();
        return false;
      }

      opt.probes = Object.values(probesByCode);
      opt.baseline = baseCart || opt.baseline;

      // 写入持久缓存（部分取消时也保存已实测的探针供下次复用）
      try {
        if (opt.baseline && opt.probes.length > 0 && Object.keys(probesByCode).length > 0) {
          const fingerprint = cmCartFingerprint(opt.baseline.lineItems);
          const cacheKey = opt.cacheKey || cmBuildCacheKey({ scope, country: opt.baseline.country || '', currencyCode: opt.baseline.currencyCode || state.currencyCode, fingerprint });
          const completeCoverage = candidateCodes.length > 0
            && candidateCodes.every((code) => Object.prototype.hasOwnProperty.call(probesByCode, code));
          const entry = cmBuildEntry({
            scope,
            country: cmCartCountry(opt.baseline),
            currencyCode: opt.baseline.currencyCode || state.currencyCode,
            currencySymbol: state.currencySymbol,
            baseCart: opt.baseline,
            catalog: {
              candidates: selectedCandidates.length ? selectedCandidates : opt.probes.map((p) => ({ code: p.code })),
              skippedCodes,
              fullCatalogCount,
              catalogSources: opt.catalogSources,
            },
            probes: opt.probes,
            originalCode,
            now: Date.now(),
            metas: Object.assign({}, candidateMetas, opt.catalogMetas || {}),
            fxRates: opt.fxRates || {},
            partial: !completeCoverage,
            canceledNote: !completeCoverage ? (opt.canceledNote || '部分结果：本次实测未覆盖全部当前范围候选码。') : '',
          });
          await persistProbeCacheEntry(cacheKey, entry);
          opt.cacheInfo = {
            hit: true,
            offline: false,
            scope,
            savedAt: entry.savedAt,
            probeCount: opt.probes.length,
            reuseCount,
            ttlMin,
          };
        }
      } catch (cacheErr) {
        try { console.warn('[cart_maker] 缓存保存跳过', cacheErr); } catch {}
      }

      if (isCanceledRun) {
        // 取消路径：部分 probes 已替换 opt.probes，旧 plan/model 必须标过期禁用应用，避免部分探针配旧方案混用
        opt.dirty = true;
        opt.status = opt.error && !opt.plan ? 'error' : 'done';
        if (state.mounted) renderUI();
        return true;
      }

      if (opt.baseline && opt.probes.length) {
        try {
          await recomputeOptimization();
          opt.modelScope = scope;
          const missingAfter = candidateCodes.filter((code) => !opt.probes.some((p) => p.code === code));
          if (!missingAfter.length && !opt.cancelRequested) {
            opt.partial = false;
            opt.canceledNote = '';
            opt.dirty = false;
          }
        } catch {}
      }
      opt.status = opt.error && !opt.plan ? 'error' : (opt.plan ? 'done' : 'idle');
      if (state.mounted) renderUI();
    }
    return completed;
  }

  function reuseSetHas(list, code) {
    return Array.isArray(list) && list.includes(code);
  }


  let progressPaintTimer = null;
  let lastProgressPaintAt = 0;
  function paintProgressDom() {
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
      if (bar && opt.progress && opt.progress.total > 0) {
        bar.style.width = `${Math.round((opt.progress.done / opt.progress.total) * 100)}%`;
      }
    } catch {}
  }
  function renderOptimizerProgress(immediate) {
    if (!state.mounted || !state.rootEl) return;
    if (immediate === true) {
      if (progressPaintTimer) { clearTimeout(progressPaintTimer); progressPaintTimer = null; }
      lastProgressPaintAt = Date.now();
      paintProgressDom();
      return;
    }
    const now = Date.now();
    const gap = now - lastProgressPaintAt;
    if (gap >= 60) {
      if (progressPaintTimer) { clearTimeout(progressPaintTimer); progressPaintTimer = null; }
      lastProgressPaintAt = now;
      paintProgressDom();
      return;
    }
    if (!progressPaintTimer) {
      progressPaintTimer = setTimeout(() => {
        progressPaintTimer = null;
        lastProgressPaintAt = Date.now();
        paintProgressDom();
      }, Math.max(16, 65 - gap));
    }
  }

  async function recomputeOptimization() {
    const opt = state.optimizer;
    const baseCart = opt.baseline;
    if (!baseCart) return null;
    const seq = ++recomputeOptimizationSeq;
    try {
      const model = buildModelFromProbes(baseCart, opt.probes, state.settings);
      let plan = null;
      let source = 'js-engine';
      try {
        plan = await optimizePartitionWithCore(model);
        if (plan) source = 'wasm-core';
      } catch {}
      if (seq !== recomputeOptimizationSeq) return opt.plan;
      if (!plan) {
        plan = optimizePartition(model);
        source = 'js-engine';
      }
      if (seq !== recomputeOptimizationSeq) return opt.plan;
      if (plan && typeof plan === 'object') plan.solverSource = source;
      // 序号守卫通过后一次性提交，避免旧序号 model 覆盖新序号 plan 造成混搭
      opt.model = model;
      opt.solverSource = source;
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
    const segments = clean.split(/[|;；，\n]+|(?<=\d),(?=\s)|(?<!\d),(?!\d)/);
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
    // 同段内按文案出现顺序一一配对（多档「满A享x%，满B享y%」不能按距离最近邻交叉错配）
    const segIdxs = Array.from(new Set(pctEntries.map((p) => p.segIdx))).sort((a, b) => a - b);
    for (const si of segIdxs) {
      const ps = pctEntries.filter((p) => p.segIdx === si).sort((a, b) => a.pos - b.pos);
      const ts = thEntries.filter((t) => t.segIdx === si).sort((a, b) => a.pos - b.pos);
      const n = Math.min(ps.length, ts.length);
      for (let i = 0; i < n; i++) {
        ps[i].used = true;
        ts[i].used = true;
        pairs.push({ pct: ps[i].pct, th: ts[i] });
      }
    }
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

  // 从接口购物车透传的配送说明与超限原因解析单包承运重量/金额上限（优先接口超限原文，回退配送方式说明）
  function parseShippingLimits(baseCart) {
    const reasons = String((baseCart && baseCart.shippingLimitReasons) || '');
    const extra = String((baseCart && baseCart.shippingAdditionalText) || '');
    const all = (reasons + ' ' + extra).trim();
    let maxKg = 0;
    const mKgExact = reasons.match(/([\d.]+)\s*(?:公斤|千克|kg)(?![a-z])[^。；|]{0,8}上限/i) || reasons.match(/超过[^。；|]*?([\d.]+)\s*(?:公斤|千克|kg)(?![a-z])/i);
    if (mKgExact) maxKg = parseFloat(mKgExact[1]);
    if (!(maxKg > 0)) {
      const mKg = all.match(/([\d.]+)\s*(?:公斤|千克)/) || all.match(/([\d.]+)\s*kg(?![a-z])/i);
      if (mKg) maxKg = parseFloat(mKg[1]);
    }
    if (!(maxKg > 0)) {
      const mLb = all.match(/([\d.]+)\s*(?:磅|lb)(?![a-z])/i);
      if (mLb) maxKg = Math.round((parseFloat(mLb[1]) / 2.20462262) * 100) / 100;
    }
    let maxAmt = 0;
    const mAmtExact = reasons.match(/金额限制\s*[¥￥]?\s*([\d,.]+)/) || reasons.match(/(?:金额|总额)限制[^¥￥\d]{0,8}[¥￥]\s*([\d,.]+)/);
    if (mAmtExact) maxAmt = parseFloat(mAmtExact[1].replace(/,/g, ''));
    if (!(maxAmt > 0)) {
      const mAmt = extra.match(/不超过\s*[¥￥]\s*([\d,.]+)/);
      if (mAmt) maxAmt = parseFloat(mAmt[1].replace(/,/g, ''));
    }
    return {
      shipMaxWeightKg: maxKg > 0 && Number.isFinite(maxKg) ? maxKg : 0,
      shipMaxAmount: maxAmt > 0 && Number.isFinite(maxAmt) ? maxAmt : 0,
    };
  }

  function buildModelFromProbes(baseCart, probes, settings) {
    const isCN = baseCart.country === 'CN' || String(baseCart.currencyCode || '').toUpperCase() === 'CNY';
    const domById = new Map();
    for (const it of state.items || []) if (it.pid) domById.set(String(it.pid), it);

    const items = [];
    for (const li of baseCart.lineItems || []) {
      const pid = li.productId != null ? String(li.productId) : null;
      const qty = Math.max(0, Math.floor(Number(li.quantity) || 0));
      // 未勾选行（v2 显式 selected:false）与确认不可用行不参与方案；v3 无 selected 键按默认勾选处理
      if (!pid || qty <= 0 || li.selected === false || li.available === false) continue;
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
        // 活动免邮参与标记只来自显式 qual=true，绝不按 CGN/DRB 品牌名推断
        qual: li.qual === true,
        qualUnitPrice: li.qualUnitPrice != null && Number.isFinite(Number(li.qualUnitPrice)) ? Number(li.qualUnitPrice) : null,
        unitWeightKg: li.unitWeightKg != null && Number.isFinite(Number(li.unitWeightKg)) && Number(li.unitWeightKg) > 0 ? Number(li.unitWeightKg) : 0,
      });
    }
    // 品牌活动免邮默认 0（关闭）：仅显式设置时开启，不再对 CN 默认 140
    const brandPromoMin = settings.brandPromoManual === false
      ? 0
      : (settings.brandPromoMin != null ? Math.max(0, Number(settings.brandPromoMin) || 0) : 0);
    // 免邮门槛优先级：用户手动设置 > 接口实测 freeShippingThreshold > 本地默认/设置值
    const apiFreeMin = Number(baseCart.freeShippingThreshold);
    const freeShippingMin = settings.freeShippingManual === true
      ? Math.max(0, Number(settings.freeShippingMin) || 0)
      : (Number.isFinite(apiFreeMin) && apiFreeMin > 0
        ? apiFreeMin
        : Math.max(0, Number(settings.freeShippingMin != null ? settings.freeShippingMin : (isCN ? 288 : 65)) || 0));
    const freeShippingSource = settings.freeShippingManual === true
      ? 'manual'
      : (Number.isFinite(apiFreeMin) && apiFreeMin > 0 ? 'api-observed' : 'settings');
    // 非免邮运费：手动设置优先；否则用当前车/探针实测非免邮运费（shippingTotalDecimal/shippingFee）保守校准
    const shipObs = [];
    const collectShipObs = (c) => {
      if (!c || typeof c !== 'object' || c.shippingUnavailable === true) return;
      const sd = Number(c.shippingTotalDecimal != null ? c.shippingTotalDecimal : c.shippingFee);
      const isFree = c.shippingFree === true || c.shippingMethodFree === true;
      if (!isFree && Number.isFinite(sd) && sd > 0) shipObs.push(sd);
    };
    collectShipObs(baseCart);
    for (const pr of probes || []) collectShipObs(pr && pr.cart);
    const observedShip = shipObs.length ? Math.max(...shipObs) : null;
    const shippingFee = settings.shippingFeeManual === true
      ? Math.max(0, Number(settings.shippingFee) || 0)
      : (observedShip != null ? observedShip : Math.max(0, Number(settings.shippingFee != null ? settings.shippingFee : 20) || 0));
    const apiTaxFreeMin = Number(baseCart.taxFreeThreshold);
    const useApiTaxFree = Number.isFinite(apiTaxFreeMin) && apiTaxFreeMin > 0 && settings.taxFreeManual !== true;
    const baselineDutyRaw = Number(baseCart.duty && baseCart.duty.rawAmount) || 0;
    const shipLimits = parseShippingLimits(baseCart);
    const model = {
      items,
      shipMaxWeightKg: shipLimits.shipMaxWeightKg,
      shipMaxAmount: shipLimits.shipMaxAmount,
      isCN,
      currencyCode: baseCart.currencyCode || state.currencyCode,
      taxRate: CN_VAT_RATE,
      taxFreeMax: useApiTaxFree ? apiTaxFreeMin : Math.max(0, Number(settings.taxFreeMax) || 0),
      taxFreeSource: useApiTaxFree ? 'api-observed' : 'settings',
      baselineTaxed: baselineDutyRaw > 0,
      baselineDutyRaw,
      baselineDutyContent: (baseCart.duty && baseCart.duty.content) || '',
      freeShippingMin,
      freeShippingSource,
      shippingFee,
      shippingFeeSource: settings.shippingFeeManual === true ? 'manual' : (observedShip != null ? 'api-observed' : 'settings'),
      observedBaselineShipping: baseCart.shippingTotalDecimal != null ? Number(baseCart.shippingTotalDecimal) : null,
      brandPromoMin: brandPromoMin,
      profiles: [],
      invalid: [],
      conditionals: [],
    };

    const fxRates = state.optimizer.fxRates || {};
    const codeMeta = (code) => (state.optimizer.catalogMetas && state.optimizer.catalogMetas[code]) || {};
    const baseListSubtotal = Number(baseCart.subTotal) || 0;
    const baseAdjByPid = new Map();
    for (const li of baseCart.lineItems || []) {
      if (li && li.productId != null) baseAdjByPid.set(String(li.productId), Number(li.adjustedTotal) || 0);
    }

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
        od && od.discountMessage,
        od && od.message,
        od && od.tooltipTexts,
        probe.applied && probe.applied.message,
        probe.applied && probe.applied.invalidMessage,
        cd0 && cd0.eligibleMessage,
        cd0 && cd0.discountMessage,
        autoPromoForCode && autoPromoForCode.message,
        progressForCode && progressForCode.message,
        progressForCode && progressForCode.tooltip,
      ].filter(Boolean).join(' ｜ ');

      // 1) 分档：说明文字（如 “25% на заказы от $60 | 15% ... от $40”）
      let tiers = parseTiersFromText(metaText, fxRates);
      let unknownTierThreshold = !!tiers.unknownThreshold;

      // 2) API 提示里的本地货币门槛（最准确）
      const isOdApplied = od && od.validApplied === true;
      const shortfallMsg = (cart && cart.invalidPromoCodeMessage)
        || (!isOdApplied && od && (od.discountMessage || od.message))
        || (probe.applied && probe.applied.invalidMessage)
        || (probe.applied && probe.applied.validApplied !== true ? probe.applied.message : '')
        || '';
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
      const textMinTierRaw = tiers.length ? Math.min(...tiers.map((t) => Number(t.min)).filter(Number.isFinite)) : null;
    tiers = normalizeTiers(tiers);

      const validApplied = !!(probe.ok && probe.applied && probe.applied.validApplied && cart && !codeMismatch);
      if (validApplied) {
        const cartLines = new Map();
        for (const li of cart.lineItems || []) {
          if (li.productId != null) cartLines.set(String(li.productId), li);
        }
        const anchorUnit = new Array(items.length).fill(0);
        const eligible = new Array(items.length).fill(false);
        let lineGainSum = 0;
        let appliedPct = null;
        let hasNonPctType50 = false;
        for (let idx = 0; idx < items.length; idx++) {
          const it = items[idx];
          const li = cartLines.get(it.pid);
          let unit = it.baseUnit;
          if (li && Number(li.quantity) > 0 && Number.isFinite(Number(li.adjustedTotal))) {
            const afterAdj = Number(li.adjustedTotal);
            const baseAdjRaw = baseAdjByPid.get(it.pid);
            const baseLineAmt = baseAdjRaw != null && Number.isFinite(baseAdjRaw) && baseAdjRaw > 0
              ? baseAdjRaw : lineBaseTotal(it, it.qty);
            const scaleQ = it.qty > 0 ? Number(li.quantity) / it.qty : 1;
            const scaledBase = moneyRound(baseLineAmt * scaleQ);
            const deltaLine = moneyRound(Math.max(0, scaledBase - afterAdj));
            // 关键修复：只把「相对无码基线真实降价」的行标为券适用；纯特价换贴成 type 50 但行价未降的行 eligible=false
            if (deltaLine > 0.01) {
              eligible[idx] = true;
              lineGainSum = moneyRound(lineGainSum + deltaLine);
              unit = Math.min(it.baseUnit, afterAdj / Number(li.quantity));
            }
            for (const d of li.discounts || []) {
              if (Number(d.type) !== 50) continue;
              if (d.valueType != null && Number(d.valueType) !== 0) {
                if (deltaLine > 0.01) hasNonPctType50 = true;
              } else if (Number(d.valueType) === 0 && Number(d.value) > 0 && deltaLine > 0.01) {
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
        // 真实收益核验：商品增量减免 或 实际运费减少 > 0，才承认该券在当前车产生了真实优惠（不信虚高的 od.rawAmount）
        const shipBaseAmt = baseCart.shippingTotalDecimal != null ? Number(baseCart.shippingTotalDecimal) : null;
        const shipProbeAmt = cart.shippingTotalDecimal != null ? Number(cart.shippingTotalDecimal) : null;
        const shipDelta = (!baseCart.shippingUnavailable && !cart.shippingUnavailable && Number.isFinite(shipBaseAmt) && Number.isFinite(shipProbeAmt))
          ? moneyRound(Math.max(0, shipBaseAmt - shipProbeAmt)) : 0;
        const codeFreeShip = cart.shippingFree === true && cart.shippingMethodFree !== false && cart.shippingUnavailable !== true
          && (shipProbeAmt == null || shipProbeAmt === 0) && baseCart.shippingFree !== true;
        const hasRealBenefit = lineGainSum > 0.01 || shipDelta > 0.01 || codeFreeShip;
        if (!hasRealBenefit) {
          model.invalid.push({
            code,
            reason: '接口虽显示已生效，但商品与运费相对无券基线均未减少（只是原有特价被计入券面金额），无实际新增优惠',
            threshold: tiers.length ? tiers[0].min : 0,
            pct: appliedPctNumber,
            tiers: [],
            meta,
          });
          continue;
        }
        // 纯运费减免型券（商品无一降价、但触发整单免邮）：仅对含 eligible 或达到保守门槛的订单给免邮，不伪造商品折扣
        const pureShipOnly = !eligible.some(Boolean) && codeFreeShip;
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

        // 固定额建模：优先取优惠码对象固定面值，其次实测行 type=50 减免，最后实测减免额；绝不用 unitPrice 线性外推拆分
        let type50Sum = 0;
        for (const li of (cart.lineItems || [])) {
          for (const d of (li.discounts || [])) if (Number(d.type) === 50) type50Sum += Number(d.amount) || 0;
        }
        let fixedOffVal = 0;
        let capAmountVal = 0;
        let capModeOk = false;
        const minTierForNonRate = (() => {
          const matchTier = tiers.find((t) => t.pct === appliedPctNumber);
          if (matchTier) return matchTier.min;
          if (tiers.length) {
            const finiteMins = tiers.map((t) => Number(t.min)).filter(Number.isFinite);
            if (finiteMins.length) return Math.min(...finiteMins);
          }
          const metaTh = parseThresholdText(metaText);
          if (metaTh != null && metaTh > 0) return moneyRound(metaTh);
          if (Number.isFinite(textMinTierRaw) && textMinTierRaw > 0) return moneyRound(textMinTierRaw);
          // 门槛完全未知时回退到「实测证明可用的券前小计」而非 0：整单照常可用，小拆单绝不外推立减
          return probeListSubtotal > 0 ? moneyRound(probeListSubtotal) : 0;
        })();

        if (pureShipOnly) {
          // 纯免邮券：固定减免 0、按基线价计价，并附带实测验证过的 codeFreeShip=true 与保守门槛
          const shipMinT = minTierForNonRate > 0 ? minTierForNonRate : (probeListSubtotal > 0 ? moneyRound(probeListSubtotal) : 0);
          tiers = [{ min: shipMinT, pct: null }];
          fixedOffVal = 0;
          capAmountVal = 0;
          capModeOk = false;
          discountBase = 'base';
          for (let idx = 0; idx < items.length; idx++) anchorUnit[idx] = items[idx].baseUnit;
        } else if (usePctModel) {
          if (unknownTierThreshold) {
            // 说明里的门槛币种无法换算：保守地只保留以实测购物车原价为门槛的当前档位
            tiers = [{ min: probeListSubtotal > 0 ? moneyRound(probeListSubtotal) : 0, pct: appliedPctNumber }];
          } else {
            const S = probeListSubtotal > 0 ? moneyRound(probeListSubtotal) : 0;
            const noMinWording = /无门槛|无最低消费|no\s*minimum/i.test(metaText);
            const samePctMins = tiers
              .filter((t) => t.pct != null && Math.abs(Number(t.pct) - appliedPctNumber) <= 0.01 && Number.isFinite(Number(t.min)) && Number(t.min) > 0 && Number(t.min) <= S + 0.01)
              .map((t) => Number(t.min));
            const curMin = noMinWording ? 0 : (samePctMins.length ? moneyRound(Math.min(...samePctMins)) : S);
            const cleanTiers = [{ min: curMin, pct: appliedPctNumber }];
            for (const t of tiers) {
              if (t.pct == null || !Number.isFinite(Number(t.min))) continue;
              const mn = Number(t.min), pcv = Number(t.pct);
              // 保留明确配对且有正门槛的更低档（如满 268 享 15%），或实测车之上的更高档（如满 402.67 享 25%）
              if (mn < curMin - 0.01 && mn > 0 && pcv < appliedPctNumber - 0.01) cleanTiers.push({ min: mn, pct: pcv });
              else if (mn > S + 0.01 && pcv > appliedPctNumber + 0.01) cleanTiers.push({ min: mn, pct: pcv });
            }
            tiers = normalizeTiers(cleanTiers);
          }
        } else if (capWording && appliedPctNumber && appliedPctNumber > 0 && !hasNonPctType50) {
          // 封顶百分比码：用保守 capAmount（实测本车减免额作为每单封顶额，模型折扣永不高于真实值）+ 实测百分比走 rateModel
          const measDisc = lineGainSum > 0 ? lineGainSum : (type50Sum || 0);
          const capVal = moneyRound(measDisc);
          const capMin = Number.isFinite(textMinTierRaw) ? moneyRound(textMinTierRaw) : 0;
          const capTiers = [{ min: capMin, pct: appliedPctNumber }];
          if (capVal > 0) {
            const candProf = {
              code,
              rateModel: true,
              discountBase: 'list',
              tiers: capTiers,
              appliedPct: appliedPctNumber,
              eligible,
              unitPrice: anchorUnit,
              threshold: capMin,
              fixedOff: 0,
              capAmount: capVal,
            };
            try {
              const curCode = String(state.currencyCode || model.currencyCode || '').toUpperCase();
              const decCap = ZERO_DECIMAL_CURRENCIES.has(curCode) ? 0 : 2;
              const solverCap = SOLVER_ENGINE.createSolver({ ...model, profiles: [candProf] }, { decimals: decCap, brandCodes: Array.from(CN_BRAND_PROMO_BRANDS) });
              const evCap = solverCap.evaluateOrderCore(items.map((it) => it.qty), [candProf]);
              const actualGrossCap = Number(cart.adjustedSubTotal);
              const zeroDecCap = ZERO_DECIMAL_CURRENCIES.has(state.currencyCode) ? 1 : 0;
              const tolCap = Math.max(0.06, 0.012 * Math.max(1, items.length), zeroDecCap);
              if (evCap && evCap.feasible !== false && Number.isFinite(actualGrossCap) && Math.abs(evCap.gross - actualGrossCap) <= tolCap) {
                capModeOk = true;
                capAmountVal = capVal;
                tiers = capTiers.map((t) => ({ ...t }));
                discountBase = 'list';
              }
            } catch {}
          }
          if (!capModeOk) {
            // 封顶模型未能在整单口径自洽验证：退回非百分比保守模型（不做 rateModel 伪线性外推）
            tiers = [{ min: minTierForNonRate, pct: null }];
            const cv = Number(cd0 && cd0.discountValue);
            fixedOffVal = cv > 0 && Number(cd0.discountValueType) !== 0 ? cv : (type50Sum > 0 ? type50Sum : 0);
          }
        } else {
          // 固定金额 / 非百分比模型：记录 fixedOff 与真实文本门槛，避免拆小单把折扣按单价无限放大
          tiers = [{ min: minTierForNonRate, pct: null }];
          const cv = Number(cd0 && cd0.discountValue);
          let fv = cv > 0 && Number(cd0.discountValueType) !== 0 ? cv : 0;
          if (!(fv > 0)) fv = lineGainSum > 0 ? lineGainSum : (type50Sum > 0 ? type50Sum : 0);
          if (lineGainSum > 0 && fv > lineGainSum) fv = lineGainSum;
          fixedOffVal = fv > 0 ? moneyRound(fv) : 0;
        }

        const totalBase = items.reduce((t, it) => t + lineBaseTotal(it, it.qty), 0);
        const totalWith = items.reduce((t, it, idx) => t + moneyRound(anchorUnit[idx] * it.qty), 0);
        model.profiles.push({
          code,
          rateModel: !pureShipOnly && (usePctModel || capModeOk),
          discountBase,
          tiers,
          appliedPct: appliedPctNumber,
          eligible,
          unitPrice: anchorUnit,
          threshold: tiers.length ? Math.min(...tiers.map((t) => Number(t.min) || 0)) : 0,
          fixedOff: (pureShipOnly || usePctModel || capModeOk) ? 0 : fixedOffVal,
          capAmount: capModeOk ? capAmountVal : 0,
          codeFreeShip: !!codeFreeShip,
          pct: appliedPctNumber,
          firstOrderOnly: parseFirstOrderOnly(metaText),
          maxUses: parseMaxUsesFromText(metaText),
          totalDiscount: moneyRound(lineGainSum),
          totalBase: moneyRound(totalBase),
          totalWith: moneyRound(totalWith),
          netDiscount: moneyRound(totalBase - totalWith),
          summary: (od && (od.discountMessage || od.message)) ? String(od.discountMessage || od.message).replace(/<[^>]+>/g, '') : '',
          meta,
        });
      } else {
        let reason = '';
        if (probe.applied && probe.applied.invalidMessage) reason = String(probe.applied.invalidMessage).replace(/<[^>]+>/g, '');
        else if (codeMismatch) reason = `接口返回的已应用优惠码为 ${primaryAppliedCode}，与检测码 ${codeNorm} 不一致`;
        else if (probe.applied && probe.applied.validApplied && !(Number(probe.applied.rawAmount) > 0)) reason = '当前购物车没有可优惠的商品';
        else if (od && od.message) reason = String(od.message).replace(/<[^>]+>/g, '');
        else if (cart && cart.invalidPromoCodeMessage) reason = String(cart.invalidPromoCodeMessage).replace(/<[^>]+>/g, '');
        else if (!probe.ok && (probe.status === 0 || probe.status === 429 || probe.status === 503)) reason = '接口限流或网络异常，未完成检测（点“重新优化”可重试）';
        else if (!probe.ok && probe.reason) reason = String(probe.reason).replace(/<[^>]+>/g, '');
        else if (cd0 && cd0.eligibleMessage) reason = String(cd0.eligibleMessage).replace(/<[^>]+>/g, '');
        else if (probe.ok) reason = '当前购物车不可用';
        else reason = '无效的优惠码';
        const pctVal = parsePercentText(messages)
          || (cd0 && Number(cd0.discountValueType) === 0 && Number(cd0.discountValue) > 0 ? Number(cd0.discountValue) : null)
          || parsePercentText(reason);
        // 严格规则：只有接口实测 validApplied=true 且实减 > 0 且码名一致的券才进入 model.profiles。
        // 实测失败的券（品牌/商品不适用、地区或设备限制、门槛未满足）一律归入 model.invalid：
        // 1) iHerb 对失败券常在 cartDiscount 附带通用 eligibleMessage「您尚未满足促销条件」，不能据此当作仅差门槛；
        // 2) 门槛按子订单小计判定，当前完整购物车实测未过门槛时，拆单只会减小每单小计，子单绝不可能过门槛；
        // 3) 未通过实测的券真实适用品牌/商品范围未知，绝不能把全部非特价商品标为 eligible 按面值百分比外推。
        // model.conditionals 仅保留纯门槛短差元数据供调试参考，绝不放进 model.profiles 参与求解或标绿。
        model.invalid.push({ code, reason: reason.slice(0, 86), threshold: tiers.length ? tiers[0].min : 0, pct: pctVal, tiers, meta });
        const reasonPlain = String(reason || '');
        const isThresholdShortfallOnly = /(?:加入|再买|还差|只差)\s*(?:US\$|HK\$|USD|CNY|RMB|[$¥￥€£])?\s*\d/i.test(reasonPlain)
          || /(?:满|最低消费|minimum)\s*\d|(?:orders?\s+over|order\s+of)\s*\d/i.test(reasonPlain);
        if (isThresholdShortfallOnly && tiers.length > 0) {
          model.conditionals.push({ code, threshold: tiers[0].min, pct: pctVal, tiers, reason: reasonPlain.slice(0, 86) });
        }
      }
    }
    // 保守交叉校验：若接口实测当前车（基线）未免邮（实收运费 > 0），而模型因品牌活动规则把整单判成品牌免邮，
    // 说明品牌活动假设与该真实车冲突——强制关闭本次品牌活动免邮并计入真实观测运费，绝不虚报运费减免。
    model.brandPromoSuppressed = false;
    if (model.brandPromoMin > 0 && items.length > 0 && baseCart.shippingFree !== true && Number(baseCart.shippingTotalDecimal) > 0) {
      try {
        const fullEv = evaluateOrder(items.map((it) => it.qty), model, []);
        if (fullEv && fullEv.shipBasis === 'brand') {
          model.brandPromoMin = 0;
          model.brandPromoSuppressed = true;
          model.shippingFee = Number(baseCart.shippingTotalDecimal);
          model.shippingFeeSource = 'api-observed';
        }
      } catch {}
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
    const lineList = moneyRound(basePrice * k);
    const disc = moneyRound(lineList * pct / 100);
    // iHerb 逐行取更优价：券后行价绝不高于无券基线行价（券折扣弱于现有特价时不抬价）
    return moneyRound(Math.min(lineBaseTotal(it, k), moneyRound(lineList - disc)));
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
    //  2) 活动免邮（默认关闭 brandPromoMin=0）：订单含显式确认参与活动的非特价商品（qual=true），且这些确认参与商品券前小计之和 ≥ 活动门槛。
    //  两者都以优惠码前的券前金额计算；非参与商品不计入活动门槛小计；特价商品（折扣类型 1）不计入活动小计、也不能触发。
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

  // ========================================================================
  // 确定性求解内核（与 optimizer-core/src/lib.rs 同模型：整数计价 + 容量组 MCMF + 精确锚点 DP）
  // ========================================================================
  const SOLVER_ENGINE = (() => {
// Deterministic integer-minor solver core shared conceptually by JS and Rust WASM.
// Exact proof uses anchor-pruned memoized DP over (remaining item counts, group capacity usage vector).
// Fixed-order coupon assignment uses min-cost max-flow over capacity groups (polynomial, exact).
const INF = 0x3fffffff; // 1,073,741,823 minor units (>10M yuan), safe i32 sentinel

function divHalfUp(n, d) { return Math.floor((n + (d >> 1)) / d); } // n >= 0, d > 0

function normalizeBrandQual(it) {
  return it.qual === true;
}

function createSolver(model, opts = {}) {
  const items = model.items || [];
  const n = items.length;
  const isCN = model.isCN !== false;
  const decimals = isCN ? (model.decimals != null ? model.decimals : 2) : (model.decimals || 0);
  const scale = decimals === 0 ? 1 : 100;
  const microDiv = scale === 1 ? 1000000 : 10000;
  const taxBp = Math.round(Number(model.taxRate != null ? model.taxRate : 0.13) * 10000);
  const taxFreeMinor = Math.round(Number(model.taxFreeMax != null ? model.taxFreeMax : 384) * scale);
  const freeShipMinor = Math.round(Number(model.freeShippingMin != null ? model.freeShippingMin : 0) * scale);
  const shipMinor = Math.round(Number(model.shippingFee != null ? model.shippingFee : 20) * scale);
  const brandPromoMinor = Math.round(Number(model.brandPromoMin || 0) * scale);
  const shipMaxWeightG = Math.max(0, Math.round(Number(model.shipMaxWeightKg || 0) * 1000));
  const shipMaxAmountMinor = Math.max(0, Math.round(Number(model.shipMaxAmount || 0) * scale));

  function lineBaseInt(it, k) {
    if (!k) return 0;
    const price = it.listUnit > 0 ? it.listUnit : it.baseUnit;
    const priceMicro = Math.round(price * 1e6);
    const rule = it.baseRule;
    if (rule && Array.isArray(rule.steps)) {
      let line = divHalfUp(priceMicro * k, microDiv);
      for (const step of rule.steps.slice(0, 16)) {
        const pct = Number(step && step.pct);
        if (!(pct > 0 && pct <= 95)) continue;
        const pe4 = Math.round(pct * 10000);
        const disc = divHalfUp(line * pe4, 1000000);
        line -= disc;
      }
      return line;
    }
    return divHalfUp(Math.round(it.baseUnit * 1e6) * k, microDiv);
  }
  function lineListPriceInt(it, k) {
    if (!k) return 0;
    const price = it.listUnit > 0 ? it.listUnit : it.baseUnit;
    return divHalfUp(Math.round(price * 1e6) * k, microDiv);
  }

  const q = items.map((it) => Math.max(0, Math.floor(Number(it.qty) || 0)));
  const totalUnits = q.reduce((a, b) => a + b, 0);
  const active = [];
  for (let i = 0; i < n; i++) if (q[i] > 0) active.push(i);
  const m = active.length;

  const lineBaseArr = new Array(m), lineListArr = new Array(m), linePriceArr = new Array(m), regBaseArr = new Array(m), qualArr = new Uint8Array(m);
  const wUnitGArr = new Float64Array(m);
  for (let g = 0; g < m; g++) {
    const it = items[active[g]];
    const qi = q[active[g]];
    lineBaseArr[g] = new Float64Array(qi + 1);
    lineListArr[g] = new Float64Array(qi + 1);
    linePriceArr[g] = new Float64Array(qi + 1);
    regBaseArr[g] = new Float64Array(qi + 1);
    qualArr[g] = normalizeBrandQual(it) && !it.isSpecial ? 1 : 0;
    wUnitGArr[g] = Math.max(0, Math.round(Number(it.unitWeightKg || 0) * 1000));
    const qum = qualArr[g] && it.qualUnitPrice != null && Number.isFinite(Number(it.qualUnitPrice)) ? Math.round(Number(it.qualUnitPrice) * 1e6) : null;
    for (let k = 0; k <= qi; k++) {
      const lb = lineBaseInt(it, k);
      const ll = divHalfUp(Math.round(it.listUnit * 1e6) * k, microDiv);
      const lp = lineListPriceInt(it, k);
      lineBaseArr[g][k] = lb; lineListArr[g][k] = ll; linePriceArr[g][k] = lp;
      // 门槛小计只累加确认参与活动（qual）的非特价行；qualUnitPrice 显式给出时按协议同口径换算
      regBaseArr[g][k] = (qualArr[g] && !it.isSpecial) ? (qum != null ? divHalfUp(qum * k, microDiv) : lb) : 0;
    }
  }

  // 配送重量/金额上限约束：仅当「单件商品自身不超上限」（拆单有机会满足约束）时启用强约束，避免天然超规大件导致整车无解
  let maxSingleUnitG = 0, maxSingleBaseMinor = 0;
  for (let g = 0; g < m; g++) {
    if (wUnitGArr[g] > maxSingleUnitG) maxSingleUnitG = wUnitGArr[g];
    if (lineBaseArr[g][1] > maxSingleBaseMinor) maxSingleBaseMinor = lineBaseArr[g][1];
  }
  const enforceWeightCap = shipMaxWeightG > 0 && maxSingleUnitG <= shipMaxWeightG;
  const enforceAmountCap = shipMaxAmountMinor > 0 && maxSingleBaseMinor <= shipMaxAmountMinor;
  function weightGOfGc(gc) { let w = 0; for (let g = 0; g < m; g++) if (gc[g]) w += wUnitGArr[g] * gc[g]; return w; }
  function shipLimitsOk(baseMinor, weightG) {
    if (enforceWeightCap && weightG > shipMaxWeightG) return false;
    if (enforceAmountCap && baseMinor > shipMaxAmountMinor) return false;
    return true;
  }

  const profiles = model.profiles || [];
  const metaList = new Array(profiles.length);
  const profClass = new Array(profiles.length).fill(-1);
  const priceClasses = [];
  const classMap = new Map();
  profiles.forEach((p, pidx) => {
    const rawTiers = Array.isArray(p.tiers) ? p.tiers : [];
    const useRate = !!(p.rateModel && rawTiers.length);
    const tiers = [];
    if (useRate) {
      for (const t of rawTiers) {
        if (t && t.pct != null && Number.isFinite(Number(t.pct))) {
          tiers.push([Math.round(Number(t.min) * scale), Math.round(Number(t.pct) * 10000)]);
        }
      }
      tiers.sort((a, b) => a[0] - b[0]);
    }
    const thresholdMinor = Math.round(Number(p.threshold || 0) * scale);
    const fixedOffMinor = p.fixedOff != null && Number(p.fixedOff) > 0 ? Math.round(Number(p.fixedOff) * scale) : 0;
    const hasCap = p.capAmount != null && Number(p.capAmount) > 0 && Number.isFinite(Number(p.capAmount));
    const capMinor = hasCap ? Math.round(Number(p.capAmount) * scale) : 0;
    const unitMicro = new Array(n);
    const elig = new Array(n);
    for (let i = 0; i < n; i++) {
      const rawU = p.unitPrice ? Number(p.unitPrice[i]) : NaN;
      const u = Number.isFinite(rawU) ? rawU : items[i].baseUnit;
      unitMicro[i] = Math.round(u * 1e6);
      elig[i] = !!(p.eligible && p.eligible[i]) ? 1 : 0;
    }
    const maxUsesRaw = Number(p.maxUses) || 0;
    const maxUses = Math.min(1000000, Math.max(0, Math.floor(maxUsesRaw)));
    const first = !!p.firstOrderOnly;
    const codeFreeShip = !!p.codeFreeShip;
    const key = JSON.stringify([useRate ? 1 : 0, p.discountBase === 'base' ? 1 : 0, thresholdMinor, fixedOffMinor, hasCap ? 1 : 0, capMinor, tiers, unitMicro, elig, codeFreeShip ? 1 : 0]);
    let cid = classMap.get(key);
    if (cid === undefined) {
      cid = priceClasses.length;
      classMap.set(key, cid);
      priceClasses.push({ id: cid, repProfIdx: pidx, code: p.code, useRate, baseFlag: p.discountBase === 'base', thresholdMinor, fixedOffMinor, hasCap, capMinor, tiers, unitMicro, elig, codeFreeShip, key });
    }
    profClass[pidx] = cid;
    metaList[pidx] = { first, maxUses };
  });

  const unlimClasses = [];
  const unlimRepByClass = new Map();
  for (let cid = 0; cid < priceClasses.length; cid++) {
    for (let pidx = 0; pidx < profiles.length; pidx++) {
      if (profClass[pidx] !== cid || metaList[pidx].first) continue;
      const mu = metaList[pidx].maxUses;
      if (mu === 0 || mu >= 1000000) { unlimClasses.push(cid); unlimRepByClass.set(cid, pidx); break; }
    }
  }
  const capGroups = [];
  for (let cid = 0; cid < priceClasses.length; cid++) {
    const members = [];
    for (let pidx = 0; pidx < profiles.length; pidx++) {
      if (profClass[pidx] !== cid || metaList[pidx].first) continue;
      const mu = metaList[pidx].maxUses;
      if (mu > 0 && mu < 1000000) members.push({ p: pidx, maxUses: mu });
    }
    if (members.length) {
      capGroups.push({ id: capGroups.length, isFirst: false, cls: cid, repProfIdx: members[0].p, capSum: members.reduce((s, x) => s + x.maxUses, 0), members });
    }
  }
  const firstClasses = [];
  const firstRepByClass = new Map();
  for (let pidx = 0; pidx < profiles.length; pidx++) {
    if (!metaList[pidx].first) continue;
    const cid = profClass[pidx];
    if (firstClasses.indexOf(cid) < 0) { firstClasses.push(cid); firstRepByClass.set(cid, pidx); }
  }
  let firstGroupId = -1;
  if (firstClasses.length) {
    firstGroupId = capGroups.length;
    capGroups.push({ id: firstGroupId, isFirst: true, cls: firstClasses[0], clsList: firstClasses, repProfIdx: priceClasses[firstClasses[0]].repProfIdx, capSum: 1, members: [{ p: priceClasses[firstClasses[0]].repProfIdx, maxUses: 1 }] });
  }
  const G = capGroups.length;
  const relevantClassSet = new Set(unlimClasses);
  for (const g of capGroups) { if (g.isFirst) for (const c of g.clsList) relevantClassSet.add(c); else relevantClassSet.add(g.cls); }
  const relevantClasses = Array.from(relevantClassSet).sort((a, b) => a - b);

  const classEligG = priceClasses.map((pc) => { const a = new Uint8Array(m); for (let g = 0; g < m; g++) a[g] = pc.elig[active[g]]; return a; });
  const classUnitMicroG = priceClasses.map((pc) => { const a = new Float64Array(m); for (let g = 0; g < m; g++) a[g] = pc.unitMicro[active[g]]; return a; });

  function computeFinal(baseMinor, regBaseMinor, hasQual, grossMinor, codeFreeShip = false) {
    let preTaxMinor = grossMinor, exempt = false, goodsCost = grossMinor;
    if (isCN) {
      preTaxMinor = divHalfUp(grossMinor * 10000, 10000 + taxBp);
      if (preTaxMinor <= taxFreeMinor) { exempt = true; goodsCost = preTaxMinor; }
    }
    let freeShip = false, shipBasis = 'none';
    freeShip = baseMinor >= freeShipMinor;
    if (freeShip) shipBasis = 'standard';
    else if (codeFreeShip) { freeShip = true; shipBasis = 'code'; }
    else if (isCN && brandPromoMinor > 0 && hasQual && regBaseMinor >= brandPromoMinor) { freeShip = true; shipBasis = 'brand'; }
    const shipping = freeShip ? 0 : shipMinor;
    return { total: goodsCost + shipping, goodsCost, shipping, exempt, taxSaving: exempt ? grossMinor - preTaxMinor : 0, freeShip, shipBasis, gross: grossMinor, preTax: preTaxMinor };
  }

  function tierE4For(pc, listMinor) {
    const tiers = pc.tiers;
    if (!tiers.length) return -1;
    let e4 = -1;
    for (let i = 0; i < tiers.length; i++) { if (listMinor >= tiers[i][0]) e4 = tiers[i][1]; else break; }
    return e4;
  }

  function evalClassMinor(gc, listMinor, _unused, baseMinor, regBaseMinor, hasQual, pc) {
    const nzArr = [];
    for (let g = 0; g < m; g++) if (gc[g]) nzArr.push(g);
    const nzl = nzArr.length;
    let gross = 0, pctUsed = null;
    if (pc.useRate) {
      const e4 = tierE4For(pc, listMinor);
      if (e4 < 0) return null;
      pctUsed = e4 / 10000;
      let rawDisc = 0, anyElig = false;
      const eg = classEligG[pc.id];
      for (let t = 0; t < nzl; t++) {
        const g = nzArr[t], k = gc[g];
        if (eg[g]) {
          anyElig = true;
          const val = pc.baseFlag ? lineBaseArr[g][k] : linePriceArr[g][k];
          const disc = divHalfUp(val * e4, 1000000);
          const listAfter = val - disc;
          // 与 iHerb 实测一致：券后行价取 min(无券基线行价, 按券原价折后价)，绝不把深特价行抬价
          const after = Math.min(lineBaseArr[g][k], listAfter);
          rawDisc += disc;
          gross += after;
        } else gross += lineBaseArr[g][k];
      }
      if (!anyElig) return null; // 子单没有任何该券受益商品时不允许挂码（也不送券助免邮）
      if (pc.hasCap && rawDisc > pc.capMinor) gross += rawDisc - pc.capMinor;
    } else if (pc.fixedOffMinor > 0) {
      if (listMinor < pc.thresholdMinor) return null;
      const eg = classEligG[pc.id];
      let anyElig = false, eligBase = 0;
      for (let t = 0; t < nzl; t++) { const g = nzArr[t]; if (eg[g]) { anyElig = true; eligBase += lineBaseArr[g][gc[g]]; } }
      if (!anyElig) return null;
      gross = baseMinor - Math.min(pc.fixedOffMinor, eligBase);
    } else {
      if (pc.thresholdMinor > 0 && listMinor < pc.thresholdMinor) return null;
      const ug = classUnitMicroG[pc.id];
      for (let t = 0; t < nzl; t++) { const g = nzArr[t]; gross += divHalfUp(ug[g] * gc[g], microDiv); }
    }
    const f = computeFinal(baseMinor, regBaseMinor, hasQual, gross, pc.codeFreeShip);
    const shipOk = shipLimitsOk(baseMinor, weightGOfGc(gc));
    const feasible = (isCN || gross <= taxFreeMinor) && shipOk;
    return { total: f.total, goodsCost: f.goodsCost, shipping: f.shipping, exempt: f.exempt, taxSaving: f.taxSaving, freeShip: f.freeShip, shipBasis: f.shipBasis, gross: f.gross, preTax: f.preTax, pctUsed, codeSavings: baseMinor - gross, feasible, shipLimitOk: shipOk };
  }

  function gcTotals(gc) {
    let listMinor = 0, priceMinor = 0, baseMinor = 0, regBaseMinor = 0, hasQual = false;
    for (let g = 0; g < m; g++) {
      const k = gc[g];
      if (!k) continue;
      listMinor += lineListArr[g][k]; priceMinor += linePriceArr[g][k]; baseMinor += lineBaseArr[g][k]; regBaseArr[g][k]; regBaseMinor += regBaseArr[g][k];
      if (qualArr[g]) hasQual = true;
    }
    return { listMinor, baseMinor, regBaseMinor, hasQual };
  }

  // Strict single-code evaluation on active-count vector; returns minor amounts (profIdx=-1 => no code)
  function evalStrictFromGc(gc, profIdx) {
    const { listMinor, baseMinor, regBaseMinor, hasQual } = gcTotals(gc);
    if (profIdx < 0) {
      const f = computeFinal(baseMinor, regBaseMinor, hasQual, baseMinor, false);
      const shipOk = shipLimitsOk(baseMinor, weightGOfGc(gc));
      return { ...f, code: null, codeSavings: 0, pctUsed: null, feasible: (isCN || baseMinor <= taxFreeMinor) && shipOk, shipLimitOk: shipOk, profileIndex: -1 };
    }
    const cid = profClass[profIdx];
    if (cid == null || cid < 0) return null;
    const r = evalClassMinor(gc, listMinor, null, baseMinor, regBaseMinor, hasQual, priceClasses[cid]);
    if (!r) return null;
    return { ...r, profileIndex: profIdx, code: profiles[profIdx].code };
  }

  // Cache of subset summaries. Safe integer key only when stateCount fits safe integer domain.
  const radices = active.map((i) => q[i] + 1);
  const strides = new Array(m);
  let stateCount = 1, safeStates = true;
  for (let g = 0; g < m; g++) {
    strides[g] = stateCount;
    stateCount *= radices[g];
    if (!Number.isSafeInteger(stateCount) || stateCount > 1e15) safeStates = false;
  }
  function activeGcToIdx(gc) { let idx = 0; for (let g = m - 1; g >= 0; g--) idx = idx * radices[g] + gc[g]; return idx; }
  function idxToActiveGc(idx) { const gc = new Array(m); let t = idx; for (let g = 0; g < m; g++) { const r = radices[g]; gc[g] = t % r; t = (t - gc[g]) / r; } return gc; }
  const maxSummaryCache = opts.maxSummaryCache || 500000;
  const sumCache = new Map();
  let sumEvalCalls = 0;

  const denseSummary = safeStates && stateCount <= 2_000_000 ? new Array(stateCount) : null;

  function computeSummaryFromGc(gc) {
    sumEvalCalls++;
    let listMinor = 0, baseMinor = 0, regBaseMinor = 0, hasQual = false, wG = 0;
    for (let g = 0; g < m; g++) {
      const k = gc[g];
      if (!k) continue;
      listMinor += lineListArr[g][k]; baseMinor += lineBaseArr[g][k]; regBaseMinor += regBaseArr[g][k];
      if (qualArr[g]) hasQual = true;
      wG += wUnitGArr[g] * k;
    }
    const f0 = computeFinal(baseMinor, regBaseMinor, hasQual, baseMinor, false);
    const noneFeas = (isCN || baseMinor <= taxFreeMinor) && shipLimitsOk(baseMinor, wG);
    let uCost = noneFeas ? f0.total : INF, uProf = -1, uSave = 0;
    const clsCost = new Float64Array(priceClasses.length).fill(INF);
    const clsSave = new Float64Array(priceClasses.length).fill(0);
    for (const cid of relevantClasses) {
      const r = evalClassMinor(gc, listMinor, null, baseMinor, regBaseMinor, hasQual, priceClasses[cid]);
      if (r && r.feasible) { clsCost[cid] = r.total; clsSave[cid] = r.codeSavings; }
    }
    for (const cid of unlimClasses) {
      const cost = clsCost[cid];
      if (cost >= INF) continue;
      const save = clsSave[cid];
      if (cost < uCost || (cost === uCost && save > uSave)) { uCost = cost; uProf = unlimRepByClass.get(cid); uSave = save; }
    }
    const limOpts = [];
    for (const g of capGroups) {
      let bestCost = INF, bestP = -1;
      if (!g.isFirst) {
        bestCost = clsCost[g.cls];
        bestP = g.repProfIdx;
      } else {
        let bestCid = -1;
        for (const cid of g.clsList) {
          if (clsCost[cid] < bestCost || (clsCost[cid] === bestCost && (bestCid < 0 || clsSave[cid] > clsSave[bestCid]))) { bestCost = clsCost[cid]; bestP = firstRepByClass.get(cid); bestCid = cid; }
        }
      }
      if (bestCost < uCost) limOpts.push({ g: g.id, cost: bestCost, p: bestP });
    }
    let bMin = uCost;
    for (const o of limOpts) if (o.cost < bMin) bMin = o.cost;
    return { bMin, uCost, uProf, limOpts };
  }

  function summaryFromGc(gc, preIdx) {
    const useIntKey = safeStates && preIdx != null && Number.isSafeInteger(preIdx) && preIdx <= 1e15;
    if (useIntKey && denseSummary) {
      const d = denseSummary[preIdx];
      if (d) return d;
      const s = computeSummaryFromGc(gc);
      denseSummary[preIdx] = s;
      return s;
    }
    const key = useIntKey ? preIdx : gc.join(',');
    const hit = sumCache.get(key);
    if (hit) return hit;
    const s = computeSummaryFromGc(gc);
    if (sumCache.size < maxSummaryCache) sumCache.set(key, s);
    return s;
  }
    function getSummary(idx) {
    if (denseSummary) {
      const d = denseSummary[idx];
      if (d) return d;
      const s = computeSummaryFromGc(idxToActiveGc(idx));
      denseSummary[idx] = s;
      return s;
    }
    return summaryFromGc(idxToActiveGc(idx), safeStates ? idx : undefined);
  }
  // Public evaluateOrder-compatible result (currency units)
  function evaluateOrderCore(counts, profilesOverride) {
    const gc = new Array(m);
    for (let g = 0; g < m; g++) {
      const kNeed = Math.max(0, Math.floor(Number(counts[active[g]]) || 0));
      if (kNeed >= lineBaseArr[g].length) {
        const oldB = lineBaseArr[g], oldL = lineListArr[g], oldP = linePriceArr[g], oldR = regBaseArr[g];
        const fromK = oldB.length, cap = kNeed + 1;
        const nb = new Float64Array(cap), nl = new Float64Array(cap), np = new Float64Array(cap), nr = new Float64Array(cap);
        nb.set(oldB); nl.set(oldL); np.set(oldP); nr.set(oldR);
        const it = items[active[g]];
        for (let k = fromK; k < cap; k++) {
          const lb = lineBaseInt(it, k);
          nb[k] = lb;
          nl[k] = divHalfUp(Math.round(it.listUnit * 1e6) * k, microDiv);
          np[k] = lineListPriceInt(it, k);
          const qum2 = (qualArr[g] && !it.isSpecial) ? (it.qualUnitPrice != null && Number.isFinite(Number(it.qualUnitPrice)) ? Math.round(Number(it.qualUnitPrice) * 1e6) : null) : null;
          nr[k] = qum2 != null ? divHalfUp(qum2 * k, microDiv) : ((qualArr[g] && !it.isSpecial) ? lb : 0);
        }
        lineBaseArr[g] = nb; lineListArr[g] = nl; linePriceArr[g] = np; regBaseArr[g] = nr;
      }
      gc[g] = kNeed;
    }
    const { listMinor, baseMinor, regBaseMinor, hasQual } = gcTotals(gc);
    const evNone = evalStrictFromGc(gc, -1);
    let best = evNone;
    const list = profilesOverride || profiles;
    for (const p of list) {
      let pidx = profiles.indexOf(p);
      if (pidx < 0) pidx = profiles.findIndex((x) => x.code === p.code);
      if (pidx < 0) continue;
      const ev = evalStrictFromGc(gc, pidx);
      if (!ev || !ev.feasible) continue;
      if (!best.feasible || ev.total < best.total || (ev.total === best.total && ev.codeSavings > best.codeSavings)) best = ev;
    }
    return {
      code: best.code || null, codeSavings: best.codeSavings / scale, baseSubtotal: baseMinor / scale, listSubtotal: listMinor / scale,
      pctUsed: best.pctUsed != null ? best.pctUsed : null, total: best.total / scale, goodsCost: best.goodsCost / scale,
      shipping: best.shipping / scale, exempt: best.exempt, taxSaving: best.taxSaving / scale, freeShip: best.freeShip,
      shipBasis: best.shipBasis, regularBaseSubtotal: regBaseMinor / scale, hasBrandQualifier: hasQual,
      gross: best.gross / scale, preTax: best.preTax / scale, feasible: !!best.feasible,
      shipLimitOk: best.shipLimitOk !== false,
      profileIndex: best.code != null ? best.profileIndex : -1,
    };
  }

  // Exact min-cost max-flow assignment over capacity groups for a fixed set of order subsets (active-count vectors)
  function mcmfAssign(summaries) {
    const K = summaries.length;
    if (!K) return { cost: 0, groupAssign: [] };
    const L = G;
    const N = K + L + 3, S = 0, T = N - 1, FG = K + L + 1;
    const adj = Array.from({ length: N }, () => []);
    function addEdge(u, v, cap, cost) {
      const a = { u, v, rev: adj[v].length, cap, cost };
      const b = { u: v, v: u, rev: adj[u].length, cap: 0, cost: -cost };
      adj[u].push(a); adj[v].push(b);
    }
    for (let j = 0; j < K; j++) {
      const oNode = 1 + j, s = summaries[j];
      addEdge(S, oNode, 1, 0);
      addEdge(oNode, T, 1, s.uCost);
      for (const o of s.limOpts) addEdge(oNode, K + 1 + o.g, 1, o.cost);
    }
    for (const g of capGroups) {
      const cNode = K + 1 + g.id;
      if (g.isFirst) addEdge(cNode, FG, 1, 0);
      else addEdge(cNode, T, Math.min(Math.max(1, g.capSum), K), 0);
    }
    addEdge(FG, T, firstGroupId >= 0 ? 1 : 0, 0);

    const dist = new Array(N).fill(0), inq = new Array(N).fill(false), pe = new Array(N).fill(null);
    let flow = 0, totalCost = 0;
    while (flow < K) {
      for (let i = 0; i < N; i++) { dist[i] = Infinity; inq[i] = false; pe[i] = null; }
      dist[S] = 0; inq[S] = true;
      const queue = [S]; let qh = 0;
      while (qh < queue.length) {
        const u = queue[qh++]; inq[u] = false;
        const du = dist[u], au = adj[u];
        for (let i = 0; i < au.length; i++) {
          const e = au[i];
          if (e.cap <= 0) continue;
          const nd = du + e.cost;
          if (nd < dist[e.v]) {
            dist[e.v] = nd; pe[e.v] = e;
            if (!inq[e.v]) { inq[e.v] = true; queue.push(e.v); }
          }
        }
      }
      if (!pe[T]) break;
      let d = K - flow, pathCost = 0, v = T, steps = 0;
      while (v !== S) {
        const e = pe[v];
        if (!e || e.v !== v || ++steps > N) throw new Error('mcmf bad path');
        if (e.cap < d) d = e.cap;
        pathCost += e.cost; v = e.u;
      }
      v = T;
      while (v !== S) { const e = pe[v]; e.cap -= d; adj[v][e.rev].cap += d; v = e.u; }
      flow += d; totalCost += pathCost * d;
    }
    // baseline direct edge carries flow iff its residual cap is 0 (S->oNode sent 1 unit somewhere)
    const groupAssign = new Array(K).fill(-1);
    for (let j = 0; j < K; j++) {
      const oNode = 1 + j;
      for (const e of adj[oNode]) {
        if (e.u === oNode && e.v >= K + 1 && e.v <= K + L && e.cap === 0) { groupAssign[j] = e.v - (K + 1); break; }
      }
    }
    // Sum strict totals of assigned baseline/group options must equal flow cost; compute per-order assigned cost
    const perOrderCost = new Array(K);
    for (let j = 0; j < K; j++) {
      const s = summaries[j];
      if (groupAssign[j] < 0) perOrderCost[j] = s.uCost;
      else {
        const opt = s.limOpts.find((o) => o.g === groupAssign[j]);
        perOrderCost[j] = opt ? opt.cost : s.uCost;
      }
    }
    perOrderCost.reduce((a, b) => a + b, 0);
    return { cost: perOrderCost.reduce((a, b) => a + b, 0), groupAssign, perOrderCost, flow };
  }

  // Expand group assignment to concrete profile indices (members of a non-first group share price class & sum capacity)
  function expandGroupAssignment(summaries, groupAssign) {
    const K = summaries.length;
    const chosen = new Array(K).fill(-1);
    const groupOrders = capGroups.map(() => []);
    for (let j = 0; j < K; j++) {
      const gid = groupAssign[j];
      if (gid < 0) chosen[j] = summaries[j].uProf;
      else groupOrders[gid].push(j);
    }
    for (const g of capGroups) {
      const list = groupOrders[g.id];
      if (!list.length) continue;
      if (g.isFirst) { chosen[list[0]] = summaries[list[0]].limOpts.find((o) => o.g === g.id).p; continue; }
      const rem = g.members.map((x) => x.maxUses);
      const memLen = g.members.length;
      let mi = 0;
      for (const j of list) {
        let guard = 0, found = -1;
        while (guard < memLen * 2 + 2) {
          if (rem[mi] > 0) { found = g.members[mi].p; rem[mi]--; mi = (mi + 1) % memLen; break; }
          mi = (mi + 1) % memLen; guard++;
        }
        if (found < 0) return null; // should never happen since k <= sum maxUses
        chosen[j] = found;
      }
    }
    return chosen;
  }

  const partCache = new Map();
  function evalPartition(ordersGc) {
    const pkey = ordersGc.map((gc) => gc.join(',')).sort().join(';');
    const hit = partCache.get(pkey);
    if (hit) return hit;
    const sums = ordersGc.map((gc) => summaryFromGc(gc, safeStates ? activeGcToIdx(gc) : undefined));
    const mc = mcmfAssign(sums);
    const chosen = expandGroupAssignment(sums, mc.groupAssign);
    const res = { total: mc.cost, chosen, ordersGc: ordersGc.map((gc) => gc.slice()) };
    if (partCache.size < 60000) partCache.set(pkey, res);
    return res;
  }

  // Build public plan orders from active-gc list and chosen profile list with strict verification
  function buildVerifiedOrders(ordersFull, chosenProf) {
    const out = [];
    let sumTotal = 0;
    for (let j = 0; j < ordersFull.length; j++) {
      const c = ordersFull[j];
      if (!c.some((v) => v > 0)) continue;
      const pidx = chosenProf[j] != null ? chosenProf[j] : -1;
      const evC = evaluateOrderCore(c, pidx >= 0 ? [profiles[pidx]] : []);
      // Also check old public pick semantics if all profiles were given for unlimited codes? Keep strict:
      const gc = active.map((i) => c[i] || 0);
      const strict = evalStrictFromGc(gc, pidx);
      if (!strict || !strict.feasible) return null;
      if (evC.code !== (pidx >= 0 ? profiles[pidx].code : null)) {
        // For strict chosen code, must equal strict; mismatch means chosen wasn't strict-optimal among [p] (impossible unless tie).
        if (Math.abs(evC.total - strict.total / scale) > 1e-9) return null;
      }
      out.push({ counts: c.slice(), code: pidx >= 0 ? profiles[pidx].code : null, profileIndex: pidx, total: strict.total / scale, ev: evaluateOrderCore(c, pidx >= 0 ? [profiles[pidx]] : []), totalMinor: strict.total });
      sumTotal += strict.total;
    }
    return { orders: out, totalMinor: sumTotal };
  }

  function verifyAssignments(ordersFull, chosenProf) {
    const countsUsed = new Array(n).fill(0);
    const profUses = new Map(), codeUses = new Map();
    let firstUsed = 0;
    for (let j = 0; j < ordersFull.length; j++) {
      const c = ordersFull[j], pidx = chosenProf[j];
      for (let i = 0; i < n; i++) countsUsed[i] += c[i] || 0;
      if (pidx >= 0) {
        const meta = metaList[pidx];
        profUses.set(pidx, (profUses.get(pidx) || 0) + 1);
        const cd = profiles[pidx].code;
        codeUses.set(cd, (codeUses.get(cd) || 0) + 1);
        if (meta.first) firstUsed++;
      }
    }
    for (let i = 0; i < n; i++) if (countsUsed[i] !== q[i]) return false;
    if (firstUsed > 1) return false;
    for (const [pidx, uses] of profUses) {
      const mu = metaList[pidx].maxUses;
      if (mu > 0 && mu < 1000000 && uses > mu) return false;
      if (metaList[pidx].first && uses > 1) return false;
    }
    for (let pi = 0; pi < profiles.length; pi++) {
      const mu = metaList[pi].maxUses;
      if (mu > 0 && mu < 1000000 && (codeUses.get(profiles[pi].code) || 0) > mu) return false;
    }
    return true;
  }

  // ---------------- Deterministic heuristic ----------------
  function makeRng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

  function greedyStart(orderIndices, useCouponGuidance) {
    const orders = [];
    const addOne = (idx) => {
      let bestO = -1, bestDelta = Infinity, bestCost = 0;
      const solo = new Array(m).fill(0); solo[idx] = 1;
      const sSolo = summaryFromGc(solo, safeStates ? activeGcToIdx(solo) : undefined);
      const soloCost = useCouponGuidance ? sSolo.bMin : sSolo.uCost;
      for (let j = 0; j < orders.length; j++) {
        const c = orders[j];
        if (c[idx] >= q[active[idx]]) continue;
        c[idx]++;
        const sc = summaryFromGc(c, safeStates ? activeGcToIdx(c) : undefined);
        c[idx]--;
        const cost = useCouponGuidance ? sc.bMin : sc.uCost;
        const prevS = summaryFromGc(c, safeStates ? activeGcToIdx(c) : undefined);
        const prevCost = useCouponGuidance ? prevS.bMin : prevS.uCost;
        if (cost < INF / 2 && cost - prevCost < bestDelta) { bestDelta = cost - prevCost; bestO = j; bestCost = cost; }
      }
      if (bestO >= 0 && bestDelta < soloCost) orders[bestO][idx]++;
      else orders.push(solo);
    };
    for (const idx of orderIndices) addOne(idx);
    // Clean empty & merge pass evaluated with MCMF
    let nonEmpty = orders.filter((o) => o.some((v) => v > 0));
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (let a = 0; a < nonEmpty.length; a++) {
        for (let b = a + 1; b < nonEmpty.length; b++) {
          const merged = nonEmpty[a].map((v, i) => v + nonEmpty[b][i]);
          if (merged.some((v, i) => v > q[active[i]])) continue;
          const oldP = evalPartition([nonEmpty[a], nonEmpty[b]]);
          const newP = evalPartition([merged]);
          if (newP.total < oldP.total) { nonEmpty[a] = merged; nonEmpty.splice(b, 1); changed = true; break; }
        }
        if (changed) break;
      }
      if (!changed) break;
    }
    return nonEmpty.filter((o) => o.some((v) => v > 0));
  }

  function localPolish(startOrders, maxEvals) {
    let cur = startOrders.map((o) => o.slice());
    let curEv = evalPartition(cur);
    let evals = 1;
    const orderCosts = () => cur.map((o) => { const s = summaryFromGc(o, safeStates ? activeGcToIdx(o) : undefined); return s.bMin; });
    for (let round = 0; round < 8 && evals < maxEvals; round++) {
      const cands = [];
      const K = cur.length;
      // Moves & pair merges & swaps (deterministic generation, capped)
      for (let a = 0; a < K; a++) {
        for (let b = 0; b < K; b++) {
          if (a === b) continue;
          const ca = cur[a], cb = cur[b];
          // move whole small order (pair merge) once per unordered pair
          if (a < b) {
            const mg = ca.map((v, i) => v + cb[i]);
            if (mg.every((v, i) => v <= q[active[i]])) {
              const rest = cur.filter((_, idx) => idx !== a && idx !== b);
              cands.push({ p: rest.concat([mg]), key: a + ':' + b });
            }
          }
          // move up to 2 units per group a->b
          for (let g = 0; g < m; g++) {
            if (ca[g] <= 0) continue;
            const cnt = Math.min(1, cb[g] > 0 || true ? ca[g] : 0);
            const na = ca.slice(), nb = cb.slice();
            na[g] -= cnt; nb[g] += cnt;
            const naClean = na.some((v) => v > 0) ? na : null;
            const p = cur.filter((_, idx) => idx !== a && idx !== b).slice();
            if (naClean) p.push(naClean);
            p.push(nb);
            cands.push({ p });
          }
        }
      }
      // pair swaps of single groups (sample bounded)
      const maxSwap = 2500;
      let sw = 0;
      for (let a = 0; a < K && sw < maxSwap; a++) {
        for (let b = a + 1; b < K && sw < maxSwap; b++) {
          for (let g1 = 0; g1 < m && sw < maxSwap; g1++) {
            if (!cur[a][g1]) continue;
            for (let g2 = 0; g2 < m && sw < maxSwap; g2++) {
              if (g1 === g2 || !cur[b][g2]) continue;
              const na = cur[a].slice(), nb = cur[b].slice();
              na[g1]--; nb[g1]++; nb[g2]--; na[g2]++;
              const p = cur.map((o) => o.slice());
              p[a] = na.filter((v, idx) => true); p[b] = nb;
              const cleaned = p.filter((o) => o.some((v) => v > 0));
              cands.push({ p: cleaned });
              sw++;
            }
          }
        }
      }
      if (!cands.length) break;
      // Deduplicate candidate partitions by key, score surrogate bMin
      const seen = new Set();
      const scored = [];
      for (const c of cands) {
        const key = c.p.map((o) => o.join(',')).sort().join(';');
        if (seen.has(key)) continue;
        seen.add(key);
        let sur = 0, ok = true;
        for (const o of c.p) { const s = summaryFromGc(o, safeStates ? activeGcToIdx(o) : undefined).bMin; if (s >= INF) { ok = false; break; } sur += s; }
        if (ok) scored.push({ p: c.p, sur });
      }
      scored.sort((x, y) => x.sur - y.sur);
      const topN = Math.min(scored.length, 40);
      let bestCand = null;
      for (let i = 0; i < topN && evals < maxEvals; i++) {
        const ep = evalPartition(scored[i].p);
        evals++;
        if (ep.total < curEv.total) { bestCand = { p: scored[i].p, ep }; break; }
      }
      if (!bestCand) break;
      cur = bestCand.p.map((o) => o.slice());
      curEv = bestCand.ep;
    }
    return { orders: cur, ev: curEv, evals };
  }

  function lnsPolish(baseOrders, rounds, evalsCap, seed) {
    const rng = makeRng(seed);
    let best = baseOrders.map((o) => o.slice());
    let bestEv = evalPartition(best);
    let evals = 1;
    for (let r = 0; r < rounds && evals < evalsCap; r++) {
      const work = best.map((o) => o.slice());
      const K = work.length;
      if (K < 2) break;
      const a = Math.floor(rng() * K);
      let b = Math.floor(rng() * (K - 1)); if (b >= a) b++;
      const d = Math.floor(rng() * K);
      const pool = [];
      for (const idx of [a, b, d]) {
        for (let g = 0; g < m; g++) for (let k = 0; k < work[idx][g]; k++) pool.push(g);
        work[idx] = work[idx].map(() => 0);
      }
      // shuffle pool deterministic
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = pool[i]; pool[i] = pool[j]; pool[j] = t; }
      for (const g of pool) {
        const opts = [];
        for (let j = 0; j < work.length; j++) { work[j][g]++; const s = summaryFromGc(work[j], safeStates ? activeGcToIdx(work[j]) : undefined); work[j][g]--; if (s.bMin < INF) opts.push({ j, delta: s.bMin - summaryFromGc(work[j], safeStates ? activeGcToIdx(work[j]) : undefined).bMin }); }
        const fresh = new Array(m).fill(0); fresh[g] = 1;
        const sf = summaryFromGc(fresh, safeStates ? activeGcToIdx(fresh) : undefined);
        if (sf.bMin < INF) opts.push({ j: -1, delta: sf.bMin });
        opts.sort((x, y) => x.delta - y.delta);
        const pick = opts.length && (rng() < 0.8 || opts.length === 1) ? opts[0] : opts[Math.floor(rng() * opts.length)];
        if (!pick || pick.j < 0) work.push(fresh); else work[pick.j][g]++;
      }
      const cleaned = work.filter((o) => o.some((v) => v > 0));
      const ep = evalPartition(cleaned);
      evals++;
      if (ep.total < bestEv.total) { best = cleaned; bestEv = ep; }
    }
    return { orders: best, ev: bestEv, evals };
  }

  function saPolish(baseOrders, iterations, seed) {
    const rng = makeRng(seed);
    let cur = baseOrders.map((o) => o.slice());
    let costs = cur.map((o) => summaryFromGc(o, safeStates ? activeGcToIdx(o) : undefined).bMin);
    let curSur = costs.reduce((a, b) => a + b, 0);
    const bestStartEv = evalPartition(cur);
    let bestOrders = cur.map((o) => o.slice()), bestEv = bestStartEv, bestSur = curSur;
    const T0 = 900, T1 = 5; // in minor cents (~9 yuan to 0.05 yuan)
    const bands = 64, bandLen = Math.max(1, Math.floor(iterations / bands));
    let T = T0;
    for (let step = 0; step < iterations; step++) {
      if (step % bandLen === 0) T = T0 * Math.pow(T1 / T0, step / iterations);
      const K = cur.length;
      if (K < 2) break;
      let a = Math.floor(rng() * K), b = Math.floor(rng() * (K - 1)); if (b >= a) b++;
      const ca = cur[a], cb = cur[b];
      const r = rng();
      let na = null, nb = null;
      if (r < 0.45) {
        // move one random unit from a to b (or a whole small group)
        const candG = [];
        for (let g = 0; g < m; g++) if (ca[g] > 0) candG.push(g);
        if (!candG.length) continue;
        const g = candG[Math.floor(rng() * candG.length)];
        na = ca.slice(); nb = cb.slice(); na[g]--; nb[g]++;
        if (na.every((v) => v === 0)) { // merge whole order a into b if feasible
          const merged = cb.map((v, i) => v + ca[i]);
          if (merged.some((v, i) => v > q[active[i]])) continue;
          const newOrder = merged;
          const sm = summaryFromGc(newOrder, safeStates ? activeGcToIdx(newOrder) : undefined).bMin;
          const delta = sm - costs[a] - costs[b];
          if (delta <= 0 || rng() < Math.exp(-delta / T)) {
            cur = cur.filter((_, idx) => idx !== a && idx !== b).concat([newOrder]);
            costs = cur.map((o) => summaryFromGc(o, safeStates ? activeGcToIdx(o) : undefined).bMin);
            curSur = costs.reduce((x, y) => x + y, 0);
            if (curSur < bestSur) { bestSur = curSur; const ep = evalPartition(cur); if (ep.total < bestEv.total) { bestEv = ep; bestOrders = cur.map((o) => o.slice()); } }
          }
          continue;
        }
      } else if (r < 0.85) {
        // swap single unit between a and b
        const ga = [], gb = [];
        for (let g = 0; g < m; g++) { if (ca[g] > 0) ga.push(g); if (cb[g] > 0) gb.push(g); }
        if (!ga.length || !gb.length) continue;
        const g1 = ga[Math.floor(rng() * ga.length)], g2 = gb[Math.floor(rng() * gb.length)];
        if (g1 === g2) continue;
        na = ca.slice(); nb = cb.slice(); na[g1]--; nb[g1]++; nb[g2]--; na[g2]++;
      } else {
        // merge two orders and split nothing? handled above; try 2-unit move
        const candG = [];
        for (let g = 0; g < m; g++) if (ca[g] >= 2) candG.push(g);
        if (!candG.length) continue;
        const g = candG[Math.floor(rng() * candG.length)];
        na = ca.slice(); nb = cb.slice(); na[g] -= 2; nb[g] += 2;
      }
      if (na.some((v, i) => v > q[active[i]]) || nb.some((v, i) => v > q[active[i]])) continue;
      const scA = summaryFromGc(na, safeStates ? activeGcToIdx(na) : undefined).bMin;
      const scB = summaryFromGc(nb, safeStates ? activeGcToIdx(nb) : undefined).bMin;
      const delta = scA + scB - costs[a] - costs[b];
      if (delta <= 0 || rng() < Math.exp(-delta / T)) {
        cur[a] = na; cur[b] = nb; costs[a] = scA; costs[b] = scB; curSur += delta;
        if (curSur < bestSur - 1e-9 || step % 1500 === 1499) {
          if (curSur < bestSur - 1e-9) bestSur = curSur;
          const ep = evalPartition(cur);
          if (ep.total < bestEv.total) { bestEv = ep; bestOrders = cur.map((o) => o.slice()); }
        }
      }
    }
    const finalEp = evalPartition(bestOrders);
    if (finalEp.total < bestEv.total) bestEv = finalEp;
    return { orders: bestOrders, ev: bestEv };
  }

  function heuristicSolve(effortScale = 1) {
    const starts = [];
    const baseOrder = [];
    for (let g = 0; g < m; g++) for (let k = 0; k < q[active[g]]; k++) baseOrder.push(g);
    const byListDesc = baseOrder.slice().sort((a, b) => (items[active[b]].listUnit || items[active[b]].baseUnit) - (items[active[a]].listUnit || items[active[a]].baseUnit));
    const byListAsc = byListDesc.slice().reverse();
    starts.push(greedyStart(byListDesc, true));
    starts.push(greedyStart(byListDesc, false));
    starts.push(greedyStart(byListAsc, true));
    const wholeGcStart = []; for (let g = 0; g < m; g++) wholeGcStart.push(q[active[g]]); starts.push([wholeGcStart]);
    const rng = makeRng(20261226);
    const extraStarts = Math.max(4, Math.round(10 * effortScale));
    for (let s = 0; s < extraStarts; s++) {
      const perm = byListDesc.slice();
      for (let i = perm.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
      starts.push(greedyStart(perm, s % 2 === 0));
    }
    const ranked = starts.map((o) => ({ o, ev: evalPartition(o) })).sort((a, b) => a.ev.total - b.ev.total);
    const topK = Math.min(ranked.length, totalUnits <= 24 ? 6 : 4);
    let bestOrders = ranked[0].o, bestEv = ranked[0].ev;
    const localCap = Math.max(300, Math.round((totalUnits <= 24 ? 1200 : 1800) * effortScale));
    for (let i = 0; i < topK; i++) {
      const lp = localPolish(ranked[i].o, localCap);
      if (lp.ev.total < bestEv.total) { bestEv = lp.ev; bestOrders = lp.orders; }
    }
    const saIters = Math.max(4000, Math.round((totalUnits <= 24 ? 18000 : totalUnits <= 48 ? 24000 : 30000) * effortScale));
    const sa = saPolish(bestOrders, saIters, 778899);
    if (sa.ev.total < bestEv.total) { bestEv = sa.ev; bestOrders = sa.orders; }
    const lnsRounds = Math.max(20, Math.round((totalUnits <= 24 ? 120 : 90) * effortScale));
    const lns = lnsPolish(bestOrders, lnsRounds, Math.round(600 * effortScale) + 200, 99173);
    if (lns.ev.total < bestEv.total) { bestEv = lns.ev; bestOrders = lns.orders; }
    const lp2 = localPolish(bestOrders, Math.round(localCap * 0.6));
    if (lp2.ev.total < bestEv.total) { bestEv = lp2.ev; bestOrders = lp2.orders; }
    return { ordersGc: bestOrders, ev: bestEv };
  }

  // ---------------- Exact memoized DP over (stateIdx, group cap state) with anchor pruning ----------------
  // Group usage vector encoded in mixed radix: radix_g = min(capSum_g, totalUnits) + 1 (firstGroup radix 2).
  const dimRadices = capGroups.map((g) => (g.isFirst ? 2 : Math.min(Math.max(1, g.capSum), Math.max(1, totalUnits)) + 1));
  let dimCount = 1;
  for (let i = 0; i < G; i++) { dimCount *= dimRadices[i]; if (!Number.isSafeInteger(dimCount) || dimCount > 1e15) { dimCount = -1; break; } }

  function exactMemoDp(heurBest, budgets = {}) {
    const maxUnits = budgets.maxUnits || 120;
    if (totalUnits > maxUnits || m === 0 || !safeStates || dimCount < 0) return null;
    const maxStateCount = budgets.maxStateCount || 1_200_000;
    const maxCompleted = budgets.maxCompleted || 1_200_000;
    const maxLeafOps = budgets.maxLeafOps || 60_000_000;
    const maxNewSum = budgets.maxNewSum || 900_000;
    if (stateCount > maxStateCount) return null;
    // pairCount precheck
    let pairCount = 1;
    for (let g = 0; g < m; g++) { pairCount *= (radices[g] * (radices[g] + 1)) / 2; }
    const maxPairs = budgets.maxPairs || 500_000_000;
    if (pairCount > maxPairs) return null;

    const dStrides = new Array(G);
    let acc = 1;
    for (let g = 0; g < G; g++) { dStrides[g] = acc; acc *= dimRadices[g]; }
    const combTotal = stateCount * dimCount;
    const useTyped = Number.isSafeInteger(combTotal) && combTotal <= 4_500_000;
    const memoCost = useTyped ? new Int32Array(combTotal).fill(-1) : null;
    const choiceSub = useTyped ? new Int32Array(combTotal) : null;
    const choiceDim = useTyped ? new Int32Array(combTotal) : null;
    const choiceOpt = useTyped ? new Int32Array(combTotal) : null;
    const memoMap = useTyped ? null : new Map();
    const mapChoiceSub = useTyped ? null : new Map(), mapChoiceDim = useTyped ? null : new Map(), mapChoiceOpt = useTyped ? null : new Map();

    let completedStates = 0, leafOps = 0, aborted = false;
    const subBuf = new Array(m).fill(0);
    function getSumForLeaf(subIdx) {
      if (denseSummary) { const d = denseSummary[subIdx]; if (d) return d; }
      let t = subIdx;
      for (let g = 0; g < m; g++) { const r = radices[g]; const dg = t % r; subBuf[g] = dg; t = (t - dg) / r; }
      const s = computeSummaryFromGc(subBuf);
      if (denseSummary) denseSummary[subIdx] = s;
      return s;
    }

    function solveRec(stateIdx, dimUsed) {
      const comb = stateIdx * dimCount + dimUsed;
      if (useTyped) { const v = memoCost[comb]; if (v >= 0) return v; }
      else { const v = memoMap.get(comb); if (v !== undefined) return v; }
      if (stateIdx === 0) { if (useTyped) memoCost[comb] = 0; else memoMap.set(comb, 0); return 0; }
      if (completedStates >= maxCompleted || leafOps >= maxLeafOps || sumEvalCalls - baseSumAtStart >= maxNewSum) { aborted = true; return INF; }
      let bestCost = INF, bestSub = 0, bestNextDim = dimUsed, bestOpt = -1;
      let first = 0;
      while (first < m && ((Math.floor(stateIdx / strides[first]) % radices[first])) === 0) first++;

      function recSub(pos, subIdx) {
        if (aborted) return;
        if (pos === m) {
          if (subIdx === 0) return;
          leafOps++;
          if ((leafOps & 8191) === 0 && (leafOps >= maxLeafOps || sumEvalCalls - baseSumAtStart >= maxNewSum)) { aborted = true; return; }
          const s = getSumForLeaf(subIdx);
          const nextState = stateIdx - subIdx;
          if (s.uCost < INF) {
            const rc = solveRec(nextState, dimUsed);
            if (aborted) return;
            if (rc < INF) { const tot = s.uCost + rc; if (tot < bestCost) { bestCost = tot; bestSub = subIdx; bestNextDim = dimUsed; bestOpt = -1; } }
          }
          const lim = s.limOpts;
          for (let li = 0; li < lim.length; li++) {
            const o = lim[li];
            const strideD = dStrides[o.g], radD = dimRadices[o.g];
            const curDigit = Math.floor(dimUsed / strideD) % radD;
            if (curDigit + 1 >= radD) continue;
            const nextDim = dimUsed + strideD;
            const rc = solveRec(nextState, nextDim);
            if (aborted) return;
            if (rc < INF) { const tot = o.cost + rc; if (tot < bestCost) { bestCost = tot; bestSub = subIdx; bestNextDim = nextDim; bestOpt = li; } }
          }
          return;
        }
        const digitPos = Math.floor(stateIdx / strides[pos]) % radices[pos];
        for (let a = (pos === first ? 1 : 0); a <= digitPos; a++) {
          subBuf[pos] = a;
          recSub(pos + 1, subIdx + a * strides[pos]);
          if (aborted) return;
        }
      }
      recSub(0, 0);
      if (aborted) return INF;
      if (useTyped) { memoCost[comb] = bestCost; choiceSub[comb] = bestSub; choiceDim[comb] = bestNextDim; choiceOpt[comb] = bestOpt; }
      else { memoMap.set(comb, bestCost); mapChoiceSub.set(comb, bestSub); mapChoiceDim.set(comb, bestNextDim); mapChoiceOpt.set(comb, bestOpt); }
      completedStates++;
      return bestCost;
    }

    const baseSumAtStart = sumEvalCalls;
    const tStart = Date.now();
    let fullCost;
    try { fullCost = solveRec(stateCount - 1, 0); } catch (e) { return { completed: false, visited: completedStates, leafOps, ms: Date.now() - tStart }; }
    if (aborted || fullCost >= INF) return { completed: false, visited: completedStates, leafOps, ms: Date.now() - tStart };
    let curS = stateCount - 1, curD = 0, guard = 0;
    const sels = [];
    while (curS !== 0 && guard++ < 10000) {
      const comb = curS * dimCount + curD;
      const sub = useTyped ? choiceSub[comb] : mapChoiceSub.get(comb);
      if (!sub) return { completed: false, visited: completedStates, leafOps, ms: Date.now() - tStart };
      const nextD = useTyped ? choiceDim[comb] : mapChoiceDim.get(comb);
      const optIdx = useTyped ? choiceOpt[comb] : mapChoiceOpt.get(comb);
      const s = getSummary(sub);
      const chosenProf = optIdx === -1 ? s.uProf : s.limOpts[optIdx].p;
      sels.push({ stateIdx: sub, chosenProf });
      curS -= sub; curD = nextD;
    }
    if (curS !== 0) return { completed: false, visited: completedStates, leafOps, ms: Date.now() - tStart };
    const ordersFull = sels.map((x) => fullFromState(x.stateIdx));
    const chosenProf = sels.map((x) => x.chosenProf);
    if (!verifyAssignments(ordersFull, chosenProf)) return { completed: false, visited: completedStates, leafOps, ms: Date.now() - tStart };
    let strictSum = 0;
    for (let j = 0; j < sels.length; j++) {
      const ev = evalStrictFromGc(idxToActiveGc(sels[j].stateIdx), chosenProf[j]);
      if (!ev || !ev.feasible) return { completed: false, visited: completedStates, leafOps, ms: Date.now() - tStart };
      strictSum += ev.total;
    }
    if (strictSum !== fullCost) return { completed: false, visited: completedStates, leafOps, ms: Date.now() - tStart, strictMismatch: strictSum - fullCost };
    return { completed: true, costMinor: strictSum, ordersFull, chosenProf, visited: completedStates, leafOps, ms: Date.now() - tStart };
  }

  function fullFromState(stateIdx) {
    const gc = idxToActiveGc(stateIdx);
    const c = new Array(n).fill(0);
    for (let g = 0; g < m; g++) c[active[g]] = gc[g];
    return c;
  }

  function solveAll(options = {}) {
    const t0 = Date.now();
    const h = heuristicSolve(options.effortScale != null ? options.effortScale : 1);
    const ordersFullH = h.ordersGc.map((gc) => { const c = new Array(n).fill(0); for (let g = 0; g < m; g++) c[active[g]] = gc[g]; return c; });
    // Verify heuristic via strict per-order evaluation
    let strictH = 0, hOk = verifyAssignments(ordersFullH, h.ev.chosen);
    if (hOk) {
      for (let j = 0; j < h.ordersGc.length; j++) { const ev = evalStrictFromGc(h.ordersGc[j], h.ev.chosen[j]); if (!ev || !ev.feasible) { hOk = false; break; } strictH += ev.total; }
    }
    if (!hOk) {
      // 兜底退化为「整单 1 单」并取最优可行优惠码，绝不退化成每件 1 件的碎单放大运费
      const fcFull = new Array(n).fill(0);
      for (let g = 0; g < m; g++) fcFull[active[g]] = q[active[g]];
      const fcEv = evaluateOrderCore(fcFull, null);
      const fcPidx = fcEv.profileIndex != null ? fcEv.profileIndex : -1;
      return { exact: false, totalMinor: Math.round(fcEv.total * scale), ordersFull: [fcFull], chosenProf: [fcPidx], ms: Date.now() - t0, heurFallback: true };
    }
    let bestOrders = ordersFullH, bestChosen = h.ev.chosen, bestCostMinor = strictH;
    let exact = false, dpInfo = null;
    if (options.skipExact !== true && totalUnits <= (opts.exactMaxUnits || 800)) {
      dpInfo = exactMemoDp({ costMinor: bestCostMinor }, {
        maxUnits: opts.exactMaxUnits || 120,
        maxStateCount: opts.exactMaxStates || 1_200_000,
        maxCompleted: opts.maxCompleted || 1_200_000,
        maxLeafOps: opts.maxLeafOps || 60_000_000,
        maxNewSum: opts.maxNewSum || 900_000,
        maxPairs: opts.maxPairs || 500_000_000,
      });
            if (dpInfo && dpInfo.completed && dpInfo.costMinor <= bestCostMinor) {
        exact = true;
        if (dpInfo.costMinor < bestCostMinor) { bestOrders = dpInfo.ordersFull; bestChosen = dpInfo.chosenProf; bestCostMinor = dpInfo.costMinor; }
      }
    }
    return {
      exact, totalMinor: bestCostMinor, ordersFull: bestOrders, chosenProf: bestChosen, ms: Date.now() - t0,
      dpVisited: dpInfo ? dpInfo.visited : -1, dpCompleted: dpInfo ? dpInfo.completed : false,
    };
  }

  return {
    cfg: { n, m, items, profiles, priceClasses, profClass, capGroups, firstGroupId, unlimClasses, isCN, scale, taxFreeMinor },
    n, m, q, active, radices, strides, stateCount, safeStates,
    summaryFromGc, getSummary, activeGcToIdx, idxToActiveGc, evalStrictFromGc,
    evaluateOrderCore, mcmfAssign, evalPartition, verifyAssignments, heuristicSolve, exactMemoDp, solveAll,
    expandGroupAssignment, buildVerifiedOrders,
  };
}
    return { createSolver, INF, divHalfUp };
  })();

  function evaluateOrder(counts, model, profilesOverride = null) {
    try { state.optimizer.profiles = new Map((model.profiles || []).map((p, i) => [p.code, i])); } catch {}
    const curCode = model && model.currencyCode
      ? String(model.currencyCode).toUpperCase()
      : String(state.currencyCode || '').toUpperCase();
    const decimals = ZERO_DECIMAL_CURRENCIES.has(curCode) ? 0 : 2;
    const engine = SOLVER_ENGINE.createSolver(model, { decimals, brandCodes: Array.from(CN_BRAND_PROMO_BRANDS) });
    const ev = engine.evaluateOrderCore(counts, profilesOverride || undefined);
    return {
      code: ev.code || null,
      codeSavings: ev.codeSavings,
      baseSubtotal: ev.baseSubtotal,
      listSubtotal: ev.listSubtotal,
      pctUsed: ev.pctUsed != null ? ev.pctUsed : null,
      total: ev.total,
      goodsCost: ev.goodsCost,
      shipping: ev.shipping,
      exempt: ev.exempt,
      taxSaving: ev.taxSaving,
      freeShip: ev.freeShip,
      shipBasis: ev.shipBasis,
      regularBaseSubtotal: ev.regularBaseSubtotal,
      hasBrandQualifier: ev.hasBrandQualifier,
      gross: ev.gross,
      preTax: ev.preTax,
      feasible: ev.feasible !== false,
      shipLimitOk: ev.shipLimitOk !== false,
      profileIndex: ev.profileIndex != null ? ev.profileIndex : -1,
    };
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
    const res = solveWithJsEngine(subModel);
    const out = [];
    for (let j = 0; j < res.ordersFull.length; j++) {
      const counts = res.ordersFull[j];
      if (!counts || !counts.some((k) => k > 0)) continue;
      const pidx = res.chosenProf[j];
      const profP = pidx >= 0 ? subModel.profiles[pidx] : null;
      const ev = evaluateOrder(counts, subModel, profP ? [profP] : []);
      out.push({ counts: counts.slice(), ev });
    }
    return out;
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
    let weightKgSum = 0;
    for (let i = 0; i < activeItems.length; i++) {
      if (!counts[i]) continue;
      weightKgSum += (Number(activeItems[i].unitWeightKg) || 0) * counts[i];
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
      shipLimitOk: ev.shipLimitOk !== false,
      weightKg: Math.round(weightKgSum * 1000) / 1000,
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
    push(encU32(4)); // 协议 v4：兼容 v3 qual_unit_price 尾，flags bit3=codeFreeShip，尾部再追加 unitWeightKg 与承运上限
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
      const qual = !it.isSpecial && it.qual === true;
      push(encBytes([(it.isSpecial ? 1 : 0) | (qual ? 2 : 0), 0, 0, 0]));
      const hasRule = !!(it.baseRule && Array.isArray(it.baseRule.steps));
      const steps = hasRule ? it.baseRule.steps.slice(0, 16) : [];
      push(encBytes([hasRule ? 1 : 0, steps.length, 0, 0]));
      for (const st of steps) push(encF64(Number(st && st.pct) || 0));
    }
    push(encU32(profiles.length));
    for (const p of profiles) {
      const flags = (p.rateModel ? 1 : 0) | (p.discountBase === 'base' ? 2 : 0) | (p.firstOrderOnly ? 4 : 0) | (p.codeFreeShip ? 8 : 0);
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
    // 协议 v2 扩展尾：每 profile 两个 u32（fixedOffMinor, capMinor）
    const minorScale = decimals === 0 ? 1 : 100;
    for (const p of profiles) {
      push(encU32(Math.max(0, Math.round((Number(p.fixedOff) || 0) * minorScale))));
      push(encU32(Math.max(0, Math.round((Number(p.capAmount) || 0) * minorScale))));
    }
    // v3 尾部：n_items 个 f64 qual_unit_price（NaN 表示不覆盖默认行单价）
    for (const it of items) {
      push(encF64(it.qualUnitPrice != null && Number.isFinite(Number(it.qualUnitPrice)) ? Number(it.qualUnitPrice) : NaN));
    }
    // v4 尾部：n_items 个 f64 unitWeightKg（单件公斤，NaN/0=未知），再 2 个 f64 shipMaxWeightKg / shipMaxAmount（0=不限制）
    for (const it of items) {
      push(encF64(it.unitWeightKg != null && Number.isFinite(Number(it.unitWeightKg)) ? Number(it.unitWeightKg) : NaN));
    }
    push(encF64(Number(model.shipMaxWeightKg) > 0 ? Number(model.shipMaxWeightKg) : 0));
    push(encF64(Number(model.shipMaxAmount) > 0 ? Number(model.shipMaxAmount) : 0));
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
  // 内容脚本隔离世界本地 WASM（扩展 CSP 含 wasm-unsafe-eval，不受页面严格 CSP 影响；配合最小 WER 拉取字节）
  let contentWasmExports = null;
  let contentWasmInitPromise = null;
  let contentWasmQueue = Promise.resolve();

  async function getContentWasmCore(forceReload = false) {
    if (forceReload) { contentWasmExports = null; contentWasmInitPromise = null; }
    if (contentWasmExports) return contentWasmExports;
    if (typeof WebAssembly === 'undefined' || typeof fetch !== 'function') return null;
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.getURL !== 'function') return null;
    if (!contentWasmInitPromise) {
      contentWasmInitPromise = (async () => {
        try {
          const url = chrome.runtime.getURL('optimizer_core.wasm');
          const resp = await fetch(url, { cache: 'force-cache' });
          if (!resp || !resp.ok) return null;
          const buf = await resp.arrayBuffer();
          const { instance } = await WebAssembly.instantiate(buf, {});
          if (!instance || !instance.exports || typeof instance.exports.solve !== 'function' || !instance.exports.memory) return null;
          contentWasmExports = instance.exports;
          return contentWasmExports;
        } catch {
          contentWasmInitPromise = null;
          return null;
        }
      })();
    }
    return contentWasmInitPromise;
  }

  async function runContentWasmLocal(inputBytes) {
    const ex = await getContentWasmCore();
    if (!ex) return null;
    const task = async () => {
      try {
        const ptr = ex.alloc(inputBytes.length);
        try {
          new Uint8Array(ex.memory.buffer, ptr, inputBytes.length).set(inputBytes);
          ex.solve(ptr, inputBytes.length);
        } finally {
          try { ex.dealloc(ptr, inputBytes.length); } catch {}
        }
        const outPtr = ex.result_ptr();
        const outLen = ex.result_len();
        if (!outPtr || !outLen || outLen > 64 * 1024 * 1024) return null;
        return new Uint8Array(ex.memory.buffer, outPtr, outLen).slice();
      } catch (err) {
        contentWasmExports = null;
        contentWasmInitPromise = null;
        return null;
      }
    };
    const run = contentWasmQueue.then(task, task);
    contentWasmQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async function optimizePartitionWithCore(model) {
    if (!model || !model.isCN || !Array.isArray(model.items) || !model.items.length) return null;
    const items = model.items;
    const n = items.length;
    let inputBytes = null;
    try { inputBytes = encodeModelBinary(model); } catch { return null; }

    let rawBytes = null;
    try {
      const localOut = await runContentWasmLocal(inputBytes);
      if (localOut && localOut.length) rawBytes = localOut;
    } catch {}

    if (!rawBytes) {
      if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return null;
      let resp = null;
      try {
        const b64 = bytesToBase64(inputBytes);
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
      try { rawBytes = base64ToBytes(resp.binary); } catch { return null; }
    }

    try {
      const decoded = decodePlanBinary(rawBytes, n);
      if (!Array.isArray(decoded.orders) || decoded.orders.length === 0) return null;
      const sums = new Array(n).fill(0);
      const orders = [];
      for (const o of decoded.orders) {
        if (!o || !o.counts || o.counts.length !== n) return null;
        if (!o.counts.some((v) => Number.isInteger(v) && v > 0)) return null;
        for (let i = 0; i < n; i++) {
          const k = o.counts[i];
          if (!Number.isInteger(k) || k < 0) return null;
          sums[i] += k;
        }
        const pidx = Number(o.profileIndex);
        if (!Number.isInteger(pidx) || pidx < -1 || pidx >= model.profiles.length) return null;
        const profP = pidx >= 0 ? model.profiles[pidx] : null;
        if (pidx >= 0 && !profP) return null;
        // 严格按该单声明的具体码计价核验：绝不允许静默换码或回退无码后冒充成功
        const ev = evaluateOrder(o.counts, model, profP ? [profP] : []);
        const expectedCode = profP ? profP.code : null;
        if (ev.feasible === false || (ev.code || null) !== expectedCode) return null;
        if (!Number.isFinite(ev.total) || !Number.isFinite(Number(o.total)) || Math.abs(ev.total - Number(o.total)) > 0.005) return null;
        orders.push(buildOrderObject(model, items, o.counts, ev));
      }
      for (let i = 0; i < n; i++) if (sums[i] !== items[i].qty) return null;

      // 核验首单码共享名额（按首单属性聚合计 1）与各码/限次 profile 使用次数约束
      let firstOrderUsed = 0;
      const codeUsage = new Map();
      const profUsage = new Array(model.profiles.length).fill(0);
      for (const o of orders) {
        if (!o.code) continue;
        const idx = model.profiles.findIndex((p) => p.code === o.code);
        if (idx < 0) return null;
        profUsage[idx] += 1;
        const prof = model.profiles[idx];
        if (prof.firstOrderOnly) firstOrderUsed += 1;
        codeUsage.set(prof.code, (codeUsage.get(prof.code) || 0) + 1);
      }
      if (firstOrderUsed > 1) return null;
      for (let i = 0; i < model.profiles.length; i++) {
        const p = model.profiles[i];
        if (p.firstOrderOnly && firstOrderUsed > 1) return null;
        if (p.maxUses > 0 && (codeUsage.get(p.code) || 0) > p.maxUses) return null;
        if (p.maxUses > 0 && profUsage[i] > p.maxUses) return null;
      }

      orders.sort((a, b) => b.listSubtotal - a.listSubtotal || b.total - a.total);
      let finalOrders = orders;
      let totalPay = moneyRound(orders.reduce((s, o) => s + o.total, 0));
      if (Math.abs(totalPay - decoded.total) > 0.011) return null;
      const fullCounts = items.map((it) => it.qty);
      const singleEval = evaluateOrder(fullCounts, model);
      const single = singleEval && singleEval.feasible ? { ...singleEval } : null;
      if (single) {
        const sp = single.code ? model.profiles.find((p) => p.code === single.code) : null;
        const sEv = evaluateOrder(fullCounts, model, sp ? [sp] : []);
        const singleOrderObj = sEv && sEv.feasible ? buildOrderObject(model, items, fullCounts, sEv) : null;
        if (singleOrderObj && (!orders.length || totalPay > singleOrderObj.total + 1e-6 || (orders.length > 1 && totalPay >= singleOrderObj.total - 1e-6))) {
          finalOrders = [singleOrderObj];
          totalPay = singleOrderObj.total;
        }
      }
      return {
        orders: finalOrders,
        total: totalPay,
        single,
        leftover: [],
        savingsVsSingle: single ? moneyRound(single.total - totalPay) : 0,
        exact: !!decoded.exact,
      };
    } catch {
      return null;
    }
  }


  // JS 等价回退：与 Rust/WASM 同一整数计价、容量组 MCMF 和精确锚点记忆化 DP 引擎。
  // 回退预算受固定工作量与状态数约束（不依赖墙钟，保证相同输入输出确定性可复现）。
  const JS_FALLBACK_SOLVER_OPTS = {
    exactMaxUnits: 80,
    exactMaxStates: 130_000,
    maxCompleted: 350_000,
    maxLeafOps: 30_000_000,
    maxNewSum: 1_000_000,
    maxPairs: 200_000_000,
  };

  function solveWithJsEngine(model) {
    const curCode = model && model.currencyCode ? String(model.currencyCode).toUpperCase() : String(state.currencyCode || '').toUpperCase();
    const decimals = ZERO_DECIMAL_CURRENCIES.has(curCode) ? 0 : 2;
    const solver = SOLVER_ENGINE.createSolver(model, {
      decimals,
      brandCodes: Array.from(CN_BRAND_PROMO_BRANDS),
      ...JS_FALLBACK_SOLVER_OPTS,
    });
    return solver.solveAll({ effortScale: 1 });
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
    const t0 = Date.now();
    const res = solveWithJsEngine(subModel);
    const orders = [];
    for (let j = 0; j < res.ordersFull.length; j++) {
      const counts = res.ordersFull[j];
      if (!counts || !counts.some((k) => k > 0)) continue;
      const pidx = res.chosenProf[j];
      const profP = pidx >= 0 ? subModel.profiles[pidx] : null;
      const ev = evaluateOrder(counts, subModel, profP ? [profP] : []);
      orders.push(buildOrderObject(subModel, activeItems, counts, ev));
    }
    // 最终不变量核验：件数守恒 + maxUses + 首单共享约束；若极端不符则逐件独立兜底（绝不折叠整单冒充方案）
    const ok = (() => {
      if (!orders.length) return false;
      const sums = new Array(activeItems.length).fill(0);
      const usage = {};
      let firstUsed = 0;
      for (const o of orders) {
        for (let i = 0; i < activeItems.length; i++) sums[i] += o.counts[i] || 0;
        if (o.code) {
          usage[o.code] = (usage[o.code] || 0) + 1;
          const p = subModel.profiles.find((x) => x.code === o.code);
          if (p && p.firstOrderOnly) firstUsed++;
        }
      }
      if (firstUsed > 1) return false;
      for (const p of subModel.profiles) if (p.maxUses > 0 && (usage[p.code] || 0) > p.maxUses) return false;
      for (let i = 0; i < activeItems.length; i++) if (sums[i] !== activeItems[i].qty) return false;
      return true;
    })();
    if (!ok) {
      orders.length = 0;
      const fc = activeItems.map((it) => it.qty);
      const evFc = evaluateOrder(fc, subModel);
      orders.push(buildOrderObject(subModel, activeItems, fc, evFc));
    }
    orders.sort((a, b) => b.listSubtotal - a.listSubtotal || b.total - a.total);
    let finalOrders = orders;
    let totalPay = moneyRound(orders.reduce((s, o) => s + o.total, 0));
    const fullCounts = activeItems.map((it) => it.qty);
    const singleEval = evaluateOrder(fullCounts, subModel);
    const single = singleEval && singleEval.feasible ? { ...singleEval } : null;
    if (single) {
      const sp = single.code ? subModel.profiles.find((p) => p.code === single.code) : null;
      const sEv = evaluateOrder(fullCounts, subModel, sp ? [sp] : []);
      const singleOrderObj = sEv && sEv.feasible ? buildOrderObject(subModel, activeItems, fullCounts, sEv) : null;
      if (singleOrderObj && (!orders.length || totalPay > singleOrderObj.total + 1e-6 || (orders.length > 1 && totalPay >= singleOrderObj.total - 1e-6))) {
        finalOrders = [singleOrderObj];
        totalPay = singleOrderObj.total;
      }
    }
    return {
      orders: finalOrders,
      total: totalPay,
      single,
      leftover,
      savingsVsSingle: single ? moneyRound(single.total - totalPay) : 0,
      exact: finalOrders === orders && ok ? !!res.exact : !!ok && finalOrders.length === orders.length ? !!res.exact : false,
      jsMs: Date.now() - t0,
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
    cartObserver = new MutationObserver((mutations) => {
      try {
        if (Array.isArray(mutations) && mutations.length > 0) {
          const hostEl = document.getElementById(HOST_ID);
          const allInsideSelf = hostEl && mutations.every((m) => (m.target === hostEl) || (hostEl.contains && hostEl.contains(m.target)));
          if (allInsideSelf) return;
        }
      } catch {}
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
      ? `中国区接口实测规则：折后税前付款额 ≤ 免税上限自动免税；标准免邮门槛优先取接口返回门槛（默认 ¥288，按券前小计判断）；品牌/低门槛活动免邮实测为 SKU 级活动、非全品牌通用，默认关闭（0）不虚报免邮，手动开启也仅对已确认参与活动的商品小计计门槛；未达免邮运费优先按当前车接口实测运费校准（无观测回退设置值，可手动改）。`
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
          <label class="cm-field" title="保守默认 0（关闭）。实测 iHerb 低门槛免邮为 SKU 级活动而非全 CGN/DRB 品牌通用；仅在手动确认活动规则后填写门槛，且模型只累计显式标记参与（qual）的非特价商品小计；填 0 关闭">
            <span class="cm-field-label">活动免邮（${isCN ? '默认关' : '关'}）</span>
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
    const scope = currentOptScope();
    const ttlMin = CACHE_TTL_CHOICES.includes(Number(opt.cacheTtlMin)) ? Number(opt.cacheTtlMin) : DEFAULT_CACHE_TTL_MIN;
    const scopeSelect = `
      <label class="cm-opt-note" style="display:block;margin:4px 0;">实测范围：
        <select data-field="optScope" data-focus-key="optScope" style="padding:3px 6px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;" ${opt.status === 'running' ? 'disabled' : ''}>
          <option value="cn" ${scope === 'cn' ? 'selected' : ''}>中国区相关优惠码（排除明确海外专属）</option>
          <option value="all" ${scope === 'all' ? 'selected' : ''}>全区全部优惠码（含海外专属码）</option>
        </select>
      </label>`;
    const ttlSelect = `
      <label class="cm-opt-note" style="display:inline-block;margin:4px 12px 4px 0;">缓存有效期：
        <select data-field="optCacheTtl" data-focus-key="optCacheTtl" style="padding:3px 6px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;">
          ${CACHE_TTL_CHOICES.map((m) => `<option value="${m}" ${m === ttlMin ? 'selected' : ''}>${m} 分钟${m === DEFAULT_CACHE_TTL_MIN ? '（默认）' : ''}</option>`).join('')}
        </select>
      </label>`;

    const timeStr = (ts) => {
      if (!ts) return '';
      try { return new Date(Number(ts)).toLocaleTimeString('zh-CN', { hour12: false }); } catch { return new Date(Number(ts)).toISOString().slice(11, 19); }
    };

    let body = scopeSelect + `<div>${ttlSelect}</div>`;
    body += `<p class="cm-opt-note" style="color:#475569;">打开面板/刷新页面只读未过期本地缓存（0 试码、不改码、不拆车）；需要实测请点击下方按钮。</p>`;

    if (opt.status === 'running') {
      const p = opt.progress || { done: 0, total: 0, code: '' };
      const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
      body += `
        <div class="cm-opt-progress">
          <div class="cm-opt-bar"><div class="cm-opt-bar-fill" id="cm-opt-bar-fill" style="width:${pct}%"></div></div>
          <p class="cm-opt-progress-text" id="cm-opt-progress">${esc(p.code || '正在准备…')}</p>
        </div>
        <button class="cm-apply-btn" data-action="opt-cancel" style="margin:6px 0;background:#dc2626;color:#fff;border-color:transparent;">取消实测并恢复原优惠码</button>`;
    } else {
      const runBtns = `
        <div style="display:flex;flex-wrap:wrap;gap:6px 14px;margin:4px 0 8px;">
          <button class="cm-link-btn" data-action="reoptimize">智能匹配（优先用缓存，补缺失/过期码）</button>
          <button class="cm-link-btn" data-action="opt-force">强制重测所选范围</button>
        </div>`;
      body += runBtns;

      if (opt.error) {
        body += `<p class="cm-warning">⚠ ${esc(opt.error)}</p>`;
      }
      if (opt.canceledNote) {
        body += `<p class="cm-warning" style="color:#b45309;">${esc(opt.canceledNote)}</p>`;
      }
      if (opt.notice) {
        body += `<p class="cm-opt-note" style="color:#0369a1;">${esc(opt.notice)}</p>`;
      }

      const ci = opt.cacheInfo;
      if (ci && ci.hit && model) {
        if (ci.offline) {
          body += `<p class="cm-opt-note" style="color:#15803d;">✓ 命中未过期本地缓存：缓存保存于 ${esc(timeStr(ci.savedAt))}（约 ${ci.ageMin} 分钟前，TTL ${ttlMin} 分钟内有效，含 ${ci.probeCount} 个探针）。本次刷新/打开仅离线本地求解，未发送试码请求、未修改优惠码、未执行拆车。</p>`;
        } else {
          body += `<p class="cm-opt-note" style="color:#15803d;">✓ 缓存已更新（保存于 ${esc(timeStr(ci.savedAt))}，TTL ${ttlMin} 分钟）：本轮复用新鲜缓存 ${ci.reuseCount != null ? ci.reuseCount : 0} 码，当前方案共基于 ${opt.probes.length} 个探针。</p>`;
        }
      } else if (ci && !ci.hit) {
        body += `<p class="cm-opt-note">${ci.hasEntry ? '本地缓存已过期或购物车价格/商品已变化，未自动实测。' : `当前范围暂无可用未过期缓存。`} 点击「智能匹配」或「强制重测」后开始实测。</p>`;
      }

      if (model && opt.probes.length) {
        const tierText = (p) => {
          if (!Array.isArray(p.tiers) || p.tiers.length === 0) return '';
          const parts = p.tiers.filter((t) => t.pct != null).map((t) => (t.min > 0 ? `满 ${formatMoney(t.min)} 享 ${t.pct}%` : `${t.pct}% 无门槛`));
          if (p.fixedOff > 0) parts.push(`固定减 ${formatMoney(p.fixedOff)}`);
          if (p.capAmount > 0) parts.push(`封顶 ${formatMoney(p.capAmount)}`);
          return parts.length ? `；规则：${parts.join(' / ')}` : '';
        };
        const validChips = model.profiles.map((p) => {
          const net = p.netDiscount != null ? p.netDiscount : moneyRound(p.totalBase - p.totalWith);
          const chipVal = (net <= 0.005 && p.codeFreeShip) ? '免邮' : ('-' + esc(formatMoney(net)));
          const title = `${p.code}：${net <= 0.005 && p.codeFreeShip ? '实测可触发免邮（商品小计无额外减免）' : `相对无券基线商品增量净省 ${formatMoney(net)}`}${tierText(p)}${p.summary ? `\n${p.summary}` : ''}`;
          return `<span class="cm-code-chip cm-code-ok" title="${esc(title)}">${esc(p.code)} <b>${chipVal}</b></span>`;
        }).join('');
        const invalidCount = (model.invalid || []).length;
        const invalidChips = (model.invalid || []).slice(0, 200).map((p) => {
          const title = `${p.code}：${p.reason || '不可用'}`;
          return `<span class="cm-code-chip cm-code-no" title="${esc(title)}">${esc(p.code)}</span>`;
        }).join('');
        const src = opt.catalogSources || { offers: 0, beeherb: 0 };
        const tested = model.profiles.length + invalidCount;
        const skipped = opt.skippedCodes || [];
        const skipNote = scope !== 'all' && skipped.length > 0 ? `；另有 ${skipped.length} 个明确海外/非中国地区码已预跳过（选「全区全部」可测）` : '';
        const srcNote = `优惠码来源：iHerb 活动页 ${src.offers || 0} 个 + beeherb.ru ${src.beeherb || 0} 个${src.bundled ? '（内置快照）' : ''}。绿色＝当前车实测有新增减免；灰色＝当前车不可用，不计入可用数、不进方案。`;
        body += `
          <p class="cm-opt-summary">当前范围（${scope === 'all' ? '全区全部' : '中国区相关'}）已实测 <strong>${tested}</strong> 个候选码：<strong>${model.profiles.length}</strong> 个实测可用（绿标），${invalidCount} 个当前车不可用（灰标）${esc(skipNote)}</p>
          <p class="cm-opt-note">${esc(srcNote)}</p>
          <div class="cm-code-chips">${validChips || '<span class="cm-opt-note">暂无可用优惠码</span>'}</div>
          ${invalidCount ? `<details style="margin-top:6px;"><summary class="cm-opt-note" style="cursor:pointer;">展开查看 ${invalidCount} 个当前车不可用码（灰标，仅作对照）</summary><div class="cm-code-chips" style="margin-top:6px;">${invalidChips}</div></details>` : ''}`;
      } else if (opt.status !== 'idle') {
        body += '<p class="cm-opt-note">尚未实测优惠码。选择范围后点击「智能匹配」（有缓存先复用）或「强制重测」。</p>';
      }

      const customList = (state.customCodes || []).length > 0
        ? `<p class="cm-opt-note">自定义优惠码：${(state.customCodes || []).map((c) => esc(c)).join('、')}</p>`
        : '';
      body += `
        ${customList}
        <div class="cm-code-add">
          <input type="text" id="cm-custom-code-input" data-focus-key="customCode" placeholder="添加自定义优惠码，例如 NEW20" maxlength="20" autocomplete="off">
          <button class="cm-link-btn" data-action="add-code">添加（不自动实测）</button>
        </div>`;
    }
    const restoreWarn = opt.restoreFailed
      ? '<p class="cm-warning">⚠ 未能自动恢复购物车原优惠码，请手动检查并重新应用原优惠码。</p>'
      : '';
    return `
      <section class="cm-section">
        <div class="cm-section-head">
          <h2>优惠码优化</h2>
          <p>手动触发、范围可选、未过期缓存秒级离线回放、实测可随时取消并恢复原码。</p>
        </div>
        ${restoreWarn}
        ${body}
      </section>`;
  }


  function renderOrderCard(order, idx, planCtx) {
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
      if (order.shipBasis === 'code') {
        shipDetail = '优惠码实测触发免邮（使用该码且达券门槛时运费免除）';
      } else if (order.shipBasis === 'brand') {
        shipDetail = `确认参与活动的普通商品券前小计 ${formatMoney(regularBase)} ≥ 活动门槛 ${formatMoney(model.brandPromoMin || 0)}`;
      } else {
        shipDetail = `券前小计 ${formatMoney(order.baseSubtotal)} ≥ ${formatMoney(model.freeShippingMin)}`;
      }
    } else {
      shipDetail = `券前小计 ${formatMoney(order.baseSubtotal)} 未达 ${formatMoney(model.freeShippingMin)}`;
      if (isCN && Number(model.brandPromoMin) > 0) {
        shipDetail += `；活动门槛 ${formatMoney(model.brandPromoMin)}（确认参与的非特价商品券前 ${formatMoney(regularBase)}）`;
      } else if (isCN && model.brandPromoSuppressed) {
        shipDetail += '；接口实测运费与活动免邮冲突，已关闭活动免邮假设';
      }
      shipDetail += '，按预估/校准运费计入';
      if (isCN && model.baselineTaxed) shipDetail += '；注意：接口当前基线车税项为 ' + formatMoney(model.baselineDutyRaw) + '（已计税口径），模型免税按阈值估算仅供参考';
    }
    breakdown.push(`<div class="cm-breakdown-row"><span>运费（${esc(shipDetail)}）</span><span>${order.shipping > 0 ? esc(formatMoney(order.shipping)) : '免费'}</span></div>`);
    breakdown.push(`<div class="cm-breakdown-row cm-total"><span>预计实付</span><span>${esc(formatMoney(order.total))}</span></div>`);
    const isSinglePlan = !!(planCtx && planCtx.singlePlan);
    const notBetter = !!(planCtx && planCtx.planNotBetter);
    const limitBlocked = order.shipLimitOk === false;
    const btnLabel = isPending ? '应用中…'
      : (limitBlocked ? '超出单包承运上限，不可应用'
        : (notBetter ? '保持现状更划算，无需应用'
          : (isSinglePlan ? (order.code ? `应用整单优惠码 ${esc(order.code)}` : '应用整单优惠') : (order.code ? `应用此拆分（用码 ${esc(order.code)}）` : '应用此拆分'))));
    return `
      <div class="cm-cart">
        <div class="cm-cart-head">
          <span class="cm-cart-title">${isSinglePlan ? '整单方案' : `拆单 ${idx + 1}`} ${codeBadge}</span>
          <span class="cm-cart-total">${esc(formatMoney(order.total))}</span>
        </div>
        <ul class="cm-cart-items">${rows}</ul>
        <div class="cm-breakdown">${breakdown.join('')}</div>
        ${limitBlocked ? '<p class="cm-warning">⚠ 此单超出承运商重量/金额上限，无法正常发货，请勿按此应用。</p>' : ''}
        <button class="cm-apply-btn" data-action="apply" data-cart-idx="${idx}" ${busy || opt.dirty || opt.partial || notBetter || limitBlocked ? 'disabled' : ''}>${btnLabel}</button>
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
    const curTotal = opt.initialCart && Number.isFinite(Number(opt.initialCart.cartTotal)) ? Number(opt.initialCart.cartTotal) : null;
    const planNotBetter = curTotal != null && Number(plan.total) >= curTotal - 0.005;
    if (planNotBetter) {
      warnings.push('按当前实测计算，该方案预计实付不比你保持当前购物车原样（含已生效原券）更便宜。为避免白拆或丢掉原优惠，已禁用自动应用按钮；如商品或活动刚变动请点「强制重测」。');
    }
    const shipLimitNote = (Number(model.shipMaxWeightKg) > 0 || Number(model.shipMaxAmount) > 0)
      ? `已按承运商单包配送上限建模${Number(model.shipMaxWeightKg) > 0 ? `：单包重量 ≤ ${model.shipMaxWeightKg} 公斤` : ''}${Number(model.shipMaxAmount) > 0 ? `、金额 ≤ ${formatMoney(model.shipMaxAmount)}` : ''}，超限包裹不纳入可下单方案。`
      : '';
    const savingsParts = [];
    if (curTotal != null) {
      const cur = curTotal;
      if (cur > plan.total + 0.005) savingsParts.push(`比当前购物车省 <strong>${esc(formatMoney(cur - plan.total))}</strong>`);
    }
    if (plan.single && plan.single.total > plan.total + 0.005) {
      savingsParts.push(`比整单最优省 <strong>${esc(formatMoney(plan.single.total - plan.total))}</strong>`);
    }
    const allExempt = model.isCN && plan.orders.length > 0 && plan.orders.every((o) => o.exempt);
    const allFreeShip = plan.orders.length > 0 && plan.orders.every((o) => o.freeShip);
    const summary = `共 ${plan.orders.length} 单 · 预计实付 <strong>${esc(formatMoney(plan.total))}</strong>${allExempt ? ' · 全部免税' : ''}${allFreeShip ? ' · 全部免邮' : ''}${savingsParts.length ? ` · ${savingsParts.join(' · ')}` : ''}${plan.exact ? ' · 已全局精确求解' : ' · 多起点优化求解'}`;
    const warningHtml = warnings.map((w) => `<p class="cm-warning">${esc(w)}</p>`).join('');
    const cards = plan.orders.map((o, idx) => renderOrderCard(o, idx, { singlePlan: plan.orders.length === 1, planNotBetter })).join('');
    return `
      <section class="cm-section">
        <div class="cm-section-head">
          <h2>${plan.orders.length === 1 ? '整单最优用券方案（无需拆单）' : '最优拆单 + 优惠码方案'}</h2>
          <p>${summary}</p>
          ${shipLimitNote ? `<p class="cm-opt-note">${esc(shipLimitNote)}</p>` : ''}
        </div>
        ${warningHtml}
        ${opt.partial ? '<p class="cm-warning" style="color:#b45309;font-weight:600;">⚠ 当前为部分实测结果（未覆盖所选范围全部候选码），仅供参考且已禁用直接应用；请点「智能匹配」补测剩余候选码。</p>' : ''}
        ${opt.dirty && !opt.partial ? '<p class="cm-warning" style="color:#b91c1c;font-weight:600;">⚠ 方案已过期标灰：购物车商品价格/数量或实测范围已变化，不可直接应用。请点击「智能匹配」或「强制重测」更新方案。</p>' : ''}
        <div class="cm-carts" style="${opt.dirty ? 'opacity:0.5;filter:grayscale(0.85);' : ''}">${cards}</div>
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
          <div id="cm-top-region">${renderLastApply()}${renderLastRestore()}${renderParked()}</div>
          <div id="cm-opt-region">${renderOptimizerSection()}</div>
          <div id="cm-settings-region">${renderSettings()}</div>
          <div id="cm-items-region">${renderItems()}</div>
          <div id="cm-plan-region">${renderPlanSection()}</div>
          <div id="cm-veil-region">${busy ? renderVeil() : ''}</div>
        </div>
      </aside>`;
  }

  function getPillLabel() {
    const plan = state.optimizer.plan;
    const count = plan && plan.orders ? plan.orders.length : 0;
    if (state.items.length === 0) return '未检测到商品';
    if (state.optimizer.status === 'running') return '正在优化…';
    if (count > 0) return `${count} 单 · ${formatMoney(plan.total)}`;
    return '暂无方案';
  }

  function renderPill() {
    return `
      <button class="cm-pill" data-action="restore" title="打开智能拆单面板" aria-label="打开智能拆单面板">
        ${LOGO_SVG}
        <span class="cm-pill-label">iHerb 智能拆单</span>
        <span class="cm-pill-count">${esc(getPillLabel())}</span>
      </button>`;
  }

  function computeRegionHtml() {
    const busy = !!(state.applying && state.applying.status === 'pending') || state.restoring;
    return {
      top: renderLastApply() + renderLastRestore() + renderParked(),
      opt: renderOptimizerSection(),
      settings: renderSettings(),
      items: renderItems(),
      plan: renderPlanSection(),
      veil: busy ? renderVeil() : '',
      busy: String(busy),
    };
  }

  function restoreFocusInRegion(regionEl, key) {
    if (!regionEl || !key) return;
    const el = regionEl.querySelector(`[data-focus-key="${key}"]`);
    if (el) { try { el.focus(); } catch {} }
  }

  // 骨架一次创建：.cm-panel/.cm-pill 只在挂载或胶囊↔面板模式切换时创建一次，入场动画自然只播一次；
  // 之后只按字符串差异局部替换子区域，运行中绝不重写 #cm-opt-region（进度/取消按钮身份不变）和 #cm-plan-region。
  function renderUI() {
    if (!state.mounted || !state.rootEl) return;
    const root = state.rootEl;
    if (state.minimized) {
      if (state.uiMode !== 'pill' || !root.querySelector('.cm-pill')) {
        root.innerHTML = renderPill();
        state.uiMode = 'pill';
        state.uiRegionCache = null;
      } else {
        const lbl = root.querySelector('.cm-pill-count');
        const next = getPillLabel();
        if (lbl && lbl.textContent !== next) lbl.textContent = next;
      }
      return;
    }
    const next = computeRegionHtml();
    if (state.uiMode !== 'panel' || !root.querySelector('.cm-panel') || !root.querySelector('#cm-opt-region')) {
      root.innerHTML = renderPanel();
      state.uiMode = 'panel';
      state.uiRegionCache = next;
      state.uiLastStatus = state.optimizer.status;
      return;
    }
    const cache = state.uiRegionCache || {};
    const prevStatus = state.uiLastStatus;
    const nowStatus = state.optimizer.status;
    const running = nowStatus === 'running';
    const statusChanged = prevStatus !== nowStatus;

    const active = state.shadow ? state.shadow.activeElement : null;
    const focusKey = active && active.getAttribute ? active.getAttribute('data-focus-key') : null;
    const settingsFocused = !!(active && active.getAttribute && ['taxFreeMax', 'freeShippingMin', 'shippingFee', 'brandPromoMin'].includes(active.getAttribute('data-field')));

    const writeRegion = (key, id, val, skip) => {
      if (skip) return;
      if (cache[key] === val) return;
      const region = root.querySelector('#' + id);
      if (!region) return;
      const insideFocus = active && region.contains(active) ? focusKey : null;
      region.innerHTML = val;
      if (insideFocus) restoreFocusInRegion(region, insideFocus);
      cache[key] = val;
    };

    // 运行期间 #cm-opt-region、#cm-plan-region、#cm-items-region 一律不重写；仅状态切换进/出 running 时更新一次
    writeRegion('top', 'cm-top-region', next.top, running && !statusChanged);
    writeRegion('opt', 'cm-opt-region', next.opt, running && !statusChanged);
    writeRegion('settings', 'cm-settings-region', next.settings, settingsFocused);
    writeRegion('items', 'cm-items-region', next.items, running && !statusChanged);
    writeRegion('plan', 'cm-plan-region', next.plan, running && !statusChanged);
    writeRegion('veil', 'cm-veil-region', next.veil, false);

    const body = root.querySelector('.cm-body');
    if (body && body.getAttribute('aria-busy') !== next.busy) body.setAttribute('aria-busy', next.busy);
    state.uiRegionCache = cache;
    state.uiLastStatus = nowStatus;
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
      refreshCart(true, false);
    } else if (action === 'reoptimize') {
      // 手动「智能匹配」：优先复用未过期缓存，只补测缺失/过期码，可随时取消
      runOptimizer({ scope: currentOptScope(), forceProbe: false, forceCatalog: false });
    } else if (action === 'opt-force') {
      // 手动「强制重测」：忽略缓存重新实测当前所选范围
      runOptimizer({ scope: currentOptScope(), forceProbe: true, forceCatalog: true });
    } else if (action === 'opt-cancel') {
      cancelProbeRun();
    } else if (action === 'add-code') {
      addCustomCode();
    } else if (action === 'apply') {
      const idx = Number(target.getAttribute('data-cart-idx'));
      if (Number.isInteger(idx) && !state.optimizer.dirty) applySplit(idx);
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
    state.optimizer.notice = `已添加自定义码 ${value}（不会自动实测）。请点击「智能匹配」或「强制重测」后让它进入方案计算。`;
    renderUI();
  }

  function onShadowInput(e) {
    const t = e.target;
    if (!t || typeof t.getAttribute !== 'function') return;
    const field = t.getAttribute('data-field');
    const opt = state.optimizer;
    if (field === 'optScope') {
      // select 一次选择只响应 change（原 input+change 双绑会触发两次并发跨桥回放）
      if (e.type !== 'change') return;
      const v = String(t.value || '').trim();
      applyScopeSelection(v);
      return;
    }
    if (field === 'optCacheTtl') {
      if (e.type !== 'change') return;
      const m = Number(t.value);
      opt.cacheTtlMin = CACHE_TTL_CHOICES.includes(m) ? m : DEFAULT_CACHE_TTL_MIN;
      tryOfflineCacheReplay(true).catch(() => {});
      return;
    }
    if (field !== 'taxFreeMax' && field !== 'freeShippingMin' && field !== 'shippingFee' && field !== 'brandPromoMin') return;
    if (String(t.value == null ? '' : t.value).trim() === '') return;
    const raw = Number(t.value);
    state.settings[field] = Number.isFinite(raw) && raw >= 0 ? raw : 0;
    if (field === 'brandPromoMin') state.settings.brandPromoManual = true;
    if (field === 'freeShippingMin') state.settings.freeShippingManual = true;
    if (field === 'shippingFee') state.settings.shippingFeeManual = true;
    if (state.settingsMap) state.settingsMap[state.currencyCode] = { ...state.settings };
    saveSettingsDebounced();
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
        shadow.addEventListener('change', onShadowInput);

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
    if (state.optimizer.status === 'running' && state.optimizer.abortController) {
      state.optimizer.cancelRequested = true;
      try { state.optimizer.abortController.abort(); } catch {}
    }
    mountToken += 1;
    state.mounting = false;
    if (cartObserver) {
      cartObserver.disconnect();
      cartObserver = null;
    }
    cartObserverTarget = null;
    if (progressPaintTimer) { clearTimeout(progressPaintTimer); progressPaintTimer = null; }
    state.uiMode = 'none';
    state.uiRegionCache = null;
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
      if (msg && msg.type === 'get-opt-status') {
        sendResponse({ ok: true, type: 'get-opt-status', scope: currentOptScope(), status: state.optimizer.status });
        return true;
      }
      if (msg && msg.type === 'set-opt-scope') {
        const nextScope = msg.scope === 'all' ? 'all' : 'cn';
        if (state.optimizer.status === 'running') {
          sendResponse({ ok: false, type: 'set-opt-scope', running: true, scope: currentOptScope(), error: '实测进行中不可切换范围，请先取消或等待完成。' });
          return true;
        }
        applyScopeSelection(nextScope).then(() => {
          if (state.mounted && state.rootEl) {
            const sel = state.rootEl.querySelector('select[data-field="optScope"]');
            if (sel && sel.value !== nextScope) sel.value = nextScope;
          }
        });
        sendResponse({ ok: true, type: 'set-opt-scope', scope: nextScope });
        return true;
      }
      if (msg && msg.type === 'optimize-with-scope') {
        const scope = msg.scope === 'all' ? 'all' : 'cn';
        const forceProbe = !!msg.forceProbe;
        // 启动等待链期间状态仍是 idle：用 pendingStart 锁拒绝连点产生多条并发启动链
        if (popupStartPending || state.optimizer.status === 'running') {
          sendResponse({ ok: true, type: 'optimize-with-scope', accepted: false, running: true, scope: currentOptScope(), forceProbe });
          return true;
        }
        popupStartPending = true;
        sendResponse({ ok: true, type: 'optimize-with-scope', accepted: true, scope, forceProbe });
        (async () => {
          try {
            if (!state.mounted) {
              mountOverlay();
              for (let i = 0; i < 50 && (state.mounting || !state.mounted); i++) {
                await new Promise((r) => setTimeout(r, 100));
              }
            }
            await new Promise((r) => setTimeout(r, 300));
            await runOptimizer({ scope, forceProbe, forceCatalog: forceProbe });
          } catch (err) {
            try { state.optimizer.error = String((err && err.message) || err); state.optimizer.status = 'error'; if (state.mounted) renderUI(); } catch {}
          } finally {
            popupStartPending = false;
          }
        })();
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
      PROBE_CACHE_KEY,
      DEFAULT_CACHE_TTL_MIN,
      CACHE_TTL_CHOICES,
      cmCartFingerprint,
      cmBuildCacheKey,
      cmPruneProbe,
      cmPruneBaseCart,
      cmBuildEntry,
      cmDiffProbes,
      cmProbeFresh,
      cmEntryFresh,
      cmEvictLru,
      cmMatchesBaseline,
      cmTtlMs,
      cmSelectCandidates,
      cmByteSize,
      cmNormalizeLineItems,
      cancelProbeRun,
      tryOfflineCacheReplay,
      currentOptScope,
      getContentWasmCore,
      runContentWasmLocal,
      sleepAbortable,
      bytesToBase64,
      base64ToBytes,
      parseTiersFromText,
      parseShortfallThreshold,
      collectCandidateCodes,
      cleanupLegacyProbeCache,
      renderUI,
      renderOptimizerProgress,
      recoverPendingMarker,
      writePendingMarker,
      loadSettings,
      parseThresholdText,
      parsePercentText,
      parseMaxUsesFromText,
      parseFirstOrderOnly,
      isRegionRestrictedForCN,
      cmShouldSkipCandidateForCN,
      cmCandidateRegionExempt,
      restoreCachedEntryToOptimizer,
      applyScopeSelection,
      parseBeeherbHtml,
      applySplit,
      CACHE_SCHEMA_VERSION,
      REGION_FILTER_RULE_VERSION,
      getState: () => state,
    };
  } catch {}

  async function boot() {
    try { await cleanupLegacyProbeCache(); } catch {}
    try { await tryRecoverPendingCoupon(); } catch {}
    tryAutoReopen();
  }
  boot();
})();
