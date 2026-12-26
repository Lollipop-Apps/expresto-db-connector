// Post-build step: stamp module-system markers into the two dist trees so
// Node reads dist/esm as ESM and dist/cjs as CJS regardless of the root
// package "type". The marker files are build artifacts (dist/ is ignored).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// fileURLToPath, not URL.pathname: the latter percent-encodes and breaks
// paths with spaces or umlauts (Giovanni review N2 on t_4843a443).
const root = fileURLToPath(new URL('..', import.meta.url));

const markers = [
  ['esm', 'module'],
  ['cjs', 'commonjs'],
];

for (const [dir, type] of markers) {
  const payload = { type };
  writeFileSync(join(root, 'dist', dir, 'package.json'), JSON.stringify(payload, null, 2) + '\n');
}

console.log('dist stamped: dist/esm/package.json (module), dist/cjs/package.json (commonjs)');
