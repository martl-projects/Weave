import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Did } from '@weave/core';

/*
 * What a person may use of a storage node. Everyone has the free allowance: the node's quota for each of their accounts,
 * and so many new accounts through their onboarding links, ever. Who needs more has a grant: more storage, more new
 * accounts, or both, until a day (a subscription that ran out) or for good.
 *
 *   allowances.json   {<person>: {<source>: {storage?, accounts?, until?}}}   the grants, each from a source: the
 *                     operator's word (weave-storage allowance), or a subscription that was paid (storagepaddle.ts).
 *                     Written from another process while the node runs. A person's grants add up.
 *   made.json         {<person>: n}   new accounts made through that person's links, ever
 *
 * A person is the identity their keys act for. The node learns it from the public key events its accounts hold; a key it
 * knows nothing of counts as a person of its own.
 *
 * New accounts are what is counted, not links or their uses: an account is what takes room here. Someone who has Weave
 * already and opens a link costs its creator nothing.
 */

/** New accounts through one person's links, ever, without a grant. */
export const FREE_ACCOUNTS = 20;

/** More than the free allowance, as it was granted. */
export interface Grant {
  /** Bytes for each of the person's accounts here; with any such grant, their sum is in place of the node's quota. */
  storage?: number;
  /** New accounts through their links, ever; with any such grant, their sum is in place of FREE_ACCOUNTS. */
  accounts?: number;
  /** The day it ends (ISO); without one it stays. */
  until?: string;
}

/** The source of a grant the operator gave by hand. */
export const OPERATOR = 'operator';

/** What a person has now: their grants that haven't run out, over the free allowance. */
export interface Allowance {
  /** Undefined: the node's quota. */
  storage?: number;
  accounts: number;
  /** New accounts made through their links so far. */
  made: number;
  /** The day the first of their grants ends. */
  until?: string;
}

function writeJson(path: string, value: unknown): void {
  const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, path);
}

const readJson = <T>(path: string, none: T): T => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : none);

const grantsFile = (dir: string) => join(dir, 'allowances.json');
const madeFile = (dir: string) => join(dir, 'made.json');

export class AllowanceStore {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  /** Every grant there is, run out or not: by person, then by source. */
  static grantsIn(dir: string): Record<string, Record<string, Grant>> {
    return readJson<Record<string, Record<string, Grant>>>(grantsFile(dir), {});
  }

  /** Give a person a grant from a source (in place of the one from there), or take that one away. */
  static grantIn(dir: string, person: Did, grant: Grant | undefined, source = OPERATOR): Record<string, Record<string, Grant>> {
    mkdirSync(dir, { recursive: true });
    const all = AllowanceStore.grantsIn(dir);
    const theirs = { ...(all[person] ?? {}) };
    if (!grant) delete theirs[source];
    else {
      const { storage, accounts, until } = grant;
      if (storage !== undefined && (!Number.isSafeInteger(storage) || storage <= 0)) throw new Error('storage is a number of bytes above 0');
      if (accounts !== undefined && (!Number.isSafeInteger(accounts) || accounts < 0)) throw new Error('accounts is a whole number');
      if (until !== undefined && Number.isNaN(Date.parse(until))) throw new Error('until is a date');
      if (storage === undefined && accounts === undefined) throw new Error('a grant gives storage, accounts, or both');
      theirs[source] = { ...(storage !== undefined ? { storage } : {}), ...(accounts !== undefined ? { accounts } : {}), ...(until !== undefined ? { until: new Date(until).toISOString() } : {}) };
    }
    if (Object.keys(theirs).length) all[person] = theirs;
    else delete all[person];
    writeJson(grantsFile(dir), all);
    return all;
  }

  /** What a person has now. */
  of(person: Did, now = Date.now()): Allowance {
    const live = Object.values(AllowanceStore.grantsIn(this.#dir)[person] ?? {}).filter((g) => !g.until || Date.parse(g.until) > now);
    const sum = (of: 'storage' | 'accounts') => (live.some((g) => g[of] !== undefined) ? live.reduce((n, g) => n + (g[of] ?? 0), 0) : undefined);
    const made = readJson<Record<string, number>>(madeFile(this.#dir), {})[person] ?? 0;
    const until = live.map((g) => g.until).filter((u): u is string => !!u).sort()[0];
    const storage = sum('storage');
    return { ...(storage !== undefined ? { storage } : {}), accounts: sum('accounts') ?? FREE_ACCOUNTS, made, ...(until ? { until } : {}) };
  }

  /** One more new account through a person's links; refused once they made all they may. */
  makeAccount(person: Did): void {
    const { accounts, made } = this.of(person);
    if (made >= accounts) throw new Error('whoever made this link has invited all the new people they may: ask them for more room, or open it with the Weave you have');
    const all = readJson<Record<string, number>>(madeFile(this.#dir), {});
    all[person] = made + 1;
    writeJson(madeFile(this.#dir), all);
  }
}
