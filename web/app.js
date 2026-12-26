/* PocketDeck phone client — touchpad, gyro air-mouse, dictation bridge. */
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

  // ---------------------------------------------------------------- settings
  const DEFAULTS = {
    touchSens: 1.7,
    gyroSens: 1.0,
    gyroInvertX: false,
    gyroInvertY: false,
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

  function setConnected(on) {
    wsReady = on;
    $('status-dot').classList.toggle('on', on);
    $('conn-label').textContent = on ? '已连接' : '未连接';
  }

  function showPairWarning() {
    $('pair-warning').classList.remove('hidden');
  }

  function connect() {
    if (!token) {
      showPairWarning();
      $('conn-label').textContent = '未配对';
      return;
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws?t=${encodeURIComponent(token)}`);
    ws.onopen = () => {
      retryMs = 400;
      failCount = 0;
      setConnected(true);
      $('pair-warning').classList.add('hidden');
      send({ type: 'ping', t: Date.now() });
    };
    ws.onclose = () => {
      setConnected(false);
      failCount += 1;
      if (failCount >= 4) showPairWarning();
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 1.6, 4000);
    };
    ws.onerror = () => {
      try { ws.close(); } catch (_) {}
    };
    ws.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'pong') lastPong = Date.now();
      } catch (_) {}
    };
  }
  let lastPong = 0;

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  // --------------------------------------------------- per-frame delta batch
  let moveX = 0, moveY = 0, scrollAcc = 0;

  function queueMove(dx, dy) {
    moveX += dx;
    moveY += dy;
  }

  function frame(now) {
    gyroTick(now);
    if (moveX || moveY) {
      const ix = Math.round(moveX);
      const iy = Math.round(moveY);
      if (ix || iy) {
        send({ type: 'move', dx: ix, dy: iy });
        moveX -= ix;
        moveY -= iy;
      }
    }
    if (Math.abs(scrollAcc) >= 1) {
      const v = Math.round(scrollAcc);
      if (v) {
        send({ type: 'scroll', dy: v });
        scrollAcc -= v;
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
  document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAwake(); });

  // ------------------------------------------------------------------ touchpad
  const pad = $('touchpad');
  const padFlash = $('pad-flash');
  const pointers = new Map();
  let dragActive = false;
  let longPressTimer = 0;
  let longPressFired = false;
  let singleStart = null;
  let singleMoved = 0;
  let twoFinger = null;
  let scrollPrev = null;
  let lastTap = { time: 0, x: 0, y: 0 };

  const buzz = () => { try { navigator.vibrate && navigator.vibrate(8); } catch (_) {} };

  function avgY() {
    let s = 0;
    for (const p of pointers.values()) s += p.y;
    return s / (pointers.size || 1);
  }

  function flashPad(kind, e) {
    const r = pad.getBoundingClientRect();
    if (e) {
      padFlash.style.setProperty('--fx', `${((e.clientX - r.left) / r.width) * 100}%`);
      padFlash.style.setProperty('--fy', `${((e.clientY - r.top) / r.height) * 100}%`);
    }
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

  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try { pad.setPointerCapture(e.pointerId); } catch (_) {}
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY });
    keepAwake();

    if (pointers.size === 1) {
      singleStart = { x: e.clientX, y: e.clientY, time: performance.now() };
      singleMoved = 0;
      longPressFired = false;
      twoFinger = null;
      scrollPrev = null;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(() => {
        if (pointers.size === 1 && !longPressFired && !dragActive && singleMoved < 14) {
          beginDrag();
        }
      }, 360);
    } else if (pointers.size === 2) {
      clearTimeout(longPressTimer);
      endDrag();
      twoFinger = { startTime: performance.now(), moved: 0, lifted: false };
      scrollPrev = avgY();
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

    if (pointers.size === 1) {
      singleMoved += Math.hypot(dx, dy);
      if (dragActive) {
        queueMove(dx * settings.touchSens * 1.15, dy * settings.touchSens * 1.15);
      } else if (singleMoved > 10) {
        clearTimeout(longPressTimer);
        queueMove(dx * settings.touchSens, dy * settings.touchSens);
      }
    } else if (pointers.size === 2 && !dragActive && twoFinger) {
      const avg = avgY();
      if (scrollPrev !== null) {
        const d = avg - scrollPrev;
        twoFinger.moved += Math.abs(d);
        if (twoFinger.moved > 8) {
          // finger up (d < 0) => scroll down (positive dy sent to server)
          scrollAcc += (-d) * settings.scrollSens * 2 * (settings.scrollInvert ? -1 : 1);
        }
      }
      scrollPrev = avg;
    }
  });

  function onPointerEnd(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);

    if (pointers.size === 1) {
      // one finger lifted while another remains: never treat the rest as a tap
      scrollPrev = null;
      if (twoFinger) twoFinger.lifted = true;
      return;
    }
    if (pointers.size > 0) return;

    clearTimeout(longPressTimer);
    const now = performance.now();
    if (dragActive) {
      endDrag();
    } else if (e.type !== 'pointercancel' && singleStart) {
      if (twoFinger && !twoFinger.lifted && now - twoFinger.startTime < 420 && twoFinger.moved < 12) {
        send({ type: 'click', button: 'right' });
        flashPad('right', e);
        buzz();
      } else if (!twoFinger && now - singleStart.time < 320 && singleMoved < 12 && !longPressFired) {
        const isDouble =
          now - lastTap.time < 300 &&
          Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40;
        if (isDouble) {
          send({ type: 'click', button: 'left', count: 2 });
          lastTap = { time: 0, x: 0, y: 0 };
        } else {
          send({ type: 'click', button: 'left' });
          lastTap = { time: now, x: e.clientX, y: e.clientY };
        }
        flashPad('left', e);
        buzz();
      }
    }
    singleStart = null;
    twoFinger = null;
    scrollPrev = null;
    longPressFired = false;
  }

  pad.addEventListener('pointerup', onPointerEnd);
  pad.addEventListener('pointercancel', onPointerEnd);
  pad.addEventListener('contextmenu', (e) => e.preventDefault());

  // --------------------------------------------------------------------- gyro
  let gyroActive = false;
  let gyroRate = null;
  let gyroLast = 0;
  const gyroSmooth = { x: 0, y: 0 };
  const GYRO_GAIN = 7.5; // px per degree of rotation
  const GYRO_DEADZONE = 1.2; // deg/s

  function setGyroUI(on, msg) {
    const btn = $('btn-gyro');
    btn.classList.toggle('on', on);
    btn.textContent = on ? '🕹 体感空鼠：开' : '🕹 体感空鼠：关';
    $('gyro-status').textContent = msg || (on ? '移动手机即可移动光标' : '未开启');
  }

  function onMotion(e) {
    const r = e.rotationRate;
    if (!r) return;
    gyroRate = { alpha: r.alpha || 0, beta: r.beta || 0, gamma: r.gamma || 0 };
  }

  function gyroTick(now) {
    if (!gyroActive || !gyroRate) return;
    const dt = Math.min(Math.max((now - gyroLast) / 1000, 0), 0.05);
    gyroLast = now;
    if (dt <= 0) return;

    let yaw = gyroRate.gamma;   // rotating phone left/right around its vertical axis
    let pitch = gyroRate.beta;  // tilting phone up/down
    if (Math.abs(yaw) < GYRO_DEADZONE) yaw = 0;
    if (Math.abs(pitch) < GYRO_DEADZONE) pitch = 0;

    gyroSmooth.x = gyroSmooth.x * 0.55 + yaw * 0.45;
    gyroSmooth.y = gyroSmooth.y * 0.55 + pitch * 0.45;

    const gain = GYRO_GAIN * settings.gyroSens * dt;
    let dx = gyroSmooth.x * gain;
    let dy = gyroSmooth.y * gain;
    if (settings.gyroInvertX) dx = -dx;
    if (settings.gyroInvertY) dy = -dy;
    if (dx || dy) queueMove(dx, dy);
  }

  async function enableGyro() {
    if (!window.isSecureContext) {
      setGyroUI(false, '需通过 HTTPS 打开才能读取陀螺仪');
      return false;
    }
    if (typeof DeviceMotionEvent === 'undefined') {
      setGyroUI(false, '此浏览器不支持陀螺仪');
      return false;
    }
    try {
      if (typeof DeviceMotionEvent.requestPermission === 'function') {
        const res = await DeviceMotionEvent.requestPermission();
        if (res !== 'granted') {
          setGyroUI(false, '陀螺仪权限被拒绝（可在 设置→Safari 里重置）');
          return false;
        }
      }
    } catch (err) {
      setGyroUI(false, '陀螺仪授权失败：' + (err && err.message ? err.message : err));
      return false;
    }
    window.addEventListener('devicemotion', onMotion, { passive: true });
    gyroActive = true;
    gyroLast = performance.now();
    gyroSmooth.x = 0;
    gyroSmooth.y = 0;
    setGyroUI(true);
    keepAwake();
    return true;
  }

  function disableGyro() {
    gyroActive = false;
    gyroRate = null;
    window.removeEventListener('devicemotion', onMotion);
    setGyroUI(false);
  }

  $('btn-gyro').addEventListener('click', async () => {
    if (gyroActive) {
      disableGyro();
      return;
    }
    $('gyro-status').textContent = '请求权限…';
    await enableGyro();
  });

  // ---------------------------------------------------------------- voice I/O
  const draft = $('draft');

  draft.addEventListener('focus', () => {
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

  $('btn-dictate').addEventListener('click', focusDraft);

  $('btn-send').addEventListener('click', () => {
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
    const text = draft.value.trim();
    if (!text) {
      focusDraft();
      return;
    }
    send({ type: 'paste', text, enter: false });
    focusDraft();
  });

  $('btn-clear').addEventListener('click', () => {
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
    $('set-gyro-sens').value = settings.gyroSens;
    $('out-gyro-sens').textContent = Number(settings.gyroSens).toFixed(1);
    $('set-gyro-invert-x').checked = !!settings.gyroInvertX;
    $('set-gyro-invert-y').checked = !!settings.gyroInvertY;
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
  $('set-gyro-sens').addEventListener('input', (e) => {
    settings.gyroSens = parseFloat(e.target.value);
    $('out-gyro-sens').textContent = settings.gyroSens.toFixed(1);
    saveSettings();
  });
  $('set-gyro-invert-x').addEventListener('change', (e) => {
    settings.gyroInvertX = e.target.checked;
    saveSettings();
  });
  $('set-gyro-invert-y').addEventListener('change', (e) => {
    settings.gyroInvertY = e.target.checked;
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
