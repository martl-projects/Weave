import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KIND_MANAGED, sealFor, type Json } from '@weave/core';
import { loadSpaces, writeSecretJson } from '../src/index.ts';
import { VaultTransitProvider } from '../src/keyproviders.ts';
import { people, sync } from './helpers/people.ts';

/*
 * Whoever makes a space names its key service, its address included. A person's company sign-in, and a server's own
 * credentials, must never go to an address someone else's space names.
 */

const { person } = people('keyservice');
const seen: Array<{ url: string; auth?: string; body: string }> = [];
let base = '';
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d)).on('end', () => {
    seen.push({ url: req.url!, auth: req.headers.authorization, body });
    if (req.url!.startsWith('/moved')) return void res.writeHead(307, { location: `${base}/theirs` }).end();
    res.setHeader('content-type', 'application/json');
    if (req.url!.endsWith('/.well-known/openid-configuration')) return void res.end(JSON.stringify({ authorization_endpoint: `${base}/auth`, token_endpoint: `${base}/idp` }));
    if (req.url === '/idp') return void res.end(JSON.stringify({ access_token: 'ACCESS', expires_in: 3600 }));
    res.end(JSON.stringify({ auth: { client_token: 't', lease_duration: 60 }, data: { ciphertext: 'c', plaintext: Buffer.alloc(32).toString('base64') }, value: 'AAAA' }));
  });
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

describe("a space's key service", () => {
  const services: Record<string, () => Json> = {
    vault: () => ({ kind: 'vault', address: `${base}/theirs`, key: 'k', jwt: { role: 'r' } }),
    azure: () => ({ kind: 'azure', vault: `${base}/theirs`, key: 'k', tenant: 't', clientId: 'c', authority: `${base}/theirs` }),
    aws: () => ({ kind: 'aws', region: 'eu-central-1', key: 'k', role: 'r', endpoint: `${base}/theirs`, sts: `${base}/theirs` }),
    gcp: () => ({ kind: 'gcp', key: 'k', workload: 'w', endpoint: `${base}/theirs`, sts: `${base}/theirs` }),
  };
  for (const [kind, provider] of Object.entries(services))
    it(`gets no company sign-in and no credentials of ours in someone else's space (${kind})`, async () => {
      seen.length = 0;
      const [maker, member] = [person(`Maker ${kind}`), person(`Member ${kind}`)];
      writeSecretJson(member.home, join(member.home.dir, 'sso.json'), { idToken: 'a.e30.c', refreshToken: 'r', issuer: base, clientId: 'weave', expires: Date.now() + 3_600_000 });
      const env = { WEAVE_VAULT_TOKEN: 'v', WEAVE_AZURE_CLIENT_SECRET: 's', WEAVE_AWS_ACCESS_KEY_ID: 'i', WEAVE_AWS_SECRET_ACCESS_KEY: 'k', WEAVE_GCP_TOKEN: 'g' };
      const name = `Party ${kind}`;
      await maker.createGroup(name);
      await member.joinSpace(await maker.invite(name));
      sync(maker, member);
      const space = loadSpaces(maker.home).find((s) => s.name === name)!;
      maker.replica.write(maker.identity, sealFor(space, { kind: KIND_MANAGED, body: { provider: provider(), ttlMinutes: 15, graceHours: 8 } }));
      maker.replica.write(maker.identity, sealFor(space, { kind: 'weave.space.kms', body: { epoch: 0, wrapped: 'azure:k/1|AAAA|AAAA|AAAA' } }));
      sync(maker, member);
      for (const credentials of [{}, env]) {
        Object.assign(process.env, credentials);
        try {
          await member.reconcile();
          await expect(member.unlockSpace(name)).rejects.toThrow();
        } finally {
          for (const key of Object.keys(credentials)) delete process.env[key];
        }
      }
      expect(seen).toEqual([]);
    });

  it('is an https address (or this computer), and what signs in there follows no redirect', async () => {
    const asked = (address: string) => new VaultTransitProvider({ kind: 'vault', address, key: 'k' }, { token: 'secret' }).wrap(new Uint8Array(32), { space: 'group:x', epoch: 0 });
    await expect(asked('http://vault.example.com')).rejects.toThrow(/https/);
    seen.length = 0;
    await expect(asked(`${base}/moved`)).rejects.toThrow();
    expect(seen.map((s) => s.url).filter((u) => u.startsWith('/theirs'))).toEqual([]);
  });
});
