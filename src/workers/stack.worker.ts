/// <reference lib="webworker" />

import {
  StreamProcessor,
  ZipEntryDecompressor,
  ensureWasmReady,
  recommended_chunk_bytes,
  transform_once,
  zip_local_header_size,
  zip_parse_central_directory_json,
  zip_parse_eocd_json,
  type StackBlock,
  type StackExecutionResult,
  type UpstreamContext,
  type ZipEntryDescriptor,
} from '../lib/core';

const PREVIEW_LIMIT = 64 * 1024;
const DEFAULT_ARENA_CEILING = 1024 * 1024 * 1024;
const SAFE_BUFFER_CAP = 128 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export type WorkerRequest =
  | { type: 'run_text'; runId: number; stackId: string; text: string; blocks: StackBlock[] }
  | { type: 'run_opfs'; runId: number; stackId: string; inputOpfsPath: string; blocks: StackBlock[] }
  | { type: 'extract_zip_opfs'; runId: number; zipOpfsPath: string; destFolderName: string };

export type WorkerResponse =
  | { type: 'progress'; runId: number; result: StackExecutionResult }
  | { type: 'done'; runId: number; result: StackExecutionResult }
  | {
      type: 'zip_done';
      runId: number;
      entries: ZipEntryDescriptor[];
      extractedPaths: string[];
      error: string | null;
    };

interface SyncAccessHandleLike {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

interface WorkerFileHandleExt extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<SyncAccessHandleLike>;
}

function resolveUpstream(blocks: StackBlock[], index: number): UpstreamContext {
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = blocks[i];
    if (!prev) continue;
    if (prev.direction === 'encode' && prev.operator === 'hex') return 'hex';
    if (prev.direction === 'encode' && prev.operator === 'hexdump') return 'hexdump';
    return 'raw';
  }
  return 'raw';
}

async function resolveWorkerOpfsFile(
  relativePath: string,
  create: boolean
): Promise<WorkerFileHandleExt> {
  const opfsRoot = await navigator.storage.getDirectory();
  const root = await opfsRoot.getDirectoryHandle('readable', { create: true });
  const parts = relativePath
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
  let dir = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(parts[i] ?? 'dir', { create });
  }
  return (await dir.getFileHandle(parts[parts.length - 1] ?? 'output.bin', {
    create,
  })) as WorkerFileHandleExt;
}

async function runTextStack(
  stackId: string,
  text: string,
  blocks: StackBlock[]
): Promise<StackExecutionResult> {
  await ensureWasmReady();
  const t0 = performance.now();
  const initialBytes = utf8Encoder.encode(text);
  let current: Uint8Array = initialBytes;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block) continue;
    const upstream =
      block.operator === 'hex_content' && block.direction === 'encode'
        ? resolveUpstream(blocks, i)
        : 'raw';
    current = transform_once(block.operator, block.direction, upstream, current);
  }

  const slice = current.byteLength > PREVIEW_LIMIT ? current.subarray(0, PREVIEW_LIMIT) : current;
  return {
    stackId,
    status: 'done',
    currentChunk: 1,
    totalChunks: 1,
    bytesProcessed: initialBytes.byteLength,
    totalBytes: initialBytes.byteLength,
    outputBytes: current.byteLength,
    elapsedMs: Math.max(0.05, performance.now() - t0),
    previewText: utf8Decoder.decode(slice),
    outputOpfsPath: null,
    error: null,
  };
}

