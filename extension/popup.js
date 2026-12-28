'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const overlayBtn = $('overlay-btn');
  const previewBtn = $('preview-btn');
  const diagnoseBtn = $('diagnose-btn');
  const scopeSelect = $('scope-select');
  const smartBtn = $('smart-btn');
  const forceBtn = $('force-btn');
  const statusEl = $('status');
  const previewEl = $('preview');

  const ZERO_DECIMAL_CURRENCIES = new Set([
    'JPY', 'KRW', 'VND', 'CLP', 'COP', 'HUF', 'TWD', 'IDR', 'ISK',
    'UGX', 'RWF', 'XAF', 'XOF', 'XPF', 'PYG', 'KMF', 'DJF', 'GNF', 'VUV', 'BIF',
  ]);

  function setStatus(text, kind = '') {
    statusEl.textContent = text;
    statusEl.className = kind;
  }

  function formatMoney(amount, currency) {
    const code = (currency && currency.code) || '';
    const sym = (currency && currency.symbol) || '';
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

  async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) throw new Error('未找到当前标签页。');
    const url = tab.url || '';
    let onCart = false;
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      const path = u.pathname.toLowerCase();
      const isIherb = host === 'iherb.com' || host.endsWith('.iherb.com');
      // 严格按主机名校验，避免 https://evil.com/iherb.com/cart 这类畸形 URL 绕过并触发脚本注入
      onCart = u.protocol === 'https:' && isIherb && (
        path === '/cart'
        || path.startsWith('/cart/')
        || host === 'checkout.iherb.com'
        || host === 'checkout2.iherb.com'
      );
    } catch {
      onCart = false;
    }
    if (!onCart) throw new Error('请先打开 iHerb 购物车页面（例如 https://checkout2.iherb.com/cart）。');
    return tab;
  }

  async function sendToTab(tabId, message) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (err) {
      const text = String(err);
      const missing = text.includes('Receiving end does not exist') || text.includes('Could not establish connection');
      if (!missing) throw err;
      // 扩展重载后旧页面可能缺少 MAIN world 桥接；先补注入注入脚本，再注入内容脚本
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['inject-main.js'], world: 'MAIN' });
      } catch {}
      await chrome.scripting.executeScript({ target: { tabId }, files: ['bundled_codes.js', 'content.js'] });
      return await chrome.tabs.sendMessage(tabId, message);
    }
  }

  function renderPreview(res) {
    previewEl.textContent = '';
    if (!res || !Array.isArray(res.items) || res.items.length === 0) {
      previewEl.textContent = '未检测到商品。';
      previewEl.classList.add('visible');
      return;
    }
    const currency = res.currency || {};
    const list = document.createElement('ul');
    list.className = 'preview-list';
    let sum = 0;
    for (const it of res.items) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'p-name';
      name.textContent = it.name || '(未命名商品)';
      name.title = it.name || '';
      const price = document.createElement('span');
      price.className = 'p-price' + (it.hasPrice ? '' : ' missing');
      if (it.hasPrice) {
        sum += it.lineTotal;
        price.textContent = it.qty > 1
          ? `${it.qty} × ${formatMoney(it.unitPrice, currency)} = ${formatMoney(it.lineTotal, currency)}`
          : formatMoney(it.lineTotal, currency);
      } else {
        price.textContent = '价格未识别';
      }
      li.append(name, price);
      list.appendChild(li);
    }
    const total = document.createElement('div');
    total.className = 'preview-total';
    total.textContent = `共 ${res.items.length} 项商品，合计 ${formatMoney(sum, currency)}`;
    previewEl.append(list, total);
    previewEl.classList.add('visible');
  }

  overlayBtn.addEventListener('click', async () => {
    setStatus('正在打开智能拆单面板…');
    overlayBtn.disabled = true;
    try {
      const tab = await getActiveTab();
      const res = await sendToTab(tab.id, { type: 'toggle-overlay' });
      if (!res || !res.ok) throw new Error((res && res.error) || '操作失败');
      setStatus(res.mounted ? '智能拆单面板已打开。' : '智能拆单面板已收起。', 'ok');
      window.close();
    } catch (err) {
      setStatus(String(err instanceof Error ? err.message : err), 'error');
    } finally {
      overlayBtn.disabled = false;
    }
  });


  let manualPending = false;
  async function triggerManualOptimize(forceProbe) {
    if (manualPending) return;
    manualPending = true;
    if (smartBtn) smartBtn.disabled = true;
    if (forceBtn) forceBtn.disabled = true;
    try {
      const scope = scopeSelect && scopeSelect.value === 'all' ? 'all' : 'cn';
      const label = scope === 'all' ? '全区全部' : '中国区相关';
      setStatus('正在向页面发送手动实测指令…');
      const tab = await getActiveTab();
      const res = await sendToTab(tab.id, { type: 'optimize-with-scope', scope, forceProbe: !!forceProbe });
      if (!res || !res.ok) throw new Error((res && res.error) || '指令发送失败');
      if (res.accepted === false) {
        setStatus('页面内已有实测正在运行或正在启动，请到面板查看进度或取消。', 'error');
        return;
      }
      setStatus(`已启动${forceProbe ? '强制重测' : '智能匹配'}（${label}）。请到面板查看进度或取消实测；页面内已自动执行并恢复原优惠码。`, 'ok');
    } finally {
      manualPending = false;
      if (smartBtn) smartBtn.disabled = false;
      if (forceBtn) forceBtn.disabled = false;
    }
  }
  if (smartBtn) smartBtn.addEventListener('click', () => { triggerManualOptimize(false).catch((e) => setStatus(String(e.message || e), 'error')); });
  if (forceBtn) forceBtn.addEventListener('click', () => { triggerManualOptimize(true).catch((e) => setStatus(String(e.message || e), 'error')); });

  // 范围同步：popup 打开时回填面板当前范围；改动时同步回面板（只更新下拉，不自动触发实测）
  (async () => {
    try {
      const tab = await getActiveTab();
      const st = await sendToTab(tab.id, { type: 'get-opt-status' });
      if (st && st.ok && (st.scope === 'all' || st.scope === 'cn') && scopeSelect) scopeSelect.value = st.scope;
    } catch {}
  })();
  if (scopeSelect) {
    scopeSelect.addEventListener('change', async () => {
      try {
        const tab = await getActiveTab();
        const res = await sendToTab(tab.id, { type: 'set-opt-scope', scope: scopeSelect.value === 'all' ? 'all' : 'cn' });
        if (res && res.ok === false && res.scope && scopeSelect) {
          scopeSelect.value = res.scope === 'all' ? 'all' : 'cn';
          setStatus(res.error || '实测进行中不可切换范围。', 'error');
        }
      } catch {}
    });
  }

  previewBtn.addEventListener('click', async () => {
    setStatus('正在抓取购物车…');
    previewBtn.disabled = true;
    try {
      const tab = await getActiveTab();
      const res = await sendToTab(tab.id, { type: 'scrape-cart' });
      if (!res || !res.ok) throw new Error((res && res.error) || '抓取失败');
      const missing = res.items.filter((it) => !it.hasPrice).length;
      setStatus(
        missing > 0
          ? `找到 ${res.items.length} 项商品，其中 ${missing} 项未识别到价格。`
          : `找到 ${res.items.length} 项商品，已识别全部价格。`,
        missing > 0 ? 'error' : 'ok'
      );
      renderPreview(res);
      console.info('[cart_maker] 预览抓取结果：', res);
    } catch (err) {
      setStatus(String(err instanceof Error ? err.message : err), 'error');
    } finally {
      previewBtn.disabled = false;
    }
  });

  diagnoseBtn.addEventListener('click', async () => {
    setStatus('正在诊断页面结构…');
    diagnoseBtn.disabled = true;
    try {
      const tab = await getActiveTab();
      const res = await sendToTab(tab.id, { type: 'diagnose-cart' });
      if (!res || !res.ok) throw new Error((res && res.error) || '诊断失败');
      const d = res.diagnosis;
      setStatus(`检测到 ${d.itemCount} 个购物车商品行。详情已输出到控制台。`, d.itemCount > 0 ? 'ok' : 'error');
      console.info('[cart_maker] 页面诊断：', d);
    } catch (err) {
      setStatus(String(err instanceof Error ? err.message : err), 'error');
    } finally {
      diagnoseBtn.disabled = false;
    }
  });
})();
