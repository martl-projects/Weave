import { spawn } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { build } from 'esbuild';
import { WebSocketServer } from 'ws';
import { describe, expect, it } from 'vitest';

/*
 * The phone's WebSocket (worklet/host/websocket.ts, over bare-ws) on real Bare. martl's iPhone, 6.12.2026: a video
 * whose chunks came from the phone's storage node stopped after its first seconds. bare-ws puts every message on its
 * stream as well, nobody read that stream, and after one message of a chunk's size it stopped reading the connection.
 */

const app = join(import.meta.dirname, '..');
const bare = (createRequire(join(app, 'package.json'))('bare-runtime') as () => string)();
if (process.platform !== 'win32') chmodSync(bare, 0o755);

describe("the phone's WebSocket", { timeout: 60_000 }, () => {
  it('takes every message of a long row of large ones, as a storage node sends a video', async () => {
    const packed = join(app, 'dist', 'test', 'ws-many.cjs');
    await build({
      entryPoints: [join(import.meta.dirname, 'fixtures', 'ws-many.ts')],
      outfile: packed,
      bundle: true,
      platform: 'neutral',
      format: 'cjs',
      target: 'es2022',
      mainFields: ['module', 'main'],
      logLevel: 'warning',
      external: ['bare-*'],
      banner: { js: "const { Buffer } = require('bare-buffer');" },
    });
    // A chunk goes as two messages (a frame is at most 256 K characters), the way a storage node paces them.
    const chunks = 60;
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    server.on('connection', (ws) => {
      let i = 0;
      const go = (): void => {
        if (i >= chunks) return void ws.send('done');
        if (ws.bufferedAmount > 1024 * 1024) return void setTimeout(go, 15);
        ws.send('a'.repeat(256 * 1024));
        ws.send('b'.repeat(93 * 1024));
        i++;
        setTimeout(go, 0);
      };
      go();
    });
    const child = spawn(bare, [packed, String((server.address() as AddressInfo).port)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual({ how: 'done', messages: chunks * 2, chars: chunks * (256 + 93) * 1024 });
  });
});
