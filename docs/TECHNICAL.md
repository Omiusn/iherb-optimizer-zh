# 技术说明：模型、协议、求解器与验证

面向开发者与维护者的实现文档。普通用户安装与使用说明见 [`extension/使用说明.md`](../extension/使用说明.md)，版本变更见 [`CHANGELOG.md`](../CHANGELOG.md)。

## 1. 运行架构

扩展采用 Manifest V3，核心代码分布在四个上下文：

| 模块 | 运行位置 | 主要职责 |
| --- | --- | --- |
| `content.js` | 内容脚本**隔离世界**（`ISOLATED` world） | 面板与弹窗消息处理、购物车 DOM 扫描、试码状态机与缓存管理、模型构建（`buildModelFromProbes`）、本地 WASM 加载求解及 JS 回退引擎 |
| `inject-main.js` | 页面**主世界**（`MAIN` world，`document_start`） | 包裹/捕获页面自身的请求头与接口版本，串行队列执行购物车接口调用（查询、改数量、稍后购买、应用/删除优惠码），把原始返回压缩为精简结构 |
| `background.js` | Service Worker | 后台静默抓取 iHerb 活动页与聚合优惠码目录（不打开标签页）、备用 WASM 求解队列 |
| `popup.js` / `popup.html` | 扩展弹窗 | 快捷打开面板、选择范围发起智能匹配/强制重测、预览抓取结果与诊断入口 |

### WASM 加载链

1. **首选**：内容脚本隔离世界通过 `chrome.runtime.getURL('optimizer_core.wasm')` 拉取本地字节并实例化。`manifest.json` 的 `web_accessible_resources` 仅对 `iherb.com` 域放行该文件，配合扩展页 CSP 中的 `wasm-unsafe-eval`，可避开页面自身严格 CSP 对主世界 WASM 编译的限制。
2. **次选**：通过消息桥接交由 `background.js` 的串行 Promise 队列执行 WASM 求解（保护模块级缓冲指针不被并发覆盖）。
3. **兜底**：当 WASM 加载或运行异常时，回退到与 Rust 内核同模型语义的 JS 求解器（预算略保守以兼顾主线程响应）。

WASM 调用全部串行化，解码后的结果在下次求解前已拷贝为独立数组，模块内诊断缓冲每次 `solve()` 入口复位，无跨调用脏状态。

## 2. 优惠码候选来源与接口语义

候选码合并自以下来源并去重：

- iHerb 官方活动页 `/info/sales-and-offers`（静默 fetch，失败回退缓存/快照）；
- `beeherb.ru` 聚合页快照（`bundled_codes.js`）与静默联网更新缓存；
- 购物车接口的 `autoPromoCode` / `promoProgressBar`（只采纳与当前测试码一致的归属提示，避免把 A 码条款误写到 B 码）；
- 页面 `pcode=` 参数、内置中国区常用码、用户手动添加码，以及当前购物车已挂载的 `promoCode`（标记 `source: 'current'`，保证参与「保留原码」对比）。

关键接口口径（2026-12 真实接口采样核对）：

- **优惠码折扣类型**：手工优惠码行级折扣为 `discountType = 50`（紧凑结构 `type = 50`）；类型 `1` 通常为特价折扣（`isSpecial` 判定之一），类型 `102` 等为自动折扣。优惠码 50 折扣不进入缓存指纹的券前基数，避免挂着原码导致指纹误判过期。
- **百分比 vs 固定金额**：只有 `valueType === 0`（`discountValueType === 0`）才是百分比；非 0 视为固定金额/其它类型，不进入普通百分比外推模型。真实百分比码的 `cartDiscount.discountValue` 存的是百分比数值，行减免额在 `lineItemDiscounts[].amount`。
- **优惠券类型与端点**：删除优惠码时识别普通券与奖励券（`couponCodeType = 2` 走 `/rewardsDiscountCode`），并存两类均清理；无券态根字段 `appliedCouponCodeType = 3` 不当作优惠码或奖励码处理。恢复时携带记录的 `originalCodeType`（仅允许 1 或 2）透传给 `/applyCoupon` 并兼容回包类型字段。
- **购物车接口版本与根地址**：忽略 `v1/savedForLater`、`v2/light` 等工具请求污染版本号；按 `pref.isSplitShipment` 或页面真实请求确定 v2/v3。在 `/pr/` 等非购物车路径下，接口根地址回退固定为 `https://checkout3.iherb.com` 并记忆已捕获的真实请求 origin。v3 结构（`shipments[].lineItems`）会扁平化处理；v3 行无 `selected` 键时按 `selected !== false` 视为已勾选。

