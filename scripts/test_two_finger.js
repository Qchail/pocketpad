#!/usr/bin/env node
/* Regression checks for the two-finger scroll/zoom classifier. */
'use strict';

const assert = require('assert');
require('../web/two_finger.js');
const G = globalThis.PocketPadGestures;

function classify(makePoints, duration = 640, step = 16) {
  const state = G.createTwoFinger(makePoints(0), 0);
  let locked = null;
  let lockedAt = 0;
  for (let t = step; t <= duration; t += step) {
    const decision = G.updateTwoFinger(state, makePoints(t), t);
    if (decision && !locked) {
      locked = decision;
      lockedAt = t;
    }
  }
  return { locked, lockedAt, state };
}

function expectGesture(name, makePoints, expected, opts = {}) {
  const { locked, lockedAt } = classify(makePoints, opts.duration, opts.step);
  assert.strictEqual(
    locked, expected,
    `${name}: expected ${expected}, got ${locked} at ${lockedAt}ms`
  );
  if (opts.maxLockMs != null) {
    assert.ok(lockedAt <= opts.maxLockMs,
      `${name}: locked too late (${lockedAt}ms > ${opts.maxLockMs}ms)`);
  }
}

const shift = (points, dx, dy) => points.map(p => ({ x: p.x + dx, y: p.y + dy }));

// Scrolling: both fingers translate together while spacing stays stable or
// drifts slightly (both horizontal and vertical finger alignment).
for (const [label, base] of [
  ['horizontal fingers', [{ x: 210, y: 400 }, { x: 290, y: 400 }]],
  ['vertical fingers', [{ x: 250, y: 320 }, { x: 250, y: 420 }]],
  ['diagonal fingers', [{ x: 200, y: 330 }, { x: 300, y: 470 }]],
]) {
  expectGesture(`scroll ${label}`, t => {
    const dy = 2 * t / 16;
    return shift(base, 0, dy);
  }, 'scroll', { maxLockMs: 128 });
}

expectGesture('scroll with spacing jitter', t => {
  const dy = 1.5 * t / 16;
  const jitter = 4 * Math.sin(t / 50);
  return [{ x: 210, y: 400 + dy }, { x: 290 + jitter, y: 400 + dy }];
}, 'scroll');

expectGesture('scroll with slight rotation', t => {
  const dy = 2 * t / 16;
  const r = t / 1000 * 0.15;
  const cx = 250, cy = 400 + dy, h = 50;
  return [
    { x: cx - h * Math.cos(r), y: cy - h * Math.sin(r) },
    { x: cx + h * Math.cos(r), y: cy + h * Math.sin(r) },
  ];
}, 'scroll');

expectGesture('scroll with spacing drift', t => {
  const dy = 2 * t / 16, d = 0.3 * t / 16;
  return [{ x: 210 - d, y: 400 + dy }, { x: 290 + d, y: 400 + dy }];
}, 'scroll');

// Asynchronous finger starts must not be mistaken for a pinch, even when
// the fingers are vertically aligned (so one finger's motion looks like a
// pure spread change until the other finger starts moving).
for (const lag of [16, 32, 48, 64, 80, 100]) {
  expectGesture(`vertical scroll, second finger lags ${lag}ms`, t => {
    const y1 = 2 * t / 16;
    const y2 = 2 * Math.max(0, t - lag) / 16;
    return [{ x: 250, y: 320 + y1 }, { x: 250, y: 420 + y2 }];
  }, 'scroll', { maxLockMs: 200 });
}

expectGesture('fast scroll, second finger lags 100ms', t => {
  const y1 = 5 * t / 16;
  const y2 = 5 * Math.max(0, t - 100) / 16;
  return [{ x: 250, y: 320 + y1 }, { x: 250, y: 420 + y2 }];
}, 'scroll');

// Pinch zoom: fingers move apart/together while the midpoint stays roughly
// steady. Rotation must not trigger zoom, and small taps are ignored.
for (const [label, base, sign] of [
  ['horizontal outward', [{ x: 210, y: 400 }, { x: 290, y: 400 }], 1],
  ['horizontal inward', [{ x: 130, y: 400 }, { x: 370, y: 400 }], -1],
  ['vertical outward', [{ x: 250, y: 370 }, { x: 250, y: 470 }], 1],
  ['diagonal outward', [{ x: 210, y: 330 }, { x: 290, y: 470 }], 1],
]) {
  expectGesture(`pinch ${label}`, t => {
    const d = sign * 2 * t / 16;
    const mid = { x: (base[0].x + base[1].x) / 2, y: (base[0].y + base[1].y) / 2 };
    const ux = base[0].x - mid.x, uy = base[0].y - mid.y;
    const len = Math.hypot(ux, uy);
    const nx = ux / len, ny = uy / len;
    return [
      { x: base[0].x + nx * d, y: base[0].y + ny * d },
      { x: base[1].x - nx * d, y: base[1].y - ny * d },
    ];
  }, 'zoom', { maxLockMs: 160 });
}

expectGesture('pinch with centroid drift', t => {
  const d = 2 * t / 16, dy = 0.6 * t / 16;
  return [{ x: 210 - d, y: 400 + dy }, { x: 290 + d, y: 400 + dy }];
}, 'zoom');

expectGesture('anchored one-finger pinch', t => {
  const d = 2 * t / 16;
  return [{ x: 210, y: 400 }, { x: 290 + d, y: 400 }];
}, 'zoom', { maxLockMs: 200 });

expectGesture('rotation around midpoint', t => {
  const a = t / 1000 * 1.2, r = 50;
  return [
    { x: 250 + r * Math.cos(a), y: 400 + r * Math.sin(a) },
    { x: 250 - r * Math.cos(a), y: 400 - r * Math.sin(a) },
  ];
}, null);

expectGesture('resting finger jitter', t => {
  const j = 0.5 * Math.sin(t / 20);
  return [{ x: 210 + j, y: 400 + j }, { x: 290 - j, y: 400 - j }];
}, null);

expectGesture('small two-finger tap', t => {
  const dy = Math.min(6, 0.5 * t / 16);
  return [{ x: 210, y: 400 + dy }, { x: 290, y: 400 + dy }];
}, null);

console.log('two-finger classifier: all checks passed');
