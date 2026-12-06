import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { KIND_REKEY, KIND_SEALED, kindNames, spaceScope, type StoreQuery } from '@weave/core';
import { closeOpenStores, WeaveNode } from '../src/index.ts';

/*
 * Replica.select: what `events(filter)` gives, read only as far as the store narrows it down (6.12.2026, a home of
 * 66,000 events read all of them for each of dozens of questions per round). The same records in the same order, from
 * SQLite by its indexes, and from what is kept in memory (keepEvents) by an index of that.
 */

const dirs: string[] = [];
const nodes: WeaveNode[] = [];
afterAll(async () => {
  for (const node of nodes) await node.close().catch(() => {});
  closeOpenStores();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-select-'));
  dirs.push(dir);
  return dir;
};
const person = (name: string, dir = tempDir()) => {
  const node = WeaveNode.init(name, dir);
  nodes.push(node);
  return node;
};
const sync = (all: WeaveNode[]) => {
  for (let round = 0; round < 2; round++) for (const from of all) for (const to of all) if (from !== to) from.replica.events().forEach((e) => to.replica.ingest(e));
};

/** Asked both ways: the same records, in the same order. */
function same(node: WeaveNode, query: StoreQuery, filter?: (r: ReturnType<WeaveNode['replica']['events']>[number]) => boolean): number {
  const kinds = query.kinds && new Set(query.kinds);
  const expected = node.replica.events((r) => (query.scope === undefined || r.scope === query.scope) && (!kinds || kinds.has(r.kind)) && (query.author === undefined || r.author === query.author) && (!filter || filter(r)));
  const got = node.replica.select(query, filter);
  expect(got.map((r) => r.id)).toEqual(expected.map((r) => r.id));
  expect(got.map((r) => r.body)).toEqual(expected.map((r) => r.body));
  return got.length;
}

describe('Replica.select', () => {
  it('gives what events(filter) gives, from the store by its indexes and from what is kept', async () => {
    const martl = person('martl');
    const lena = person('Lena');
    const kofi = person('Kofi');
    const groups = [];
    for (let i = 0; i < 4; i++) {
      const name = `Group ${i}`;
      groups.push(await martl.createGroup(name));
      await lena.joinSpace(await martl.invite(name));
      await kofi.joinSpace(await martl.invite(name));
      sync([martl, lena, kofi]);
      if (i % 2 === 0) await martl.removeMember(name, kofi.identity.author);
      await martl.say({ space: name, text: `hello ${i}` });
      await lena.say({ space: name, text: `hi ${i}` });
    }
    const project = await martl.createProject({ name: 'Weave' });
    await lena.joinSpace(await martl.invite('Weave'));
    await lena.submit({ space: 'Weave', title: 'An idea' });
    sync([martl, lena, kofi]);

    const queries: StoreQuery[] = [
      ...groups.map((g) => ({ scope: spaceScope(g as never) })),
      ...groups.map((g) => ({ scope: spaceScope(g as never), kinds: kindNames(KIND_REKEY) })),
      { kinds: kindNames(KIND_REKEY) },
      { kinds: [KIND_SEALED] },
      { kinds: [KIND_SEALED], author: lena.identity.author },
      { author: martl.identity.author },
      { scope: spaceScope(project as never), author: lena.identity.author },
      { kinds: [] },
      { scope: 'nowhere' },
      {},
    ];
    const read = (node: WeaveNode) => queries.map((q) => same(node, q));
    const counts = read(martl);
    // Something to find, and the rekeys of the groups Kofi left among it.
    expect(counts.reduce((a, b) => a + b, 0)).toBeGreaterThan(50);
    expect(counts[queries.findIndex((q) => q.kinds?.[0] === KIND_REKEY && !q.scope)]).toBeGreaterThan(0);
    // A filter on top.
    same(martl, { kinds: [KIND_SEALED] }, (r) => r.author === lena.identity.author);

    // And the store is narrowed down: a space's records come without reading them all.
    const all = vi.spyOn(martl.replica.store, 'all2');
    try {
      martl.replica.select({ scope: spaceScope(groups[0] as never), kinds: kindNames(KIND_REKEY) });
      expect(all).not.toHaveBeenCalled();
    } finally {
      all.mockRestore();
    }

    // What is kept in memory (a browser's node, keepEvents): the same, also as it changes.
    await martl.close();
    const kept = WeaveNode.open(martl.home.dir, { keepEvents: true });
    nodes.push(kept);
    read(kept);
    await lena.say({ space: 'Group 1', text: 'later' });
    await lena.submit({ space: 'Weave', title: 'Another idea' });
    lena.replica.events().forEach((e) => kept.replica.ingest(e));
    read(kept);
  });
});
