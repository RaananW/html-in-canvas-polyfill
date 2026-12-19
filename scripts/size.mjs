import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';

// Each entry is measured on its own, bundled and minified, against its budget in KB (min+gzip).
const entries = [
  // 19.5 KB: postMessage and MessageEvent.data wrappers for workers (about 1.3 KB; docs/WORKERS.md).
  // 20.5 KB: :hover analysis that skips snapshots pointer moves can't change (about 0.95 KB).
  // 21 KB: batched paints, cached authored styles and ElementImage canvas checks (about 0.3 KB together).
  // 24 KB: incremental snapshots (about 2.2 KB with the layout re-read rules and the idle re-check; docs/INCREMENTAL.md). The cap for now is 25 KB.
  // 23 KB: an es2022 target, #private class members and unused code removed (23.46 → 22.58 KB).
  // 22 KB: the worker messaging wrappers moved to ./messaging (22.58 → 21.59 KB).
  // 22.5 KB: correctness fixes (SVG, shadow roots, lifecycle) and frame/hover/caret/GPU optimizations (21.59 → 22.24 KB).
  // 23 KB: engine compatibility for three.js and PlayCanvas (parentNode on moved children, canvas child-list redirects,
  // default-size parity, legacy texElementImage2D) (22.48 → 22.91 KB).
  // 23.1 KB: getStatus().nativeShape and the old origin-trial check (22.91 → 23.02 KB).
  { entry: 'src/index.ts', budget: Number(process.env.SIZE_BUDGET_KB ?? 23.1) },
  // Everything: the main entry with messaging, as ./auto and the script-tag build ship it.
  { entry: 'src/auto.ts', budget: Number(process.env.AUTO_SIZE_BUDGET_KB ?? 24.1) },
  // On its own; on top of the main entry it adds about 1.1 KB, the rest is shared.
  { entry: 'src/messaging.ts', budget: Number(process.env.MESSAGING_SIZE_BUDGET_KB ?? 2) },
  { entry: 'src/worker.ts', budget: Number(process.env.WORKER_SIZE_BUDGET_KB ?? 4) },
];

let over = false;
for (const { entry, budget } of entries) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    define: { __HIC_VERSION__: '"0.0.0"' },
  });
  const code = result.outputFiles[0].contents;
  const gz = gzipSync(code, { level: 9 }).length;
  console.log(`${entry}: min: ${(code.length / 1024).toFixed(1)} KB, min+gzip: ${(gz / 1024).toFixed(2)} KB (budget ${budget} KB)`);
  if (gz / 1024 > budget) {
    console.error(`${entry} is over budget (${budget} KB)`);
    over = true;
  }
}
if (over) process.exit(1);
