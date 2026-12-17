import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import createTestnet from 'hyperdht/testnet.js';
import { PlanStore, StorageNode, storageServer, WeaveNode, type StorageNetwork } from '@weave/node';
import { buildComponent } from '../../../packages/node/test/helpers/components.ts';
import { folderWith, releaseFolder } from '../../../packages/node/test/helpers/release.ts';
import { simulator } from './simulators.ts';

/*
 * Weave Chat in an iOS simulator, without a phone: a computer's node and a storage node here, on a DHT of their own;
 * the app is driven as a person drives it (UITests/ChatUITests.swift): the account comes with the computer's link,
 * the group and its messages are there, a message goes out and the computer's answer comes in. Then a mini app the
 * computer sent into the chat (a tally, its component built here): approved, shown with what its fold made, and a
 * vote from its view arrives at the computer.
 *
 * Not on an Intel Mac, where the check ends at the mini app's question to approve it: the simulator's WebKit there
 * crashes when a component is transpiled (in JavaScriptCore's WebAssembly, its page's process ends with SIGSEGV;
 * 9.12.2026, Xcode 26.3, and no JSC option helped). An iPhone and an Apple-silicon Mac's simulator run arm64.
 *
 * On a Mac with Xcode and xcodegen, after `node packages/ios-node/build.ts`:
 *
 *   WEAVE_IOS_SIM=1 npx vitest run apps/ios-chat/test
 *
 * WEAVE_IOS_SHOTS=<folder> keeps pictures of the screens there.
 *
 * WEAVE_IOS_NET=real puts the computer and the app on the public DHT instead of one of their own, with an account
 * made for the check. That is the way on a Mac whose firewall doesn't let node in: peers on one machine reach each
 * other at its address in the local network, a firewall that drops that leaves them without each other, and on the
 * public network the app then goes through Weave Web's relay, as a phone on a mobile network does.
 */

const app = join(import.meta.dirname, '..');
const wanted = process.platform === 'darwin' && !!process.env.WEAVE_IOS_SIM;
const real = process.env.WEAVE_IOS_NET === 'real';
const views = process.arch !== 'x64';

/** The tally's view: what its fold made, and a button that votes. */
const TALLY_SITE = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<main style="font: 20px system-ui; padding: 24px">
  <h1 id="title">…</h1>
  <p id="votes">…</p>
  <button id="vote" style="font: inherit; padding: 12px 20px">Pizza</button>
</main>
<script>
  let next = 0;
  addEventListener('message', (event) => {
    const m = event.data;
    if (m.weave !== 'view') return;
    document.getElementById('title').textContent = m.widget.title;
    document.getElementById('votes').textContent = 'Votes: ' + (m.state.votes.map((v) => v.choice).join(', ') || 'none');
  });
  document.getElementById('vote').onclick = () => parent.postMessage({ weave: 'act', id: ++next, name: 'vote', input: { choice: 'pizza' } }, '*');
  parent.postMessage({ weave: 'loaded' }, '*');
