// Who is at the meeting points a link into a group leads to? Asks from outside, as a newcomer's Weave does, and joins
// nothing: it reads the link's plan (as a preview does, no use is taken), goes to the inviter's meeting point with the
// link's secret and to the group's own meeting points, and says who answered there. It writes nothing.
//
//   node apps/server/link-probe.ts <file with the link https://…/j/<code>#<secret>> [seconds]

import { readFileSync } from 'node:fs';
import { decodeInvite, openPlan, parseOnboardLink, Replica, spaceTopics } from '@weave/core';
import { SwarmNode, WIRE_VERSION, type HeldSpace } from '@weave/net';
import { connectStorage, storageFor } from '../../packages/node/src/onboard.ts';
import { meetSecretOf, meetTopic } from '../../packages/node/src/shared.ts';

const text = readFileSync(process.argv[2]!, 'utf8').trim();
const waitMs = Number(process.argv[3] ?? 60) * 1000;
const parts = parseOnboardLink(text);
if (!parts) throw new Error('not an onboarding link');
const at = new URL(storageFor(parts.page)).origin;
const client = await connectStorage(at, parts.page);
const { sealed } = await client.getPlan(parts.code);
client.close();
const plan = openPlan(sealed, parts.secret);
const step = plan.steps.find((s) => s.do === 'join');
if (!step || step.do !== 'join') throw new Error('the link joins no space');
const invite = decodeInvite(step.link);
const secret = meetSecretOf(invite.entry);
const meet = secret ? meetTopic(secret) : undefined;
const space = spaceTopics(invite.space, 0);
console.log(`link by ${plan.by.did.slice(8, 22)}; inviter ${invite.inviter.slice(8, 22)}; entry topics ${invite.entry.topics.map((t) => t.slice(0, 14)).join(', ')}; meet ${meet?.slice(0, 14) ?? 'none'}; space topics ${space.length}; key epochs ${Object.keys(invite.space.keys).join(',')}`);

const held: HeldSpace[] = secret && meet ? [{ space: meet, keys: [secret], proof: true }] : [];
const swarm = new SwarmNode(new Replica(), invite.entry.bootstrap.length ? { bootstrap: invite.entry.bootstrap } : {}, undefined, { spaces: () => held, firewall: true });
const began = Date.now();
const seen = new Map<string, string>();
for (const topic of new Set([...invite.entry.topics, ...space])) await swarm.join(topic, { announce: false });
console.log(`looked up after ${Date.now() - began} ms`);
while (Date.now() - began < waitMs) {
  for (const session of swarm.sessions) {
    const key = session.peerId?.key ?? 'a peer that says no key';
    const what = `${session.peerStanding ?? 'no hello yet'}${session.admitted ? ', let in' : ', not let in'}`;
    if (seen.get(key) !== what) {
      seen.set(key, what);
      console.log(`${Math.round((Date.now() - began) / 100) / 10} s: ${key.slice(8, 22)} ${what}`);
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}
console.log(`${seen.size} peers answered at the link's meeting points in ${waitMs / 1000} s (this Weave speaks protocol ${WIRE_VERSION})`);
await Promise.race([swarm.destroy().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5000))]);
process.exit(0);
