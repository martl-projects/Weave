// Is the front door there? Looks for it where newcomers do, and says so:
//
//   node apps/server/door-watch.ts [weave:contact:… | a bundle file]     (default: weave.bundle.json's first contact)
//
// A front door is an always-on node at the meeting point of its person's public contact link: the one place that lets
// in whoever has the link. martl's ran on a Weave from before protocol 4 for two weeks (23.11. to 4.12.2026) and nobody
// saw: the service was up, it logged its rounds, and no newer Weave got anything from it. A check of the service would
// have said "running". So this asks from outside, as a newcomer's Weave does: it goes to the meeting point with the
// link's secret and nothing else (no account, no home; it writes nothing and adds nobody), and waits for a peer that
// lets it in and speaks this Weave's protocol. Exit 0 when there is one; 1 with what it found otherwise.
//
// The Door watch workflow runs it every day on the newest main: a door left behind by a release fails it that day.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeContact, Replica } from '@weave/core';
import { SwarmNode, WIRE_VERSION, type HeldSpace } from '@weave/net';
import { meetSecretOf, meetTopic } from '../../packages/node/src/shared.ts';

// Usually a second or two; 40 s was seen with the door there all along (the DHT's first answer named no way to it).
const WAIT_MS = Number(process.env.DOOR_WAIT_MS ?? 180_000);

function linkFrom(arg: string | undefined): string {
  if (arg?.startsWith('weave:contact:')) return arg;
  const file = arg ?? join(import.meta.dirname, '..', '..', 'weave.bundle.json');
  const contacts = (JSON.parse(readFileSync(file, 'utf8')) as { contacts?: unknown }).contacts;
  if (!Array.isArray(contacts) || typeof contacts[0] !== 'string') throw new Error(`${file} names no contact`);
  return contacts[0];
}

const contact = decodeContact(linkFrom(process.argv[2]));
const secret = meetSecretOf(contact.entry as { meet?: unknown });
if (!secret) throw new Error("this contact link has no meeting point: it isn't a front door's");
const topic = meetTopic(secret);
const who = contact.name ?? contact.did.slice(0, 20);

// What a newcomer holds of the door: the meeting point, as a proof. Nothing is synced over it.
const held: HeldSpace[] = [{ space: topic, keys: [secret], proof: true }];
const swarm = new SwarmNode(new Replica(), contact.entry.bootstrap.length ? { bootstrap: contact.entry.bootstrap } : {}, undefined, { spaces: () => held, firewall: true });

const began = Date.now();
const seen = new Map<string, string>();
let found: { key: string; ms: number } | undefined;
await swarm.join(topic, { announce: false });
while (!found && Date.now() - began < WAIT_MS) {
  for (const session of swarm.sessions) {
    const standing = session.peerStanding;
    if (!standing) continue;
    const key = session.peerId?.key ?? 'a peer that says no key';
    seen.set(key, `${standing}${session.admitted ? ', let in' : ', not let in'}`);
    if (standing === 'current' && session.admitted) found = { key, ms: Date.now() - began };
  }
  if (!found) await new Promise((resolve) => setTimeout(resolve, 500));
}
// Leaving may wait on a connection still being tried (a door too busy to answer): not longer than a few seconds.
await Promise.race([swarm.destroy().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5000))]);

if (found) {
  console.log(`${who}'s front door is there: ${found.key} let a newcomer in after ${Math.round(found.ms / 100) / 10} s and speaks protocol ${WIRE_VERSION}`);
  process.exit(0);
}
const others = [...seen].map(([key, what]) => `${key} (${what})`);
console.error(
  others.length
    ? `${who}'s front door isn't there for a newcomer on protocol ${WIRE_VERSION}. At its meeting point: ${others.join('; ')}. "older": that node runs a Weave from before this protocol and has to be updated`
    : `nobody is at ${who}'s front door's meeting point (waited ${WAIT_MS / 1000} s): the always-on node is down, off the network, or no longer a front door`,
);
process.exit(1);
