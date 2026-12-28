// iHerb optimizer core (Rust -> WebAssembly, pure std, no external crates).
// 1:1 port of swarm-notes/main-proto/engine_frozen.js (frozen protocol v1/v2/v3).
//
// Binary protocol (all little-endian):
// Input:
//   [0..8] magic b"IHOPT001"
//   u32 version (1, 2, 3 or 4)
//   u8 is_cn, u8 decimals, u8 pad, u8 pad
//   f64 tax_rate, tax_free_max, free_shipping_min, shipping_fee, brand_promo_min
//   u32 n_items; per item: u32 qty, f64 list_unit, f64 base_unit,
//     u8 flags(1=isSpecial,2=brandQualifier), pad[3],
//     u8 has_base_rule, u8 n_steps, pad[2], n_steps x f64 pct
//   u32 n_profiles; per profile:
//     u8 flags(1=rateModel,2=discountBaseBase,4=firstOrderOnly,8=codeFreeShip), pad[3],
//     u32 max_uses, f64 threshold, u32 n_tiers,
//     tiers: f64 min, f64 pct (NaN = null), eligible n_items bytes,
//     unit_price n_items f64
//   v2 tail (version>=2): per profile u32 fixed_off_minor, u32 cap_minor
//   v3 tail (version>=3): n_items x f64 qual_unit_price (NaN/non-finite = none)
//   v4 tail (version>=4): n_items x f64 unit_weight_kg + f64 ship_max_weight_kg + f64 ship_max_amount
// Output:
//   u8 status (0 ok, 1 error); if error: u32 len + utf8 bytes
//   ok: u8 exact, u32 n_orders; per order: i32 profile_index(-1 none),
//       n_items u32 counts, f64 total; f64 plan_total

use std::collections::HashMap;

const INF: i64 = 0x3fffffff; // 1,073,741,823 minor units, matches JS sentinel
const MAX_SUMMARY_CACHE: usize = 500_000;
const MAX_PART_CACHE: usize = 60_000;

// Frozen Rust-side DP budgets (per RUST_PORT_SPEC.md).
const DP_MAX_UNITS: i64 = 800;
const DP_MAX_STATE_COUNT: i64 = 2_200_000;
const DP_MAX_COMPLETED: u64 = 2_000_000;
const DP_MAX_LEAF_OPS: u64 = 30_000_000;
const DP_MAX_NEW_SUM: u64 = 3_000_000;
const DP_MAX_PAIRS: f64 = 1e14;
const DP_DENSE_LIMIT: i64 = 20_000_000;
const DP_HARD_COMB_LIMIT: i64 = 25_000_000;

static mut RESULT_PTR: *mut u8 = std::ptr::null_mut();
static mut RESULT_LEN: usize = 0;
static mut DIAG_STAGE: u32 = 0;
static mut DIAG_INFO: i64 = 0;
static mut PANIC_BUF: [u8; 600] = [0u8; 600];
static mut PANIC_LEN: usize = 0;
static mut PANIC_LOC_BUF: [u8; 200] = [0u8; 200];
static mut PANIC_LOC_LEN: usize = 0;
static mut BT_BUF: [u8; 2400] = [0u8; 2400];
static mut BT_LEN: usize = 0;

#[no_mangle]
pub extern "C" fn diag_bt_buf() -> *const u8 {
    std::ptr::addr_of!(BT_BUF).cast::<u8>()
}

#[no_mangle]
pub extern "C" fn diag_bt_len() -> usize {
    unsafe { std::ptr::addr_of!(BT_LEN).read() }
}
static mut DIAG_DUMP: [i64; 24] = [0i64; 24];

#[no_mangle]
pub extern "C" fn diag_dump() -> *const i64 {
    std::ptr::addr_of!(DIAG_DUMP).cast::<i64>()
}

#[no_mangle]
pub extern "C" fn diag_dump_len() -> usize {
    24
}

#[no_mangle]
pub extern "C" fn diag_stage() -> u32 {
    unsafe { std::ptr::addr_of!(DIAG_STAGE).read() }
}

#[no_mangle]
pub extern "C" fn diag_info() -> i64 {
    unsafe { std::ptr::addr_of!(DIAG_INFO).read() }
}

#[no_mangle]
pub extern "C" fn diag_panic_buf() -> *const u8 {
    std::ptr::addr_of!(PANIC_BUF).cast::<u8>()
}

#[no_mangle]
pub extern "C" fn diag_panic_len() -> usize {
    unsafe { std::ptr::addr_of!(PANIC_LEN).read() }
}

#[no_mangle]
pub extern "C" fn diag_loc_buf() -> *const u8 {
    std::ptr::addr_of!(PANIC_LOC_BUF).cast::<u8>()
}

#[no_mangle]
pub extern "C" fn diag_loc_len() -> usize {
    unsafe { std::ptr::addr_of!(PANIC_LOC_LEN).read() }
}

fn install_hook() {
    std::panic::set_hook(Box::new(|info: &std::panic::PanicHookInfo| {
        let msg = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "non-str panic".to_string()
        };
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "?".to_string());
        unsafe {
            let mb = msg.as_bytes();
            let n = mb.len().min(600);
            std::ptr::copy_nonoverlapping(mb.as_ptr(), std::ptr::addr_of_mut!(PANIC_BUF).cast::<u8>(), n);
            std::ptr::addr_of_mut!(PANIC_LEN).write(n);
            let lb = loc.as_bytes();
            let ln = lb.len().min(200);
            std::ptr::copy_nonoverlapping(lb.as_ptr(), std::ptr::addr_of_mut!(PANIC_LOC_BUF).cast::<u8>(), ln);
            std::ptr::addr_of_mut!(PANIC_LOC_LEN).write(ln);
            let bt = std::backtrace::Backtrace::force_capture();
            let bs = format!("{bt}");
            let bn = bs.len().min(2400);
            std::ptr::copy_nonoverlapping(bs.as_ptr(), std::ptr::addr_of_mut!(BT_BUF).cast::<u8>(), bn);
            std::ptr::addr_of_mut!(BT_LEN).write(bn);
        }
    }));
}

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
    // Reset per-call diagnostic state so a previous solve cannot leak buffers.
    std::ptr::addr_of_mut!(DIAG_STAGE).write(0);
    std::ptr::addr_of_mut!(DIAG_INFO).write(0);
    std::ptr::addr_of_mut!(PANIC_LEN).write(0);
    std::ptr::addr_of_mut!(PANIC_LOC_LEN).write(0);
    std::ptr::addr_of_mut!(BT_LEN).write(0);
    std::ptr::write_bytes(std::ptr::addr_of_mut!(DIAG_DUMP), 0, 24);
    let input = if len == 0 {
        &[][..]
    } else if ptr.is_null() {
        store_result(encode_error("null input pointer"));
        return;
    } else {
        std::slice::from_raw_parts(ptr, len)
    };
    let out = {
        install_hook();
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| solve_bytes(input))) {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => encode_error(&e),
            Err(p) => {
                let msg = if let Some(s) = p.downcast_ref::<&str>() {
                    s.to_string()
                } else if let Some(s) = p.downcast_ref::<String>() {
                    s.clone()
                } else {
                    "unknown panic".to_string()
                };
                encode_error(&format!("PANIC: {msg}"))
            }
        }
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

// ---------- binary reader ----------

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

// ---------- model ----------

struct Item {
    qty: i64,
    list_micro: i64,
    base_micro: i64,
    list_price: f64,
    base_price: f64,
    is_special: bool,
    qual: bool,
    has_rule: bool,
    steps: Vec<f64>,
    qual_unit_micro: Option<i64>,
    unit_weight_kg: f64,
}

#[derive(Clone)]
struct Prof {
    code: String,
    use_rate: bool,
    base_flag: bool,
    first: bool,
    max_uses: i64,
    threshold_minor: i64,
    fixed_off_minor: i64,
    has_cap: bool,
    cap_minor: i64,
    tiers: Vec<(i64, i64)>, // (min_minor, pct e4)
    eligible: Vec<u8>,
    unit_micro: Vec<i64>,
    code_free_ship: bool,
}

#[derive(Clone)]
#[allow(dead_code)]
struct Class {
    id: usize,
    rep_prof_idx: usize,
    code: String,
    use_rate: bool,
    base_flag: bool,
    threshold_minor: i64,
    fixed_off_minor: i64,
    has_cap: bool,
    cap_minor: i64,
    tiers: Vec<(i64, i64)>,
    unit_micro: Vec<i64>,
    eligible: Vec<u8>,
    code_free_ship: bool,
}

#[derive(Clone)]
struct Member {
    p: usize,
    max_uses: i64,
}

#[derive(Clone)]
struct CapGroup {
    id: usize,
    is_first: bool,
    cls: i32,
    cls_list: Vec<usize>,
    rep_prof_idx: usize,
    cap_sum: i64,
    members: Vec<Member>,
}

#[derive(Clone)]
struct Edge {
    u: usize,
    v: usize,
    rev: usize,
    cap: i32,
    cost: i64,
}

#[allow(dead_code)]
struct Final {
    total: i64,
    goods_cost: i64,
    shipping: i64,
    exempt: bool,
    tax_saving: i64,
    free_ship: bool,
    gross: i64,
    pre_tax: i64,
}

#[derive(Clone)]
struct LimOpt {
    g: usize,
    cost: i64,
    p: i32,
}

#[derive(Clone)]
struct Summary {
    b_min: i64,
    u_cost: i64,
    u_prof: i32,
    lim: Vec<LimOpt>,
}

#[derive(Clone)]
#[allow(dead_code)]
struct StrictEv {
    total: i64,
    feasible: bool,
    profile_index: i32,
}

#[derive(Clone)]
struct PartitionRes {
    total: i64,
    chosen: Vec<i32>,
}

fn round_half_up(n: i64, d: i64) -> i64 {
    (n + (d >> 1)).div_euclid(d)
}

fn micro(x: f64) -> i64 {
    (x * 1_000_000.0).round() as i64
}

#[derive(Clone)]
struct PlanOrder {
    counts: Vec<u32>,
    pidx: i32,
    total_minor: i64,
}

struct PlanResult {
    exact: bool,
    total_minor: i64,
    orders: Vec<PlanOrder>,
}

struct DpOut {
    completed: bool,
    cost_minor: i64,
    orders_full: Vec<Vec<i64>>,
    chosen: Vec<i32>,
}

struct Solver {
    n: usize,
    m: usize,
    q: Vec<i64>,
    active: Vec<usize>,
    #[allow(dead_code)]
    scale: i64,
    micro_div: i64,
    tax_bp: i64,
    tax_free_minor: i64,
    free_ship_minor: i64,
    ship_minor: i64,
    brand_promo_minor: i64,
    is_cn: bool,
    unit_weight_g: Vec<i64>,
    ship_max_weight_g: i64,
    ship_max_amount_minor: i64,
    enforce_weight_cap: bool,
    enforce_amount_cap: bool,
    line_base: Vec<Vec<i64>>,
    line_list: Vec<Vec<i64>>,
    line_price: Vec<Vec<i64>>,
    reg_base: Vec<Vec<i64>>,
    qual: Vec<u8>,
    list_price: Vec<f64>,
    base_price: Vec<f64>,
    profs: Vec<Prof>,
    prof_class: Vec<i32>,
    classes: Vec<Class>,
    unlim_classes: Vec<usize>,
    unlim_rep: HashMap<usize, usize>,
    cap_groups: Vec<CapGroup>,
    first_group_id: i32,
    relevant_classes: Vec<usize>,
    class_elig_g: Vec<Vec<u8>>,
    class_unit_g: Vec<Vec<i64>>,
    radices: Vec<i64>,
    strides: Vec<i64>,
    state_count: i64,
    safe_states: bool,
    dense: Vec<Option<Summary>>,
    sum_cache: HashMap<i64, Summary>,
    sum_cache_str: HashMap<String, Summary>,
    part_cache: HashMap<String, PartitionRes>,
    sum_eval_calls: u64,
}

