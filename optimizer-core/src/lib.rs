// iHerb optimizer core (Rust -> WebAssembly, no external crates).
// Pure optimization: order evaluation (tax / shipping / coupon) + exact constrained DP +
// multi-start simulated annealing with exact limited-coupon assignment.
//
// Binary protocol (all little-endian) — keep in sync with content.js encoder/decoder:
// Input:
//   [0..8]  magic b"IHOPT001"
//   u32 version (=1)
//   u8 is_cn, u8 decimals, u8 pad, u8 pad
//   f64 tax_rate, tax_free_max, free_shipping_min, shipping_fee, brand_promo_min
//   u32 n_items; per item: u32 qty, f64 list_unit, f64 base_unit,
//     u8 flags(1=isSpecial,2=brandQualifier), pad[3],
//     u8 base_rule_valid, u8 n_steps, pad[2], n_steps × f64 pct (sequential line-level discounts on list line)
//   u32 n_profiles; per profile:
//     u8 flags(1=rateModel,2=discountBaseBase,4=firstOrderOnly), pad[3],
//     u32 max_uses, f64 threshold, u32 n_tiers,
//     tiers: f64 min, f64 pct (NaN = null),
//     eligible: n_items bytes (0/1),
//     unit_price: n_items f64
// Output:
//   u8 status (0 ok, 1 error); if error: u32 len + utf8 bytes
//   ok: u8 exact, u32 n_orders; per order: i32 profile_index(-1 none), n_items u32 counts, f64 total;
//       f64 plan_total

use std::collections::BTreeMap;

const INF: f64 = f64::INFINITY;
// Rust/WASM is ~15-20x faster than JS; allow exact DP up to 17 distinct unit-qty items (3^17 ≈ 129M transitions).
const EXACT_MAX_STATES: usize = 150_000;
const EXACT_MAX_PAIRS: f64 = 150_000_000.0;
const EXACT_MAX_COMBINED: usize = 1_000_000;
const EXACT_MAX_UNITS: usize = 800;
const MAX_LIMIT_DIM_COUNT: usize = 20_000;
const MAX_ITEM_QTY: u32 = 9999;
const MAX_TOTAL_UNITS: usize = 20_000;
const MAX_MAX_USES: u32 = 1_000_000;

static mut RESULT_PTR: *mut u8 = std::ptr::null_mut();
static mut RESULT_LEN: usize = 0;

// Store a boxed slice result and free the previous one (single-threaded wasm).
unsafe fn store_result(v: Vec<u8>) {
    let old_ptr = std::ptr::addr_of!(RESULT_PTR).read();
    let old_len = std::ptr::addr_of!(RESULT_LEN).read();
    if !old_ptr.is_null() {
        let slice = std::ptr::slice_from_raw_parts_mut(old_ptr, old_len);
        drop(Box::from_raw(slice));
    }
    let boxed: Box<[u8]> = v.into_boxed_slice();
    let len = boxed.len();
    let ptr = Box::into_raw(boxed) as *mut u8;
    std::ptr::addr_of_mut!(RESULT_PTR).write(ptr);
    std::ptr::addr_of_mut!(RESULT_LEN).write(len);
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let v = vec![0u8; len];
    let boxed: Box<[u8]> = v.into_boxed_slice();
    Box::into_raw(boxed) as *mut u8
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let slice = std::ptr::slice_from_raw_parts_mut(ptr, len);
    drop(Box::from_raw(slice));
}

#[no_mangle]
pub unsafe extern "C" fn solve(ptr: *const u8, len: usize) {
    if len > 0 && ptr.is_null() {
        store_result(encode_error("null input pointer"));
        return;
    }
    let input = if len == 0 {
        &[][..]
    } else {
        std::slice::from_raw_parts(ptr, len)
    };
    let out = match solve_bytes(input) {
        Ok(v) => v,
        Err(e) => encode_error(&e),
    };
    store_result(out);
}

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    unsafe { std::ptr::addr_of!(RESULT_PTR).read() as *const u8 }
}

#[no_mangle]
pub extern "C" fn result_len() -> usize {
    unsafe { std::ptr::addr_of!(RESULT_LEN).read() }
}

fn encode_error(msg: &str) -> Vec<u8> {
    let mut out = Vec::new();
    out.push(1u8);
    out.extend_from_slice(&(msg.len() as u32).to_le_bytes());
    out.extend_from_slice(msg.as_bytes());
    out
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Reader { data, pos: 0 }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.pos + n > self.data.len() {
            return Err("truncated input".to_string());
        }
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u32(&mut self) -> Result<u32, String> {
        let s = self.take(4)?;
        Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }
    fn f64(&mut self) -> Result<f64, String> {
        let s = self.take(8)?;
        Ok(f64::from_le_bytes([
            s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
        ]))
    }
}

#[derive(Clone)]
struct Item {
    qty: u32,
    list_unit: f64,
    base_unit: f64,
    is_special: bool,
    brand_qualifier: bool,
    base_rule_valid: bool,
    base_rule_steps: Vec<f64>,
}

#[derive(Clone)]
struct Tier {
    min: f64,
    pct: Option<f64>,
}

#[derive(Clone)]
struct Profile {
    rate_model: bool,
    discount_base: bool, // true = base (券前价), false = list (原价)
    tiers: Vec<Tier>,
    threshold: f64,
    eligible: Vec<bool>,
    unit_price: Vec<f64>,
    first_order_only: bool,
    max_uses: u32,
}

struct Config {
    is_cn: bool,
    decimals: u8,
    tax_rate: f64,
    tax_free_max: f64,
    free_shipping_min: f64,
    shipping_fee: f64,
    brand_promo_min: f64,
    items: Vec<Item>,
    profiles: Vec<Profile>,
}

