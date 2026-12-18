# iHerb 智能拆单助手（拆单 + 全量优惠码联合优化）

一个面向 **iHerb 中国区** 的 Chrome / Edge（Manifest V3）浏览器扩展：自动实测当前购物车可用优惠码，并把购物车拆成多个免邮、免税的小订单，同时为每一单匹配最合适的优惠码，求出总实付最低的「拆单 + 逐单优惠码」联合方案。

本项目把 `PromoHerb`（自动试优惠码）与 `cart_maker`（拆单免邮免税）合并重写为一个扩展，并加入行级精确金额建模、Rust → WebAssembly 求解核心、静默优惠码更新、流程防丢商品保护与完整自动化测试。

> 非 iHerb 官方项目，与 iHerb 无任何关联。优惠码、运费、税率与活动规则会随时变化，最终金额以下单结算页为准。

---

## 功能特性

- **全量优惠码实时实测**：候选码来自 iHerb 官方活动页、beeherb.ru 聚合页、接口 `autoPromoCode` / `promoProgressBar`、页面 `pcode=`、内置 CN 常用码和手动添加；每次优化都会把候选码逐个调用 iHerb 接口实测可用性、折扣、适用商品与原因，结束后自动恢复原本已应用的优惠码。
- **不弹网页、不丢购物车**：后台静默抓取活动页与 beeherb（不打开任何标签页）；抓不到时回退缓存/内置快照；点击「重新优化」或顶部刷新图标会强制刷新候选码列表。
- **拆单 × 优惠码联合优化**：
  - 每单可用不同优惠码；支持满额门槛、多档折扣、首单码（所有首单码共享 1 单名额）、限 N 单码；
  - 逐商品适用性由整单实测得出，自动识别按原价或券前价打折；
  - 中国区免税、标准免邮、品牌活动免邮、预估运费全部纳入同一成本函数，联合求解。
- **精确中国区规则建模**（2026-12 实测校准，可在面板修改）：
  - 免税：折后含税价 ÷ 1.13 = 折后税前付款额，≤ 384 元自动免税（税额扣除，实付 ≤384）；超过则按含税价付；
  - 标准免邮：**券前小计**（商品折扣/自动优惠后、手动优惠码前）≥ ¥288 免邮；优惠码折后金额不影响免邮判断；
  - 品牌活动免邮：订单含 CGN / DRB 普通（非特价）商品且非特价商品券前小计 ≥ ¥140 也免邮；特价（折扣类型 1）不计入、不触发；可在面板调整或填 0 关闭；
  - 未达免邮时运费按 ¥20（10~30 元区间中值）预估，可修改；
  - 行级精确取整：`行原价小计 − round(行原价小计 × 折扣率)`，支持多件拆数量时逐行重算（不会线性外推差 1 分钱）。
- **Rust → WASM 求解核心 + JS 回退**：
  - Rust 纯优化核心编译为 `optimizer_core.wasm`（约 145 KB，无外部 crate 依赖），由后台 Service Worker 在扩展 CSP 安全上下文加载；
  - 状态空间可解时（约 17 个独立商品、总件数 ≤800）使用带首单码/限次约束维度的全局精确 DP；
  - 超大购物车使用确定性多起点模拟退火 + 精确受限码分配 + 局部打磨，100~150 件购物车约 0.3~2.3 秒；
  - WASM 不可用/校验失败时自动回退到等价 JS 求解器。
- **安全应用拆单与恢复**：
  - 应用前核对购物车与优化时一致；仅确认成功移入「稍后购买」后才从购物车移出；部分数量暂存失败自动回滚；
  - 应用后按接口最终购物车生成待恢复记录，结算后一键移回，恢复幂等且逐项校验数量；
  - 探测/恢复中途关闭页面或崩溃会留下心跳标记，下次打开页面自动恢复原优惠码；
  - 所有改动只在 iHerb 域内完成，不把购物车数据发送到任何第三方服务器。

---

## 安装

### 方式一：下载 Release 压缩包（推荐）