impl Solver {
    fn line_base_int(micro_div: i64, it: &Item, k: i64) -> i64 {
        if k == 0 {
            return 0;
        }
        if it.has_rule {
            let price_micro = if it.list_micro > 0 { it.list_micro } else { it.base_micro };
            let mut line = round_half_up(price_micro * k, micro_div);
            for &pct in it.steps.iter().take(16) {
                if !(pct > 0.0 && pct <= 95.0) {
                    continue;
                }
                let pe4 = (pct * 10_000.0).round() as i64;
                let disc = round_half_up(line * pe4, 1_000_000);
                line -= disc;
            }
            line
        } else {
            round_half_up(it.base_micro * k, micro_div)
        }
    }

    fn line_list_price_int(micro_div: i64, it: &Item, k: i64) -> i64 {
        if k == 0 {
            return 0;
        }
        let price_micro = if it.list_micro > 0 { it.list_micro } else { it.base_micro };
        round_half_up(price_micro * k, micro_div)
    }

    fn build(items: &[Item], profs: &[Prof], cfg: &Config) -> Solver {
        let n = items.len();
        let q: Vec<i64> = items.iter().map(|it| it.qty.max(0)).collect();
        let active: Vec<usize> = (0..n).filter(|&i| q[i] > 0).collect();
        let m = active.len();

        let scale = if cfg.decimals == 0 { 1 } else { 100 };
        let micro_div = if scale == 1 { 1_000_000 } else { 10_000 };
        let tax_bp = (cfg.tax_rate * 10_000.0).round() as i64;
        let tax_free_minor = (cfg.tax_free_max * scale as f64).round() as i64;
        let free_ship_minor = (cfg.free_shipping_min * scale as f64).round() as i64;
        let ship_minor = (cfg.shipping_fee * scale as f64).round() as i64;
        let brand_promo_minor = (cfg.brand_promo_min * scale as f64).round() as i64;

        let mut line_base: Vec<Vec<i64>> = Vec::with_capacity(m);
        let mut line_list: Vec<Vec<i64>> = Vec::with_capacity(m);
        let mut line_price: Vec<Vec<i64>> = Vec::with_capacity(m);
        let mut reg_base: Vec<Vec<i64>> = Vec::with_capacity(m);
        let mut qual: Vec<u8> = Vec::with_capacity(m);
        let mut unit_weight_g: Vec<i64> = Vec::with_capacity(m);
        let list_price: Vec<f64> = active.iter().map(|&g| items[g].list_price).collect();
        let base_price: Vec<f64> = active.iter().map(|&g| items[g].base_price).collect();

        for &g in active.iter() {
            let it = &items[g];
            let qi = q[g];
            let mut lb = Vec::with_capacity((qi + 1) as usize);
            let mut ll = Vec::with_capacity((qi + 1) as usize);
            let mut lp = Vec::with_capacity((qi + 1) as usize);
            let mut rb = Vec::with_capacity((qi + 1) as usize);
            for k in 0..=qi {
                lb.push(Solver::line_base_int(micro_div, it, k));
                ll.push(round_half_up(it.list_micro * k, micro_div));
                lp.push(Solver::line_list_price_int(micro_div, it, k));
                let rb_val = if it.qual && !it.is_special {
                    match it.qual_unit_micro {
                        Some(qum) => round_half_up(qum * k, micro_div),
                        None => *lb.last().unwrap(),
                    }
                } else {
                    0
                };
                rb.push(rb_val);
            }
            line_base.push(lb);
            line_list.push(ll);
            line_price.push(lp);
            reg_base.push(rb);
            qual.push(if it.qual && !it.is_special { 1 } else { 0 });
            unit_weight_g.push((it.unit_weight_kg.max(0.0) * 1000.0).round() as i64);
        }
        let mut max_single_unit_g = 0i64;
        let mut max_single_base_minor = 0i64;
        for g in 0..m {
            if unit_weight_g[g] > max_single_unit_g { max_single_unit_g = unit_weight_g[g]; }
            if line_base[g][1] > max_single_base_minor { max_single_base_minor = line_base[g][1]; }
        }
        let ship_max_weight_g = (cfg.ship_max_weight_kg.max(0.0) * 1000.0).round() as i64;
        let ship_max_amount_minor = (cfg.ship_max_amount.max(0.0) * scale as f64).round() as i64;
        let enforce_weight_cap = ship_max_weight_g > 0 && max_single_unit_g <= ship_max_weight_g;
        let enforce_amount_cap = ship_max_amount_minor > 0 && max_single_base_minor <= ship_max_amount_minor;

        // Price-class grouping.
        let mut class_map: HashMap<String, usize> = HashMap::new();
        let mut classes: Vec<Class> = Vec::new();
        let mut prof_class: Vec<i32> = vec![-1; profs.len()];

        for (pidx, p) in profs.iter().enumerate() {
            let key = make_class_key(p);
            let cid = match class_map.get(&key) {
                Some(&c) => c,
                None => {
                    let cid = classes.len();
                    class_map.insert(key, cid);
                    classes.push(Class {
                        id: cid,
                        rep_prof_idx: pidx,
                        code: p.code.clone(),
                        use_rate: p.use_rate,
                        base_flag: p.base_flag,
                        threshold_minor: p.threshold_minor,
                        fixed_off_minor: p.fixed_off_minor,
                        has_cap: p.has_cap,
                        cap_minor: p.cap_minor,
                        tiers: p.tiers.clone(),
                        unit_micro: p.unit_micro.clone(),
                        eligible: p.eligible.clone(),
                        code_free_ship: p.code_free_ship,
                    });
                    cid
                }
            };
            prof_class[pidx] = cid as i32;
        }

        let mut unlim_classes: Vec<usize> = Vec::new();
        let mut unlim_rep: HashMap<usize, usize> = HashMap::new();
        for cid in 0..classes.len() {
            for pidx in 0..profs.len() {
                if prof_class[pidx] as usize != cid || profs[pidx].first {
                    continue;
                }
                let mu = profs[pidx].max_uses;
                if mu == 0 || mu >= 1_000_000 {
                    unlim_classes.push(cid);
                    unlim_rep.insert(cid, pidx);
                    break;
                }
            }
        }

        let mut cap_groups: Vec<CapGroup> = Vec::new();
        for cid in 0..classes.len() {
            let mut members: Vec<Member> = Vec::new();
            for pidx in 0..profs.len() {
                if prof_class[pidx] as usize != cid || profs[pidx].first {
                    continue;
                }
                let mu = profs[pidx].max_uses;
                if mu > 0 && mu < 1_000_000 {
                    members.push(Member { p: pidx, max_uses: mu });
                }
            }
            if !members.is_empty() {
                let rep = members[0].p;
                let cap_sum: i64 = members.iter().map(|x| x.max_uses).sum();
                cap_groups.push(CapGroup {
                    id: cap_groups.len(),
                    is_first: false,
                    cls: cid as i32,
                    cls_list: Vec::new(),
                    rep_prof_idx: rep,
                    cap_sum,
                    members,
                });
            }
        }

        let mut first_classes: Vec<usize> = Vec::new();
        let mut first_rep: HashMap<usize, usize> = HashMap::new();
        for pidx in 0..profs.len() {
            if !profs[pidx].first {
                continue;
            }
            let cid = prof_class[pidx] as usize;
            if !first_classes.contains(&cid) {
                first_classes.push(cid);
                first_rep.insert(cid, pidx);
            }
        }
        let first_group_id: i32;
        if !first_classes.is_empty() {
            first_group_id = cap_groups.len() as i32;
            let rep = classes[first_classes[0]].rep_prof_idx;
            cap_groups.push(CapGroup {
                id: cap_groups.len(),
                is_first: true,
                cls: first_classes[0] as i32,
                cls_list: first_classes.clone(),
                rep_prof_idx: rep,
                cap_sum: 1,
                members: vec![Member { p: rep, max_uses: 1 }],
            });
        } else {
            first_group_id = -1;
        }

        let mut relevant_set: Vec<usize> = unlim_classes.clone();
        for g in cap_groups.iter() {
            if g.is_first {
                for &c in g.cls_list.iter() {
                    if !relevant_set.contains(&c) {
                        relevant_set.push(c);
                    }
                }
            } else if !relevant_set.contains(&(g.cls as usize)) {
                relevant_set.push(g.cls as usize);
            }
        }
        relevant_set.sort();
        let relevant_classes = relevant_set;

        let class_elig_g: Vec<Vec<u8>> = classes
            .iter()
            .map(|pc| {
                active.iter().map(|&g| pc.eligible[g]).collect()
            })
            .collect();
        let class_unit_g: Vec<Vec<i64>> = classes
            .iter()
            .map(|pc| active.iter().map(|&g| pc.unit_micro[g]).collect())
            .collect();

        // Mixed-radix state over active counts.
        let radices: Vec<i64> = active.iter().map(|&i| q[i] + 1).collect();
        let mut strides: Vec<i64> = Vec::with_capacity(m);
        let mut state_count: i64 = 1;
        let mut safe_states = true;
        let mut stride_acc = 1i64;
        for &r in radices.iter() {
            strides.push(stride_acc);
            state_count = match state_count.checked_mul(r) {
                Some(v) => v,
                None => {
                    safe_states = false;
                    state_count
                }
            };
            stride_acc = state_count;
            if !state_count.is_safe_integer() || state_count > 1_000_000_000_000_000 {
                safe_states = false;
            }
        }

        let dense_len = if safe_states && state_count <= 2_000_000 {
            state_count as usize
        } else {
            0
        };

        Solver {
            n,
            m,
            q,
            active,
            scale,
            micro_div,
            tax_bp,
            tax_free_minor,
            free_ship_minor,
            ship_minor,
            brand_promo_minor,
            is_cn: cfg.is_cn,
            unit_weight_g,
            ship_max_weight_g,
            ship_max_amount_minor,
            enforce_weight_cap,
            enforce_amount_cap,
            line_base,
            line_list,
            line_price,
            reg_base,
            qual,
            list_price,
            base_price,
            profs: profs.to_vec(),
            prof_class,
            classes,
            unlim_classes,
            unlim_rep,
            cap_groups,
            first_group_id,
            relevant_classes,
            class_elig_g,
            class_unit_g,
            radices,
            strides,
            state_count,
            safe_states,
            dense: vec![None; dense_len],
            sum_cache: HashMap::new(),
            sum_cache_str: HashMap::new(),
            part_cache: HashMap::new(),
            sum_eval_calls: 0,
        }
    }

