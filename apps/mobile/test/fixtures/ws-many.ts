// Run on Bare by websocket.test.ts: the phone's WebSocket takes every message a server sends, and says how many came.
import { WebSocket } from '../../worklet/host/websocket.ts';

declare const Bare: { argv: string[]; exit(code: number): void };

const ws = new WebSocket(`ws://127.0.0.1:${Bare.argv[2]}`);
let messages = 0;
let chars = 0;
const say = (how: string) => {
  console.log(JSON.stringify({ how, messages, chars }));
  Bare.exit(0);
};
ws.addEventListener('message', (event) => {
  const text = String(event.data);
  if (text === 'done') return say('done');
  messages++;
  chars += text.length;
});
ws.addEventListener('error', (event) => say(`error: ${event.error?.message}`));
setTimeout(() => say('gave up'), 20_000);
