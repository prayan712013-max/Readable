import initWasm, {
  StreamProcessor,
  ZipEntryDecompressor,
  recommended_chunk_bytes,
  transform_once,
  zip_local_header_size,
  zip_parse_central_directory_json,
  zip_parse_eocd_json,
} from './wasm-pkg/readable_wasm.js';

export type OperatorId =
  | 'base64'
  | 'base32'
  | 'base58'
  | 'base62'
  | 'base85'
  | 'hex'
  | 'hexdump'
  | 'hex_content'
  | 'binary';

export type Direction = 'encode' | 'decode';
export type UpstreamContext = 'raw' | 'hex' | 'hexdump';

export interface OperatorDefinition {
  id: OperatorId;
  name: string;
  shortCode: string;
  encodeLabel: string;
  decodeLabel: string;
  description: string;
  sampleInput: string;
  sampleEncoded: string;
}

export interface StackBlock {
  id: string;
  operator: OperatorId;
  direction: Direction;
}

export interface StackConfig {
  id: string;
  name: string;
  blocks: StackBlock[];
}

export interface StackExecutionResult {
  stackId: string;
  status: 'idle' | 'running' | 'done' | 'error';
  currentChunk: number;
  totalChunks: number;
  bytesProcessed: number;
  totalBytes: number;
  outputBytes: number;
  elapsedMs: number;
  previewText: string;
  outputOpfsPath: string | null;
  error: string | null;
}

export interface OpfsFileEntry {
  path: string;
  name: string;
  size: number;
  kind: 'file' | 'directory';
  children?: OpfsFileEntry[];
}

export interface ZipEntryDescriptor {
  name: string;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDir: boolean;
}

export interface SavedStackRecipe {
  id: string;
  name: string;
  description: string;
  route: 'main' | 'playground';
  inputSample: string;
  stacks: StackConfig[];
  createdAt: number;
  updatedAt: number;
}

export interface AssemblyInputNode {
  id: string;
  kind: 'input';
  title: string;
  x: number;
  y: number;
  text: string;
}

export interface AssemblyStackNode {
  id: string;
  kind: 'stack';
  title: string;
  x: number;
  y: number;
  sourceId: string | null;
  inlineText: string;
  blocks: StackBlock[];
}

export type AssemblyNode = AssemblyInputNode | AssemblyStackNode;

export interface ReadableDesignDocument {
  version: 1;
  name: string;
  inputs: AssemblyInputNode[];
  stacks: AssemblyStackNode[];
}

export interface WorkbenchImportPayload {
  inputText: string;
  stacks: StackConfig[];
}

export const OPERATOR_DEFINITIONS: readonly OperatorDefinition[] = [
  {
    id: 'base64',
    name: 'Base64',
    shortCode: 'B64',
    encodeLabel: 'UTF-8 → Base64',
    decodeLabel: 'Base64 → UTF-8',
    description: 'Turns text or bytes into safe letters and numbers (+, /, =) used in emails, URLs, and APIs.',
    sampleInput: 'Hello World',
    sampleEncoded: 'SGVsbG8gV29ybGQ=',
  },
  {
    id: 'base32',
    name: 'Base32',
    shortCode: 'B32',
    encodeLabel: 'UTF-8 → Base32',
    decodeLabel: 'Base32 → UTF-8',
    description: 'Uses only capital letters A–Z and digits 2–7 so strings stay case-insensitive.',
    sampleInput: 'foobar',
    sampleEncoded: 'MZXW6YTBOI======',
  },
  {
    id: 'base58',
    name: 'Base58',
    shortCode: 'B58',
    encodeLabel: 'Text → Base58',
    decodeLabel: 'Base58 → Text',
    description: 'Bitcoin-style format omitting look-alike characters (0, O, I, l) to prevent copy mistakes.',
    sampleInput: 'Hello World',
    sampleEncoded: 'JxF12TrwUP45BMd',
  },
  {
    id: 'base62',
    name: 'Base62',
    shortCode: 'B62',
    encodeLabel: 'Text → Base62',
    decodeLabel: 'Base62 → UTF-8',
    description: 'Letters-and-numbers-only format (0–9, A–Z, a–z) with no symbols or punctuation.',
    sampleInput: 'Readable',
    sampleEncoded: '2X3bB5M7o2t',
  },
  {
    id: 'base85',
    name: 'Base85',
    shortCode: 'B85',
    encodeLabel: 'UTF-8 → ASCII85',
    decodeLabel: 'ASCII85 → UTF-8',
    description: 'Packs data tighter than Base64 using printable ASCII characters.',
    sampleInput: 'Readable',
    sampleEncoded: ';f?MaD.R6e',
  },
  {
    id: 'hex',
    name: 'Hex',
    shortCode: 'HEX',
    encodeLabel: 'UTF-8 → Hex',
    decodeLabel: 'Hex → UTF-8',
    description: 'Displays every byte as two hexadecimal digits (00 to ff).',
    sampleInput: 'Readable',
    sampleEncoded: '5265616461626c65',
  },
  {
    id: 'hexdump',
    name: 'Hexdump',
    shortCode: 'DMP',
    encodeLabel: 'UTF-8 → Hexdump',
    decodeLabel: 'Hexdump → UTF-8',
    description: 'Classic byte viewer with file offset, hex pairs, and readable ASCII side-by-side.',
    sampleInput: 'Readable',
    sampleEncoded: '00000000  52 65 61 64 61 62 6c 65                           |Readable|',
  },
  {
    id: 'hex_content',
    name: 'Hex Content',
    shortCode: '|XX|',
    encodeLabel: 'Bytes → |XX|',
    decodeLabel: '|XX| → UTF-8',
    description: 'Keeps normal text readable while wrapping special bytes inside |XX| pipes.',
    sampleInput: 'GET /\n|id|',
    sampleEncoded: 'GET /|0a 7c|id|7c|',
  },
  {
    id: 'binary',
    name: 'Binary',
    shortCode: 'BIN',
    encodeLabel: 'UTF-8 → Binary',
    decodeLabel: 'Binary → UTF-8',
    description: 'Writes every byte as eight 0s and 1s separated by spaces.',
    sampleInput: 'Hi',
    sampleEncoded: '01001000 01101001',
  },
] as const;

