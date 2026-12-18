import { describe, expect, it } from 'vitest';
import { announceKem, canonicalKind, directSpace, isHybridBox, KIND_KEM, KIND_REKEY, openIn, type Json } from '@weave/core';
import { duplexPair, PeerSession2 } from '@weave/net';
import { WeaveNode } from '../src/index.ts';
import { loadEncryptionKeys } from '../src/keystore.ts';
import { people } from './helpers/people.ts';

/*
 * Post-quantum, step 2 (docs/post-quantum.md): what is said in a direct chat is sealed with a key one of the two made
 * and boxed to both, hybrid. The key both derive with X25519 alone opens only what was said before.
 */

const { person, nodes, home } = people('directquantum');
const before = (name: string) => {
  const { node, words } = WeaveNode.create(name, home(), { kem: false });
  nodes.push(node);
  return { node, words };
};
const sync = (from: WeaveNode, to: WeaveNode) => from.replica.events().forEach((e) => to.replica.ingest(e));
const both = (a: WeaveNode, b: WeaveNode) => (sync(a, b), sync(b, a));
const befriend = async (a: WeaveNode, b: WeaveNode) => {
  both(a, b);
  await a.setEdge({ edge: 'follow', who: b.identity.author, on: true });
  await b.setEdge({ edge: 'follow', who: a.identity.author, on: true });
  both(a, b);
};
const handouts = (node: WeaveNode) => node.replica.events((e) => canonicalKind(e.kind) === KIND_REKEY && e.scope.startsWith('direct:'));
const chatOf = async (node: WeaveNode, peer: WeaveNode) => (await node.openChat(peer.identity.author)).id;
const texts = async (node: WeaveNode, peer: WeaveNode) => (await node.messages(await chatOf(node, peer))).map((m) => m.text);
const say = async (node: WeaveNode, peer: WeaveNode, text: string) => node.say({ space: await chatOf(node, peer), text });
/** What the app says of someone's one chat. */
const seal = async (node: WeaveNode) => (await node.chats())[0].quantum;
/** What someone reads who has broken X25519: everything the derived keys open, on this node's log. */
const withCurveBroken = (node: WeaveNode, peer: WeaveNode): string[] => {
  const keys = loadEncryptionKeys(node.home).map((k) => k.keys);
  const space = directSpace({ author: node.identity.author, keys }, peer.identity.author, node.replica.authority.encryptionKeys(peer.identity.author));
  return node.replica
    .events((e) => e.scope === `direct:${space.id}`)
    .flatMap((e) => openIn(space, e) ?? [])
    .filter((inner) => inner.kind === 'weave.msg')
    .map((inner) => (inner.body as { text: string }).text);
};