    fn gc_weight_g(&self, gc: &[i64]) -> i64 {
        let mut w = 0i64;
        for g in 0..self.m {
            if gc[g] != 0 { w += self.unit_weight_g[g] * gc[g]; }
        }
        w
    }

    fn ship_limits_ok(&self, base_minor: i64, weight_g: i64) -> bool {
        if self.enforce_weight_cap && weight_g > self.ship_max_weight_g { return false; }
        if self.enforce_amount_cap && base_minor > self.ship_max_amount_minor { return false; }
        true
    }

    fn is_feasible_coupon(&self, gross_minor: i64, base_minor: i64, weight_g: i64) -> bool {
        (self.is_cn || gross_minor <= self.tax_free_minor) && self.ship_limits_ok(base_minor, weight_g)
    }

    fn is_feasible_base(&self, base_minor: i64, weight_g: i64) -> bool {
        (self.is_cn || base_minor <= self.tax_free_minor) && self.ship_limits_ok(base_minor, weight_g)
    }

    fn gc_totals(&self, gc: &[i64]) -> (i64, i64, i64, bool) {
        let mut list_minor = 0i64;
        let mut base_minor = 0i64;
        let mut reg_base_minor = 0i64;
        let mut has_qual = false;
        for g in 0..self.m {
            let k = gc[g];
            if k == 0 {
                continue;
            }
            list_minor += self.line_list[g][k as usize];
            base_minor += self.line_base[g][k as usize];
            reg_base_minor += self.reg_base[g][k as usize];
            if self.qual[g] != 0 {
                has_qual = true;
            }
        }
        (list_minor, base_minor, reg_base_minor, has_qual)
    }

    fn compute_final(&self, base_minor: i64, reg_base_minor: i64, has_qual: bool, gross_minor: i64, code_free_ship: bool) -> Final {
        let mut pre_tax = gross_minor;
        let mut exempt = false;
        let mut goods_cost = gross_minor;
        if self.is_cn {
            pre_tax = round_half_up(gross_minor * 10_000, 10_000 + self.tax_bp);
            if pre_tax <= self.tax_free_minor {
                exempt = true;
                goods_cost = pre_tax;
            }
        }
        let free_ship = code_free_ship
            || base_minor >= self.free_ship_minor
            || (self.is_cn
                && self.brand_promo_minor > 0
                && has_qual
                && reg_base_minor >= self.brand_promo_minor);
        let shipping = if free_ship { 0 } else { self.ship_minor };
        let tax_saving = if exempt { gross_minor - pre_tax } else { 0 };
        Final {
            total: goods_cost + shipping,
            goods_cost,
            shipping,
            exempt,
            tax_saving,
            free_ship,
            gross: gross_minor,
            pre_tax,
        }
    }

    fn tier_e4_for(pc: &Class, list_minor: i64) -> i64 {
        if pc.tiers.is_empty() {
            return -1;
        }
        let mut e4 = -1i64;
        for t in pc.tiers.iter() {
            if list_minor >= t.0 {
                e4 = t.1;
            } else {
                break;
            }
        }
        e4
    }

    fn eval_class_minor(
        &self,
        gc: &[i64],
        list_minor: i64,
        base_minor: i64,
        reg_base_minor: i64,
        has_qual: bool,
        pc: &Class,
    ) -> Option<Final> {
        let nz: Vec<usize> = (0..self.m).filter(|&g| gc[g] > 0).collect();
        let mut gross = 0i64;

        if pc.use_rate {
            let e4 = Solver::tier_e4_for(pc, list_minor);
            if e4 < 0 {
                return None;
            }
            let eg = &self.class_elig_g[pc.id];
            let mut raw_disc = 0i64;
            let mut any_elig = false;
            for &g in nz.iter() {
                let k = gc[g];
                if eg[g] != 0 {
                    any_elig = true;
                    let val = if pc.base_flag {
                        self.line_base[g][k as usize]
                    } else {
                        self.line_price[g][k as usize]
                    };
                    let disc = round_half_up(val * e4, 1_000_000);
                    let list_after = val - disc;
                    let after = self.line_base[g][k as usize].min(list_after);
                    raw_disc += disc;
                    gross += after;
                } else {
                    gross += self.line_base[g][k as usize];
                }
            }
            if !any_elig {
                return None;
            }
            if pc.has_cap && raw_disc > pc.cap_minor {
                gross += raw_disc - pc.cap_minor;
            }
        } else if pc.fixed_off_minor > 0 {
            if list_minor < pc.threshold_minor {
                return None;
            }
            let eg = &self.class_elig_g[pc.id];
            let mut any_elig = false;
            let mut elig_base = 0i64;
            for &g in nz.iter() {
                if eg[g] != 0 {
                    any_elig = true;
                    elig_base += self.line_base[g][gc[g] as usize];
                }
            }
            if !any_elig {
                return None;
            }
            gross = base_minor - pc.fixed_off_minor.min(elig_base);
        } else {
            if pc.threshold_minor > 0 && list_minor < pc.threshold_minor {
                return None;
            }
            let ug = &self.class_unit_g[pc.id];
            for &g in nz.iter() {
                gross += round_half_up(ug[g] * gc[g], self.micro_div);
            }
        }

        let f = self.compute_final(base_minor, reg_base_minor, has_qual, gross, pc.code_free_ship);
        Some(f)
    }

    fn compute_summary(&mut self, gc: &[i64]) -> Summary {
        self.sum_eval_calls += 1;
        let (list_minor, base_minor, reg_base_minor, has_qual) = self.gc_totals(gc);
        let f0 = self.compute_final(base_minor, reg_base_minor, has_qual, base_minor, false);
        let none_feas = self.is_feasible_base(base_minor, self.gc_weight_g(gc));
        let mut u_cost = if none_feas { f0.total } else { INF };
        let mut u_prof: i32 = -1;
        let mut u_save = 0i64;

        let n_cls = self.classes.len();
        let mut cls_cost: Vec<i64> = vec![INF; n_cls];
        let mut cls_save: Vec<i64> = vec![0; n_cls];

        for &cid in self.relevant_classes.iter() {
            let pc = &self.classes[cid];
            if let Some(r) = self.eval_class_minor(gc, list_minor, base_minor, reg_base_minor, has_qual, pc) {
                let feasible = self.is_feasible_coupon(r.gross, base_minor, self.gc_weight_g(gc));
                if feasible {
                    cls_cost[cid] = r.total;
                    cls_save[cid] = base_minor - r.gross;
                }
            }
        }

        for &cid in self.unlim_classes.iter() {
            let cost = cls_cost[cid];
            if cost >= INF {
                continue;
            }
            let save = cls_save[cid];
            if cost < u_cost || (cost == u_cost && save > u_save) {
                u_cost = cost;
                u_prof = self.unlim_rep.get(&cid).copied().unwrap_or(0) as i32;
                u_save = save;
            }
        }

        let mut lim: Vec<LimOpt> = Vec::new();
        for g in self.cap_groups.iter() {
            let mut best_cost = INF;
            let mut best_p: i32 = -1;
            if !g.is_first {
                best_cost = cls_cost[g.cls as usize];
                best_p = g.rep_prof_idx as i32;
            } else {
                let mut best_cid = -1i32;
                for &cid in g.cls_list.iter() {
                    let c = cls_cost[cid];
                    if c < best_cost || (c == best_cost && (best_cid < 0 || cls_save[cid] > cls_save[best_cid as usize])) {
                        best_cost = c;
                        best_p = self.first_rep_get(cid) as i32;
                        best_cid = cid as i32;
                    }
                }
            }
            if best_cost < u_cost {
                lim.push(LimOpt { g: g.id, cost: best_cost, p: best_p });
            }
        }

        let mut b_min = u_cost;
        for o in lim.iter() {
            if o.cost < b_min {
                b_min = o.cost;
            }
        }
        Summary { b_min, u_cost, u_prof, lim }
    }

    fn first_rep_get(&self, cid: usize) -> usize {
        // Mirror JS firstRepByClass: first profile index of that first-order class.
        for pidx in 0..self.profs.len() {
            if self.profs[pidx].first && self.prof_class[pidx] as usize == cid {
                return pidx;
            }
        }
        self.classes[cid].rep_prof_idx
    }

    fn active_gc_to_idx(&self, gc: &[i64]) -> Option<i64> {
        if !self.safe_states {
            return None;
        }
        let mut idx = 0i64;
        for g in (0..self.m).rev() {
            idx = match idx.checked_mul(self.radices[g]).and_then(|x| x.checked_add(gc[g])) {
                Some(v) => v,
                None => return None,
            };
        }
        Some(idx)
    }

    fn idx_to_active_gc(&self, idx: i64) -> Vec<i64> {
        let mut gc = vec![0i64; self.m];
        let mut t = idx;
        for g in 0..self.m {
            let r = self.radices[g];
            gc[g] = t % r;
            t = (t - gc[g]) / r;
        }
        gc
    }

    fn summary_from_gc(&mut self, gc: &[i64], pre_idx: Option<i64>) -> Summary {
        let use_int = self.safe_states
            && pre_idx.map_or(false, |v| v.is_safe_integer() && v <= 1_000_000_000_000_000);
        if use_int {
            let key = pre_idx.unwrap();
            if self.state_count <= 2_000_000 && self.safe_states {
                let d = self.dense.get(key as usize).cloned().flatten();
                if let Some(s) = d {
                    return s;
                }
                let s = self.compute_summary(gc);
                if let Some(slot) = self.dense.get_mut(key as usize) {
                    *slot = Some(s.clone());
                }
                return s;
            }
            if let Some(hit) = self.sum_cache.get(&key) {
                return hit.clone();
            }
            let s = self.compute_summary(gc);
            if self.sum_cache.len() < MAX_SUMMARY_CACHE {
                self.sum_cache.insert(key, s.clone());
            }
            return s;
        }
        let key: String = gc.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(",");
        if let Some(hit) = self.sum_cache_str.get(&key) {
            return hit.clone();
        }
        let s = self.compute_summary(gc);
        if self.sum_cache_str.len() < MAX_SUMMARY_CACHE {
            self.sum_cache_str.insert(key, s.clone());
        }
        s
    }

    fn eval_strict(&mut self, gc: &[i64], prof_idx: i32) -> Option<StrictEv> {
        let (list_minor, base_minor, reg_base_minor, has_qual) = self.gc_totals(gc);
        if prof_idx < 0 {
            let f = self.compute_final(base_minor, reg_base_minor, has_qual, base_minor, false);
            return Some(StrictEv {
                total: f.total,
                feasible: self.is_feasible_base(base_minor, self.gc_weight_g(gc)),
                profile_index: -1,
            });
        }
        let cid = self.prof_class[prof_idx as usize];
        if cid < 0 {
            return None;
        }
        let pc = &self.classes[cid as usize];
        let r = self.eval_class_minor(gc, list_minor, base_minor, reg_base_minor, has_qual, pc)?;
        Some(StrictEv {
            total: r.total,
            feasible: self.is_feasible_coupon(r.gross, base_minor, self.gc_weight_g(gc)),
            profile_index: prof_idx,
        })
    }

