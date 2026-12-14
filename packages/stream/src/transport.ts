import { createConnection, createServer, type AddressInfo, type Server } from 'node:net';
import type { Duplex } from 'node:stream';
import HyperDHT from 'hyperdht';
import type { DhtServer, HyperDHT as Dht } from 'hyperswarm';

/*
 * How stream nodes reach each other. A node listens at an address and others
 * connect to it; what flows is the same framed bytes either way.
 *
 * - TCP on this computer, for tests and the benchmark.
 * - HyperDHT, Weave's network: a node's address is the public key it listens
 *   on, connections are end-to-end encrypted (Noise) over UDX and holepunched
 *   through home routers, exactly as Weave's rooms reach their host.
 */

export interface Transport {
  /** Start taking connections; resolves to the address others connect to. */
  listen(onConnection: (link: Duplex) => void): Promise<string>;
  connect(address: string): Duplex;
  close(): Promise<void>;
}

export class TcpTransport implements Transport {
  private server?: Server;

  async listen(onConnection: (link: Duplex) => void): Promise<string> {
    this.server = createServer((socket) => {
      socket.setNoDelay(true);
      onConnection(socket);
    });
    await new Promise<void>((resolve) => this.server!.listen({ port: 0, host: '127.0.0.1', backlog: 1024 }, resolve));
    return `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  connect(address: string): Duplex {
    const [host, port] = address.split(':');
    const socket = createConnection({ host: host!, port: Number(port) });
    socket.setNoDelay(true);
    return socket;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

export class DhtTransport implements Transport {
  private server?: DhtServer;
  private dht: Dht;

  /** On a DHT node this process shares (one is enough for any number of stream nodes). */
  constructor(dht: Dht) {
    this.dht = dht;
  }

  async listen(onConnection: (link: Duplex) => void): Promise<string> {
    const keyPair = HyperDHT.keyPair();
    this.server = this.dht.createServer({}, (socket) => onConnection(socket));
    await this.server.listen(keyPair);
    return Buffer.from(keyPair.publicKey).toString('hex');
  }

  connect(address: string): Duplex {
    return this.dht.connect(Buffer.from(address, 'hex'));
  }

  async close(): Promise<void> {
    await this.server?.close();
  }
}
