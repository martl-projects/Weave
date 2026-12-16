import { lookup as resolveName, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

/*
 * A storage node hands a push to another one (docs/push-protocol.md). A browser reaches only its own storage node, and
 * who it writes to may have their addresses at another: the one of an app's maker, who alone has Apple's key for that
 * app. The address is the permission: whoever was given it may push there, so the two nodes need no agreement and no
 * account with each other. What is handed on is what a computer posts itself: `POST <relay>/push/<address>`.
 *
 * The relay's name comes from an event someone else wrote, so this must not be a door into the network the storage
 * node stands in: HTTPS on its usual port, a name and no number, only to public addresses (looked at when connecting,
 * so a name can't change in between), the path fixed, no redirects followed, and of the answer only its number.
 */

const inner = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) inner.addSubnet(net, bits, 'ipv4');
/** IPv6 the public network uses today; of it, what stands for something else is taken out again. */
const outer6 = new BlockList();
outer6.addSubnet('2000::', 3, 'ipv6');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) inner.addSubnet(net, bits, 'ipv6');

/** Whether an address is one of the public network, not of the machine's own or the one it stands in. */
export function publicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !inner.check(address, 'ipv4');
  return kind === 6 && outer6.check(address, 'ipv6') && !inner.check(address, 'ipv6');
}

/** A relay a push may be handed to, as its origin; undefined for anything else. */
export function relayOrigin(relay: string): string | undefined {
  let url: URL;
  try {
    url = new URL(relay);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return undefined;
  const host = url.hostname.replace(/\.$/, '');
  if (host.startsWith('[') || isIP(host) || !host.includes('.')) return undefined;
  return url.origin;
}

/** Hands a push to a relay: what it answered, as its number. */
export type PushForward = (relay: string, address: string, message: { from: string; sealed: unknown }) => Promise<number>;

const TIMEOUT_MS = 10_000;

export const forwardPush: PushForward = (relay, address, message) =>
  new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(message));
    const going = request(
      new URL(`/push/${encodeURIComponent(address)}`, relay),
      {
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': body.length },
        lookup: (host, options, done) =>
          resolveName(host, { ...options, all: true }, (error, found) => {
            const open = error ? [] : (found as LookupAddress[]).filter((a) => publicAddress(a.address));
            const why = error ?? (open.length ? null : Object.assign(new Error(`${host} is at no public address`), { code: 'ENOTFOUND' }));
            if (why) return done(why, '', 4);
            if ((options as { all?: boolean }).all) return (done as unknown as (e: null, all: LookupAddress[]) => void)(null, open);
            done(null, open[0].address, open[0].family);
          }),
      },
      (answer) => {
        resolve(answer.statusCode ?? 0);
        // What else it says is nobody's business here.
        answer.destroy();
      },
    );
    // In all, not only while nothing moves: a relay that trickles would hold the place of others.
    const timer = setTimeout(() => going.destroy(new Error('no answer in time')), TIMEOUT_MS);
    going.on('error', reject);
    going.on('close', () => clearTimeout(timer));
    going.end(body);
  });
