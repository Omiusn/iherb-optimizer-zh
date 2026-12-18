// 逻辑单元测试：加载 content.js（带最小 DOM/Chrome 桩）测试价格解析与拆单算法
const fs = require('node:fs');
const vm = require('node:vm');

const code = fs.readFileSync(process.argv[2], 'utf8');

const sandbox = {
  console,
  setTimeout, clearTimeout,
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  chrome: {
    runtime: { onMessage: { addListener() {} } },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  },
  document: {
    cookie: '',
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  },
  location: { href: 'https://checkout2.iherb.com/cart', reload() {} },
  getComputedStyle: () => ({ textDecorationLine: '', visibility: 'visible', display: 'block' }),
  URLSearchParams,
  Intl,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.window.addEventListener = () => {};

vm.createContext(sandbox);
vm.runInContext(code, sandbox);

const api = sandbox.__cartMaker;
if (!api) throw new Error('__cartMaker not exposed');
const { parseMoney, parseNumeric, formatMoney, buildPlan } = api;

let failures = 0;
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log('PASS', name);
  } else {
    failures += 1;
    console.log('FAIL', name, '=>', a, 'expected', e);
  }
}

// ---------- parseNumeric ----------
eq('num 1,890', parseNumeric('1,890'), 1890);
eq('num 12.34', parseNumeric('12.34'), 12.34);
eq('num 12,34', parseNumeric('12,34'), 12.34);
eq('num 1.234,56', parseNumeric('1.234,56'), 1234.56);
eq('num 1,234.56', parseNumeric('1,234.56'), 1234.56);
eq('num 1 890,50', parseNumeric('1 890,50'), 1890.5);
eq('num 1,234,567', parseNumeric('1,234,567'), 1234567);
eq('num 0,99', parseNumeric('0,99'), 0.99);

// ---------- parseMoney ----------
const ctxJpy = { currencyCode: 'JPY', currencySymbol: '¥', locale: 'zh-CN' };
const ctxCny = { currencyCode: 'CNY', currencySymbol: '¥', locale: 'zh-CN' };
const ctxUsd = { currencyCode: 'USD', currencySymbol: '$', locale: 'en-US' };
const ctxEur = { currencyCode: 'EUR', currencySymbol: '€', locale: 'de-DE' };

function pm(text, ctx) {
  const r = parseMoney(text, ctx);
  return r ? { amount: r.amount, currency: r.currency, symbol: r.symbol, negative: r.negative } : null;
}

eq('JPY ¥1,890', pm('¥1,890', ctxJpy), { amount: 1890, currency: 'JPY', symbol: '¥', negative: false });
eq('JPY ¥ 2,142', pm('¥ 2,142', ctxJpy), { amount: 2142, currency: 'JPY', symbol: '¥', negative: false });
eq('JPY full-width ￥3,253', pm('￥3,253', ctxJpy), { amount: 3253, currency: 'JPY', symbol: '￥', negative: false });
eq('CNY ¥1,890', pm('¥1,890', ctxCny), { amount: 1890, currency: 'CNY', symbol: '¥', negative: false });
eq('CNY ¥99.50', pm('¥99.50', ctxCny), { amount: 99.5, currency: 'CNY', symbol: '¥', negative: false });
eq('USD $12.34', pm('$12.34', ctxUsd), { amount: 12.34, currency: 'USD', symbol: '$', negative: false });
eq('USD $1,234.56', pm('$1,234.56', ctxUsd), { amount: 1234.56, currency: 'USD', symbol: '$', negative: false });
eq('EUR 12,34 €', pm('12,34 €', ctxEur), { amount: 12.34, currency: 'EUR', symbol: '€', negative: false });
eq('EUR 1.234,56 €', pm('1.234,56 €', ctxEur), { amount: 1234.56, currency: 'EUR', symbol: '€', negative: false });
eq('EUR € 1.234,56', pm('€ 1.234,56', ctxEur), { amount: 1234.56, currency: 'EUR', symbol: '€', negative: false });
eq('ILS ₪ 45.90', pm('₪ 45.90', { currencyCode: 'ILS', locale: 'he-IL' }), { amount: 45.9, currency: 'ILS', symbol: '₪', negative: false });
eq('HKD HK$ 120.00', pm('HK$ 120.00', { currencyCode: 'HKD' }), { amount: 120, currency: 'HKD', symbol: 'HK$', negative: false });
eq('BRL R$ 99,90', pm('R$ 99,90', { currencyCode: 'BRL' }), { amount: 99.9, currency: 'BRL', symbol: 'R$', negative: false });
eq('USD code prefix', pm('USD 12.34', { currencyCode: 'USD' }), { amount: 12.34, currency: 'USD', symbol: '$', negative: false });
eq('CNY code suffix', pm('99.00 CNY', { currencyCode: 'USD' }), { amount: 99, currency: 'CNY', symbol: '¥', negative: false });
eq('negative discount', pm('-¥629', ctxJpy), { amount: 629, currency: 'JPY', symbol: '¥', negative: true });
eq('two prices concatenated', pm('¥1,890¥2,519', ctxJpy), { amount: 1890, currency: 'JPY', symbol: '¥', negative: false });
eq('non money text', pm('240 粒素食胶囊', ctxJpy), null);
eq('product code text', pm('产品代码: CGN-00932', ctxJpy), null);
eq('title with 1,000 mg', pm('Vitamin C 1,000 mg', ctxUsd), null);