const OPERATOR_MAP = Object.fromEntries(
  OPERATOR_DEFINITIONS.map((d) => [d.id, d])
) as Record<OperatorId, OperatorDefinition>;

export function getOperatorDef(id: OperatorId): OperatorDefinition {
  return OPERATOR_MAP[id];
}

export function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

let wasmInit: Promise<void> | null = null;

export function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function ensureWasmReady(): Promise<void> {
  if (!wasmInit) {
    wasmInit = import('./wasm-bytes.generated').then(async ({ READABLE_WASM_BASE64 }) => {
      await initWasm({ module_or_path: decodeBase64ToBytes(READABLE_WASM_BASE64) });
    });
  }
  return wasmInit;
}

export {
  StreamProcessor,
  ZipEntryDecompressor,
  recommended_chunk_bytes,
  transform_once,
  zip_local_header_size,
  zip_parse_central_directory_json,
  zip_parse_eocd_json,
};

const WORKBENCH_HANDOFF_KEY = 'readable_workbench_handoff_v1';
const VALID_OPS = new Set<string>(OPERATOR_DEFINITIONS.map((o) => o.id));

function isOperatorId(val: string): val is OperatorId {
  return VALID_OPS.has(val);
}

function isDirection(val: string): val is Direction {
  return val === 'encode' || val === 'decode';
}

function escapeToml(str: string): string {
  return (
    '"' +
    str
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t') +
    '"'
  );
}

function unescapeToml(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    const inner = t.slice(1, -1);
    if (t[0] === "'") return inner;
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === '\\' && i + 1 < inner.length) {
        const nx = inner[++i];
        out += nx === 'n' ? '\n' : nx === 'r' ? '\r' : nx === 't' ? '\t' : nx ?? '';
      } else {
        out += ch ?? '';
      }
    }
    return out;
  }
  return t;
}

export function serializeDesignToJson(doc: ReadableDesignDocument): string {
  return JSON.stringify(doc, null, 2) + '\n';
}

export function serializeDesignToToml(doc: ReadableDesignDocument): string {
  const lines: string[] = [`version = ${doc.version}`, `name = ${escapeToml(doc.name)}`, ''];
  for (const inp of doc.inputs) {
    lines.push(
      '[[inputs]]',
      `id = ${escapeToml(inp.id)}`,
      `title = ${escapeToml(inp.title)}`,
      `x = ${Math.round(inp.x)}`,
      `y = ${Math.round(inp.y)}`,
      `text = ${escapeToml(inp.text)}`,
      ''
    );
  }
  for (const st of doc.stacks) {
    lines.push(
      '[[stacks]]',
      `id = ${escapeToml(st.id)}`,
      `title = ${escapeToml(st.title)}`,
      `x = ${Math.round(st.x)}`,
      `y = ${Math.round(st.y)}`,
      `sourceId = ${escapeToml(st.sourceId ?? '')}`,
      `inlineText = ${escapeToml(st.inlineText)}`,
      ''
    );
    for (const blk of st.blocks) {
      lines.push(
        '[[stacks.blocks]]',
        `id = ${escapeToml(blk.id)}`,
        `operator = ${escapeToml(blk.operator)}`,
        `direction = ${escapeToml(blk.direction)}`,
        ''
      );
    }
  }
  return lines.join('\n');
}