</script>`;
/** A picture to attach: one red pixel. */
const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const TALLY = { app: 'tally', name: 'Tally', widget: { component: 'tally.wasm', site: 'site', writes: ['tally.vote'], size: { height: 200 } } };

describe.skipIf(!wanted)('Weave Chat in a simulator', () => {
  it('takes an account from a computer and chats with it both ways', async () => {
    const testnet = real ? undefined : await createTestnet(3);
    const store = mkdtempSync(join(tmpdir(), 'weave-chat-storage-'));
    const pcDir = mkdtempSync(join(tmpdir(), 'weave-chat-pc-'));
    const katiDir = mkdtempSync(join(tmpdir(), 'weave-chat-kati-'));
    const jonasDir = mkdtempSync(join(tmpdir(), 'weave-chat-jonas-'));
    const shots = process.env.WEAVE_IOS_SHOTS ?? mkdtempSync(join(tmpdir(), 'weave-chat-shots-'));
    mkdirSync(shots, { recursive: true });
    // The storage node only takes the link's handover here.
    const network = (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} });
    const storage = await StorageNode.open({ dir: store, network });
    // Anyone may put links here, as at Weave Web's.
    PlanStore.allowIn(store, '*');
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const served = storageServer(storage, { origins: [url] });
    await new Promise<void>((resolve) => served.listen(Number(new URL(url).port), '127.0.0.1', resolve));
    const pc = WeaveNode.init('Lena', pcDir);
    // Someone else, who invites.
    const kati = WeaveNode.init('Kati', katiDir);
    // And someone new, who comes with links of the account's.
    const jonas = WeaveNode.init('Jonas', jonasDir);
    if (testnet) for (const node of [pc, kati, jonas]) node.config = { ...node.config, bootstrap: testnet.bootstrap };
    let answering: ReturnType<typeof setInterval> | undefined;
    try {
      await pc.createGroup('Familie');
      await pc.say({ space: 'Familie', text: 'Hallo vom Computer' });
      // A board of the group's, with a post and something said about it.
      await pc.setBoard({ project: 'Familie', name: 'plaene', title: 'Pläne' });
      const plan = await pc.submit({ space: 'Familie', board: 'plaene', title: 'Sommerfest im Garten', text: 'Am 12. Juli ab 15 Uhr. Wer bringt was mit?', scene: 'celebrate' });
      await pc.say({ space: 'Familie', post: plan.id, text: 'Ich bringe Kuchen' });
      // And one with an image of its own, which shows large.
      await pc.submit({ space: 'Familie', board: 'plaene', title: 'Die neue Gartenbank', text: 'Frisch gestrichen.', image: await pc.putBlob({ data: PICTURE, type: 'image/png' }) });
      // A mini app of a project of the computer's, sent into the group, with one vote from there.
      const component = readFileSync(await buildComponent(join(import.meta.dirname, '..', '..', '..', 'packages', 'node', 'test', 'helpers', 'wasm-widget-tally.js'), 'board'));
      await pc.createProject({ name: 'Spiele' });
      await releaseFolder(pc, { project: 'Spiele', tag: '1.0', folder: folderWith({ 'weave.app.json': JSON.stringify(TALLY), 'tally.wasm': component, 'site/index.html': TALLY_SITE }) });
      const tally = await pc.sendWidget({ space: 'Familie', project: 'Spiele', title: 'Pizza oder Pasta' });
      await pc.widgetAction({ message: tally.id, action: 'vote', input: { choice: 'pasta' } });
      // Links: a web page, a post of another group, and Kati's invitation to a group the account isn't in.
      await kati.createGroup('Garten');
      await kati.say({ space: 'Garten', text: 'Die Tomaten sind reif' });
      await kati.goOnline();
      await pc.createGroup('Lesezeichen');
      await pc.say({ space: 'Lesezeichen', text: 'Lies das https://example.org/weave mal' });
      await pc.say({ space: 'Lesezeichen', text: `Unser Plan: ${plan.url}` });
      await pc.say({ space: 'Lesezeichen', text: `Von Kati: ${await kati.invite('Garten')}` });
      // Kati's link to a post in a project of hers, as Weave Web makes it.
      await kati.createProject({ name: 'Balkon' });
      const bloom = await kati.submit({ space: 'Balkon', title: 'Was blüht im Winter?', text: 'Vorschläge bitte.' });
      const led = await kati.createOnboardLink({ target: { kind: 'post', space: 'Balkon', post: bloom.id }, page: url, welcome: 'Schön, dass du mitmachst' });
      await pc.say({ space: 'Lesezeichen', text: `Und das: ${led.link}` });
      await pc.goOnline();
      // Jonas comes with a link that asks first: the phone lets him in.
      const asks = await pc.createOnboardLink({ target: { kind: 'space', space: 'Lesezeichen' }, page: url, ask: true });
      await jonas.goOnline();
      await jonas.followOnboardLink(asks.link);
      const linked = await pc.linkBrowser({ url, name: 'iphone' });
      // The computer answers what the phone writes.
      let answered = false;
      answering = setInterval(() => {
        if (answered) return;
        void Promise.resolve(pc.messages('Familie')).then((messages) => {
          if (answered || !messages.some((m: { text: string }) => m.text === 'Hallo vom Telefon')) return;
          answered = true;
          // And a picture with it.
          void pc.say({ space: 'Familie', text: 'Antwort vom Computer' }).then(async () => {
            const file = await pc.putFile({ data: PICTURE, name: 'rot.png', type: 'image/png' });
            await pc.say({ space: 'Familie', text: 'Ein Foto', file });
            // Stickers: one in a line, and one alone.
            await pc.say({ space: 'Familie', text: 'Guten Morgen :coffee: zusammen' });
            await pc.say({ space: 'Familie', text: ':celebrate:' });
            // And one of the group's own.
            await pc.addSticker({ space: 'Familie', name: 'rot', image: await pc.putBlob({ data: PICTURE, type: 'image/png' }) });
            await pc.say({ space: 'Familie', text: 'Unser eigener :rot: Sticker' });
            // A large file, which the phone brings in pieces when its line is tapped: 5 MB that are no text (the
            // phone's preview of that much text is more than a test can look through).
            const megabyte = Buffer.alloc(1024 * 1024, 7).toString('base64');
            const large = await pc.fileBegin({ size: 5 * 1024 * 1024, type: 'application/octet-stream' });
            for (let i = 0; i < 5; i++) await pc.fileAppend({ id: large.id, data: megabyte });
            await pc.say({ space: 'Familie', text: 'Die Notizen', file: await pc.fileEnd({ id: large.id, name: 'notizen.bin' }) });
          });
        });
      }, 300);

      const device = simulator();
      execFileSync('xcodegen', [], { cwd: app, stdio: 'ignore' });
      // WEAVE_IOS_LOOK=dark | light: how the simulator shows itself, for the pictures.
      if (process.env.WEAVE_IOS_LOOK) execFileSync('xcrun', ['simctl', 'ui', device, 'appearance', process.env.WEAVE_IOS_LOOK === 'dark' ? 'dark' : 'light']);
      // A fresh app: no account from a run before.
      try {
        execFileSync('xcrun', ['simctl', 'uninstall', device, 'app.weave.chat'], { stdio: 'ignore' });
      } catch {
        // It wasn't there.
      }
      const bootstrap = (testnet?.bootstrap ?? []).map((b: { host: string; port: number }) => `${b.host}:${b.port}`).join(',');
      // xcodebuild hands what starts with TEST_RUNNER_ to the test, without that.
      const env = { ...process.env, TEST_RUNNER_WEAVE_LINK: linked.link, TEST_RUNNER_WEAVE_BOOTSTRAP: bootstrap, TEST_RUNNER_WEAVE_SHOTS: shots, TEST_RUNNER_WEAVE_LINK_PAGE: url, TEST_RUNNER_WEAVE_VIEWS: views ? '1' : '0' };
      const build = spawn('xcodebuild', ['test', '-project', 'WeaveChat.xcodeproj', '-scheme', 'WeaveChat', '-only-testing:WeaveChatUITests/ChatUITests', '-destination', `platform=iOS Simulator,id=${device}`, '-derivedDataPath', join(app, 'build-sim'), 'CODE_SIGNING_ALLOWED=NO'], { cwd: app, env });
      let out = '';
      build.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      build.stderr.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      const code = await new Promise<number | null>((resolve) => build.on('close', resolve));
      // What failed, and how: the lines that say so, not the whole build.
      const said = out.split('\n').filter((line) => /error:|failed|XCTAssert|passed|\*\* TEST/i.test(line)).slice(-40).join('\n');
      console.log(`pictures of the screens: ${shots}\n${said}`);
      expect(code, said).toBe(0);
      // The link made on the phone lets someone new into its group, with its message.
      const made = readFileSync(join(shots, 'made-link.txt'), 'utf8').trim();
      expect(await jonas.lookAtOnboardLink(made)).toMatchObject({ title: 'Familie', welcome: 'Komm rein', spaces: [{ name: 'Familie', kind: 'group', member: false }] });
      expect(storage.plans.preview(new URL(made).pathname.split('/').pop()!)).toMatchObject({ live: true, preview: { title: 'Familie', text: 'Lena invites you to Familie on Weave' } });
      expect((await jonas.followOnboardLink(made)).target).toMatchObject({ kind: 'space', space: { name: 'Familie' } });
      expect((await jonas.spaces()).map((s) => s.name)).toContain('Familie');
      // And he is in where the phone let him in.
      const isIn = async () => (await jonas.spaces()).some((s) => s.name === 'Lesezeichen' && !s.waiting);
      for (let i = 0; i < 100 && !(await isIn()); i++) await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await isIn()).toBe(true);
      const texts = (await pc.messages('Familie')).map((m: { text: string }) => m.text);
      expect(texts).toEqual(expect.arrayContaining(['Hallo vom Computer', 'Hallo vom Telefon', 'Antwort vom Computer']));
      // The reaction and the answer from the phone are with the computer, on the line they were meant for.
      type Told = { text: string; replyTo?: { text: string }; reactions: Array<{ emoji: string }> };
      let told: Told[] = [];
      const there = () => told.some((m) => m.text === 'Antwort vom Computer' && m.reactions.some((r) => r.emoji === '👍')) && told.some((m) => m.text === 'Danke dir' && m.replyTo?.text === 'Antwort vom Computer');
      for (let i = 0; i < 100 && !there(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        told = (await pc.messages('Familie')) as Told[];
      }
      expect(there(), JSON.stringify(told.map((m) => [m.text, m.replyTo?.text, m.reactions]))).toBe(true);
      // The vote from the app's view is with the computer.
      let votes: string[] = [];
      for (let i = 0; views && i < 100 && !votes.includes('pizza'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        votes = ((await pc.widgetView({ message: tally.id })).state as { votes: Array<{ choice: string }> }).votes.map((v) => v.choice);
      }
      // The post written on the phone is with the computer.
      let titles: string[] = [];
      for (let i = 0; i < 100 && !titles.includes('Einkaufsliste'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        titles = (await pc.posts({ space: 'Familie', board: 'plaene' })).map((p: { title: string }) => p.title);
      }
      expect(titles).toEqual(expect.arrayContaining(['Sommerfest im Garten', 'Einkaufsliste']));
      if (views) expect(votes).toEqual(expect.arrayContaining(['pasta', 'pizza']));
    } finally {
      clearInterval(answering);
      await pc.close().catch(() => {});
      await kati.close().catch(() => {});
      await jonas.close().catch(() => {});
      served.closeAllConnections();
      served.close();
      await storage.close();
      await testnet?.destroy();
      for (const folder of [store, pcDir, katiDir, jonasDir]) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 1_500_000);
});