async function runOpfsStack(
  runId: number,
  stackId: string,
  inputOpfsPath: string,
  blocks: StackBlock[]
): Promise<StackExecutionResult> {
  await ensureWasmReady();
  const t0 = performance.now();

  const initialHandle = await resolveWorkerOpfsFile(inputOpfsPath, false);
  const initialSync = await initialHandle.createSyncAccessHandle();
  const initialTotalBytes = initialSync.getSize();

  if (blocks.length === 0) {
    const previewSize = Math.min(initialTotalBytes, PREVIEW_LIMIT);
    const previewBuf = new Uint8Array(previewSize);
    if (previewSize > 0) initialSync.read(previewBuf, { at: 0 });
    initialSync.close();
    return {
      stackId,
      status: 'done',
      currentChunk: 1,
      totalChunks: 1,
      bytesProcessed: initialTotalBytes,
      totalBytes: initialTotalBytes,
      outputBytes: initialTotalBytes,
      elapsedMs: Math.max(0.05, performance.now() - t0),
      previewText: utf8Decoder.decode(previewBuf),
      outputOpfsPath: inputOpfsPath,
      error: null,
    };
  }
  initialSync.close();

  let currentInputPath = inputOpfsPath;
  let finalOutputBytes = 0;
  let totalChunksProcessed = 1;

  for (let stepIdx = 0; stepIdx < blocks.length; stepIdx += 1) {
    const block = blocks[stepIdx];
    if (!block) continue;
    const upstream =
      block.operator === 'hex_content' && block.direction === 'encode'
        ? resolveUpstream(blocks, stepIdx)
        : 'raw';
    const recommended = recommended_chunk_bytes(
      block.operator,
      block.direction,
      DEFAULT_ARENA_CEILING
    );

    const outputPath =
      stepIdx === blocks.length - 1
        ? `outputs/${stackId}-output.txt`
        : `outputs/.tmp-${stackId}-step-${stepIdx}.bin`;

    const inHandle = await resolveWorkerOpfsFile(currentInputPath, false);
    const outHandle = await resolveWorkerOpfsFile(outputPath, true);
    const inSync = await inHandle.createSyncAccessHandle();
    const outSync = await outHandle.createSyncAccessHandle();

    const stepInputBytes = inSync.getSize();
    outSync.truncate(0);

    const pageBytes = Math.max(16 * 1024, Math.min(recommended, SAFE_BUFFER_CAP) & ~15);
    const totalChunks = Math.max(1, Math.ceil(stepInputBytes / pageBytes));
    totalChunksProcessed = totalChunks;

    const processor = new StreamProcessor(
      block.operator,
      block.direction,
      upstream,
      Math.min(stepInputBytes + 4096, 16 * 1024 * 1024)
    );

    let readOffset = 0;
    let writeOffset = 0;
    let chunkIdx = 0;
    const readBuf = new Uint8Array(Math.min(Math.max(stepInputBytes, 1), pageBytes));

    try {
      while (readOffset < stepInputBytes) {
        const toRead = Math.min(pageBytes, stepInputBytes - readOffset);
        const view = toRead === readBuf.byteLength ? readBuf : readBuf.subarray(0, toRead);
        const bytesRead = inSync.read(view, { at: readOffset });
        if (bytesRead <= 0) break;

        const outChunk = processor.update(
          bytesRead === view.byteLength ? view : view.subarray(0, bytesRead)
        );
        if (outChunk.byteLength > 0) {
          outSync.write(outChunk, { at: writeOffset });
          writeOffset += outChunk.byteLength;
        }
        readOffset += bytesRead;
        chunkIdx += 1;

        self.postMessage({
          type: 'progress',
          runId,
          result: {
            stackId,
            status: 'running',
            currentChunk: chunkIdx,
            totalChunks,
            bytesProcessed: readOffset,
            totalBytes: stepInputBytes,
            outputBytes: writeOffset,
            elapsedMs: performance.now() - t0,
            previewText: '',
            outputOpfsPath: null,
            error: null,
          },
        } satisfies WorkerResponse);
      }

      const tail = processor.finish();
      if (tail.byteLength > 0) {
        outSync.write(tail, { at: writeOffset });
        writeOffset += tail.byteLength;
      }
      outSync.flush();
      finalOutputBytes = writeOffset;
    } finally {
      processor.free();
      inSync.close();
      outSync.close();
    }

    currentInputPath = outputPath;
  }

  const finalHandle = await resolveWorkerOpfsFile(currentInputPath, false);
  const finalSync = await finalHandle.createSyncAccessHandle();
  const previewLen = Math.min(finalOutputBytes, PREVIEW_LIMIT);
  const previewBuf = new Uint8Array(previewLen);
  if (previewLen > 0) finalSync.read(previewBuf, { at: 0 });
  finalSync.close();

  return {
    stackId,
    status: 'done',
    currentChunk: totalChunksProcessed,
    totalChunks: totalChunksProcessed,
    bytesProcessed: initialTotalBytes,
    totalBytes: initialTotalBytes,
    outputBytes: finalOutputBytes,
    elapsedMs: Math.max(0.05, performance.now() - t0),
    previewText: utf8Decoder.decode(previewBuf),
    outputOpfsPath: currentInputPath,
    error: null,
  };
}