fn parse_config(input: &[u8]) -> Result<Config, String> {
    let mut r = Reader::new(input);
    let magic = r.take(8)?;
    if magic != b"IHOPT001" {
        return Err("bad magic".to_string());
    }
    let version = r.u32()?;
    if version != 1 {
        return Err(format!("unsupported version {}", version));
    }
    let is_cn = r.u8()? != 0;
    if !is_cn {
        return Err("wasm core only supports CN tax/shipping model".to_string());
    }
    let decimals = r.u8()?;
    if decimals > 6 {
        return Err("unsupported decimals".to_string());
    }
    let _p1 = r.u8()?;
    let _p2 = r.u8()?;
    let tax_rate = r.f64()?;
    let tax_free_max = r.f64()?;
    let free_shipping_min = r.f64()?;
    let shipping_fee = r.f64()?;
    let brand_promo_min = r.f64()?;
    let n_items = r.u32()? as usize;
    if n_items > 10_000 {
        return Err("too many items".to_string());
    }
    let mut items = Vec::with_capacity(n_items);
    let mut total_units: usize = 0;
    for _ in 0..n_items {
        let qty = r.u32()?;
        if qty > MAX_ITEM_QTY {
            return Err("item qty too large".to_string());
        }
        total_units = total_units.saturating_add(qty as usize);
        if total_units > MAX_TOTAL_UNITS {
            return Err("too many total units".to_string());
        }
        let list_unit = r.f64()?;
        let base_unit = r.f64()?;
        let flags = r.u8()?;
        let _ = r.take(3)?;
        let base_rule_valid = r.u8()? != 0;
        let n_steps = r.u8()? as usize;
        let _ = r.take(2)?;
        if n_steps > 16 {
            return Err("too many base rule steps".to_string());
        }
        let mut base_rule_steps = Vec::with_capacity(n_steps);
        for _ in 0..n_steps {
            base_rule_steps.push(r.f64()?);
        }
        items.push(Item {
            qty,
            list_unit,
            base_unit,
            is_special: (flags & 1) != 0,
            brand_qualifier: (flags & 2) != 0,
            base_rule_valid,
            base_rule_steps,
        });
    }
    let n_profiles = r.u32()? as usize;
    if n_profiles > 10_000 {
        return Err("too many profiles".to_string());
    }
    let mut profiles = Vec::with_capacity(n_profiles);
    for _ in 0..n_profiles {
        let flags = r.u8()?;
        let _ = r.take(3)?;
        let max_uses = r.u32()?;
        if max_uses > MAX_MAX_USES {
            return Err("max_uses too large".to_string());
        }
        let threshold = r.f64()?;
        let n_tiers = r.u32()? as usize;
        if n_tiers > 1000 {
            return Err("too many tiers".to_string());
        }
        let mut tiers = Vec::with_capacity(n_tiers);
        for _ in 0..n_tiers {
            let min = r.f64()?;
            let pct_raw = r.f64()?;
            let pct = if pct_raw.is_nan() { None } else { Some(pct_raw) };
            tiers.push(Tier { min, pct });
        }
        let elig_bytes = r.take(n_items)?;
        let eligible: Vec<bool> = elig_bytes.iter().map(|&b| b != 0).collect();
        let mut unit_price = Vec::with_capacity(n_items);
        for _ in 0..n_items {
            unit_price.push(r.f64()?);
        }
        profiles.push(Profile {
            rate_model: (flags & 1) != 0,
            discount_base: (flags & 2) != 0,
            tiers,
            threshold,
            eligible,
            unit_price,
            first_order_only: (flags & 4) != 0,
            max_uses,
        });
    }
    if r.pos != input.len() {
        return Err(format!("trailing bytes: {} vs {}", r.pos, input.len()));
    }
    Ok(Config {
        is_cn,
        decimals,
        tax_rate,
        tax_free_max,
        free_shipping_min,
        shipping_fee,
        brand_promo_min,
        items,
        profiles,
    })
}

#[inline]
fn money_round(amount: f64, decimals: u8) -> f64 {
    let m = 10f64.powi(decimals as i32);
    let v = (amount + f64::EPSILON) * m;
    let f = v.floor();
    let r = if v - f >= 0.5 { f + 1.0 } else { f };
    r / m
}

#[inline]
fn line_base_total(it: &Item, k: u32, dec: u8) -> f64 {
    if k == 0 {
        return 0.0;
    }
    if it.base_rule_valid {
        let bp = if it.list_unit > 0.0 {
            it.list_unit
        } else {
            it.base_unit
        };
        let mut line = money_round(bp * k as f64, dec);
        for &pct in &it.base_rule_steps {
            if pct > 0.0 && pct <= 95.0 {
                let disc = money_round(line * pct / 100.0, dec);
                line = money_round(line - disc, dec);
            }
        }
        return line;
    }
    money_round(it.base_unit * k as f64, dec)
}

#[inline]
fn line_gross_with_pct(
    it: &Item,
    k: u32,
    eligible: bool,
    pct: Option<f64>,
    discount_base: bool,
    dec: u8,
) -> f64 {
    if !eligible || pct.is_none() {
        return line_base_total(it, k, dec);
    }
    let p = pct.unwrap();
    if discount_base {
        let line_base = line_base_total(it, k, dec);
        let disc = money_round(line_base * p / 100.0, dec);
        return money_round(line_base - disc, dec);
    }
    let bp = if it.list_unit > 0.0 {
        it.list_unit
    } else {
        it.base_unit
    };
    let line_base = money_round(bp * k as f64, dec);
    let disc = money_round(line_base * p / 100.0, dec);
    money_round(line_base - disc, dec)
}

struct PromoInfo {
    regular_base_subtotal: f64,
    has_brand_qualifier: bool,
}

struct FinalCalc {
    total: f64,
}

fn compute_final(gross: f64, base_subtotal: f64, cfg: &Config, promo: &PromoInfo) -> FinalCalc {
    let mut goods_cost = gross;
    if cfg.is_cn {
        let pre_tax = money_round(gross / (1.0 + cfg.tax_rate), cfg.decimals);
        if pre_tax <= cfg.tax_free_max + 1e-9 {
            goods_cost = pre_tax;
        }
    }
    let mut free_ship = false;
    if base_subtotal + 1e-9 >= cfg.free_shipping_min {
        free_ship = true;
    } else if cfg.is_cn
        && cfg.brand_promo_min > 0.0
        && promo.has_brand_qualifier
        && promo.regular_base_subtotal + 1e-9 >= cfg.brand_promo_min
    {
        free_ship = true;
    }
    let shipping = if free_ship {
        0.0
    } else {
        money_round(cfg.shipping_fee, cfg.decimals)
    };
    FinalCalc {
        total: money_round(goods_cost + shipping, cfg.decimals),
    }
}

#[derive(Clone)]
struct Eval {
    profile_index: Option<usize>,
    total: f64,
    feasible: bool,
}

