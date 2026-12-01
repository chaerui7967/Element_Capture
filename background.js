importScripts('settings.js');

const MM_PER_IN = 25.4;
const PX_PER_IN = 96;                 // CSS px 기준
const A4_IN = { w: 210 / MM_PER_IN, h: 297 / MM_PER_IN };
const MAX_PAGE_IN = 200;              // PDF 한 페이지 최대 크기(14400pt) 근처로 제한
const MAX_FRAME_DEPTH = 10;
const busyTabs = new Set();

async function getSettings() {
  return chrome.storage.sync.get(ECP_DEFAULTS);
}

function sendToFrame(tabId, frameId, msg) {
  return chrome.tabs.sendMessage(tabId, msg, { frameId });
}

async function getFrames(tabId) {
  return (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) || [];
}

// 모든 프레임에 content.js 주입. 주입이 막힌 하위 프레임(about:blank, data: 등)은 건너뜀
async function startSelection(tabId) {
  const frames = await getFrames(tabId);
  const ids = frames.length ? frames.map((f) => f.frameId) : [0];
  const results = await Promise.allSettled(ids.map((frameId) =>
    chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['content.js'] })));
  const top = results[ids.indexOf(0)];
  if (!top || top.status !== 'fulfilled') throw top?.reason || new Error('이 페이지에는 주입할 수 없습니다.');
  const injected = ids.filter((_, i) => results[i].status === 'fulfilled');
  await Promise.allSettled(injected.map((frameId) => sendToFrame(tabId, frameId, { type: 'ecp-start' })));

  // 권한이 없어 웹페이지 iframe 안쪽에 못 들어간 경우 안내 (iframe 요소 자체는 여전히 캡처 가능)
  const blocked = frames.some((f, i) => results[i].status !== 'fulfilled' && /^https?:/.test(f.url));
  if (blocked && !(await chrome.permissions.contains({ origins: ['<all_urls>'] }))) {
    toast(tabId, '다른 사이트 iframe 안쪽 요소를 고르려면 팝업에서 "다른 사이트 iframe 안쪽도 선택"을 켜세요.', 'info', 6000);
  }
}

// 선택한 프레임에서 최상위 프레임까지의 경로 (안쪽 → 바깥쪽)
async function frameChain(tabId, frameId) {
  const frames = await getFrames(tabId);
  const parentOf = new Map(frames.map((f) => [f.frameId, f.parentFrameId]));
  const chain = [frameId];
  for (let id = frameId; id !== 0;) {
    if (!parentOf.has(id) || chain.length > MAX_FRAME_DEPTH) throw new Error('프레임 구조를 읽지 못했습니다.');
    id = parentOf.get(id);
    chain.push(id);
  }
  return chain;
}

// iframe 요소를 고른 경우 그 안쪽 문서 전체를 대상으로 삼음 (화면을 꽉 채운 iframe이 또 있으면 계속 내려감)
async function resolvePick(tabId, frameId, childFrameId) {
  for (let i = 0; childFrameId != null && i < MAX_FRAME_DEPTH; i++) {
    const res = await sendToFrame(tabId, childFrameId, { type: 'ecp-pick-root' }).catch(() => null);
    if (!res?.ok) break;            // 안쪽에 스크립트가 없으면 iframe 요소 자체를 캡처
    frameId = childFrameId;
    childFrameId = res.descend ?? null;
  }
  return frameId;
}

// 안쪽 프레임의 크기를 바깥 프레임의 iframe 요소에 차례로 적용
async function liftThroughFrames(tabId, chain, size, s) {
  let outer = size;
  for (let pass = 0; pass < 3; pass++) {
    outer = size;
    for (let i = 1; i < chain.length; i++) {
      const res = await sendToFrame(tabId, chain[i], {
        type: 'ecp-prepare-frame', childFrameId: chain[i - 1], width: outer.width, height: outer.height,
        screenMedia: !!s.screenMedia, marginMm: s.marginMm
      });
      if (!res?.ok) throw new Error(res?.error || '바깥 프레임을 준비하지 못했습니다.');
      outer = res;
    }
    if (chain.length === 1) break;
    // iframe 크기가 바뀌면 안쪽 내용(vh 단위 등)이 다시 배치될 수 있으므로 재측정
    const m = await sendToFrame(tabId, chain[0], { type: 'ecp-measure' }).catch(() => null);
    if (!m?.ok || (Math.abs(m.width - size.width) <= 1 && Math.abs(m.height - size.height) <= 1)) break;
    size = m;
  }
  return outer;
}

