import { b64u, createIdentity, type Did, type SigningIdentity } from '@weave/core';
import { StorageClient, type TextSocket } from '@weave/net';
import type { Home } from './home.ts';
import { readSecretJson, writeSecretJson } from './vault.ts';

/*
 * An app's account at its notification node (docs/push-protocol.md): the storage node whose operator has Apple's key
 * for this app. It holds nothing of the person's places, only the app's push addresses; where the places are held, if
 * anywhere, is another matter (holder.ts), and often another node.
 */

interface StoredPushAccount {
  storage: string;
  account: { did: Did; publicKey: string; secretKey: string };
}

export interface PushAccountCore {
  home(): Home;
  file(): string;
  forget(): void;
  socket(storage: string, page: string): Promise<TextSocket>;
}

export class PushAccount {
  readonly #core: PushAccountCore;
  /** One after the other: two first questions at once would make two accounts. */
  #busy: Promise<unknown> = Promise.resolve();

  constructor(core: PushAccountCore) {
    this.#core = core;
  }

  #record(): StoredPushAccount | undefined {
    return readSecretJson<StoredPushAccount>(this.#core.home(), this.#core.file()) ?? undefined;
  }

  /** Ask the notification node something as this app's account there, made with the first question. */
  ask<T>(storage: string, act: (client: StorageClient, storage: string) => Promise<T>): Promise<T> {
    const asked = this.#busy.then(() => this.#ask(storage, act));
    this.#busy = asked.catch(() => undefined);
    return asked;
  }

  async #ask<T>(storage: string, act: (client: StorageClient, storage: string) => Promise<T>): Promise<T> {
    const client = await StorageClient.connect(await this.#core.socket(storage, storage));
    try {
      const kept = this.#record();
      if (kept?.storage === storage) await client.signIn(identityOf(kept.account));
      else {
        const fresh = createIdentity();
        await client.register(fresh, 'open');
        writeSecretJson(this.#core.home(), this.#core.file(), { storage, account: { did: fresh.did, publicKey: b64u.encode(fresh.keys.publicKey), secretKey: b64u.encode(fresh.keys.secretKey) } } satisfies StoredPushAccount);
      }
      return await act(client, storage);
    } finally {
      client.close();
    }
  }

  /** Give the account up, with every address it has. */
  async leave(): Promise<void> {
    const kept = this.#record();
    if (!kept) return;
    await this.ask(kept.storage, (client) => client.deleteAccount());
    this.#core.forget();
  }
}

const identityOf = (record: StoredPushAccount['account']): SigningIdentity => ({ author: record.did, did: record.did, keys: { publicKey: b64u.decode(record.publicKey), secretKey: b64u.decode(record.secretKey) } });
