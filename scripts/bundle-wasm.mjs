import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

const rustWasmPath = resolve(root, 'public/wasm/readable_wasm_bg.wasm');
const sqlWasmSrc = resolve(root, 'node_modules/sql.js/dist/sql-wasm.wasm');

if (!existsSync(rustWasmPath)) {
  throw new Error(`Missing Rust WASM binary at ${rustWasmPath}`);
}
if (!existsSync(sqlWasmSrc)) {
  throw new Error(`Missing sql.js WASM binary at ${sqlWasmSrc}`);
}

mkdirSync(resolve(root, 'public/wasm'), { recursive: true });
mkdirSync(resolve(root, 'src/lib/wasm-pkg'), { recursive: true });

const rawBindingsJs = readFileSync(resolve(root, 'public/wasm/readable_wasm.js'), 'utf8');
const patchedBindingsJs = rawBindingsJs.replace(
  "new URL('readable_wasm_bg.wasm', import.meta.url)",
  "new URL(/* @vite-ignore */ 'readable_wasm_bg.wasm', import.meta.url)"
);
writeFileSync(resolve(root, 'src/lib/wasm-pkg/readable_wasm.js'), patchedBindingsJs, 'utf8');
writeFileSync(
  resolve(root, 'src/lib/wasm-pkg/readable_wasm.d.ts'),
  readFileSync(resolve(root, 'public/wasm/readable_wasm.d.ts'), 'utf8'),
  'utf8'
);

const rustBytes = readFileSync(rustWasmPath);
const sqlBytes = readFileSync(sqlWasmSrc);

const rustSha256 = createHash('sha256').update(rustBytes).digest('hex');
const sqlSha256 = createHash('sha256').update(sqlBytes).digest('hex');

writeFileSync(
  resolve(root, 'src/lib/wasm-bytes.generated.ts'),
  `export const READABLE_WASM_SHA256 = '${rustSha256}';\nexport const READABLE_WASM_SIZE = ${rustBytes.length};\nexport const READABLE_WASM_BASE64 = '${rustBytes.toString('base64')}';\nexport const SQL_WASM_SHA256 = '${sqlSha256}';\nexport const SQL_WASM_SIZE = ${sqlBytes.length};\n`,
  'utf8'
);

writeFileSync(
  resolve(root, 'src/lib/sql-wasm.generated.ts'),
  `export const SQL_WASM_BASE64 = '${sqlBytes.toString('base64')}';\n`,
  'utf8'
);

writeFileSync(
  resolve(root, 'public/wasm/checksums.json'),
  JSON.stringify(
    {
      version: '1.0.0',
      license: 'Apache-2.0',
      artifacts: {
        'readable_wasm_bg.wasm': { sha256: rustSha256, bytes: rustBytes.length },
        'sql-wasm.wasm': { sha256: sqlSha256, bytes: sqlBytes.length },
      },
    },
    null,
    2
  ) + '\n',
  'utf8'
);
