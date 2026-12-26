/* PocketDeck phone client — full-screen trackpad, dictation bridge. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'pocketdeck.token';
  const SETTINGS_KEY = 'pocketdeck.settings';

  // ------------------------------------------------------------ pairing token
  const url = new URL(location.href);
  const urlToken = url.searchParams.get('t');
  if (urlToken) {
    localStorage.setItem(TOKEN_KEY, urlToken);
    url.searchParams.delete('t');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  const token = localStorage.getItem(TOKEN_KEY) || '';

  // Track the visual viewport so the input panel stays above the iOS keyboard.
  const vv = window.visualViewport;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const isStandalone = navigator.standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  document.documentElement.classList.toggle('ios-browser', isIOS && !isStandalone);

  function syncViewport() {
    const root = document.documentElement;
    if (!vv) {
      root.style.setProperty('--kb-offset', '0px');
      return;
    }
    // Distance from the layout viewport bottom to the keyboard's top edge.
    const kbOffset = Math.max(0, window.innerHeight - (vv.offsetTop + vv.height));
    root.style.setProperty('--kb-offset', `${Math.round(kbOffset)}px`);
    root.style.setProperty('--vv-height', `${Math.round(vv.height)}px`);
    document.body.classList.toggle('keyboard-open', kbOffset > 60);
  }
  if (vv) {
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
  }
  window.addEventListener('resize', syncViewport);
  syncViewport();

  // ---------------------------------------------------------------- settings
  const DEFAULTS = {
    touchSens: 1.7,
    scrollSens: 1.0,
    scrollInvert: false,
    enterAfterSend: true,
  };
  const settings = { ...DEFAULTS };
  try {
    Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
  } catch (_) {}
  const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

  // ------------------------------------------------------------- WebSocket
  let ws = null;
  let wsReady = false;
  let retryMs = 400;
  let failCount = 0;
  let reconnectTimer = 0;
  let lastPong = 0;
  let probeSeq = 0;

  function setConnected(on) {
    wsReady = on;
    $('status-dot').classList.toggle('on', on);
    $('conn-label').textContent = on ? '已连接' : '未连接';
  }

  function showPairWarning() {
    $('pair-warning').classList.remove('hidden');
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    const delay = retryMs;
    retryMs = Math.min(retryMs * 1.6, 4000);
    reconnectTimer = setTimeout(() => connect(), delay);
  }

  function connect(force = false) {
    if (!token) {
      showPairWarning();
      $('conn-label').textContent = '未配对';
      return;
    }
    if (!force && ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    if (ws) {
      const old = ws;
      ws = null;
      old.onopen = old.onclose = old.onerror = old.onmessage = null;
      try { old.close(); } catch (_) {}
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const sock = new WebSocket(`${proto}://${location.host}/ws?t=${encodeURIComponent(token)}`);
    ws = sock;
    sock.onopen = () => {
      if (sock !== ws) { try { sock.close(); } catch (_) {} return; }
      retryMs = 400;
      failCount = 0;
      lastPong = Date.now();
      setConnected(true);
      $('pair-warning').classList.add('hidden');
      send({ type: 'ping', t: Date.now() });
    };
    sock.onclose = () => {
      if (sock !== ws) return;
      ws = null;
      setConnected(false);
      failCount += 1;
      if (failCount >= 4) showPairWarning();
      scheduleReconnect();
    };
    sock.onerror = () => {
      if (sock === ws) {
        try { sock.close(); } catch (_) {}
      }
    };
    sock.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'pong') lastPong = Date.now();
      } catch (_) {}
    };
  }

  // iOS suspends backgrounded pages and can leave a dead WebSocket behind.
  // When the PWA returns to the foreground, probe the socket and reconnect.
  function ensureConnected() {
    if (!token) return;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      connect(true);
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    const seq = ++probeSeq;
    const before = lastPong;
    send({ type: 'ping', t: Date.now() });
    setTimeout(() => {
      if (seq !== probeSeq) return;
      if (!ws || ws.readyState !== WebSocket.OPEN || lastPong <= before) {
        connect(true);
      }
    }, 1800);
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  // --------------------------------------------------- per-frame delta batch
  let moveX = 0, moveY = 0;
  let scrollAccX = 0, scrollAccY = 0;
  const momentum = { x: 0, y: 0, active: false };

  function queueMove(dx, dy) {
    moveX += dx;
    moveY += dy;
  }

  function stopMomentum() {
    momentum.active = false;
    momentum.x = 0;
    momentum.y = 0;
  }

  function frame() {
    if (moveX || moveY) {
      const ix = Math.round(moveX);
      const iy = Math.round(moveY);
      if (ix || iy) {
        send({ type: 'move', dx: ix, dy: iy });
        moveX -= ix;
        moveY -= iy;
      }
    }
    if (momentum.active) {
      scrollAccX += momentum.x;
      scrollAccY += momentum.y;
      momentum.x *= 0.94;
      momentum.y *= 0.94;
      if (Math.hypot(momentum.x, momentum.y) < 0.15) stopMomentum();
    }
    if (Math.abs(scrollAccX) >= 1 || Math.abs(scrollAccY) >= 1) {
      const sx = Math.round(scrollAccX);
      const sy = Math.round(scrollAccY);
      if (sx || sy) {
        send({ type: 'scroll', dx: sx, dy: sy });
        scrollAccX -= sx;
        scrollAccY -= sy;
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ----------------------------------------------------------------- wake lock
  let wakeLock = null;
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && (!wakeLock || wakeLock.released)) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch (_) {}
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      keepAwake();
      ensureConnected();
    }
  });
  window.addEventListener('online', () => ensureConnected());
  window.addEventListener('pageshow', () => ensureConnected());

  // ------------------------------------------------------------------ touchpad
  const pad = $('touchpad');
  const padFlash = $('pad-flash');
  const pointers = new Map();
  let mode = 'idle'; // idle | single | two | multi | done
  let dragActive = false;
  let longPressTimer = 0;
  let longPressFired = false;
  let singleStart = null;
  let singleMoved = 0;
  let tapCount = 1;
  let pendingDrag = false;
  let twoState = null;
  let multiState = null;
  let lastTap = { time: 0, x: 0, y: 0 };

  const buzz = () => { try { navigator.vibrate && navigator.vibrate(8); } catch (_) {} };

  function centroid() {
    let x = 0, y = 0;
    for (const p of pointers.values()) { x += p.x; y += p.y; }
    const n = pointers.size || 1;
    return { x: x / n, y: y / n };
  }

  function spread() {
    if (pointers.size < 2) return 0;
    const arr = [...pointers.values()];
    return Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y);
  }

  function spreadFromCentroid() {
    if (pointers.size < 2) return 0;
    const c = centroid();
    let total = 0;
    for (const p of pointers.values()) total += Math.hypot(p.x - c.x, p.y - c.y);
    return total / pointers.size;
  }

  function blurEditable() {
    const el = document.activeElement;
    if (el && el !== document.body && typeof el.blur === 'function') {
      try { el.blur(); } catch (_) {}
    }
  }

  // iOS Safari treats a 3-finger swipe as system Undo/Redo. Blur any focused
  // text field as soon as a multi-finger touch begins so that gesture has no
  // editable target and the 撤销/重做 banner does not appear over the pad.
  window.addEventListener('touchstart', (e) => {
    if (e.touches.length >= 3) blurEditable();
  }, { capture: true, passive: true });
  document.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
      e.preventDefault();
      blurEditable();
    }
  }, true);

  function flashPad(kind, e) {
    padFlash.style.setProperty('--fx', '50%');
    padFlash.style.setProperty('--fy', '50%');
    padFlash.classList.toggle('on', kind !== 'none');
    setTimeout(() => padFlash.classList.remove('on'), 90);
  }

  function beginDrag() {
    dragActive = true;
    longPressFired = true;
    send({ type: 'down', button: 'left' });
    pad.classList.add('dragging');
    buzz();
  }

  function endDrag() {
    if (!dragActive) return;
    dragActive = false;
    send({ type: 'up', button: 'left' });
    pad.classList.remove('dragging');
  }

  function resetTouch() {
    clearTimeout(longPressTimer);
    mode = 'idle';
    singleStart = null;
    singleMoved = 0;
    twoState = null;
    multiState = null;
    longPressFired = false;
    pendingDrag = false;
  }

  function rightClick(e) {
    if (dragActive) endDrag();
    send({ type: 'click', button: 'right' });
    flashPad('right', e);
    buzz();
  }

  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try { pad.setPointerCapture(e.pointerId); } catch (_) {}
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    keepAwake();
    stopMomentum();
    const now = performance.now();
    send({ type: 'debug', ev: 'down', n: pointers.size });

    if (pointers.size === 1) {
      mode = 'single';
      singleStart = { x: e.clientX, y: e.clientY, time: now };
      singleMoved = 0;
      longPressFired = false;
      // Second quick tap turns into double-click (if lifted) or tap-drag (if moved).
      const isSecondTap =
        now - lastTap.time < 400 &&
        Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 48;
      tapCount = isSecondTap ? 2 : 1;
      pendingDrag = isSecondTap;
      clearTimeout(longPressTimer);
      if (!isSecondTap) {
        longPressTimer = setTimeout(() => {
          if (mode === 'single' && pointers.size === 1 && !longPressFired && !dragActive && singleMoved < 12) {
            longPressFired = true;
            rightClick(e);
          }
        }, 650);
      }
    } else if (pointers.size === 2) {
      clearTimeout(longPressTimer);
      pendingDrag = false;
      endDrag();
      mode = 'two';
      const c = centroid();
      twoState = {
        startTime: now,
        lastX: c.x, lastY: c.y, lastT: now,
        moved: 0, zoomAcc: 0,
        lastSpread: spread(),
        vx: 0, vy: 0,
      };
    } else {
      clearTimeout(longPressTimer);
      pendingDrag = false;
      endDrag();
      blurEditable();
      // Keep an in-progress swipe intact if another finger lands mid-gesture.
      if (!(mode === 'multi' && multiState && (multiState.active || multiState.fired))) {
        mode = 'multi';
        const c = centroid();
        multiState = {
          sx: c.x, sy: c.y, startTime: now, fired: false,
          axis: null, active: false, progress: 0, lastSent: 0,
          pxPerSpace: Math.max(100, Math.min(170, window.innerWidth * 0.32)),
          lastX: c.x, lastY: c.y, lastT: now, vx: 0, vy: 0,
          spread0: spreadFromCentroid(), pinchFired: false, pinchArmed: false,
          pinchDir: null,
        };
      }
    }
  });

  pad.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    e.preventDefault();
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;

    if (mode === 'single' && pointers.size === 1) {
      if (singleStart) {
        const dist = Math.hypot(e.clientX - singleStart.x, e.clientY - singleStart.y);
        singleMoved = Math.max(singleMoved, dist);
      } else {
        singleMoved += Math.hypot(dx, dy);
      }
      if (pendingDrag && !dragActive && singleMoved > 5) {
        // second tap held and moved → drag
        pendingDrag = false;
        beginDrag();
      }
      if (dragActive) {
        queueMove(dx * settings.touchSens * 1.15, dy * settings.touchSens * 1.15);
      } else if (singleMoved > 12) {
        clearTimeout(longPressTimer);
        queueMove(dx * settings.touchSens, dy * settings.touchSens);
      }
      return;
    }

    if (mode === 'two' && pointers.size === 2 && twoState) {
      const c = centroid();
      const now = performance.now();
      const ddx = c.x - twoState.lastX;
      const ddy = c.y - twoState.lastY;
      const dt = Math.max(now - twoState.lastT, 4);
      const moved = Math.hypot(ddx, ddy);
      twoState.moved = Math.max(twoState.moved, 0) + moved;

      const inv = settings.scrollInvert ? -1 : 1;
      const sens = Number(settings.scrollSens) || 1;

      // Pinch: change in finger spread zooms (Cmd + wheel on the Mac).
      const sp = spread();
      const dSpread = sp - twoState.lastSpread;
      twoState.lastSpread = sp;
      if (Math.abs(dSpread) > 0.8 && Math.abs(dSpread) > moved * 0.9) {
        twoState.zoomAcc += dSpread;
        if (Math.abs(twoState.zoomAcc) >= 4) {
          const z = Math.round(twoState.zoomAcc);
          twoState.zoomAcc -= z;
          send({ type: 'zoom', dy: z * (settings.scrollInvert ? -1 : 1) });
        }
      }

      // Scroll: finger movement moves the content in the same direction.
      if (twoState.moved > 6 && moved > 0) {
        const sx = -ddx * sens * inv;
        const sy = -ddy * sens * inv;
        scrollAccX += sx;
        scrollAccY += sy;
        twoState.vx = 0.6 * twoState.vx + 0.4 * (sx / dt);
        twoState.vy = 0.6 * twoState.vy + 0.4 * (sy / dt);
      }
      twoState.lastX = c.x;
      twoState.lastY = c.y;
      twoState.lastT = now;
      return;
    }

    if (mode === 'multi' && pointers.size >= 3 && multiState) {
      const c = centroid();
      const now = performance.now();
      const mx = c.x - multiState.sx;
      const my = c.y - multiState.sy;
      const dist = Math.hypot(mx, my);
      const dt = Math.max(4, Math.min(80, now - multiState.lastT));

      if (multiState.pinchFired) return;

      const sp = spreadFromCentroid();
      const spreadDelta = sp - multiState.spread0;
      const spreadRatio = multiState.spread0 > 0 ? sp / multiState.spread0 : 1;

      // Three-finger pinch inward opens Launchpad; pinch outward closes it.
      // A pinch is fingers changing spread around a fairly stable centroid;
      // a swipe moves the centroid while keeping the spread roughly constant.
      if (!multiState.active && !multiState.fired && multiState.spread0 > 10) {
        if (!multiState.pinchArmed) {
          if (Math.abs(spreadDelta) >= 6 && Math.abs(spreadDelta) >= dist * 0.75) {
            multiState.pinchArmed = true;
            multiState.pinchDir = spreadDelta < 0 ? 'in' : 'out';
          }
        }
        if (multiState.pinchArmed) {
          const fired = multiState.pinchDir === 'in'
            ? (spreadDelta <= -16 || spreadRatio <= 0.80)
            : (spreadDelta >= 16 || spreadRatio >= 1.20);
          if (fired) {
            multiState.pinchFired = true;
            send({ type: 'gesture', name: 'pinch', dir: multiState.pinchDir });
            flashPad('left', e);
            buzz();
          }
          // Hold off horizontal/vertical swipe while fingers are pinching.
          multiState.lastX = c.x;
          multiState.lastY = c.y;
          multiState.lastT = now;
          return;
        }
      }

      // Require a deliberate centroid movement before starting a Dock swipe,
      // so slight finger drift during a pinch never triggers space switching.
      if (multiState.axis === null && dist > 22) {
        const spreadChanging = Math.abs(spreadDelta) >= Math.max(8, dist * 0.5);
        if (spreadChanging) {
          // Let pinch arbitration decide instead of committing to a swipe.
          multiState.lastX = c.x;
          multiState.lastY = c.y;
          multiState.lastT = now;
          return;
        }
        if (Math.abs(mx) >= Math.abs(my)) {
          // Horizontal: drive macOS Dock swipe continuously so the desktop
          // slides with the fingers and snaps back / completes on release.
          multiState.axis = 'x';
          multiState.active = true;
          multiState.progress = mx / multiState.pxPerSpace;
          multiState.lastSent = multiState.progress;
          send({
            type: 'gesture', name: 'swipe', phase: 'begin', axis: 'x',
            dir: mx > 0 ? 'right' : 'left', progress: multiState.progress,
          });
          flashPad('left', e);
          buzz();
        } else {
          multiState.axis = 'y';
        }
      }

      if (multiState.axis === 'y') {
        if (!multiState.fired && Math.hypot(mx, my) > 40) {
          const dir = my > 0 ? 'down' : 'up';
          send({ type: 'gesture', name: 'swipe', dir });
          multiState.fired = true;
          flashPad('left', e);
          buzz();
        }
      } else if (multiState.axis === 'x' && multiState.active) {
        const p = mx / multiState.pxPerSpace;
        const vNow = ((c.x - multiState.lastX) / multiState.pxPerSpace) / (dt / 1000);
        multiState.vx = multiState.vx * 0.6 + vNow * 0.4;
        multiState.progress = p;
        if (Math.abs(p - multiState.lastSent) > 0.002) {
          send({
            type: 'gesture', name: 'swipe', phase: 'changed', axis: 'x', progress: p,
          });
          multiState.lastSent = p;
        }
      }
      multiState.lastX = c.x;
      multiState.lastY = c.y;
      multiState.lastT = now;
    }
  });

  function startMomentum(st) {
    const vx = Math.max(-60, Math.min(60, st.vx * 16));
    const vy = Math.max(-60, Math.min(60, st.vy * 16));
    if (Math.hypot(vx, vy) < 0.5) return;
    momentum.x = vx;
    momentum.y = vy;
    momentum.active = true;
  }

  function onPointerEnd(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    const now = performance.now();
    const cancelled = e.type === 'pointercancel';

    if (mode === 'done') {
      if (pointers.size === 0) resetTouch();
      return;
    }

    if (mode === 'multi') {
      if (multiState && multiState.active) {
        const stale = now - multiState.lastT > 120;
        const vel = stale ? 0 : multiState.vx;
        send({
          type: 'gesture', name: 'swipe',
          phase: cancelled ? 'cancel' : 'end', axis: 'x',
          progress: multiState.progress, vel,
        });
        multiState.active = false;
      }
      if (pointers.size === 0) {
        resetTouch();
      } else {
        // The centroid changes when any finger lifts; finish this gesture so
        // remaining fingers cannot turn into scroll/right-click or jump the swipe.
        mode = 'done';
        multiState = null;
      }
      return;
    }

    send({
      type: 'debug', ev: cancelled ? 'cancel' : 'up', n: pointers.size, mode,
      moved: Math.round(singleMoved), held: singleStart ? Math.round(now - singleStart.time) : 0,
      lp: longPressFired, tap: tapCount,
    });

    if (mode === 'two') {
      if (pointers.size > 0) return; // wait for all fingers to lift
      if (twoState && !cancelled) startMomentum(twoState);
      resetTouch();
      return;
    }

    if (mode === 'single') {
      clearTimeout(longPressTimer);
      if (cancelled) {
        if (dragActive) endDrag();
        resetTouch();
        return;
      }
      if (dragActive) {
        endDrag();
        lastTap = { time: 0, x: 0, y: 0 };
      } else if (!longPressFired && singleStart && singleMoved < 18) {
        if (pendingDrag && tapCount === 2) {
          // second tap lifted without moving → double click
          send({ type: 'click', button: 'left', count: 2 });
          lastTap = { time: 0, x: 0, y: 0 };
          flashPad('left', e);
          buzz();
        } else if (tapCount === 1) {
          send({ type: 'click', button: 'left' });
          lastTap = { time: now, x: e.clientX, y: e.clientY };
          flashPad('left', e);
          buzz();
        }
      }
      resetTouch();
      return;
    }
  }

  pad.addEventListener('pointerup', onPointerEnd);
  pad.addEventListener('pointercancel', onPointerEnd);
  pad.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---------------------------------------------------------------- voice I/O
  const draft = $('draft');
  const inputPanel = $('input-panel');

  function openInputPanel() {
    inputPanel.classList.remove('hidden');
    keepAwake();
  }
  function closeInputPanel() {
    stopDictation();
    hideDictateTip();
    draft.blur();
    document.body.classList.remove('typing');
    inputPanel.classList.add('hidden');
  }
  $('btn-input').addEventListener('click', () => {
    if (inputPanel.classList.contains('hidden')) {
      openInputPanel();
      // Focus inside the click gesture so iOS raises the keyboard immediately.
      focusDraft();
    } else closeInputPanel();
  });
  $('btn-close-input').addEventListener('click', closeInputPanel);

  draft.addEventListener('focus', () => {
    openInputPanel();
    document.body.classList.add('typing');
    updateSendLabel();
  });
  draft.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== draft) document.body.classList.remove('typing');
    }, 150);
  });

  // Keep the textarea focused (and the iOS keyboard up) when tapping buttons.
  for (const el of document.querySelectorAll('button')) {
    el.addEventListener('mousedown', (e) => e.preventDefault());
  }

  function focusDraft() {
    document.body.classList.add('typing');
    try { draft.focus({ preventScroll: true }); } catch (_) { draft.focus(); }
  }

  function flashEl(el) {
    el.classList.remove('flash-anim');
    void el.offsetWidth;
    el.classList.add('flash-anim');
  }

  function updateSendLabel() {
    $('btn-send').textContent = settings.enterAfterSend ? '发送 ⏎' : '发送';
  }

  // ---------------------------------------------------------------- dictation
  const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
  const dictateBtn = $('btn-dictate');
  const dictateTip = $('dictate-tip');
  let recognition = null;
  let dictateBase = '';
  let tipTimer = 0;
  let dictateTimer = 0;

  function clearDictateTimer() {
    clearTimeout(dictateTimer);
    dictateTimer = 0;
  }

  function armDictateTimer(rec, ms = 12000) {
    clearDictateTimer();
    // iOS 27 WebKit bug: later recognition sessions start but never receive audio.
    dictateTimer = setTimeout(() => {
      if (recognition !== rec) return;
      stopDictation();
      showDictateTip('这次没有收到语音（iOS 27 网页听写第二次可能失效）。请点键盘上的 🎤 听写，效果一样', 8000);
    }, ms);
  }

  function hideDictateTip() {
    clearTimeout(tipTimer);
    dictateTip.classList.add('hidden');
  }

  function showDictateTip(msg, timeout = 5000) {
    clearTimeout(tipTimer);
    dictateTip.textContent = msg;
    dictateTip.classList.remove('hidden');
    if (timeout) tipTimer = setTimeout(hideDictateTip, timeout);
  }

  function setDictating(on) {
    dictateBtn.textContent = on ? '⏹ 停止听写' : '🎤 听写';
    dictateBtn.classList.toggle('listening', on);
    dictateBtn.classList.toggle('primary', !on);
  }

  function stopDictation() {
    clearDictateTimer();
    const rec = recognition;
    recognition = null;
    if (rec) {
      rec.onresult = rec.onerror = rec.onend = null;
      try { rec.stop(); } catch (_) {}
    }
    setDictating(false);
  }

  function startDictation() {
    focusDraft();
    if (!SpeechRecognitionCtor) {
      showDictateTip('当前浏览器不支持网页听写，请点键盘上的 🎤 开始听写');
      return;
    }
    if (!window.isSecureContext) {
      showDictateTip('需要 HTTPS 才能使用网页听写，请点键盘上的 🎤');
      return;
    }
    stopDictation();
    const rec = new SpeechRecognitionCtor();
    rec.lang = 'zh-CN';
    rec.interimResults = true;
    rec.continuous = true;
    dictateBase = draft.value;
    let finalText = '';

    rec.onstart = () => {
      if (recognition !== rec) return;
      hideDictateTip();
      setDictating(true);
      // Allow time for the iOS microphone permission prompt to be answered.
      armDictateTimer(rec, 30000);
    };
    rec.onaudiostart = () => {
      if (recognition !== rec) return;
      // Now the mic is actually open; wait up to 12s for the user to speak.
      armDictateTimer(rec);
    };
    rec.onspeechstart = () => {
      if (recognition !== rec) return;
      clearDictateTimer();
    };
    rec.onresult = (e) => {
      if (recognition !== rec) return;
      clearDictateTimer();
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const result = e.results[i];
        const transcript = result[0] ? result[0].transcript : '';
        if (result.isFinal) finalText += transcript;
        else interim += transcript;
      }
      const spoken = finalText + interim;
      const sep = dictateBase && spoken && !/\s$/.test(dictateBase) ? ' ' : '';
      draft.value = dictateBase + sep + spoken;
      draft.setSelectionRange(draft.value.length, draft.value.length);
    };
    rec.onerror = (e) => {
      if (recognition !== rec) return;
      const messages = {
        'not-allowed': '麦克风权限被拒绝，请在系统设置里允许 Safari 使用麦克风，或点键盘上的 🎤',
        'service-not-allowed': '系统未开放语音识别服务，请点键盘上的 🎤 听写',
        'audio-capture': '没有检测到麦克风，请检查系统权限',
        'no-speech': '没听到声音，请再试一次，或点键盘上的 🎤 听写',
        'network': '语音识别网络不可用，请点键盘上的 🎤 听写',
      };
      showDictateTip(messages[e.error] || '语音识别不可用，请点键盘上的 🎤 听写', 6000);
    };
    rec.onend = () => {
      if (recognition !== rec) return;
      clearDictateTimer();
      recognition = null;
      setDictating(false);
    };

    recognition = rec;
    try {
      rec.start();
      setDictating(true);
    } catch (_) {
      recognition = null;
      setDictating(false);
      showDictateTip('语音识别启动失败，请点键盘上的 🎤 听写');
    }
  }

  dictateBtn.addEventListener('click', () => {
    if (recognition) stopDictation();
    else startDictation();
  });

  $('btn-send').addEventListener('click', () => {
    stopDictation();
    const text = draft.value.trim();
    if (!text) {
      flashEl(draft);
      focusDraft();
      return;
    }
    send({ type: 'paste', text, enter: settings.enterAfterSend });
    draft.value = '';
    flashEl($('btn-send'));
    focusDraft();
  });

  $('btn-paste-only').addEventListener('click', () => {
    stopDictation();
    const text = draft.value.trim();
    if (!text) {
      focusDraft();
      return;
    }
    send({ type: 'paste', text, enter: false });
    focusDraft();
  });

  $('btn-clear').addEventListener('click', () => {
    stopDictation();
    draft.value = '';
    focusDraft();
  });

  $('btn-hide-kb').addEventListener('click', () => draft.blur());

  for (const el of document.querySelectorAll('[data-key]')) {
    el.addEventListener('click', () => send({ type: 'key', combo: el.dataset.key }));
  }

  // ----------------------------------------------------------------- settings
  const sheet = $('settings-sheet');

  function syncSettingsUI() {
    $('set-touch-sens').value = settings.touchSens;
    $('out-touch-sens').textContent = Number(settings.touchSens).toFixed(1);
    $('set-scroll-sens').value = settings.scrollSens;
    $('out-scroll-sens').textContent = Number(settings.scrollSens).toFixed(1);
    $('set-scroll-invert').checked = !!settings.scrollInvert;
    $('set-enter').checked = !!settings.enterAfterSend;
    updateSendLabel();
  }

  $('btn-settings').addEventListener('click', () => {
    syncSettingsUI();
    sheet.classList.remove('hidden');
  });
  $('settings-close').addEventListener('click', () => sheet.classList.add('hidden'));
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) sheet.classList.add('hidden');
  });

  $('set-touch-sens').addEventListener('input', (e) => {
    settings.touchSens = parseFloat(e.target.value);
    $('out-touch-sens').textContent = settings.touchSens.toFixed(1);
    saveSettings();
  });
  $('set-scroll-sens').addEventListener('input', (e) => {
    settings.scrollSens = parseFloat(e.target.value);
    $('out-scroll-sens').textContent = settings.scrollSens.toFixed(1);
    saveSettings();
  });
  $('set-scroll-invert').addEventListener('change', (e) => {
    settings.scrollInvert = e.target.checked;
    saveSettings();
  });
  $('set-enter').addEventListener('change', (e) => {
    settings.enterAfterSend = e.target.checked;
    saveSettings();
    updateSendLabel();
  });

  // -------------------------------------------------------------------- start
  syncSettingsUI();
  connect();
  keepAwake();
})();