## 3. 计价模型与订单成本函数

金额在进入求解内核前统一换算为**整数最小货币单位**（CNY 为分），避免浮点累加误差影响 384 免税线与免邮门槛比较。

### 商品行基础金额

- `listUnit`：商品原价单价（用于优惠码满额门槛）。
- `baseUnit`：券前单价（商品自动折扣后、手工码前）。
- `deriveBaseRule`：从基线行 `discounts` 的非 50 百分比折扣步骤推导自动折扣序列，要求逐行按 `line = round(line − round(line × pct/100))` 复算后与接口 `adjustedTotal` 误差不超过 0.011 元；若明细缺失则尝试反推整数或两位小数百分比；均不匹配时回退为精确记录的行基准金额。支持多件拆数量时逐行重算，不做线性外推。

### 单码计价模式

- **普通百分比模型（`rateModel`）**：由整单实测得出 `appliedPct` 与每行 `eligible` 标记，比较按原价打折（`discountBase = 'list'`）与按券前价打折（`'base'`）两种模式，选择逐行取整加总后与接口实测 `adjustedSubTotal` 最接近且在行舍入容差内的模式。`tiers` 多档门槛按原价小计 `listMinor` 判断。若实测值不符合百分比模型（例如存在非百分比 type 50 明细或封顶文案且无自洽验证），不强行套百分比外推。
- **固定金额减免（`fixedOff`）**：每单立减一次。减免额依次取优惠码对象面值、真实增量减免 `lineGainSum`、`type = 50` 行减免和，且不超过实测真实增量减免；子集订单按 `base − min(fixedOff, eligBase)` 计算。门槛优先取明确文本/API 门槛，完全未知时回退到实测成功车券前小计（不向更小的拆单外推立减）。
- **封顶金额（`capAmount`）**：对「最高减 / up to / 封顶」类折扣记录封顶额，避免把封顶宣传语当成无上限折扣率。
- **实测可用与真实收益口径（v2.8.3）**：进入 `model.profiles` 必须同时满足：① 接口实测 `validApplied === true` 且回包码名与检测码一致；② **真实收益大于 0**：按「无券基线行金额 − 探针行 `adjustedTotal`」计算逐行增量，合计商品增量减免 `lineGainSum > 0.01`、实际运费减少 `shipDelta > 0.01` 或实测触发免邮（`codeFreeShip`）三者有其一。仅把原有特价换贴成 `type 50`（行价未降）导致 `rawAmount` 虚高的伪生效券归入 `model.invalid`。
  - **`eligible` 与 `appliedPct`**：只把 `deltaLine > 0.01` 的行标为 `eligible=true` 并读取其 `type 50` 百分比，防止特价标签值污染券折扣率。
  - **逐行 `min` 计价**：`useRate` 分支在 `list` 与 `base` 模式下均对 eligible 行取 `min(lineBaseArr[g][k], val - disc)`，非 eligible 行取 `lineBaseArr[g][k]`；且要求子单至少含一件 `eligible` 商品（`anyElig`），否则返回 `null`。该口径在 `仅 25% 特价车`、`10.87%/40% 特价混合车` 真实回包上与接口 `adjustedSubTotal` 精确到分一致。
  - **`codeFreeShip`（券助免邮）**：当探针车 `shippingFree=true`、`shippingTotalDecimal=0`、非配送不可用而基线未免邮时设置 `codeFreeShip: true`。`computeFinal` 免邮条件为 `baseMinor >= freeShipMinor || (codeFreeShip && 券已通过门槛/anyElig 判定) || 品牌活动免邮`，对应 `shipBasis='code'`。若商品零增量减免而仅有免邮收益（`pureShipOnly`），建模为非 `rateModel`、`fixedOff=0`、按基线价计价且保守门槛 = 实测车券前小计的纯免邮 profile。
  - **文案字段与档位**：优惠码提示统一读取 `od.discountMessage || od.message`、`od.tooltipTexts`、`probe.applied.message/invalidMessage`、`progressForCode.message/tooltip`（用 ` ｜ ` 分隔防跨串）。当前档门槛 `curMin` 优先取匹配 `appliedPctNumber` 的正数文本门槛与 `S` 的较小者，无明确依据时取 `S`（实测车券前原价小计 `cart.subTotal`），保留明确配对的低价低档与高于 `S` 的高价高档。
  - 为什么不再把「未过门槛/条件码」折算进 `profiles`：① iHerb 失败回包常附带通用 `cartDiscount[].eligibleMessage`（「您尚未满足促销条件」），按正则匹配「条件/尚未满足」会把品牌不适用、设备限制、地区限制全部误判成差门槛；② 门槛按子订单小计判定，当前完整购物车未达门槛时拆单只会降低每单小计，子单不可能达标；③ 未通过实测的券真实适用品牌/商品集合未知，不能把所有非特价行设为 `eligible` 按面值百分比外推。
  - `model.conditionals` 仅记录具有显式短差金额文案（如「加入 ¥X 解锁…」）的纯参考元数据，不进入求解器候选池。
