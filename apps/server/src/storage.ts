// A storage node: holds people's spaces for their browsers, without being able to read them (docs/web-stage2.md).
//
//   weave-storage run       run it: --dir, --port (8790), --origin https://… (several times), --web <the page's folder>,
//                           --relay-origin https://*.weave-rooms.net (websites' tabs, which may use the relay)
//   weave-storage invite    a new invitation, for one account, once: --dir, --origin for the link; --accounts 20 for one
//                           link that 20 people can use
//   weave-storage invites   the invitations not used up yet
//   weave-storage planner <did> [--off]   let a Weave identity make onboarding links here (or no longer); * lets anyone,
//                           within limits; no did: the list
//   weave-storage allowance <did> [--storage 10G] [--new-accounts 500] [--until 2027-12-31] [--off]
//                           give a person more than the free allowance: bytes for each of their accounts, new accounts
//                           through their onboarding links; --off: the free allowance again; no did: the grants
//   weave-storage paddle [--secret pdl_ntfset_…] [--token live_…] [--sandbox | --live]
//                           [--price pri_… --storage 10G --new-accounts 500 --title "…" | --price pri_… --off]
//                           paying for more through Paddle: the secret Paddle signs its word with (POST /paddle), the
//                           page's token, and what a subscription to a price gives; alone: how it is (never the secret)
//   weave-storage open      new accounts without an invitation: --per-day 50, --per-address 3; --off: by invitation
//                           again; neither: what it is now
//   weave-storage stats-token   a new token for GET /stats (the old one stops working); it's shown once
//
// Its folder is WEAVE_STORAGE_DIR, or --dir. TLS is a proxy's in front of it (see deploy/Caddyfile): --behind-proxy
// then counts connections by the address the proxy names. Setting one up: docs/web-deploy.md.

import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { AllowanceStore, paddleIn, PlanStore, setPaddleIn, StorageNode, storageServer, swarmNetwork } from '@weave/node';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: 'string' },
    port: { type: 'string', default: '8790' },
    host: { type: 'string', default: '127.0.0.1' },
    origin: { type: 'string', multiple: true, default: [] },
    'relay-origin': { type: 'string', multiple: true, default: [] },
    web: { type: 'string' },
    'behind-proxy': { type: 'boolean', default: false },
    accounts: { type: 'string', default: '1' },
    off: { type: 'boolean', default: false },
    'per-day': { type: 'string' },
    storage: { type: 'string' },
    'new-accounts': { type: 'string' },
    until: { type: 'string' },
    secret: { type: 'string' },
    token: { type: 'string' },
    sandbox: { type: 'boolean', default: false },
    live: { type: 'boolean', default: false },
    price: { type: 'string' },
    title: { type: 'string' },
    'per-address': { type: 'string', default: '3' },
    'at-once': { type: 'string' },
    'relay-per-address': { type: 'string', default: '2' },
  },
});

const dir = values.dir ?? process.env.WEAVE_STORAGE_DIR;
if (!dir) {
  console.error('say where it keeps things: --dir, or WEAVE_STORAGE_DIR');
  process.exit(1);
}

const command = positionals[0];

// 500M, 10G, or plain bytes.
const bytes = (text: string): number => {
  const size = /^(\d+(?:\.\d+)?)([KMGT])?$/i.exec(text);
  if (!size) throw new Error('storage is a size: 500M, 10G');
  return Math.round(Number(size[1]) * 1024 ** ' KMGT'.indexOf((size[2] ?? ' ').toUpperCase()));
};

