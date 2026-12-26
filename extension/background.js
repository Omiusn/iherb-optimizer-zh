'use strict';

// 后台服务：
// 1) 带主机权限静默抓取 iHerb 活动页 / beeherb.ru（不打开任何标签页）；
// 2) 在扩展安全上下文（支持 wasm-unsafe-eval CSP）中加载 Rust→WASM 优化核心，
//    为内容脚本提供最优拆单 + 优惠码求解（若 WASM 不可用，内容脚本会自动回退到等价 JS 求解器）。

const ALLOWED_RE = /^https:\/\/([a-z0-9-]+\.)*(iherb\.com|beeherb\.ru)\//i;
const FETCH_TIMEOUT_MS = 12000;

async function fetchDirect(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      credentials: 'include',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8,ru;q=0.7',
      },
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, finalUrl: res.url, via: 'fetch' };
  } catch (err) {
    return { ok: false, status: 0, text: '', via: 'fetch', error: String((err && err.message) || err) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Rust/WASM 优化核心 ----------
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
  if (s.length % 4 !== 0) throw new Error('无效 base64 输入');
  const lookup = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) lookup[B64_ALPHABET.charCodeAt(i)] = i;
  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const c0 = lookup[s.charCodeAt(i)];
    const c1 = lookup[s.charCodeAt(i + 1)];
    const c2 = s[i + 2] === '=' ? -2 : lookup[s.charCodeAt(i + 2)];
    const c3 = s[i + 3] === '=' ? -2 : lookup[s.charCodeAt(i + 3)];
    if (c0 < 0 || c1 < 0) throw new Error('无效 base64 输入');
    out.push(((c0 << 2) | (c1 >> 4)) & 255);
    if (c2 >= 0) out.push((((c1 & 15) << 4) | (c2 >> 2)) & 255);
    if (c2 >= 0 && c3 >= 0) out.push((((c2 & 3) << 6) | c3) & 255);
  }
  return new Uint8Array(out);
}

let wasmExportsPromise = null;
// 纯 Promise 串行队列：保护 WASM 全局 RESULT_PTR/RESULT_LEN 缓冲，避免并发请求互相覆盖（不依赖 chrome.storage，兼容后台沙箱测试）
let wasmSolveQueue = Promise.resolve();
function enqueueWasmSolve(task) {
  const run = wasmSolveQueue.then(task, task);
  wasmSolveQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function loadWasmExports() {
  if (!wasmExportsPromise) {
    wasmExportsPromise = (async () => {
      const url = chrome.runtime.getURL('optimizer_core.wasm');
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`WASM 加载失败 HTTP ${res.status}`);
      const bytes = await res.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      if (!instance || !instance.exports || typeof instance.exports.solve !== 'function') {
        throw new Error('WASM 导出接口异常');
      }
      return instance.exports;
    })().catch((err) => {
      wasmExportsPromise = null;
      throw err;
    });
  }
  return wasmExportsPromise;
}

function runWasmSolve(ex, input) {
  const len = input.length;
  const ptr = ex.alloc(len);
  if (!ptr && len > 0) throw new Error('WASM 内存分配失败');
  try {
    new Uint8Array(ex.memory.buffer, ptr, len).set(input);
    ex.solve(ptr, len);
  } finally {
    try { ex.dealloc(ptr, len); } catch {}
  }
  const outPtr = ex.result_ptr();
  const outLen = ex.result_len();
  if (!outLen) throw new Error('WASM 求解返回为空');
  return new Uint8Array(ex.memory.buffer, outPtr, outLen).slice();
}

async function optimizeWithWasm(binaryB64) {
  if (typeof binaryB64 !== 'string' || binaryB64.length > 12 * 1024 * 1024) throw new Error('模型数据过大');
  const input = base64ToBytes(binaryB64);
  if (input.length > 8 * 1024 * 1024) throw new Error('模型数据过大');
  const ex = await loadWasmExports();
  let out;
  try {
    out = runWasmSolve(ex, input);
  } catch (err) {
    // 发生 trap / 内存异常后丢弃旧实例，下次调用重新加载干净的 WASM 实例
    wasmExportsPromise = null;
    throw err;
  }
  return bytesToBase64(out);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'optimizeModel' && typeof msg.binary === 'string') {
    enqueueWasmSolve(() => optimizeWithWasm(msg.binary)).then(
      (binary) => sendResponse({ ok: true, binary }),
      (err) => sendResponse({ ok: false, error: String((err && err.message) || err) }),
    );
    return true;
  }
  if (!msg || msg.type !== 'fetchText' || typeof msg.url !== 'string') return false;
  if (!ALLOWED_RE.test(msg.url)) {
    sendResponse({ ok: false, error: '仅允许抓取 iherb.com 或 beeherb.ru 域名' });
    return false;
  }
  const marker = typeof msg.marker === 'string' ? msg.marker : '';
  (async () => {
    const r = await fetchDirect(msg.url);
    if (r.ok && marker && typeof r.text === 'string' && !r.text.includes(marker)) {
      sendResponse({ ok: false, status: r.status, error: '页面被验证拦截或无预期内容', text: '' });
      return;
    }
    sendResponse(r);
  })();
  return true;
});