- **逐行适用性与严格匹配**：`evaluateWithProfile` 严格按指定 profile 计算（指定码计价与挑最优码分离），桥接返回后校验 `ev.code` 与实际选中码一致，不再出现「指定 A 码却静默按更便宜的无码价返回」导致限次统计漏算。

### 税费、免邮与运费（`computeFinal`）

- **免税**：中国区 `preTax = roundHalfUp(gross, 1 + taxRate)`（13% 税率即 `gross / 1.13`）。当 `preTax <= taxFreeMax`（默认 384）时 `exempt = true`，商品成本按税前 `preTax` 计；否则按含税 `gross` 计。若基线车税项 `duty.rawAmount > 0`（基线已计税），设置 `baselineTaxed` 并在面板说明中提示。
- **标准免邮**：`baseSubtotal >= freeShippingMin`。门槛来源优先级：手动修改（`freeShippingManual === true`）> 接口返回 `freeShippingThreshold` > 本地默认/设置值。
- **活动免邮（默认关闭）**：`brandPromoMin` 默认为 `0`（且 `brandPromoManual === false` 时不启用）。即使手动开启：
  - `qual` 只来自显式 `qual === true`（紧凑接口行读取 `promoFreeShippingQual` / `brandPromoQual` / `freeShippingQual`，当前公开接口通常不提供），绝不按 `brandCode` 推断；
  - 活动门槛小计 `regBase` 只累加 `qual && !isSpecial` 的非特价参与行券前小计，支持 `qualUnitPrice` 覆盖单价；非参与商品和特价商品均不计入；
  - **交叉校验压制**：若基线车接口实收运费 `> 0` 且未免邮，而模型算出整单可享活动免邮，则置 `brandPromoSuppressed = true`，本次关闭活动免邮并按实收运费计算。
