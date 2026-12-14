import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareWasm, Runtime, serviceHost, serviceSaid, useScreen } from '../worklet/host/runtime.ts';

/*
 * A phone's runtime for components (worklet/host/runtime.ts), with a stand-in for the screen: a service that calls
 * its host is answered by what started it, and an event for it is a call of its on-event.
 */
describe("a phone's components", () => {
  it('answers a component that calls its host, with bytes both ways, and only for the hosts it may reach', async () => {
    const said: Array<Record<string, unknown>> = [];
    useScreen((message) => said.push(message as Record<string, unknown>));
    const runtime = new Runtime(() => []);
    const asked: Array<{ name: string; args: unknown[] }> = [];
    let ready = 0;
    // A project's own service is its file: nothing of Weave's own in the app.
    expect(await prepareWasm('/releases/own-service.wasm')).toBe('/releases/own-service.wasm');
    runtime.startWasm('service:a', {
      entry: '/releases/own-service.wasm',
      net: ['api.github.com'],
      ready: () => void ready++,
      host: (name, args) => {
        asked.push({ name, args });
        if (name === 'sign') return new Uint8Array([9, 8, 7]);
        if (name === 'load') return undefined;
        if (name === 'publish') throw new Error('not in this space');
        return 'martl';
      },
    });
    expect(said).toEqual([{ service: { key: 'service:a', file: '/releases/own-service.wasm', net: ['api.github.com'], calls: true } }]);
    serviceSaid({ key: 'service:a', type: 'ready' });
    await Promise.resolve();
    expect(ready).toBe(1);

    expect(JSON.parse(await serviceHost('service:a', JSON.stringify({ name: 'me', args: [] })))).toEqual({ value: 'martl' });
    expect(JSON.parse(await serviceHost('service:a', JSON.stringify({ name: 'load', args: ['cursor'] })))).toEqual({ value: null });
    // Bytes in, bytes out.
    const signed = JSON.parse(await serviceHost('service:a', JSON.stringify({ name: 'sign', args: ['KEY', 'ed25519', { $bytes: Buffer.from([1, 2, 3]).toString('base64') }] }))) as { value: { $bytes: string } };
    expect([...Buffer.from(signed.value.$bytes, 'base64')]).toEqual([9, 8, 7]);
    expect(asked.at(-1)!.args[2]).toBeInstanceOf(Uint8Array);
    expect([...(asked.at(-1)!.args[2] as Uint8Array)]).toEqual([1, 2, 3]);
    // A refusal is the call's error.
    await expect(serviceHost('service:a', JSON.stringify({ name: 'publish', args: ['x', 'y', '{}'] }))).rejects.toThrow('not in this space');
    // The hosts of its contract, and no other.
    expect(await serviceHost('service:a', JSON.stringify({ name: 'reach', args: ['api.github.com'] }))).toBe('{}');
    await expect(serviceHost('service:a', JSON.stringify({ name: 'reach', args: ['example.com'] }))).rejects.toThrow(/isn't among the hosts/);
    // Nothing runs under another key.
    await expect(serviceHost('service:b', JSON.stringify({ name: 'me', args: [] }))).rejects.toThrow('not running');
    runtime.stop('service:a');
  });

  it("hands a service its events as calls of on-event, and says how each went", async () => {
    const said: Array<Record<string, unknown>> = [];
    useScreen((message) => said.push(message as Record<string, unknown>));
    const runtime = new Runtime(() => []);
    const handled: Array<[string, string | undefined]> = [];
    runtime.startWasm('service:e', { entry: '/releases/e.wasm', host: () => undefined, handled: (item, error) => void handled.push([item, error]) });
    serviceSaid({ key: 'service:e', type: 'ready' });
    runtime.deliver('service:e', '{"n":1}');
    runtime.deliver('service:e', '{"n":2}');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const calls = said.map((m) => m.serviceCall as { key: string; id: number; fn: string; args: unknown[] } | undefined).filter((c) => c !== undefined);
    expect(calls.map((c) => [c.fn, c.args])).toEqual([['on-event', ['{"n":1}']], ['on-event', ['{"n":2}']]]);
    serviceSaid({ key: 'service:e', type: 'done', id: calls[0].id });
    serviceSaid({ key: 'service:e', type: 'done', id: calls[1].id, error: 'it broke' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handled).toEqual([['{"n":1}', undefined], ['{"n":2}', 'it broke']]);
    // A component that was started with nothing to call is told so.
    const home = mkdtempSync(join(tmpdir(), 'weave-phone-runtime-'));
    runtime.startWasm('lens:p', { entry: '/releases/p.wasm', log: join(home, 'verifiers', 'x', 'verifier.log'), data: join(home, 'verifiers', 'x', 'data') });
    // Its folders are there for whoever answers its calls.
    expect(existsSync(join(home, 'verifiers', 'x', 'data'))).toBe(true);
    rmSync(home, { recursive: true, force: true });
    await expect(serviceHost('lens:p', JSON.stringify({ name: 'me', args: [] }))).rejects.toThrow('a service here calls nothing');
    runtime.stop('service:e');
    runtime.stop('lens:p');
  });
});
