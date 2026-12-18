// 离线测试：用用户截图中的 18 个商品（券前合计 1795.57）验证新求解器
const fs = require('node:fs');
const vm = require('node:vm');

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

// 截图中的 18 个商品：行项目小计（券前价）/件数；CGN 标记用于品牌码资格
const rows = [
  [58.87, 1, true], [57.79, 1, true], [131.47, 1, false], [80.65, 1, true], [35.07, 1, false],
  [64.75, 2, true], [49.36, 1, false], [362.95, 2, true], [70.79, 1, false], [36.22, 1, true],
  [37.29, 1, true], [131.16, 1, true], [105.89, 1, true], [66.75, 1, false], [75.58, 1, false],
  [103.44, 1, true], [144.24, 1, false], [183.30, 2, true],
];
const items = rows.map(([line, qty, cgn], i) => {
  const baseUnit = line / qty;
  return {
    id: 'p-' + (1000 + i), pid: String(1000 + i), name: 'Item' + (i + 1) + (cgn ? ' (CGN)' : ''),
    qty, listUnit: baseUnit, baseUnit, brandCode: cgn ? 'CGN' : 'NOW',
  };
});
const totalBase = items.reduce((s, it) => s + it.baseUnit * it.qty, 0);
console.log('items:', items.length, 'units:', items.reduce((s, it) => s + it.qty, 0), 'totalBase:', totalBase.toFixed(2));

function tierProfile(code, tiers, eligibleFn, opts = {}) {
  return {
    code, rateModel: true, tiers,
    eligible: items.map(eligibleFn),
    unitPrice: items.map((it) => it.baseUnit),
    threshold: Math.min(...tiers.map((t) => t.min)),
    appliedPct: tiers[tiers.length - 1].pct,
    firstOrderOnly: !!opts.firstOrderOnly,
    maxUses: opts.maxUses || 0,
    totalDiscount: 0, totalBase, totalWith: totalBase, netDiscount: 0, summary: '', meta: {},
  };
}

const model = {
  items,
  isCN: true,
  currencyCode: 'CNY',
  taxRate: 0.13,
  taxFreeMax: 384,
  freeShippingMin: 288,
  shippingFee: 20,
  profiles: [
    tierProfile('25SFQ4', [{ min: 268.03, pct: 15 }, { min: 402.04, pct: 25 }], () => true),
    tierProfile('HAYLEY25', [{ min: 469.05, pct: 25 }], () => true),
    tierProfile('DEC26HB', [{ min: 0, pct: 25 }], (_, i) => rows[i][2] === true),
    tierProfile('GOLDCN', [{ min: 500, pct: 10 }], () => true),
    tierProfile('GOLD100', [{ min: 670.07, pct: 10 }], () => true),
    tierProfile('GOLD120', [{ min: 804.08, pct: 10 }], () => true),
  ],
  invalid: [],
  conditionals: [],
};

const t0 = Date.now();
const plan = api.optimizePartition(model);
const elapsed = Date.now() - t0;
console.log('elapsed ms:', elapsed, 'exact:', plan.exact, 'orders:', plan.orders.length, 'total:', plan.total, 'single:', plan.single && plan.single.total);
for (const [idx, o] of plan.orders.entries()) {
  const codes = (o.code || '无');
  console.log(`Order ${idx + 1}: total=${o.total} list=${o.listSubtotal} base=${o.baseSubtotal} gross=${o.gross} preTax=${o.preTax} exempt=${o.exempt} freeShip=${o.freeShip} code=${codes}`);
  console.log('   items:', o.items.map((it) => `${it.pid}x${it.qty}=${it.lineTotal}`).join(', '));
}
let checks = 0;
for (const o of plan.orders) {
  if (o.preTax > 384 + 1e-6) console.log('  WARN taxable order', o.preTax);
  if (o.listSubtotal + 1e-6 < 288) console.log('  WARN non-free-ship order list=', o.listSubtotal);
  if (o.exempt) checks++;
}
console.log('exempt orders:', checks, '/', plan.orders.length);
const codeSet = new Set(plan.orders.map((o) => o.code));
console.log('distinct codes:', Array.from(codeSet));