fn evaluate_order(counts: &[u32], cfg: &Config, allowed: &[usize]) -> Eval {
    let items = &cfg.items;
    let n = items.len();
    let mut list_subtotal = 0.0;
    let mut base_subtotal = 0.0;
    let mut regular_base_subtotal = 0.0;
    let mut has_brand_qualifier = false;
    for i in 0..n {
        let k = if i < counts.len() { counts[i] } else { 0 };
        if k == 0 {
            continue;
        }
        let it = &items[i];
        list_subtotal += money_round(it.list_unit * k as f64, cfg.decimals);
        let line_base = line_base_total(it, k, cfg.decimals);
        base_subtotal += line_base;
        if !it.is_special {
            regular_base_subtotal += line_base;
            if it.brand_qualifier {
                has_brand_qualifier = true;
            }
        }
    }
    list_subtotal = money_round(list_subtotal, cfg.decimals);
    base_subtotal = money_round(base_subtotal, cfg.decimals);
    regular_base_subtotal = money_round(regular_base_subtotal, cfg.decimals);
    let promo_info = PromoInfo {
        regular_base_subtotal,
        has_brand_qualifier,
    };
    let none_final = compute_final(base_subtotal, base_subtotal, cfg, &promo_info);
    let mut best_prof: Option<usize> = None;
    let mut best_total = none_final.total;
    let mut best_savings = 0.0f64;
    let mut best_feasible = cfg.is_cn || base_subtotal <= cfg.tax_free_max + 1e-9;

    for &pidx in allowed {
        if pidx >= cfg.profiles.len() {
            continue;
        }
        let prof = &cfg.profiles[pidx];
        let mut pct: Option<f64> = None;
        if prof.rate_model && !prof.tiers.is_empty() {
            let mut hit: Option<&Tier> = None;
            for t in &prof.tiers {
                if t.pct.is_none() {
                    continue;
                }
                if list_subtotal + 1e-9 >= t.min && hit.map_or(true, |h| t.min >= h.min) {
                    hit = Some(t);
                }
            }
            let Some(h) = hit else { continue };
            pct = h.pct;
        } else if prof.threshold != 0.0 && list_subtotal + 1e-9 < prof.threshold {
            continue;
        }
        let mut gross = 0.0f64;
        if prof.rate_model && pct.is_some() {
            for i in 0..n {
                let k = if i < counts.len() { counts[i] } else { 0 };
                if k == 0 {
                    continue;
                }
                let eligible = prof.eligible.get(i).copied().unwrap_or(false);
                gross += line_gross_with_pct(
                    &items[i],
                    k,
                    eligible,
                    pct,
                    prof.discount_base,
                    cfg.decimals,
                );
            }
        } else {
            for i in 0..n {
                let k = if i < counts.len() { counts[i] } else { 0 };
                if k == 0 {
                    continue;
                }
                let unit = if i < prof.unit_price.len() && !prof.unit_price[i].is_nan() {
                    prof.unit_price[i]
                } else {
                    items[i].base_unit
                };
                gross += money_round(unit * k as f64, cfg.decimals);
            }
        }
        gross = money_round(gross, cfg.decimals);
        let final_calc = compute_final(gross, base_subtotal, cfg, &promo_info);
        let cand_feasible = cfg.is_cn || gross <= cfg.tax_free_max + 1e-9;
        let cand_savings = money_round(base_subtotal - gross, cfg.decimals);
        let mut better = false;
        if cand_feasible {
            if !best_feasible {
                better = true;
            } else if final_calc.total < best_total - 1e-9 {
                better = true;
            } else if (final_calc.total - best_total).abs() <= 1e-9
                && cand_savings > best_savings + 1e-9
            {
                better = true;
            }
        }
        if better {
            best_prof = Some(pidx);
            best_total = final_calc.total;
            best_savings = cand_savings;
            best_feasible = cand_feasible;
        }
    }
    Eval {
        profile_index: best_prof,
        total: best_total,
        feasible: best_feasible,
    }
}

#[derive(Clone)]
struct OrderOptions {
    base: Eval,
    limited: Vec<(usize, Eval)>, // profile index, eval
}

fn get_order_options(
    counts: &[u32],
    cfg: &Config,
    unlimited: &[usize],
    limited_profiles: &[usize],
) -> OrderOptions {
    let base = evaluate_order(counts, cfg, unlimited);
    let mut limited = Vec::new();
    for &pidx in limited_profiles {
        let ev = evaluate_order(counts, cfg, &[pidx]);
        if ev.profile_index == Some(pidx) && ev.feasible {
            limited.push((pidx, ev));
        }
    }
    OrderOptions { base, limited }
}

struct LimitDim {
    max: u32,
    stride: usize,
}

struct LimitInfo {
    dims: Vec<LimitDim>,
    dim_count: usize,
    map: BTreeMap<usize, usize>, // profile index -> dim index
}

impl LimitInfo {
    fn build(cfg: &Config) -> Self {
        let mut dims: Vec<LimitDim> = Vec::new();
        let mut map = BTreeMap::new();
        let total_units = cfg
            .items
            .iter()
            .map(|it| it.qty as usize)
            .sum::<usize>()
            .max(1);
        let mut dim_count: usize = 1;
        let mut first_dim: Option<usize> = None;
        for (idx, p) in cfg.profiles.iter().enumerate() {
            if p.first_order_only {
                let di = match first_dim {
                    Some(d) => d,
                    None => {
                        let next = dim_count.checked_mul(2).unwrap_or(usize::MAX);
                        if next > MAX_LIMIT_DIM_COUNT {
                            continue;
                        }
                        let d = dims.len();
                        dims.push(LimitDim {
                            max: 1,
                            stride: dim_count,
                        });
                        dim_count = next;
                        first_dim = Some(d);
                        d
                    }
                };
                map.insert(idx, di);
            } else if p.max_uses > 0 {
                let max = (p.max_uses as usize).min(total_units).max(1);
                let factor = max.checked_add(1).unwrap_or(usize::MAX);
                let next = dim_count.checked_mul(factor).unwrap_or(usize::MAX);
                if next > MAX_LIMIT_DIM_COUNT {
                    // 与 JS buildLimitDims 保持一致：维度乘积超限时该码退化为不限次，避免内存爆炸
                    continue;
                }
                let di = dims.len();
                dims.push(LimitDim {
                    max: max as u32,
                    stride: dim_count,
                });
                dim_count = next;
                map.insert(idx, di);
            }
        }
        LimitInfo {
            dims,
            dim_count,
            map,
        }
    }
    fn can_use(&self, dim_state: usize, dim_idx: usize) -> bool {
        let d = &self.dims[dim_idx];
        let usage = (dim_state / d.stride) % (d.max as usize + 1);
        usage < d.max as usize
    }
}

fn profile_lists(cfg: &Config, limit: &LimitInfo) -> (Vec<usize>, Vec<usize>) {
    let mut unlimited = Vec::new();
    let mut limited = Vec::new();
    for idx in 0..cfg.profiles.len() {
        if limit.map.contains_key(&idx) {
            limited.push(idx);
        } else {
            unlimited.push(idx);
        }
    }
    (unlimited, limited)
}

// ---------------- Exact constrained DP ----------------

struct BestDecision {
    cost: f64,
    sub: u32,
    prof: i32, // -1 none, >=0 profile index
}

struct ExactSolver<'a> {
    cfg: &'a Config,
    limit: &'a LimitInfo,
    unlimited: &'a [usize],
    limited: &'a [usize],
    n: usize,
    radices: Vec<usize>,
    strides: Vec<usize>,
    state_count: usize,
    opt_cache: Vec<Option<OrderOptions>>,
    memo: Vec<f64>,
    choice_sub: Vec<u32>,
    choice_prof: Vec<i32>,
}

impl<'a> ExactSolver<'a> {
    fn counts_from_idx(&self, idx: usize) -> Vec<u32> {
        let mut c = vec![0u32; self.n];
        for i in 0..self.n {
            c[i] = ((idx / self.strides[i]) % self.radices[i]) as u32;
        }
        c
    }

    fn ensure_options(&mut self, idx: usize, counts: &[u32]) {
        if self.opt_cache[idx].is_none() {
            let opts = get_order_options(counts, self.cfg, self.unlimited, self.limited);
            self.opt_cache[idx] = Some(opts);
        }
    }

    fn solve(&mut self, state_idx: usize, dim_state: usize) -> f64 {
        let comb = state_idx + self.state_count * dim_state;
        if comb >= self.memo.len() {
            return INF;
        }
        let cached = self.memo[comb];
        if !cached.is_nan() {
            return cached;
        }
        let counts = self.counts_from_idx(state_idx);
        let mut first = usize::MAX;
        for i in 0..self.n {
            if counts[i] > 0 {
                first = i;
                break;
            }
        }
        if first == usize::MAX {
            self.memo[comb] = 0.0;
            return 0.0;
        }
        let mut best = BestDecision {
            cost: INF,
            sub: 0,
            prof: -3,
        };
        let mut sub_counts = vec![0u32; self.n];
        self.rec_sub(
            first,
            first,
            &counts,
            &mut sub_counts,
            0,
            state_idx,
            dim_state,
            &mut best,
        );
        if best.sub == 0 {
            self.memo[comb] = INF;
            return INF;
        }
        self.memo[comb] = best.cost;
        self.choice_sub[comb] = best.sub;
        self.choice_prof[comb] = best.prof;
        best.cost
    }

