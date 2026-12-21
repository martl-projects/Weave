import { existsSync } from 'node:fs';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { b64u, boxTo, decodeInvite, joinProof, didFromPublicKey, generateKeyPair, kemKeys, openBox, type Box, type Json } from '@weave/core';
import { duplexPair, PeerSession2 } from '@weave/net';
import { loadConfig, resolveHome, saveConfig, signInNonce, WeaveNode } from '../src/index.ts';
import { SIGN_IN_FIRST } from '../src/keydesk.ts';
import { reach } from './helpers/asking.ts';
import { people, sync } from './helpers/people.ts';
import { OidcStub, VaultStub } from './helpers/stubs.ts';

/*
 * Only the company's node signs in to its key service; everyone else asks it (keydesk.ts). Who gets a key: a member, by
 * the key their connection proved, whose company sign-in holds now. No token goes anywhere but to the company's node.
 */

const { person, home, nodes } = people('keydesk');
let oidc: OidcStub;
let vault: VaultStub;
beforeAll(async () => {
  oidc = await new OidcStub().start();
  vault = await new VaultStub(oidc).start();
});
afterAll(async () => {
  await vault.stop();
  await oidc.stop();
});
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const syncAll = (all: WeaveNode[]) => {
  reach(all);
  for (let round = 0; round < 2; round++) for (const from of all) for (const to of all) if (from !== to) sync(from, to);
};

async function company(key: string, employees: string[]) {
  vault.createKey(key);
  const acme = person('Acme');
  acme.kmsCredentials = { token: vault.rootToken };
  await acme.createCompany({ name: 'Acme', provider: { kind: 'vault', address: vault.address, key }, issuer: oidc.issuer, audience: 'weave', admins: 'weave-admins' });
  await settle();
  await acme.say({ space: 'Acme', text: 'welcome' });
  const link = await acme.enrollLink();
  const made: WeaveNode[] = [];
  for (const name of employees) {
    const node = await WeaveNode.enroll(link, home(), { idToken: ({ nonce }) => oidc.token({ nonce, sub: name, email: `${name}@acme.example`, groups: ['employees'] }), name });
    nodes.push(node);
    made.push(node);
  }
  const all = [acme, ...made];
  return { acme, made, all, group: (await acme.company())!.group.id };
}
async function settled(all: WeaveNode[]) {
  const [acme, ...rest] = all;
  // Let in, then the group arrives and they sign in there; then the company vouches for them.
  for (let round = 0; round < 2; round++) {
    syncAll(all);
    for (const node of rest) await node.reconcile();
    await settle();
    syncAll(all);
    await acme.reconcile();
  }
  syncAll(all);
}
/** A question as a member's node asks it, with the key that opens the answer. */
const question = (space: string, extra: Record<string, unknown> = {}) => {
  const once = generateKeyPair();
  return { once, q: { keys: 1, op: 'unwrap', space: `group:${space}`, epoch: 1, wrapped: 'x', to: { key: didFromPublicKey(once.publicKey), kem: b64u.encode(kemKeys(once.secretKey).publicKey) }, ...extra } as unknown as Json };
};
const texts = async (node: WeaveNode) => (await node.messages('Acme')).map((m) => m.text);

