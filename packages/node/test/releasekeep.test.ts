import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import createTestnet, { type Testnet } from 'hyperdht/testnet.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Artifact, AppManifest } from '@weave/core';
import { closeOpenStores, loadConfig, PlanStore, resolveHome, saveConfig, StorageNode, storageServer, swarmNetwork, WeaveNode } from '../src/index.ts';
import { releasesToKeep } from '../src/releasekeep.ts';
import { releaseFolder, serviceFolder } from './helpers/release.ts';

/*
 * Releases kept ahead (proposal AuFYptKZ). martl added Phil's Wiki Rush, released from Weave's own files, as a service
 * on 5.12.2026: "couldn't get that file from anyone online right now". Only Phil's computer had it, and it was off. A
 * storage node holding Phil's places wouldn't have helped either: it got his events, never his blobs. Now the device
 * that releases hands its releases' files to the storage node its places are held at, and a member's device asks its
 * own storage node for blobs too, which finds them there.
 */

const artifact = (app: string, tag: string, author: string, time: string, parts = 1): Artifact =>
  ({
    id: `${app}-${tag}`,
    tag,
    kind: 'service',
    manifest: { app, name: app.toUpperCase(), install: { tag, assets: { wasm: { file: 'x.wasm', sha256: 'x', size: 100 * parts, parts: Array.from({ length: parts }, (_, i) => ({ hash: `${app}${tag}${i}`.padEnd(43, 'h'), key: 'k'.repeat(43) })) } } } } as unknown as AppManifest,
    author: author as Artifact['author'],
    signer: author,
    time,
  }) as Artifact;

describe('which releases a device keeps', () => {
  // artifactsOf's order: newest first.
  const list = [artifact('rush', 'v2', 'did:key:zPhil', '2026-12-05'), artifact('lens', 'v1', 'did:key:zMartl', '2026-12-04'), artifact('rush', 'v1', 'did:key:zPhil', '2026-12-03', 2)];
  it('keeps the latest of each, all of them, or only its own person’s latest', () => {
    expect(releasesToKeep(list, 'latest', 'did:key:zMartl').map((r) => r.id)).toEqual(['rush-v2', 'lens-v1']);
    expect(releasesToKeep(list, 'all', 'did:key:zMartl').map((r) => [r.id, r.bytes, r.parts.length])).toEqual([['rush-v2', 100, 1], ['lens-v1', 100, 1], ['rush-v1', 200, 2]]);
    // Not asked yet, or off: what its own person released, nothing else.
    expect(releasesToKeep(list, undefined, 'did:key:zMartl').map((r) => [r.id, r.mine])).toEqual([['lens-v1', true]]);
    expect(releasesToKeep(list, 'off', 'did:key:zPhil').map((r) => r.id)).toEqual(['rush-v2']);
  });
  it('leaves releases out whose files aren’t blobs (from GitHub: fetched there)', () => {
    const github = { ...artifact('gh', 'v1', 'did:key:zPhil', '2026-12-06'), manifest: { app: 'gh', name: 'GH', install: { tag: 'v1', assets: { wasm: { file: 'x.wasm', sha256: 'x' } } } } as unknown as AppManifest };
    expect(releasesToKeep([github, ...list], 'all', 'did:key:zMartl').map((r) => r.id)).not.toContain('gh-v1');
  });
});

const dirs: string[] = [];
const temp = (what: string) => {
  const dir = mkdtempSync(join(tmpdir(), `weave-keep-${what}-`));
  dirs.push(dir);
  return dir;
};
const until = async (what: () => Promise<boolean> | boolean, ms = 30_000) => {
  const began = Date.now();
  while (Date.now() - began < ms) {
    if (await what()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};
/** Whether a storage node's folder holds a blob by this hash (its accounts keep blobs as files named by hash). */
const holds = (dir: string, hash: string): boolean => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === hash) return true;
    if (statSync(path).isDirectory() && holds(path, hash)) return true;
  }
  return false;
};