if (command === 'invite') {
  const code = StorageNode.inviteIn(resolve(dir), Number(values.accounts));
  console.log(values.origin[0] ? `${values.origin[0]}/?invite=${code}` : code);
} else if (command === 'invites') {
  const { single, shared } = StorageNode.invitesIn(resolve(dir));
  console.log(`for one account: ${single}`);
  for (const { id, left } of shared) console.log(`shared ${id}: ${left} left`);
} else if (command === 'planner') {
  const did = positionals[1];
  // "*": anyone may make links here, within the limits open planners have (storageplans.ts).
  if (did && did !== '*' && !/^did:key:z[1-9A-HJ-NP-Za-km-z]+$/.test(did)) {
    console.error('a planner is a Weave identity (did:key:z…), or * for anyone');
    process.exit(1);
  }
  const list = did ? PlanStore.allowIn(resolve(dir), did as `did:key:z${string}` | '*', !values.off) : PlanStore.plannersIn(resolve(dir));
  console.log(list.length ? list.join('\n') : '(nobody makes onboarding links here yet)');
} else if (command === 'allowance') {
  const did = positionals[1];
  if (did && !/^did:key:z[1-9A-HJ-NP-Za-km-z]+$/.test(did)) {
    console.error('an allowance is a person\'s: their Weave identity (did:key:z…)');
    process.exit(1);
  }
  const grant = values.off ? undefined : { ...(values.storage ? { storage: bytes(values.storage) } : {}), ...(values['new-accounts'] ? { accounts: Number(values['new-accounts']) } : {}), ...(values.until ? { until: values.until } : {}) };
  const said = values.off || values.storage || values['new-accounts'];
  const grants = did && said ? AllowanceStore.grantIn(resolve(dir), did as `did:key:z${string}`, grant) : AllowanceStore.grantsIn(resolve(dir));
  const lines = Object.entries(grants).flatMap(([person, bySource]) => Object.entries(bySource).map(([source, g]) => `${person}  ${source}: ${g.storage ? `${(g.storage / 1024 ** 3).toFixed(1)} GB` : 'no storage'}, ${g.accounts ?? 'no'} new accounts${g.until ? `, until ${g.until.slice(0, 10)}` : ''}`));
  console.log(lines.length ? lines.join('\n') : '(everyone has the free allowance)');
} else if (command === 'paddle') {
  const offer = values.price && !values.off ? { ...(values.title ? { title: values.title } : {}), ...(values.storage ? { storage: bytes(values.storage) } : {}), ...(values['new-accounts'] ? { accounts: Number(values['new-accounts']) } : {}) } : undefined;
  const changes = values.secret !== undefined || values.token !== undefined || values.sandbox || values.live || values.price !== undefined;
  const now = changes
    ? setPaddleIn(resolve(dir), { ...(values.secret !== undefined ? { secret: values.secret } : {}), ...(values.token !== undefined ? { token: values.token } : {}), ...(values.sandbox ? { sandbox: true } : values.live ? { sandbox: false } : {}), ...(values.price !== undefined ? { price: values.price, offer: values.off ? null : offer } : {}) })
    : paddleIn(resolve(dir));
  console.log(`${now.secret ? 'listens to Paddle (POST /paddle)' : 'no secret yet: it takes no word from Paddle'}${now.sandbox ? ', sandbox' : ''}${now.token ? ', with a token for the page' : ''}`);
  for (const [price, o] of Object.entries(now.offers)) console.log(`${price}  ${o.title ? `${o.title}: ` : ''}${o.storage ? `${(o.storage / 1024 ** 3).toFixed(1)} GB` : ''}${o.storage && o.accounts ? ', ' : ''}${o.accounts ? `${o.accounts} new accounts` : ''}`);
} else if (command === 'open') {
  const settings = values.off ? undefined : values['per-day'] ? { perDay: Number(values['per-day']), perAddress: Number(values['per-address']) } : StorageNode.openSettingsIn(resolve(dir));
  const now = values.off || values['per-day'] ? StorageNode.openIn(resolve(dir), settings) : settings;
  console.log(now ? `new accounts without an invitation: ${now.perDay} a day, ${now.perAddress} a day from one address` : 'new accounts come by invitation');
} else if (command === 'relay') {
  // The relay for anyone: weave-storage relay --at-once 50 [--per-address 2], or --off; alone, it says how it is.
  const settings = values.off ? undefined : values['at-once'] ? { atOnce: Number(values['at-once']), perAddress: Number(values['relay-per-address']) } : StorageNode.relaySettingsIn(resolve(dir));
  const now = values.off || values['at-once'] ? StorageNode.relayIn(resolve(dir), settings) : settings;
  console.log(now ? `the relay is for anyone: ${now.atOnce} at once, ${now.perAddress} from one address` : 'the relay is for accounts here only');
} else if (command === 'stats-token') {
  console.log(StorageNode.statsTokenIn(resolve(dir)));
} else if (command === 'run') {
  if (!values.origin.length) {
    console.error('say where pages may connect from: --origin https://…');
    process.exit(1);
  }
  // Web Push (docs/web-push.md): push services see the page's address as this node's contact.
  const node = await StorageNode.open({ dir: resolve(dir), network: swarmNetwork(), push: { subject: values.origin[0] } });
  const server = storageServer(node, { origins: values.origin, relayOrigins: values['relay-origin'], web: values.web && resolve(values.web), behindProxy: values['behind-proxy'] });
  server.listen(Number(values.port), values.host, () => console.log(`weave-storage on ${values.host}:${values.port}, for ${values.origin.join(', ')}`));
  const stop = async () => {
    server.closeAllConnections();
    server.close();
    await node.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
} else {
  console.error('weave-storage run | invite | invites | planner | allowance | paddle | open | stats-token');
  process.exit(1);
}
