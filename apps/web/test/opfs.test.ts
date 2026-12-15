import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The package's build for browsers (Node gets another one, without the pool), with its wasm given rather than fetched. */
const dist = join(dirname(createRequire(import.meta.url).resolve('@sqlite.org/sqlite-wasm/package.json')), 'dist');
vi.mock('@sqlite.org/sqlite-wasm', async () => {
  const browser = (await import(/* @vite-ignore */ `${pathToFileURL(join(dist, 'index.mjs')).href}?${Math.random()}`)) as { default: (options: object) => Promise<unknown> };
  return { default: () => browser.default({ wasmBinary: readFileSync(join(dist, 'sqlite3.wasm')) }) };
});

/*
 * The browser's storage (OPFS) in memory, so that sqlite-wasm's real pool runs over it here: what it does when the
 * storage fails for a moment, as Safari's does ("unknown transient reason").
 */

class Handle {
  static of(file: MemoryFile): Handle {
    const handle = new Handle();
    handle.file = file;
    return handle;
  }
  file!: MemoryFile;
  getSize = () => this.file.bytes.length;
  truncate(size: number) {
    const next = new Uint8Array(size);
    next.set(this.file.bytes.subarray(0, size));
    this.file.bytes = next;
  }
  read(into: ArrayBufferView, { at = 0 } = {}): number {
    const target = new Uint8Array(into.buffer, into.byteOffset, into.byteLength);
    const part = this.file.bytes.subarray(at, at + target.length);
    target.set(part);
    return part.length;
  }
  write(from: ArrayBufferView, { at = 0 } = {}): number {
    const source = new Uint8Array(from.buffer, from.byteOffset, from.byteLength);
    if (at + source.length > this.file.bytes.length) this.truncate(at + source.length);
    this.file.bytes.set(source, at);
    return source.length;
  }
  flush() {}
  close() {
    this.file.held = false;
  }
}

/** How many openings are still to fail: of any file, or only of those with something in them (the pool's own). */
let failing = 0;
let failingKept = 0;

class MemoryFile {
  kind = 'file';
  bytes = new Uint8Array(0);
  held = false;
  async createSyncAccessHandle(): Promise<Handle> {
    if (failing > 0 || (failingKept > 0 && this.bytes.length)) {
      if (failing > 0) failing--;
      else failingKept--;
      throw new DOMException('The operation failed for an unknown transient reason (e.g. out of memory).', 'UnknownError');
    }
    if (this.held) throw new DOMException('held', 'NoModificationAllowedError');
    this.held = true;
    return Handle.of(this);
  }
}

class MemoryDirectory {
  kind = 'directory';
  name = '';
  entries = new Map<string, MemoryFile | MemoryDirectory>();
  async getFileHandle(name: string) {
    if (!this.entries.has(name)) this.entries.set(name, new MemoryFile());
    return this.entries.get(name) as MemoryFile;
  }
  async getDirectoryHandle(name: string) {
    if (!this.entries.has(name)) this.entries.set(name, Object.assign(new MemoryDirectory(), { name }));
    return this.entries.get(name) as MemoryDirectory;
  }
  async removeEntry(name: string) {
    this.entries.delete(name);
  }
  async *[Symbol.asyncIterator]() {
    yield* [...this.entries];
  }
}

let disk: MemoryDirectory;
/** A Worker starting anew: nothing is kept in memory, and what the last one held is let go of. */
async function worker(): Promise<typeof import('../src/wasmdb.ts')> {
  const release = (directory: MemoryDirectory): void => directory.entries.forEach((entry) => (entry instanceof MemoryFile ? (entry.held = false) : release(entry)));
  release(disk);
  vi.resetModules();
  return import('../src/wasmdb.ts');
}

beforeEach(() => {
  disk = new MemoryDirectory();
  failing = failingKept = 0;
  vi.stubGlobal('FileSystemHandle', MemoryFile);
  vi.stubGlobal('FileSystemDirectoryHandle', MemoryDirectory);
  vi.stubGlobal('FileSystemFileHandle', MemoryFile);
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => disk } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const kept = async () => {
  const db = await (await worker()).openWasmDatabase('weave.db');
  return db.prepare('SELECT text FROM said').all();
};

describe("the browser's storage failing for a moment", () => {
  beforeEach(async () => {
    const db = await (await worker()).openWasmDatabase('weave.db');
    db.exec("CREATE TABLE said (text TEXT); INSERT INTO said VALUES ('still here')");
    db.close();
  });

  it('keeps what is there from one start to the next', async () => {
    expect(await kept()).toEqual([{ text: 'still here' }]);
  });

  // The first opening is the pool's check of the browser, the ones after it are its files.
  it.each([1, 3])('opens all the same, with everything there, when the check fails %i times', async (times) => {
    failing = times;
    expect(await kept()).toEqual([{ text: 'still here' }]);
  });

  it.each([1, 6, 13])('opens all the same, with everything there, when its files fail to open %i times', async (times) => {
    failingKept = times;
    expect(await kept()).toEqual([{ text: 'still here' }]);
  });

  it('says when the browser gives no storage at all, as in a private window', async () => {
    const none = async () => Promise.reject(new DOMException('The operation failed for an unknown transient reason (e.g. out of memory).', 'UnknownError'));
    vi.stubGlobal('navigator', { storage: { getDirectory: none } });
    await expect((await worker()).openWasmDatabase('weave.db')).rejects.toThrow(/^NO_STORAGE: .*unknown transient reason/);
  }, 20_000);

  it('says the same when no file opens, and keeps a database in memory for as long as the tab is open', async () => {
    failing = Infinity;
    const { openWasmDatabase, openMemoryDatabase } = await worker();
    await expect(openWasmDatabase('weave.db')).rejects.toThrow(/^NO_STORAGE: /);
    const db = await openMemoryDatabase();
    db.exec("CREATE TABLE said (text TEXT); INSERT INTO said VALUES ('for now')");
    expect(db.prepare('SELECT text FROM said').all()).toEqual([{ text: 'for now' }]);
    // What an earlier normal window kept isn't touched by it.
    failing = 0;
    expect(await kept()).toEqual([{ text: 'still here' }]);
  }, 20_000);

  it('says so when it goes on failing, and has deleted nothing: the next start finds it all', async () => {
    const { openWasmDatabase } = await worker();
    // The check of the browser (a new file) passes, the files that are there don't open.
    failingKept = Infinity;
    await expect(openWasmDatabase('weave.db')).rejects.toThrow(/^The operation failed for an unknown transient reason/);
    failingKept = 0;
    expect(await kept()).toEqual([{ text: 'still here' }]);
  }, 20_000);
});
