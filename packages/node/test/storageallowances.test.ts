import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { b64u, createIdentity, holdMessage, sign } from '@weave/core';
import { StorageClient } from '@weave/net';
import { AllowanceStore, FREE_ACCOUNTS, PlanStore, StorageNode, storageServer, type StorageNetwork } from '../src/index.ts';

/*
 * What a person may use of a storage node: the free allowance for everyone (the node's quota, and so many new accounts
 * through their onboarding links, ever), and a grant for who needs more. Over a real WebSocket.
 */

const dirs: string[] = [];
const servers: Server[] = [];
const nodes: StorageNode[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  for (const node of nodes.splice(0)) await node.close();
});
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'weave-allowances-'));
  dirs.push(dir);
  const network = (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} });
  const node = await StorageNode.open({ dir, network });
  nodes.push(node);
  const server = storageServer(node, { origins: ['https://web.example'] });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const connect = async () => {
    const ws = new WebSocket(`ws://${base}/storage`, { headers: { origin: 'https://web.example' } } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('refused')));
    });
    return StorageClient.connect({
      send: (text) => ws.send(text),
      close: () => ws.close(),
      onMessage: (handle) => ws.addEventListener('message', (e) => handle(String(e.data))),
      onClose: (handle) => ws.addEventListener('close', () => handle()),
    });
  };
  return { node, dir, connect };
}

describe('allowances on a storage node', { timeout: 60_000 }, () => {
  it('counts the new accounts a person\'s links make, ever, and a grant gives more until it runs out', async () => {
    const { dir, connect } = await start();
    PlanStore.allowIn(dir, '*');
    const lena = createIdentity();
    const client = await connect();
    const link = await client.putPlan(lena, { sealed: 'p', check: 'c' });

    for (let i = 0; i < FREE_ACCOUNTS; i++) expect((await client.takePlan(link, 'c', true)).invite).toBeTruthy();
    await expect(client.takePlan(link, 'c', true)).rejects.toThrow(/invited all the new people they may/);
    // Someone who has Weave already costs nothing, and still comes in.
    expect(await client.takePlan(link, 'c', false)).toEqual({});

    // A grant, written while the node runs (the operator's command, a payment): more new accounts.
    AllowanceStore.grantIn(dir, lena.did, { accounts: FREE_ACCOUNTS + 2 });
    expect((await client.takePlan(link, 'c', true)).invite).toBeTruthy();
    expect((await client.takePlan(link, 'c', true)).invite).toBeTruthy();
    await expect(client.takePlan(link, 'c', true)).rejects.toThrow(/invited all the new people they may/);

    // One that ran out is the free allowance again; what was made stays counted.
    AllowanceStore.grantIn(dir, lena.did, { accounts: 1000, until: '2020-01-01' });
    await expect(client.takePlan(link, 'c', true)).rejects.toThrow(/invited all the new people they may/);
    // Taken away: the same.
    AllowanceStore.grantIn(dir, lena.did, { accounts: 1000 });
    expect((await client.takePlan(link, 'c', true)).invite).toBeTruthy();
    AllowanceStore.grantIn(dir, lena.did, undefined);
    await expect(client.takePlan(link, 'c', true)).rejects.toThrow(/invited all the new people they may/);

    // Someone else's links count for themselves.
    const kofi = createIdentity();
    const other = await client.putPlan(kofi, { sealed: 'k', check: 'c' });
    expect((await client.takePlan(other, 'c', true)).invite).toBeTruthy();
  });

  it('gives each of a person\'s accounts the storage they were granted, and says what they have', async () => {
    const { node, dir, connect } = await start();
    const [lena, browser] = [createIdentity(), createIdentity()];
    const client = await connect();
    await client.register(browser, node.invite());

    // An account nobody vouched for yet: the free allowance.
    const free = await client.allowance();
    expect(free).toEqual({ storage: 512 * 1024 * 1024, accounts: FREE_ACCOUNTS, made: 0 });

    // Lena's key says the node's holder holds for her: the account is hers.
    await client.hold([], { key: lena.did, sig: b64u.encode(sign(holdMessage(client.holder!), lena.keys.secretKey)) });
    AllowanceStore.grantIn(dir, lena.did, { storage: 10 * 1024 ** 3, accounts: 500, until: '2099-01-01' });
    expect(await client.allowance()).toEqual({ storage: 10 * 1024 ** 3, accounts: 500, made: 0, until: '2099-01-01T00:00:00.000Z' });
    expect((await client.usage()).quota).toBe(10 * 1024 ** 3);

    // Grants from several sources add up (the operator's, a subscription's); one taken away leaves the other.
    AllowanceStore.grantIn(dir, lena.did, { storage: 5 * 1024 ** 3, accounts: 100 }, 'paddle:sub_1');
    expect(await client.allowance()).toMatchObject({ storage: 15 * 1024 ** 3, accounts: 600 });
    AllowanceStore.grantIn(dir, lena.did, undefined, 'paddle:sub_1');

    // Run out: the node's quota again.
    AllowanceStore.grantIn(dir, lena.did, { storage: 10 * 1024 ** 3, until: '2020-01-01' });
    expect((await client.usage()).quota).toBe(512 * 1024 * 1024);
    expect(await client.allowance()).toEqual({ storage: 512 * 1024 * 1024, accounts: FREE_ACCOUNTS, made: 0 });
  });

  it('refuses a grant that gives nothing, or isn\'t one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weave-allowances-'));
    dirs.push(dir);
    const lena = createIdentity();
    expect(() => AllowanceStore.grantIn(dir, lena.did, {})).toThrow(/storage, accounts, or both/);
    expect(() => AllowanceStore.grantIn(dir, lena.did, { storage: -1 })).toThrow(/bytes above 0/);
    expect(() => AllowanceStore.grantIn(dir, lena.did, { accounts: 5, until: 'soon' })).toThrow(/a date/);
    expect(AllowanceStore.grantsIn(dir)).toEqual({});
  });
});
