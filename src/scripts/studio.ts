import { animate, spring } from 'motion';
import {
  OPERATOR_DEFINITIONS,
  consumeWorkbenchHandoff,
  convertAssemblyToWorkbench,
  getOperatorDef,
  parseDesignDocument,
  serializeDesignToJson,
  serializeDesignToToml,
  stashWorkbenchHandoff,
  uid,
  type AssemblyInputNode,
  type AssemblyNode,
  type AssemblyStackNode,
  type Direction,
  type OpfsFileEntry,
  type OperatorId,
  type ReadableDesignDocument,
  type SavedStackRecipe,
  type StackBlock,
  type StackConfig,
  type StackExecutionResult,
} from '@/lib/core';
import {
  MAX_WORKBENCH_BYTES,
  PREVIEW_WINDOW_BYTES,
  ParallelStackEngine,
  clearOpfsInputs,
  deleteOpfsEntry,
  deleteRecipeFromLocalDb,
  downloadTextFile,
  formatByteSize,
  getUsedStorageBytes,
  ingestDirectoryPickerToOpfs,
  ingestFileToOpfs,
  ingestWebkitDirectoryFiles,
  listOpfsInputTree,
  listSavedRecipes,
  loadRawRecipePayload,
  readOpfsPreviewWindow,
  saveRecipeToLocalDb,
  streamDownloadOpfsFile,
  type StackSource,
} from '@/lib/runtime';
import { createLiquidDirectionSwitch } from '@/lib/ui';

const utf8Encoder = new TextEncoder();

function spawnFloatingGhost(text: string): HTMLElement {
  const ghost = document.createElement('div');
  ghost.className =
    'fixed top-0 left-0 z-50 pointer-events-none rounded-full glass-popover px-3.5 py-1.5 text-xs font-medium text-white will-change-transform';
  ghost.textContent = text;
  document.body.appendChild(ghost);
  return ghost;
}

