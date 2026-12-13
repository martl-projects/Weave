import type HyperDHT from 'hyperdht';
import { patient } from './patient.ts';

/*
 * The DHT through a storage node's relay (storageserver.ts, /dht without a ticket): for a node that reaches the DHT
 * but no peer on it. A phone on a mobile network is that: its provider gives each connection another port, so nobody
 * behind a router of their own gets through to it, and it to nobody (martl's iPhone, 8.12.2026: online, and no peers).
 * Through the relay it is on the DHT at the relay's address, which is open, and the other side's router lets it in.
 *
 * The relay passes bytes it can't read: the Noise handshake with each peer is this node's own (`custodial: false`, so
 * no secret key goes to the relay). It looks topics up and connects; it announces nothing and listens for nobody, so
 * a node on it finds others and isn't found.
 */

/** The relay's address at a storage node: its page's or its own origin, as wss://…/dht. */
export function relayAddress(storage: string): string {
  const url = new URL(storage);
  return `${url.protocol === 'http:' ? 'ws' : 'wss'}://${url.host}/dht`;
}

/** A DHT for a swarm, through the relay at `storage`. `closed` says when the line to the relay ended. */
export async function relayedDht(storage: string, closed: () => void): Promise<HyperDHT> {
  // Loaded when a relay is asked for, never with this file: the library builds on Node's events and streams, which a
  // browser hasn't, and Weave Web loads this package whole. Imported at the top, it kept the page from starting at all
  // ("Class extends value #<Object> is not a constructor or null", web-88).
  const [{ default: RelayedDHT }, { default: RelayStream }] = await Promise.all([import('@hyperswarm/dht-relay'), import('@hyperswarm/dht-relay/ws')]);
  const socket = new WebSocket(relayAddress(storage));
  const stream = new RelayStream(true, socket as never);
  const dht = new RelayedDHT(stream, { custodial: false });
  patient((dht as unknown as { _protocol: unknown })._protocol);
  let told = false;
  const end = () => {
    if (told) return;
    told = true;
    closed();
  };
  socket.addEventListener('close', end);
  socket.addEventListener('error', end);
  await Promise.race([
    (dht as unknown as { ready(): Promise<void> }).ready(),
    new Promise<never>((_, reject) => {
      socket.addEventListener('error', () => reject(new Error(`the relay at ${new URL(storage).host} can't be reached`)));
      socket.addEventListener('close', () => reject(new Error(`the relay at ${new URL(storage).host} took no connection`)));
      const late = setTimeout(() => reject(new Error(`the relay at ${new URL(storage).host} didn't answer`)), 15_000);
      (late as { unref?(): void }).unref?.();
    }),
  ]).catch((error) => {
    socket.close();
    throw error;
  });
  return dht as unknown as HyperDHT;
}