describe("the company's node hands out its half of the keys", { timeout: 120_000 }, () => {
  it('to those whose connection and sign-in prove it, over a real connection, with the key service seeing only the company', async () => {
    const { acme, made: [lena], all } = await company('desk-wire', ['lena']);
    syncAll(all);
    const seen: string[] = [];
    const [sa, sb] = duplexPair();
    for (const s of [sa, sb]) s.on('data', (d: { toString(): string }) => seen.push(d.toString()));
    const atAcme = new PeerSession2(acme.replica, sa, { access: acme.sessionAccess() });
    const atLena = new PeerSession2(lena.replica, sb, { access: lena.sessionAccess() });
    try {
      await expect.poll(() => atLena.answers).toBe(true);
      lena.askNode = (_person, q) => atLena.ask(q);
      await lena.reconcile();
      await settle(600);
      await acme.reconcile();
      await expect.poll(() => texts(lena), { timeout: 8000 }).toContain('welcome');
      // Neither the token nor a half travels readable even inside the connection.
      expect(seen.join('')).not.toMatch(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
      expect(vault.audit.length).toBeGreaterThan(0);
      expect(vault.audit.some((l) => l.sub === 'lena')).toBe(false);
    } finally {
      atLena.close();
      atAcme.close();
    }
    await expect(atLena.ask(null)).rejects.toThrow();
  });

  it('to nobody else: a stranger, a member of nothing, an agent, a storage node, a copied sign-in, someone removed or frozen', async () => {
    const { acme, made: [lena, kofi], all, group } = await company('desk-no', ['lena', 'kofi']);
    await settled(all);
    const mallory = person('Mallory');
    syncAll([...all, mallory]);
    const none = /no keys for you/;
    const { q } = question(group);
    await expect(acme.answerNode(q, { key: mallory.identity.did })).rejects.toThrow(none);
    // A stranger's sign-in, valid or stolen, changes nothing: their identity isn't the company's.
    const token = oidc.token({ sub: 'lena', nonce: signInNonce(mallory.identity.author, 's') });
    const signIn = boxTo(acme.replica.authority.encryptionKey(acme.identity.author), { idToken: token, did: mallory.identity.author, salt: 's' });
    await expect(acme.answerNode(question(group, { signIn }).q, { key: mallory.identity.did })).rejects.toThrow(none);
    // The same answer for a space that isn't here.
    await expect(acme.answerNode(question('AAAAAAAAAAAAAAAAAAAAAA').q, { key: lena.identity.did })).rejects.toThrow(none);
    // Lena's agent, and a holder that speaks for her: not she.
    await lena.addAgent('helper', ['weave.msg']);
    sync(lena, acme);
    const helper = lena.replica.authority.grantsOf(lena.identity.author).find((g) => g.role === 'agent')!.subject;
    await expect(acme.answerNode(q, { key: helper })).rejects.toThrow(none);
    await expect((acme as unknown as { answerNode(q: Json, peer: unknown): Promise<Json> }).answerNode(q, { key: mallory.identity.did, by: { key: lena.identity.did, sig: 'x' } })).rejects.toThrow(none);
    // Asking to be let in, with the company's own link: not without a sign-in made for them, nor from outside the company.
    const { invite } = JSON.parse(Buffer.from((await acme.enrollLink()).split(':')[2], 'base64url').toString()) as { invite: string };
    const enter = (who: WeaveNode, extra = {}) => {
      const link = decodeInvite(invite);
      return question(group, { op: 'enter', epoch: 0, invite: link.invite, proof: joinProof(link.key!, `group:${group}`, who.identity.author), ...extra }).q;
    };
    await expect(acme.answerNode(enter(mallory, { signIn }), { key: mallory.identity.did })).rejects.toThrow(none);
    const { node: posing } = WeaveNode.create('Posing', home(), { org: acme.identity.author });
    nodes.push(posing);
    sync(posing, acme);
    await expect(acme.answerNode(enter(posing), { key: posing.identity.did })).rejects.toThrow(SIGN_IN_FIRST);
    const stolen = boxTo(acme.replica.authority.encryptionKey(acme.identity.author), { idToken: oidc.token({ sub: 'new', nonce: signInNonce(lena.identity.author, 's') }), did: posing.identity.author, salt: 's' });
    await expect(acme.answerNode(enter(posing, { signIn: stolen }), { key: posing.identity.did })).rejects.toThrow(/another identity/);
    // With one of their own, but a link's proof that isn't theirs, or a link nobody made: no.
    const own = boxTo(acme.replica.authority.encryptionKey(acme.identity.author), { idToken: oidc.token({ sub: 'new', nonce: signInNonce(posing.identity.author, 's') }), did: posing.identity.author, salt: 's' });
    await expect(acme.answerNode(enter(posing, { signIn: own, proof: 'AAAA' }), { key: posing.identity.did })).rejects.toThrow(/doesn't work any more/);
    await expect(acme.answerNode(enter(posing, { signIn: own, invite: 'AAAA' }), { key: posing.identity.did })).rejects.toThrow(/doesn't work any more/);
    // Checked now, but still not in: no keys.
    await expect(acme.answerNode(q, { key: posing.identity.did })).rejects.toThrow(none);
    // Kofi with Lena's token.
    const later = () => Date.now() + 2 * 3_600_000;
    acme.clock = later;
    const lenas = oidc.token({ sub: 'lena', nonce: signInNonce(lena.identity.author, 's') });
    const copied = boxTo(acme.replica.authority.encryptionKey(acme.identity.author), { idToken: lenas, did: kofi.identity.author, salt: 's' });
    await expect(acme.answerNode(q, { key: kofi.identity.did })).rejects.toThrow(SIGN_IN_FIRST);
    await expect(acme.answerNode(question(group, { signIn: copied }).q, { key: kofi.identity.did })).rejects.toThrow(/another identity/);
    acme.clock = () => Date.now();
    // Nobody opens an escrow by asking, not even their own.
    await expect(acme.answerNode(question(`${group}/escrow/${kofi.identity.author}`).q, { key: kofi.identity.did })).rejects.toThrow(none);
    // Out: frozen, and so out of the group.
    await acme.companyAction({ action: 'freeze', person: 'kofi' });
    await expect(acme.answerNode(q, { key: kofi.identity.did })).rejects.toThrow(none);
    // His computer lets go of his company sign-in.
    expect(existsSync(join(kofi.home.dir, 'sso.json'))).toBe(true);
    syncAll(all);
    await kofi.reconcile();
    expect(existsSync(join(kofi.home.dir, 'sso.json'))).toBe(false);
    expect(existsSync(join(lena.home.dir, 'sso.json'))).toBe(true);
  });

  it('asks to see the sign-in again after an hour, and takes only one that holds', async () => {
    const { acme, made: [lena], all, group } = await company('desk-hour', ['lena']);
    await settled(all);
    expect(await texts(lena)).toContain('welcome');
    const asked: Json[] = [];
    const ask = lena.askNode;
    lena.askNode = (p, q) => (asked.push(q), ask(p, q));
    const signIns = () => asked.filter((q) => (q as { signIn?: unknown }).signIn).length;
    // Within the hour the token isn't sent again.
    lena.clock = () => Date.now() + 20 * 60_000;
    await lena.reconcile();
    expect(asked.length).toBeGreaterThan(0);
    expect(signIns()).toBe(0);
    // After it, a sign-in that ran out (nothing renews it here) isn't one.
    lena.clock = acme.clock = () => Date.now() + 9 * 3_600_000;
    await lena.reconcile();
    expect(signIns()).toBe(0);
    expect((await lena.spaces('group')).find((s) => s.id === group)?.managed?.problem).toMatch(/sign in again/);
    expect(await texts(lena)).not.toContain('welcome');
  });

  it('boxes each answer to a key made for that question', async () => {
    const { made: [lena], all } = await company('desk-once', ['lena']);
    await settled(all);
    const answers: Json[] = [];
    const ask = lena.askNode;
    lena.askNode = async (p, q) => {
      const a = await ask(p, q);
      answers.push(a);
      return a;
    };
    lena.clock = () => Date.now() + 20 * 60_000;
    await lena.reconcile();
    expect(answers.length).toBeGreaterThan(0);
    for (const a of answers) {
      expect((a as { v?: number }).v).toBe(2);
      expect(() => openBox(lena.identity.keys.secretKey, lena.identity.keys.publicKey, a as unknown as Box)).toThrow();
    }
  });

  it("never sends a company sign-in to the maker of someone else's space", async () => {
    vault.createKey('desk-theirs');
    const { made: [lena], all } = await company('desk-ours', ['lena']);
    await settled(all);
    const maker = person('Maker');
    maker.kmsCredentials = { token: vault.rootToken };
    await maker.createGroup('Theirs');
    await lena.joinSpace(await maker.invite('Theirs'));
    syncAll([maker, lena]);
    await maker.manageSpace({ space: 'Theirs', provider: { kind: 'vault', address: vault.address, key: 'desk-theirs' } });
    await settle();
    const asked: Json[] = [];
    // Their node could be changed to ask for it.
    lena.askNode = (_p, q) => (asked.push(q), Promise.reject(new Error(SIGN_IN_FIRST)));
    sync(maker, lena);
    await expect(lena.unlockSpace('Theirs')).rejects.toThrow(/sign in again/);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.some((q) => (q as { signIn?: unknown }).signIn)).toBe(false);
  });

  it('over the network: a new account gets in, and reads, by asking the company it was invited by', async () => {
    const net = await createTestnet(3);
    try {
      vault.createKey('desk-net');
      const onNet = (dir: string) => {
        const at = resolveHome(dir);
        saveConfig(at, { ...loadConfig(at), bootstrap: net.bootstrap });
        return dir;
      };
      const acme = WeaveNode.init('Acme', onNet(home()));
      nodes.push(acme);
      acme.kmsCredentials = { token: vault.rootToken };
      await acme.createCompany({ name: 'Acme', provider: { kind: 'vault', address: vault.address, key: 'desk-net' }, issuer: oidc.issuer, audience: 'weave', admins: 'weave-admins' });
      await settle();
      await acme.say({ space: 'Acme', text: 'welcome' });
      await acme.goOnline();
      const lena = await WeaveNode.enroll(await acme.enrollLink(), onNet(home()), { idToken: ({ nonce }) => oidc.token({ nonce, sub: 'lena', groups: ['employees'] }), name: 'Lena' });
      nodes.push(lena);
      await lena.goOnline();
      // As their daemons do: a round whenever something arrives.
      await expect
        .poll(async () => {
          await lena.reconcile();
          await acme.reconcile();
          return (await lena.messages('Acme').catch(() => [])).map((m) => m.text);
        }, { timeout: 40_000, interval: 500 })
        .toContain('welcome');
      expect((await acme.members('Acme')).map((m) => m.name).sort()).toEqual(['Acme', 'Lena']);
      expect(vault.audit.some((l) => l.sub === 'lena')).toBe(false);
      await lena.goOffline();
      await acme.goOffline();
    } finally {
      await net.destroy();
    }
  });
});