    // ---------- MCMF ----------

    fn mcmf_assign(&self, sums: &[Summary]) -> (i64, Vec<i32>) {
        let k = sums.len();
        if k == 0 {
            return (0, Vec::new());
        }
        let l = self.cap_groups.len();
        let n_node = k + l + 3;
        unsafe {
            DIAG_INFO = (k as i64) * 1_000_000 + l as i64;
            DIAG_DUMP[0] = k as i64;
            DIAG_DUMP[1] = l as i64;
            DIAG_DUMP[2] = n_node as i64;
            DIAG_DUMP[3] = self.profs.len() as i64;
            DIAG_DUMP[4] = self.classes.len() as i64;
            DIAG_DUMP[5] = self.m as i64;
            DIAG_DUMP[11] = self.state_count;
            DIAG_DUMP[16] = self.dense.len() as i64;
            DIAG_DUMP[17] = self.n as i64;
            DIAG_DUMP[18] = self.safe_states as i64;
            DIAG_DUMP[19] = self.cap_groups.len() as i64;
        }
        let s = 0usize;
        let t = n_node - 1;
        let fg = k + l + 1;
        let mut edges: Vec<Edge> = Vec::new();
        let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n_node];

        let add_edge = |edges: &mut Vec<Edge>, adj: &mut Vec<Vec<usize>>, u: usize, v: usize, cap: i32, cost: i64| {
            let ia = edges.len();
            edges.push(Edge { u, v, rev: ia + 1, cap, cost });
            edges.push(Edge { u: v, v: u, rev: ia, cap: 0, cost: -cost });
            adj[u].push(ia);
            adj[v].push(ia + 1);
        };

        unsafe { DIAG_STAGE = 251 };
        for j in 0..k {
            let o_node = 1 + j;
            let s = &sums[j];
            add_edge(&mut edges, &mut adj, 0, o_node, 1, 0);
            add_edge(&mut edges, &mut adj, o_node, t, 1, s.u_cost);
            for o in s.lim.iter() {
                add_edge(&mut edges, &mut adj, o_node, k + 1 + o.g, 1, o.cost);
            }
        }
        for g in self.cap_groups.iter() {
            let c_node = k + 1 + g.id;
            if g.is_first {
                add_edge(&mut edges, &mut adj, c_node, fg, 1, 0);
            } else {
                let cap = g.cap_sum.max(1).min(k as i64) as i32;
                add_edge(&mut edges, &mut adj, c_node, t, cap, 0);
            }
        }
        let fg_cap = if self.first_group_id >= 0 { 1 } else { 0 };
        add_edge(&mut edges, &mut adj, fg, t, fg_cap, 0);
        unsafe {
            DIAG_DUMP[12] = edges.len() as i64;
            DIAG_DUMP[13] = edges.capacity() as i64;
            DIAG_DUMP[14] = adj.len() as i64;
            DIAG_DUMP[15] = adj.iter().map(|x| x.len() as i64).sum();
        }
        unsafe { DIAG_INFO = (edges.len() as i64) * 100_000 + n_node as i64 };

        let mut flow = 0i32;
        unsafe { DIAG_STAGE = 252 };
        unsafe { DIAG_INFO = 200_000_000i64 };

        while flow < k as i32 {
            unsafe { DIAG_INFO = n_node as i64 };
            let mut dist = vec![i64::MAX / 2; n_node];
            unsafe { DIAG_INFO = 100_000_000 + n_node as i64 };
            let mut inq = vec![false; n_node];
            unsafe { DIAG_INFO = 101_000_000 + n_node as i64 };
            let mut pe: Vec<Option<usize>> = vec![None; n_node];
            unsafe { DIAG_INFO = 102_000_000 + n_node as i64 };
            dist[s] = 0;
            inq[s] = true;
            let mut queue: Vec<usize> = vec![s];
            unsafe {
                DIAG_DUMP[6] = dist.len() as i64;
                DIAG_DUMP[7] = inq.len() as i64;
                DIAG_DUMP[8] = pe.len() as i64;
                DIAG_DUMP[9] = queue.len() as i64;
                DIAG_DUMP[10] = queue.capacity() as i64;
                DIAG_DUMP[11] = queue.as_ptr() as i64;
                DIAG_STAGE = 310;
            }
            let mut enq_cnt: Vec<usize> = vec![0; n_node];
            let mut qh = 0usize;
            let mut neg_cycle = false;
            while qh < queue.len() {
                let u = queue[qh];
                qh += 1;
                inq[u] = false;
                let du = dist[u];
                let au = adj[u].clone();
                for &ei in au.iter() {
                    let e = &edges[ei];
                    if e.cap <= 0 {
                        continue;
                    }
                    let nd = du + e.cost;
                    if nd < dist[e.v] {
                        dist[e.v] = nd;
                        pe[e.v] = Some(ei);
                        if !inq[e.v] {
                            inq[e.v] = true;
                            enq_cnt[e.v] += 1;
                            if enq_cnt[e.v] > n_node {
                                neg_cycle = true;
                                break;
                            }
                            queue.push(e.v);
                        }
                    }
                }
                if neg_cycle {
                    break;
                }
            }
            if pe[t].is_none() || neg_cycle {
                break;
            }
            // Validate the S->T path up front; reject an invalid/broken path instead of unwrapping None.
            let mut path_ei: Vec<usize> = Vec::new();
            let mut d = (k as i32) - flow;
            let mut v = t;
            let mut steps = 0usize;
            let mut bad_path = false;
            while v != s {
                match pe[v] {
                    None => {
                        bad_path = true;
                        break;
                    }
                    Some(ei) => {
                        let e = &edges[ei];
                        if e.v != v || steps > n_node || e.cap <= 0 {
                            bad_path = true;
                            break;
                        }
                        steps += 1;
                        if e.cap < d {
                            d = e.cap;
                        }
                        path_ei.push(ei);
                        v = e.u;
                    }
                }
            }
            if bad_path {
                break;
            }
            for &ei in path_ei.iter() {
                let rev = edges[ei].rev;
                edges[ei].cap -= d;
                edges[rev].cap += d;
            }
            flow += d;
        }
        unsafe { DIAG_STAGE = 253; }

        let mut group_assign: Vec<i32> = vec![-1; k];
        for j in 0..k {
            let o_node = 1 + j;
            let au = adj[o_node].clone();
            for ei in au.iter() {
                let e = &edges[*ei];
                if e.u == o_node && e.v >= k + 1 && e.v <= k + l && e.cap == 0 {
                    group_assign[j] = (e.v - (k + 1)) as i32;
                    break;
                }
            }
        }
        unsafe { DIAG_STAGE = 254; }

