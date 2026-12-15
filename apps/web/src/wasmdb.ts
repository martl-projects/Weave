import sqlite3InitModule, { type Database } from '@sqlite.org/sqlite-wasm';
import type { SqlDatabase, SqlStatement, SqlValue } from '@weave/node/web';

/*
 * A database on OPFS, for a Worker. The SAH pool VFS needs no cross-origin isolation and is synchronous once it is open,
 * which LogStore needs. It lets one tab at a time hold the files, so the caller takes a lock first.
 */

/** The files a new pool gets (sqlite-wasm's own number): one whose making was interrupted is brought up to it. */
const FILES = 6;
/** In a constant of its own: the package documents forceReinitIfPreviouslyFailed, its types leave it out. */
const POOL = { name: 'weave', preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true };
/** Heads the error where the browser gives this page no storage at all (app.ts tells the person what to do). */
export const NO_STORAGE = 'NO_STORAGE';
/** Whether this page gets storage at all: its folder, and a file opened in it. Throws what the browser says where not. */
async function tryStorage(): Promise<void> {
  const folder = await navigator.storage.getDirectory();
  const name = `.weave-check-${Math.random().toString(36).slice(2)}`;
  const file = (await folder.getFileHandle(name, { create: true })) as FileSystemFileHandle & { createSyncAccessHandle(): Promise<{ close(): void }> };
  try {
    (await file.createSyncAccessHandle()).close();
  } finally {
    await folder.removeEntry(name).catch(() => {});
  }
}

/** How long to wait before each further try, in ms: some 5 seconds in all, before the page says it doesn't start (app.ts). */
const AGAIN = [100, 200, 400, 800, 1500, 2000];

/** The pool holds its files open, so a Worker opens it once. */
let opening: ReturnType<typeof openPool> | undefined;

/**
 * A browser's storage can fail for a moment: Safari's says "unknown transient reason", and a Worker just ended may
 * still hold the files. So it is tried again. What is there must outlive every failure: left to itself, sqlite-wasm
 * deletes the whole pool when it can't open it, and this browser's copy of the account with it (preserveOnInitFailure).
 */
async function openPool() {
  const sqlite3 = await sqlite3InitModule();
  for (let tries = 0; ; tries++) {
    try {
      const pool = await sqlite3.installOpfsSAHPoolVfs(POOL);
      await pool.reserveMinimumCapacity(FILES);
      if (tries) console.info(`weave: the storage of this browser opened at try ${tries + 1}`);
      return pool;
    } catch (error) {
      const wait = AGAIN[tries];
      if (wait === undefined) {
        // Not even a new file opens: a private window, in browsers that keep nothing there. The page says so.
        await tryStorage().catch((none: Error) => Promise.reject(new Error(`${NO_STORAGE}: ${none.message}`)));
        throw error;
      }
      console.warn(`weave: the storage of this browser didn't open (${(error as Error).name}: ${(error as Error).message}): again in ${wait} ms`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** Open it, or try anew when asked again after it failed. */
const thePool = () => (opening ??= openPool().catch((error: unknown) => ((opening = undefined), Promise.reject(error))));

export async function openWasmDatabase(name: string): Promise<SqlDatabase> {
  const pool = await thePool();
  return wasmDatabase(new pool.OpfsSAHPoolDb(`/${name}`));
}

/** A database in memory, where the browser gives no storage: gone with this Worker. */
export async function openMemoryDatabase(): Promise<SqlDatabase> {
  const sqlite3 = await sqlite3InitModule();
  return wasmDatabase(new sqlite3.oo1.DB(':memory:'));
}

/** Everything in the pool goes. The database has to be closed. */
export async function wipeDatabases(): Promise<void> {
  const pool = await thePool();
  await pool.wipeFiles();
}

/** The part of sqlite-wasm's database the store uses, wherever its files are. */
type WasmDb = Pick<Database, 'exec' | 'close' | 'prepare'>;

export function wasmDatabase(db: WasmDb): SqlDatabase {
  return {
    exec: (sql) => void db.exec(sql),
    close: () => void db.close(),
    prepare(sql): SqlStatement {
      const statement = db.prepare(sql);
      /** Bind, do `work`, and leave the statement ready for the next time, whatever happened. */
      const using = <T>(values: SqlValue[], work: () => T): T => {
        try {
          if (values.length) statement.bind(values);
          return work();
        } finally {
          statement.reset(true);
        }
      };
      return {
        run: (...values) => using(values, () => void statement.step()),
        get: (...values) => using(values, () => (statement.step() ? statement.get({}) : undefined)),
        all: (...values) =>
          using(values, () => {
            const rows: unknown[] = [];
            while (statement.step()) rows.push(statement.get({}));
            return rows;
          }),
      };
    },
  };
}