- **运费**：满足任一免邮条件则运费为 `0`；否则取手动指定运费（优先）或接口实测非免邮运费校准值（观测最大值），无观测回退默认设置值。
- **配送可用性与承运上限**：`compactCart` 取 `shippingMethodList` 中 `isSelected` 项（缺省首个）；若存在 `unavailNotes` 或 `availableStatus` 非 0，记 `shippingUnavailable = true` 且 `shippingFree = false`、`shippingFee = null`（超重超限时接口根运费常显示 0，这是「不可配送」而非「免邮」，也不进入 `collectShipObs`）。`parseShippingLimits` 优先从 `shippingLimitReasons` 解析「金额限制 ¥X」「Y 公斤上限」，回退解析配送说明 `additionalInfoList`。`model.shipMaxWeightKg`、`model.shipMaxAmount` 配合行 `unitWeightKg` 在内核中判定 `shipLimitOk`：当单件最大重量 ≤ 上限时启用重量强约束（`sum(unitWeightG*k) > shipMaxWeightG` 则不可行），当单件最大基线金额 ≤ 上限时启用金额强约束（券前 `baseMinor > shipMaxAmountMinor` 则不可行）；单件自身超限时不强卡避免无解，由 UI 提示。所有 `feasible` 判定在 JS 与 Rust 中一致包含 `shipLimitOk`。

## 4. 二进制通信协议

内容脚本与 WASM 核心之间通过 `WebAssembly.Memory` 线性内存字节块传递编码模型与解码方案：

- **头部**：magic 标识与协议版本号（支持解析 `1`、`2`、`3`、`4`）。未知版本、截断输入、声明长度越界或解码后存在未消费的尾随多余字节一律拒收。
- **头部数值配置**：币种缩放与税率基点、免税上限、标准免邮门槛、运费、活动免邮门槛等以整数/浮点定长写入；逐商品含件数、原价/基准微金额或行阶梯（`baseRule.steps` 上限 16 档）、flags（bit 0 = `isSpecial`，bit 1 = 显式 `qual`）。
- **Profile 主段**：首字节 `flags`：`1=rateModel`、`2=discountBase=='base'`、`4=firstOrderOnly`、`8=codeFreeShip`（v4 启用，旧解码器只读低 3 位天然忽略该位），随后为门槛、阶梯数组（百分比基点与最小门槛）、逐商品单价/适用性位图、使用次数上限等。
- **v2 尾部**：每个 profile 追加两个 `u32`：`fixedOffMinor`、`capMinor`（`version >= 2` 读取）。
- **v3 尾部**：`n_items × f64` 的 `qualUnitPrice`（`version >= 3` 读取，非有限值编码为不覆盖标记）。
- **v4 尾部**：`n_items × f64` 的 `unitWeightKg`（NaN/非正值表示未知重量）+ 2 个 `f64`：`shipMaxWeightKg`、`shipMaxAmount`（`0` 表示不限制）。
- 扩展侧编码入口统一写 `version = 4`，WASM 解析端兼容 `1`～`4`，因此 JS 求解与 WASM 求解在活动小计基数、券助免邮与承运上限约束上完全一致。

## 5. 求解器设计

求解目标：在商品数量守恒、逐单件数/码适用性约束、`maxUses` 单码次数限制与首单码共享 1 单名额下，最小化所有拆单订单 `computeFinal` 实付之和。

### 优惠码等价类与容量组

将计价参数（百分比/固定额/封顶、门槛、档位、逐商品适用位图）完全相同的码归为同一**价格等价类**，再按约束语义划分为**容量组**：

- 不限次码：同一等价类的多个不限次码只需保留一个真正的不限次代表码用于输出；
- 非首单限次码：同价同门槛的多个限次码共享容量 `Σ maxUses`（容量组内部各成员严格同价，最终把组名额展开回具体码编号不改变任何一单价格）；
- 首单码：所有 `firstOrderOnly` 码共用容量 `1` 的首单组，输出时绑定该组内最优成员的真实码名。

这一归并大幅压缩了「15 个同折扣的 `maxUses=1` 码」之类高维约束的搜索分支，同时保持数学等价。每个容量域显式记录自己的代表 profile 下标，避免把限次成员码名误贴到不限次分配上。

### 最小费用最大流（MCMF）精确码分配

给定一组拆单订单，如何在「每单选最优不限次」与「使用某张有剩余名额的限次码」之间分配，转化为二分图最小费用最大流：