async function extractZipInOpfs(
  runId: number,
  zipOpfsPath: string,
  destFolderName: string
): Promise<void> {
  await ensureWasmReady();
  const zipHandle = await resolveWorkerOpfsFile(zipOpfsPath, false);
  const zipSync = await zipHandle.createSyncAccessHandle();

  try {
    const archiveSize = zipSync.getSize();
    const tailLen = Math.min(archiveSize, 65_557);
    const tailBuf = new Uint8Array(tailLen);
    zipSync.read(tailBuf, { at: archiveSize - tailLen });

    const eocd = JSON.parse(zip_parse_eocd_json(tailBuf, archiveSize)) as {
      cdSize: number;
      cdOffset: number;
    };

    const cdBuf = new Uint8Array(eocd.cdSize);
    zipSync.read(cdBuf, { at: eocd.cdOffset });

    const entries = JSON.parse(zip_parse_central_directory_json(cdBuf)) as ZipEntryDescriptor[];
    const extractedPaths: string[] = [];
    const safeRoot = destFolderName.replace(/[^a-zA-Z0-9._\-]/g, '_');
    const chunkSize = 4 * 1024 * 1024;
    const scratch = new Uint8Array(chunkSize);
    const headerBuf = new Uint8Array(30);

    for (const entry of entries) {
      if (entry.isDir) continue;
      const cleanName = entry.name
        .split('/')
        .filter((s) => s.length > 0 && s !== '.' && s !== '..')
        .join('/');
      if (!cleanName) continue;

      zipSync.read(headerBuf, { at: entry.localHeaderOffset });
      const dataStart = entry.localHeaderOffset + zip_local_header_size(headerBuf);
      const outRelPath = `inputs/${safeRoot}/${cleanName}`;
      const outHandle = await resolveWorkerOpfsFile(outRelPath, true);
      const outSync = await outHandle.createSyncAccessHandle();
      outSync.truncate(0);

      const decompressor = new ZipEntryDecompressor(entry.compressionMethod);
      let readPos = 0;
      let writePos = 0;

      try {
        while (readPos < entry.compressedSize) {
          const toRead = Math.min(chunkSize, entry.compressedSize - readPos);
          const slice = toRead === scratch.byteLength ? scratch : scratch.subarray(0, toRead);
          const n = zipSync.read(slice, { at: dataStart + readPos });
          if (n <= 0) break;
          const outChunk = decompressor.push_chunk(n === slice.byteLength ? slice : slice.subarray(0, n));
          if (outChunk.byteLength > 0) {
            outSync.write(outChunk, { at: writePos });
            writePos += outChunk.byteLength;
          }
          readPos += n;
        }
        const tail = decompressor.finish();
        if (tail.byteLength > 0) {
          outSync.write(tail, { at: writePos });
          writePos += tail.byteLength;
        }
        outSync.flush();
      } finally {
        decompressor.free();
        outSync.close();
      }
      extractedPaths.push(outRelPath);
    }

    self.postMessage({ type: 'zip_done', runId, entries, extractedPaths, error: null } satisfies WorkerResponse);
  } finally {
    zipSync.close();
  }
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    if (req.type === 'run_text') {
      self.postMessage({
        type: 'done',
        runId: req.runId,
        result: await runTextStack(req.stackId, req.text, req.blocks),
      } satisfies WorkerResponse);
    } else if (req.type === 'run_opfs') {
      self.postMessage({
        type: 'done',
        runId: req.runId,
        result: await runOpfsStack(req.runId, req.stackId, req.inputOpfsPath, req.blocks),
      } satisfies WorkerResponse);
    } else if (req.type === 'extract_zip_opfs') {
      await extractZipInOpfs(req.runId, req.zipOpfsPath, req.destFolderName);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (req.type === 'extract_zip_opfs') {
      self.postMessage({ type: 'zip_done', runId: req.runId, entries: [], extractedPaths: [], error: message } satisfies WorkerResponse);
    } else {
      self.postMessage({
        type: 'done',
        runId: req.runId,
        result: {
          stackId: req.stackId,
          status: 'error',
          currentChunk: 0,
          totalChunks: 1,
          bytesProcessed: 0,
          totalBytes: 0,
          outputBytes: 0,
          elapsedMs: 0,
          previewText: '',
          outputOpfsPath: null,
          error: message,
        },
      } satisfies WorkerResponse);
    }
  }
};