function initWorkbench(): void {
  const stackSection = document.getElementById('wb-stack-section');
  const inputSection = document.getElementById('wb-input-section');
  const stacksHost = document.getElementById('wb-stacks-host');
  const stackTabsHost = document.getElementById('wb-stack-tabs');
  const outputsHost = document.getElementById('wb-outputs-host');
  const inputTextarea = document.getElementById('wb-input-text') as HTMLTextAreaElement | null;
  if (!stacksHost || !outputsHost || !inputTextarea) return;

  type RailTab = 'ops' | 'files' | 'saved';

  const engine = new ParallelStackEngine();
  const outputRefs = new Map<
    string,
    { nm: HTMLElement; meta: HTMLElement; pre: HTMLElement; pagerWrap: HTMLElement }
  >();
  let renderedStackOrder = '';
  let inputRafPending = false;

  const state = {
    railTab: 'ops' as RailTab,
    opFilter: '',
    sourceMode: 'text' as 'text' | 'opfs',
    inputText: '',
    selectedOpfsPath: null as string | null,
    selectedOpfsSize: 0,
    stacks: [{ id: 'stack-a', name: 'Stack A', blocks: [] }] as StackConfig[],
    activeStackId: 'stack-a',
    results: new Map<string, StackExecutionResult>(),
    previewOffsets: new Map<string, number>(),
    recipes: [] as SavedStackRecipe[],
  };

  const setNotice = (msg: string): void => {
    const el = document.getElementById('wb-notice');
    if (!el) return;
    el.textContent = msg;
    if (msg) {
      setTimeout(() => {
        if (el.textContent === msg) el.textContent = '';
      }, 2600);
    }
  };

  const handoff = consumeWorkbenchHandoff();
  if (handoff) {
    state.inputText = handoff.inputText;
    state.stacks =
      handoff.stacks.length > 0 ? handoff.stacks : [{ id: 'stack-a', name: 'Stack A', blocks: [] }];
    state.activeStackId = state.stacks[0]?.id ?? 'stack-a';
    inputTextarea.value = state.inputText;
    setNotice('Moved from Playground');
  } else {
    inputTextarea.value = '';
  }

  const getActiveSource = (): StackSource =>
    state.sourceMode === 'opfs' && state.selectedOpfsPath
      ? { kind: 'opfs', opfsPath: state.selectedOpfsPath }
      : { kind: 'text', text: state.inputText };

  const resolveUpstreamNote = (blocks: StackBlock[], idx: number): string | null => {
    const cur = blocks[idx];
    if (!cur || cur.operator !== 'hex_content' || cur.direction !== 'encode') return null;
    for (let i = idx - 1; i >= 0; i -= 1) {
      const prev = blocks[i];
      if (!prev) continue;
      if (prev.direction === 'encode' && prev.operator === 'hex') return 'Hex';
      if (prev.direction === 'encode' && prev.operator === 'hexdump') return 'Hexdump';
      return null;
    }
    return null;
  };

  function syncInputView(): number {
    const meta = document.getElementById('wb-input-bytes');
    const opfsCard = document.getElementById('wb-opfs-banner');
    const textWrap = document.getElementById('wb-text-wrap');

    if (state.sourceMode === 'opfs' && state.selectedOpfsPath) {
      if (meta) meta.textContent = formatByteSize(state.selectedOpfsSize);
      opfsCard?.classList.remove('hidden');
      textWrap?.classList.add('hidden');
      const pEl = document.getElementById('wb-opfs-path');
      const sEl = document.getElementById('wb-opfs-size');
      if (pEl) pEl.textContent = state.selectedOpfsPath.replace(/^inputs\//, '');
      if (sEl) sEl.textContent = formatByteSize(state.selectedOpfsSize);
      return state.selectedOpfsSize;
    }

    const len = utf8Encoder.encode(state.inputText).byteLength;
    if (meta) meta.textContent = formatByteSize(len);
    opfsCard?.classList.add('hidden');
    textWrap?.classList.remove('hidden');
    return len;
  }

  function runSingleStack(stackId: string, knownByteLen?: number): void {
    const stack = state.stacks.find((s) => s.id === stackId);
    if (!stack) return;
    state.previewOffsets.set(stackId, 0);

    if (state.sourceMode === 'text' && stack.blocks.length === 0) {
      const bytes = knownByteLen ?? utf8Encoder.encode(state.inputText).byteLength;
      state.results.set(stack.id, {
        stackId: stack.id,
        status: 'done',
        currentChunk: 1,
        totalChunks: 1,
        bytesProcessed: bytes,
        totalBytes: bytes,
        outputBytes: bytes,
        elapsedMs: 0,
        previewText: state.inputText,
        outputOpfsPath: null,
        error: null,
      });
      updateOutputPane(stack.id);
      return;
    }

    engine.executeStack(stack, getActiveSource(), (res) => {
      state.results.set(res.stackId, res);
      updateOutputPane(res.stackId);
    });
  }

  function runAllStacks(): void {
    const byteLen = syncInputView();
    ensureOutputShells();
    for (const s of state.stacks) runSingleStack(s.id, byteLen);
  }

  function addOperator(
    stackId: string,
    operator: OperatorId,
    direction: Direction = 'encode',
    insertIdx?: number
  ): void {
    const stack = state.stacks.find((s) => s.id === stackId);
    if (!stack) return;
    const blk: StackBlock = { id: uid('blk'), operator, direction };
    if (typeof insertIdx === 'number' && insertIdx >= 0 && insertIdx <= stack.blocks.length) {
      stack.blocks.splice(insertIdx, 0, blk);
    } else {
      stack.blocks.push(blk);
    }
    state.activeStackId = stackId;
    renderStacks(blk.id);
    runSingleStack(stackId);
  }

  function bindBlockGhostDrag(btn: HTMLElement, opId: OperatorId, label: string): void {
    let startX = 0;
    let startY = 0;
    let dragging = false;
    let ghost: HTMLElement | null = null;

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      startX = e.clientX;
      startY = e.clientY;
      dragging = false;
      btn.setPointerCapture(e.pointerId);
    });

    btn.addEventListener('pointermove', (e) => {
      if (!btn.hasPointerCapture(e.pointerId)) return;
      if (!dragging && Math.hypot(e.clientX - startX, e.clientY - startY) > 6) {
        dragging = true;
        ghost = spawnFloatingGhost(`+ ${label}`);
      }
      if (dragging && ghost) {
        ghost.style.transform = `translate3d(${e.clientX - 32}px, ${e.clientY - 14}px, 0)`;
        const overStack = document
          .elementsFromPoint(e.clientX, e.clientY)
          .some((el) => el === stackSection || el === stacksHost);
        stackSection?.classList.toggle('dropzone-active', overStack);
      }
    });

    const endGesture = (e: PointerEvent, cancelled: boolean): void => {
      stackSection?.classList.remove('dropzone-active');
      ghost?.remove();
      ghost = null;
      if (cancelled) {
        dragging = false;
        return;
      }
      if (!dragging) {
        addOperator(state.activeStackId, opId, 'encode');
        return;
      }
      dragging = false;
      const elements = document.elementsFromPoint(e.clientX, e.clientY);
      const tabHit = elements.find((el) => (el as HTMLElement).dataset?.stackTabId) as
        | HTMLElement
        | undefined;
      if (tabHit?.dataset.stackTabId) {
        addOperator(tabHit.dataset.stackTabId, opId, 'encode');
        return;
      }
      if (elements.some((el) => el === stackSection || el === stacksHost)) {
        const blockEls = Array.from(stacksHost?.querySelectorAll<HTMLElement>('[data-block-index]') ?? []);
        let insertAt = blockEls.length;
        for (let i = 0; i < blockEls.length; i += 1) {
          const rect = blockEls[i]!.getBoundingClientRect();
          if (e.clientY < rect.top + rect.height * 0.5) {
            insertAt = i;
            break;
          }
        }
        addOperator(state.activeStackId, opId, 'encode', insertAt);
      }
    };

    btn.addEventListener('pointerup', (e) => endGesture(e, false));
    btn.addEventListener('pointercancel', (e) => endGesture(e, true));
  }

  function bindStackReorderDrag(row: HTMLElement, stack: StackConfig, fromIdx: number): void {
    let startY = 0;
    let dragging = false;
    let ghost: HTMLElement | null = null;

    row.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button, [data-no-drag]') || e.button !== 0) return;
      e.preventDefault();
      startY = e.clientY;
      dragging = false;
      row.setPointerCapture(e.pointerId);
    });

    row.addEventListener('pointermove', (e) => {
      if (!row.hasPointerCapture(e.pointerId)) return;
      if (!dragging && Math.abs(e.clientY - startY) > 6) {
        dragging = true;
        row.style.opacity = '0.35';
        const blk = stack.blocks[fromIdx];
        ghost = spawnFloatingGhost(blk ? getOperatorDef(blk.operator).name : 'Move');
      }
      if (dragging && ghost) {
        ghost.style.transform = `translate3d(${e.clientX - 36}px, ${e.clientY - 14}px, 0)`;
      }
    });

    const finish = (e: PointerEvent, cancelled: boolean): void => {
      row.style.opacity = '';
      ghost?.remove();
      ghost = null;
      if (!dragging || cancelled) {
        dragging = false;
        return;
      }
      dragging = false;
      const blockEls = Array.from(stacksHost?.querySelectorAll<HTMLElement>('[data-block-index]') ?? []);
      let targetIdx = blockEls.length - 1;
      for (let i = 0; i < blockEls.length; i += 1) {
        const rect = blockEls[i]!.getBoundingClientRect();
        if (e.clientY < rect.top + rect.height * 0.5) {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx !== fromIdx && targetIdx >= 0 && targetIdx < stack.blocks.length) {
        const [moved] = stack.blocks.splice(fromIdx, 1);
        if (moved) {
          stack.blocks.splice(targetIdx, 0, moved);
          renderStacks(moved.id);
          runSingleStack(stack.id);
        }
      }
    };

    row.addEventListener('pointerup', (e) => finish(e, false));
    row.addEventListener('pointercancel', (e) => finish(e, true));
  }

  function switchRailTab(tab: RailTab): void {
    state.railTab = tab;
    (['ops', 'files', 'saved'] as const).forEach((t) => {
      const btn = document.getElementById(`wb-tab-${t}`);
      const active = t === tab;
      if (btn) {
        btn.className =
          'rounded-full px-2.5 py-1 text-xs transition-colors cursor-pointer ' +
          (active ? 'bg-white/[0.11] text-white font-medium' : 'text-slate-400 hover:text-white');
      }
      document.getElementById(`wb-panel-${t}`)?.classList.toggle('hidden', !active);
    });
    if (tab === 'files') void refreshOpfsTree();
    if (tab === 'saved') void refreshSavedList();
  }

  (['ops', 'files', 'saved'] as const).forEach((t) => {
    document.getElementById(`wb-tab-${t}`)?.addEventListener('click', () => switchRailTab(t));
  });

  function renderPalette(): void {
    const host = document.getElementById('wb-ops-list');
    if (!host) return;
    host.innerHTML = '';
    const q = state.opFilter.trim().toLowerCase();
    for (const def of OPERATOR_DEFINITIONS) {
      if (q && !def.name.toLowerCase().includes(q) && !def.shortCode.toLowerCase().includes(q)) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className =
        'w-full rounded-lg px-2.5 py-2 flex items-center justify-between gap-2 text-left hover:bg-white/[0.06] cursor-grab active:cursor-grabbing touch-none transition-colors';
      btn.innerHTML = `<div class="flex items-center gap-2.5 min-w-0"><span class="font-mono text-[10px] text-slate-400 w-7 shrink-0">${def.shortCode}</span><span class="text-[13px] text-slate-200 truncate">${def.name}</span></div><span class="text-slate-500 text-xs">+</span>`;
      bindBlockGhostDrag(btn, def.id, def.name);
      host.append(btn);
    }
  }

  const filterInput = document.getElementById('wb-op-filter') as HTMLInputElement | null;
  filterInput?.addEventListener('input', () => {
    state.opFilter = filterInput.value;
    renderPalette();
  });

  function renderStackTabs(): void {
    if (!stackTabsHost) return;
    stackTabsHost.innerHTML = '';
    for (const stack of state.stacks) {
      const active = stack.id === state.activeStackId;
      const pill = document.createElement('div');
      pill.dataset.stackTabId = stack.id;
      pill.className =
        'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs transition-colors ' +
        (active ? 'bg-white/[0.12] text-white font-medium' : 'text-slate-400 hover:text-white');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cursor-pointer';
      btn.textContent = stack.name;
      btn.addEventListener('click', () => {
        state.activeStackId = stack.id;
        renderStacks();
      });
      pill.append(btn);

      if (state.stacks.length > 1) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'text-slate-500 hover:text-white text-[11px] pl-0.5 cursor-pointer';
        rm.textContent = '×';
        rm.addEventListener('click', (e) => {
          e.stopPropagation();
          engine.disposeStack(stack.id);
          state.results.delete(stack.id);
          state.stacks = state.stacks.filter((s) => s.id !== stack.id);
          if (state.activeStackId === stack.id) state.activeStackId = state.stacks[0]?.id ?? '';
          renderStacks();
          ensureOutputShells();
        });
        pill.append(rm);
      }
      stackTabsHost.append(pill);
    }
  }

  function renderStacks(animateId?: string): void {
    if (!stacksHost) return;
    renderStackTabs();
    stacksHost.innerHTML = '';
    const stack = state.stacks.find((s) => s.id === state.activeStackId) ?? state.stacks[0];
    if (!stack) return;

    if (stack.blocks.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'flex-1 flex items-center justify-center text-center px-4 select-none';
      empty.innerHTML =
        '<p class="text-xs text-slate-500 leading-relaxed">0 blocks (passthrough)<br/><span class="text-slate-600">Drag or click any block on the left</span></p>';
      stacksHost.append(empty);
      return;
    }

    const topBar = document.createElement('div');
    topBar.className = 'flex items-center justify-between px-1 pb-1 text-[11px] text-slate-500';
    topBar.innerHTML = `<span>${stack.blocks.length} step${stack.blocks.length === 1 ? '' : 's'} · drag to reorder</span>`;
    const clr = document.createElement('button');
    clr.type = 'button';
    clr.className = 'hover:text-white cursor-pointer transition-colors';
    clr.textContent = 'Clear';
    clr.addEventListener('click', () => {
      stack.blocks = [];
      renderStacks();
      runSingleStack(stack.id);
    });
    topBar.append(clr);
    stacksHost.append(topBar);

    stack.blocks.forEach((blk, idx) => {
      const def = getOperatorDef(blk.operator);
      const ctxNote = resolveUpstreamNote(stack.blocks, idx);

      const row = document.createElement('div');
      row.dataset.blockIndex = String(idx);
      row.className =
        'rounded-full bg-white/[0.055] hover:bg-white/[0.085] border border-white/10 px-3.5 py-2 flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing touch-none transition-colors';

      const left = document.createElement('div');
      left.className = 'min-w-0 flex items-center gap-2';
      const num = document.createElement('span');
      num.className = 'font-mono text-[10px] text-slate-500 w-3.5';
      num.textContent = `${idx + 1}`;
      const nm = document.createElement('span');
      nm.className = 'text-xs font-medium text-slate-100 truncate';
      nm.textContent = ctxNote ? `${def.name} · ${ctxNote}` : def.name;
      left.append(num, nm);

      const right = document.createElement('div');
      right.className = 'flex items-center gap-1.5 shrink-0';
      const sw = createLiquidDirectionSwitch({
        initial: blk.direction,
        widthClass: 'w-[68px]',
        heightClass: 'h-6',
        title: blk.direction === 'encode' ? def.encodeLabel : def.decodeLabel,
        onChange: (nextDir) => {
          blk.direction = nextDir;
          runSingleStack(stack.id);
        },
      });
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'text-slate-500 hover:text-white text-xs px-1 cursor-pointer';
      rm.textContent = '×';
      rm.addEventListener('click', () => {
        stack.blocks = stack.blocks.filter((b) => b.id !== blk.id);
        renderStacks();
        runSingleStack(stack.id);
      });
      right.append(sw, rm);

      row.append(left, right);
      bindStackReorderDrag(row, stack, idx);
      stacksHost.append(row);

      if (animateId === blk.id) {
        animate(row, { scale: [0.92, 1], opacity: [0, 1] }, { type: spring, stiffness: 420, damping: 28 });
      }
    });
  }

  function ensureOutputShells(): void {
    if (!outputsHost) return;
    const orderKey = state.stacks.map((s) => s.id).join(',');
    if (orderKey === renderedStackOrder) {
      for (const s of state.stacks) updateOutputPane(s.id);
      return;
    }
    renderedStackOrder = orderKey;
    outputsHost.innerHTML = '';
    outputRefs.clear();

    for (const stack of state.stacks) {
      const pane = document.createElement('div');
      pane.className = 'flex-1 min-h-[180px] flex flex-col';

      const top = document.createElement('div');
      top.className = 'h-10 px-4 border-b border-white/[0.07] flex items-center justify-between gap-2 text-xs';
      const left = document.createElement('div');
      left.className = 'flex items-center gap-2.5';
      const nm = document.createElement('span');
      nm.className = 'font-medium text-slate-300';
      const meta = document.createElement('span');
      meta.className = 'font-mono text-[11px] text-slate-500 tabular-nums';
      left.append(nm, meta);

      const actions = document.createElement('div');
      actions.className = 'flex items-center gap-2.5';
      const pagerWrap = document.createElement('div');
      pagerWrap.className = 'inline-flex items-center gap-1';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'text-[11px] text-slate-400 hover:text-white cursor-pointer transition-colors';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        const res = state.results.get(stack.id);
        if (!res?.previewText) return;
        try {
          await navigator.clipboard.writeText(res.previewText);
          copyBtn.textContent = 'Copied';
          setTimeout(() => (copyBtn.textContent = 'Copy'), 1000);
        } catch {
          setNotice('Clipboard unavailable');
        }
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'text-[11px] text-slate-400 hover:text-white cursor-pointer transition-colors';
      saveBtn.textContent = 'Save';
      saveBtn.addEventListener('click', async () => {
        const res = state.results.get(stack.id);
        if (!res || res.status !== 'done') return;
        const name = `${stack.name.toLowerCase().replace(/\s+/g, '-')}.txt`;
        if (res.outputOpfsPath) await streamDownloadOpfsFile(res.outputOpfsPath, name);
        else downloadTextFile(res.previewText, name);
      });

      actions.append(pagerWrap, copyBtn, saveBtn);
      top.append(left, actions);

      const pre = document.createElement('pre');
      pre.className =
        'flex-1 p-4 font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-all fast-scroll text-slate-100';

      pane.append(top, pre);
      outputsHost.append(pane);
      outputRefs.set(stack.id, { nm, meta, pre, pagerWrap });
      updateOutputPane(stack.id);
    }
  }

  function updateOutputPane(stackId: string): void {
    const refs = outputRefs.get(stackId);
    const stack = state.stacks.find((s) => s.id === stackId);
    if (!refs || !stack) return;

    const res = state.results.get(stackId);
    const offset = state.previewOffsets.get(stackId) ?? 0;
    refs.nm.textContent = state.stacks.length > 1 ? `${stack.name} Output` : 'Output';

    if (res?.status === 'running') {
      refs.meta.textContent = `Chunk ${res.currentChunk}/${res.totalChunks}`;
      refs.pre.classList.remove('text-amber-300');
      refs.pre.textContent = `Processing ${formatByteSize(res.bytesProcessed)} / ${formatByteSize(res.totalBytes)}…`;
      refs.pagerWrap.innerHTML = '';
      return;
    }

    if (!res) {
      refs.meta.textContent = '0 B';
      refs.pre.textContent = '';
      refs.pagerWrap.innerHTML = '';
      return;
    }

    refs.meta.textContent =
      res.elapsedMs > 0.2
        ? `${formatByteSize(res.outputBytes)} · ${res.elapsedMs.toFixed(1)} ms`
        : formatByteSize(res.outputBytes);
    refs.pre.classList.toggle('text-amber-300', Boolean(res.error));
    refs.pre.textContent = res.error ?? res.previewText;

    refs.pagerWrap.innerHTML = '';
    if (res.outputOpfsPath && res.outputBytes > PREVIEW_WINDOW_BYTES) {
      const opfsPath = res.outputOpfsPath;
      const mkPageBtn = (txt: string, disabled: boolean, nextOff: number) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.disabled = disabled;
        b.className = 'text-[11px] text-slate-400 hover:text-white disabled:opacity-30 cursor-pointer';
        b.textContent = txt;
        b.addEventListener('click', async () => {
          const text = await readOpfsPreviewWindow(opfsPath, nextOff);
          state.previewOffsets.set(stackId, nextOff);
          state.results.set(stackId, { ...res, previewText: text });
          updateOutputPane(stackId);
        });
        return b;
      };
      refs.pagerWrap.append(
        mkPageBtn('← 64K', offset === 0, Math.max(0, offset - PREVIEW_WINDOW_BYTES)),
        mkPageBtn('64K →', offset + PREVIEW_WINDOW_BYTES >= res.outputBytes, offset + PREVIEW_WINDOW_BYTES)
      );
    }
  }

  async function refreshOpfsTree(): Promise<void> {
    const treeHost = document.getElementById('wb-opfs-tree');
    const meterLabel = document.getElementById('wb-opfs-meter-label');
    const meterFill = document.getElementById('wb-opfs-meter-fill') as HTMLElement | null;

    const [{ entries, totalSize }, usedBytes] = await Promise.all([
      listOpfsInputTree(),
      getUsedStorageBytes(),
    ]);

    if (meterLabel) meterLabel.textContent = `${formatByteSize(totalSize)} / 8 GB`;
    if (meterFill) {
      const pct = Math.min(100, (Math.max(totalSize, usedBytes) / MAX_WORKBENCH_BYTES) * 100);
      meterFill.style.width = `${totalSize > 0 ? Math.max(2, pct) : 0}%`;
    }
    if (!treeHost) return;
    treeHost.innerHTML = '';

    if (entries.length === 0) {
      treeHost.innerHTML = '<p class="text-xs text-slate-500 py-4 text-center">No files loaded</p>';
      return;
    }

    const renderNode = (node: OpfsFileEntry, depth: number): HTMLElement => {
      const wrap = document.createElement('div');
      wrap.style.paddingLeft = `${depth * 10}px`;
      const active = state.sourceMode === 'opfs' && state.selectedOpfsPath === node.path;
      const row = document.createElement('div');
      row.className =
        'flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 text-xs ' +
        (active ? 'bg-white/[0.11] text-white font-medium' : 'text-slate-400 hover:text-white hover:bg-white/[0.04]');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'truncate flex-1 text-left cursor-pointer';
      btn.textContent = node.kind === 'directory' ? `${node.name}/` : node.name;
      if (node.kind === 'file') {
        btn.addEventListener('click', () => {
          state.sourceMode = 'opfs';
          state.selectedOpfsPath = node.path;
          state.selectedOpfsSize = node.size;
          void refreshOpfsTree();
          runAllStacks();
        });
      }

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'text-slate-500 hover:text-white px-1 cursor-pointer';
      del.textContent = '×';
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        await deleteOpfsEntry(node.path);
        if (state.selectedOpfsPath === node.path) {
          state.sourceMode = 'text';
          state.selectedOpfsPath = null;
          state.selectedOpfsSize = 0;
        }
        await refreshOpfsTree();
        runAllStacks();
      });

      row.append(btn, del);
      wrap.append(row);
      if (node.children) {
        for (const c of node.children) wrap.append(renderNode(c, depth + 1));
      }
      return wrap;
    };

    for (const e of entries) treeHost.append(renderNode(e, 0));
  }

  async function refreshSavedList(): Promise<void> {
    const host = document.getElementById('wb-saved-list');
    if (!host) return;
    state.recipes = await listSavedRecipes('main');
    host.innerHTML = '';

    if (state.recipes.length === 0) {
      host.innerHTML = '<p class="text-xs text-slate-500 py-4 text-center">Nothing saved yet</p>';
      return;
    }

    for (const rec of state.recipes) {
      const row = document.createElement('div');
      row.className =
        'rounded-lg hover:bg-white/[0.05] px-2.5 py-2 flex items-center justify-between gap-2 transition-colors';

      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'text-left min-w-0 flex-1 cursor-pointer';
      loadBtn.innerHTML = `<div class="text-xs font-medium text-slate-200 truncate">${rec.name}</div><div class="text-[11px] text-slate-500 truncate">${rec.description || '0 blocks'}</div>`;
      loadBtn.addEventListener('click', () => {
        state.stacks =
          rec.stacks.length > 0
            ? rec.stacks.map((s) => ({
                id: uid('stack'),
                name: s.name,
                blocks: s.blocks.map((b) => ({ ...b, id: uid('blk') })),
              }))
            : [{ id: uid('stack'), name: 'Stack A', blocks: [] }];
        state.activeStackId = state.stacks[0]?.id ?? '';
        if (rec.inputSample) {
          state.sourceMode = 'text';
          state.selectedOpfsPath = null;
          state.inputText = rec.inputSample;
          if (inputTextarea) inputTextarea.value = rec.inputSample;
        }
        renderStacks();
        runAllStacks();
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'text-slate-500 hover:text-white text-xs px-1 cursor-pointer';
      del.textContent = '×';
      del.addEventListener('click', async () => {
        await deleteRecipeFromLocalDb(rec.id);
        await refreshSavedList();
      });

      row.append(loadBtn, del);
      host.append(row);
    }
  }

  const buildWorkbenchDesignDoc = (): ReadableDesignDocument => ({
    version: 1,
    name: 'Readable Workbench Design',
    inputs: [{ id: 'in-1', kind: 'input', title: 'Input 1', x: 80, y: 100, text: state.inputText }],
    stacks: state.stacks.map((s, idx) => ({
      id: s.id,
      kind: 'stack',
      title: s.name,
      x: 420,
      y: 100 + idx * 180,
      sourceId: 'in-1',
      inlineText: '',
      blocks: s.blocks,
    })),
  });

  document.getElementById('wb-export-json')?.addEventListener('click', () => {
    downloadTextFile(serializeDesignToJson(buildWorkbenchDesignDoc()), 'readable-design.json');
  });
  document.getElementById('wb-export-toml')?.addEventListener('click', () => {
    downloadTextFile(serializeDesignToToml(buildWorkbenchDesignDoc()), 'readable-design.toml');
  });

  const designInput = document.getElementById('wb-design-input') as HTMLInputElement | null;
  document.getElementById('wb-import-design')?.addEventListener('click', () => designInput?.click());
  designInput?.addEventListener('change', async () => {
    const file = designInput.files?.item(0);
    if (!file) return;
    try {
      const doc = parseDesignDocument(await file.text(), file.name);
      const converted = convertAssemblyToWorkbench([...doc.inputs, ...doc.stacks]);
      state.sourceMode = 'text';
      state.selectedOpfsPath = null;
      state.inputText = converted.inputText;
      state.stacks = converted.stacks;
      state.activeStackId = state.stacks[0]?.id ?? '';
      inputTextarea.value = state.inputText;
      renderStacks();
      runAllStacks();
      setNotice(`Imported ${file.name}`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Invalid design file');
    } finally {
      designInput.value = '';
    }
  });

  async function ingestFiles(files: FileList): Promise<void> {
    for (let i = 0; i < files.length; i += 1) {
      const file = files.item(i);
      if (!file) continue;
      setNotice(`Loading ${file.name}…`);
      const { opfsPath, size } = await ingestFileToOpfs(file);

      if (file.name.toLowerCase().endsWith('.zip')) {
        setNotice(`Extracting ${file.name}…`);
        const { extractedPaths } = await engine.extractZipArchive(
          opfsPath,
          file.name.replace(/\.zip$/i, '')
        );
        if (extractedPaths[0]) {
          state.sourceMode = 'opfs';
          state.selectedOpfsPath = extractedPaths[0];
          const tree = await listOpfsInputTree();
          const findSz = (nodes: OpfsFileEntry[], p: string): number => {
            for (const n of nodes) {
              if (n.path === p) return n.size;
              if (n.children) {
                const sub = findSz(n.children, p);
                if (sub >= 0) return sub;
              }
            }
            return 0;
          };
          state.selectedOpfsSize = findSz(tree.entries, extractedPaths[0]);
        }
        setNotice(`Extracted ${extractedPaths.length} files`);
      } else {
        state.sourceMode = 'opfs';
        state.selectedOpfsPath = opfsPath;
        state.selectedOpfsSize = size;
        setNotice(`Loaded ${file.name}`);
      }
    }
    await refreshOpfsTree();
    runAllStacks();
  }

  inputSection?.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
      inputSection.classList.add('dropzone-active');
    }
  });
  inputSection?.addEventListener('dragleave', () => inputSection.classList.remove('dropzone-active'));
  inputSection?.addEventListener('drop', async (e) => {
    inputSection.classList.remove('dropzone-active');
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      await ingestFiles(e.dataTransfer.files);
    }
  });

  inputTextarea.addEventListener('input', () => {
    state.sourceMode = 'text';
    state.inputText = inputTextarea.value;
    if (!inputRafPending) {
      inputRafPending = true;
      requestAnimationFrame(() => {
        inputRafPending = false;
        runAllStacks();
      });
    }
  });

  document.getElementById('wb-clear-input')?.addEventListener('click', () => {
    state.sourceMode = 'text';
    state.selectedOpfsPath = null;
    state.inputText = '';
    inputTextarea.value = '';
    runAllStacks();
  });

  document.getElementById('wb-switch-text')?.addEventListener('click', () => {
    state.sourceMode = 'text';
    state.selectedOpfsPath = null;
    runAllStacks();
  });

  const fileInput = document.getElementById('wb-file-input') as HTMLInputElement | null;
  const folderInput = document.getElementById('wb-folder-input') as HTMLInputElement | null;
  document.getElementById('wb-open-file')?.addEventListener('click', () => fileInput?.click());
  document.getElementById('wb-rail-file')?.addEventListener('click', () => fileInput?.click());

  fileInput?.addEventListener('change', async () => {
    if (fileInput.files?.length) {
      await ingestFiles(fileInput.files);
      fileInput.value = '';
    }
  });

  document.getElementById('wb-rail-folder')?.addEventListener('click', async () => {
    try {
      const ingested = await ingestDirectoryPickerToOpfs();
      if (ingested[0]) {
        state.sourceMode = 'opfs';
        state.selectedOpfsPath = ingested[0].path;
        state.selectedOpfsSize = ingested[0].size;
      }
      await refreshOpfsTree();
      runAllStacks();
    } catch {
      folderInput?.click();
    }
  });

  folderInput?.addEventListener('change', async () => {
    if (folderInput.files?.length) {
      const ingested = await ingestWebkitDirectoryFiles(folderInput.files);
      if (ingested[0]) {
        state.sourceMode = 'opfs';
        state.selectedOpfsPath = ingested[0].path;
        state.selectedOpfsSize = ingested[0].size;
      }
      folderInput.value = '';
      await refreshOpfsTree();
      runAllStacks();
    }
  });

  document.getElementById('wb-clear-opfs')?.addEventListener('click', async () => {
    await clearOpfsInputs();
    state.sourceMode = 'text';
    state.selectedOpfsPath = null;
    state.selectedOpfsSize = 0;
    await refreshOpfsTree();
    runAllStacks();
  });

  document.getElementById('wb-add-stack')?.addEventListener('click', () => {
    const letter = String.fromCharCode(65 + (state.stacks.length % 26));
    const ns: StackConfig = { id: uid('stack'), name: `Stack ${letter}`, blocks: [] };
    state.stacks.push(ns);
    state.activeStackId = ns.id;
    renderStacks();
    ensureOutputShells();
    runSingleStack(ns.id);
  });

  const saveInput = document.getElementById('wb-save-name') as HTMLInputElement | null;
  document.getElementById('wb-save-btn')?.addEventListener('click', async () => {
    const name = saveInput?.value.trim() || `Stack (${new Date().toLocaleTimeString()})`;
    const desc = state.stacks
      .map((s) => s.blocks.map((b) => getOperatorDef(b.operator).shortCode).join(' → ') || 'Passthrough')
      .join(' | ');
    await saveRecipeToLocalDb({
      name,
      description: desc,
      route: 'main',
      inputSample: state.inputText.slice(0, 2000),
      stacks: state.stacks,
    });
    if (saveInput) saveInput.value = '';
    await refreshSavedList();
  });

  renderPalette();
  renderStacks();
  runAllStacks();
}