function parseDesignFromToml(content: string): ReadableDesignDocument {
  const doc: ReadableDesignDocument = {
    version: 1,
    name: 'Imported Design',
    inputs: [],
    stacks: [],
  };
  let section: 'root' | 'input' | 'stack' | 'block' = 'root';
  let curIn: AssemblyInputNode | null = null;
  let curSt: AssemblyStackNode | null = null;
  let curBlk: StackBlock | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line === '[[inputs]]') {
      curIn = {
        id: uid('in'),
        kind: 'input',
        title: `Input ${doc.inputs.length + 1}`,
        x: 80,
        y: 90 + doc.inputs.length * 160,
        text: '',
      };
      doc.inputs.push(curIn);
      section = 'input';
      continue;
    }
    if (line === '[[stacks]]') {
      curSt = {
        id: uid('st'),
        kind: 'stack',
        title: `Stack ${String.fromCharCode(65 + (doc.stacks.length % 26))}`,
        x: 400,
        y: 90 + doc.stacks.length * 180,
        sourceId: null,
        inlineText: '',
        blocks: [],
      };
      doc.stacks.push(curSt);
      section = 'stack';
      continue;
    }
    if (line === '[[stacks.blocks]]') {
      if (!curSt) throw new Error('Invalid TOML: [[stacks.blocks]] before [[stacks]]');
      curBlk = { id: uid('blk'), operator: 'base64', direction: 'encode' };
      curSt.blocks.push(curBlk);
      section = 'block';
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (section === 'root' && k === 'name') doc.name = unescapeToml(v);
    else if (section === 'input' && curIn) {
      if (k === 'id') curIn.id = unescapeToml(v);
      else if (k === 'title') curIn.title = unescapeToml(v);
      else if (k === 'x') curIn.x = Number(v) || 0;
      else if (k === 'y') curIn.y = Number(v) || 0;
      else if (k === 'text') curIn.text = unescapeToml(v);
    } else if (section === 'stack' && curSt) {
      if (k === 'id') curSt.id = unescapeToml(v);
      else if (k === 'title') curSt.title = unescapeToml(v);
      else if (k === 'x') curSt.x = Number(v) || 0;
      else if (k === 'y') curSt.y = Number(v) || 0;
      else if (k === 'sourceId') curSt.sourceId = unescapeToml(v) || null;
      else if (k === 'inlineText') curSt.inlineText = unescapeToml(v);
    } else if (section === 'block' && curBlk) {
      if (k === 'id') curBlk.id = unescapeToml(v);
      else if (k === 'operator') {
        const op = unescapeToml(v);
        if (!isOperatorId(op)) throw new Error(`Unknown operator: "${op}"`);
        curBlk.operator = op;
      } else if (k === 'direction') {
        const dir = unescapeToml(v);
        if (!isDirection(dir)) throw new Error(`Invalid direction: "${dir}"`);
        curBlk.direction = dir;
      }
    }
  }
  return doc;
}

