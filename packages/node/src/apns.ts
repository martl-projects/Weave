import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { connect, type ClientHttp2Session } from 'node:http2';

/*
 * Pushes to the phone app from a storage node, through Apple (APNs): what Web Push is for a browser (webpush.ts,
 * docs/web-push.md, stage 5). What's inside is the same sealed notice, sealed by the sender to the phone's push key:
 * neither this node nor Apple reads it. Apple's alert says only that something came; the app's notification extension
 * opens the notice and puts its words in place.
 *
 * Apple takes pushes for an app only from whoever holds a key of its developer's team: the key (a .p8 file from the
 * developer account), its id, the team's id, and the app's bundle id as the topic.
 */

export interface ApnsConfig {
  /** The team's key, as its .p8 file says it (PEM). */
  key: string;
  keyId: string;
  teamId: string;
  /** The app's bundle id. */
  topic: string;
}

/** A phone app's registration: the device token Apple gave it, and whether it is a development build (Apple's sandbox). */
export interface ApnsSubscription {
  apns: string;
  sandbox?: true;
}

export type ApnsPost = (host: string, path: string, headers: Record<string, string>, body: Buffer) => Promise<{ status: number; body: string }>;

const b64u = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString('base64url');

/** A device token as Apple gives it: hex, 32 bytes today, more allowed for. */
export const isApnsToken = (token: unknown): token is string => typeof token === 'string' && /^[0-9a-f]{64,200}$/.test(token);

/** The team's word on a request (a JWT, ES256): good for an hour at Apple, made anew after 40 minutes. */
export function apnsAuthorization(config: Pick<ApnsConfig, 'keyId' | 'teamId'>, key: KeyObject, now = Date.now()): string {
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: config.keyId }));
  const claims = b64u(JSON.stringify({ iss: config.teamId, iat: Math.floor(now / 1000) }));
  return `bearer ${head}.${claims}.${b64u(sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }))}`;
}

/** What Apple gets: its own alert (shown as it is only if the app's extension can't open the notice), and the notice. */
export function apnsPayload(message: { from: string; to: string; sealed: unknown }): Buffer {
  return Buffer.from(JSON.stringify({ aps: { alert: { title: 'Weave', body: 'New message' }, sound: 'default', 'mutable-content': 1 }, from: message.from, to: message.to, sealed: message.sealed }));
}

const HOSTS = { live: 'api.push.apple.com', sandbox: 'api.sandbox.push.apple.com' };
const TOKEN_MS = 40 * 60_000;

/** Sends through Apple, over one HTTP/2 connection per host that is opened when needed and again after it closed. */
export class Apns {
  readonly #config: ApnsConfig;
  readonly #key: KeyObject;
  readonly #post: ApnsPost;
  #authorization?: { value: string; made: number };
  readonly #sessions = new Map<string, ClientHttp2Session>();

  constructor(config: ApnsConfig, post?: ApnsPost) {
    this.#config = config;
    this.#key = createPrivateKey(config.key);
    this.#post = post ?? ((host, path, headers, body) => this.#overHttp2(host, path, headers, body));
  }

  /** Send one push. `gone`: Apple says the app is no longer registered with this token (drop it). */
  async send(subscription: ApnsSubscription, payload: Buffer, options: { ttl?: number } = {}): Promise<{ ok: boolean; gone: boolean; status: number; why?: string }> {
    const now = Date.now();
    if (!this.#authorization || now - this.#authorization.made > TOKEN_MS) this.#authorization = { value: apnsAuthorization(this.#config, this.#key, now), made: now };
    const res = await this.#post(subscription.sandbox ? HOSTS.sandbox : HOSTS.live, `/3/device/${subscription.apns}`, {
      authorization: this.#authorization.value,
      'apns-topic': this.#config.topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(now / 1000) + (options.ttl ?? 24 * 3600)),
      'content-type': 'application/json',
    }, payload);
    const ok = res.status === 200;
    let why: string | undefined;
    try {
      why = ok ? undefined : String((JSON.parse(res.body) as { reason?: unknown }).reason ?? '').slice(0, 200) || undefined;
    } catch {
      why = res.body.slice(0, 200) || undefined;
    }
    return { ok, gone: res.status === 410 || why === 'BadDeviceToken' || why === 'Unregistered', status: res.status, ...(why ? { why } : {}) };
  }

  close(): void {
    for (const session of this.#sessions.values()) session.close();
    this.#sessions.clear();
  }

  #session(host: string): ClientHttp2Session {
    const open = this.#sessions.get(host);
    if (open && !open.closed && !open.destroyed) return open;
    const session = connect(`https://${host}`);
    const gone = () => this.#sessions.get(host) === session && this.#sessions.delete(host);
    session.on('error', gone);
    session.on('close', gone);
    session.on('goaway', gone);
    // An idle connection doesn't keep the node running.
    session.unref();
    this.#sessions.set(host, session);
    return session;
  }

  #overHttp2(host: string, path: string, headers: Record<string, string>, body: Buffer): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const request = this.#session(host).request({ ':method': 'POST', ':path': path, ...headers });
      let status = 0;
      const chunks: Buffer[] = [];
      request.setTimeout(15_000, () => request.close());
      request.on('response', (h) => (status = Number(h[':status']) || 0));
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
      request.on('error', reject);
      request.on('close', () => status || reject(new Error("Apple's push service didn't answer")));
      request.end(body);
    });
  }
}