function dbg(target, method, params = {}) {
  return chrome.debugger.sendCommand(target, method, params);
}

// 다른 사이트의 iframe(별도 프로세스)에도 화면용 미디어 적용 (가능한 경우에만)
async function emulateScreenInSubframes(tabId) {
  const pending = [];
  const onEvent = (source, method, params) => {
    if (source.tabId !== tabId || method !== 'Target.attachedToTarget') return;
    const session = { tabId, sessionId: params.sessionId };
    pending.push(dbg(session, 'Emulation.setEmulatedMedia', { media: 'screen' }).catch(() => {}));
    pending.push(dbg(session, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {}));
  };
  chrome.debugger.onEvent.addListener(onEvent);
  try {
    await dbg({ tabId }, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    await new Promise((r) => setTimeout(r, 200));
    await Promise.all(pending);
  } catch {
    // 지원하지 않는 크롬 버전이면 무시
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
  }
}

function buildPrintParams(s, { width, height }) {
  const m = Math.max(0, Number(s.marginMm) || 0) / MM_PER_IN;
  const base = {
    printBackground: !!s.printBackground,
    preferCSSPageSize: false,
    displayHeaderFooter: false,
    marginTop: m, marginBottom: m, marginLeft: m, marginRight: m,
    transferMode: 'ReturnAsBase64'
  };

  if (s.mode === 'a4') {
    const landscape = s.orientation === 'landscape';
    const pw = landscape ? A4_IN.h : A4_IN.w;
    const ph = landscape ? A4_IN.w : A4_IN.h;
    const printablePx = (pw - 2 * m) * PX_PER_IN;
    let scale = s.fitWidth ? Math.min(1, printablePx / (width + 1)) : 1;
    if (scale < 0.1) throw new Error('요소 폭이 너무 넓어 A4에 맞출 수 없습니다. 가로 방향이나 한 장 모드를 사용하세요.');
    return {
      params: { ...base, paperWidth: pw, paperHeight: ph, scale },
      note: scale < 1 ? `용지 폭에 맞춰 ${Math.round(scale * 100)}%로 축소` : ''
    };
  }

  // 한 장짜리: 용지 크기를 요소 크기에 맞춤
  const wIn = (width + 1) / PX_PER_IN;
  const hIn = (height + 2) / PX_PER_IN;
  const maxContent = MAX_PAGE_IN - 2 * m;
  const scale = Math.min(1, maxContent / hIn, maxContent / wIn);
  if (scale < 0.1) throw new Error('요소가 너무 길어 한 장에 담을 수 없습니다. A4 분할 모드를 사용하세요.');
  return {
    params: {
      ...base,
      paperWidth: wIn * scale + 2 * m,
      paperHeight: hIn * scale + 2 * m,
      scale,
      pageRanges: '1'               // 반올림 오차로 생기는 빈 두 번째 페이지 방지
    },
    note: scale < 1 ? `한 장 최대 크기 제한으로 ${Math.round(scale * 100)}%로 축소` : ''
  };
}

function makeFilename(title) {
  const clean = (str) => (str || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const name = clean(title).slice(0, 60) || 'capture';
  return `${name}_${stamp}`;
}

// 알림은 항상 최상위 프레임에 표시
function toast(tabId, text, kind, ms) {
  sendToFrame(tabId, 0, { type: 'ecp-toast', text, kind, ms }).catch(() => {});
}

async function capture(tab, pickedFrameId, childFrameId) {
  const tabId = tab.id;
  if (busyTabs.has(tabId)) return;
  busyTabs.add(tabId);
  toast(tabId, 'PDF 만드는 중…', 'info', 0);

  const target = { tabId };
  const s = await getSettings();
  let attached = false, prepared = false, result;
  const base = makeFilename(tab.title);
  // 문제 진단용 로그 (설정에서 켰을 때만 저장. 글자 내용은 넣지 않음)
  const log = {
    extension: chrome.runtime.getManifest().version,
    browser: navigator.userAgent,
    time: new Date().toISOString(),
    page: (() => { try { const u = new URL(tab.url); return u.origin + u.pathname; } catch { return ''; } })(),
    settings: s
  };

  try {
    const frameId = await resolvePick(tabId, pickedFrameId, childFrameId);
    const chain = await frameChain(tabId, frameId);
    Object.assign(log, { pickedFrameId, childFrameId, frameId, chain });

    await chrome.debugger.attach(target, '1.3');
    attached = true;
    if (s.screenMedia) {
      await dbg(target, 'Emulation.setEmulatedMedia', { media: 'screen' });
      if (chain.length > 1) await emulateScreenInSubframes(tabId);
    }

    prepared = true;
    const info = await sendToFrame(tabId, frameId, { type: 'ecp-prepare', settings: s });
    if (!info || !info.ok) throw new Error(info?.error || '요소를 준비하지 못했습니다.');
    log.element = { label: info.label, width: info.width, height: info.height, layout: info.debug };
    const size = await liftThroughFrames(tabId, chain, info, s);
    log.size = size;

    const { params, note } = buildPrintParams(s, size);
    log.printParams = { ...params, transferMode: undefined };
    const { data } = await dbg(target, 'Page.printToPDF', params);

    await chrome.downloads.download({
      url: 'data:application/pdf;base64,' + data,
      filename: base + '.pdf',
      saveAs: !!s.saveAs,
      conflictAction: 'uniquify'
    });
    result = { text: 'PDF를 저장했습니다' + (note ? ` (${note})` : ''), kind: 'ok' };
  } catch (e) {
    result = { text: 'PDF 저장 실패: ' + (e?.message || String(e)), kind: 'error' };
    log.error = e?.stack || e?.message || String(e);
  } finally {
    // frameId 없이 보내면 탭의 모든 프레임에 전달됨
    if (prepared) await chrome.tabs.sendMessage(tabId, { type: 'ecp-cleanup' }).catch(() => {});
    if (attached) {
      await dbg(target, 'Emulation.setEmulatedMedia', { media: '' }).catch(() => {});
      await chrome.debugger.detach(target).catch(() => {});
    }
    busyTabs.delete(tabId);
  }
  if (s.debugLog) {
    await chrome.downloads.download({
      url: 'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(log, null, 1)),
      filename: base + '.log.json',
      saveAs: false,
      conflictAction: 'uniquify'
    }).catch(() => {});
    result.text += ' · 진단 로그도 저장했습니다';
  }
  toast(tabId, result.text, result.kind);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  switch (msg.type) {
    case 'ecp-start-from-popup':
      startSelection(msg.tabId)
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
      return true;

    case 'ecp-capture':
      if (tabId != null) capture(sender.tab, sender.frameId ?? 0, msg.childFrameId ?? null);
      break;

    case 'ecp-whoami':
      sendResponse({ frameId: sender.frameId });
      break;

    // 선택 중 프레임 간 상태 공유 (활성 프레임 전환, 키 입력 전달, 취소)
    case 'ecp-broadcast':
      if (tabId != null) chrome.tabs.sendMessage(tabId, msg.payload).catch(() => {});
      break;

    // ↑로 프레임 문서 맨 위를 넘어가면 바깥 프레임의 iframe 요소를 선택
    case 'ecp-escalate':
      if (tabId != null && sender.frameId) {
        chrome.webNavigation.getFrame({ tabId, frameId: sender.frameId }).then((f) => {
          if (f && f.parentFrameId >= 0) {
            return sendToFrame(tabId, f.parentFrameId, { type: 'ecp-focus-frame-el', childFrameId: sender.frameId });
          }
        }).catch(() => {});
      }
      break;

    // ↓로 iframe 요소 안쪽 문서로 들어감
    case 'ecp-descend':
      if (tabId != null) {
        sendToFrame(tabId, msg.childFrameId, { type: 'ecp-focus-root' })
          .then((r) => sendResponse({ ok: !!r?.ok }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }
      break;
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'start-selection' && tab?.id != null) {
    startSelection(tab.id).catch(() => {});
  }
});
