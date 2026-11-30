import { drizzle, type SqliteRemoteDatabase } from 'drizzle-orm/sqlite-proxy';
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { desc, eq } from 'drizzle-orm';
import type { Database as SqlJsDatabase, SqlValue } from 'sql.js';
import {
  decodeBase64ToBytes,
  uid,
  type OpfsFileEntry,
  type SavedStackRecipe,
  type StackConfig,
  type StackExecutionResult,
  type ZipEntryDescriptor,
} from './core';
import type { WorkerRequest, WorkerResponse } from '../workers/stack.worker';

export const MAX_WORKBENCH_BYTES = 8 * 1024 * 1024 * 1024;
export const PREVIEW_WINDOW_BYTES = 64 * 1024;

const ROOT_DIR = 'readable';
const INPUTS_DIR = 'inputs';
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function isOpfsSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
}

async function getReadableRoot(): Promise<FileSystemDirectoryHandle> {
  if (!isOpfsSupported()) throw new Error('OPFS is not supported in this browser.');
  const opfsRoot = await navigator.storage.getDirectory();
  return opfsRoot.getDirectoryHandle(ROOT_DIR, { create: true });
}

function sanitizeSegment(seg: string): string {
  return seg.replace(/[^a-zA-Z0-9._\- ()]/g, '_').replace(/^\.+$/, '_');
}

export async function resolveOpfsFileHandle(
  relativePath: string,
  create = false
): Promise<FileSystemFileHandle> {
  const root = await getReadableRoot();
  const segments = relativePath
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
  if (segments.length === 0) throw new Error(`Invalid OPFS path: "${relativePath}"`);
  let dir = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(sanitizeSegment(segments[i] ?? 'dir'), { create });
  }
  return dir.getFileHandle(sanitizeSegment(segments[segments.length - 1] ?? 'file.bin'), { create });
}

export async function ingestFileToOpfs(
  file: File,
  subFolder?: string
): Promise<{ opfsPath: string; size: number }> {
  const safeName = sanitizeSegment(file.name || 'upload.txt');
  const relPath = subFolder
    ? `${INPUTS_DIR}/${subFolder.split('/').filter(Boolean).map(sanitizeSegment).join('/')}/${safeName}`
    : `${INPUTS_DIR}/${safeName}`;

  const handle = await resolveOpfsFileHandle(relPath, true);
  const writable = await handle.createWritable();
  try {
    if (typeof file.stream === 'function') {
      const reader = file.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) await writable.write(value as FileSystemWriteChunkType);
      }
    } else {
      await writable.write(await file.arrayBuffer());
    }
  } finally {
    await writable.close();
  }
  return { opfsPath: relPath, size: file.size };
}

export async function ingestDirectoryPickerToOpfs(): Promise<OpfsFileEntry[]> {
  const picker = (
    window as Window & {
      showDirectoryPicker?: (opts?: { mode?: 'read' }) => Promise<FileSystemDirectoryHandle>;
    }
  ).showDirectoryPicker;
  if (typeof picker !== 'function') throw new Error('DIRECTORY_PICKER_UNSUPPORTED');

  const dirHandle = await picker({ mode: 'read' });
  const ingested: OpfsFileEntry[] = [];

  async function walk(current: FileSystemDirectoryHandle, prefix: string): Promise<void> {
    const it = current as unknown as { entries(): AsyncIterableIterator<[string, FileSystemHandle]> };
    for await (const [name, handle] of it.entries()) {
      if (handle.kind === 'file') {
        const file = await (handle as FileSystemFileHandle).getFile();
        const { opfsPath, size } = await ingestFileToOpfs(file, prefix);
        ingested.push({ path: opfsPath, name, size, kind: 'file' });
      } else if (handle.kind === 'directory') {
        await walk(handle as FileSystemDirectoryHandle, `${prefix}/${name}`);
      }
    }
  }

  await walk(dirHandle, sanitizeSegment(dirHandle.name || 'folder'));
  return ingested;
}

