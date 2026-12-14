import { EventEmitter } from 'node:events';
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type { KeyObject } from 'node:crypto';
import { checkChunk, INIT, KEYFRAME, openChunk, sealChunk, type Chunk, type StreamKeys } from './chunk.ts';
import { CHUNK, CONTROL, control, frame, readFrames } from './wire.ts';

/*
 * A live stream as a tree of relays, first stage: one tree, pushed, cut through.
 *
 * The streamer's node is the root and the coordinator. A node joining asks it
 * for a parent; the coordinator places it breadth-first under the shallowest
 * node with a free slot (each forwards to at most `fanout` children; a node
 * that only watches takes none). The node connects to that parent and from
 * then on every chunk is pushed down to it: a node checks the streamer's
 * signature and writes the same bytes to its children at once, before doing
 * anything else with them. No asking, no waiting for a whole segment.
 *
 * A child gets the init segment and the chunks since the last keyframe first,
 * so it can start playing. When a parent goes away its children ask the
 * coordinator again and are placed elsewhere, away from their own subtree.
 *
 * Plain TCP on this machine for now, with an optional delay per hop to stand
 * in for the network; the swarm (UDX, unreliable channels) comes later.
 */

export interface NodeOptions {
  /** Children this node forwards to: 0 for a node that only watches. */
  fanout: number;
  /** Delay added to everything this node sends, standing in for a network hop (ms). */
  hopDelay?: number;
  /** The stream key, for a node that watches: without it a node only relays. */
  key?: Uint8Array;
  name?: string;
}

interface Placed {
  id: string;
  address: { host: string; port: number };
  fanout: number;
  parent?: string;
  depth: number;
  children: Set<string>;
}

/** What a node keeps to start a newcomer: the init segment and everything since the last keyframe. */
class StartCache {
  init?: Buffer;
  sinceKey: Buffer[] = [];
  add(bytes: Buffer, flags: number): void {
    if (flags & INIT) {
      this.init = bytes;
      this.sinceKey = [];
    } else if (flags & KEYFRAME) this.sinceKey = [bytes];
    else if (this.sinceKey.length) this.sinceKey.push(bytes);
  }
  frames(): Buffer[] {
    return [...(this.init ? [this.init] : []), ...this.sinceKey].map((b) => frame(CHUNK, b));
  }
}

export class StreamNode extends EventEmitter {
  readonly id: string;
  depth = 0;
  parentId?: string;
  /** Bytes this node has written to its children: its upload. */
  sent = 0;
  received = 0;
  rejected = 0;
  /** The last chunk taken (its seq). */
  last?: number;
  protected server!: Server;
  protected children = new Map<Socket, string>();
  protected cache = new StartCache();
  private parent?: Socket;
  private coordinator?: Socket;
  private closed = false;

  protected verifying: KeyObject;
  protected options: NodeOptions;

  constructor(verifying: KeyObject, options: NodeOptions) {
    super();
    this.verifying = verifying;
    this.options = options;
    this.id = options.name ?? Math.random().toString(36).slice(2, 10);
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  async listen(): Promise<void> {
    this.server = createServer((socket) => this.acceptChild(socket));
    await new Promise<void>((resolve) => this.server.listen({ port: 0, host: '127.0.0.1', backlog: 1024 }, resolve));
  }

  /** Join a stream through its coordinator (the streamer's node); resolves once placed. */
  async join(coordinatorPort: number): Promise<void> {
    await this.listen();
    const socket = createConnection({ host: '127.0.0.1', port: coordinatorPort });
    socket.setNoDelay(true);
    this.coordinator = socket;
    let placed!: () => void;
    const done = new Promise<void>((resolve, reject) => {
      placed = resolve;
      socket.once('error', reject);
    });
    readFrames(socket, (kind, bytes) => {
      if (kind !== CONTROL) return;
      const message = JSON.parse(bytes.toString()) as { type: string; parent?: { id: string; port: number }; depth?: number };
      if (message.type === 'place' && message.parent) {
        this.depth = message.depth!;
        this.attach(message.parent);
        placed();
      }
    });
    socket.on('error', (e) => process.env.STREAM_DEBUG && console.error('coordinator link', this.id, e.message));
    socket.write(control({ type: 'join', id: this.id, port: this.port, fanout: this.options.fanout }));
    await done;
  }

  private attach(parent: { id: string; port: number }): void {
    this.parent?.destroy();
    this.parentId = parent.id;
    const socket = createConnection({ host: '127.0.0.1', port: parent.port });
    socket.setNoDelay(true);
    this.parent = socket;
    readFrames(socket, (kind, bytes) => kind === CHUNK && this.onChunk(bytes));
    socket.write(control({ type: 'child', id: this.id }));
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.parent !== socket || this.closed) return;
      this.parent = undefined;
      this.emit('orphaned');
      this.coordinator?.write(control({ type: 'lost', id: this.id, parent: parent.id }));
    });
  }

  protected acceptChild(socket: Socket): void {
    socket.setNoDelay(true);
    socket.on('error', () => {});
    readFrames(socket, (kind, bytes) => {
      if (kind !== CONTROL) return;
      const message = JSON.parse(bytes.toString()) as { type: string; id: string };
      if (message.type !== 'child') return;
      this.children.set(socket, message.id);
      for (const f of this.cache.frames()) this.send(socket, f);
    });
    socket.on('close', () => this.children.delete(socket));
  }

  protected send(socket: Socket, bytes: Buffer): void {
    this.sent += bytes.length;
    if (this.options.hopDelay) setTimeout(() => socket.writable && socket.write(bytes), this.options.hopDelay);
    else if (socket.writable) socket.write(bytes);
  }

  /** Pass on first, then look. */
  protected forward(bytes: Buffer, flags: number): void {
    const f = frame(CHUNK, bytes);
    for (const child of this.children.keys()) this.send(child, f);
    this.cache.add(bytes, flags);
  }

  private onChunk(bytes: Buffer): void {
    const head = checkChunk(bytes, this.verifying);
    if (!head) return void this.rejected++;
    // A new parent starts a node with what it keeps: what this node already has isn't passed on twice.
    if (this.last !== undefined && head.seq <= this.last) return;
    this.last = head.seq;
    const at = Date.now();
    this.received += bytes.length;
    this.forward(bytes, head.flags);
    this.emit('chunk', { ...head, at, depth: this.depth });
    if (this.options.key) this.emit('media', openChunk(bytes, this.options.key));
  }

  close(): void {
    this.closed = true;
    this.parent?.destroy();
    this.coordinator?.destroy();
    for (const child of this.children.keys()) child.destroy();
    this.server?.close();
  }
}