- 源点流向容量组节点，容量为组可用名额（首单组为 1）；
- 容量组向各订单节点建边，费用为该单严格按该组代表码计价的成本（无限大额表示不适用或约束禁止）；订单也有指向「不限次最优」汇出通道（无容量上限）；
- 图规模很小（订单数与容量组数通常在几十量级），使用 SPFA 增广求最小费用流，直接按路径真实边费用累计流量成本并读取增广边剩余容量反推每单分配到的组编号，不做浮点费用舍入比较。
- 组内展开回具体码名后，再按原始码字符串口径逐单核验 `maxUses`、首单共享和严格重算总价，确保回读映射无偏差。

### 精确搜索（产出 `exact: true` 的唯一途径）

采用**锚点去重的记忆化精确动态规划 + 容量配额标签支配剪枝**：

- 状态为剩余商品计数向量编码与已消耗的限次/首单配额向量；同一剩余商品状态下，若一个标签成本不高于另一标签且各配额消耗均不超，则前者严格支配后者可无损剪枝。
- 锚点约束去掉「同一集合不同排列拆单顺序」的重复子问题；使用可采纳的剩余成本下界表做 A* 式剪枝（保证下界一致性与首次到达最优）。
- 预算使用**固定工作量阈值**而非墙钟时间，保证同样输入在任何机器上重复执行结果一致：
  - Rust/WASM：总件数上限 `≤ 800`、基础组合状态数预筛上限 `≤ 2,200,000`、组合数预筛 `≤ 25,000,000`、已完成状态上限 `≤ 2,000,000`、摘要叶操作上限 `30,000,000`；超预算提前止损或中止该次精确证明，不白跑十几秒。
  - JS 回退：为兼顾页面主线程响应，状态与工作量预算设置得更保守（例如 `exactMaxStates = 130,000`）。
- 标 `exact: true` 必须同时满足三个条件：
  1. 精确 DP 完整跑完未被预算中止（`completed`）；
  2. 回溯方案的每单件数守恒、码次数与首单共享约束全部通过 `verifyAssignments` 核验；
  3. 逐单用严格计价函数 `evalStrict` 独立重算的总和与 DP 记录最优成本完全一致。
  任一条件不满足则标记 `exact: false` 并采用已验证的启发式最优解。
- 确定性：搜索预算耗尽或规模过大时进入确定性启发式 + LNS 路径（固定种子 LCG 随机数、固定迭代预算，不使用 `Date.now()` 截止条件），同一模型重复求解结果字节级可复现。

## 6. 持久缓存与异常恢复

### 试码缓存（v3）

- 存储位置：`chrome.storage.local` 中的 `cart_maker.probeCache.v3`（结构包含 `entries` 映射，键前缀 `cmv3:`）。v2.8.1 启动与缓存读写时通过并发去重的清理任务删除旧 `cart_maker.probeCache.v2` 键，不回放旧口径数据。
- 缓存结构版本：`schemaVersion = 5`（v2.8.4 升版，旧 schema 4 的国区宽松口径条目直接失效）；`cmDiffProbes` 同时计算 `reuse/missing/expired/extra`（反向差集），回放与快捷路径按当前范围候选白名单裁剪探针，绝不把 `entry.probes` 中超出白名单的码载入模型。
- 容量与有效期：默认 TTL 45 分钟（可选 15/30/45/60/120 分钟），最多保留 20 个条目（LRU 淘汰 + 8MB 软字节预算）。
- 缓存键组成：实测范围（`cn`/`all`）、国家、币种与购物车指纹。指纹由商品 `pid`、数量、券前单价/调整后基数与 `selected` 勾选状态构成，忽略 type 50 手工券减免。
- 复用新鲜度：除条目未过期外，还要求基线匹配；状态码为 `0`、`429`、`503` 或网络异常的探针结果视为不新鲜，下次智能匹配只对这些差集码补测（429/503 重试有冷却轮次上限）。
- 国区候选预过滤（规则版本 2，`REGION_FILTER_RULE_VERSION = 2`）：`isRegionRestrictedForCN` 先判排除中国、再判含中国保护，再判俄文各格具名锁定/裸地区枚举（不含中国）与英/中地区锁定；`parseBeeherbHtml` 合并全部 `p.mini`；`custom`/`current`/`builtin`/`offers`/`page` 来源豁免预过滤，`autoPromoCode`/`promoProgressBar` 不写入全局 `catalogMetas`。范围切换经 `applyScopeSelection` 同步清空旧范围 `model`/`plan`/`probes` 再异步回放；`partial` 结果持久化并在回放后标 `dirty` 禁止直接应用，补测齐全后自愈合。
- 纯离线回放：缓存全新鲜且基线一致时，在读取 marker 和调用 `removeCoupon` **之前**走快捷路径，直接读取本地购物车与缓存探针重算方案，保证 0 次试码、0 次清券、不写临时 marker。回放时模型设置读取当前最新 `state.settings` 而非缓存内旧阈值快照。
- 压缩白名单：写缓存时保留 `discounts`、`lineItems`（含行级 `type/value/valueType`）、`shippingTotalDecimal`、`freeShippingThreshold`、`selected`、`duty`、顶层 `title`/`brandName`/`partNumber` 等重算与展示必需字段，保证离线回放与现场重算一致。

