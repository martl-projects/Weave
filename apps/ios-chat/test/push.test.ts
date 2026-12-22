import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import createTestnet from 'hyperdht/testnet.js';
import { PlanStore, StorageNode, storageServer, WeaveNode, type StorageNetwork } from '@weave/node';
import { sync } from '../../../packages/node/test/helpers/people.ts';
import { simulator } from './simulators.ts';

/*
 * A push to Weave Chat while it is away, in a simulator (UITests/PushUITests.swift): everything but Apple. A storage
 * node here takes the app's account and gives out its addresses; someone else in the group writes; what the storage
 * node would hand to Apple goes to the simulator instead (`simctl push`). A simulator doesn't run an app's
 * notification extension for such a push, so the extension's own code opens it here, built for the Mac, with the keys
 * the app left in the folder the two share; the simulator shows what it made of it. Started like test/simulator.test.ts, which says what WEAVE_IOS_SHOTS and WEAVE_IOS_NET are:
 *
 *   WEAVE_IOS_SIM=1 npx vitest run apps/ios-chat/test/push.test.ts
 *
 * The app is signed here for the simulator alone ("-", no team): without a signature it has no folder to share with
 * its extension.
 */

const app = join(import.meta.dirname, '..');
const wanted = process.platform === 'darwin' && !!process.env.WEAVE_IOS_SIM;

describe.skipIf(!wanted)('a push to Weave Chat in a simulator', () => {
  it("is opened by the notification extension's code and says what was written", async () => {
    const testnet = process.env.WEAVE_IOS_NET === 'real' ? undefined : await createTestnet(3);
    const [store, pcDir, katiDir] = ['store', 'pc', 'kati'].map((name) => mkdtempSync(join(tmpdir(), `weave-chat-push-${name}-`)));
    const shots = process.env.WEAVE_IOS_SHOTS ?? mkdtempSync(join(tmpdir(), 'weave-chat-shots-'));
    mkdirSync(shots, { recursive: true });
    const [given, away] = [join(shots, 'given'), join(shots, 'away')];
    for (const file of [given, away]) rmSync(file, { force: true });
    const device = simulator();

    const network = (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} });
    const team = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const apns = { key: team.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, keyId: 'KEY1234567', teamId: 'TEAM123456', topic: 'app.weave.chat' };
    // The extension's code as a program: the push and the shared folder in, the notice out.
    const main = join(store, 'main.swift');
    writeFileSync(main, `import Foundation
let info = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))) as! [String: Any]
guard let notice = NotificationService.notice(in: info, folder: URL(fileURLWithPath: CommandLine.arguments[2])) else { exit(1) }
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: notice))
`);
    const opener = join(store, 'opener');
    execFileSync('xcrun', ['swiftc', '-o', opener, main, join(app, 'Notify', 'Box.swift'), join(app, 'Notify', 'NotificationService.swift')], { stdio: 'inherit' });
    let pushed = 0;
    const apnsPost = async (_host: string, _path: string, _headers: Record<string, string>, body: Buffer) => {
      const file = join(store, `push-${++pushed}.json`);
      writeFileSync(file, body);
      const shared = execFileSync('xcrun', ['simctl', 'get_app_container', device, 'app.weave.chat', 'group.app.weave.chat'], { encoding: 'utf8' }).trim();
      const notice = JSON.parse(execFileSync(opener, [file, shared], { encoding: 'utf8' })) as { title: string; text: string; tag: string; open: unknown };
      const apple = JSON.parse(body.toString('utf8')) as { aps: { alert: unknown } };
      expect(apple.aps.alert).toEqual({ title: 'Weave', body: 'New message' });
      writeFileSync(file, JSON.stringify({ ...apple, aps: { ...apple.aps, alert: { title: notice.title, body: notice.text }, 'thread-id': notice.tag }, open: notice.open }));
      execFileSync('xcrun', ['simctl', 'push', device, 'app.weave.chat', file]);
      return { status: 200, body: '' };
    };
    // As Weave Web's storage node is: anyone makes links, within their allowance. The phone's account is one of its own.
    PlanStore.allowIn(store, '*');
    const storage = await StorageNode.open({ dir: store, network, push: { subject: 'https://web.example', apns, apnsPost } });
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const served = storageServer(storage, { origins: [url] });
    await new Promise<void>((resolve) => served.listen(Number(new URL(url).port), '127.0.0.1', resolve));
    const pc = WeaveNode.init('Lena', pcDir);
    const kati = WeaveNode.init('Kati', katiDir);
    if (testnet) pc.config = { ...pc.config, bootstrap: testnet.bootstrap };
    let beside: ReturnType<typeof setInterval> | undefined;
    try {
      const group = await pc.createGroup('Familie');
      // Kati's node is in this program too: the two hand each other what they have, without a network.
      await kati.joinSpace(await pc.invite('Familie'));
      sync(kati, pc);
      sync(pc, kati);
      await pc.goOnline();
      const linked = await pc.linkBrowser({ url, name: 'iphone' });
      let written = false;
      beside = setInterval(() => {
        sync(pc, kati);
        if (!existsSync(given) && kati.pushTargets.targetsIn(group.id).length) writeFileSync(given, '');
        if (written || !existsSync(away)) return;
        written = true;
        void kati.say({ space: 'Familie', text: 'Wer kommt zum Essen?' }).then(() => sync(kati, pc));
      }, 500);

      execFileSync('xcodegen', [], { cwd: app, stdio: 'ignore' });
      try {
        execFileSync('xcrun', ['simctl', 'uninstall', device, 'app.weave.chat'], { stdio: 'ignore' });
      } catch {
        // It wasn't there.
      }
      const bootstrap = (testnet?.bootstrap ?? []).map((b: { host: string; port: number }) => `${b.host}:${b.port}`).join(',');
      const env = { ...process.env, TEST_RUNNER_WEAVE_LINK: linked.link, TEST_RUNNER_WEAVE_BOOTSTRAP: bootstrap, TEST_RUNNER_WEAVE_STORAGE: url, TEST_RUNNER_WEAVE_PUSH_TOKEN: 'ab'.repeat(16), TEST_RUNNER_WEAVE_SHOTS: shots };
      const build = spawn('xcodebuild', ['test', '-project', 'WeaveChat.xcodeproj', '-scheme', 'WeaveChat', '-only-testing:WeaveChatUITests/PushUITests', '-destination', `platform=iOS Simulator,id=${device}`, '-derivedDataPath', join(app, 'build-sim'), 'CODE_SIGN_STYLE=Manual', 'CODE_SIGN_IDENTITY=-', 'DEVELOPMENT_TEAM='], { cwd: app, env });
      let out = '';
      build.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      build.stderr.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      const code = await new Promise<number | null>((resolve) => build.on('close', resolve));
      const said = out.split('\n').filter((line) => /error:|failed|XCTAssert|passed|\*\* TEST/i.test(line)).slice(-40).join('\n');
      console.log(`pictures of the screens: ${shots}\npushes: ${pushed}\n${said}`);
      expect(code, said).toBe(0);
      expect(pushed).toBe(1);
    } finally {
      clearInterval(beside);
      await pc.close().catch(() => {});
      await kati.close().catch(() => {});
      served.closeAllConnections();
      served.close();
      await storage.close();
      await testnet?.destroy();
      for (const folder of [store, pcDir, katiDir]) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 900_000);
});