    #[allow(clippy::too_many_arguments)]
    fn rec_sub(
        &mut self,
        pos: usize,
        first: usize,
        counts: &[u32],
        sub_counts: &mut [u32],
        sub_idx: u32,
        state_idx: usize,
        dim_state: usize,
        best: &mut BestDecision,
    ) {
        if pos == self.n {
            if sub_idx == 0 {
                return;
            }
            let sub_idx_usize = sub_idx as usize;
            self.ensure_options(sub_idx_usize, sub_counts);
            let next_state = state_idx - sub_idx_usize;
            // 1) none / unlimited profiles (best option)
            let (base_ok, base_total, base_prof) = {
                let opts = self.opt_cache[sub_idx_usize].as_ref().unwrap();
                (
                    opts.base.feasible,
                    opts.base.total,
                    opts.base.profile_index.map(|x| x as i32).unwrap_or(-1),
                )
            };
            if base_ok {
                let rest = self.solve(next_state, dim_state);
                if rest.is_finite() {
                    let cost = base_total + rest + 1e-7;
                    if cost < best.cost - 1e-9 {
                        best.cost = cost;
                        best.sub = sub_idx;
                        best.prof = base_prof;
                    }
                }
            }
            let lim_len = {
                let opts = self.opt_cache[sub_idx_usize].as_ref().unwrap();
                opts.limited.len()
            };
            for li in 0..lim_len {
                let (pidx, ev_total, feasible) = {
                    let opts = self.opt_cache[sub_idx_usize].as_ref().unwrap();
                    let (pidx, ev) = &opts.limited[li];
                    (*pidx, ev.total, ev.feasible)
                };
                if !feasible {
                    continue;
                }
                let Some(&dim_idx) = self.limit.map.get(&pidx) else {
                    continue;
                };
                if !self.limit.can_use(dim_state, dim_idx) {
                    continue;
                }
                let stride = self.limit.dims[dim_idx].stride;
                let new_dim = dim_state + stride;
                let rest = self.solve(next_state, new_dim);
                if !rest.is_finite() {
                    continue;
                }
                let cost = ev_total + rest + 1e-7;
                if cost < best.cost - 1e-9 {
                    best.cost = cost;
                    best.sub = sub_idx;
                    best.prof = pidx as i32;
                }
            }
            return;
        }
        let start = if pos == first { 1 } else { 0 };
        let max = counts[pos];
        for a in start..=max {
            sub_counts[pos] = a;
            let next_sub = sub_idx + a * (self.strides[pos] as u32);
            self.rec_sub(
                pos + 1,
                first,
                counts,
                sub_counts,
                next_sub,
                state_idx,
                dim_state,
                best,
            );
        }
        sub_counts[pos] = 0;
    }
}

struct PlanOrder {
    counts: Vec<u32>,
    profile_index: i32,
    total: f64,
}

struct PlanData {
    exact: bool,
    orders: Vec<PlanOrder>,
    total: f64,
}

fn build_plan_order(counts: Vec<u32>, profile_index: i32, cfg: &Config) -> PlanOrder {
    let ev = if profile_index >= 0 {
        let p = profile_index as usize;
        if p < cfg.profiles.len() {
            evaluate_order(&counts, cfg, &[p])
        } else {
            evaluate_order(&counts, cfg, &[])
        }
    } else {
        evaluate_order(&counts, cfg, &[])
    };
    PlanOrder {
        counts,
        profile_index: ev.profile_index.map(|x| x as i32).unwrap_or(-1),
        total: ev.total,
    }
}

fn exact_solve(cfg: &Config, limit: &LimitInfo) -> Option<Vec<PlanOrder>> {
    let n = cfg.items.len();
    if n == 0 {
        return Some(Vec::new());
    }
    let q: Vec<u32> = cfg.items.iter().map(|it| it.qty).collect();
    let total_units: usize = q.iter().map(|&v| v as usize).sum();
    if total_units > EXACT_MAX_UNITS {
        return None; // 递归深度保护，改走启发式
    }
    let mut radices = Vec::with_capacity(n);
    let mut strides = Vec::with_capacity(n);
    let mut state_count: usize = 1;
    for i in 0..n {
        radices.push(q[i] as usize + 1);
        strides.push(state_count);
        state_count = match state_count.checked_mul(q[i] as usize + 1) {
            Some(v) => v,
            None => return None,
        };
    }
    let mut pair_count = 1.0f64;
    for &qi in &q {
        pair_count *= ((qi as f64 + 1.0) * (qi as f64 + 2.0)) / 2.0;
    }
    let combined_states = match state_count.checked_mul(limit.dim_count) {
        Some(v) => v,
        None => return None,
    };
    if state_count > EXACT_MAX_STATES
        || pair_count > EXACT_MAX_PAIRS
        || combined_states > EXACT_MAX_COMBINED
    {
        return None;
    }
    let full_idx = state_count - 1;
    let (unlimited, limited) = profile_lists(cfg, limit);
    let mut solver = ExactSolver {
        cfg,
        limit,
        unlimited: &unlimited,
        limited: &limited,
        n,
        radices,
        strides,
        state_count,
        opt_cache: vec![None; state_count],
        memo: vec![f64::NAN; combined_states],
        choice_sub: vec![0u32; combined_states],
        choice_prof: vec![-3i32; combined_states],
    };
    let full_cost = solver.solve(full_idx, 0);
    if !full_cost.is_finite() {
        return None;
    }
    let mut cur = full_idx;
    let mut dim = 0usize;
    let mut guard = 0usize;
    let mut selections: Vec<(u32, i32)> = Vec::new();
    while cur > 0 && guard < 1000 {
        let comb = cur + solver.state_count * dim;
        let sub = solver.choice_sub[comb];
        if sub == 0 {
            break;
        }
        let prof = solver.choice_prof[comb];
        selections.push((sub, prof));
        if prof >= 0 {
            if let Some(&dim_idx) = solver.limit.map.get(&(prof as usize)) {
                dim += solver.limit.dims[dim_idx].stride;
            }
        }
        cur -= sub as usize;
        guard += 1;
    }
    if cur != 0 {
        return None;
    }
    let mut orders = Vec::with_capacity(selections.len());
    for (sub, prof) in selections {
        let counts = solver.counts_from_idx(sub as usize);
        orders.push(build_plan_order(counts, prof, cfg));
    }
    Some(orders)
}

// ---------------- Heuristic (multi-start SA + exact coupon assignment) ----------------

struct Rng {
    state: u32,
}

impl Rng {
    fn new(seed: u32) -> Self {
        Rng { state: seed }
    }
    // exact JS mulberry32
    fn next(&mut self) -> f64 {
        self.state = self.state.wrapping_add(0x6D2B_79F5);
        let a = self.state;
        let t0: u32 = a ^ (a >> 15);
        let t1: u32 = t0.wrapping_mul(1u32 | a);
        let t2: u32 = t1 ^ (t1 >> 7);
        let t3: u32 = t2.wrapping_mul(t1 | 61u32);
        let t4: u32 = t1.wrapping_add(t3) ^ t1;
        let out: u32 = t4 ^ (t4 >> 14);
        (out as f64) / 4_294_967_296.0
    }
}

