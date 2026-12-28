// v2.8.2 优惠码商品适用范围误判回归测试（GitHub Issue #1：DRB7Q4 非适用商品被标绿可用）
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert');

const contentPath = process.argv[2];
if (!contentPath) throw new Error('Usage: node tests/test_v282_coupon_eligibility.js extension/content.js');
const code = fs.readFileSync(contentPath, 'utf8');

function createEnv() {
  const sandbox = {
    console, setTimeout, clearTimeout,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    chrome: {
      runtime: { onMessage: { addListener() {} }, sendMessage: async () => null },
      storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    },
    document: {
      cookie: '', querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
      documentElement: { setAttribute() {}, getAttribute: () => null },
    },
    location: { href: 'https://checkout3.iherb.com/cart', reload() {} },
    getComputedStyle: () => ({ textDecorationLine: '', visibility: 'visible', display: 'block' }),
    URLSearchParams, Intl, TextEncoder, TextDecoder,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.addEventListener = () => {};
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const api = sandbox.__cartMaker;
  api.getState().currencyCode = 'CNY';
  api.getState().optimizer.fxRates = {};
  return { api, state: api.getState() };
}

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'issue1-cgn-lex-probes.json'), 'utf8'));
const settings = { taxFreeMax: 384, freeShippingMin: 288, shippingFee: 20 };
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('PASS ' + name); }
  catch (e) { console.error('FAIL ' + name + '\n  ' + (e && e.stack || e)); process.exitCode = 1; }
}

test('Issue #1 真 fixture：只有接口实测通过的 YR26END / 25SFQ4 进可用池，DRB7Q4 等 8 个失败码全部标不可用', () => {
  const { api, state } = createEnv();
  state.optimizer.catalogMetas = fixture.catalogMetas;
  const m = api.buildModelFromProbes(fixture.baseCart, fixture.probes, settings);
  const validCodes = m.profiles.map((p) => p.code).sort();
  assert.deepStrictEqual(Array.from(validCodes), ['25SFQ4', 'YR26END'],
    `可用池必须只含实测通过的券，实际为 ${JSON.stringify(validCodes)}`);
  assert.strictEqual(m.profiles.length, 2, '可用数必须为 2（UI 直接读 model.profiles.length）');
  assert.strictEqual(m.invalid.length, 8, '8 个实测失败码必须全部进入不可用列表（UI 直接读 model.invalid.length）');
  assert.strictEqual(m.profiles.some((p) => p.isConditional), false, '可用候选池中不得混入任何 isConditional 折算项');
});

test('通用 eligibleMessage「您尚未满足促销条件」绝不能把品牌不适用券 DRB7Q4 误判为只差门槛', () => {
  const { api, state } = createEnv();
  state.optimizer.catalogMetas = { DRB7Q4: { title: "Doctor's Best 30% 优惠", desc: '30% 折扣' } };
  const p = fixture.probes.find((x) => x.code === 'DRB7Q4');
  const m = api.buildModelFromProbes(fixture.baseCart, [p], settings);
  assert.strictEqual(m.profiles.length, 0, '品牌不适用券即使文案带 30% 也绝不进可用池');
  assert.strictEqual(m.invalid.length, 1);
  assert.ok(/部分商品不符合优惠资格/.test(m.invalid[0].reason), `不可用原因须是接口真实原因，实际：${m.invalid[0].reason}`);
});

test('设备专享券与送货地区限制券即使有「offers over」分档文案也不进可用池', () => {
  const { api, state } = createEnv();
  state.optimizer.catalogMetas = fixture.catalogMetas;
  const codes = ['GCCAPP', '25GHASSAN', 'END20'];
  const ps = fixture.probes.filter((x) => codes.includes(x.code));
  const m = api.buildModelFromProbes(fixture.baseCart, ps, settings);
  assert.strictEqual(m.profiles.length, 0, `设备/地区限制券不得入可用池：${m.profiles.map((p) => p.code)}`);
  assert.deepStrictEqual(Array.from(m.invalid.map((x) => x.code)).sort(), codes.slice().sort());
});