// ---------- formatMoney ----------
eq('fmt JPY', formatMoney(3779, ctxJpy), '¥3,779');
eq('fmt JPY frac', formatMoney(1889.5, ctxJpy), '¥1,890');
eq('fmt USD', formatMoney(12.5, ctxUsd), '$12.50');
eq('fmt CNY', formatMoney(1234.5, ctxCny), '¥1,234.50');
eq('fmt EUR', formatMoney(1234.56, ctxEur), '€1,234.56');

// ---------- buildPlan ----------
const item = (id, price, qty, hasPrice = true) => ({
  id, name: id, qty, unitPrice: price, lineTotal: price * qty, hasPrice,
});

// 1) 简单两件商品，5000/3000 → 2 个拆单
{
  const items = [item('A', 1889.5, 2), item('B', 3253, 1)];
  const plan = buildPlan(items, { taxFreeMax: 5000, freeShippingMin: 3000 });
  eq('plan1 carts count', plan.carts.length, 2);
  eq('plan1 top total', plan.carts[0].total, 3779);
  eq('plan1 second total', plan.carts[1].total, 3253);
  eq('plan1 leftover', plan.leftover.length, 0);
  eq('plan1 warnings', plan.warnings.length, 0);
}

// 2) 数量 3 拆分 2+1，出现 leftover
{
  const items = [item('A', 1889.5, 3), item('B', 3253, 1)];
  const plan = buildPlan(items, { taxFreeMax: 5000, freeShippingMin: 3000 });
  eq('plan2 carts count', plan.carts.length, 2);
  eq('plan2 first qty', plan.carts[0].items.find((x) => x.id === 'A').qty, 2);
  eq('plan2 leftover count', plan.leftover.length, 1);
  eq('plan2 leftover qty', plan.leftover[0].qty, 1);
  eq('plan2 warnings', plan.warnings.length, 1);
}

// 3) 免邮合并：两个小件合并后达到免邮
{
  const items = [item('A', 2000, 1), item('B', 2500, 1), item('C', 9000, 1)];
  const plan = buildPlan(items, { taxFreeMax: 5000, freeShippingMin: 3500 });
  // A+B=4500 达标；C 超上限进 leftover
  eq('plan3 carts count', plan.carts.length, 1);
  eq('plan3 cart total', plan.carts[0].total, 4500);
  eq('plan3 leftover ids', plan.leftover.map((x) => x.id), ['C']);
  eq('plan3 warnings len', plan.warnings.length, 1);
}

// 4) 凑不满免邮 → leftover
{
  const items = [item('A', 2000, 1), item('B', 1000, 1)];
  const plan = buildPlan(items, { taxFreeMax: 5000, freeShippingMin: 3500 });
  eq('plan4 carts', plan.carts.length, 0);
  eq('plan4 leftover qty', plan.leftover.reduce((n, x) => n + x.qty, 0), 2);
  eq('plan4 warnings len', plan.warnings.length, 1);
}

// 5) 未识别价格的商品不参与拆单并告警
{
  const items = [item('A', 2000, 1), item('X', 0, 2, false)];
  const plan = buildPlan(items, { taxFreeMax: 5000, freeShippingMin: 1000 });
  eq('plan5 carts count', plan.carts.length, 1);
  eq('plan5 leftover len', plan.leftover.length, 0);
  eq('plan5 warning has unpriced', /未能识别价格/.test(plan.warnings[0]), true);
}

// 6) 免邮下限高于免税上限
{
  const items = [item('A', 2000, 1)];
  const plan = buildPlan(items, { taxFreeMax: 1000, freeShippingMin: 2000 });
  eq('plan6 carts', plan.carts.length, 0);
  eq('plan6 warn has range', plan.warnings.some((w) => /免邮下限高于免税上限/.test(w)), true);
}

console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