struct HeuristicSolver<'a> {
    cfg: &'a Config,
    limit: &'a LimitInfo,
    unlimited: Vec<usize>,
    limited: Vec<usize>,
    n: usize,
    units: Vec<u32>, // unit -> item index
    units_by_item: Vec<Vec<u32>>, // item -> unit indices
    option_cache: BTreeMap<Vec<u32>, OrderOptions>,
    min_ship_list: f64,
    cap_base: f64,
    all_profiles: Vec<usize>,
}

impl<'a> HeuristicSolver<'a> {
    fn new(cfg: &'a Config, limit: &'a LimitInfo) -> Self {
        let (unlimited, limited) = profile_lists(cfg, limit);
        let n = cfg.items.len();
        let mut units = Vec::new();
        let mut units_by_item = vec![Vec::new(); n];
        for i in 0..n {
            for _ in 0..cfg.items[i].qty {
                let ui = units.len() as u32;
                units.push(i as u32);
                units_by_item[i].push(ui);
            }
        }
        let cap_base = if cfg.is_cn {
            cfg.tax_free_max * (1.0 + cfg.tax_rate)
        } else {
            cfg.tax_free_max
        };
        HeuristicSolver {
            cfg,
            limit,
            unlimited,
            limited,
            n,
            units,
            units_by_item,
            option_cache: BTreeMap::new(),
            min_ship_list: cfg.free_shipping_min,
            cap_base,
            all_profiles: (0..cfg.profiles.len()).collect(),
        }
    }

    fn counts_of_units(&self, unit_list: &[u32]) -> Vec<u32> {
        let mut c = vec![0u32; self.n];
        for &ui in unit_list {
            if let Some(&item_idx) = self.units.get(ui as usize) {
                c[item_idx as usize] += 1;
            }
        }
        c
    }

    fn units_from_counts(&self, counts: &[u32]) -> Vec<u32> {
        let mut out = Vec::new();
        for i in 0..self.n {
            let k = counts[i] as usize;
            for j in 0..k {
                if let Some(&ui) = self.units_by_item[i].get(j) {
                    out.push(ui);
                }
            }
        }
        out
    }

    fn ensure_option(&mut self, counts: &[u32]) {
        if !self.option_cache.contains_key(counts) {
            let opts = get_order_options(counts, self.cfg, &self.unlimited, &self.limited);
            self.option_cache.insert(counts.to_vec(), opts);
        }
    }

    fn assignment_cost(&mut self, sol: &[Vec<u32>]) -> f64 {
        if sol.is_empty() {
            return 0.0;
        }
        if self.limited.is_empty() {
            let mut total = 0.0;
            for units in sol {
                if units.is_empty() {
                    continue;
                }
                let counts = self.counts_of_units(units);
                self.ensure_option(&counts);
                total += self.option_cache.get(&counts).unwrap().base.total;
            }
            return total;
        }
        let s = self.limit.dim_count;
        let mut cur = vec![INF; s];
        cur[0] = 0.0;
        for units in sol {
            if units.is_empty() {
                continue;
            }
            let counts = self.counts_of_units(units);
            self.ensure_option(&counts);
            let opts = self.option_cache.get(&counts).unwrap();
            let mut nxt = vec![INF; s];
            for ds in 0..s {
                if !(cur[ds] < INF) {
                    continue;
                }
                let base_cost = cur[ds] + opts.base.total;
                if base_cost < nxt[ds] - 1e-9 {
                    nxt[ds] = base_cost;
                }
                for (pidx, ev) in opts.limited.iter() {
                    let Some(&dim_idx) = self.limit.map.get(pidx) else {
                        continue;
                    };
                    if !self.limit.can_use(ds, dim_idx) {
                        continue;
                    }
                    let nds = ds + self.limit.dims[dim_idx].stride;
                    if nds >= s {
                        continue;
                    }
                    let c = cur[ds] + ev.total;
                    if c < nxt[nds] - 1e-9 {
                        nxt[nds] = c;
                    }
                }
            }
            cur = nxt;
        }
        let mut best = INF;
        for &c in &cur {
            if c < best - 1e-12 {
                best = c;
            }
        }
        best
    }

    fn assignment_choices(&mut self, sol: &[Vec<u32>]) -> (f64, Vec<i32>) {
        let k = sol.len();
        if self.limited.is_empty() {
            let mut cost = 0.0;
            let mut choices = vec![-1i32; k];
            for j in 0..k {
                if sol[j].is_empty() {
                    continue;
                }
                let counts = self.counts_of_units(&sol[j]);
                self.ensure_option(&counts);
                let opts = self.option_cache.get(&counts).unwrap();
                cost += opts.base.total;
                choices[j] = opts.base.profile_index.map(|x| x as i32).unwrap_or(-1);
            }
            return (cost, choices);
        }
        let s = self.limit.dim_count;
        let mut cur = vec![INF; s];
        let mut cur_choices: Vec<Vec<i32>> = vec![Vec::new(); s];
        cur[0] = 0.0;
        for j in 0..k {
            if sol[j].is_empty() {
                continue;
            }
            let counts = self.counts_of_units(&sol[j]);
            self.ensure_option(&counts);
            let opts = self.option_cache.get(&counts).unwrap();
            let base_prof = opts.base.profile_index.map(|x| x as i32).unwrap_or(-1);
            let mut nxt = vec![INF; s];
            let mut nxt_choices: Vec<Vec<i32>> = vec![Vec::new(); s];
            for ds in 0..s {
                if !(cur[ds] < INF) {
                    continue;
                }
                let base_cost = cur[ds] + opts.base.total;
                if base_cost < nxt[ds] - 1e-9 {
                    nxt[ds] = base_cost;
                    let mut arr = cur_choices[ds].clone();
                    arr.push(base_prof);
                    nxt_choices[ds] = arr;
                }
                for (pidx, ev) in opts.limited.iter() {
                    let Some(&dim_idx) = self.limit.map.get(pidx) else {
                        continue;
                    };
                    if !self.limit.can_use(ds, dim_idx) {
                        continue;
                    }
                    let nds = ds + self.limit.dims[dim_idx].stride;
                    if nds >= s {
                        continue;
                    }
                    let c = cur[ds] + ev.total;
                    if c < nxt[nds] - 1e-9 {
                        nxt[nds] = c;
                        let mut arr = cur_choices[ds].clone();
                        arr.push(*pidx as i32);
                        nxt_choices[nds] = arr;
                    }
                }
            }
            cur = nxt;
            cur_choices = nxt_choices;
        }
        let mut best_ds = 0usize;
        let mut best_cost = INF;
        for ds in 0..s {
            if cur[ds] < best_cost - 1e-12 {
                best_cost = cur[ds];
                best_ds = ds;
            }
        }
        (best_cost, cur_choices[best_ds].clone())
    }

