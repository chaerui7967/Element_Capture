(() => {
  if (window.__ecpLoaded) return;
  window.__ecpLoaded = true;

  const A_TARGET = 'data-ecp-target';
  const A_ANC = 'data-ecp-anc';
  const A_HIDE = 'data-ecp-hide';
  const A_SY = 'data-ecp-sy';       // 대상 안쪽의 세로 스크롤 영역
  const A_SX = 'data-ecp-sx';       // 대상 안쪽의 가로 스크롤 영역
  const A_GROW = 'data-ecp-grow';   // 스크롤 영역과 대상 사이의 고정 높이 래퍼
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
    for (const a of [A_TARGET, A_ANC, A_HIDE, A_SY, A_SX, A_GROW]) {
      document.querySelectorAll(`[${a}]`).forEach((n) => n.removeAttribute(a));
    }
  }

  // 반응형 미디어 쿼리를 지금 화면 기준 결과로 고정.
  // PDF는 창 폭이 아니라 용지 폭으로 다시 배치되므로, 그대로 두면 다른 레이아웃(칸 폭 등)이 적용됨
  let frozenMedia = null;
  let pageMarginMm = 0;
  const SIZE_QUERY = /(width|height|aspect-ratio|orientation)/;

  function freezeMedia(screenMedia) {
    if (frozenMedia) return;
    frozenMedia = [];
    const freeze = (media) => {
      const text = media.mediaText;
      if (!text || !SIZE_QUERY.test(text)) return;
      if (!screenMedia && /print/.test(text)) return;
      const matches = window.matchMedia(text).matches;
      frozenMedia.push([media, text]);
      media.mediaText = matches ? 'all' : 'not all';
    };
    const walk = (rules) => {
      for (const r of rules) {
        if (r instanceof CSSMediaRule) freeze(r.media);
        if (r.cssRules) walk(r.cssRules);
      }
    };
    for (const sheet of document.styleSheets) {
      try { if (sheet.media) freeze(sheet.media); } catch {}
      try { walk(sheet.cssRules); } catch {}   // 다른 출처 스타일시트는 읽을 수 없음
    }
  }

  function unfreezeMedia() {
    for (const [media, text] of frozenMedia || []) {
      try { media.mediaText = text; } catch {}
    }
    frozenMedia = null;
  }

  // 대상 → 조상 경로만 남기고 형제는 숨김
  function isolate(el, targetCss, inner = null) {
    unmark();
    if (!savedScroll) savedScroll = { x: window.scrollX, y: window.scrollY };

    el.setAttribute(A_TARGET, '');
    if (inner) {
      inner.ys.forEach((n) => n.setAttribute(A_SY, ''));
      inner.xs.forEach((n) => n.setAttribute(A_SX, ''));
      inner.grow.forEach((n) => n.setAttribute(A_GROW, ''));
    }
    for (let node = el; node.parentElement; node = node.parentElement) {
      const parent = node.parentElement;
      parent.setAttribute(A_ANC, '');
      for (const sib of parent.children) {
        if (sib !== node) sib.setAttribute(A_HIDE, '');
      }
    }

    const tableParts = 'table,thead,tbody,tfoot,tr';
    // 사이트의 !important 규칙(예: Vuetify `.overflow-auto`)보다 우선하도록
    // 아무것도 안 걸리는 id 선택자를 붙여 우선순위를 높임
    const B = ':not(#__ecp_none__):not(#__ecp_none2__)';
    styleEl = document.createElement('style');
    // 사이트의 @page 여백(인쇄 버튼용 CSS 등)이 확장 프로그램 여백 설정을 덮어쓰지 않도록
    const pm = `margin: ${pageMarginMm}mm !important;`;
    styleEl.textContent = `
      @page { ${pm} }
      @page :first { ${pm} }
      @page :left { ${pm} }
      @page :right { ${pm} }
      [${A_HIDE}]${B} { display: none !important; }
      [${A_ANC}]${B} {
        position: static !important; margin: 0 !important; padding: 0 !important; border: 0 !important;
        width: auto !important; min-width: 0 !important; max-width: none !important;
        height: auto !important; min-height: 0 !important; max-height: none !important;
        overflow: visible !important; transform: none !important; filter: none !important;
        background: transparent !important; box-shadow: none !important; float: none !important;
        opacity: 1 !important; clip-path: none !important; contain: none !important;
        columns: auto !important; translate: none !important; scale: none !important;
      }
      [${A_ANC}]:not(${tableParts})${B} { display: block !important; }
      html[${A_ANC}]${B}, body[${A_ANC}]${B} { background: #fff !important; }
      ${IS_TOP ? '' : `html[${A_ANC}]${B} { overflow: hidden !important; }`}
      [${A_TARGET}]${B} {
        position: relative !important; inset: auto !important; margin: 0 !important; float: none !important;
        min-width: 0 !important; max-width: none !important;
        transform: none !important; translate: none !important; scale: none !important;
        flex: none !important; opacity: 1 !important; visibility: visible !important;
        ${targetCss}
      }
      [${A_SY}]${B}, [${A_GROW}]${B} {
        height: auto !important; max-height: none !important; overflow: visible !important;
        flex-basis: auto !important; flex-shrink: 0 !important;
      }
      [${A_SX}]${B} { overflow: visible !important; max-width: none !important; }
      [${A_TARGET}], [${A_TARGET}] * { content-visibility: visible !important; }
      [${A_TARGET}] img, [${A_TARGET}] tr, [${A_TARGET}] figure { break-inside: avoid; }
    `;
    document.documentElement.appendChild(styleEl);
    window.scrollTo(0, 0);
  }

  let pickedExpand = false;

  function measureHeight(el, expanded = false) {
    const r = el.getBoundingClientRect();
    return Math.ceil(Math.max(el instanceof HTMLElement ? el.offsetHeight : r.height, r.height,
      expanded ? el.scrollHeight || 0 : 0));
  }

  // 대상 안쪽에서 스스로 스크롤되는 영역(세로·가로)과, 그 영역을 가두는 고정 높이 래퍼를 찾음
  function findInnerScrollers(el) {
    const ys = [], xs = [], grow = new Set();
    const scrolls = (v) => v === 'auto' || v === 'scroll' || v === 'overlay';
    for (const n of el.querySelectorAll('*')) {
      if (!(n instanceof HTMLElement) || !n.offsetParent && getComputedStyle(n).position !== 'fixed') continue;
      if (n.scrollHeight <= n.clientHeight + 1 && n.scrollWidth <= n.clientWidth + 1) continue;
      const cs = getComputedStyle(n);
      const y = scrolls(cs.overflowY) && n.scrollHeight > n.clientHeight + 1;
      const x = scrolls(cs.overflowX) && n.scrollWidth > n.clientWidth + 1;
      if (y) {
        ys.push(n);
        for (let p = n.parentElement; p && p !== el; p = p.parentElement) grow.add(p);
      }
      if (x) xs.push(n);
    }
    return { ys, xs, grow: [...grow] };
  }

  // 펼친 뒤 실제로 내용이 차지하는 오른쪽 끝 (가로로 넘친 표 등)
  function contentWidth(el) {
    const left = el.getBoundingClientRect().left;
    let right = el.scrollWidth || 0;
    for (const n of el.querySelectorAll('[' + A_SX + '], [' + A_SX + '] *')) {
      const r = n.getBoundingClientRect();
      if (r.width) right = Math.max(right, r.right - left);
    }
    return Math.ceil(right);
  }

  // 선택한 요소가 있는 프레임
  async function prepare(settings) {
    const el = picked;
    if (!el || !el.isConnected) throw new Error('선택한 요소가 페이지에서 사라졌습니다. 다시 선택하세요.');
    hideToast();
    pageMarginMm = Math.max(0, Number(settings.marginMm) || 0);
    freezeMedia(settings.screenMedia);

    const cs = getComputedStyle(el);
    const isHtml = el instanceof HTMLElement;
    const rect = el.getBoundingClientRect();
    const baseWidth = Math.ceil(isHtml ? el.offsetWidth : rect.width) || Math.ceil(rect.width);
    const fixedHeight = Math.ceil(isHtml ? el.offsetHeight : rect.height);
    const scrollable = isHtml && el.scrollHeight > el.clientHeight + 1 &&
      /(auto|scroll|hidden)/.test(cs.overflowY);
    const inner = settings.expandScroll && isHtml ? findInnerScrollers(el) : null;
    const hasInner = !!inner && (inner.ys.length > 0 || inner.xs.length > 0);
    const expand = settings.expandScroll && (scrollable || el === document.body || hasInner);
    const bg = effectiveBackground(el);
    const needBg = isTransparent(cs.backgroundColor);

    const targetCss = (w) => `
      box-sizing: border-box !important; width: ${w}px !important;
      ${expand
        ? `height: auto !important; max-height: none !important; min-height: ${hasInner ? 0 : fixedHeight}px !important; overflow: visible !important;`
        : `height: ${fixedHeight}px !important; max-height: none !important; min-height: 0 !important;`}
      ${needBg ? `background-color: ${bg} !important;` : ''}
      ${cs.display === 'block' ? 'display: flow-root !important;' : ''}
    `;

    let width = baseWidth;
    isolate(el, targetCss(width), inner);
    await waitImages(el);
    await nextFrame();

    // 가로 스크롤을 펼쳐 내용이 오른쪽으로 넘치면 그만큼 폭을 넓혀 다시 배치
    if (inner?.xs.length) {
      const need = contentWidth(el);
      if (need > width + 1) {
        width = need;
        isolate(el, targetCss(width), inner);
        await nextFrame();
      }
    }

    const height = measureHeight(el, expand);
    if (!width || !height) throw new Error('선택한 요소의 크기가 0입니다. 다른 요소를 선택하세요.');
    pickedWidth = width;
    pickedExpand = expand;
    const debug = settings.debugLog ? debugDump(el, { width, height, baseWidth, fixedHeight, expand, hasInner }) : undefined;
    return { ok: true, width, height, label: describe(el), debug };
  }

  // 문제 진단용: 격리 직후의 레이아웃 정보 (요소 이름·크기·CSS만, 글자 내용은 넣지 않음)
  function debugDump(el, extra) {
    try {
      const name = (n) => n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') +
        (n.classList.length ? '.' + [...n.classList].slice(0, 4).join('.') : '');
      const box = (n) => { const r = n.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); };
      const P = ['display', 'position', 'width', 'height', 'min-height', 'zoom', 'transform', 'align-items', 'justify-content', 'margin', 'padding', 'overflow-x', 'overflow-y'];
      const css = (n, pseudo) => { const cs = getComputedStyle(n, pseudo); const o = {}; for (const p of P) o[p] = cs.getPropertyValue(p); return o; };
      const tr = el.getBoundingClientRect();
      const anc = [];
      for (let n = el.parentElement; n; n = n.parentElement) {
        const b = css(n, '::before'), a = css(n, '::after');
        anc.push({ el: name(n), box: box(n), scroll: [n.scrollWidth, n.scrollHeight], css: css(n),
          before: b.display !== 'none' && getComputedStyle(n, '::before').content !== 'none' ? b : undefined,
          after: a.display !== 'none' && getComputedStyle(n, '::after').content !== 'none' ? a : undefined });
      }
      // 화면에 보이는데 대상 바깥으로 삐져나간 요소
      const out = [];
      for (const n of document.querySelectorAll('body *')) {
        if (n.closest('[' + A_HIDE + ']')) continue;
        const r = n.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (r.right > tr.right + 2 || r.bottom > tr.bottom + 2 || r.left < tr.left - 2 || r.top < tr.top - 2) {
          out.push({ el: name(n), box: box(n), pos: getComputedStyle(n).position, w: getComputedStyle(n).width });
          if (out.length >= 25) break;
        }
      }
      // 사이트의 @page 규칙 (용지 여백·크기에 영향)
      const pageRules = [];
      const walk = (rules) => {
        for (const r of rules) {
          if (r instanceof CSSPageRule) pageRules.push(r.cssText.slice(0, 300));
          else if (r.cssRules) walk(r.cssRules);
        }
      };
      for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch {} }
      return { extra, viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
        frozenMedia: frozenMedia ? frozenMedia.length : null, sheets: document.styleSheets.length, pageRules,
        target: { el: name(el), box: box(el), scroll: [el.scrollWidth, el.scrollHeight], css: css(el) },
        children: [...el.children].slice(0, 20).map((c) => ({ el: name(c), box: box(c), css: css(c) })),
        ancestors: anc, outside: out };
    } catch (e) { return { error: String(e) }; }
  }

  // 선택한 요소를 품고 있는 바깥 프레임: iframe 요소를 안쪽 내용 크기로 늘림
  async function prepareFrame({ childFrameId, width, height, screenMedia = true, marginMm = 0 }) {
    hideToast();
    pageMarginMm = Math.max(0, Number(marginMm) || 0);
    freezeMedia(screenMedia);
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
    return { ok: true, width: pickedWidth, height: measureHeight(picked, pickedExpand) };
  }

  function cleanup() {
    stopSelecting();
    unmark();
    unfreezeMedia();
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