export async function ingestWebkitDirectoryFiles(files: FileList): Promise<OpfsFileEntry[]> {
  const ingested: OpfsFileEntry[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files.item(i);
    if (!file) continue;
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? file.name;
    const parts = rel.split('/').filter(Boolean);
    const sub = parts.length > 1 ? parts.slice(0, -1).join('/') : 'folder';
    const { opfsPath, size } = await ingestFileToOpfs(file, sub);
    ingested.push({ path: opfsPath, name: file.name, size, kind: 'file' });
  }
  return ingested;
}

export async function listOpfsInputTree(): Promise<{
  entries: OpfsFileEntry[];
  totalSize: number;
}> {
  if (!isOpfsSupported()) return { entries: [], totalSize: 0 };
  const root = await getReadableRoot();
  const inputsDir = await root.getDirectoryHandle(INPUTS_DIR, { create: true });
  let totalSize = 0;

  async function scan(dir: FileSystemDirectoryHandle, prefix: string): Promise<OpfsFileEntry[]> {
    const nodes: OpfsFileEntry[] = [];
    const it = dir as unknown as { entries(): AsyncIterableIterator<[string, FileSystemHandle]> };
    for await (const [name, handle] of it.entries()) {
      const fullPath = `${prefix}/${name}`;
      if (handle.kind === 'directory') {
        const children = await scan(handle as FileSystemDirectoryHandle, fullPath);
        nodes.push({
          path: fullPath,
          name,
          size: children.reduce((sum, c) => sum + c.size, 0),
          kind: 'directory',
          children,
        });
      } else {
        const file = await (handle as FileSystemFileHandle).getFile();
        totalSize += file.size;
        nodes.push({ path: fullPath, name, size: file.size, kind: 'file' });
      }
    }
    return nodes.sort((a, b) =>
      a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) : a.name.localeCompare(b.name)
    );
  }

  return { entries: await scan(inputsDir, INPUTS_DIR), totalSize };
}

export async function clearOpfsInputs(): Promise<void> {
  if (!isOpfsSupported()) return;
  const root = await getReadableRoot();
  try {
    await root.removeEntry(INPUTS_DIR, { recursive: true });
  } catch {
    return;
  }
  await root.getDirectoryHandle(INPUTS_DIR, { create: true });
}

export async function deleteOpfsEntry(relativePath: string): Promise<void> {
  if (!isOpfsSupported()) return;
  const root = await getReadableRoot();
  const segments = relativePath.split('/').filter(Boolean);
  if (segments.length < 2) return;
  let dir = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(segments[i] ?? '');
  }
  await dir.removeEntry(segments[segments.length - 1] ?? '', { recursive: true });
}