    fn ffd(&self, mode: u8, seed: u32) -> Vec<Vec<u32>> {
        let u = self.units.len();
        let base_price: Vec<f64> = self.cfg.items.iter().map(|it| it.base_unit).collect();
        let list_price: Vec<f64> = self
            .cfg
            .items
            .iter()
            .map(|it| {
                if it.list_unit > 0.0 {
                    it.list_unit
                } else {
                    it.base_unit
                }
            })
            .collect();
        let mut idx: Vec<u32> = (0..u as u32).collect();
        if mode == 1 {
            idx.sort_by(|&a, &b| {
                let pa = list_price[self.units[a as usize] as usize];
                let pb = list_price[self.units[b as usize] as usize];
                pb.partial_cmp(&pa).unwrap_or(std::cmp::Ordering::Equal)
            });
        } else if mode == 0 {
            idx.sort_by(|&a, &b| {
                let pa = base_price[self.units[a as usize] as usize];
                let pb = base_price[self.units[b as usize] as usize];
                pb.partial_cmp(&pa).unwrap_or(std::cmp::Ordering::Equal)
            });
        } else {
            let mut rng = Rng::new(seed);
            for i in (1..u).rev() {
                let j = (rng.next() * (i as f64 + 1.0)).floor() as usize;
                let j = j.min(i);
                idx.swap(i, j);
            }
            let noise: Vec<f64> = (0..u).map(|_| (rng.next() - 0.5) * 20.0).collect();
            idx.sort_by(|&a, &b| {
                let va = base_price[self.units[a as usize] as usize] + noise[a as usize];
                let vb = base_price[self.units[b as usize] as usize] + noise[b as usize];
                vb.partial_cmp(&va).unwrap_or(std::cmp::Ordering::Equal)
            });
        }
        struct FfdOrder {
            units: Vec<u32>,
            list_sum: f64,
        }
        let mut orders: Vec<FfdOrder> = Vec::new();
        let mut sums: Vec<f64> = Vec::new();
        for ui in idx {
            let it = self.units[ui as usize] as usize;
            let w = base_price[it];
            let lw = list_price[it];
            let mut best_oi: i32 = -1;
            let mut best_score = INF;
            for oi in 0..orders.len() {
                if sums[oi] + w <= self.cap_base + 1e-9 {
                    let before_gap = (self.min_ship_list - orders[oi].list_sum).max(0.0);
                    let after_gap =
                        (self.min_ship_list - (orders[oi].list_sum + lw)).max(0.0);
                    let score = ((sums[oi] + w) / self.cap_base) * 10.0
                        - (before_gap - after_gap) * 0.05;
                    if score < best_score {
                        best_score = score;
                        best_oi = oi as i32;
                    }
                }
            }
            if best_oi >= 0 {
                let oi = best_oi as usize;
                orders[oi].units.push(ui);
                sums[oi] += w;
                orders[oi].list_sum += lw;
            } else {
                orders.push(FfdOrder {
                    units: vec![ui],
                    list_sum: lw,
                });
                sums.push(w);
            }
        }
        orders.into_iter().map(|o| o.units).collect()
    }