        let mut per_order: Vec<i64> = Vec::with_capacity(k);
        for j in 0..k {
            let s = &sums[j];
            let cost = if group_assign[j] < 0 {
                s.u_cost
            } else {
                match s.lim.iter().find(|o| o.g == group_assign[j] as usize) {
                    Some(o) => o.cost,
                    None => s.u_cost,
                }
            };
            per_order.push(cost);
        }
        unsafe { DIAG_STAGE = 255; }
        (per_order.iter().sum(), group_assign)
    }

    fn expand_group_assign(&self, sums: &[Summary], group_assign: &[i32]) -> Option<Vec<i32>> {
        let k = sums.len();
        let mut chosen: Vec<i32> = vec![-1; k];
        let mut group_orders: Vec<Vec<usize>> = vec![Vec::new(); self.cap_groups.len()];
        for j in 0..k {
            let gid = group_assign[j];
            if gid < 0 {
                chosen[j] = sums[j].u_prof;
            } else {
                group_orders[gid as usize].push(j);
            }
        }
        for g in self.cap_groups.iter() {
            let list = &group_orders[g.id];
            if list.is_empty() {
                continue;
            }
            if g.is_first {
                let p = sums[list[0]]
                    .lim
                    .iter()
                    .find(|o| o.g == g.id)
                    .map(|o| o.p)
                    .unwrap_or(-1);
                chosen[list[0]] = p;
                continue;
            }
            let mut rem: Vec<i64> = g.members.iter().map(|x| x.max_uses).collect();
            let mem_len = g.members.len();
            let mut mi = 0usize;
            for &j in list.iter() {
                let mut guard = 0usize;
                let mut found = -1i32;
                while guard < mem_len * 2 + 2 {
                    if rem[mi] > 0 {
                        found = g.members[mi].p as i32;
                        rem[mi] -= 1;
                        mi = (mi + 1) % mem_len;
                        break;
                    }
                    mi = (mi + 1) % mem_len;
                    guard += 1;
                }
                if found < 0 {
                    return None;
                }
                chosen[j] = found;
            }
        }
        Some(chosen)
    }

    fn eval_partition(&mut self, orders_gc: &[Vec<i64>]) -> PartitionRes {
        let key = orders_gc
            .iter()
            .map(|gc| gc.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(","))
            .collect::<Vec<_>>();
        let mut sorted_key = key.clone();
        sorted_key.sort();
        let pkey = sorted_key.join(";");
        if let Some(hit) = self.part_cache.get(&pkey) {
            return hit.clone();
        }
        unsafe { DIAG_STAGE = 24 };
        let sums: Vec<Summary> = orders_gc
            .iter()
            .map(|gc| self.summary_from_gc(gc, self.active_gc_to_idx(gc)))
            .collect();
        unsafe { DIAG_STAGE = 25 };
        let (mc_cost, ga) = self.mcmf_assign(&sums);
        unsafe { DIAG_STAGE = 26 };
        let chosen = self.expand_group_assign(&sums, &ga).unwrap_or_else(|| {
            // Should never happen: fallback to unlimited picks.
            sums.iter().map(|s| s.u_prof).collect()
        });
        let res = PartitionRes { total: mc_cost, chosen };
        if self.part_cache.len() < MAX_PART_CACHE {
            self.part_cache.insert(pkey, res.clone());
        }
        res
    }

    fn verify_assignments(&self, orders_full: &[Vec<i64>], chosen: &[i32]) -> bool {
        let mut counts_used = vec![0i64; self.n];
        let mut prof_uses: HashMap<usize, i64> = HashMap::new();
        let mut code_uses: HashMap<String, i64> = HashMap::new();
        let mut first_used = 0i64;
        for j in 0..orders_full.len() {
            let c = &orders_full[j];
            let pidx = chosen[j];
            for i in 0..self.n {
                counts_used[i] += c[i];
            }
            if pidx >= 0 {
                let p = pidx as usize;
                *prof_uses.entry(p).or_insert(0) += 1;
                let code = self.profs[p].code.clone();
                *code_uses.entry(code).or_insert(0) += 1;
                if self.profs[p].first {
                    first_used += 1;
                }
            }
        }
        for i in 0..self.n {
            if counts_used[i] != self.q[i] {
                return false;
            }
        }
        if first_used > 1 {
            return false;
        }
        for (&pidx, &uses) in prof_uses.iter() {
            let mu = self.profs[pidx].max_uses;
            if mu > 0 && mu < 1_000_000 && uses > mu {
                return false;
            }
            if self.profs[pidx].first && uses > 1 {
                return false;
            }
        }
        for pi in 0..self.profs.len() {
            let mu = self.profs[pi].max_uses;
            if mu > 0 && mu < 1_000_000 {
                let code = self.profs[pi].code.clone();
                if code_uses.get(&code).copied().unwrap_or(0) > mu {
                    return false;
                }
            }
        }
        true
    }

    // ---------- heuristic ----------

    fn greedy_start(&mut self, order_indices: &[usize], use_guidance: bool) -> Vec<Vec<i64>> {
        unsafe { DIAG_STAGE = 20 };
        let mut orders: Vec<Vec<i64>> = Vec::new();
        for &idx in order_indices.iter() {
            let mut best_o: i32 = -1;
            let mut best_delta = i64::MAX;
            let solo: Vec<i64> = {
                let mut v = vec![0i64; self.m];
                v[idx] = 1;
                v
            };
            unsafe { DIAG_STAGE = 21 };
            let s_solo = self.summary_from_gc(&solo, self.active_gc_to_idx(&solo));
            let solo_cost = if use_guidance { s_solo.b_min } else { s_solo.u_cost };

            for j in 0..orders.len() {
                let c = orders[j].clone();
                if c[idx] >= self.q[self.active[idx]] {
                    continue;
                }
                let mut c2 = c.clone();
                c2[idx] += 1;
                let sc = self.summary_from_gc(&c2, self.active_gc_to_idx(&c2));
                let cost = if use_guidance { sc.b_min } else { sc.u_cost };
                let prev_s = self.summary_from_gc(&c, self.active_gc_to_idx(&c));
                let prev_cost = if use_guidance { prev_s.b_min } else { prev_s.u_cost };
                if cost < INF / 2 && cost - prev_cost < best_delta {
                    best_delta = cost - prev_cost;
                    best_o = j as i32;
                }
            }
            if best_o >= 0 && best_delta < solo_cost {
                orders[best_o as usize][idx] += 1;
            } else {
                orders.push(solo);
            }
        }

        let mut non_empty: Vec<Vec<i64>> = orders.into_iter().filter(|o| o.iter().any(|v| *v > 0)).collect();
        unsafe { DIAG_STAGE = 23 };
        for _pass in 0..3 {
            let mut changed = false;
            'outer: for a in 0..non_empty.len() {
                for b in a + 1..non_empty.len() {
                    let merged: Vec<i64> = non_empty[a].iter().zip(non_empty[b].iter()).map(|(x, y)| x + y).collect();
                    if merged.iter().enumerate().any(|(i, v)| *v > self.q[self.active[i]]) {
                        continue;
                    }
                    let old_p = self.eval_partition(&[non_empty[a].clone(), non_empty[b].clone()]);
                    let new_p = self.eval_partition(&[merged.clone()]);
                    if new_p.total < old_p.total {
                        non_empty[a] = merged;
                        non_empty.remove(b);
                        changed = true;
                        break 'outer;
                    }
                }
            }
            if !changed {
                break;
            }
        }
        non_empty.retain(|o| o.iter().any(|v| *v > 0));
        non_empty
    }

    fn local_polish(&mut self, start: &[Vec<i64>], max_evals: usize) -> (Vec<Vec<i64>>, PartitionRes, usize) {
        unsafe { DIAG_STAGE = 41 };
        let mut cur: Vec<Vec<i64>> = start.iter().map(|o| o.clone()).collect();
        let mut cur_ev = self.eval_partition(&cur);
        let mut evals = 1usize;

        for _round in 0..8 {
            if evals >= max_evals {
                break;
            }
            let k = cur.len();
            let mut cands: Vec<Vec<Vec<i64>>> = Vec::new();

            for a in 0..k {
                for b in 0..k {
                    if a == b {
                        continue;
                    }
                    let ca = &cur[a];
                    let cb = &cur[b];
                    if a < b {
                        let mg: Vec<i64> = ca.iter().zip(cb.iter()).map(|(x, y)| x + y).collect();
                        if mg.iter().enumerate().all(|(i, v)| *v <= self.q[self.active[i]]) {
                            let rest: Vec<Vec<i64>> = cur.iter().enumerate().filter(|(idx, _)| *idx != a && *idx != b).map(|(_, o)| o.clone()).collect();
                            let mut p = rest;
                            p.push(mg);
                            cands.push(p);
                        }
                    }
                    for g in 0..self.m {
                        if ca[g] <= 0 {
                            continue;
                        }
                        let mut na = ca.clone();
                        let mut nb = cb.clone();
                        na[g] -= 1;
                        nb[g] += 1;
                        let na_clean = if na.iter().any(|v| *v > 0) { Some(na) } else { None };
                        let mut p: Vec<Vec<i64>> = cur.iter().enumerate().filter(|(idx, _)| *idx != a && *idx != b).map(|(_, o)| o.clone()).collect();
                        if let Some(na) = na_clean {
                            p.push(na);
                        }
                        p.push(nb);
                        cands.push(p);
                    }
                }
            }

            let max_swap = 2500usize;
            let mut sw = 0usize;
            'swap: for a in 0..k {
                for b in a + 1..k {
                    for g1 in 0..self.m {
                        if cur[a][g1] == 0 {
                            continue;
                        }
                        for g2 in 0..self.m {
                            if g1 == g2 || cur[b][g2] == 0 {
                                continue;
                            }
                            let mut na = cur[a].clone();
                            let mut nb = cur[b].clone();
                            na[g1] -= 1; nb[g1] += 1; nb[g2] -= 1; na[g2] += 1;
                            let mut p: Vec<Vec<i64>> = cur.iter().map(|o| o.clone()).collect();
                            p[a] = na;
                            p[b] = nb;
                            let cleaned: Vec<Vec<i64>> = p.into_iter().filter(|o| o.iter().any(|v| *v > 0)).collect();
                            cands.push(cleaned);
                            sw += 1;
                            if sw >= max_swap {
                                break 'swap;
                            }
                        }
                    }
                }
            }

            if cands.is_empty() {
                break;
            }

            let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
            let mut scored: Vec<(Vec<Vec<i64>>, i64)> = Vec::new();
            for c in cands.iter() {
                let key = c.iter().map(|o| o.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(",")).collect::<Vec<_>>();
                let mut sk = key.clone();
                sk.sort();
                let pkey = sk.join(";");
                if !seen.insert(pkey) {
                    continue;
                }
                let mut sur = 0i64;
                let mut ok = true;
                for o in c.iter() {
                    let s = self.summary_from_gc(o, self.active_gc_to_idx(o));
                    if s.b_min >= INF {
                        ok = false;
                        break;
                    }
                    sur += s.b_min;
                }
                if ok {
                    scored.push((c.clone(), sur));
                }
            }
            scored.sort_by(|a, b| a.1.cmp(&b.1));
            let top_n = scored.len().min(40);
            let mut best_cand: Option<(Vec<Vec<i64>>, PartitionRes)> = None;
            for i in 0..top_n {
                if evals >= max_evals {
                    break;
                }
                let ep = self.eval_partition(&scored[i].0);
                evals += 1;
                if ep.total < cur_ev.total {
                    best_cand = Some((scored[i].0.clone(), ep));
                    break;
                }
            }
            match best_cand {
                Some((p, ep)) => {
                    cur = p.iter().map(|o| o.clone()).collect();
                    cur_ev = ep;
                }
                None => break,
            }
        }
        (cur, cur_ev, evals)
    }

    fn lns_polish(&mut self, base: &[Vec<i64>], rounds: usize, evals_cap: usize, seed: u32) -> (Vec<Vec<i64>>, PartitionRes) {
        let mut rng = Rng::new(seed);
        let mut best: Vec<Vec<i64>> = base.iter().map(|o| o.clone()).collect();
        let mut best_ev = self.eval_partition(&best);
        let mut evals = 1usize;

        for _r in 0..rounds {
            if evals >= evals_cap {
                break;
            }
            let mut work: Vec<Vec<i64>> = best.iter().map(|o| o.clone()).collect();
            let k = work.len();
            if k < 2 {
                break;
            }
            let a = (rng.next() * k as f64).floor() as usize;
            let mut b = (rng.next() * (k - 1) as f64).floor() as usize;
            if b >= a {
                b += 1;
            }
            let d = (rng.next() * k as f64).floor() as usize;
            let mut pool: Vec<usize> = Vec::new();
            for &idx in [a, b, d].iter() {
                for g in 0..self.m {
                    for _k2 in 0..work[idx][g] {
                        pool.push(g);
                    }
                }
                work[idx] = vec![0i64; self.m];
            }
            // Fisher-Yates shuffle, deterministic.
            for i in (1..pool.len()).rev() {
                let j = (rng.next() * (i + 1) as f64).floor() as usize;
                pool.swap(i, j);
            }
            for &g in pool.iter() {
                let mut opts: Vec<(i32, i64)> = Vec::new();
                for j in 0..work.len() {
                    work[j][g] += 1;
                    let s = self.summary_from_gc(&work[j], self.active_gc_to_idx(&work[j]));
                    work[j][g] -= 1;
                    if s.b_min < INF {
                        let prev = self.summary_from_gc(&work[j], self.active_gc_to_idx(&work[j]));
                        opts.push((j as i32, s.b_min - prev.b_min));
                    }
                }
                let fresh: Vec<i64> = {
                    let mut v = vec![0i64; self.m];
                    v[g] = 1;
                    v
                };
                let sf = self.summary_from_gc(&fresh, self.active_gc_to_idx(&fresh));
                if sf.b_min < INF {
                    opts.push((-1, sf.b_min));
                }
                opts.sort_by(|x, y| x.1.cmp(&y.1));
                let pick = if !opts.is_empty() && (rng.next() < 0.8 || opts.len() == 1) {
                    opts[0]
                } else if !opts.is_empty() {
                    let idx = (rng.next() * opts.len() as f64).floor() as usize;
                    opts[idx]
                } else {
                    (-1, 0)
                };
                if pick.0 < 0 {
                    work.push(fresh);
                } else {
                    work[pick.0 as usize][g] += 1;
                }
            }
            let cleaned: Vec<Vec<i64>> = work.into_iter().filter(|o| o.iter().any(|v| *v > 0)).collect();
            let ep = self.eval_partition(&cleaned);
            evals += 1;
            if ep.total < best_ev.total {
                best = cleaned;
                best_ev = ep;
            }
        }
        (best, best_ev)
    }

    fn sa_polish(&mut self, base: &[Vec<i64>], iterations: usize, seed: u32) -> (Vec<Vec<i64>>, PartitionRes) {
        let mut rng = Rng::new(seed);
        let mut cur: Vec<Vec<i64>> = base.iter().map(|o| o.clone()).collect();
        let mut costs: Vec<i64> = cur.iter().map(|o| self.summary_from_gc(o, self.active_gc_to_idx(o)).b_min).collect();
        let mut cur_sur: i64 = costs.iter().sum();
        let best_start_ev = self.eval_partition(&cur);
        let mut best_orders: Vec<Vec<i64>> = cur.iter().map(|o| o.clone()).collect();
        let mut best_ev = best_start_ev;
        let mut best_sur = cur_sur;

        let t0 = 900.0f64;
        let t1 = 5.0f64;
        let bands = 64usize;
        let band_len = 1usize.max(iterations / bands);
        let mut t = t0;

        for step in 0..iterations {
            if step % band_len == 0 {
                t = t0 * (t1 / t0).powf(step as f64 / iterations as f64);
            }
            let k = cur.len();
            if k < 2 {
                break;
            }
            let a = (rng.next() * k as f64).floor() as usize;
            let mut b = (rng.next() * (k - 1) as f64).floor() as usize;
            if b >= a {
                b += 1;
            }
            let ca = cur[a].clone();
            let cb = cur[b].clone();
            let r = rng.next();
            let (na_v, nb_v) = if r < 0.45 {
                let cand_g: Vec<usize> = (0..self.m).filter(|&g| ca[g] > 0).collect();
                if cand_g.is_empty() {
                    continue;
                }
                let g = cand_g[(rng.next() * cand_g.len() as f64).floor() as usize];
                let mut na2 = ca.clone();
                let mut nb2 = cb.clone();
                na2[g] -= 1;
                nb2[g] += 1;
                if na2.iter().all(|v| *v == 0) {
                    let merged: Vec<i64> = ca.iter().zip(cb.iter()).map(|(x, y)| x + y).collect();
                    if merged.iter().enumerate().any(|(i, v)| *v > self.q[self.active[i]]) {
                        continue;
                    }
                    let sm = self.summary_from_gc(&merged, self.active_gc_to_idx(&merged)).b_min;
                    let delta = sm - costs[a] - costs[b];
                    if delta <= 0 || rng.next() < (-delta as f64 / t).exp() {
                        let mut rest: Vec<Vec<i64>> = cur.iter().enumerate().filter(|(idx, _)| *idx != a && *idx != b).map(|(_, o)| o.clone()).collect();
                        rest.push(merged);
                        cur = rest;
                        costs = cur.iter().map(|o| self.summary_from_gc(o, self.active_gc_to_idx(o)).b_min).collect();
                        cur_sur = costs.iter().sum();
                        if cur_sur < best_sur {
                            best_sur = cur_sur;
                            let ep = self.eval_partition(&cur);
                            if ep.total < best_ev.total {
                                best_ev = ep;
                                best_orders = cur.iter().map(|o| o.clone()).collect();
                            }
                        }
                    }
                    continue;
                }
                (na2, nb2)
            } else if r < 0.85 {
                let ga: Vec<usize> = (0..self.m).filter(|&g| ca[g] > 0).collect();
                let gb: Vec<usize> = (0..self.m).filter(|&g| cb[g] > 0).collect();
                if ga.is_empty() || gb.is_empty() {
                    continue;
                }
                let g1 = ga[(rng.next() * ga.len() as f64).floor() as usize];
                let g2 = gb[(rng.next() * gb.len() as f64).floor() as usize];
                if g1 == g2 {
                    continue;
                }
                let mut na2 = ca.clone();
                let mut nb2 = cb.clone();
                na2[g1] -= 1; nb2[g1] += 1; nb2[g2] -= 1; na2[g2] += 1;
                (na2, nb2)
            } else {
                let cand_g: Vec<usize> = (0..self.m).filter(|&g| ca[g] >= 2).collect();
                if cand_g.is_empty() {
                    continue;
                }
                let g = cand_g[(rng.next() * cand_g.len() as f64).floor() as usize];
                let mut na2 = ca.clone();
                let mut nb2 = cb.clone();
                na2[g] -= 2;
                nb2[g] += 2;
                (na2, nb2)
            };
            if na_v.iter().enumerate().any(|(i, v)| *v > self.q[self.active[i]])
                || nb_v.iter().enumerate().any(|(i, v)| *v > self.q[self.active[i]])
            {
                continue;
            }
            let sc_a = self.summary_from_gc(&na_v, self.active_gc_to_idx(&na_v)).b_min;
            let sc_b = self.summary_from_gc(&nb_v, self.active_gc_to_idx(&nb_v)).b_min;
            let delta = sc_a + sc_b - costs[a] - costs[b];
            if delta <= 0 || rng.next() < (-delta as f64 / t).exp() {
                cur[a] = na_v;
                cur[b] = nb_v;
                costs[a] = sc_a;
                costs[b] = sc_b;
                cur_sur += delta;
                if cur_sur < best_sur - 1 || step % 1500 == 1499 {
                    if cur_sur < best_sur - 1 {
                        best_sur = cur_sur;
                    }
                    let ep = self.eval_partition(&cur);
                    if ep.total < best_ev.total {
                        best_ev = ep;
                        best_orders = cur.iter().map(|o| o.clone()).collect();
                    }
                }
            }
        }
        let final_ep = self.eval_partition(&best_orders);
        let best_ev = if final_ep.total < best_ev.total { final_ep } else { best_ev };
        (best_orders, best_ev)
    }

    fn heuristic_solve(&mut self, effort_scale: f64) -> (Vec<Vec<i64>>, PartitionRes) {
        let total_units: i64 = self.q.iter().sum();
        let mut base_order: Vec<usize> = Vec::new();
        for g in 0..self.m {
            for _k2 in 0..self.q[self.active[g]] {
                base_order.push(g);
            }
        }
        let list_price = |g: usize| -> f64 {
            let p = self.list_price[g];
            if p > 0.0 { p } else { self.base_price[g] }
        };
        let mut by_list_desc = base_order.clone();
        by_list_desc.sort_by(|&a, &b| {
            let pa = list_price(a);
            let pb = list_price(b);
            pb.partial_cmp(&pa).unwrap_or(std::cmp::Ordering::Equal)
        });
        let mut by_list_asc = by_list_desc.clone();
        by_list_asc.reverse();

        let mut starts: Vec<Vec<Vec<i64>>> = Vec::new();
        starts.push(self.greedy_start(&by_list_desc, true));
        starts.push(self.greedy_start(&by_list_desc, false));
        starts.push(self.greedy_start(&by_list_asc, true));
        let whole_gc_start: Vec<i64> = self.active.iter().map(|&ai| self.q[ai]).collect();
        starts.push(vec![whole_gc_start]);

        unsafe { DIAG_STAGE = 2 };
        let mut rng = Rng::new(20261226);
        let extra_starts = 4usize.max((10.0 * effort_scale).round() as usize);
        for s in 0..extra_starts {
            let mut perm = by_list_desc.clone();
            for i in (1..perm.len()).rev() {
                let j = (rng.next() * (i + 1) as f64).floor() as usize;
                perm.swap(i, j);
            }
            starts.push(self.greedy_start(&perm, s % 2 == 0));
        }

        let mut ranked: Vec<(Vec<Vec<i64>>, PartitionRes)> = starts
            .into_iter()
            .map(|o| {
                let ev = self.eval_partition(&o);
                (o, ev)
            })
            .collect();
        ranked.sort_by(|a, b| a.1.total.cmp(&b.1.total));
        let top_k = ranked.len().min(if total_units <= 24 { 6 } else { 4 });
        let mut best_orders = ranked[0].0.clone();
        let mut best_ev = ranked[0].1.clone();
        let local_cap = 300usize.max(((if total_units <= 24 { 1200.0 } else { 1800.0 }) * effort_scale).round() as usize);
        for i in 0..top_k {
            let (lp, lp_ev, _) = self.local_polish(&ranked[i].0, local_cap);
            if lp_ev.total < best_ev.total {
                best_ev = lp_ev;
                best_orders = lp;
            }
        }
        unsafe { DIAG_STAGE = 31 };
        let sa_iters = 4000usize.max(((if total_units <= 24 { 18000.0 } else if total_units <= 48 { 24000.0 } else { 30000.0 }) * effort_scale).round() as usize);
        let (sa, sa_ev) = self.sa_polish(&best_orders, sa_iters, 778899);
        if sa_ev.total < best_ev.total {
            best_ev = sa_ev;
            best_orders = sa;
        }
        unsafe { DIAG_STAGE = 32 };

        unsafe { DIAG_STAGE = 5 };
        let lns_rounds = 20usize.max(((if total_units <= 24 { 120.0 } else { 90.0 }) * effort_scale).round() as usize);
        let lns_cap = (600.0 * effort_scale).round() as usize + 200;
        let (lns, lns_ev) = self.lns_polish(&best_orders, lns_rounds, lns_cap, 99173);
        if lns_ev.total < best_ev.total {
            best_ev = lns_ev;
            best_orders = lns;
        }
        unsafe { DIAG_STAGE = 33 };

        unsafe { DIAG_STAGE = 6 };
        let lp2 = self.local_polish(&best_orders, ((local_cap as f64) * 0.6).round() as usize);
        if lp2.1.total < best_ev.total {
            best_ev = lp2.1;
            best_orders = lp2.0;
        }
        unsafe { DIAG_STAGE = 34 };
        (best_orders, best_ev)
    }

    // ---------- exact memoized DP ----------

    fn exact_memo_dp(&mut self) -> Option<DpOut> {
        unsafe { DIAG_STAGE = 7 };
        let total_units: i64 = self.q.iter().sum();
        if total_units > DP_MAX_UNITS || self.m == 0 || !self.safe_states {
            return None;
        }
        if self.state_count > DP_MAX_STATE_COUNT {
            return None;
        }

        let mut pair_count = 1.0f64;
        for &r in self.radices.iter() {
            pair_count *= (r * (r + 1)) as f64 / 2.0;
        }
        if pair_count > DP_MAX_PAIRS {
            return None;
        }

        let g_radices: Vec<i64> = self.cap_groups.iter().map(|g| {
            if g.is_first { 2 } else { g.cap_sum.max(1).min(total_units).max(1) + 1 }
        }).collect();
        let g = g_radices.len();
        let mut dim_strides = Vec::with_capacity(g);
        let mut dim_count = 1i64;
        let mut acc = 1i64;
        for &r in g_radices.iter() {
            dim_strides.push(acc);
            match dim_count.checked_mul(r) {
                Some(v) => dim_count = v,
                None => return None,
            }
            acc = dim_count;
            if !dim_count.is_safe_integer() || dim_count > 1_000_000_000_000_000 {
                return None;
            }
        }

        let comb_total = match self.state_count.checked_mul(dim_count) {
            Some(v) => v,
            None => return None,
        };
        if comb_total > DP_HARD_COMB_LIMIT {
            return None;
        }
        let use_dense = comb_total <= DP_DENSE_LIMIT;

        let comb = comb_total as usize;
        let mut memo_cost: Vec<i32> = vec![-1; comb];
        let mut choice_sub: Vec<i32> = vec![0; comb];
        let mut choice_dim: Vec<i32> = vec![0; comb];
        let mut choice_opt: Vec<i32> = vec![-1; comb];
        let mut memo_map: HashMap<i64, i32> = HashMap::new();
        let mut map_sub: HashMap<i64, i32> = HashMap::new();
        let mut map_dim: HashMap<i64, i32> = HashMap::new();
        let mut map_opt: HashMap<i64, i32> = HashMap::new();

        let mut completed: u64 = 0;
        let mut leaf_ops: u64 = 0;
        let mut aborted = false;
        let base_sum_at_start = self.sum_eval_calls;
        let mut sub_buf = vec![0i64; self.m];

        // Solve recursion via explicit holder struct; Rust closures can't recurse directly.
        let mut solver = DpSolver {
            this: self,
            g_radices: &g_radices,
            dim_strides: &dim_strides,
            dim_count,
            use_dense,
            memo_cost: &mut memo_cost,
            choice_sub: &mut choice_sub,
            choice_dim: &mut choice_dim,
            choice_opt: &mut choice_opt,
            memo_map: &mut memo_map,
            map_sub: &mut map_sub,
            map_dim: &mut map_dim,
            map_opt: &mut map_opt,
            completed: &mut completed,
            leaf_ops: &mut leaf_ops,
            aborted: &mut aborted,
            base_sum_at_start,
            sub_buf: &mut sub_buf,
        };

        let full_cost = solver.solve_rec(solver.this.state_count - 1, 0);
        if *solver.aborted || full_cost >= INF {
            return None;
        }
        let sels = match solver.backtrack() {
            Some(v) => v,
            None => return None,
        };
        drop(solver);

        let orders_full: Vec<Vec<i64>> = sels
            .iter()
            .map(|(sub, _)| {
                let gc = self.idx_to_active_gc(*sub);
                let mut c = vec![0i64; self.n];
                for gg in 0..self.m {
                    c[self.active[gg]] = gc[gg];
                }
                c
            })
            .collect();
        let chosen: Vec<i32> = sels.iter().map(|(_, p)| *p).collect();

        if !self.verify_assignments(&orders_full, &chosen) {
            return None;
        }
        let mut strict_sum = 0i64;
        for j in 0..sels.len() {
            let gc = self.idx_to_active_gc(sels[j].0);
            let ev = self.eval_strict(&gc, chosen[j]);
            match ev {
                Some(e) if e.feasible => strict_sum += e.total,
                _ => return None,
            }
        }
        if strict_sum != full_cost {
            return None;
        }
        Some(DpOut {
            completed: true,
            cost_minor: strict_sum,
            orders_full,
            chosen,
        })
    }
}

