(() => {
  if (window.__ecpLoaded) return;
  window.__ecpLoaded = true;

  const A_TARGET = 'data-ecp-target';
  const A_ANC = 'data-ecp-anc';
  const A_HIDE = 'data-ecp-hide';
  const ACCENT = '#2563eb';
  const IS_TOP = window === window.top;
  const TOKEN = Math.random().toString(36).slice(2);

  let selecting = false;
  let active = IS_TOP;         // 여러 프레임 중 지금 마우스/키 입력을 처리하는 프레임인지
  let current = null;
  let lastHover = null;        // 마우스가 마지막으로 가리킨 요소
  let downStack = [];          // ↑로 올라간 경로 (↓로 되돌아오기용)
  let ui = null;               // { host, box, label }
  let picked = null;
  let pickedWidth = 0;
  let styleEl = null;
  let savedScroll = null;
  let toastHost = null;

  const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});
  const broadcast = (payload) => send({ type: 'ecp-broadcast', payload: { ...payload, token: TOKEN } });

  // ---------- 프레임 ----------
  const isFrameEl = (el) => el?.tagName === 'IFRAME' || el?.tagName === 'FRAME';

  function allFrameEls(root = document, out = []) {
    for (const el of root.querySelectorAll('*')) {
      if (isFrameEl(el)) out.push(el);
      if (el.shadowRoot) allFrameEls(el.shadowRoot, out);
    }
    return out;
  }

  // getFrameId를 못 쓰는 환경을 위해 하위 프레임이 postMessage로 자기 frameId를 알려줌
  const childWindows = new Map();   // frameId → Window
  let myFrameId = null;

  function announce() {
    if (IS_TOP) return;
    const post = () => { try { window.parent.postMessage({ __ecp: 'hello', frameId: myFrameId }, '*'); } catch {} };
    if (myFrameId != null) return post();
    chrome.runtime.sendMessage({ type: 'ecp-whoami' })
      .then((r) => { if (typeof r?.frameId === 'number') { myFrameId = r.frameId; post(); } })
      .catch(() => {});
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.__ecp === 'hello' && typeof d.frameId === 'number' && e.source) childWindows.set(d.frameId, e.source);
    else if (d.__ecp === 'who' && e.source === window.parent) announce();
  });
  announce();
  allFrameEls().forEach((f) => { try { f.contentWindow?.postMessage({ __ecp: 'who' }, '*'); } catch {} });

  function frameIdOf(el) {
    try {
      const id = chrome.runtime.getFrameId?.(el);
      if (typeof id === 'number' && id >= 0) return id;
    } catch {}
    for (const [id, w] of childWindows) if (el.contentWindow === w) return id;
    return -1;
  }

  const findFrameEl = (frameId) => allFrameEls().find((f) => frameIdOf(f) === frameId) || null;

  // ---------- 선택 UI ----------
  function buildUI() {
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        .box { position: fixed; border: 2px solid ${ACCENT}; background: rgba(37,99,235,.12);
               box-sizing: border-box; transition: all .06s linear; display: none; }
        .label { position: absolute; left: -2px; top: -24px; max-width: 70vw; overflow: hidden;
                 white-space: nowrap; text-overflow: ellipsis; background: ${ACCENT}; color: #fff;
                 font: 12px/22px system-ui, "Malgun Gothic", sans-serif; padding: 0 8px; border-radius: 3px; }
        .label.inside { top: 2px; left: 2px; }
        .hint { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
                background: #0f172a; color: #e2e8f0; border-radius: 6px; padding: 8px 14px;
                font: 13px/1.4 system-ui, "Malgun Gothic", sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.25); }
        .hint b { color: #fff; font-weight: 600; }
      </style>
      <div class="box"><div class="label"></div></div>
      ${IS_TOP ? '<div class="hint"><b>클릭</b> 캡처 &nbsp; <b>↑ ↓</b> 부모/자식 요소 &nbsp; <b>Enter</b> 캡처 &nbsp; <b>Esc</b> 취소</div>' : ''}`;
    document.documentElement.appendChild(host);
    return { host, box: root.querySelector('.box'), label: root.querySelector('.label') };
  }

  function describe(el) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = [...el.classList].slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    return s;
  }

  function highlight(el) {
    current = el;
    if (!ui || !el) return;
    const r = el.getBoundingClientRect();
    Object.assign(ui.box.style, {
      display: 'block',
      left: r.left + 'px', top: r.top + 'px',
      width: Math.max(r.width, 1) + 'px', height: Math.max(r.height, 1) + 'px'
    });
    ui.label.textContent = `${describe(el)}  ${Math.round(r.width)} × ${Math.round(r.height)}`;
    ui.label.classList.toggle('inside', r.top < 26);
  }

  function activate() {
    if (active) return;
    active = true;
    broadcast({ type: 'ecp-deactivate' });
  }

  function deactivate() {
    active = false;
    current = null;
    lastHover = null;
    downStack = [];
    if (ui) ui.box.style.display = 'none';
  }

  function selectable(el) {
    return el && el.nodeType === 1 && el !== document.documentElement && el !== ui?.host;
  }

  function onMove(e) {
    activate();
    const el = e.target;
    if (selectable(el) && el !== lastHover) {
      lastHover = el;
      downStack = [];
      highlight(el);
    }
  }

  function block(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onClick(e) {
    block(e);
    const el = selectable(e.target) ? (current || e.target) : current;
    if (el) pick(el);
  }

  const KEYS = ['Escape', 'Enter', 'ArrowUp', 'ArrowDown'];

  function onKey(e) {
    if (!selecting || !KEYS.includes(e.key)) return;
    block(e);
    if (e.key === 'Escape') { broadcast({ type: 'ecp-stop' }); stopSelecting(); return; }
    // 키보드 포커스는 다른 프레임에 있을 수 있으므로 활성 프레임으로 전달
    if (active) handleKey(e.key);
    else broadcast({ type: 'ecp-key', key: e.key });
  }

  function handleKey(key) {
    if (key === 'Enter') { if (current) pick(current); return; }
    if (key === 'ArrowUp') {
      if (!current) return;
      const p = current.parentElement;
      if (p && p !== document.documentElement) { downStack.push(current); highlight(p); }
      else if (!IS_TOP) send({ type: 'ecp-escalate' });
      return;
    }
    if (key === 'ArrowDown') {
      const back = downStack.pop();
      if (back) { highlight(back); return; }
      if (isFrameEl(current)) {
        const id = frameIdOf(current);
        if (id >= 0) { send({ type: 'ecp-descend', childFrameId: id }); return; }
      }
      const next = current?.firstElementChild;
      if (next) highlight(next);
    }
  }

  function onScroll() { if (current && active) highlight(current); }

  const blocked = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'auxclick'];

  function startSelecting() {
    if (selecting) return;
    selecting = true;
    active = IS_TOP;
    current = null;
    lastHover = null;
    downStack = [];
    ui = buildUI();
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    blocked.forEach((t) => document.addEventListener(t, block, true));
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
  }

  function stopSelecting() {
    if (!selecting) return;
    selecting = false;
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    blocked.forEach((t) => document.removeEventListener(t, block, true));
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    ui?.host.remove();
    ui = null;
  }

  function pick(el) {
    broadcast({ type: 'ecp-stop' });
    stopSelecting();
    picked = el;
    const childFrameId = isFrameEl(el) ? frameIdOf(el) : -1;
    send({ type: 'ecp-capture', childFrameId: childFrameId >= 0 ? childFrameId : null });
  }

  // iframe 요소가 선택된 경우: 이 프레임의 문서 전체를 대상으로
  function pickRoot() {
    stopSelecting();
    picked = document.body || document.documentElement;
    // 화면 대부분을 차지하는 iframe만 있는 문서(GAS 등)라면 한 겹 더 안으로
    const area = window.innerWidth * window.innerHeight;
    const big = allFrameEls().find((f) => {
      const r = f.getBoundingClientRect();
      return r.width * r.height >= area * 0.6;
    });
    const id = big ? frameIdOf(big) : -1;
    return { ok: true, descend: id >= 0 ? id : null };
  }

  // ---------- 출력 준비 ----------
  function isTransparent(color) {
    return !color || color === 'transparent' || /rgba\(.*,\s*0\)$/.test(color);
  }

  function effectiveBackground(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const c = getComputedStyle(n).backgroundColor;
      if (!isTransparent(c)) return c;
    }
    return '#ffffff';
  }

  async function waitImages(root, timeout = 4000) {
    const imgs = [...root.querySelectorAll('img')];
    if (root.tagName === 'IMG') imgs.push(root);
    imgs.forEach((img) => { if (img.loading === 'lazy') img.loading = 'eager'; });
    const waits = imgs.filter((img) => !img.complete).map((img) =>
      new Promise((res) => { img.addEventListener('load', res, { once: true }); img.addEventListener('error', res, { once: true }); }));
    await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, timeout))]);
  }

  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  function unmark() {
    styleEl?.remove();
    styleEl = null;
    for (const a of [A_TARGET, A_ANC, A_HIDE]) {
      document.querySelectorAll(`[${a}]`).forEach((n) => n.removeAttribute(a));
    }
  }

  // 대상 → 조상 경로만 남기고 형제는 숨김
  function isolate(el, targetCss) {
    unmark();
    if (!savedScroll) savedScroll = { x: window.scrollX, y: window.scrollY };

    el.setAttribute(A_TARGET, '');
    for (let node = el; node.parentElement; node = node.parentElement) {
      const parent = node.parentElement;
      parent.setAttribute(A_ANC, '');
      for (const sib of parent.children) {
        if (sib !== node) sib.setAttribute(A_HIDE, '');
      }
    }

    const tableParts = 'table,thead,tbody,tfoot,tr';
    styleEl = document.createElement('style');
    styleEl.textContent = `
      [${A_HIDE}] { display: none !important; }
      [${A_ANC}] {
        position: static !important; margin: 0 !important; padding: 0 !important; border: 0 !important;
        width: auto !important; min-width: 0 !important; max-width: none !important;
        height: auto !important; min-height: 0 !important; max-height: none !important;
        overflow: visible !important; transform: none !important; filter: none !important;
        background: transparent !important; box-shadow: none !important; float: none !important;
        opacity: 1 !important; clip-path: none !important; contain: none !important;
        columns: auto !important; translate: none !important; scale: none !important;
      }
      [${A_ANC}]:not(${tableParts}) { display: block !important; }
      html[${A_ANC}], body[${A_ANC}] { background: #fff !important; }
      ${IS_TOP ? '' : `html[${A_ANC}] { overflow: hidden !important; }`}
      [${A_TARGET}] {
        position: relative !important; inset: auto !important; margin: 0 !important; float: none !important;
        min-width: 0 !important; max-width: none !important;
        transform: none !important; translate: none !important; scale: none !important;
        flex: none !important; opacity: 1 !important; visibility: visible !important;
        ${targetCss}
      }
      [${A_TARGET}], [${A_TARGET}] * { content-visibility: visible !important; }
      [${A_TARGET}] img, [${A_TARGET}] tr, [${A_TARGET}] figure { break-inside: avoid; }
    `;
    document.documentElement.appendChild(styleEl);
    window.scrollTo(0, 0);
  }

  function measureHeight(el) {
    const r = el.getBoundingClientRect();
    return Math.ceil(Math.max(el instanceof HTMLElement ? el.offsetHeight : r.height, r.height));
  }

  // 선택한 요소가 있는 프레임
  async function prepare(settings) {
    const el = picked;
    if (!el || !el.isConnected) throw new Error('선택한 요소가 페이지에서 사라졌습니다. 다시 선택하세요.');
    hideToast();

    const cs = getComputedStyle(el);
    const isHtml = el instanceof HTMLElement;
    const rect = el.getBoundingClientRect();
    const width = Math.ceil(isHtml ? el.offsetWidth : rect.width) || Math.ceil(rect.width);
    const fixedHeight = Math.ceil(isHtml ? el.offsetHeight : rect.height);
    const scrollable = isHtml && el.scrollHeight > el.clientHeight + 1 &&
      /(auto|scroll|hidden)/.test(cs.overflowY);
    const expand = settings.expandScroll && (scrollable || el === document.body);
    const bg = effectiveBackground(el);
    const needBg = isTransparent(cs.backgroundColor);

    isolate(el, `
      box-sizing: border-box !important; width: ${width}px !important;
      ${expand
        ? `height: auto !important; max-height: none !important; min-height: ${fixedHeight}px !important; overflow: visible !important;`
        : `height: ${fixedHeight}px !important; max-height: none !important; min-height: 0 !important;`}
      ${needBg ? `background-color: ${bg} !important;` : ''}
      ${cs.display === 'block' ? 'display: flow-root !important;' : ''}
    `);

    await waitImages(el);
    await nextFrame();

    const height = measureHeight(el);
    if (!width || !height) throw new Error('선택한 요소의 크기가 0입니다. 다른 요소를 선택하세요.');
    pickedWidth = width;
    return { ok: true, width, height, label: describe(el) };
  }

  // 선택한 요소를 품고 있는 바깥 프레임: iframe 요소를 안쪽 내용 크기로 늘림
  async function prepareFrame({ childFrameId, width, height }) {
    hideToast();
    const el = findFrameEl(childFrameId);
    if (!el) throw new Error('캡처할 프레임을 페이지에서 찾지 못했습니다.');
    isolate(el, `
      box-sizing: content-box !important; display: block !important;
      width: ${width}px !important; height: ${height}px !important;
      min-height: 0 !important; max-height: none !important;
      border: 0 !important; padding: 0 !important;
    `);
    await nextFrame();
    const r = el.getBoundingClientRect();
    return { ok: true, width: Math.ceil(r.width) || width, height: Math.ceil(r.height) || height };
  }

  async function measure() {
    if (!picked?.isConnected) return { ok: false };
    await nextFrame();
    return { ok: true, width: pickedWidth, height: measureHeight(picked) };
  }

  function cleanup() {
    stopSelecting();
    unmark();
    if (savedScroll) window.scrollTo(savedScroll.x, savedScroll.y);
    savedScroll = null;
    picked = null;
  }

  // ---------- 알림 ----------
  function hideToast() { toastHost?.remove(); toastHost = null; }

  function showToast(text, kind = 'info', ms = 3500) {
    hideToast();
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'open' });
    const colors = { info: '#0f172a', ok: '#15803d', error: '#b91c1c' };
    root.innerHTML = `<div style="background:${colors[kind] || colors.info};color:#fff;padding:10px 14px;border-radius:6px;
      font:13px/1.45 system-ui,'Malgun Gothic',sans-serif;max-width:360px;box-shadow:0 4px 16px rgba(0,0,0,.25)"></div>`;
    root.firstElementChild.textContent = text;
    document.documentElement.appendChild(host);
    toastHost = host;
    if (ms) setTimeout(() => { if (toastHost === host) hideToast(); }, ms);
  }

  // ---------- 메시지 ----------
  const reply = (promise, sendResponse) => {
    promise.then(sendResponse).catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg.type) {
      case 'ecp-start':
        startSelecting();
        sendResponse({ ok: true });
        break;
      case 'ecp-deactivate':
        if (msg.token !== TOKEN && selecting) deactivate();
        break;
      case 'ecp-key':
        if (selecting && active) handleKey(msg.key);
        break;
      case 'ecp-stop':
        if (msg.token !== TOKEN) stopSelecting();
        break;
      case 'ecp-focus-frame-el': {
        const el = selecting && findFrameEl(msg.childFrameId);
        if (el) { activate(); downStack = []; lastHover = el; highlight(el); }
        break;
      }
      case 'ecp-focus-root':
        if (selecting) {
          activate();
          downStack = [];
          const el = document.body || document.documentElement.firstElementChild;
          lastHover = el;
          highlight(el);
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false });
        }
        break;
      case 'ecp-pick-root':
        sendResponse(pickRoot());
        break;
      case 'ecp-prepare':
        return reply(prepare(msg.settings), sendResponse);
      case 'ecp-prepare-frame':
        return reply(prepareFrame(msg), sendResponse);
      case 'ecp-measure':
        return reply(measure(), sendResponse);
      case 'ecp-cleanup':
        cleanup();
        sendResponse({ ok: true });
        break;
      case 'ecp-toast':
        showToast(msg.text, msg.kind, msg.ms ?? (msg.kind === 'error' ? 7000 : 3500));
        break;
    }
  });
})();