1. 打开 [Releases](https://github.com/Omiusn/iherb-optimizer-zh/releases)，下载最新 `iherb_optimizer_zh_2.7.0.zip`；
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
2. 点击扩展图标 →「在购物车页打开智能拆单面板」；
3. 面板会自动读取优惠码目录并逐个实测（约 60 个码，首次约 30~60 秒，可切换「只检测中国区相关码」更快，进度实时显示）；
4. 查看「最优拆单 + 优惠码方案」，每张拆单卡片可点「应用此拆分（用码 XXX）」：自动调整数量、把其余商品暂存「稍后购买」、应用对应优惠码并刷新页面；
5. 结算当前拆单后回到购物车页，面板会自动弹出「待恢复的剩余商品」，点击「移回购物车」恢复原数量继续下一单；
6. 支持手动添加优惠码、修改限额/运费/品牌活动门槛即时重算、点击「重新优化（强制刷新优惠码列表）」强制重抓候选码。

更详细的版本说明、规则与注意事项见 [extension/使用说明.md](extension/使用说明.md)。

---

## 优惠码来源与更新机制

1. **iHerb 官方活动页**：后台静默抓取当前站点 `/info/sales-and-offers` 的优惠码卡片与说明（失败回退缓存/快照）；
2. **beeherb.ru 聚合页**：扩展内置抓取快照 `extension/bundled_codes.js`（约 60 个码），联网时静默更新并缓存 6 小时；失败后 30 分钟内不重复尝试；
3. **iHerb 接口自动推荐**：`autoPromoCode` / `promoProgressBar`（含清除原码后新出现的推荐）；
4. **页面 `pcode=`、内置 CN 常用码、手动添加码**。

所有候选码在每次优化时都会逐个调用 iHerb `/applyCoupon` 实时实测（不是仅依赖说明文本），测完恢复原优惠码。点「重新优化」/顶部刷新会绕过缓存与失败节流强制重抓两个来源。

---

## 模型与算法说明

### 金额模型

- 折扣基数：`list`（按原价行小计打折，iHerb 常态）或 `base`（按券前价打折，兼容特价可叠加的码），由整单实测校验自动判定；
- 商品行折扣与自动优惠按行取整；支持 0 位小数币种（JPY/KRW 等）与本地化千分位/小数解析；
- 优惠码说明解析：支持俄语 / 英语 / 中文，多档配对、`折`（如 8 折=20%）、`до/up to/最高` 封顶识别、未知币种门槛保守处理、美元门槛自动校准汇率（默认 CNY 6.7007）；
- 接口应用码校验：已应用优惠码必须与当前检测码一致，避免把其它码的折扣误归因。

### 求解器

- **精确 DP**：状态为各商品剩余件数 + 首单码共享名额/限次码使用次数维度；Rust 阈值 `stateCount ≤150,000`、`pairCount ≤1.5e8`、`combinedStates ≤1,000,000`、总件数 `≤800`；JS 回退阈值略低；
- **大购物车启发式**：FFD 装箱起点 + 真实成本贪心起点 + 随机划分 + 确定性模拟退火（移动/交换/拆分/合并/同款归拢）+ 局部打磨，每个候选方案内部用精确 DP 分配受限优惠码；
- 组合拆单是 NP-hard 问题：状态空间内是数学全局精确最优；超出精确阈值的超大购物车为确定性高质量搜索，不保证对所有规模都是数学全局最优；
- 主要约束：单件/总件数、`maxUses`、约束维度乘积上限 20,000（超限时该码按不限次处理避免 OOM）。

---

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
│   └── test_wasm.js         # Rust=JS 一致性/大车性能/桥接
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

# 重新编译 Rust/WASM 核心
bash scripts/build-wasm.sh

# 打包 Release 压缩包（输出到 dist/）
python3 scripts/package.py
```

当前测试规模：`test_logic.js` 54 项、`test_inject.js` 8 组、`test_suite.js` 13 组、`test_wasm.js` 6 组 + 桥接测试、`test_opt.js`。测试覆盖精确 DP 对拍暴力枚举、随机大车/受限码约束、行级取整、免税/免邮/品牌活动边界、解析加固、API v2/v3 与恢复失败路径、Rust/JS 数值一致性、WASM 边界硬化及真实 Edge 扩展加载验证。

---

## 已知限制与免责声明

- 本项目为个人开源工具，**与 iHerb 官方无关**；使用本工具产生的任何订单、优惠码失效、库存/价格变化或账号风险由使用者自行判断与承担。
- iHerb 页面结构、接口版本（v2/v3）、优惠码与免邮/活动规则可能随时变化；如遇失效请提交 Issue 并附脱敏后的页面/接口信息。
- 中国区免税/免邮/品牌活动规则为编写时实测校准，默认值可在面板修改，但最终金额与税费请以 iHerb 结算页为准。
- 拆单应用会真实修改购物车并使用「稍后购买」暂存商品；建议先小规模验证，且确认「待恢复的剩余商品」记录后再继续结算。
- 内置优惠码快照可能过期，以 iHerb 实时接口实测结果为准。

---

## License

[MIT](LICENSE)