### 异常中断恢复与安全应用

- **临时标记（pending marker）**：开始真实试码前在本地存储写入含所有者 ID、原优惠码、原码类型和心跳时间戳的标记；运行期间定时更新心跳，结束时清理。
- **崩溃恢复**：下次打开页面检测到 marker 时，先判断心跳是否过期/属于活跃其它标签页，并在恢复前后二次重读核对 `updatedAt` 与 `originalCode` 及占用锁，防止覆盖别的标签页刚写入的新原码。恢复只还原优惠码，不自动发起新一轮优化。
- **旧任务隔离**：每次运行分配唯一 `runId` 与 `AbortController`，`finally` 中的清理和状态写入检查 `opt.abortController === ac` 所有者守卫，旧任务晚到的回调不会覆盖新任务状态。
- **方案乱序守卫**：`recomputeOptimization` 为异步重算分配单调递增序号，仅当序号仍为最新时才一次性提交 `opt.model`、`opt.plan`、`opt.single` 三元组，杜绝半新半旧的混搭方案。
- **应用与移回防丢商品**：`applySpec` 调整数量时若部分数量移入「稍后购买」失败会自动回滚差额；只有确认暂存成功才移除对应数量，并按接口最终返回的购物车与稍后购买列表生成待恢复记录。`restoreSpec` 幂等执行：已在购物车中的商品不重复补回，失败项保留目标数量供下次重试。

## 7. UI 渲染稳定性（防闪烁设计）

- `.cm-panel`（展开面板）与 `.cm-pill`（最小化胶囊）只在首次挂载或模式切换时创建，入场动画只在首次创建时播放一次。
- 面板 body 固定拆分为 6 个区域容器：`#cm-top-region`、`#cm-opt-region`、`#cm-settings-region`、`#cm-items-region`、`#cm-plan-region`、`#cm-veil-region`。每次状态变化先渲染各区域 HTML 字符串，与上次写入值比对不同才局部写对应区域的 `innerHTML`，不重写面板外壳与其它未变化区域。
- 实测运行且状态未变化时跳过 top/opt/items/plan 四区重写，只调用 `renderOptimizerProgress(immediate)` 原位修改 `#cm-opt-progress` 文本与 `#cm-opt-bar-fill` 宽度（非立即路径按 60ms 合并节流，立即路径供开始/取消等关键节点使用）。取消按钮全程保持同一个 DOM 节点引用。
- 数字输入框聚焦时跳过设置区重建；`MutationObserver` 过滤扩展自身宿主节点祖先变化；商品扫描指纹采用稳定的 `id:qty:券前分:selected` 组合，运行期间 `refreshCart` 早退，不触发重绘也不误标 `dirty`。
- 下拉框（范围/缓存有效期）只监听 `change`，避免 `input` + `change` 双重触发回放；输入框与按钮交互均保留扩展弹窗和面板的状态同步与防重入锁。