struct DpSolver<'a> {
    this: &'a mut Solver,
    g_radices: &'a [i64],
    dim_strides: &'a [i64],
    dim_count: i64,
    use_dense: bool,
    memo_cost: &'a mut Vec<i32>,
    choice_sub: &'a mut Vec<i32>,
    choice_dim: &'a mut Vec<i32>,
    choice_opt: &'a mut Vec<i32>,
    memo_map: &'a mut HashMap<i64, i32>,
    map_sub: &'a mut HashMap<i64, i32>,
    map_dim: &'a mut HashMap<i64, i32>,
    map_opt: &'a mut HashMap<i64, i32>,
    completed: &'a mut u64,
    leaf_ops: &'a mut u64,
    aborted: &'a mut bool,
    base_sum_at_start: u64,
    sub_buf: &'a mut Vec<i64>,
}

impl<'a> DpSolver<'a> {
    fn memo_get(&self, comb: i64) -> i32 {
        if self.use_dense {
            self.memo_cost[comb as usize]
        } else {
            *self.memo_map.get(&comb).unwrap_or(&-1)
        }
    }

    fn memo_set(&mut self, comb: i64, cost: i32, sub: i32, dim: i32, opt: i32) {
        if self.use_dense {
            let i = comb as usize;
            self.memo_cost[i] = cost;
            self.choice_sub[i] = sub;
            self.choice_dim[i] = dim;
            self.choice_opt[i] = opt;
        } else {
            self.memo_map.insert(comb, cost);
            self.map_sub.insert(comb, sub);
            self.map_dim.insert(comb, dim);
            self.map_opt.insert(comb, opt);
        }
    }

