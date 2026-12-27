# iHerb 智能拆单助手（拆单 + 全量优惠码联合优化）

一个面向 **iHerb 中国区** 的 Chrome / Edge（Manifest V3）浏览器扩展（当前版本 **v2.8.1**）：**手动触发**优惠码实测，并把购物车拆成多个免邮、免税的小订单，为每一单匹配最合适的优惠码。打开面板、刷新页面只读未过期本地缓存（0 试码、不改码、不自动拆车）。

本项目把 `PromoHerb`（自动试优惠码）与 `cart_maker`（拆单免邮免税）合并重写为一个扩展，并加入行级精确金额建模、Rust → WebAssembly 求解核心、静默优惠码更新、流程防丢商品保护与完整自动化测试。

> 非 iHerb 官方项目，与 iHerb 无任何关联。优惠码、运费、税率与活动规则会随时变化，最终金额以下单结算页为准。

---

## 功能特性

- **全手动触发 + 范围可选**：打开面板 / 刷新页面 / 挂载 Shadow DOM **绝不自动逐个实测优惠码、不自动拆车**。用户点击「智能匹配（优先用缓存）」或「强制重测所选范围」才开始实测；范围可选「中国区相关（约 30 码）」或「全区全部（约 60 码）」，自定义码添加后也不自动实测。
- **持久缓存与秒级离线回放**：实测结果保存在 `chrome.storage.local` 的 `cart_maker.probeCache.v3`（默认 TTL **45 分钟**，可选 15/30/45/60/120 分钟，LRU 最多 20 条、软字节预算 8MB；启动与回放时一次性清理旧 `.v2` 键并写 `cleanedForV3` 标记，绝不回放 v2 旧条目）。刷新/重开面板命中未过期缓存时秒级离线本地求解展示，**0 试码请求、不改优惠码、不拆车**，并明确标注缓存保存时间与有效期。「智能匹配」复用新鲜探针，只补测缺失/过期或此前遇到限流 429/网络异常的码；「强制重测」忽略缓存全量重测所选范围。
- **可随时取消并恢复原优惠码**：实测过程中可随时点击「取消实测并恢复原优惠码」或关闭面板，立即中止后续试码并在 `finally` 中幂等恢复原优惠码；已实测的探针立即写入持久缓存，界面马上退出 `running` 态、不自动在取消主流程中跑重型重算（点击「智能匹配」即可基于缓存继续补测出方案），并明确提示已恢复原码。应用拆单前会再次核对商品数量、券前价格指纹与范围是否变化，过期方案标灰并拒绝应用。
- **不弹网页、不丢购物车**：后台静默抓取活动页与 beeherb（不打开任何标签页）；抓不到时回退缓存/内置快照。
- **拆单 × 优惠码联合优化**：
  - 每单可用不同优惠码；支持满额门槛、多档折扣、首单码（所有首单码共享 1 单名额）、限 N 单码、固定金额立减与「最高/до」封顶额建模；
  - 逐商品适用性由整单实测得出，自动识别按原价或券前价打折；
  - 中国区免税、标准免邮、活动免邮（默认保守关闭）、接口校准运费全部纳入同一成本函数，联合求解。