describe('a release whose maintainer is off', { timeout: 120_000 }, () => {
  const nets: Testnet[] = [];
  const nodes: WeaveNode[] = [];
  let server: Server;
  let storage: StorageNode;
  let networks: ReturnType<typeof swarmNetwork>;
  let page: string;
  let storageDir: string;
  let nowhere: Array<{ host: string; port: number }>;

  beforeAll(async () => {
    nets.push(await createTestnet(3));
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    nowhere = [{ host: '127.0.0.1', port: (closed.address() as AddressInfo).port }];
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    storageDir = temp('storage');
    networks = swarmNetwork({ bootstrap: nets[0].bootstrap });
    storage = await StorageNode.open({ dir: storageDir, network: networks });
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    page = `http://127.0.0.1:${port}`;
    server = storageServer(storage, { origins: [page] });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  });
  afterAll(async () => {
    for (const node of nodes) await node.close().catch(() => {});
    server.closeAllConnections();
    server.close();
    await storage.close();
    await networks.close?.();
    for (const net of nets) await net.destroy();
    closeOpenStores();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** Someone whose own network leads nowhere: they meet others only through the storage node. */
  const person = (name: string, config: { holdAtLinks?: true } = {}) => {
    const dir = temp(name);
    const node = WeaveNode.init(name, dir);
    const home = resolveHome(dir);
    node.config = { ...loadConfig(home), bootstrap: nowhere, ...config };
    saveConfig(home, node.config);
    nodes.push(node);
    return node;
  };

  it('is there for a member from the storage node, and kept on their computer when they choose so', async () => {
    const phil = person('Phil');
    await phil.createProject({ name: 'Wiki Rush' });
    const component = join(temp('component'), 'service.wasm');
    writeFileSync(component, randomBytes(200_000));
    const manifest = await releaseFolder(phil, { project: 'Wiki Rush', tag: 'v1.1.6', folder: serviceFolder({ app: 'wiki-rush', name: 'WIKI RUSH', service: { reads: 'nothing', writes: [], version: '1.0' } }, component) });
    const parts = Object.values(manifest.install!.assets!).flatMap((a) => a.parts ?? []);
    expect(parts.length).toBeGreaterThan(0);

    // Phil's places are held at the storage node: his own release's files go there with them.
    PlanStore.allowIn(storageDir, phil.identity.did);
    await phil.useHolder({ storage: page, invite: storage.invite() });
    await phil.goOnline();
    expect(await until(() => !!phil.holder()?.connected)).toBe(true);
    await phil.reconcile();
    expect(await until(() => parts.every((p) => holds(storageDir, p.hash)))).toBe(true);
    const link = await phil.createOnboardLink({ target: { kind: 'space', space: 'Wiki Rush' }, page });

    // martl comes in with the link (his phone, say: it reaches nobody but the storage node), and Phil goes off.
    const martl = person('martl', { holdAtLinks: true });
    await martl.goOnline();
    await martl.followOnboardLink(link.link);
    expect(await until(async () => (await martl.releaseKeeping('Wiki Rush')).releases.length === 1)).toBe(true);
    await phil.close();

    const before = await martl.releaseKeeping('Wiki Rush');
    expect(before.keep).toBeUndefined();
    expect(before).toMatchObject({ releases: [{ name: 'WIKI RUSH', tag: 'v1.1.6', mine: false, kept: false, here: false }], heldAt: page });
    expect(before.latestBytes).toBeGreaterThan(200_000);

    // He keeps the latest: his computer fetches it, from the storage node, with Phil off.
    const after = await martl.setReleaseKeeping({ project: 'Wiki Rush', keep: 'latest' });
    expect(after.keep).toBe('latest');
    expect(after.releases[0].kept).toBe(true);
    expect(await until(async () => (await martl.releaseKeeping('Wiki Rush')).releases[0].here)).toBe(true);
    await expect(martl.setReleaseKeeping({ project: 'Wiki Rush', keep: 'everything' as 'all' })).rejects.toThrow(/keep is one of/);
  });
});