    fn solve_rec(&mut self, state_idx: i64, dim_used: i64) -> i64 {
        let comb = state_idx * self.dim_count + dim_used;
        let v = self.memo_get(comb);
        if v >= 0 {
            return v as i64;
        }
        if state_idx == 0 {
            self.memo_set(comb, 0, 0, dim_used as i32, -1);
            return 0;
        }
        if *self.completed >= DP_MAX_COMPLETED
            || *self.leaf_ops >= DP_MAX_LEAF_OPS
            || self.this.sum_eval_calls - self.base_sum_at_start >= DP_MAX_NEW_SUM
        {
            *self.aborted = true;
            return INF;
        }

        let mut best_cost = INF;
        let mut best_sub: i32 = 0;
        let mut best_next_dim = dim_used;
        let mut best_opt: i32 = -1;

        let mut first = 0usize;
        while first < self.this.m && ((state_idx / self.this.strides[first]) % self.this.radices[first]) == 0 {
            first += 1;
        }

        self.rec_sub(0, 0, state_idx, dim_used, first, &mut best_cost, &mut best_sub, &mut best_next_dim, &mut best_opt);

        if *self.aborted {
            return INF;
        }
        self.memo_set(comb, best_cost as i32, best_sub, best_next_dim as i32, best_opt);
        *self.completed += 1;
        best_cost
    }

    #[allow(clippy::too_many_arguments)]
    fn rec_sub(
        &mut self,
        pos: usize,
        sub_idx: i64,
        state_idx: i64,
        dim_used: i64,
        first: usize,
        best_cost: &mut i64,
        best_sub: &mut i32,
        best_next_dim: &mut i64,
        best_opt: &mut i32,
    ) {
        if *self.aborted {
            return;
        }
        let m = self.this.m;
        if pos == m {
            if sub_idx == 0 {
                return;
            }
            *self.leaf_ops += 1;
            if (*self.leaf_ops & 8191) == 0
                && (*self.leaf_ops >= DP_MAX_LEAF_OPS
                    || self.this.sum_eval_calls - self.base_sum_at_start >= DP_MAX_NEW_SUM)
            {
                *self.aborted = true;
                return;
            }

            // Build leaf summary.
            let s = self.leaf_summary(sub_idx);
            let next_state = state_idx - sub_idx;

            if s.u_cost < INF {
                let rc = self.solve_rec(next_state, dim_used);
                if *self.aborted {
                    return;
                }
                if rc < INF {
                    let tot = s.u_cost + rc;
                    if tot < *best_cost {
                        *best_cost = tot;
                        *best_sub = sub_idx as i32;
                        *best_next_dim = dim_used;
                        *best_opt = -1;
                    }
                }
            }
            for li in 0..s.lim.len() {
                let o = &s.lim[li];
                let stride_d = self.dim_strides[o.g];
                let rad_d = self.g_radices[o.g];
                let cur_digit = (dim_used / stride_d) % rad_d;
                if cur_digit + 1 >= rad_d {
                    continue;
                }
                let next_dim = dim_used + stride_d;
                let rc = self.solve_rec(next_state, next_dim);
                if *self.aborted {
                    return;
                }
                if rc < INF {
                    let tot = o.cost + rc;
                    if tot < *best_cost {
                        *best_cost = tot;
                        *best_sub = sub_idx as i32;
                        *best_next_dim = next_dim;
                        *best_opt = li as i32;
                    }
                }
            }
            return;
        }

        let digit_pos = (state_idx / self.this.strides[pos]) % self.this.radices[pos];
        let start = if pos == first { 1 } else { 0 };
        for a in start..=digit_pos {
            self.sub_buf[pos] = a;
            self.rec_sub(
                pos + 1,
                sub_idx + a * self.this.strides[pos],
                state_idx,
                dim_used,
                first,
                best_cost,
                best_sub,
                best_next_dim,
                best_opt,
            );
            if *self.aborted {
                return;
            }
        }
    }

    fn backtrack(&mut self) -> Option<Vec<(i64, i32)>> {
        let mut cur_s = self.this.state_count - 1;
        let mut cur_d = 0i64;
        let mut guard = 0usize;
        let mut sels: Vec<(i64, i32)> = Vec::new();
        while cur_s != 0 && guard < 10000 {
            let comb_idx = cur_s * self.dim_count + cur_d;
            let (sub, next_d, opt_idx) = if self.use_dense {
                (
                    self.choice_sub[comb_idx as usize],
                    self.choice_dim[comb_idx as usize],
                    self.choice_opt[comb_idx as usize],
                )
            } else {
                (
                    *self.map_sub.get(&comb_idx).unwrap_or(&0),
                    *self.map_dim.get(&comb_idx).unwrap_or(&0),
                    *self.map_opt.get(&comb_idx).unwrap_or(&-1),
                )
            };
            if sub == 0 {
                return None;
            }
            let s = self.leaf_summary(sub as i64);
            let chosen = if opt_idx == -1 {
                s.u_prof
            } else {
                s.lim[opt_idx as usize].p
            };
            sels.push((sub as i64, chosen));
            cur_s -= sub as i64;
            cur_d = next_d as i64;
            guard += 1;
        }
        if cur_s != 0 {
            return None;
        }
        Some(sels)
    }

    fn leaf_summary(&mut self, sub_idx: i64) -> Summary {
        if self.this.state_count <= 2_000_000 && self.this.safe_states {
            if let Some(d) = self.this.dense.get(sub_idx as usize).cloned().flatten() {
                return d;
            }
        }
        let mut t = sub_idx;
        for gg in 0..self.this.m {
            let r = self.this.radices[gg];
            let dg = t % r;
            self.sub_buf[gg] = dg;
            t = (t - dg) / r;
        }
        let s = self.this.compute_summary(&self.sub_buf.clone());
        if self.this.state_count <= 2_000_000 && self.this.safe_states {
            if let Some(slot) = self.this.dense.get_mut(sub_idx as usize) {
                *slot = Some(s.clone());
            }
        }
        s
    }
}

// ---------- top-level solve ----------