test('当前整单实测未过门槛的券（含探针 subTotal 缺失与短差文案）绝不进拆单候选，求解器拆单不使用它们', () => {
  const { api, state } = createEnv();
  state.optimizer.catalogMetas = fixture.catalogMetas;
  const ps = fixture.probes.slice(); // 2 valid + 8 invalid
  const m = api.buildModelFromProbes(fixture.baseCart, ps, settings);
  const allowed = new Set(['YR26END', '25SFQ4']);
  const plan = api.optimizePartition(m);
  for (const o of plan.orders) {
    assert.ok(!o.code || allowed.has(o.code), `拆单分配了未通过实测的券 ${o.code}`);
    assert.ok(!o.profiles || o.profiles.every((p) => allowed.has(p.code)), '拆单内部 profiles 也只能来自实测可用池');
  }
  // 仅含失败码时，拆单绝不能给出任何带优惠码的方案
  const onlyFail = api.buildModelFromProbes(fixture.baseCart, fixture.probes.filter((p) => !allowed.has(p.code)), settings);
  const planFailOnly = api.optimizePartition(onlyFail);
  assert.ok(planFailOnly.orders.every((o) => !o.code), '没有任何实测可用券时拆单订单必须全部无券（不得伪造折扣）');
});

test('灰标不可用项不带伪造净减额字段；可用项折扣总额严格来自接口实测 rawAmount', () => {
  const { api, state } = createEnv();
  state.optimizer.catalogMetas = fixture.catalogMetas;
  const m = api.buildModelFromProbes(fixture.baseCart, fixture.probes, settings);
  for (const inv of m.invalid) {
    assert.ok(!('netDiscount' in inv) && !('totalBase' in inv) && !('totalWith' in inv), `不可用项不得带净节省金额字段：${inv.code}`);
  }
  const byCode = new Map(fixture.probes.map((p) => [p.code, p]));
  for (const prof of m.probes || m.profiles) {
    const probe = byCode.get(prof.code);
    assert.ok(Math.abs(Number(prof.totalDiscount) - Number(probe.applied.rawAmount)) < 1e-9, `profile totalDiscount 须等于实测 rawAmount：${prof.code}`);
  }
});

test('旧版已写入本地缓存的失败探针经裁剪回放后，新规则离线重算同样只还原 2 个实测可用券（无需清缓存）', () => {
  const { api, state } = createEnv();
  state.optimizer.catalogMetas = fixture.catalogMetas;
  // 模拟 v2.8.1 缓存放进 storage 再 JSON 读回的形态：探针经 cmPruneProbe 压缩
  const pruned = fixture.probes.map((p) => api.cmPruneProbe(p)).filter(Boolean);
  const replayProbes = JSON.parse(JSON.stringify(pruned));
  const m = api.buildModelFromProbes(fixture.baseCart, replayProbes, settings);
  assert.deepStrictEqual(Array.from(m.profiles.map((p) => p.code)).sort(), ['25SFQ4', 'YR26END']);
  assert.strictEqual(m.invalid.length, 8);
});

test('分档门槛文案中真实「满减门槛」对已实测有效券仍正常参与门槛判断（未破坏正常券模型）', () => {
  const { api } = createEnv();
  // 直接确认 evaluateOrder 对阈值仍生效（构造已实测有效但拆单子单门槛不足的常规券 profile）
  const items = [{ id: 'a', pid: '1', name: 'A', qty: 2, listUnit: 150, baseUnit: 150, brandCode: 'BR' }];
  const model = {
    items, isCN: true, currencyCode: 'CNY', taxRate: 0.13, taxFreeMax: 384, freeShippingMin: 1000, shippingFee: 20, brandPromoMin: 0,
    profiles: [{ code: 'TH200', rateModel: false, tiers: [], threshold: 200, fixedOff: 50, eligible: [true], unitPrice: [100], pct: null, totalDiscount: 50, totalBase: 300, totalWith: 250, netDiscount: 50 }],
    invalid: [], conditionals: [],
  };
  const evFull = api.evaluateOrder([2], model, [model.profiles[0]]);
  assert.ok(Math.abs(evFull.codeSavings - 50) < 1e-6, '满 300 用 TH200 减 50 正常生效');
  const evSub = api.evaluateOrder([1], model, [model.profiles[0]]);
  assert.ok(evSub.feasible === false || evSub.codeSavings <= 0, '拆成单件 150 未达到 200 门槛时该券不可用');
});

console.log(`\n${passed} tests finished, exitCode=${process.exitCode || 0}`);
