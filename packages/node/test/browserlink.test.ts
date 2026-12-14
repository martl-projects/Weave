import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { b64u } from '@weave/core';
import { closeOpenStores, browserLinkUrl, linkToken, openLink, readBrowserLink, WeaveNode, type BrowserHandover } from '../src/index.ts';

/*
 * A browser linked to a person's Weave (docs/web-stage2.md): one of their computers gives it a key of its own, without
 * the recovery words, through the storage node it'll use. It is the person there, and can be revoked like an agent.
 */

const dirs: string[] = [];
const nodes: WeaveNode[] = [];
afterAll(async () => {
  for (const node of nodes) await node.close().catch(() => {});
  closeOpenStores();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-browserlink-'));
  dirs.push(dir);
  return dir;
};
const person = (name: string) => {
  const node = WeaveNode.init(name, tempDir());
  nodes.push(node);
  return node;
};
const sync = (from: WeaveNode, to: WeaveNode) => from.replica.events().forEach((e) => to.replica.ingest(e));

describe('a linked browser', () => {
  it('reads a pasted link: its storage node (Weave Web’s is elsewhere) and its secret', () => {
    const secret = new Uint8Array(32).fill(5);
    const web = readBrowserLink(`Here: ${browserLinkUrl('https://web.martl.io', secret)} (15 minutes)`);
    expect(web?.storage).toBe('https://storage.martl.io');
    expect([...web!.secret]).toEqual([...secret]);
    expect(readBrowserLink(browserLinkUrl('http://127.0.0.1:8790/', secret))?.storage).toBe('http://127.0.0.1:8790');
    expect(readBrowserLink('abandon ability able about above absent')).toBeUndefined();
    expect(readBrowserLink('https://web.martl.io/#link=short')).toBeUndefined();
  });

  // The storage node's handovers, as storageserver.ts keeps them.
  const waiting = new Map<string, string>();
  // What it refuses as too big (413), and how often it did.
  let tooBig = Infinity;
  let refused = 0;
  // Whether it ends the connection there instead of answering, as one does that stops listening part-way.
  let hangUp = false;
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      const token = req.url!.slice('/link/'.length);
      if (req.method === 'GET') return res.writeHead(waiting.has(token) ? 200 : 404).end(waiting.get(token));
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (body.length > tooBig && hangUp) return void (refused++, req.socket.destroy());
        if (body.length > tooBig) return void (refused++, res.writeHead(413).end());
        waiting.set(token, body);
        res.writeHead(201).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => server.close());

  it('is the person, without the recovery words, and can be revoked', async () => {
    const martl = person('martl');
    const lena = person('Lena');
    await martl.createProject({ name: 'Party' });
    await lena.joinSpace(await martl.invite('Party'));
    sync(lena, martl);
    sync(martl, lena);
    await martl.say({ space: 'Party', text: 'see you saturday' });

    const linked = await martl.linkBrowser({ url, name: 'my phone' });
    expect(linked.name).toBe('my-phone');
    const secret = b64u.decode(new URL(linked.link).hash.slice('#link='.length));
    expect(linked.link.startsWith(`${url}/#link=`)).toBe(true);
    const handover = openLink<BrowserHandover>(secret, waiting.get(linkToken(secret))!);
    // What the storage node holds doesn't open without the link's secret.
    expect(waiting.get(linkToken(secret))).not.toContain(handover.secretKey);

    const web = await WeaveNode.fromBrowserLink(handover, tempDir());
    nodes.push(web);
    expect(web.identity.author).toBe(martl.identity.author);
    expect(web.identity.did).toBe(linked.key);
    expect(martl.replica.authority.grant(linked.key)).toMatchObject({ role: 'agent', permissions: ['*'], name: 'browser:my-phone' });
    // The newest of martl's spaces came with the link: readable before it has synced with anyone.
    expect(handover.recent?.length).toBeGreaterThan(0);
    expect((await web.messages('Party')).map((m) => m.text)).toContain('see you saturday');

    // It reads martl's spaces, and what it says is martl's, not an agent's.
    sync(martl, web);
    sync(lena, web);
    expect((await web.spaces()).map((s) => s.name)).toContain('Party');
    expect((await web.messages('Party')).map((m) => m.text)).toContain('see you saturday');
    await web.say({ space: 'Party', text: 'from the web' });
    sync(web, lena);
    const said = (await lena.messages('Party')).find((m) => m.text === 'from the web');
    expect(said?.by).toEqual({ did: martl.identity.author, name: 'martl' });

    // Direct chats are martl's too (they chat as friends, who follow each other).
    await martl.setEdge({ edge: 'follow', who: lena.identity.author, on: true });
    await lena.setEdge({ edge: 'follow', who: martl.identity.author, on: true });
    sync(martl, lena);
    sync(lena, martl);
    sync(martl, web);
    sync(lena, web);
    const chat = await lena.openChat(martl.identity.author);
    await lena.say({ space: chat.id, text: 'just for you' });
    sync(lena, web);
    const webChat = await web.openChat(lena.identity.author);
    expect((await web.messages(webChat.id)).map((m) => m.text)).toContain('just for you');

    // A space martl joins later reaches it through martl's computers.
    await martl.createGroup('Later');
    await martl.reconcile();
    sync(martl, web);
    await web.reconcile();
    expect((await web.spaces()).map((s) => s.name)).toContain('Later');

    // It can't link browsers or add keys: that takes a computer of martl's.
    await expect(web.linkBrowser({ url })).rejects.toThrow(/from one of your own computers/);

    // Revoked on martl's computer: what it says after that counts nowhere.
    await martl.revokeKey({ key: linked.key });
    sync(martl, lena);
    await web.say({ space: 'Party', text: 'after the revoke' });
    sync(web, lena);
    expect((await lena.messages('Party')).map((m) => m.text)).not.toContain('after the revoke');
  });

  it('fits a big account into what the storage node takes: the keys whole, the places as room allows, the rest by syncing', async () => {
    const martl = person('martl');
    await martl.createProject({ name: 'Old' });
    for (let i = 0; i < 30; i++) await martl.say({ space: 'Old', text: `old ${i} ${'x'.repeat(400)}` });
    await martl.createProject({ name: 'New' });
    for (let i = 0; i < 30; i++) await martl.say({ space: 'New', text: `new ${i} ${'x'.repeat(400)}` });
    const sizeOf = async () => {
      const linked = await martl.linkBrowser({ url });
      const secret = b64u.decode(new URL(linked.link).hash.slice('#link='.length));
      return { handover: openLink<BrowserHandover>(secret, waiting.get(linkToken(secret))!), sealed: waiting.get(linkToken(secret))!.length };
    };
    const whole = await sizeOf();
    const must = JSON.stringify({ ...whole.handover, recent: undefined }).length;
    const before = WeaveNode.linkBudgets;
    try {
      // Room for the keys and a little of the places: the handover stays under it, and the newest comes first.
      const budget = must + Math.floor((JSON.stringify(whole.handover.recent).length) / 3);
      WeaveNode.linkBudgets = [budget];
      const small = await sizeOf();
      expect(JSON.stringify(small.handover).length).toBeLessThanOrEqual(budget + 200);
      expect(small.handover.recent!.length).toBeLessThan(whole.handover.recent!.length);
      const web = await WeaveNode.fromBrowserLink(small.handover, tempDir());
      nodes.push(web);
      expect(web.identity.author).toBe(martl.identity.author);
      expect((await web.spaces()).map((s) => s.name).sort()).toEqual(['New', 'Old']);
      expect((await web.messages('New')).at(-1)?.text).toMatch(/^new 29 /);
      // What didn't fit comes as everything later does.
      sync(martl, web);
      expect(await web.messages('Old')).toHaveLength(30);
      expect(await web.messages('New')).toHaveLength(30);

      // A storage node from before takes less and says 413: the handover is made again, smaller, for the same link.
      const limit = Math.floor(whole.sealed * 0.8);
      tooBig = limit;
      WeaveNode.linkBudgets = [must * 100, budget];
      const again = await sizeOf();
      expect(again.sealed).toBeLessThanOrEqual(limit);
      expect(refused).toBe(1);

      // Not even the keys fit: said with their size, and the key made for the browser counts for nothing.
      WeaveNode.linkBudgets = [must - 1];
      const keys = (await martl.keys()).length;
      await expect(martl.linkBrowser({ url, name: 'too-big' })).rejects.toThrow(/your account's own events are \d+\.\d MB/);
      expect((await martl.keys()).find((k) => k.name === 'browser:too-big' || k.name === 'too-big')?.revokedAfter).toBe(0);
      expect((await martl.keys()).length).toBe(keys + 1);
    } finally {
      WeaveNode.linkBudgets = before;
      tooBig = Infinity;
    }
  });

  it('counts the room in bytes as they are sent, and takes a connection that ends for "too big"', async () => {
    const martl = person('Jörg Müßig');
    await martl.createProject({ name: 'Party' });
    for (let i = 0; i < 60; i++) await martl.say({ space: 'Party', text: `line ${i} ${'x'.repeat(400)}` });
    const linked = await martl.linkBrowser({ url });
    const secret = b64u.decode(new URL(linked.link).hash.slice('#link='.length));
    const sealed = waiting.get(linkToken(secret))!;
    const whole = openLink<BrowserHandover>(secret, sealed);
    const must = JSON.stringify({ ...whole, recent: undefined });
    const before = WeaveNode.linkBudgets;
    try {
      // Room for the keys by their letters, which is less than they are sent as: an umlaut is two bytes.
      expect(Buffer.byteLength(must)).toBeGreaterThan(must.length);
      WeaveNode.linkBudgets = [must.length + 2];
      await expect(martl.linkBrowser({ url, name: 'letters' })).rejects.toThrow(/your account's own events are/);

      // The storage node ends the connection on the big one: the smaller one is made and taken.
      tooBig = Math.floor(sealed.length * 0.8);
      hangUp = true;
      refused = 0;
      WeaveNode.linkBudgets = [Buffer.byteLength(must) * 100, Buffer.byteLength(must) + 4000];
      const again = await martl.linkBrowser({ url, name: 'smaller' });
      expect(refused).toBe(1);
      expect(waiting.get(linkToken(b64u.decode(new URL(again.link).hash.slice('#link='.length))))!.length).toBeLessThanOrEqual(tooBig);

      // Nothing gets through at all: said so, and the key made for the browser counts for nothing.
      tooBig = 0;
      await expect(martl.linkBrowser({ url, name: 'cut' })).rejects.toThrow(/the storage node wasn't reached/);
      expect((await martl.keys()).find((k) => k.name === 'browser:cut' || k.name === 'cut')?.revokedAfter).toBe(0);
    } finally {
      WeaveNode.linkBudgets = before;
      tooBig = Infinity;
      hangUp = false;
    }
  });

  it('brings every place its newest, however much was said elsewhere since', async () => {
    const martl = person('martl');
    await martl.createGroup('Family');
    for (let i = 0; i < 3; i++) await martl.say({ space: 'Family', text: `family ${i}` });
    await martl.createProject({ name: 'Busy' });
    for (let i = 0; i < 120; i++) await martl.say({ space: 'Busy', text: `busy ${i} ${'x'.repeat(400)}` });
    const take = async () => {
      const linked = await martl.linkBrowser({ url });
      const secret = b64u.decode(new URL(linked.link).hash.slice('#link='.length));
      return openLink<BrowserHandover>(secret, waiting.get(linkToken(secret))!);
    };
    const whole = await take();
    const before = WeaveNode.linkBudgets;
    try {
      // Room for the keys, the places and about half of what was said.
      const all = JSON.stringify(whole).length;
      const said = whole.recent!.filter((e) => JSON.stringify(e).length > 400).reduce<number>((n, e) => n + JSON.stringify(e).length, 0);
      WeaveNode.linkBudgets = [all - Math.floor(said / 2)];
      const web = await WeaveNode.fromBrowserLink(await take(), tempDir());
      nodes.push(web);
      const busy = await web.messages('Busy');
      expect(busy.length).toBeGreaterThan(40);
      expect(busy.length).toBeLessThan(120);
      expect(busy.at(-1)?.text).toMatch(/^busy 119 /);
      expect((await web.messages('Family')).map((m) => m.text)).toEqual(['family 0', 'family 1', 'family 2']);
    } finally {
      WeaveNode.linkBudgets = before;
    }
  });

  it('gets no place that is only for the computers, and lets one go that becomes so', async () => {
    const martl = person('martl');
    await martl.createProject({ name: 'Party' });
    await martl.createProject({ name: 'Diary' });
    await martl.say({ space: 'Diary', text: 'just for me' });
    const diary = await martl.setDevicesOnly({ space: 'Diary', on: true });
    expect(diary.devicesOnly).toBe(true);

    const linked = await martl.linkBrowser({ url, name: 'laptop' });
    const secret = b64u.decode(new URL(linked.link).hash.slice('#link='.length));
    const handover = openLink<BrowserHandover>(secret, waiting.get(linkToken(secret))!);
    // Neither its keys nor anything of it go with the link.
    expect(handover.spaces.map((s) => s.name)).toEqual(['Party']);
    expect(JSON.stringify(handover.recent)).not.toContain(diary.id);

    const web = await WeaveNode.fromBrowserLink(handover, tempDir());
    nodes.push(web);
    // The index martl's devices share lists it (his other computers need it), marked: the browser doesn't take it.
    sync(martl, web);
    await web.reconcile();
    expect((await web.spaces()).map((s) => s.name)).toEqual(['Party']);

    // Party becomes only for the computers too: the browser, which has it, lets it go.
    await martl.setDevicesOnly({ space: 'Party', on: true });
    sync(martl, web);
    await web.reconcile();
    expect(await web.spaces()).toEqual([]);
    // Nor does it ask its storage node to hold it.
    const party = (await martl.spaces()).find((s) => s.name === 'Party')!;
    expect(web.sessionAccess().spaces().map((h) => h.space)).not.toContain(`project:${party.id}`);
    await expect(web.setDevicesOnly({ space: 'Party', on: false })).rejects.toThrow(/one of your computers/);

    // And back: it's there again.
    await martl.setDevicesOnly({ space: 'Party', on: false });
    sync(martl, web);
    await web.reconcile();
    expect((await web.spaces()).map((s) => s.name)).toEqual(['Party']);
  });

  it('opens once, and only with its secret', async () => {
    const martl = person('martl');
    const linked = await martl.linkBrowser({ url });
    const secret = b64u.decode(new URL(linked.link).hash.slice('#link='.length));
    expect(() => openLink(new Uint8Array(32), waiting.get(linkToken(secret))!)).toThrow();
    await expect(martl.linkBrowser({ url: 'http://example.org' })).rejects.toThrow(/https/);
  });
});