    fn greedy_start(&self) -> Vec<Vec<u32>> {
        let mut unit_items: Vec<usize> = Vec::with_capacity(self.units.len());
        for i in 0..self.n {
            for _ in 0..self.cfg.items[i].qty {
                unit_items.push(i);
            }
        }
        unit_items.sort_by(|&a, &b| {
            self.cfg.items[b]
                .base_unit
                .partial_cmp(&self.cfg.items[a].base_unit)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let mut orders: Vec<Vec<u32>> = Vec::new();
        for i in unit_items {
            let mut best: Option<(bool, usize, f64)> = None; // (add_existing, order_idx, delta)
            for oi in 0..orders.len() {
                let prev_eval = evaluate_order(&orders[oi], self.cfg, &self.all_profiles);
                orders[oi][i] += 1;
                let next_eval = evaluate_order(&orders[oi], self.cfg, &self.all_profiles);
                orders[oi][i] -= 1;
                if !next_eval.feasible {
                    continue;
                }
                let delta = next_eval.total - prev_eval.total;
                if best.map_or(true, |(_, _, bd)| delta < bd) {
                    best = Some((true, oi, delta));
                }
            }
            let mut single = vec![0u32; self.n];
            single[i] = 1;
            let single_eval = evaluate_order(&single, self.cfg, &self.all_profiles);
            if single_eval.feasible && best.map_or(true, |(_, _, bd)| single_eval.total < bd) {
                best = Some((false, 0, single_eval.total));
            }
            match best {
                None => {
                    let mut forced = vec![0u32; self.n];
                    forced[i] = 1;
                    orders.push(forced);
                }
                Some((true, oi, _)) => {
                    orders[oi][i] += 1;
                }
                Some((false, _, _)) => {
                    let mut fresh = vec![0u32; self.n];
                    fresh[i] = 1;
                    orders.push(fresh);
                }
            }
        }
        let mut best_total = 0.0;
        for o in &orders {
            let e = evaluate_order(o, self.cfg, &self.all_profiles);
            if !e.feasible {
                best_total = INF;
                break;
            }
            best_total += e.total;
        }
        for _ in 0..20 {
            let mut improved = false;
            'outer: for a in 0..orders.len() {
                for b in (a + 1)..orders.len() {
                    let merged: Vec<u32> = (0..self.n)
                        .map(|i| orders[a][i] + orders[b][i])
                        .collect();
                    let me = evaluate_order(&merged, self.cfg, &self.all_profiles);
                    if !me.feasible {
                        continue;
                    }
                    let ea = evaluate_order(&orders[a], self.cfg, &self.all_profiles);
                    let eb = evaluate_order(&orders[b], self.cfg, &self.all_profiles);
                    let old_sum = ea.total + eb.total;
                    if best_total - old_sum + me.total < best_total - 1e-9 {
                        orders.remove(b);
                        orders[a] = merged;
                        best_total = best_total - old_sum + me.total;
                        improved = true;
                        break 'outer;
                    }
                }
            }
            if !improved {
                break;
            }
        }
        orders
            .iter()
            .map(|counts| self.units_from_counts(counts))
            .filter(|u| !u.is_empty())
            .collect()
    }

    fn random_partition(&self) -> Vec<Vec<u32>> {
        let u = self.units.len();
        let mut rng = Rng::new(424242);
        let mut idx: Vec<u32> = (0..u as u32).collect();
        for i in (1..u).rev() {
            let j = (rng.next() * (i as f64 + 1.0)).floor() as usize;
            let j = j.min(i);
            idx.swap(i, j);
        }
        let raw_group_count = 2 + (rng.next() * 3.0).floor() as usize;
        let group_count = raw_group_count.min(u).max(2);
        let mut groups: Vec<Vec<u32>> = vec![Vec::new(); group_count];
        for (k, &ui) in idx.iter().enumerate() {
            groups[k % group_count].push(ui);
        }
        groups.retain(|g| !g.is_empty());
        groups
    }

    fn clone_sol(sol: &[Vec<u32>]) -> Vec<Vec<u32>> {
        sol.iter().cloned().collect()
    }

    fn anneal(&mut self, initial: &[Vec<u32>], max_iter: usize, seed: u32) -> Vec<Vec<u32>> {
        let mut rng = Rng::new(seed);
        let mut sol: Vec<Vec<u32>> = initial
            .iter()
            .filter(|o| !o.is_empty())
            .cloned()
            .collect();
        let mut cur_cost = self.assignment_cost(&sol);
        let mut best = Self::clone_sol(&sol);
        let mut best_cost = cur_cost;
        if sol.is_empty() {
            return best;
        }
        let t0 = (cur_cost * 0.025).max(6.0);
        let t1 = 0.3f64;
        let list_price: Vec<f64> = self
            .cfg
            .items
            .iter()
            .map(|it| {
                if it.list_unit > 0.0 {
                    it.list_unit
                } else {
                    it.base_unit
                }
            })
            .collect();
        let units = self.units.clone();
        for iter in 0..max_iter {
            if sol.is_empty() {
                break;
            }
            let elapsed_frac = (iter as f64 / max_iter.max(1) as f64).min(1.0);
            let frac = if elapsed_frac >= 1.0 {
                1.0
            } else {
                (elapsed_frac * 2.0) % 1.0
            };
            let temp = t0 * (t1 / t0).powf(frac);
            let r = rng.next();
            let mut cand = Self::clone_sol(&sol);
            let mut valid = false;
            if r < 0.34 {
                let a = (rng.next() * cand.len() as f64).floor() as usize;
                let a = a.min(cand.len() - 1);
                if cand[a].len() > 1 {
                    let idx = (rng.next() * cand[a].len() as f64).floor() as usize;
                    let idx = idx.min(cand[a].len() - 1);
                    let ui = cand[a][idx];
                    let dest = (rng.next() * (cand.len() + 1) as f64).floor() as usize;
                    let dest = dest.min(cand.len());
                    if dest != a {
                        if dest < cand.len() {
                            cand[a].remove(idx);
                            cand[dest].push(ui);
                            valid = true;
                        } else {
                            cand[a].remove(idx);
                            cand.push(vec![ui]);
                            valid = true;
                        }
                    }
                }
            } else if r < 0.64 {
                if cand.len() >= 2 {
                    let a = (rng.next() * cand.len() as f64).floor() as usize;
                    let a = a.min(cand.len() - 1);
                    let b = (rng.next() * cand.len() as f64).floor() as usize;
                    let b = b.min(cand.len() - 1);
                    if a != b && !cand[a].is_empty() && !cand[b].is_empty() {
                        let ia = (rng.next() * cand[a].len() as f64).floor() as usize;
                        let ia = ia.min(cand[a].len() - 1);
                        let ib = (rng.next() * cand[b].len() as f64).floor() as usize;
                        let ib = ib.min(cand[b].len() - 1);
                        if units[cand[a][ia] as usize] != units[cand[b][ib] as usize] {
                            let tmp = cand[a][ia];
                            cand[a][ia] = cand[b][ib];
                            cand[b][ib] = tmp;
                            valid = true;
                        }
                    }
                }
            } else if r < 0.79 {
                let a = (rng.next() * cand.len() as f64).floor() as usize;
                let a = a.min(cand.len() - 1);
                if cand[a].len() >= 2 {
                    let mut arr = cand[a].clone();
                    let p1: Vec<u32>;
                    let p2: Vec<u32>;
                    if rng.next() < 0.5 {
                        arr.sort_by(|&x, &y| {
                            let px = list_price[units[x as usize] as usize];
                            let py = list_price[units[y as usize] as usize];
                            py.partial_cmp(&px).unwrap_or(std::cmp::Ordering::Equal)
                        });
                        let k = 1 + (rng.next() * (arr.len() - 1) as f64).floor() as usize;
                        let k = k.min(arr.len() - 1);
                        p1 = arr[..k].to_vec();
                        p2 = arr[k..].to_vec();
                    } else {
                        let mut a1 = Vec::new();
                        let mut a2 = Vec::new();
                        for x in arr {
                            if rng.next() < 0.5 {
                                a1.push(x);
                            } else {
                                a2.push(x);
                            }
                        }
                        p1 = a1;
                        p2 = a2;
                    }
                    if !p1.is_empty() && !p2.is_empty() {
                        cand[a] = p1;
                        cand.push(p2);
                        valid = true;
                    }
                }
            } else if r < 0.9 {
                if cand.len() >= 2 {
                    let a = (rng.next() * cand.len() as f64).floor() as usize;
                    let a = a.min(cand.len() - 1);
                    let b = (rng.next() * cand.len() as f64).floor() as usize;
                    let b = b.min(cand.len() - 1);
                    if a != b {
                        let moved = cand[b].clone();
                        cand[a].extend(moved);
                        cand.remove(b);
                        valid = true;
                    }
                }
            } else {
                if cand.len() >= 2 {
                    let a = (rng.next() * cand.len() as f64).floor() as usize;
                    let a = a.min(cand.len() - 1);
                    if !cand[a].is_empty() {
                        let pick = (rng.next() * cand[a].len() as f64).floor() as usize;
                        let pick = pick.min(cand[a].len() - 1);
                        let it = units[cand[a][pick] as usize];
                        let mut moving: Vec<u32> = Vec::new();
                        let mut remain: Vec<u32> = Vec::new();
                        for &x in &cand[a] {
                            if units[x as usize] == it {
                                moving.push(x);
                            } else {
                                remain.push(x);
                            }
                        }
                        if !remain.is_empty() {
                            let b = (rng.next() * cand.len() as f64).floor() as usize;
                            let b = b.min(cand.len() - 1);
                            if a != b {
                                cand[a] = remain;
                                cand[b].extend(moving);
                                valid = true;
                            }
                        }
                    }
                }
            }
            if !valid {
                continue;
            }
            let res_cost = self.assignment_cost(&cand);
            let delta = res_cost - cur_cost;
            if delta < 0.0 || rng.next() < (-delta / temp).exp() {
                sol = cand;
                cur_cost = res_cost;
                if res_cost < best_cost - 1e-9 {
                    best_cost = res_cost;
                    best = Self::clone_sol(&sol);
                }
            }
        }
        best
    }

    fn try_candidate(&mut self, cand: &[Vec<u32>], best_cost: &mut f64, eval_left: &mut usize) -> bool {
        if *eval_left == 0 || cand.is_empty() || cand.iter().any(|o| o.is_empty()) {
            return false;
        }
        *eval_left -= 1;
        let c = self.assignment_cost(cand);
        if c < *best_cost - 1e-6 {
            *best_cost = c;
            true
        } else {
            false
        }
    }

    fn polish(&mut self, mut best_sol: Vec<Vec<u32>>, mut best_cost: f64) -> Vec<Vec<u32>> {
        let units = self.units.clone();
        let u = units.len();
        // 严格限制候选评估次数，避免大购物车 polish 在 O(U²) 交换上耗时爆炸（JS 版用 180ms 时间上限）
        let mut eval_left: usize = if u <= 40 { 20_000 } else { 2_000 };
        for _round in 0..50 {
            if eval_left == 0 {
                break;
            }
            let mut improved = false;
            'outer_move: for a in 0..best_sol.len() {
                if eval_left == 0 { break; }
                if best_sol[a].len() <= 1 {
                    continue;
                }
                for i in 0..best_sol[a].len() {
                    if eval_left == 0 { break; }
                    let ui = best_sol[a][i];
                    for b in 0..best_sol.len() {
                        if eval_left == 0 { break; }
                        if b == a {
                            continue;
                        }
                        let mut cand = Self::clone_sol(&best_sol);
                        cand[a].remove(i);
                        cand[b].push(ui);
                        if self.try_candidate(&cand, &mut best_cost, &mut eval_left) {
                            best_sol = cand;
                            improved = true;
                            break 'outer_move;
                        }
                    }
                    if eval_left == 0 { break; }
                    let mut cand = Self::clone_sol(&best_sol);
                    cand[a].remove(i);
                    cand.push(vec![ui]);
                    if self.try_candidate(&cand, &mut best_cost, &mut eval_left) {
                        best_sol = cand;
                        improved = true;
                        break 'outer_move;
                    }
                }
            }
            if improved {
                continue;
            }
            'outer_merge: for a in 0..best_sol.len() {
                if eval_left == 0 { break; }
                for b in (a + 1)..best_sol.len() {
                    if eval_left == 0 { break; }
                    let mut cand = Self::clone_sol(&best_sol);
                    let moved = cand[b].clone();
                    cand[a].extend(moved);
                    cand.remove(b);
                    if self.try_candidate(&cand, &mut best_cost, &mut eval_left) {
                        best_sol = cand;
                        improved = true;
                        break 'outer_merge;
                    }
                }
            }
            if improved {
                continue;
            }
            'outer_swap: for a in 0..best_sol.len() {
                if eval_left == 0 { break; }
                for b in (a + 1)..best_sol.len() {
                    if eval_left == 0 { break; }
                    for i in 0..best_sol[a].len() {
                        if eval_left == 0 { break; }
                        for j in 0..best_sol[b].len() {
                            if eval_left == 0 { break; }
                            if units[best_sol[a][i] as usize] == units[best_sol[b][j] as usize] {
                                continue;
                            }
                            let mut cand = Self::clone_sol(&best_sol);
                            let tmp = cand[a][i];
                            cand[a][i] = cand[b][j];
                            cand[b][j] = tmp;
                            if self.try_candidate(&cand, &mut best_cost, &mut eval_left) {
                                best_sol = cand;
                                improved = true;
                                break 'outer_swap;
                            }
                        }
                    }
                }
            }
            if improved {
                continue;
            }
            'outer_split: for a in 0..best_sol.len() {
                if eval_left == 0 { break; }
                if best_sol[a].len() < 2 {
                    continue;
                }
                for i in 0..best_sol[a].len() {
                    if eval_left == 0 { break; }
                    let ui = best_sol[a][i];
                    let mut cand = Self::clone_sol(&best_sol);
                    cand[a].remove(i);
                    cand.push(vec![ui]);
                    if self.try_candidate(&cand, &mut best_cost, &mut eval_left) {
                        best_sol = cand;
                        improved = true;
                        break 'outer_split;
                    }
                }
            }
            if !improved {
                break;
            }
        }
        best_sol
    }

    fn solve(&mut self) -> Vec<PlanOrder> {
        let u = self.units.len();
        if u == 0 {
            return Vec::new();
        }
        let mut starts: Vec<Vec<Vec<u32>>> = Vec::new();
        starts.push(self.ffd(0, 0));
        starts.push(self.ffd(1, 0));
        starts.push(self.ffd(2, 12345));
        starts.push(self.ffd(2, 67890));
        starts.push(self.ffd(2, 24680));
        starts.push(self.ffd(2, 13579));
        // 真实成本贪心起点是 O(U·K·P·n)，超大购物车跳过以免启动阶段过慢（FFD/随机起点已足够）
        if u <= 80 {
            let greedy = self.greedy_start();
            if !greedy.is_empty() {
                starts.push(greedy);
            }
        }
        starts.push(vec![(0..u as u32).collect()]);
        starts.retain(|s| !s.is_empty());

        let mut ranked: Vec<(Vec<Vec<u32>>, f64)> = starts
            .into_iter()
            .map(|sol| {
                let c = self.assignment_cost(&sol);
                (sol, c)
            })
            .collect();
        ranked.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
        if ranked.is_empty() {
            return Vec::new();
        }
        let mut best_sol = Self::clone_sol(&ranked[0].0);
        let mut best_cost = ranked[0].1;
        let mut run_inputs: Vec<Vec<Vec<u32>>> = ranked.iter().take(3).map(|r| r.0.clone()).collect();
        let rand_sol = self.random_partition();
        if !rand_sol.is_empty() {
            run_inputs.push(rand_sol);
        }
        // Deterministic iteration budget scaled by unit count and constraint-state size:
        // ~2.5M unit-operations per run, clamped to [1.5k, 120k] iterations.
        // Large carts with limited-coupon DP states get fewer iterations so worst-case stays well under the 20s bridge timeout.
        let dim_factor = if u > 40 { self.limit.dim_count.clamp(1, 64) } else { 1 };
        let work_scale = u.max(1).saturating_mul(dim_factor);
        let max_iter = (2_500_000usize / work_scale.max(1)).clamp(1_500, 120_000);
        for (si, input) in run_inputs.iter().enumerate() {
            let res = self.anneal(
                input,
                max_iter,
                20261218u32.wrapping_add((si as u32) * 977),
            );
            let c = self.assignment_cost(&res);
            if c < best_cost - 1e-9 {
                best_cost = c;
                best_sol = res;
            }
        }
        best_sol = self.polish(best_sol, best_cost);
        let (_cost, choices) = self.assignment_choices(&best_sol);
        let mut out = Vec::new();
        for (j, units) in best_sol.iter().enumerate() {
            if units.is_empty() {
                continue;
            }
            let counts = self.counts_of_units(units);
            let pidx = choices.get(j).copied().unwrap_or(-1);
            out.push(build_plan_order(counts, pidx, self.cfg));
        }
        out
    }
}