describe('direct chats, post-quantum', () => {
  it('seals what is said with a key handed out hybrid, which X25519 broken does not give', async () => {
    const [ada, bob] = [person('ada'), person('bob')];
    await befriend(ada, bob);
    await say(ada, bob, 'hello');
    both(ada, bob);
    await say(bob, ada, 'hello back');
    both(ada, bob);
    expect(await texts(bob, ada)).toEqual(['hello', 'hello back']);
    expect(await texts(ada, bob)).toEqual(['hello', 'hello back']);
    // One handout, boxed to the two and nobody else.
    expect(handouts(ada)).toHaveLength(1);
    const boxes = (handouts(ada)[0].body as { boxes: Record<string, unknown> }).boxes;
    expect(Object.keys(boxes).sort()).toEqual([ada.identity.author, bob.identity.author].sort());
    expect(Object.values(boxes).every(isHybridBox)).toBe(true);
    expect(withCurveBroken(ada, bob)).toEqual([]);
  });

  it('waits for a Weave that takes such keys, keeps what was said before, and starts once it says so', async () => {
    const [ada, { node: old }] = [person('ada2'), before('old2')];
    // 0.42 and 0.43: hybrid boxes, but no keys handed out in direct chats.
    const { chats: _chats, ...said } = announceKem(loadEncryptionKeys(old.home)[0].keys);
    old.replica.write(old.identity, { kind: KIND_KEM, scope: 'public', body: said as Json });
    await befriend(ada, old);
    await say(ada, old, 'as it was');
    await ada.reconcile();
    both(ada, old);
    expect(handouts(ada)).toHaveLength(0);
    expect(await seal(ada)).toBe('them');
    expect(await seal(old)).toBe('me');
    expect(await texts(old, ada)).toEqual(['as it was']);
    expect(withCurveBroken(ada, old)).toEqual(['as it was']);

    // Updated: it says so once more, and what comes next is sealed with a handed-out key.
    old.announceKem();
    old.announceKem();
    expect(old.replica.events((e) => e.kind === KIND_KEM && e.author === old.identity.author)).toHaveLength(2);
    both(ada, old);
    expect([await seal(ada), await seal(old)]).toEqual(['next', 'next']);
    await say(ada, old, 'from now on');
    both(ada, old);
    expect([await seal(ada), await seal(old)]).toEqual(['safe', 'safe']);
    expect(await texts(old, ada)).toEqual(['as it was', 'from now on']);
    expect(withCurveBroken(ada, old)).toEqual(['as it was']);
  });

  it('reads everything when both hand out a key at once, and goes on with one', async () => {
    const [ada, bob] = [person('ada3'), person('bob3')];
    await befriend(ada, bob);
    await say(ada, bob, 'from ada');
    await say(bob, ada, 'from bob');
    both(ada, bob);
    expect(handouts(ada)).toHaveLength(2);
    for (const [node, peer] of [[ada, bob], [bob, ada]]) expect((await texts(node, peer)).sort()).toEqual(['from ada', 'from bob']);
    await say(ada, bob, 'and on');
    await say(bob, ada, 'and on, too');
    both(ada, bob);
    expect(handouts(bob)).toHaveLength(2);
    for (const [node, peer] of [[ada, bob], [bob, ada]]) expect((await texts(node, peer)).sort()).toEqual(['and on', 'and on, too', 'from ada', 'from bob']);
    expect(withCurveBroken(bob, ada)).toEqual([]);
  });

  it('hands out a new key when one of the two replaces their encryption key', async () => {
    const { node: ada, words } = WeaveNode.create('ada4', home());
    nodes.push(ada);
    const bob = person('bob4');
    await befriend(ada, bob);
    await say(ada, bob, 'before');
    both(ada, bob);
    await ada.rotateRoot({ words, encryption: true });
    both(ada, bob);
    await say(bob, ada, 'after');
    both(ada, bob);
    const epochs = handouts(ada).map((e) => (e.body as { epoch: number }).epoch);
    expect(new Set(epochs).size).toBe(2);
    for (const [node, peer] of [[ada, bob], [bob, ada]]) expect(await texts(node, peer)).toEqual(['before', 'after']);
    expect(withCurveBroken(ada, bob)).toEqual([]);
  });

  it('takes no key from anyone else, nor one that is not hybrid or not for both', async () => {
    const [ada, bob, eve] = [person('ada5'), person('bob5'), person('eve5')];
    await befriend(ada, bob);
    both(ada, eve);
    await say(ada, bob, 'ours');
    both(ada, bob);
    const real = handouts(ada)[0];
    const body = real.body as { epoch: number; boxes: Record<string, Json> };
    const kept = handouts(ada).length;
    eve.replica.write(eve.identity, { kind: KIND_REKEY, scope: real.scope, body: body as unknown as Json });
    // Bob's own, boxed to himself alone: Ada would write what he reads and she can't prove he should.
    bob.replica.write(bob.identity, { kind: KIND_REKEY, scope: real.scope, body: { epoch: body.epoch, boxes: { [bob.identity.author]: body.boxes[bob.identity.author] } } as unknown as Json });
    sync(eve, ada);
    both(ada, bob);
    expect(handouts(ada).length).toBeGreaterThan(kept);
    await say(ada, bob, 'still ours');
    await say(bob, ada, 'yes');
    both(ada, bob);
    expect((await texts(bob, ada)).sort()).toEqual(['ours', 'still ours', 'yes']);
    expect((await texts(ada, bob)).sort()).toEqual(['ours', 'still ours', 'yes']);
  });

  it('is made at the rounds by one of the two, read after a restart, and syncs between peers that meet with the derived key', async () => {
    const [ada, bob] = [person('ada6'), person('bob6')];
    await befriend(ada, bob);
    await ada.reconcile();
    await bob.reconcile();
    expect(handouts(ada).length + handouts(bob).length).toBe(1);
    await say(ada, bob, 'over the wire');
    await say(bob, ada, 'and back');
    const [sa, sb] = duplexPair();
    const left = new PeerSession2(ada.replica, sa, { access: ada.sessionAccess() });
    const right = new PeerSession2(bob.replica, sb, { access: bob.sessionAccess() });
    try {
      await expect.poll(async () => [(await texts(ada, bob)).sort(), (await texts(bob, ada)).sort()], { timeout: 8000 }).toEqual([['and back', 'over the wire'], ['and back', 'over the wire']]);
    } finally {
      left.close();
      right.close();
    }
    const dir = bob.home.dir;
    nodes.splice(nodes.indexOf(bob), 1);
    await bob.close();
    const again = WeaveNode.open(dir);
    nodes.push(again);
    expect((await texts(again, ada)).sort()).toEqual(['and back', 'over the wire']);
    expect(withCurveBroken(again, ada)).toEqual([]);
  });

  it('is there on a second device of the same person', async () => {
    const { node: ada, words } = WeaveNode.create('ada7', home());
    nodes.push(ada);
    const bob = person('bob7');
    await befriend(ada, bob);
    await say(ada, bob, 'from the first');
    const second = await WeaveNode.restore(words, home(), { events: [...ada.replica.events(), ...bob.replica.events()].map((e) => e.wire) });
    nodes.push(second);
    expect(await texts(second, bob)).toEqual(['from the first']);
    await say(second, bob, 'from the second');
    sync(second, bob);
    expect(await texts(bob, ada)).toEqual(['from the first', 'from the second']);
    expect(handouts(second)).toHaveLength(1);
  });
});