/** The streamer's node: the root of the tree, its coordinator, and where chunks are sealed. */
export class StreamSource extends StreamNode {
  private placed = new Map<string, Placed>();
  private control!: Server;
  private seq = 0;

  private keys: StreamKeys;

  constructor(keys: StreamKeys, options: NodeOptions) {
    super(keys.verifying, { ...options, name: 'source' });
    this.keys = keys;
  }

  get controlPort(): number {
    return (this.control.address() as AddressInfo).port;
  }

  async start(): Promise<void> {
    await this.listen();
    this.placed.set(this.id, { id: this.id, address: { host: '127.0.0.1', port: this.port }, fanout: this.options.fanout, depth: 0, children: new Set() });
    this.control = createServer((socket) => {
      socket.setNoDelay(true);
      socket.on('error', (e) => process.env.STREAM_DEBUG && console.error('control', e.message));
      let joined: string | undefined;
      readFrames(socket, (kind, bytes) => {
        if (kind !== CONTROL) return;
        const message = JSON.parse(bytes.toString()) as { type: string; id: string; port?: number; fanout?: number };
        if (message.type === 'join') {
          joined = message.id;
          this.placed.set(message.id, { id: message.id, address: { host: '127.0.0.1', port: message.port! }, fanout: message.fanout!, depth: 0, children: new Set() });
          this.place(message.id, socket);
        } else if (message.type === 'lost') this.place(message.id, socket);
      });
      socket.on('close', () => joined && this.leave(joined));
    });
    await new Promise<void>((resolve) => this.control.listen({ port: 0, host: '127.0.0.1', backlog: 1024 }, resolve));
  }

  /** Under the shallowest node with a free slot that isn't in the newcomer's own subtree. */
  private place(id: string, socket: Socket): void {
    const node = this.placed.get(id);
    if (!node) return;
    if (node.parent) this.placed.get(node.parent)?.children.delete(id);
    const mine = this.subtree(id);
    const queue = [this.id];
    while (queue.length) {
      const candidate = this.placed.get(queue.shift()!)!;
      if (!mine.has(candidate.id) && candidate.children.size < candidate.fanout) {
        candidate.children.add(id);
        node.parent = candidate.id;
        this.setDepth(id, candidate.depth + 1);
        socket.write(control({ type: 'place', parent: { id: candidate.id, port: candidate.address.port }, depth: node.depth }));
        return;
      }
      queue.push(...[...candidate.children].filter((c) => !mine.has(c)));
    }
    // Nowhere to go: every slot is taken. Left out until someone leaves.
  }

  private setDepth(id: string, depth: number): void {
    const node = this.placed.get(id)!;
    node.depth = depth;
    for (const c of node.children) this.setDepth(c, depth + 1);
  }

  private subtree(id: string): Set<string> {
    const out = new Set<string>([id]);
    for (const c of this.placed.get(id)?.children ?? []) for (const d of this.subtree(c)) out.add(d);
    return out;
  }

  private leave(id: string): void {
    const node = this.placed.get(id);
    if (!node) return;
    if (node.parent) this.placed.get(node.parent)?.children.delete(id);
    this.placed.delete(id);
    // Its children find out from their broken connection and ask again.
  }

  /** The tree as the coordinator sees it: depth per node. */
  depths(): Map<string, number> {
    return new Map([...this.placed.values()].map((n) => [n.id, n.depth]));
  }

  /** Seal a piece of media and push it down the tree. */
  publish(payload: Uint8Array, flags: number, t0 = Date.now()): Chunk {
    const chunk: Chunk = { seq: this.seq++, t0, flags, payload };
    const bytes = Buffer.from(sealChunk(chunk, this.keys));
    this.forward(bytes, flags);
    this.emit('chunk', { seq: chunk.seq, t0, flags, at: t0, depth: 0 });
    return chunk;
  }

  override close(): void {
    super.close();
    this.control?.close();
  }
}
