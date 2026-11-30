/* tslint:disable */
/* eslint-disable */

export class StreamProcessor {
    free(): void;
    [Symbol.dispose](): void;
    finish(): Uint8Array;
    constructor(operator: string, direction: string, upstream_context: string, initial_arena_bytes: number);
    update(chunk: Uint8Array | number[]): Uint8Array;
}

export class ZipEntryDecompressor {
    free(): void;
    [Symbol.dispose](): void;
    finish(): Uint8Array;
    constructor(compression_method: number);
    push_chunk(compressed: Uint8Array | number[]): Uint8Array;
}

export function recommended_chunk_bytes(operator: string, direction: string, arena_bytes: number): number;

export function transform_once(operator: string, direction: string, upstream_context: string, input: Uint8Array | number[]): Uint8Array;

export function zip_local_header_size(header_prefix: Uint8Array | number[]): number;

export function zip_parse_central_directory_json(cd_bytes: Uint8Array | number[]): string;

export function zip_parse_eocd_json(tail: Uint8Array | number[], archive_size: number): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_streamprocessor_free: (a: number, b: number) => void;
    readonly __wbg_zipentrydecompressor_free: (a: number, b: number) => void;
    readonly recommended_chunk_bytes: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly streamprocessor_finish: (a: number) => [number, number, number, number];
    readonly streamprocessor_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly streamprocessor_update: (a: number, b: number, c: number) => [number, number, number, number];
    readonly transform_once: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly zip_local_header_size: (a: number, b: number) => [number, number, number];
    readonly zip_parse_central_directory_json: (a: number, b: number) => [number, number, number, number];
    readonly zip_parse_eocd_json: (a: number, b: number, c: number) => [number, number, number, number];
    readonly zipentrydecompressor_finish: (a: number) => [number, number, number, number];
    readonly zipentrydecompressor_new: (a: number) => [number, number, number];
    readonly zipentrydecompressor_push_chunk: (a: number, b: number, c: number) => [number, number, number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
