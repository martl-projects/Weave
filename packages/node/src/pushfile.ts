import { b64u, boxKeys, didFromPublicKey, generateKeyPair, randomBytes, type Did } from '@weave/core';
import type { StorageClient } from '@weave/net';
import type { PushHost } from './pushtargets.ts';

/*
 * Pushes to the phone app while it is closed (docs/web-push.md, stage 5): what a browser keeps in IndexedDB for its
 * service worker, the phone app keeps in one file, where its notification extension reads it. As in a browser, each
 * place gets an address and a key of its own for each of those who may push there, so each can be taken back alone.
 *
 * The extension is no Weave: it knows X25519 and the cipher, nothing of identities. So next to each address the file
 * says the X25519 pair its notices open with (`x`, `xp`: core's boxKeys), and nothing else of the account is in it.
 */

export interface PushFile {
  /** This phone among its person's devices: says its targets apart from theirs. */
  device: string;
  /** A place's addresses, by whom each was given to. */
  places: Record<string, Record<string, string>>;
  /** By address: the key senders seal to (a did:key), and the X25519 pair that opens what they sealed. */
  keys: Record<string, { did: Did; x: string; xp: string }>;
}

export interface FilePushOptions {
  /** The file, in a folder the app and its extension share: what it holds (nothing yet: undefined), and writing it whole. */
  read(): string | undefined;
  write(text: string): void;
  /** Ask the node's storage node, as its account (WeaveNode.atHolder): the addresses are there. */
  ask<T>(act: (client: StorageClient, storage: string) => Promise<T>): Promise<T>;
  /** Where the storage node is, which is the relay its addresses are at; nothing while the node's places are held nowhere. */
  relay(): string | undefined;
  /** The app's registration at Apple: its device token, and whether this is a development build (Apple's sandbox). */
  token: string;
  sandbox?: boolean;
}

const load = (text: string | undefined): PushFile => {
  try {
    const kept = text ? (JSON.parse(text) as Partial<PushFile>) : {};
    return { device: typeof kept.device === 'string' ? kept.device : b64u.encode(randomBytes(9)), places: kept.places ?? {}, keys: kept.keys ?? {} };
  } catch {
    return { device: b64u.encode(randomBytes(9)), places: {}, keys: {} };
  }
};

/** What the node's push targets ask of a phone (PushTargets.setHost), kept in a file. */
export function filePushHost(options: FilePushOptions): PushHost {
  const kept = load(options.read());
  const save = () => options.write(JSON.stringify(kept));
  save();
  const target = (address: string, relay: string) => ({ relay, address, key: kept.keys[address].did });
  return {
    device: kept.device,
    targetFor: async (space, to) => {
      const address = kept.places[space]?.[to];
      const relay = options.relay();
      return address && kept.keys[address] && relay ? target(address, relay) : undefined;
    },
    givenIn: async (space) => Object.keys(kept.places[space] ?? {}) as Did[],
    make: async (space, to) =>
      options.ask(async (client, storage) => {
        const address = await client.pushSubscribeApns(options.token, options.sandbox);
        const { publicKey, secretKey } = generateKeyPair();
        const opens = boxKeys(secretKey, publicKey);
        kept.keys[address] = { did: didFromPublicKey(publicKey), x: b64u.encode(opens.secretKey), xp: b64u.encode(opens.publicKey) };
        kept.places[space] = { ...kept.places[space], [to]: address };
        save();
        return target(address, storage);
      }),
    drop: async (space, to) => {
      const address = kept.places[space]?.[to];
      if (!address) return;
      // The key first: whatever still comes to that address, from wherever, isn't shown.
      delete kept.keys[address];
      delete kept.places[space][to];
      if (!Object.keys(kept.places[space]).length) delete kept.places[space];
      save();
      await options.ask((client) => client.pushDrop(address)).catch(() => undefined);
    },
  };
}
