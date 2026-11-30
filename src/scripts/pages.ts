import { animate, spring } from 'motion';
import {
  ensureWasmReady,
  getOperatorDef,
  transform_once,
  uid,
  type Direction,
  type OperatorId,
  type UpstreamContext,
} from '@/lib/core';
import { createLiquidDirectionSwitch, initNumberSphere } from '@/lib/ui';

function initLandingRoute(): void {
  if (!document.getElementById('hero-number-sphere')) return;
  initNumberSphere('hero-number-sphere');

  const inputEl = document.getElementById('landing-input') as HTMLTextAreaElement | null;
  const blocksEl = document.getElementById('landing-blocks');
  const outEl = document.getElementById('landing-output');
  const metaEl = document.getElementById('landing-meta');
  if (!inputEl || !blocksEl || !outEl) return;

  interface DemoBlock {
    id: string;
    operator: OperatorId;
    direction: Direction;
  }

  const blocks: DemoBlock[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: false });

  function resolveUpstream(idx: number): UpstreamContext {
    for (let i = idx - 1; i >= 0; i -= 1) {
      const prev = blocks[i];
      if (!prev) continue;
      if (prev.direction === 'encode' && prev.operator === 'hex') return 'hex';
      if (prev.direction === 'encode' && prev.operator === 'hexdump') return 'hexdump';
      return 'raw';
    }
    return 'raw';
  }

  async function recompute(): Promise<void> {
    if (!inputEl || !outEl) return;
    const raw = encoder.encode(inputEl.value);
    if (raw.byteLength === 0) {
      outEl.textContent = '';
      if (metaEl) metaEl.textContent = blocks.length === 0 ? 'Passthrough' : `${blocks.length} step(s)`;
      return;
    }
    if (blocks.length === 0) {
      outEl.textContent = inputEl.value;
      outEl.classList.remove('text-amber-300');
      if (metaEl) metaEl.textContent = `${raw.byteLength} B · Passthrough`;
      return;
    }

    await ensureWasmReady();
    let cur: Uint8Array = raw;
    let errMsg: string | null = null;
    const t0 = performance.now();

    try {
      for (let i = 0; i < blocks.length; i += 1) {
        const blk = blocks[i]!;
        const ctx =
          blk.operator === 'hex_content' && blk.direction === 'encode' ? resolveUpstream(i) : 'raw';
        cur = transform_once(blk.operator, blk.direction, ctx, cur);
      }
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }

    const ms = Math.max(0.05, performance.now() - t0);
    outEl.textContent = errMsg ?? decoder.decode(cur);
    outEl.classList.toggle('text-amber-300', Boolean(errMsg));
    if (metaEl) metaEl.textContent = `${cur.byteLength} B · ${ms.toFixed(1)} ms`;
  }

  function renderBlocks(newId?: string): void {
    if (!blocksEl) return;
    blocksEl.innerHTML = '';
    if (blocks.length === 0) {
      const hint = document.createElement('p');
      hint.className = 'text-xs text-slate-500 select-none';
      hint.textContent = '0 blocks — add one above, or press & slide ← / → on any block.';
      blocksEl.append(hint);
      return;
    }

    for (const blk of blocks) {
      const def = getOperatorDef(blk.operator);
      const pill = document.createElement('div');
      pill.className =
        'rounded-full bg-white/[0.06] border border-white/10 pl-3 pr-2 py-1.5 inline-flex items-center gap-2.5';

      const name = document.createElement('span');
      name.className = 'text-xs font-medium text-slate-100';
      name.textContent = def.name;

      const sw = createLiquidDirectionSwitch({
        initial: blk.direction,
        widthClass: 'w-[68px]',
        heightClass: 'h-6',
        title: 'Hold & slide or tap to flip direction',
        onChange: (dir) => {
          blk.direction = dir;
          void recompute();
        },
      });

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'text-slate-500 hover:text-white text-xs px-1 cursor-pointer transition-colors';
      rm.textContent = '×';
      rm.addEventListener('click', () => {
        const idx = blocks.findIndex((b) => b.id === blk.id);
        if (idx >= 0) blocks.splice(idx, 1);
        renderBlocks();
        void recompute();
      });

      pill.append(name, sw, rm);
      blocksEl.append(pill);
      if (newId === blk.id) {
        animate(pill, { scale: [0.9, 1], opacity: [0, 1] }, { type: spring, stiffness: 420, damping: 28 });
      }
    }
  }

  document.querySelectorAll<HTMLButtonElement>('[data-add-op]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const op = btn.dataset.addOp as OperatorId | undefined;
      if (!op) return;
      const nb: DemoBlock = { id: uid('d'), operator: op, direction: 'encode' };
      blocks.push(nb);
      renderBlocks(nb.id);
      void recompute();
    });
  });

  inputEl.addEventListener('input', () => void recompute());
  renderBlocks();
  void recompute();

  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(() => void ensureWasmReady());
  }
}

function initDocsRoute(): void {
  const input = document.getElementById('docs-search-input') as HTMLInputElement | null;
  const countEl = document.getElementById('docs-search-count');
  if (!input) return;

  const sections = Array.from(document.querySelectorAll<HTMLElement>('[data-doc-searchable]'));

  const filter = (): void => {
    const q = input.value.trim().toLowerCase();
    let visible = 0;
    for (const el of sections) {
      const hay = ((el.dataset.docSearchable ?? '') + ' ' + (el.textContent ?? '')).toLowerCase();
      const match = q.length === 0 || hay.includes(q);
      el.classList.toggle('hidden', !match);
      if (match) visible += 1;
    }
    if (countEl) {
      countEl.textContent =
        q.length === 0 ? `${sections.length} sections` : `${visible} of ${sections.length} matching`;
    }
  };

  input.addEventListener('input', filter);
  window.addEventListener('keydown', (e) => {
    if (
      e.key === '/' &&
      document.activeElement !== input &&
      !(document.activeElement instanceof HTMLInputElement) &&
      !(document.activeElement instanceof HTMLTextAreaElement)
    ) {
      e.preventDefault();
      input.focus();
    }
  });
  filter();
}

if (typeof document !== 'undefined') {
  initLandingRoute();
  initDocsRoute();
}
