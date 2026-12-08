import tcp from 'bare-tcp';

/*
 * In place of node:net on a phone: Bare's TCP, which speaks Node's names (servers and connections on this phone only:
 * a website's local port, which the node tunnels to its host). What the node builds of node:net as it loads, and never
 * uses here, is an empty stand-in.
 */

type Listening = { listen(...args: unknown[]): unknown; emit(event: 'error', error: unknown): unknown };

/** A server whose failed listen says so as an event, as Node's does (the node tries the next port then). */
export function createServer(...args: unknown[]): unknown {
  const server = (tcp.createServer as (...a: unknown[]) => Listening)(...args);
  const listen = server.listen.bind(server);
  server.listen = (...at: unknown[]) => {
    try {
      listen(...at);
    } catch (error) {
      queueMicrotask(() => server.emit('error', error));
    }
    return server;
  };
  return server;
}

export const createConnection = tcp.createConnection;
export const connect = tcp.createConnection;
export const isIP = tcp.isIP;

/** A phone runs no service that asks for hosts: nothing is ever checked against this. */
export class BlockList {
  addSubnet(): void {}
  addAddress(): void {}
  check(): boolean {
    return false;
  }
}

export default {};
