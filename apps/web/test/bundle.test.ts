import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterAll, expect, it } from 'vitest';
import { webHost } from '../build.ts';

/*
 * The node bundled as Weave Web's Worker gets it, and loaded: whatever the node asks for as it loads has to be there in
 * a browser. A library that isn't (an EventEmitter to extend, a socket) ended every start of Weave Web twice, with
 * everything else green.
 */

const dir = mkdtempSync(join(tmpdir(), 'weave-bundle-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("loads the node, as the page's Worker does", async () => {
  const out = join(dir, 'worker.mjs');
  await build({
    stdin: {
      contents: "import './host/globals.ts'; import { useFiles } from './host/fs.ts'; export const load = async (db) => { useFiles(db); await import('./account.ts'); return import('@weave/node'); };",
      resolveDir: join(import.meta.dirname, '..', 'src'),
      loader: 'ts',
    },
    outfile: out,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'error',
    plugins: [webHost],
    loader: { '.wasm': 'empty', '.node': 'empty', '.html': 'text', '.md': 'text' },
  });
  const { load } = (await import(/* @vite-ignore */ pathToFileURL(out).href)) as { load(db: DatabaseSync): Promise<typeof import('@weave/node')> };
  const node = await load(new DatabaseSync(':memory:'));
  expect(typeof node.WeaveNode.open).toBe('function');
}, 60_000);