function initPlayground(): void {
  const viewport = document.getElementById('pg-viewport');
  const world = document.getElementById('pg-world');
  const wiresSvg = document.getElementById('pg-wires') as SVGSVGElement | null;
  const nodesLayer = document.getElementById('pg-nodes');
  const emptyHint = document.getElementById('pg-empty-hint');
  if (!viewport || !world || !wiresSvg || !nodesLayer) return;

  interface MountedInputDom {
    kind: 'input';
    posEl: HTMLElement;
    cardEl: HTMLElement;
    outPort: HTMLElement;
  }
  interface MountedStackDom {
    kind: 'stack';
    posEl: HTMLElement;
    cardEl: HTMLElement;
    inPort: HTMLElement;
    outPort: HTMLElement;
    srcSelect: HTMLSelectElement;
    inlineWrap: HTMLElement;
    chainEl: HTMLElement;
    outPre: HTMLElement;
    outMeta: HTMLElement;
  }
  type MountedDom = MountedInputDom | MountedStackDom;

  const engine = new ParallelStackEngine();
  let nodes: AssemblyNode[] = [];
  let activeStackId: string | null = null;
  const mounted = new Map<string, MountedDom>();
  const results = new Map<string, StackExecutionResult>();

  let panX = 0;
  let panY = 0;
  let zoom = 1;
  let worldRaf = false;
  let activeWireDrag: { fromId: string; toWorldX: number; toWorldY: number } | null = null;

  const resizeObserver = new ResizeObserver(() => requestAnimationFrame(drawWires));

  const showToast = (msg: string): void => {
    const t = document.getElementById('pg-toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.remove('hidden');
    animate(t, { opacity: [0, 1], y: [8, 0] }, { type: spring, stiffness: 420, damping: 30 });
    setTimeout(() => t.classList.add('hidden'), 2200);
  };

  const closeAllPopovers = (): void => {
    document.querySelectorAll<HTMLElement>('[data-popover]').forEach((p) => p.classList.add('hidden'));
  };

  const togglePopover = (id: string): void => {
    const target = document.getElementById(id);
    if (!target) return;
    const willOpen = target.classList.contains('hidden');
    closeAllPopovers();
    if (willOpen) {
      target.classList.remove('hidden');
      animate(
        target,
        { opacity: [0, 1], y: [-8, 0], scale: [0.96, 1] },
        { type: spring, stiffness: 440, damping: 30 }
      );
    }
  };

  const clientToWorld = (clientX: number, clientY: number) => {
    const rect = viewport.getBoundingClientRect();
    return { x: (clientX - rect.left - panX) / zoom, y: (clientY - rect.top - panY) / zoom };
  };

  const scheduleWorldTransform = (): void => {
    if (worldRaf) return;
    worldRaf = true;
    requestAnimationFrame(() => {
      worldRaf = false;
      world.style.transform = `translate3d(${panX}px, ${panY}px, 0) scale(${zoom})`;
      const zl = document.getElementById('pg-zoom-label');
      if (zl) zl.textContent = `${Math.round(zoom * 100)}%`;
      drawWires();
    });
  };

  const updateEmptyState = (): void => {
    emptyHint?.classList.toggle('hidden', nodes.length > 0);
  };

  const wouldCreateCycle = (targetStackId: string, candidateSourceId: string): boolean => {
    if (targetStackId === candidateSourceId) return true;
    let cursor: string | null = candidateSourceId;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === targetStackId) return true;
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const up = nodes.find((n): n is AssemblyStackNode => n.kind === 'stack' && n.id === cursor);
      cursor = up?.sourceId ?? null;
    }
    return false;
  };

  const setSelectedStack = (nextId: string | null): void => {
    activeStackId = nextId;
    for (const [id, dom] of mounted.entries()) {
      if (dom.kind === 'stack') {
        dom.cardEl.style.borderColor =
          id === nextId ? 'rgba(255, 255, 255, 0.34)' : 'rgba(255, 255, 255, 0.13)';
      }
    }
  };

  function syncAllSourceSelects(): void {
    for (const n of nodes) {
      if (n.kind !== 'stack') continue;
      const dom = mounted.get(n.id);
      if (!dom || dom.kind !== 'stack') continue;

      dom.srcSelect.innerHTML = '';
      const ownOpt = document.createElement('option');
      ownOpt.value = '';
      ownOpt.textContent = 'Own input';
      ownOpt.className = 'bg-[#0e1219] text-white';
      dom.srcSelect.append(ownOpt);

      for (const cand of nodes) {
        if (cand.id === n.id || (cand.kind === 'stack' && wouldCreateCycle(n.id, cand.id))) continue;
        const opt = document.createElement('option');
        opt.value = cand.id;
        opt.textContent = `← ${cand.title}`;
        opt.className = 'bg-[#0e1219] text-white';
        if (n.sourceId === cand.id) opt.selected = true;
        dom.srcSelect.append(opt);
      }

      dom.inlineWrap.classList.toggle('hidden', Boolean(n.sourceId));
      dom.inPort.style.backgroundColor = n.sourceId ? '#ffffff' : 'rgba(255,255,255,0.22)';
    }
  }

  function resolveLiveInputForStack(stack: AssemblyStackNode): string {
    if (stack.sourceId) {
      const src = nodes.find((n) => n.id === stack.sourceId);
      if (src?.kind === 'input') return src.text;
      if (src?.kind === 'stack') {
        const upRes = results.get(src.id);
        return upRes && !upRes.error ? upRes.previewText : '';
      }
    }
    return stack.inlineText;
  }

  function propagateFromSource(sourceId: string): void {
    for (const n of nodes) {
      if (n.kind === 'stack' && n.sourceId === sourceId) executeStackNode(n);
    }
  }

  function updateStackOutputDom(stackId: string): void {
    const dom = mounted.get(stackId);
    if (!dom || dom.kind !== 'stack') return;
    const res = results.get(stackId);
    if (!res) {
      dom.outPre.textContent = '';
      dom.outMeta.textContent = '0 B';
      return;
    }
    dom.outPre.textContent = res.error ?? res.previewText;
    dom.outPre.classList.toggle('text-amber-300', Boolean(res.error));
    dom.outMeta.textContent = res.error ? 'Error' : formatByteSize(res.outputBytes);
  }

  function executeStackNode(stack: AssemblyStackNode): void {
    const text = resolveLiveInputForStack(stack);
    if (stack.blocks.length === 0) {
      const bytes = utf8Encoder.encode(text).byteLength;
      results.set(stack.id, {
        stackId: stack.id,
        status: 'done',
        currentChunk: 1,
        totalChunks: 1,
        bytesProcessed: bytes,
        totalBytes: bytes,
        outputBytes: bytes,
        elapsedMs: 0,
        previewText: text,
        outputOpfsPath: null,
        error: null,
      });
      updateStackOutputDom(stack.id);
      drawWires();
      propagateFromSource(stack.id);
      return;
    }

    engine.executeStack({ id: stack.id, name: stack.title, blocks: stack.blocks }, { kind: 'text', text }, (res) => {
      results.set(stack.id, res);
      updateStackOutputDom(stack.id);
      drawWires();
      if (res.status === 'done') propagateFromSource(stack.id);
    });
  }

  const getPortWorldCenter = (portEl: HTMLElement) => {
    const worldRect = world.getBoundingClientRect();
    const portRect = portEl.getBoundingClientRect();
    return {
      x: (portRect.left + portRect.width * 0.5 - worldRect.left) / zoom,
      y: (portRect.top + portRect.height * 0.5 - worldRect.top) / zoom,
    };
  };

  function drawWires(): void {
    if (!wiresSvg) return;
    wiresSvg.innerHTML = '';

    for (const n of nodes) {
      if (n.kind !== 'stack' || !n.sourceId) continue;
      const srcDom = mounted.get(n.sourceId);
      const dstDom = mounted.get(n.id);
      if (!srcDom || !dstDom || dstDom.kind !== 'stack') continue;

      const p1 = getPortWorldCenter(srcDom.outPort);
      const p2 = getPortWorldCenter(dstDom.inPort);
      const dx = Math.max(56, Math.abs(p2.x - p1.x) * 0.45);
      const d = `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`;

      const srcNode = nodes.find((c) => c.id === n.sourceId);
      const hasFlow =
        srcNode?.kind === 'input' ? srcNode.text.length > 0 : (results.get(n.sourceId)?.outputBytes ?? 0) > 0;

      const base = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      base.setAttribute('d', d);
      base.setAttribute('fill', 'none');
      base.setAttribute('stroke', hasFlow ? 'rgba(255, 255, 255, 0.28)' : 'rgba(255, 255, 255, 0.13)');
      base.setAttribute('stroke-width', '1.75');
      wiresSvg.append(base);

      if (hasFlow) {
        const pulse = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        pulse.setAttribute('d', d);
        pulse.setAttribute('fill', 'none');
        pulse.setAttribute('stroke', 'rgba(255, 255, 255, 0.85)');
        pulse.setAttribute('stroke-width', '1.5');
        pulse.setAttribute('class', 'wire-flowing');
        wiresSvg.append(pulse);
      }
    }

    if (activeWireDrag) {
      const srcDom = mounted.get(activeWireDrag.fromId);
      if (srcDom) {
        const p1 = getPortWorldCenter(srcDom.outPort);
        const p2 = { x: activeWireDrag.toWorldX, y: activeWireDrag.toWorldY };
        const dx = Math.max(48, Math.abs(p2.x - p1.x) * 0.45);
        const live = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        live.setAttribute('d', `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`);
        live.setAttribute('fill', 'none');
        live.setAttribute('stroke', 'rgba(255, 255, 255, 0.75)');
        live.setAttribute('stroke-width', '1.75');
        live.setAttribute('stroke-dasharray', '4 4');
        wiresSvg.append(live);
      }
    }
  }

  function bindSmoothNodeDrag(posEl: HTMLElement, cardEl: HTMLElement, node: AssemblyNode): void {
    let dragging = false;
    let startClientX = 0;
    let startClientY = 0;
    let startNodeX = 0;
    let startNodeY = 0;
    let moveRaf = false;

    cardEl.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('input, textarea, select, button, [data-no-drag]')) return;
      e.stopPropagation();
      closeAllPopovers();
      if (node.kind === 'stack') setSelectedStack(node.id);
      dragging = true;
      startClientX = e.clientX;
      startClientY = e.clientY;
      startNodeX = node.x;
      startNodeY = node.y;
      cardEl.setPointerCapture(e.pointerId);
      cardEl.style.cursor = 'grabbing';
    });

    cardEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      node.x = startNodeX + (e.clientX - startClientX) / zoom;
      node.y = startNodeY + (e.clientY - startClientY) / zoom;
      if (!moveRaf) {
        moveRaf = true;
        requestAnimationFrame(() => {
          moveRaf = false;
          posEl.style.transform = `translate3d(${node.x}px, ${node.y}px, 0)`;
          drawWires();
        });
      }
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      cardEl.style.cursor = '';
    };
    cardEl.addEventListener('pointerup', endDrag);
    cardEl.addEventListener('pointercancel', endDrag);
    cardEl.addEventListener('lostpointercapture', endDrag);
  }

  function bindOutputPortWireDrag(portBtn: HTMLElement, fromNodeId: string): void {
    portBtn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      const pt = clientToWorld(e.clientX, e.clientY);
      activeWireDrag = { fromId: fromNodeId, toWorldX: pt.x, toWorldY: pt.y };
      portBtn.setPointerCapture(e.pointerId);
      drawWires();
    });

    portBtn.addEventListener('pointermove', (e) => {
      if (!activeWireDrag || activeWireDrag.fromId !== fromNodeId) return;
      const pt = clientToWorld(e.clientX, e.clientY);
      activeWireDrag.toWorldX = pt.x;
      activeWireDrag.toWorldY = pt.y;
      requestAnimationFrame(drawWires);
    });

    const finishWire = (e: PointerEvent, cancelled: boolean) => {
      if (!activeWireDrag || activeWireDrag.fromId !== fromNodeId) return;
      activeWireDrag = null;
      if (!cancelled) {
        const hit = document
          .elementsFromPoint(e.clientX, e.clientY)
          .find((el) => (el as HTMLElement).dataset?.stackTarget) as HTMLElement | undefined;
        const targetStackId = hit?.dataset.stackTarget;
        if (targetStackId && targetStackId !== fromNodeId) {
          const targetStack = nodes.find(
            (n): n is AssemblyStackNode => n.kind === 'stack' && n.id === targetStackId
          );
          if (targetStack) {
            if (wouldCreateCycle(targetStack.id, fromNodeId)) showToast('Cannot create feedback loop');
            else {
              targetStack.sourceId = fromNodeId;
              syncAllSourceSelects();
              executeStackNode(targetStack);
            }
          }
        }
      }
      drawWires();
    };

    portBtn.addEventListener('pointerup', (e) => finishWire(e, false));
    portBtn.addEventListener('pointercancel', (e) => finishWire(e, true));
  }

  function renderStackBlocksOnly(stack: AssemblyStackNode, animatedBlockId?: string): void {
    const dom = mounted.get(stack.id);
    if (!dom || dom.kind !== 'stack') return;
    dom.chainEl.innerHTML = '';

    if (stack.blocks.length === 0) {
      const passthrough = document.createElement('span');
      passthrough.className = 'text-xs text-slate-500 px-2 select-none';
      passthrough.textContent = '0 blocks (passthrough)';
      dom.chainEl.append(passthrough);
      return;
    }

    stack.blocks.forEach((blk, idx) => {
      if (idx > 0) {
        const arr = document.createElement('span');
        arr.className = 'text-slate-600 text-xs select-none';
        arr.textContent = '→';
        dom.chainEl.append(arr);
      }

      const def = getOperatorDef(blk.operator);
      const pill = document.createElement('div');
      pill.dataset.noDrag = 'true';
      pill.className =
        'rounded-full bg-white/[0.06] border border-white/10 pl-3 pr-2 py-1 inline-flex items-center gap-2';

      const lbl = document.createElement('span');
      lbl.className = 'text-xs font-medium text-slate-100';
      lbl.textContent = def.shortCode;
      lbl.title = def.name;

      const sw = createLiquidDirectionSwitch({
        initial: blk.direction,
        widthClass: 'w-[64px]',
        heightClass: 'h-5.5',
        title: def.name,
        onChange: (dir) => {
          blk.direction = dir;
          executeStackNode(stack);
        },
      });

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'text-slate-500 hover:text-white text-xs px-0.5 cursor-pointer';
      rm.textContent = '×';
      rm.addEventListener('click', (e) => {
        e.stopPropagation();
        stack.blocks = stack.blocks.filter((b) => b.id !== blk.id);
        renderStackBlocksOnly(stack);
        executeStackNode(stack);
      });

      pill.append(lbl, sw, rm);
      dom.chainEl.append(pill);

      if (animatedBlockId === blk.id) {
        animate(pill, { scale: [0.86, 1], opacity: [0, 1] }, { type: spring, stiffness: 440, damping: 28 });
      }
    });
  }

  function mountInputNode(node: AssemblyInputNode, animateIn: boolean): void {
    if (!nodesLayer) return;
    const posEl = document.createElement('div');
    posEl.className = 'absolute top-0 left-0 will-change-transform';
    posEl.style.transform = `translate3d(${node.x}px, ${node.y}px, 0)`;

    const cardEl = document.createElement('div');
    cardEl.dataset.nodeCard = node.id;
    cardEl.className = 'relative w-[276px] rounded-2xl glass-node p-3.5 flex flex-col gap-2.5 cursor-grab';

    const header = document.createElement('div');
    header.className = 'flex items-center justify-between gap-2';

    const titleIn = document.createElement('input');
    titleIn.type = 'text';
    titleIn.value = node.title;
    titleIn.className = 'bg-transparent text-xs font-medium text-white focus:outline-none min-w-0 flex-1';
    titleIn.addEventListener('input', () => {
      node.title = titleIn.value;
      syncAllSourceSelects();
    });

    const rightBtns = document.createElement('div');
    rightBtns.className = 'flex items-center gap-1 shrink-0';

    const branchBtn = document.createElement('button');
    branchBtn.type = 'button';
    branchBtn.className =
      'rounded-full bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 px-2.5 py-0.5 text-[11px] text-slate-200 hover:text-white transition-colors cursor-pointer';
    branchBtn.textContent = '→ + Stack';
    branchBtn.addEventListener('click', () => {
      const siblings = nodes.filter((n) => n.kind === 'stack' && n.sourceId === node.id).length;
      spawnStackNode({ x: node.x + 336, y: node.y + siblings * 176, sourceId: node.id });
    });

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'text-slate-500 hover:text-white text-xs px-1 cursor-pointer';
    rmBtn.textContent = '×';
    rmBtn.addEventListener('click', () => removeNodeById(node.id));

    rightBtns.append(branchBtn, rmBtn);
    header.append(titleIn, rightBtns);

    const ta = document.createElement('textarea');
    ta.rows = 4;
    ta.spellcheck = false;
    ta.value = node.text;
    ta.placeholder = 'Type or paste input…';
    ta.className =
      'w-full rounded-xl bg-black/35 border border-white/[0.08] p-2.5 font-mono text-xs text-slate-100 placeholder:text-slate-600 resize-y focus:outline-none focus:border-white/25 fast-scroll';
    ta.addEventListener('input', () => {
      node.text = ta.value;
      drawWires();
      propagateFromSource(node.id);
    });

    const outPort = document.createElement('button');
    outPort.type = 'button';
    outPort.dataset.noDrag = 'true';
    outPort.title = 'Drag wire to a Stack';
    outPort.className =
      'absolute -right-2 top-11 h-4 w-4 rounded-full bg-white border-2 border-[#07090d] shadow hover:scale-125 transition-transform cursor-crosshair';

    bindOutputPortWireDrag(outPort, node.id);
    bindSmoothNodeDrag(posEl, cardEl, node);

    cardEl.append(header, ta, outPort);
    posEl.append(cardEl);
    nodesLayer.append(posEl);
    resizeObserver.observe(cardEl);
    mounted.set(node.id, { kind: 'input', posEl, cardEl, outPort });

    if (animateIn) {
      animate(cardEl, { opacity: [0, 1], scale: [0.92, 1] }, { type: spring, stiffness: 420, damping: 28 });
    }
  }

  function mountStackNode(node: AssemblyStackNode, animateIn: boolean): void {
    if (!nodesLayer) return;
    const posEl = document.createElement('div');
    posEl.className = 'absolute top-0 left-0 will-change-transform';
    posEl.style.transform = `translate3d(${node.x}px, ${node.y}px, 0)`;

    const cardEl = document.createElement('div');
    cardEl.dataset.nodeCard = node.id;
    cardEl.dataset.stackTarget = node.id;
    cardEl.className =
      'relative min-w-[530px] max-w-[880px] rounded-2xl glass-node p-3.5 flex flex-col gap-3 cursor-grab';

    const header = document.createElement('div');
    header.className = 'flex items-center justify-between gap-3';

    const leftH = document.createElement('div');
    leftH.className = 'flex items-center gap-2 min-w-0';
    const titleIn = document.createElement('input');
    titleIn.type = 'text';
    titleIn.value = node.title;
    titleIn.className = 'bg-transparent text-xs font-medium text-white focus:outline-none w-24';
    titleIn.addEventListener('input', () => {
      node.title = titleIn.value;
      syncAllSourceSelects();
    });

    const srcSelect = document.createElement('select');
    srcSelect.className =
      'rounded-full bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 px-2.5 py-0.5 text-[11px] text-slate-200 focus:outline-none transition-colors cursor-pointer';
    srcSelect.addEventListener('change', () => {
      node.sourceId = srcSelect.value || null;
      syncAllSourceSelects();
      executeStackNode(node);
      requestAnimationFrame(drawWires);
    });
    leftH.append(titleIn, srcSelect);

    const rightH = document.createElement('div');
    rightH.className = 'flex items-center gap-1.5 shrink-0';

    const opSelect = document.createElement('select');
    opSelect.className =
      'rounded-full bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 px-2.5 py-0.5 text-[11px] text-white focus:outline-none transition-colors cursor-pointer';
    const placeholderOpt = document.createElement('option');
    placeholderOpt.value = '';
    placeholderOpt.textContent = '+ Block';
    placeholderOpt.className = 'bg-[#0e1219] text-white';
    opSelect.append(placeholderOpt);
    for (const def of OPERATOR_DEFINITIONS) {
      const o = document.createElement('option');
      o.value = def.id;
      o.textContent = def.name;
      o.className = 'bg-[#0e1219] text-white';
      opSelect.append(o);
    }
    opSelect.addEventListener('change', () => {
      const opId = opSelect.value as OperatorId | '';
      if (!opId) return;
      const nb: StackBlock = { id: uid('blk'), operator: opId, direction: 'encode' };
      node.blocks.push(nb);
      opSelect.value = '';
      setSelectedStack(node.id);
      renderStackBlocksOnly(node, nb.id);
      executeStackNode(node);
    });

    const chainNextBtn = document.createElement('button');
    chainNextBtn.type = 'button';
    chainNextBtn.className =
      'rounded-full bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 px-2.5 py-0.5 text-[11px] text-slate-300 hover:text-white transition-colors cursor-pointer';
    chainNextBtn.textContent = '→ Chain';
    chainNextBtn.addEventListener('click', () => {
      spawnStackNode({ x: node.x + (cardEl.offsetWidth || 540) + 72, y: node.y, sourceId: node.id });
    });

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'text-slate-500 hover:text-white text-xs px-1 cursor-pointer';
    rmBtn.textContent = '×';
    rmBtn.addEventListener('click', () => removeNodeById(node.id));

    rightH.append(opSelect, chainNextBtn, rmBtn);
    header.append(leftH, rightH);

    const flowRow = document.createElement('div');
    flowRow.className = 'flex items-stretch gap-2.5';

    const inlineWrap = document.createElement('div');
    inlineWrap.className = 'w-[156px] shrink-0 flex';
    const inlineTextarea = document.createElement('textarea');
    inlineTextarea.rows = 3;
    inlineTextarea.spellcheck = false;
    inlineTextarea.value = node.inlineText;
    inlineTextarea.placeholder = 'Input…';
    inlineTextarea.className =
      'w-full rounded-xl bg-black/35 border border-white/[0.08] p-2 font-mono text-xs text-slate-100 placeholder:text-slate-600 resize-none focus:outline-none focus:border-white/25 fast-scroll';
    inlineTextarea.addEventListener('input', () => {
      node.inlineText = inlineTextarea.value;
      executeStackNode(node);
    });
    inlineWrap.append(inlineTextarea);

    const chainEl = document.createElement('div');
    chainEl.className =
      'flex-1 min-w-[180px] rounded-xl bg-white/[0.025] border border-white/[0.07] px-2.5 py-2 flex flex-wrap items-center gap-1.5';

    const outBox = document.createElement('div');
    outBox.className =
      'w-[204px] shrink-0 rounded-xl bg-black/35 border border-white/[0.08] p-2.5 flex flex-col justify-between gap-1';
    const outHead = document.createElement('div');
    outHead.className = 'flex items-center justify-between text-[10px] text-slate-500';
    const outMeta = document.createElement('span');
    outMeta.className = 'font-mono tabular-nums';
    outMeta.textContent = '0 B';
    outHead.innerHTML = '<span>Output</span>';
    outHead.append(outMeta);

    const outPre = document.createElement('pre');
    outPre.dataset.noDrag = 'true';
    outPre.className =
      'min-h-[40px] max-h-20 font-mono text-xs text-slate-100 whitespace-pre-wrap break-all fast-scroll select-text cursor-text';

    outBox.append(outHead, outPre);
    flowRow.append(inlineWrap, chainEl, outBox);

    const inPort = document.createElement('span');
    inPort.className = 'absolute -left-2 top-11 h-3.5 w-3.5 rounded-full border-2 border-[#07090d] shadow';

    const outPort = document.createElement('button');
    outPort.type = 'button';
    outPort.dataset.noDrag = 'true';
    outPort.title = 'Drag wire to feed into another Stack';
    outPort.className =
      'absolute -right-2 top-11 h-4 w-4 rounded-full bg-white border-2 border-[#07090d] shadow hover:scale-125 transition-transform cursor-crosshair';

    bindOutputPortWireDrag(outPort, node.id);
    bindSmoothNodeDrag(posEl, cardEl, node);

    cardEl.append(header, flowRow, inPort, outPort);
    posEl.append(cardEl);
    nodesLayer.append(posEl);
    resizeObserver.observe(cardEl);

    mounted.set(node.id, {
      kind: 'stack',
      posEl,
      cardEl,
      inPort,
      outPort,
      srcSelect,
      inlineWrap,
      chainEl,
      outPre,
      outMeta,
    });

    renderStackBlocksOnly(node);
    updateStackOutputDom(node.id);

    if (animateIn) {
      animate(cardEl, { opacity: [0, 1], scale: [0.94, 1] }, { type: spring, stiffness: 420, damping: 28 });
    }
  }

  function removeNodeById(id: string): void {
    const dom = mounted.get(id);
    if (dom) {
      resizeObserver.unobserve(dom.cardEl);
      dom.posEl.remove();
      mounted.delete(id);
    }
    engine.disposeStack(id);
    results.delete(id);
    for (const s of nodes) {
      if (s.kind === 'stack' && s.sourceId === id) {
        s.sourceId = null;
        executeStackNode(s);
      }
    }
    nodes = nodes.filter((n) => n.id !== id);
    if (activeStackId === id) activeStackId = nodes.find((n) => n.kind === 'stack')?.id ?? null;
    syncAllSourceSelects();
    setSelectedStack(activeStackId);
    updateEmptyState();
    requestAnimationFrame(drawWires);
  }

  function rebuildAllFromState(): void {
    if (!nodesLayer) return;
    resizeObserver.disconnect();
    nodesLayer.innerHTML = '';
    mounted.clear();
    for (const n of nodes) {
      if (n.kind === 'input') mountInputNode(n, false);
      else mountStackNode(n, false);
    }
    syncAllSourceSelects();
    setSelectedStack(activeStackId);
    updateEmptyState();
    requestAnimationFrame(drawWires);
  }

  function spawnInputNode(pos?: { x: number; y: number }): AssemblyInputNode {
    const count = nodes.filter((n) => n.kind === 'input').length + 1;
    const n: AssemblyInputNode = {
      id: uid('in'),
      kind: 'input',
      title: `Input ${count}`,
      x: pos?.x ?? Math.round((80 - panX) / zoom + (count - 1) * 32),
      y: pos?.y ?? Math.round((95 - panY) / zoom + (count - 1) * 44),
      text: '',
    };
    nodes.push(n);
    mountInputNode(n, true);
    syncAllSourceSelects();
    updateEmptyState();
    requestAnimationFrame(drawWires);
    return n;
  }

  function spawnStackNode(opts?: { x?: number; y?: number; sourceId?: string | null }): AssemblyStackNode {
    const count = nodes.filter((n) => n.kind === 'stack').length;
    const firstInput = nodes.find((n): n is AssemblyInputNode => n.kind === 'input');
    const st: AssemblyStackNode = {
      id: uid('st'),
      kind: 'stack',
      title: `Stack ${String.fromCharCode(65 + (count % 26))}`,
      x: opts?.x ?? Math.round((410 - panX) / zoom),
      y: opts?.y ?? Math.round((95 - panY) / zoom + count * 176),
      sourceId: opts?.sourceId !== undefined ? opts.sourceId : firstInput?.id ?? null,
      inlineText: '',
      blocks: [],
    };
    nodes.push(st);
    mountStackNode(st, true);
    syncAllSourceSelects();
    setSelectedStack(st.id);
    updateEmptyState();
    executeStackNode(st);
    requestAnimationFrame(drawWires);
    return st;
  }

  function bindPalettePointerDrag(btn: HTMLElement, opId: OperatorId, label: string): void {
    let startX = 0;
    let startY = 0;
    let draggingGhost = false;
    let ghostEl: HTMLElement | null = null;
    let hoveredCard: HTMLElement | null = null;

    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      startX = e.clientX;
      startY = e.clientY;
      draggingGhost = false;
      btn.setPointerCapture(e.pointerId);
    });

    btn.addEventListener('pointermove', (e) => {
      if (!btn.hasPointerCapture(e.pointerId)) return;
      if (!draggingGhost && Math.hypot(e.clientX - startX, e.clientY - startY) > 6) {
        draggingGhost = true;
        ghostEl = spawnFloatingGhost(`+ ${label}`);
      }
      if (draggingGhost && ghostEl) {
        ghostEl.style.transform = `translate3d(${e.clientX - 36}px, ${e.clientY - 16}px, 0)`;
        const hit = document
          .elementsFromPoint(e.clientX, e.clientY)
          .find((el) => (el as HTMLElement).dataset?.stackTarget) as HTMLElement | undefined;
        if (hoveredCard && hoveredCard !== hit) hoveredCard.classList.remove('dropzone-active');
        hoveredCard = hit ?? null;
        hoveredCard?.classList.add('dropzone-active');
      }
    });

    const endGesture = (e: PointerEvent, cancelled: boolean): void => {
      hoveredCard?.classList.remove('dropzone-active');
      hoveredCard = null;
      ghostEl?.remove();
      ghostEl = null;
      if (cancelled) {
        draggingGhost = false;
        return;
      }

      let targetStack: AssemblyStackNode | undefined;
      if (draggingGhost) {
        const hit = document
          .elementsFromPoint(e.clientX, e.clientY)
          .find((el) => (el as HTMLElement).dataset?.stackTarget) as HTMLElement | undefined;
        if (hit?.dataset.stackTarget) {
          targetStack = nodes.find(
            (n): n is AssemblyStackNode => n.kind === 'stack' && n.id === hit.dataset.stackTarget
          );
        }
      } else {
        targetStack = nodes.find(
          (n): n is AssemblyStackNode => n.kind === 'stack' && n.id === activeStackId
        );
        if (!targetStack) targetStack = spawnStackNode();
      }
      draggingGhost = false;
      if (!targetStack) return;

      const nb: StackBlock = { id: uid('blk'), operator: opId, direction: 'encode' };
      targetStack.blocks.push(nb);
      setSelectedStack(targetStack.id);
      renderStackBlocksOnly(targetStack, nb.id);
      executeStackNode(targetStack);
    };

    btn.addEventListener('pointerup', (e) => endGesture(e, false));
    btn.addEventListener('pointercancel', (e) => endGesture(e, true));
  }

  const buildDesignDocument = (name = 'Readable Assembly'): ReadableDesignDocument => ({
    version: 1,
    name,
    inputs: nodes.filter((n): n is AssemblyInputNode => n.kind === 'input'),
    stacks: nodes.filter((n): n is AssemblyStackNode => n.kind === 'stack'),
  });

  function loadDesignDocument(doc: ReadableDesignDocument): void {
    engine.disposeAll();
    results.clear();
    nodes = [...doc.inputs, ...doc.stacks];
    activeStackId = doc.stacks[0]?.id ?? null;
    rebuildAllFromState();
    for (const s of doc.stacks) {
      if (!doc.stacks.some((cand) => cand.id === s.sourceId)) executeStackNode(s);
    }
  }

  document.getElementById('pg-add-input')?.addEventListener('click', () => {
    closeAllPopovers();
    spawnInputNode();
  });
  document.getElementById('pg-add-stack')?.addEventListener('click', () => {
    closeAllPopovers();
    spawnStackNode();
  });
  document.getElementById('pg-clear-grid')?.addEventListener('click', () => {
    closeAllPopovers();
    engine.disposeAll();
    results.clear();
    nodes = [];
    activeStackId = null;
    rebuildAllFromState();
  });

  document.getElementById('pg-toggle-ops')?.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePopover('pg-ops-popover');
  });
  document.getElementById('pg-toggle-io')?.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePopover('pg-io-popover');
  });
  document.getElementById('pg-toggle-layouts')?.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePopover('pg-layouts-popover');
    if (!document.getElementById('pg-layouts-popover')?.classList.contains('hidden')) {
      void refreshLayouts();
    }
  });

  document.getElementById('pg-move-workbench')?.addEventListener('click', () => {
    stashWorkbenchHandoff(convertAssemblyToWorkbench(nodes));
    window.location.href = '/main';
  });

  document.getElementById('pg-export-json')?.addEventListener('click', () => {
    downloadTextFile(serializeDesignToJson(buildDesignDocument()), 'readable-assembly.json');
    closeAllPopovers();
    showToast('Exported readable-assembly.json');
  });
  document.getElementById('pg-export-toml')?.addEventListener('click', () => {
    downloadTextFile(serializeDesignToToml(buildDesignDocument()), 'readable-assembly.toml');
    closeAllPopovers();
    showToast('Exported readable-assembly.toml');
  });

  const importFileIn = document.getElementById('pg-import-file') as HTMLInputElement | null;
  document.getElementById('pg-import-btn')?.addEventListener('click', () => importFileIn?.click());
  importFileIn?.addEventListener('change', async () => {
    const file = importFileIn.files?.item(0);
    if (!file) return;
    try {
      loadDesignDocument(parseDesignDocument(await file.text(), file.name));
      closeAllPopovers();
      showToast(`Imported ${file.name}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Invalid design file');
    } finally {
      importFileIn.value = '';
    }
  });

  const opsList = document.getElementById('pg-ops-list');
  if (opsList) {
    for (const def of OPERATOR_DEFINITIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className =
        'rounded-full bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 px-3 py-1.5 text-left flex items-center justify-between gap-2 transition-colors cursor-grab active:cursor-grabbing touch-none';
      btn.innerHTML = `<span class="text-xs text-slate-100">${def.name}</span><span class="font-mono text-[10px] text-slate-400">${def.shortCode}</span>`;
      bindPalettePointerDrag(btn, def.id, def.name);
      opsList.append(btn);
    }
  }

  const layoutsList = document.getElementById('pg-layouts-list');
  const layoutNameIn = document.getElementById('pg-layout-name') as HTMLInputElement | null;

  async function refreshLayouts(): Promise<void> {
    if (!layoutsList) return;
    const saved = await listSavedRecipes('playground');
    layoutsList.innerHTML = '';
    if (saved.length === 0) {
      layoutsList.innerHTML = '<p class="text-xs text-slate-500 py-3 text-center">Nothing saved yet</p>';
      return;
    }
    for (const item of saved) {
      const row = document.createElement('div');
      row.className =
        'rounded-lg hover:bg-white/[0.06] px-2.5 py-1.5 flex items-center justify-between gap-2 transition-colors';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'text-left text-xs text-slate-200 truncate flex-1 cursor-pointer';
      btn.textContent = item.name;
      btn.addEventListener('click', async () => {
        const raw = await loadRawRecipePayload(item.id);
        if (!raw) return;
        try {
          loadDesignDocument(parseDesignDocument(raw, 'saved.json'));
          closeAllPopovers();
        } catch {
          return;
        }
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'text-slate-500 hover:text-white text-xs px-1 cursor-pointer';
      del.textContent = '×';
      del.addEventListener('click', async () => {
        await deleteRecipeFromLocalDb(item.id);
        await refreshLayouts();
      });
      row.append(btn, del);
      layoutsList.append(row);
    }
  }

  document.getElementById('pg-save-layout')?.addEventListener('click', async () => {
    const name = layoutNameIn?.value.trim() || `Assembly (${nodes.length} nodes)`;
    await saveRecipeToLocalDb({
      name,
      description: `${nodes.length} node(s)`,
      route: 'playground',
      inputSample: '',
      stacks: [],
      rawPayloadJson: JSON.stringify(buildDesignDocument(name)),
    });
    if (layoutNameIn) layoutNameIn.value = '';
    await refreshLayouts();
    showToast(`Saved "${name}"`);
  });

  let panning = false;
  let panStartX = 0;
  let panStartY = 0;

  viewport.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('[data-node-card]')) return;
    closeAllPopovers();
    panning = true;
    panStartX = e.clientX - panX;
    panStartY = e.clientY - panY;
    viewport.setPointerCapture(e.pointerId);
    viewport.classList.add('cursor-grabbing');
  });

  viewport.addEventListener('pointermove', (e) => {
    if (!panning) return;
    panX = e.clientX - panStartX;
    panY = e.clientY - panStartY;
    scheduleWorldTransform();
  });

  const stopPan = () => {
    panning = false;
    viewport.classList.remove('cursor-grabbing');
  };
  viewport.addEventListener('pointerup', stopPan);
  viewport.addEventListener('pointercancel', stopPan);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllPopovers();
  });

  viewport.addEventListener(
    'wheel',
    (e) => {
      if ((e.target as HTMLElement).closest('textarea, pre, select')) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        zoom = Math.min(1.5, Math.max(0.55, zoom + (e.deltaY > 0 ? -0.06 : 0.06)));
      } else {
        panX -= e.deltaX;
        panY -= e.deltaY;
      }
      scheduleWorldTransform();
    },
    { passive: false }
  );

  document.getElementById('pg-zoom-in')?.addEventListener('click', () => {
    zoom = Math.min(1.5, zoom + 0.1);
    scheduleWorldTransform();
  });
  document.getElementById('pg-zoom-out')?.addEventListener('click', () => {
    zoom = Math.max(0.55, zoom - 0.1);
    scheduleWorldTransform();
  });
  document.getElementById('pg-zoom-reset')?.addEventListener('click', () => {
    panX = 0;
    panY = 0;
    zoom = 1;
    scheduleWorldTransform();
  });

  updateEmptyState();
}

if (typeof document !== 'undefined') {
  initWorkbench();
  initPlayground();
}