## 8. 测试与验证体系

运行 `bash scripts/test.sh` 依次执行 11 个测试文件（Node.js 20+）：

| 文件 | 覆盖内容 |
| --- | --- |
| `tests/test_logic.js` | 多币种与本地化数字/千分位解析、旧逻辑拆单计划与预览字段 |
| `tests/test_inject.js` | 桥接参数校验、暂存失败回滚、恢复幂等与部分失败保留、v2/v3 接口隔离与负载、rewards 删除端点区分 |
| `tests/test_opt.js` | 18 商品真实样例（21 件数）多订单求解与价格/免税/免邮统计 |
| `tests/test_suite.js` | 36 组随机小模型精确 DP 对独立暴力枚举（差 0）、受限码/首单共享约束、12 组大车压力守恒与确定性、模型构建与审计回归 |
| `tests/test_wasm.js` | 40 组随机精确 DP Rust WASM 与 JS 一致性、大购物车性能上界、协议与加固（深度/NaN/非中国区拒绝/步数截断）、桥接与后台加载 |
| `tests/test_manual_exact.js` | 手动触发与差集复用、跨 VM 沙箱持久缓存回放（模拟刷新内存清空）、取消恢复原码、15 个限次码约束与暴力对拍 |
| `tests/test_oracle_v28.js` | 60 组含固定减/封顶/限次/首单/特价随机模型 WASM `exact: true` 对独立暴力最优（差 < 0.005，实际 0 差）、字节级确定性 |
| `tests/test_v282_coupon_eligibility.js` | 券可用性严格判定、品牌/门槛文案与条件券隔离回归 |
| `tests/test_v283_audit_fixes.js` | 特价换贴零实减、券助免邮、逐行 min 计价、承运上限、拆单保底与应用回滚事务 |
| `tests/test_v284_scope_region.js` | 多语地区过滤（俄文二格/裸枚举/排除中国倒装）、全 mini 解析、来源豁免、schema 5、白名单裁剪、partial 持久化与 scope 切换隔离 |
| `tests/test_v281_regression.js` | 13 组 v2.8.1 回归：基于 `tests/fixtures/` 7 份真实脱敏接口样本的 58903 运费口径、未勾选过滤、协议 v3 严格解析与 `qualUnitPrice`、缓存 v3 清理与剪枝字段保留、rewards 恢复、并发乱序/防重入/pending 二次核验等 |

测试中的 `tests/fixtures/` 存放真实中国区接口响应的脱敏样本（`cartId` 等标识已替换为占位字符串），只用于离线测试，**不会**打包进扩展 zip。此外维护过程中在 Edge 有头模式进行了扩展加载端到端验证（面板节点引用稳定性、缓存 0 试码回放、取消恢复、弹窗防重入与 58903 样本运费展示）。

## 9. 已知边界

- **SKU 级活动名单不公开**：低门槛活动免邮的商品名单无法从公开接口稳定取得，因此默认不做猜测（`brandPromoMin = 0`）。默认保守策略下可能少算某单本可享的活动免邮，但不会虚报免邮。
- **奖励券真实端点差异**：未在持有真实奖励券的登录账户上验证是否存在独立 rewards 发放端点或独立折扣字段落点；当前实现基于已验证的 `/applyCoupon` 携带类型参数与类型 2 回灌兼容，并有离线 mock 覆盖。
- **门槛基数口径**：模型内满减/折扣门槛统一按整单原价小计口径判定；个别特殊优惠码若仅按部分参与商品小计计算门槛，实际可用性以接口应用后回包为准。
- **NP-hard 规模边界**：组合拆单为 NP-hard 问题，超出精确预算的大型购物车只能保证确定性高质量搜索，不保证数学全局最优；拆分后包裹重量变化也可能使每单实际运费不同于按当前观测估算的值。