export function parseDesignDocument(content: string, filename: string): ReadableDesignDocument {
  if (filename.toLowerCase().endsWith('.toml') || (!content.trim().startsWith('{') && content.includes('[['))) {
    return parseDesignFromToml(content);
  }
  const raw: unknown = JSON.parse(content);
  if (!raw || typeof raw !== 'object') throw new Error('Invalid JSON design file');
  const obj = raw as Record<string, unknown>;
  const inputs: AssemblyInputNode[] = [];
  const stacks: AssemblyStackNode[] = [];

  if (Array.isArray(obj.inputs)) {
    for (const item of obj.inputs) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      inputs.push({
        id: typeof r.id === 'string' ? r.id : `in-${inputs.length}`,
        kind: 'input',
        title: typeof r.title === 'string' ? r.title : `Input ${inputs.length + 1}`,
        x: typeof r.x === 'number' ? r.x : 80,
        y: typeof r.y === 'number' ? r.y : 90 + inputs.length * 160,
        text: typeof r.text === 'string' ? r.text : '',
      });
    }
  } else if (typeof obj.inputText === 'string' && obj.inputText.length > 0) {
    inputs.push({ id: 'in-imported', kind: 'input', title: 'Input 1', x: 80, y: 100, text: obj.inputText });
  }

  if (Array.isArray(obj.stacks)) {
    for (const item of obj.stacks) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const blocks: StackBlock[] = [];
      if (Array.isArray(r.blocks)) {
        for (const b of r.blocks) {
          if (!b || typeof b !== 'object') continue;
          const br = b as Record<string, unknown>;
          const op = typeof br.operator === 'string' ? br.operator : '';
          const dir = typeof br.direction === 'string' ? br.direction : 'encode';
          if (isOperatorId(op) && isDirection(dir)) {
            blocks.push({
              id: typeof br.id === 'string' ? br.id : `blk-${blocks.length}`,
              operator: op,
              direction: dir,
            });
          }
        }
      }
      const src =
        typeof r.sourceId === 'string'
          ? r.sourceId
          : typeof r.sourceInputId === 'string'
          ? r.sourceInputId
          : inputs[0]?.id ?? null;

      stacks.push({
        id: typeof r.id === 'string' ? r.id : `st-${stacks.length}`,
        kind: 'stack',
        title:
          typeof r.title === 'string'
            ? r.title
            : typeof r.name === 'string'
            ? r.name
            : `Stack ${String.fromCharCode(65 + (stacks.length % 26))}`,
        x: typeof r.x === 'number' ? r.x : 400,
        y: typeof r.y === 'number' ? r.y : 90 + stacks.length * 180,
        sourceId: src && src.length > 0 ? src : null,
        inlineText: typeof r.inlineText === 'string' ? r.inlineText : '',
        blocks,
      });
    }
  }

  return {
    version: 1,
    name: typeof obj.name === 'string' ? obj.name : 'Imported Design',
    inputs,
    stacks,
  };
}

export function convertAssemblyToWorkbench(nodes: AssemblyNode[]): WorkbenchImportPayload {
  const inputs = nodes.filter((n): n is AssemblyInputNode => n.kind === 'input');
  const stacks = nodes.filter((n): n is AssemblyStackNode => n.kind === 'stack');
  const stackMap = new Map(stacks.map((s) => [s.id, s]));

  function flatten(st: AssemblyStackNode, seen = new Set<string>()): StackBlock[] {
    if (seen.has(st.id)) return [];
    seen.add(st.id);
    const parent = st.sourceId ? stackMap.get(st.sourceId) : undefined;
    const prefix = parent ? flatten(parent, seen) : [];
    return [...prefix, ...st.blocks].map((b) => ({ ...b, id: uid('wb') }));
  }

  function rootText(st: AssemblyStackNode, seen = new Set<string>()): string {
    if (seen.has(st.id)) return '';
    seen.add(st.id);
    if (!st.sourceId) return st.inlineText;
    const inp = inputs.find((i) => i.id === st.sourceId);
    if (inp) return inp.text;
    const parent = stackMap.get(st.sourceId);
    return parent ? rootText(parent, seen) : st.inlineText;
  }

  const inputText =
    inputs.find((i) => i.text.length > 0)?.text ??
    (stacks[0] ? rootText(stacks[0]) : '') ??
    inputs[0]?.text ??
    '';

  const wbStacks: StackConfig[] =
    stacks.length > 0
      ? stacks.map((s, idx) => ({
          id: uid(`st-${idx}`),
          name: s.title || `Stack ${String.fromCharCode(65 + (idx % 26))}`,
          blocks: flatten(s),
        }))
      : [{ id: 'stack-a', name: 'Stack A', blocks: [] }];

  return { inputText, stacks: wbStacks };
}

export function stashWorkbenchHandoff(payload: WorkbenchImportPayload): void {
  try {
    sessionStorage.setItem(WORKBENCH_HANDOFF_KEY, JSON.stringify(payload));
  } catch {
    return;
  }
}

export function consumeWorkbenchHandoff(): WorkbenchImportPayload | null {
  try {
    const raw = sessionStorage.getItem(WORKBENCH_HANDOFF_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(WORKBENCH_HANDOFF_KEY);
    return JSON.parse(raw) as WorkbenchImportPayload;
  } catch {
    return null;
  }
}