- **精确中国区规则建模**（2026-12 实测校准，可在面板修改）：
  - 免税：折后含税价 ÷ 1.13 = 折后税前付款额，≤ 384 元自动免税（税额扣除，实付 ≤384）；超过则按含税价付；
  - 标准免邮：**券前小计**（商品折扣/自动优惠后、手动优惠码前）≥ ¥288 免邮；优惠码折后金额不影响免邮判断；
  - 活动免邮（v2.8.1 真实接口校准后改为**默认关闭** `brandPromoMin=0`）：iHerb 低门槛免邮是 **SKU 级活动** 而非品牌通用（实测同品牌 DRB 下 `87124` 免邮而 `58903`、`10930` 不免；CGN 下 `71026` 免邮而 `64903` 不免；`58903` 单放小计 ¥257.62 实收运费 **¥11.89**，且即使已免邮接口 `freeShippingLocalCurrencyThreshold` 仍恒为 288）。购物车行 JSON 与商品页均无公开「活动参与」布尔字段，因此只有显式 `qual===true` 的非特价行才计入 `qual` 与活动门槛小计，绝不按 CGN/DRB 品牌名猜测；可手动设置活动门槛并勾选确认参与活动（行数据或测试接口 `qualUnitPrice` 可覆盖参与单价）；
  - 交叉校验压制：若接口基线实收运费 `>0` 且未免邮，而模型因手动活动门槛算出满车品牌免邮，自动关闭本次品牌免邮（`brandPromoSuppressed`）并按接口实收运费校准，不虚报免邮；
  - 未达免邮时运费：手动设置优先，否则优先采用探针/当前车接口实测非免邮运费 `shippingTotalDecimal`（取观测最大值）校准，无观测时才回退本地默认；
  - 行级精确取整：`行原价小计 − round(行原价小计 × 折扣率)`，支持多件拆数量时逐行重算（不会线性外推差 1 分钱）。
- **Rust → WASM 求解核心 + JS 回退**：
  - Rust 纯优化核心编译为 `optimizer_core.wasm`（无外部 crate 依赖，二进制协议升级为 **v3**（向后兼容 v1/v2）：v2 尾部为每码 `fixedOffMinor/capMinor`，v3 在 profile 尾部追加每商品 `n_items × f64 qualUnitPrice`（NaN/非有限表示不覆盖）；v9/截断/尾部多字节拒收），优先在 **内容脚本隔离世界本地加载求解**（最小权限 WER 允许 `iherb.com` 域拉取，严格页面 CSP 不影响），不可用时回退后台 Service Worker，再回退等价确定性 JS 求解器；
  - 修复精确 DP 共享子集缓冲被递归覆盖导致的成本错算问题；优先使用整数分精确计价 + 精确受限码分配（MCMF）+ 容量组锚点精确 DP。Rust 核心预算：总件数 ≤800、组合状态数 ≤2,200,000、完成状态 ≤2,000,000、叶操作 ≤30,000,000、组合上限 ≤25,000,000 等固定工作量预算（按工作量而非墙钟中止，保证同输入结果确定性，超预算快速止损不空耗十几秒）；JS 回退使用更保守的 130,000 状态预算以兼顾交互流畅度。
  - **精确标记 `exact: true` 必须有完备证明**并逐单用严格计价函数重算核对；超出精确预算的购物车返回 `exact: false`（确定性模拟退火 + 精确受限码分配），绝不把未证最优标为精确。
  - **绝不超用或折叠**：15 个以上 `maxUses=1` 限次码（约束维度乘积超 20,000）不再被当成不限次，也不会在 `validateOrders` 失败时合并折叠成一整单；任何桥接/WASM 方案先经逐单重算、`maxUses`、首单共享名额、件数守恒核验，失败回退到等价 JS 求解器。
- **安全应用拆单与恢复**：
  - 应用前核对购物车与优化时一致；仅确认成功移入「稍后购买」后才从购物车移出；部分数量暂存失败自动回滚；
  - 应用后按接口最终购物车生成待恢复记录，结算后一键移回，恢复幂等且逐项校验数量；
  - 探测/恢复中途关闭页面或崩溃会留下心跳标记，下次打开页面自动恢复原优惠码；
  - 所有改动只在 iHerb 域内完成，不把购物车数据发送到任何第三方服务器。

---

## 安装

### 方式一：下载 Release 压缩包（推荐）