export async function readOpfsPreviewWindow(
  relativePath: string,
  offsetBytes = 0,
  windowBytes = PREVIEW_WINDOW_BYTES
): Promise<string> {
  const handle = await resolveOpfsFileHandle(relativePath, false);
  const file = await handle.getFile();
  const buf = await file
    .slice(offsetBytes, Math.min(file.size, offsetBytes + windowBytes))
    .arrayBuffer();
  return utf8Decoder.decode(buf);
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function streamDownloadOpfsFile(
  relativePath: string,
  suggestedName: string
): Promise<void> {
  const handle = await resolveOpfsFileHandle(relativePath, false);
  const file = await handle.getFile();
  const savePicker = (
    window as Window & {
      showSaveFilePicker?: (opts?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
    }
  ).showSaveFilePicker;

  if (typeof savePicker === 'function') {
    try {
      const dest = await savePicker({ suggestedName });
      const writable = await dest.createWritable();
      await file.stream().pipeTo(writable);
      return;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
    }
  }
  triggerBlobDownload(file, suggestedName);
}

export function downloadTextFile(text: string, filename: string): void {
  triggerBlobDownload(new Blob([text], { type: 'text/plain;charset=utf-8' }), filename);
}

export async function getUsedStorageBytes(): Promise<number> {
  try {
    return (await navigator.storage?.estimate?.())?.usage ?? 0;
  } catch {
    return 0;
  }
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[idx]}`;
}

export const savedStacks = sqliteTable('saved_stacks', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  route: text('route').notNull(),
  inputSample: text('input_sample').notNull(),
  stacksJson: text('stacks_json').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

const dbSchema = { savedStacks };
const IDB_NAME = 'readable_local_sqlite_v2';
const IDB_STORE = 'sqlite_snapshots';
const IDB_KEY = 'primary_db';

interface DbContext {
  sqlite: SqlJsDatabase;
  db: SqliteRemoteDatabase<typeof dbSchema>;
}

let dbPromise: Promise<DbContext> | null = null;

function openIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) {
          req.result.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function loadIdbSnapshot(): Promise<Uint8Array | null> {
  const idb = await openIdb();
  if (!idb) return null;
  return new Promise((resolve) => {
    try {
      const req = idb.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => {
        const v: unknown = req.result;
        resolve(
          v instanceof Uint8Array
            ? v
            : v instanceof ArrayBuffer
            ? new Uint8Array(v)
            : null
        );
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function saveIdbSnapshot(sqlite: SqlJsDatabase): Promise<void> {
  const idb = await openIdb();
  if (!idb) return;
  const exported = sqlite.export();
  await new Promise<void>((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(exported, IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function getLocalDb(): Promise<DbContext> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const [{ default: initSqlJs }, { SQL_WASM_BASE64 }] = await Promise.all([
        import('sql.js'),
        import('./sql-wasm.generated'),
      ]);
      const wasmBytes = decodeBase64ToBytes(SQL_WASM_BASE64);
      const wasmBinary = new ArrayBuffer(wasmBytes.byteLength);
      new Uint8Array(wasmBinary).set(wasmBytes);

      const SQL = await initSqlJs({ wasmBinary });
      const snap = await loadIdbSnapshot();
      const sqlite = snap ? new SQL.Database(snap) : new SQL.Database();

      sqlite.run(
        `CREATE TABLE IF NOT EXISTS saved_stacks (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          route TEXT NOT NULL,
          input_sample TEXT NOT NULL,
          stacks_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );`
      );

      const db = drizzle(
        async (sql, params, method) => {
          const stmt = sqlite.prepare(sql);
          try {
            stmt.bind(
              params.map((p): SqlValue =>
                p === null || p === undefined
                  ? null
                  : typeof p === 'string' || typeof p === 'number'
                  ? p
                  : typeof p === 'boolean'
                  ? p
                    ? 1
                    : 0
                  : p instanceof Uint8Array
                  ? p
                  : String(p)
              )
            );
            if (method === 'run') {
              stmt.step();
              return { rows: [] };
            }
            const rows: SqlValue[][] = [];
            while (stmt.step()) rows.push(stmt.get());
            return { rows: method === 'get' ? rows[0] ?? [] : rows };
          } finally {
            stmt.free();
          }
        },
        { schema: dbSchema }
      );

      return { sqlite, db };
    })();
  }
  return dbPromise;
}

export async function listSavedRecipes(
  route?: 'main' | 'playground'
): Promise<SavedStackRecipe[]> {
  const { db } = await getLocalDb();
  const rows = route
    ? await db
        .select()
        .from(savedStacks)
        .where(eq(savedStacks.route, route))
        .orderBy(desc(savedStacks.updatedAt))
        .all()
    : await db.select().from(savedStacks).orderBy(desc(savedStacks.updatedAt)).all();

  return rows.map((row) => {
    let stacks: StackConfig[] = [];
    try {
      const raw: unknown = JSON.parse(row.stacksJson);
      if (Array.isArray(raw)) stacks = raw as StackConfig[];
    } catch {
      stacks = [];
    }
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      route: row.route === 'playground' ? 'playground' : 'main',
      inputSample: row.inputSample,
      stacks,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
}

export async function saveRecipeToLocalDb(recipe: {
  id?: string;
  name: string;
  description: string;
  route: 'main' | 'playground';
  inputSample: string;
  stacks: StackConfig[];
  rawPayloadJson?: string;
}): Promise<SavedStackRecipe> {
  const { db, sqlite } = await getLocalDb();
  const now = Date.now();
  const id = recipe.id ?? uid('rec');
  const serialized = recipe.rawPayloadJson ?? JSON.stringify(recipe.stacks);

  const existing = await db.select().from(savedStacks).where(eq(savedStacks.id, id)).all();
  if (existing.length > 0) {
    await db
      .update(savedStacks)
      .set({
        name: recipe.name,
        description: recipe.description,
        inputSample: recipe.inputSample,
        stacksJson: serialized,
        updatedAt: now,
      })
      .where(eq(savedStacks.id, id))
      .run();
  } else {
    await db
      .insert(savedStacks)
      .values({
        id,
        name: recipe.name,
        description: recipe.description,
        route: recipe.route,
        inputSample: recipe.inputSample,
        stacksJson: serialized,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  await saveIdbSnapshot(sqlite);
  return {
    id,
    name: recipe.name,
    description: recipe.description,
    route: recipe.route,
    inputSample: recipe.inputSample,
    stacks: recipe.stacks,
    createdAt: existing[0]?.createdAt ?? now,
    updatedAt: now,
  };
}

export async function loadRawRecipePayload(id: string): Promise<string | null> {
  const { db } = await getLocalDb();
  const rows = await db.select().from(savedStacks).where(eq(savedStacks.id, id)).all();
  return rows[0]?.stacksJson ?? null;
}

export async function deleteRecipeFromLocalDb(id: string): Promise<void> {
  const { db, sqlite } = await getLocalDb();
  await db.delete(savedStacks).where(eq(savedStacks.id, id)).run();
  await saveIdbSnapshot(sqlite);
}

export type StackSource =
  | { kind: 'text'; text: string }
  | { kind: 'opfs'; opfsPath: string };

export class ParallelStackEngine {
  private readonly workers = new Map<string, Worker>();
  private readonly runCounters = new Map<string, number>();

  private getWorker(stackId: string): Worker {
    let w = this.workers.get(stackId);
    if (!w) {
      w = new Worker(new URL('../workers/stack.worker.ts', import.meta.url), { type: 'module' });
      this.workers.set(stackId, w);
    }
    return w;
  }

  public executeStack(
    stack: StackConfig,
    source: StackSource,
    onUpdate: (result: StackExecutionResult) => void
  ): void {
    const worker = this.getWorker(stack.id);
    const runId = (this.runCounters.get(stack.id) ?? 0) + 1;
    this.runCounters.set(stack.id, runId);

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if ((msg.type === 'progress' || msg.type === 'done') && msg.runId === this.runCounters.get(stack.id)) {
        onUpdate(msg.result);
      }
    };

    worker.postMessage(
      (source.kind === 'text'
        ? { type: 'run_text', runId, stackId: stack.id, text: source.text, blocks: stack.blocks }
        : { type: 'run_opfs', runId, stackId: stack.id, inputOpfsPath: source.opfsPath, blocks: stack.blocks }
      ) satisfies WorkerRequest
    );
  }

  public extractZipArchive(
    zipOpfsPath: string,
    destFolderName: string
  ): Promise<{ entries: ZipEntryDescriptor[]; extractedPaths: string[] }> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('../workers/stack.worker.ts', import.meta.url), {
        type: 'module',
      });
      const runId = Date.now();
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        if (msg.runId !== runId || msg.type !== 'zip_done') return;
        worker.terminate();
        if (msg.error) reject(new Error(msg.error));
        else resolve({ entries: msg.entries, extractedPaths: msg.extractedPaths });
      };
      worker.onerror = (err) => {
        worker.terminate();
        reject(new Error(err.message || 'ZIP extraction failed'));
      };
      worker.postMessage({
        type: 'extract_zip_opfs',
        runId,
        zipOpfsPath,
        destFolderName,
      } satisfies WorkerRequest);
    });
  }

  public disposeStack(stackId: string): void {
    const w = this.workers.get(stackId);
    if (w) {
      w.terminate();
      this.workers.delete(stackId);
      this.runCounters.delete(stackId);
    }
  }

  public disposeAll(): void {
    for (const w of this.workers.values()) w.terminate();
    this.workers.clear();
    this.runCounters.clear();
  }
}
