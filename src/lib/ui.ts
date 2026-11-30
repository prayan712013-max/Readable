import { animate, spring } from 'motion';
import type { Direction } from './core';

export interface LiquidSwitchOptions {
  initial: Direction;
  widthClass?: string;
  heightClass?: string;
  title?: string;
  onChange: (next: Direction) => void;
}

export function createLiquidDirectionSwitch(opts: LiquidSwitchOptions): HTMLButtonElement {
  let current: Direction = opts.initial;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `lg-switch ${opts.heightClass ?? 'h-6.5'} ${opts.widthClass ?? 'w-[76px]'}`;
  btn.dataset.direction = current;
  btn.dataset.noDrag = 'true';
  if (opts.title) btn.title = opts.title;

  const thumb = document.createElement('span');
  thumb.className = 'lg-switch-thumb';
  const leftSpan = document.createElement('span');
  leftSpan.className = 'lg-switch-label';
  leftSpan.textContent = '←';
  const rightSpan = document.createElement('span');
  rightSpan.className = 'lg-switch-label';
  rightSpan.textContent = '→';
  btn.append(thumb, leftSpan, rightSpan);

  function syncLabels(dir: Direction): void {
    btn.dataset.direction = dir;
    leftSpan.style.color = dir === 'decode' ? '#ffffff' : 'rgba(255,255,255,0.42)';
    rightSpan.style.color = dir === 'encode' ? '#ffffff' : 'rgba(255,255,255,0.42)';
  }

  syncLabels(current);
  thumb.style.transform =
    current === 'encode' ? 'translate3d(100%, 0, 0) scale(1, 1)' : 'translate3d(0%, 0, 0) scale(1, 1)';

  let active = false;
  let startX = 0;
  let moved = false;
  let halfW = 36;
  let pct = current === 'encode' ? 100 : 0;

  btn.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    active = true;
    moved = false;
    startX = e.clientX;
    halfW = Math.max(20, (btn.clientWidth - 4) * 0.5);
    pct = current === 'encode' ? 100 : 0;
    btn.dataset.holding = 'true';
    btn.setPointerCapture(e.pointerId);
    animate(thumb, { x: `${pct}%`, scaleX: 1.24, scaleY: 1.28 }, { type: spring, stiffness: 460, damping: 24 });
  });

  btn.addEventListener('pointermove', (e) => {
    if (!active) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 4) moved = true;
    if (!moved) return;
    const raw = (current === 'encode' ? 100 : 0) + (dx / halfW) * 100;
    pct = raw < 0 ? Math.max(-14, raw * 0.22) : raw > 100 ? Math.min(114, 100 + (raw - 100) * 0.22) : raw;
    thumb.style.transform = `translate3d(${pct}%, 0, 0) scale(1.26, 1.28)`;
    syncLabels(pct >= 50 ? 'encode' : 'decode');
  });

  function finish(cancelled: boolean): void {
    if (!active) return;
    active = false;
    delete btn.dataset.holding;
    const next: Direction = cancelled
      ? current
      : !moved
      ? current === 'encode'
        ? 'decode'
        : 'encode'
      : pct >= 50
      ? 'encode'
      : 'decode';
    const changed = next !== current;
    current = next;
    syncLabels(current);
    animate(
      thumb,
      { x: `${current === 'encode' ? 100 : 0}%`, scaleX: [1.24, 0.94, 1], scaleY: [1.28, 0.96, 1] },
      { type: spring, stiffness: 420, damping: 26 }
    );
    if (changed) opts.onChange(current);
  }

  btn.addEventListener('pointerup', () => finish(false));
  btn.addEventListener('pointercancel', () => finish(true));
  btn.addEventListener('lostpointercapture', () => finish(false));
  return btn;
}

const GLYPHS = [
  '00', '01', '10', '11', '7F', 'A4', 'E9', 'FF',
  '3C', '8B', 'D2', '4E', '91', 'C0', '5A', '1F',
  '64', '32', '58', '85', '08', 'B6', '2D', 'E0',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'A', 'F',
];
const BUCKETS = 256;