fn solve_all(solver: &mut Solver) -> PlanResult {
    let (orders_gc, h_ev) = solver.heuristic_solve(1.0);
    unsafe { DIAG_INFO = (orders_gc.len() as i64) * 100_000 + orders_gc.first().map(|v| v.len()).unwrap_or(0) as i64 };
    let orders_full_h: Vec<Vec<i64>> = orders_gc
        .iter()
        .map(|gc| {
            let mut c = vec![0i64; solver.n];
            for gg in 0..solver.m {
                c[solver.active[gg]] = gc[gg];
            }
            c
        })
        .collect();

    let mut strict_h = 0i64;
    unsafe { DIAG_STAGE = 8 };
    let mut h_ok = solver.verify_assignments(&orders_full_h, &h_ev.chosen);
    if h_ok {
        for j in 0..orders_gc.len() {
            let ev = solver.eval_strict(&orders_gc[j], h_ev.chosen[j]);
            match ev {
                Some(e) if e.feasible => strict_h += e.total,
                _ => {
                    h_ok = false;
                    break;
                }
            }
        }
    }
    if !h_ok {
        // Fallback: whole cart as ONE order with best profile (never fragment into 1-unit orders with N shipping fees).
        let mut full_c = vec![0i64; solver.n];
        for g in 0..solver.m {
            full_c[solver.active[g]] = solver.q[solver.active[g]];
        }
        let gc_full: Vec<i64> = solver.active.iter().map(|&ai| full_c[ai]).collect();
        let mut best_p: i32 = -1;
        let ev0 = solver.eval_strict(&gc_full, -1);
        let mut best_tot = ev0.as_ref().map(|e| e.total).unwrap_or(0);
        let mut best_feas = ev0.as_ref().map(|e| e.feasible).unwrap_or(false);
        for pi in 0..solver.profs.len() {
            let pidx = pi as i32;
            if let Some(e) = solver.eval_strict(&gc_full, pidx) {
                if !e.feasible { continue; }
                if !best_feas || e.total < best_tot {
                    best_tot = e.total;
                    best_p = pidx;
                    best_feas = true;
                }
            }
        }
        let orders = vec![PlanOrder {
            counts: full_c.iter().map(|v| *v as u32).collect(),
            pidx: best_p,
            total_minor: best_tot,
        }];
        return PlanResult { exact: false, total_minor: best_tot, orders };
    }

    let mut best_orders = orders_full_h;
    let mut best_chosen = h_ev.chosen.clone();
    let mut best_cost_minor = strict_h;
    let mut exact = false;

    let total_units: i64 = solver.q.iter().sum();
    if total_units <= DP_MAX_UNITS {
        if let Some(dp) = solver.exact_memo_dp() {
            if dp.completed && dp.cost_minor <= best_cost_minor {
                exact = true;
                if dp.cost_minor < best_cost_minor {
                    best_orders = dp.orders_full;
                    best_chosen = dp.chosen;
                    best_cost_minor = dp.cost_minor;
                }
            }
        }
    }

    unsafe { DIAG_STAGE = 9 };
    let mut orders: Vec<PlanOrder> = Vec::new();
    for j in 0..best_orders.len() {
        let c = &best_orders[j];
        if c.iter().all(|v| *v == 0) {
            continue;
        }
        let gc: Vec<i64> = solver.active.iter().map(|&ai| c[ai]).collect();
        let ev = solver.eval_strict(&gc, best_chosen[j]);
        let total_minor = match ev {
            Some(e) if e.feasible => e.total,
            _ => 0,
        };
        orders.push(PlanOrder {
            counts: c.iter().map(|v| *v as u32).collect(),
            pidx: best_chosen[j],
            total_minor,
        });
    }
    PlanResult { exact, total_minor: best_cost_minor, orders }
}

// ---------- config ----------

struct Config {
    is_cn: bool,
    decimals: u8,
    tax_rate: f64,
    tax_free_max: f64,
    free_shipping_min: f64,
    shipping_fee: f64,
    brand_promo_min: f64,
    ship_max_weight_kg: f64,
    ship_max_amount: f64,
    items: Vec<Item>,
    profiles: Vec<Prof>,
}

fn make_class_key(p: &Prof) -> String {
    let mut parts: Vec<String> = Vec::new();
    parts.push(if p.use_rate { "1" } else { "0" }.to_string());
    parts.push(if p.base_flag { "1" } else { "0" }.to_string());
    parts.push(if p.code_free_ship { "1" } else { "0" }.to_string());
    parts.push(p.threshold_minor.to_string());
    parts.push(p.fixed_off_minor.to_string());
    parts.push(if p.has_cap { "1" } else { "0" }.to_string());
    parts.push(p.cap_minor.to_string());
    parts.push(p.tiers.iter().map(|(a, b)| format!("{},{}", a, b)).collect::<Vec<_>>().join("|"));
    parts.push(p.unit_micro.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(","));
    parts.push(p.eligible.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(","));
    parts.join(";")
}

fn parse_config(input: &[u8]) -> Result<Config, String> {
    let mut r = Reader::new(input);
    let magic = r.take(8)?;
    if magic != b"IHOPT001" {
        return Err("bad magic".to_string());
    }
    let version = r.u32()?;
    if version < 1 || version > 4 {
        return Err(format!("unsupported version {}", version));
    }
    let is_cn = r.u8()? != 0;
    if !is_cn {
        return Err("wasm core only supports CN tax/shipping model".to_string());
    }
    let decimals = r.u8()?;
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
    let mut items: Vec<Item> = Vec::with_capacity(n_items);
    let mut total_units: i64 = 0;
    for _ in 0..n_items {
        let qty = r.u32()? as i64;
        if qty < 0 {
            return Err("negative qty".to_string());
        }
        total_units += qty;
        if total_units > 20_000 {
            return Err("too many total units".to_string());
        }
        let list_unit = r.f64()?;
        let base_unit = r.f64()?;
        let flags = r.u8()?;
        let _ = r.take(3)?;
        let has_rule = r.u8()? != 0;
        let n_steps = r.u8()? as usize;
        let _ = r.take(2)?;
        if n_steps > 16 {
            return Err("too many base rule steps".to_string());
        }
        let mut steps = Vec::with_capacity(n_steps);
        for _ in 0..n_steps {
            steps.push(r.f64()?);
        }
        items.push(Item {
            qty,
            list_micro: micro(list_unit),
            base_micro: micro(base_unit),
            list_price: list_unit,
            base_price: base_unit,
            is_special: (flags & 1) != 0,
            qual: (flags & 2) != 0,
            has_rule,
            steps,
            qual_unit_micro: None,
            unit_weight_kg: 0.0,
        });
    }

    let n_profiles = r.u32()? as usize;
    if n_profiles > 10_000 {
        return Err("too many profiles".to_string());
    }
    let mut profiles: Vec<Prof> = Vec::with_capacity(n_profiles);
    for pidx in 0..n_profiles {
        let flags = r.u8()?;
        let _ = r.take(3)?;
        let max_uses_raw = r.u32()? as i64;
        let threshold = r.f64()?;
        let n_tiers = r.u32()? as usize;
        if n_tiers > 1000 {
            return Err("too many tiers".to_string());
        }
        let scale = if decimals == 0 { 1 } else { 100 };
        let mut tiers: Vec<(i64, i64)> = Vec::new();
        for _ in 0..n_tiers {
            let min_v = r.f64()?;
            let pct_v = r.f64()?;
            if pct_v.is_nan() {
                continue;
            }
            let min_minor = if min_v.is_nan() {
                i64::MAX
            } else {
                (min_v * scale as f64).round() as i64
            };
            let pct_e4 = (pct_v * 10_000.0).round() as i64;
            tiers.push((min_minor, pct_e4));
        }
        tiers.sort_by(|a, b| a.0.cmp(&b.0));
        let elig_bytes = r.take(n_items)?;
        let eligible: Vec<u8> = elig_bytes.to_vec();
        let mut unit_micro: Vec<i64> = Vec::with_capacity(n_items);
        for i in 0..n_items {
            let u = r.f64()?;
            let raw = if u.is_nan() { items[i].base_micro } else { micro(u) };
            unit_micro.push(raw);
        }
        let use_rate = (flags & 1) != 0 && n_tiers > 0;
        let base_flag = (flags & 2) != 0;
        let first = (flags & 4) != 0;
        let code_free_ship = (flags & 8) != 0;
        let max_uses = 0i64.max(max_uses_raw).min(1_000_000);
        let threshold_minor = (threshold * scale as f64).round() as i64;
        profiles.push(Prof {
            code: format!("P{}", pidx),
            use_rate,
            base_flag,
            first,
            max_uses,
            threshold_minor,
            fixed_off_minor: 0,
            has_cap: false,
            cap_minor: 0,
            tiers,
            eligible,
            unit_micro,
            code_free_ship,
        });
    }

    // v2 tail (version>=2): per-profile fixed_off_minor / cap_minor (minor units, 0 = none).
    let mut tail: Vec<(i64, i64)> = Vec::with_capacity(n_profiles);
    if version >= 2 {
        if input.len() - r.pos < n_profiles * 8 {
            return Err("v2 tail truncated".to_string());
        }
        for _ in 0..n_profiles {
            let fixed = r.u32()? as i64;
            let cap = r.u32()? as i64;
            tail.push((fixed, cap));
        }
    } else {
        for _ in 0..n_profiles {
            tail.push((0, 0));
        }
    }
    for (pidx, prof) in profiles.iter_mut().enumerate() {
        let (fixed, cap_raw) = tail[pidx];
        prof.fixed_off_minor = fixed;
        prof.has_cap = cap_raw > 0;
        prof.cap_minor = if prof.has_cap { cap_raw } else { 0 };
    }

    // v3 tail (version>=3): n_items x f64 qual_unit_price (NaN/non-finite = None, do not override default).
    if version >= 3 {
        if input.len() - r.pos < n_items * 8 {
            return Err("v3 qual price tail truncated".to_string());
        }
        for it in items.iter_mut() {
            let u = r.f64()?;
            it.qual_unit_micro = if u.is_finite() { Some(micro(u)) } else { None };
        }
    }

    // v4 tail (version>=4): n_items x f64 unit_weight_kg + f64 ship_max_weight_kg + f64 ship_max_amount
    let mut ship_max_weight_kg = 0.0f64;
    let mut ship_max_amount = 0.0f64;
    if version >= 4 {
        if input.len() - r.pos < n_items * 8 + 16 {
            return Err("v4 tail truncated".to_string());
        }
        for it in items.iter_mut() {
            let w = r.f64()?;
            it.unit_weight_kg = if w.is_finite() && w > 0.0 { w } else { 0.0 };
        }
        let mw = r.f64()?;
        let ma = r.f64()?;
        ship_max_weight_kg = if mw.is_finite() && mw > 0.0 { mw } else { 0.0 };
        ship_max_amount = if ma.is_finite() && ma > 0.0 { ma } else { 0.0 };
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
        ship_max_weight_kg,
        ship_max_amount,
        items,
        profiles,
    })
}

fn encode_plan(plan: &PlanResult, n_items: usize, scale: i64) -> Vec<u8> {
    let mut out = Vec::with_capacity(32 + plan.orders.len() * (16 + n_items * 4));
    out.push(0u8);
    out.push(if plan.exact { 1 } else { 0 });
    out.extend_from_slice(&(plan.orders.len() as u32).to_le_bytes());
    for o in plan.orders.iter() {
        out.extend_from_slice(&o.pidx.to_le_bytes());
        for i in 0..n_items {
            let c = o.counts.get(i).copied().unwrap_or(0);
            out.extend_from_slice(&c.to_le_bytes());
        }
        let total = o.total_minor as f64 / scale as f64;
        out.extend_from_slice(&total.to_le_bytes());
    }
    let plan_total = plan.total_minor as f64 / scale as f64;
    out.extend_from_slice(&plan_total.to_le_bytes());
    out
}

fn solve_bytes(input: &[u8]) -> Result<Vec<u8>, String> {
    let cfg = parse_config(input)?;
    let n_items = cfg.items.len();
    let scale = if cfg.decimals == 0 { 1 } else { 100 };
    unsafe { DIAG_STAGE = 1 };
    let mut solver = Solver::build(&cfg.items, &cfg.profiles, &cfg);
    let plan = solve_all(&mut solver);
    Ok(encode_plan(&plan, n_items, scale))
}

// ---------- RNG ----------

struct Rng {
    s: u32,
}

impl Rng {
    fn new(seed: u32) -> Self {
        Rng { s: seed }
    }
    fn next(&mut self) -> f64 {
        self.s = self.s.wrapping_mul(1664525).wrapping_add(1013904223);
        (self.s as f64) / 4_294_967_296.0
    }
}

trait SafeInt {
    fn is_safe_integer(self) -> bool;
}

impl SafeInt for i64 {
    fn is_safe_integer(self) -> bool {
        self >= -9_007_199_254_740_991 && self <= 9_007_199_254_740_991
    }
}