fn optimize(cfg: &Config) -> PlanData {
    let limit = LimitInfo::build(cfg);
    if let Some(orders) = exact_solve(cfg, &limit) {
        let mut total = 0.0;
        for o in &orders {
            total += o.total;
        }
        total = money_round(total, cfg.decimals);
        return PlanData {
            exact: true,
            orders,
            total,
        };
    }
    let mut hs = HeuristicSolver::new(cfg, &limit);
    let orders = hs.solve();
    let mut total = 0.0;
    for o in &orders {
        total += o.total;
    }
    total = money_round(total, cfg.decimals);
    PlanData {
        exact: false,
        orders,
        total,
    }
}

fn encode_plan(plan: &PlanData, n_items: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(32 + plan.orders.len() * (16 + n_items * 4));
    out.push(0u8);
    out.push(if plan.exact { 1 } else { 0 });
    out.extend_from_slice(&(plan.orders.len() as u32).to_le_bytes());
    for o in &plan.orders {
        out.extend_from_slice(&o.profile_index.to_le_bytes());
        for i in 0..n_items {
            let c = o.counts.get(i).copied().unwrap_or(0);
            out.extend_from_slice(&c.to_le_bytes());
        }
        out.extend_from_slice(&o.total.to_le_bytes());
    }
    out.extend_from_slice(&plan.total.to_le_bytes());
    out
}

fn solve_bytes(input: &[u8]) -> Result<Vec<u8>, String> {
    let cfg = parse_config(input)?;
    let n_items = cfg.items.len();
    let plan = optimize(&cfg);
    Ok(encode_plan(&plan, n_items))
}