function buildGlyphAtlas(dpr: number) {
  const cellW = Math.round(26 * dpr);
  const cellH = Math.round(18 * dpr);
  const make = (color: string): HTMLCanvasElement => {
    const c = document.createElement('canvas');
    c.width = cellW * GLYPHS.length;
    c.height = cellH;
    const g = c.getContext('2d');
    if (!g) return c;
    g.font = `500 ${Math.round(11.5 * dpr)}px ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = color;
    for (let i = 0; i < GLYPHS.length; i += 1) {
      g.fillText(GLYPHS[i]!, i * cellW + cellW * 0.5, cellH * 0.5);
    }
    return c;
  };
  return { normal: make('rgba(203, 213, 225, 0.88)'), bright: make('#ffffff'), cellW, cellH };
}

export function initNumberSphere(canvasId: string): void {
  const canvas = document.getElementById(canvasId) as HTMLCanvasElement | null;
  if (!canvas) return;
  const ctx = canvas.getContext('2d', { alpha: true, desynchronized: true });
  if (!ctx) return;

  const lowPower = (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4) <= 4;
  const maxDpr = lowPower ? 1.25 : 1.75;
  const outerCount = lowPower ? 300 : 420;
  const innerCount = lowPower ? 80 : 110;
  const total = outerCount + innerCount;

  const rx = new Float32Array(total);
  const ry = new Float32Array(total);
  const rz = new Float32Array(total);
  const dx = new Float32Array(total);
  const dy = new Float32Array(total);
  const dz = new Float32Array(total);
  const vx = new Float32Array(total);
  const vy = new Float32Array(total);
  const vz = new Float32Array(total);
  const radiusScale = new Float32Array(total);
  const energy = new Float32Array(total);
  const glyphIdx = new Uint8Array(total);

  const sx = new Float32Array(total);
  const sy = new Float32Array(total);
  const pScale = new Float32Array(total);
  const pAlpha = new Float32Array(total);
  const pBright = new Uint8Array(total);
  const bucketHead = new Int16Array(BUCKETS);
  const bucketNext = new Int16Array(total);

  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < outerCount; i += 1) {
    const y = 1 - (i / (outerCount - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const th = golden * i;
    rx[i] = Math.cos(th) * r;
    ry[i] = y;
    rz[i] = Math.sin(th) * r;
    radiusScale[i] = 1;
    glyphIdx[i] = i % GLYPHS.length;
  }
  for (let i = 0; i < innerCount; i += 1) {
    const idx = outerCount + i;
    const y = 1 - (i / (innerCount - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const th = golden * (i + 17);
    rx[idx] = Math.cos(th) * r;
    ry[idx] = y;
    rz[idx] = Math.sin(th) * r;
    radiusScale[idx] = 0.56;
    glyphIdx[idx] = (i * 3) % GLYPHS.length;
  }

  let width = 0;
  let height = 0;
  let dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
  let sphereRadius = 170;
  let atlas = buildGlyphAtlas(dpr);

  const resize = (): void => {
    const rect = canvas.getBoundingClientRect();
    width = Math.max(240, rect.width);
    height = Math.max(240, rect.height);
    const nextDpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    if (nextDpr !== dpr) {
      dpr = nextDpr;
      atlas = buildGlyphAtlas(dpr);
    }
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    sphereRadius = Math.min(width, height) * 0.39;
  };
  resize();
  new ResizeObserver(resize).observe(canvas);

  let rotY = 0.35;
  let rotX = -0.18;
  let velRotY = 0.002;
  let velRotX = 0.0003;
  let innerSpin = 0;
  let ptrInside = false;
  let ptrX = 0;
  let ptrY = 0;
  let prevX = 0;
  let prevY = 0;
  let ptrVx = 0;
  let ptrVy = 0;
  let dragging = false;

  canvas.addEventListener(
    'pointerenter',
    (e) => {
      const r = canvas.getBoundingClientRect();
      ptrX = prevX = e.clientX - (r.left + r.width * 0.5);
      ptrY = prevY = e.clientY - (r.top + r.height * 0.5);
      ptrInside = true;
    },
    { passive: true }
  );

  canvas.addEventListener(
    'pointermove',
    (e) => {
      const r = canvas.getBoundingClientRect();
      const nx = e.clientX - (r.left + r.width * 0.5);
      const ny = e.clientY - (r.top + r.height * 0.5);
      ptrVx = nx - prevX;
      ptrVy = ny - prevY;
      prevX = ptrX = nx;
      prevY = ptrY = ny;
      ptrInside = true;
      if (dragging) {
        velRotY = ptrVx * 0.005;
        velRotX = ptrVy * 0.005;
        rotY += velRotY;
        rotX = Math.max(-1.25, Math.min(1.25, rotX + velRotX));
      } else {
        velRotY += ptrVx * 0.0001;
        velRotX += ptrVy * 0.00007;
      }
    },
    { passive: true }
  );

  canvas.addEventListener('pointerdown', (e) => {
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
  });
  const endDrag = () => {
    dragging = false;
  };
  canvas.addEventListener('pointerup', endDrag, { passive: true });
  canvas.addEventListener('pointercancel', endDrag, { passive: true });
  canvas.addEventListener(
    'pointerleave',
    () => {
      ptrInside = false;
      dragging = false;
    },
    { passive: true }
  );

  let inViewport = true;
  let rafId = 0;
  let lastNow = performance.now();

  function tick(now: number): void {
    if (!inViewport || document.hidden || !ctx) {
      rafId = 0;
      return;
    }
    rafId = requestAnimationFrame(tick);

    const dt = Math.min(2.2, Math.max(0.2, (now - lastNow) * 0.12));
    lastNow = now;

    if (!dragging) {
      rotY += velRotY * dt;
      rotX = Math.max(-1.1, Math.min(1.1, rotX + velRotX * dt));
      const damp = Math.pow(0.965, dt);
      velRotY = velRotY * damp + 0.0017 * (1 - damp);
      velRotX = velRotX * damp - 0.00014 * rotX * (1 - damp);
    }
    innerSpin -= 0.0026 * dt;
    const ptrDamp = Math.pow(0.86, dt);
    ptrVx *= ptrDamp;
    ptrVy *= ptrDamp;

    const cosY = Math.cos(rotY);
    const sinY = Math.sin(rotY);
    const cosX = Math.cos(rotX);
    const sinX = Math.sin(rotX);
    const cosI = Math.cos(innerSpin);
    const sinI = Math.sin(innerSpin);

    const fov = sphereRadius * 2.9;
    const wPx = width * dpr;
    const hPx = height * dpr;
    const cx = wPx * 0.5;
    const cy = hPx * 0.5;
    const invR = 1 / sphereRadius;
    const infR = sphereRadius * 0.44;
    const invInf = 1 / infR;
    const infSq = infR * infR;
    const spDamp = Math.pow(0.85, dt);
    const spK = 0.082 * dt;
    const eDamp = Math.pow(0.915, dt);

    ctx.clearRect(0, 0, wPx, hPx);
    bucketHead.fill(-1);

    for (let i = 0; i < total; i += 1) {
      let lx = rx[i]!;
      const ly = ry[i]!;
      let lz = rz[i]!;
      const rScale = radiusScale[i]!;

      if (rScale < 0.8) {
        const ix = lx * cosI - lz * sinI;
        lz = lx * sinI + lz * cosI;
        lx = ix;
      }

      const x1 = lx * cosY - lz * sinY;
      const z1 = lx * sinY + lz * cosY;
      const y2 = ly * cosX - z1 * sinX;
      const z2 = ly * sinX + z1 * cosX;

      const R = sphereRadius * rScale;
      const tx = x1 * R;
      const ty = y2 * R;
      const tz = z2 * R;

      let cdx = dx[i]!;
      let cdy = dy[i]!;
      let cdz = dz[i]!;
      let cvx = vx[i]!;
      let cvy = vy[i]!;
      let cvz = vz[i]!;
      let ce = energy[i]!;

      if (ptrInside && z2 > -0.25) {
        const pApprox = fov / (fov - tz);
        const dX = (tx + cdx) * pApprox - ptrX;
        const dY = (ty + cdy) * pApprox - ptrY;
        const dSq = dX * dX + dY * dY;
        if (dSq < infSq) {
          const dist = Math.max(1, Math.sqrt(dSq));
          const fall = 1 - dist * invInf;
          const force = fall * fall * 4.6 * dt;
          const invD = 1 / dist;
          cvx += dX * invD * force + ptrVx * fall * 0.14 * dt;
          cvy += dY * invD * force + ptrVy * fall * 0.14 * dt;
          cvz += fall * 3 * dt;
          ce = Math.min(1, ce + fall * 0.34 * dt);
        }
      }

      cvx = (cvx - cdx * spK) * spDamp;
      cvy = (cvy - cdy * spK) * spDamp;
      cvz = (cvz - cdz * spK) * spDamp;

      dx[i] = cdx += cvx * dt;
      dy[i] = cdy += cvy * dt;
      dz[i] = cdz += cvz * dt;
      vx[i] = cvx;
      vy[i] = cvy;
      vz[i] = cvz;
      energy[i] = ce *= eDamp;

      const wz = tz + cdz;
      const depth = fov / Math.max(60, fov - wz);
      const normZ = Math.max(-1, Math.min(1, wz * invR));

      sx[i] = cx + (tx + cdx) * depth * dpr;
      sy[i] = cy + (ty + cdy) * depth * dpr;
      pScale[i] = depth * (rScale < 0.8 ? 0.76 : 0.95) * (1 + ce * 0.25);
      pAlpha[i] = Math.max(0.08, Math.min(1, (normZ + 1.18) * 0.42 * (rScale < 0.8 ? 0.62 : 1) + ce * 0.45));
      pBright[i] = ce > 0.18 || normZ > 0.72 ? 1 : 0;

      let bIdx = ((wz * invR + 1.35) * 94.44) | 0;
      if (bIdx < 0) bIdx = 0;
      else if (bIdx >= BUCKETS) bIdx = BUCKETS - 1;
      bucketNext[i] = bucketHead[bIdx]!;
      bucketHead[bIdx] = i;
    }

    const cw = atlas.cellW;
    const ch = atlas.cellH;
    const nSheet = atlas.normal;
    const bSheet = atlas.bright;

    for (let b = 0; b < BUCKETS; b += 1) {
      let idx = bucketHead[b]!;
      while (idx !== -1) {
        ctx.globalAlpha = pAlpha[idx]!;
        const sc = pScale[idx]!;
        const dw = cw * sc;
        const dh = ch * sc;
        ctx.drawImage(
          pBright[idx] ? bSheet : nSheet,
          glyphIdx[idx]! * cw,
          0,
          cw,
          ch,
          sx[idx]! - dw * 0.5,
          sy[idx]! - dh * 0.5,
          dw,
          dh
        );
        idx = bucketNext[idx]!;
      }
    }
    ctx.globalAlpha = 1;
  }

  const ensure = () => {
    if (rafId === 0 && inViewport && !document.hidden) {
      lastNow = performance.now();
      rafId = requestAnimationFrame(tick);
    }
  };

  new IntersectionObserver((entries) => {
    inViewport = entries[0]?.isIntersecting ?? true;
    ensure();
  }).observe(canvas);
  document.addEventListener('visibilitychange', ensure, { passive: true });
  ensure();
}