1. 打开 [Releases](https://github.com/Omiusn/iherb-optimizer-zh/releases)，下载最新 `iherb_optimizer_zh_2.8.1.zip`；
2. 解压到本地文件夹；
3. Chrome 打开 `chrome://extensions`（Edge 打开 `edge://extensions`）→ 开启「开发者模式」→「加载已解压的扩展程序」→ 选择解压后的文件夹（里面应直接包含 `manifest.json`）；
4. 如果之前装过旧版 `cart_maker`、`PromoHerb` 或旧版智能拆单助手，请先移除，避免冲突。

要求 Chrome / Edge **111+**（MAIN-world content script 与 `wasm-unsafe-eval` 支持）。

### 方式二：直接加载仓库中的 `extension/` 目录

```bash
git clone https://github.com/Omiusn/iherb-optimizer-zh.git
```

在扩展管理页选择本仓库的 `extension/` 文件夹即可；修改代码后点「重新加载」。

---

## 使用方法

1. 打开 iHerb 购物车页（如 `https://cn.iherb.com/cart`）；
2. 点击扩展图标 →「打开面板（不自动实测）」：面板只读取 DOM 并尝试回放未过期缓存，不会逐个试码；
3. 选择实测范围（中国区相关 / 全区全部）与缓存有效期（默认 45 分钟），手动点击「智能匹配（优先用缓存）」或「强制重测所选范围」；实测中可点「取消实测并恢复原优惠码」；也可在扩展弹窗中选择范围后点「智能匹配」或「强制重测所选范围」（弹窗内额外动作为 `role="button"` 链接样式）；
4. 查看「最优拆单 + 优惠码方案」，每张拆单卡片可点「应用此拆分（用码 XXX）」：自动调整数量、把其余商品暂存「稍后购买」、应用对应优惠码并刷新页面；若购物车价格/商品或范围已变化，旧方案会标灰并禁止直接应用；
5. 结算当前拆单后回到购物车页，面板会自动弹出「待恢复的剩余商品」，点击「移回购物车」恢复原数量继续下一单；
6. 支持手动添加优惠码（添加本身不触发实测，点击匹配/重测后生效）、修改限额/运费/品牌活动门槛即时重算（本地重算，不重新试码）。

更详细的版本说明、规则与注意事项见 [extension/使用说明.md](extension/使用说明.md)。

---

## 优惠码来源与更新机制

1. **iHerb 官方活动页**：后台静默抓取当前站点 `/info/sales-and-offers` 的优惠码卡片与说明（失败回退缓存/快照）；
2. **beeherb.ru 聚合页**：扩展内置抓取快照 `extension/bundled_codes.js`（约 60 个码），联网时静默更新并缓存 6 小时；失败后 30 分钟内不重复尝试；
3. **iHerb 接口自动推荐**：`autoPromoCode` / `promoProgressBar`（含清除原码后新出现的推荐）；
4. **页面 `pcode=`、内置 CN 常用码、手动添加码**。

候选码**只在用户手动点击匹配/重测时**才逐个调用 iHerb `/applyCoupon` 实测（不是仅依赖说明文本）。「智能匹配」优先复用 `cart_maker.probeCache.v3` 中未过期的实测结果（503/429/状态 0 一律视为不新鲜需补测），只补测差集；「强制重测所选范围」会重新实测所选范围全部候选码（同时刷新候选码来源缓存）。无论正常完成还是取消，结束后都会恢复原优惠码。

---

## 模型与算法说明

### 金额模型

- 折扣基数：`list`（按原价行小计打折，iHerb 常态）或 `base`（按券前价打折，兼容特价可叠加的码），由整单实测校验自动判定；
- 商品行折扣与自动优惠按行取整；支持 0 位小数币种（JPY/KRW 等）与本地化千分位/小数解析；
- 优惠码说明解析：支持俄语 / 英语 / 中文，多档配对、`折`（如 8 折=20%）、`до/up to/最高` 封顶识别、未知币种门槛保守处理、美元门槛自动校准汇率（默认 CNY 6.7007）；
- 接口应用码校验：已应用优惠码必须与当前检测码一致，避免把其它码的折扣误归因。

### 求解器

- **精确 DP / 锚点精确枚举**：状态为各商品剩余件数 + 首单码共享名额/限次码使用次数维度；采用按工作量预算（固定状态数/完成节点/叶操作上限，不看墙钟，保证确定性）。Rust 核心预算：总件数 `≤800`、状态数 `≤2,200,000`、完成状态 `≤2,000,000`、叶操作 `≤30,000,000` 等；JS 回退为交互响应设 `exactMaxStates=130,000` 等保守预算；
- **大购物车确定性启发式**：多起点装箱 + 真实成本贪心 + 确定性模拟退火（固定 LCG 种子与固定迭代预算）+ 精确受限码分配（MCMF 最小费用最大流），每个候选方案内部严格满足 `maxUses` 与首单共享名额；
- 组合拆单是 NP-hard 问题：只有完整跑完精确 DP 且逐单严格计价核验通过才标记 `exact: true`；超出预算的超大购物车返回 `exact: false`（高质量确定性解，不谎称全局最优）；
- 主要约束：`maxUses`、首单码合计最多 1 单、每单商品适用性；限次码不再因维度超 20,000 而退化为不限次，求解失败回退绝不折叠整单或丢件。

---

## v2.8.1 更新详情（线上两大实测问题 + 三路红队修复）

### 1. 智能优化面板不再「每测一码闪一次」

v2.8.0 每次试码进度推进都整树 `body.innerHTML = ...` 重建面板，导致 `.cm-panel`、进度条、取消按钮节点被替换、CSS 入场动画反复重播、按钮焦点与点击命中丢失。v2.8.1 改为**固定骨架 + 子区域原位 diff**：
- `.cm-panel` / `.cm-pill` 只在首次挂载或模式切换时创建一次，入场动画只播一次；body 拆成 6 个固定区域（`#cm-top-region`、`#cm-opt-region`、`#cm-settings-region`、`#cm-items-region`、`#cm-plan-region`、`#cm-veil-region`），各区域 HTML 字符串与缓存比对不同才局部写 `innerHTML`；
- `running` 期间（状态未切换）跳过 top/opt/items/plan 四区重绘；进度更新经 `renderOptimizerProgress(immediate)` 只改 `#cm-opt-progress.textContent` 与 `#cm-opt-bar-fill.style.width`，非立即调用按 **60ms** 合并节流；点击取消只更新进度文案并立即重绘进度，不再整树 `renderUI()`，取消按钮节点全程同一引用、随时可点；
- 数字输入框聚焦期间跳过设置区重建并保留焦点恢复；`MutationObserver` 忽略扩展自身 HOST 子树，扫描指纹改为稳定 `pid:id:qty:单价分:selected`（运行中 `refreshCart` 不触发重绘或误标 dirty），pill 态只原位更新数量角标。

### 2. 58903（Doctor's Best 叶黄素）假免邮根因与真实校准

隔离访客会话真实接口采集（脱敏 fixture 位于 `tests/fixtures/`，共 7 份）：

| 实测对象 | 小计（券前） | 接口 `shippingTotalDecimal` | `sm.isFree` | 结论 |
|---|---:|---:|---|---|
| DRB `58903` ×1 | ¥257.62 | **¥11.89** | false | 不免邮（铁证） |
| DRB `87124` ×1 | ¥168.46 | ¥0 | true | 同品牌不同 SKU 却免邮 → 活动是 SKU 级 |
| DRB `10930` ×1 | ¥175.23 | ¥12.70 | false | 同品牌另一 SKU 不免邮 |
| CGN `71026` ×1 | ¥130.99 | ¥0 | true | CGN 活动 SKU 正样本 |
| CGN `64903` | <¥288 | >0 | false | CGN 非活动 SKU 反样本 |
| 混合 `71026+62118` | ¥222.78 | ¥0 | true | 特定组合免邮，但行级 JSON 无公开参与布尔标记 |

同时修复：`getCartApiRoot()` 兜底写死 `https://checkout3.iherb.com`（修 `/pr/` 商品详情页相对路径 `fetch('/api/Carts/v2')` Failed to fetch）并 `rememberApiUrl` 捕获真实 origin；兼容接口 v2（顶层 `lineItems`/`currencyCode`/`lineItemDiscount`）与 v3（`shipments[].lineItems`/无顶层 `currencyCode`/`lineItemDiscounts` 复数）；v3 行无 `selected` 键时按 `selected !== false` 不误杀勾选行；未勾选（`selected===false`）与不可用（`available===false`）行不进模型；`appliedCouponCodeType=3` 是无券态根字段，不再误判为 rewards 码；购物车指纹纳入 `baseTotal` 与 `selected`（忽略 type 50 券折扣），503 判为不新鲜；缓存剪枝补齐 `shippingTotalDecimal/freeShippingThreshold/selected/title/brandName/partNumber/duty` 等字段。

### 3. 三路红队确认 bug 修复清单与测试对应

新增 `tests/test_v281_regression.js`（13 个测试组）对全部关键项做「基线先失败复现 → 修复后通过」验证（基线 `ca64d92` 实测 **1 passed / 12 failed（exit 1）**，修复后 **13 passed / 0 failed（exit 0）**）：

| 红队来源 | 确认项 | 修复要点 |
|---|---|---|
| 运费 R1 | 接口 `freeShippingThreshold` 被丢弃 | `compactCart`/剪枝保留，模型免邮门槛优先手动再接口观测（`freeShippingSource='api-observed'`） |
| 运费 R2 | 非免邮运费固定 ¥20 与接口实收脱节 | `shippingTotalDecimal/shippingFee` 进入探针与基线，观测最大值校准 + 手动优先 + 冲突压制 |
| 运费 R3 | 不感知基线已计税与接口税项信息 | `duty` 与 `taxFreeThreshold` 透传/剪枝保留；`baselineTaxed`（`duty.rawAmount>0`）入模型并在方案运费明细提示；接口若有数值免税门槛字段优先采用 |
| 运费 R4 | 品牌门槛小计混入非资格商品 | `regBase` 仅累计 `qual && !isSpecial`（支持 `qualUnitPrice` 覆盖单价），`hasQual` 与 Rust 对齐非特价 qual；特价 `qual` 行不计入也不触发 |
| 运费 R5 | `selected` 未使用、未勾选仍进优化 | 行 `selected !== false`，模型排除 `selected===false` 与 `available===false` |
| 运费 R6 | 指纹漏勾选/调整后单价、503 判新鲜 | 指纹纳入 `baseTotal`/`selected`（仍忽略 type 50）；503 与 429/0 一样判不新鲜 |
| 运费 R7 | 缓存剪枝白名单丢新字段 | 剪枝白名单补齐新校准字段与顶层 `title/brandName/partNumber` |
| UI BUG-01 | `recomputeOptimization` 先写 model 后守卫致 model/plan 混搭 | 序号守卫全过后一次性提交 `opt.model/opt.plan/opt.single`（测试 12 专门复现） |
| UI BUG-02 | select 同触发 input+change 双回放 | `optScope/optCacheTtl` 仅响应 change，去掉多余 `.then(renderUI)` |
| UI BUG-03/04 | 扫描签名易变与随机兜底 id；Observer 未排除自身 HOST | 稳定签名、`r-${out.length}` 兜底 id、Observer 忽略 HOST 祖先 |
| UI BUG-05/06 | popup 无防重入；popup 与面板 scope 单向不同步 | popup `manualPending` 锁+disabled；内容侧 `popupStartPending` 持锁连点返回 `accepted:false, running:true`；新增 `get-opt-status`/`set-opt-scope` 双向同步 |
| UI BUG-07 / 算法 BUG-03 | 跨标签页 marker TOCTOU；pending 丢 codeType | 恢复前后二次重读核对 `updatedAt/originalCode` 与 `recoveryBusy` 锁；marker 持久化 `originalCodeType` 并透传恢复 |
| UI BUG-08 | 旧 job finally 无 owner 守卫覆盖新状态 | `stillOwner = opt.abortController === ac` 守卫，非 owner 仅恢复原码后退出 |
| UI BUG-09/10 | 死代码 `toggle-all-codes/pendingRerun`；运行期整树重建闪烁 | 清理死代码；固定骨架+分区 diff+60ms 进度节流（有头 Edge E2E 硬断言） |
| 算法 BUG-01/02 | rewards 恢复类型盲与回读误伤；`removeCoupon` 漏删并存 rewards | `applyCoupon` 带 `couponCodeType`（限 1/2 合法）并兼容 type=2 时 `appliedCouponCodeType===2` 回灌；`removeCoupon` 识别多字段与并存两类都删、type 2 走 `/rewardsDiscountCode`、无券态 3 只删 promo |
| 算法 BUG-04 | 英文 `off orders over` 固定额券门槛解析为 0 | 门槛正则覆盖该语序（`¥30 off orders over ¥150` → 150、`$15 off orders over $80` → 80） |
| 算法 BUG-05 | 全角逗号未切段、最近邻错配中文多档 | 切分加全角逗号 `，`，同段按出现位置 `pos` 排序一一配对 |
| 算法 BUG-06 | `conditionals` 只写不消费，凑门槛可达码被丢弃 | 纯门槛短差码折算为 `isConditional:true` profile 放入 `model.profiles` 参与求解 |
| 算法 BUG-07（观察项） | 候选不收当前车原码 | `collectCandidateCodes` 收 `promoCode` 并标 `source:'current'` |

### 4. 已排除非 bug 清单与证伪依据

**UI 路（N-01 ~ N-13，源码与沙箱证据见红队报告 `swarm-notes/redteam-v281-ui/REPORT.md`）**：
- N-01 无 `visibilitychange/focus/online/setInterval` 触发的定时刷新；N-02 `refreshCart` 触发源均为真实 DOM/用户动作无轮询；
- N-03 运行中 DOM 观察者本就有 running 守卫不打断实测（本次另加固运行中 `refreshCart` 早退）；N-04 `runOptimizer` 入口互斥存在（重复进入复用 promise）；
- N-05 入口状态复位齐全；N-06 `abortController/runningPromise` 清理原本就有同身份守卫；N-07 `applySplit/restoreParked` 入口已有防重入；
- N-08 `renderUI` 原本有焦点与选区恢复（v2.8.1 又加聚焦数字输入跳过重绘）；N-09 离线回放本就有序号防线（配合 BUG-01 一次性提交后更强）；
- N-10 marker 心跳只在恢复需要期间写入、结束即清且失败有重试调度；N-11 外来新鲜 marker 在新实测入口本就被拦截；
- N-12 浏览器关闭/崩溃后下次打开只还原原码，不自动跑实测；N-13 popup → 消息 → content 映射一致，background 不做多余中继。

**运费路（E1 ~ E6）**：
- E1 跨 scope/国家/币种缓存串用已排除：key 含 `scope+country+currencyCode+fingerprint`，entry 复核国家/币种/指纹；
- E2 type 50 券折扣不进指纹是故意设计：避免挂着原码导致指纹误判过期；
- E3 免邮基数（券前 `baseSubtotal`）与免税基数（`gross/1.13`）与接口口径一致，`subTotal` 与 `adjustedSubTotal` 未混用；
- E4 缓存回放使用当前 `state.settings` 阈值而非缓存内旧设置快照（entry 本就不存阈值快照）；
- E5 429/状态 0/网络异常探针本就不被复用（503 口径缺口属 R6 已修）；
- E6 候选码 CN 地区限制与 scope 过滤本就在 `cmSelectCandidates` 正确生效。

**算法路（N1 ~ N7）**：
- N1 WASM 跨调用无脏状态，连续 A→B→C→A 求解 A 两次输出字节一致（本次还额外清零了未读取的诊断缓冲并把 8 处 `static_mut_refs` 警告清到 0）；
- N2 结果内存在下一次 solve 前已 `.slice()` 拷贝且 `contentWasmQueue` 串行化，无悬垂引用；
- N3 固定额/封顶子集算术（eligible 内封顶、封顶额回补、无 eligible 回退无码）与实测一致；
- N4 探针→模型在普通率码、特价 base 叠加、仅 type=50 行适用、封顶自洽、串码 `codeMismatch` 隔离上推断正确；
- N5 空车/qty=0/单件/qty=500/全不适用/单件 ¥500 万等边界输入 WASM 与 JS 均不崩溃不丢件；
- N6 哨兵 `INF`（`1,073,741,823` minor）在现实价格量级无溢出/假不可行（理论 `i32` 截断边界需小计 >¥2147 万才可达，现实购物车不会达到）；
- N7 `scope='all'` 下刻意不做 CN 地区过滤，设备/账户专属码靠探针 `validApplied=false` 落 `invalid` 隔离，不会误当通用券。

### 5. 诚实限制与未决边界（不虚报结论）

1. **SKU 级活动参与名单接口不公开**：隔离访客会话对购物车 JSON、PDP 与 GraphQL `freeShippingThreshold` 多次实测，都拿不到逐行「低门槛活动参与」布尔值（GraphQL introspection 禁用、跨域目录 GraphQL 在 `cn.iherb.com` 被 CORS 拦截、普通 curl 被 Cloudflare 403）。因此默认关闭活动免邮假设（`brandPromoMin=0`），宁可少算免邮也不虚报；混合车（如 `71026+62118`）实测虽整单免邮，但模型不会在缺少行级证据时自动外推。
2. **真实 rewards 奖励券会话未实测（T1/T2）**：未在挂有真实奖励券（非无券态 3）的登录账号上验证 iHerb 是否存在 rewards 专用 apply 端点、`/applyCoupon` 带 `couponCodeType:2` 是否一定能重录、以及 rewards 折扣字段独立落点。当前实现按防御性兼容处理：删除侧覆盖独立 rewards 字段与并存双删，应用/恢复侧在已验证 `/applyCoupon` 上附带 `couponCodeType` 并兼容 `appliedCouponCodeType===2` 回灌，相关路径均有离线 mock 测试覆盖。
3. **门槛按整单 list 判定口径（T3）**：固定额/率码门槛在模型中按整单 `listMinor` 判定；若个别券真实规则只按参与商品 eligible 小计判定门槛，请以 iHerb 结算页实测为准。
4. **WASM 测试环境无 MSVC 链接器**：本机 Rust 只做 `wasm32-unknown-unknown` release 构建（两次干净构建 SHA256 完全一致、0 warning 0 error），未在本机运行 `cargo test`（原生 target 链接器缺失）；Rust 数值正确性通过 `test_wasm.js`（40 组随机精确 DP 含 qual/覆盖单价）与 `test_oracle_v28.js`（60/60 暴力最优对拍）直接对 WASM 二进制验证。

## 权限与隐私

`manifest.json` 声明的权限及用途：

- `storage`：保存限额设置、优惠码缓存、自定义码、待恢复商品、崩溃恢复标记（全部仅保存在浏览器本地 `chrome.storage.local` / `sessionStorage`）；
- `activeTab` / `scripting`：仅在用户点击扩展图标时，向当前 iHerb 购物车页补注入脚本；
- 主机权限 `https://*.iherb.com/*`、`https://beeherb.ru/*`、`https://*.beeherb.ru/*`：读取 iHerb 购物车页与活动页、beeherb 优惠码聚合页。

**不会**：打开新标签页；上传购物车/账号数据到任何第三方服务器；收集统计或遥测；读取与 iHerb 购物车无关的网站。所有接口请求都在当前登录的 iHerb 页面上下文中发起，沿用你浏览器自身的 Cookie 与 iHerb 会话。

---

## 项目结构

```text
.
├── extension/               # 可直接加载的浏览器扩展（Manifest V3）
│   ├── manifest.json
│   ├── content.js           # 面板 UI、模型构建、求解调度、优惠码探测
│   ├── inject-main.js       # MAIN-world 桥接：购物车 API / 稍后购买 / 优惠码接口
│   ├── background.js        # 后台静默抓取 + WASM 加载/求解
│   ├── popup.html/js        # 扩展弹窗
│   ├── bundled_codes.js     # 内置优惠码快照
│   ├── optimizer_core.wasm  # Rust 编译产物
│   ├── icons/
│   └── 使用说明.md
├── optimizer-core/          # Rust 优化核心源码（无外部 crate）
│   ├── Cargo.toml
│   └── src/lib.rs
├── tests/                   # 离线自动化测试
│   ├── test_logic.js        # 金额解析/计划构建旧逻辑测试
│   ├── test_inject.js       # 应用/恢复/API 版本/v3/桥接/幂等测试
│   ├── test_opt.js          # 18 商品样例
│   ├── test_suite.js        # 精确 DP/启发式/约束/审计回归
│   ├── test_wasm.js         # Rust=JS 一致性/大车性能/桥接
│   ├── test_manual_exact.js # 手动交互/持久缓存跨实例回放/取消恢复原码/15限次码/暴力对拍
│   ├── test_oracle_v28.js   # 协议 v2 fixedOff/cap WASM 验证 + 独立暴力对拍 + 确定性
│   ├── test_v281_regression.js # v2.8.1 线上问题/协议v3/缓存v3/红队修复回归（真实脱敏 fixture）
│   └── fixtures/            # 7 份脱敏 iHerb 真实购物车 JSON（不在 extension 内）
├── scripts/
│   ├── build-wasm.sh        # 重新编译 WASM 并复制到 extension/
│   ├── package.py           # 打包 versioned zip 到 dist/
│   └── test.sh              # 一键运行全部测试
```

---

## 开发与测试

依赖：Node.js 20+；重新编译 WASM 需要 Rust（含 `wasm32-unknown-unknown` target）。

```bash
# 运行全部离线测试
bash scripts/test.sh

# 单独运行
node tests/test_logic.js extension/content.js
node tests/test_inject.js extension/inject-main.js
node tests/test_opt.js extension/content.js
node tests/test_suite.js extension/content.js
node tests/test_wasm.js extension/content.js extension/optimizer_core.wasm
node tests/test_manual_exact.js extension/content.js
node tests/test_oracle_v28.js extension/content.js extension/optimizer_core.wasm
node tests/test_v281_regression.js extension/content.js extension/inject-main.js extension/optimizer_core.wasm

# 重新编译 Rust/WASM 核心
bash scripts/build-wasm.sh

# 打包 Release 压缩包（输出到 dist/）
python3 scripts/package.py
```

当前测试规模：`test_logic.js`、`test_inject.js` 8 组、`test_suite.js` 13 组、`test_wasm.js` 6 组 + 桥接测试（40 组随机精确 DP）、`test_opt.js`、`test_manual_exact.js` 8 组、`test_oracle_v28.js`（60 组暴力对拍 + 协议 v2 兼容）、`test_v281_regression.js` 13 组（协议 v3 WASM 对拍、真实 58903 fixture、缓存 v3、桥接 rewards/重入/pending/乱序守卫）。测试覆盖精确 DP 对拍暴力枚举、随机大车/受限码约束、行级取整、免税/免邮/品牌活动边界、解析加固、API v2/v3 与恢复失败路径、Rust/JS 数值一致性、WASM 边界硬化及真实 Edge 扩展加载验证。

---

## 已知限制与免责声明

- 本项目为个人开源工具，**与 iHerb 官方无关**；使用本工具产生的任何订单、优惠码失效、库存/价格变化或账号风险由使用者自行判断与承担。
- iHerb 页面结构、接口版本（v2/v3）、优惠码与免邮/活动规则可能随时变化；如遇失效请提交 Issue 并附脱敏后的页面/接口信息。
- 中国区免税/免邮/活动免邮规则为 2026-12-27 隔离访客会话实测校准；低门槛活动是 SKU 级且名单不公开，默认关闭猜测性活动免邮；未达免邮运费取接口近期实测非免邮运费（不同重量/组合拆单后每单实际运费可能不同），最终金额、运费与税费请以 iHerb 结算页为准。
- 拆单应用会真实修改购物车并使用「稍后购买」暂存商品；建议先小规模验证，且确认「待恢复的剩余商品」记录后再继续结算。
- 内置优惠码快照可能过期，以 iHerb 实时接口实测结果为准。

---

## License

[MIT](LICENSE)
