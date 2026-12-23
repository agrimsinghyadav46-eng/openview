import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'dist-server');

const sharedOptions = {
  platform: 'node',
  format: 'esm',
  target: 'node22',
  bundle: true,
  sourcemap: true,
  packages: 'external',
  logLevel: 'info',
  metafile: true,
};

async function buildServerBundles() {
  const startedAt = Date.now();
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const targets = [
    {
      label: 'server',
      entryPoint: path.join(rootDir, 'server.ts'),
      outfile: path.join(outDir, 'server.mjs'),
    },
    {
      label: 'strategyWorker',
      entryPoint: path.join(rootDir, 'server', 'sandbox', 'strategyWorker.ts'),
      outfile: path.join(outDir, 'strategyWorker.mjs'),
    },
  ];

  const summaries = [];

  for (const target of targets) {
    const result = await esbuild.build({
      ...sharedOptions,
      entryPoints: [target.entryPoint],
      outfile: target.outfile,
    });

    const stats = fs.statSync(target.outfile);
    const externalCount = Object.keys(result.metafile?.inputs ?? {}).length;
    summaries.push({
      label: target.label,
      outfile: path.relative(rootDir, target.outfile),
      sizeKb: Math.round((stats.size / 1024) * 10) / 10,
      bundledFiles: externalCount,
    });
  }

  const elapsedMs = Date.now() - startedAt;
  for (const s of summaries) {
    console.log(
      `[build-server] ${s.label} -> ${s.outfile} (${s.sizeKb} KB, ${s.bundledFiles} source modules)`,
    );
  }
  console.log(`[build-server] Production server bundles built in ${elapsedMs}ms`);
}

buildServerBundles().catch((err) => {
  console.error('[build-server] Build failed:', err);
  process.exit(1);
});
