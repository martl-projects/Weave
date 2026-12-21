import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import createTestnet from 'hyperdht/testnet.js';
import { PlanStore, StorageNode, storageServer, WeaveNode, type StorageNetwork } from '@weave/node';
import { voiceSeconds } from '@weave/core';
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
    let speaking: ReturnType<typeof setInterval> | undefined;
    let filming: ReturnType<typeof setInterval> | undefined;
    let visiting: ReturnType<typeof setInterval> | undefined;
    let page: HttpServer | undefined;
    /** What the phone said on the computer's website, while it was on it. */
    let saidThere = false;
    /** The phone's video as the computer got it: its name, and its bytes. */
    let filmed: { name: string; bytes: Buffer } | undefined;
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
      // The project's work: an issue to take and move on, a proposal to vote on.
      await pc.setBoard({ project: 'Spiele', name: 'aufgaben', title: 'Aufgaben', type: 'issues' });
      const issue = await pc.openIssue({ project: 'Spiele', board: 'aufgaben', title: 'Würfel fehlen', text: 'Zwei von sechs sind weg.' });
      await pc.setBoard({ project: 'Spiele', name: 'entscheidungen', title: 'Entscheidungen', type: 'proposals' });
      const proposal = await pc.propose({ project: 'Spiele', board: 'entscheidungen', title: 'Spieleabend am Freitag', text: 'Jede Woche, bei wem gerade Platz ist?', hours: 24 });
      await pc.goOnline();
      // And a website the computer serves from itself: a page of the check's.
      page = createHttpServer((_request, response) => {
        response.setHeader('content-type', 'text/html; charset=utf-8');
        response.end('<!doctype html><meta name="viewport" content="width=device-width"><body style="font: 20px system-ui; padding: 24px"><h1>Hallo vom Computer</h1><p>Der Spielplatz.</p>');
      });
      await new Promise<void>((resolve) => page!.listen(0, '127.0.0.1', resolve));
      await pc.addService({ builtin: 'website', spaces: ['Spiele'] });
      const playground = await pc.openWebsite({ project: 'Spiele', name: 'Spielplatz', port: (page.address() as AddressInfo).port });
      visiting = setInterval(() => {
        void Promise.resolve(pc.websiteChat(playground.id)).then((lines) => (saidThere ||= lines.some((line) => line.text === 'Bin da'))).catch(() => {});
      }, 500);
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

      // The phone's first voice message comes back as the computer's own.
      let spoke = false;
      speaking = setInterval(() => {
        if (spoke) return;
        void Promise.resolve(pc.messages('Familie')).then(async (messages) => {
          const heard = messages.find((m) => m.file && voiceSeconds(m.file) !== undefined);
          if (spoke || !heard?.file) return;
          spoke = true;
          const { data } = await pc.blob(heard.file.ref);
          writeFileSync(join(shots, 'voice.m4a'), Buffer.from(data, 'base64'));
          await pc.say({ space: 'Familie', text: '', file: await pc.putFile({ data, name: heard.file.name, type: heard.file.type }) });
        }).catch(() => (spoke = false));
      }, 300);

      // The phone's video comes back as the computer's own too: fetched whole from the phone, a piece at a time.
      // The video the phone sends is the check's (the photos are another program's): a few seconds of a test picture.
      const clip = join(tmpdir(), 'weave-chat-clip.mp4');
      copyFileSync(join(app, 'test', 'clip.mp4'), clip);
      let filmedOnce = false;
      filming = setInterval(() => {
        if (filmedOnce) return;
        void Promise.resolve(pc.messages('Familie')).then(async (messages) => {
          const seen = messages.find((m) => m.file?.type.startsWith('video/'));
          if (filmedOnce || !seen?.file) return;
          filmedOnce = true;
          const { ref, size, name, type } = seen.file;
          const parts: Buffer[] = [];
          for (let at = 0; at < size; at += 1024 * 1024) parts.push(Buffer.from((await pc.fileRange({ ref, size, from: at, to: Math.min(size, at + 1024 * 1024) - 1 })).data, 'base64'));
          const bytes = Buffer.concat(parts);
          writeFileSync(join(shots, 'video.mp4'), bytes);
          const again = await pc.fileBegin({ size, type });
          for (let at = 0; at < size; at += 512 * 1024) await pc.fileAppend({ id: again.id, data: bytes.subarray(at, Math.min(size, at + 512 * 1024)).toString('base64') });
          await pc.say({ space: 'Familie', text: '', file: await pc.fileEnd({ id: again.id, name }) });
          filmed = { name, bytes };
        }).catch(() => (filmedOnce = false));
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
      const env = { ...process.env, TEST_RUNNER_WEAVE_LINK: linked.link, TEST_RUNNER_WEAVE_BOOTSTRAP: bootstrap, TEST_RUNNER_WEAVE_SHOTS: shots, TEST_RUNNER_WEAVE_LINK_PAGE: url, TEST_RUNNER_WEAVE_VIEWS: views ? '1' : '0', TEST_RUNNER_WEAVE_CLIP: clip };
      const build = spawn('xcodebuild', ['test', '-project', 'WeaveChat.xcodeproj', '-scheme', 'WeaveChat', '-only-testing:WeaveChatUITests/ChatUITests', '-destination', `platform=iOS Simulator,id=${device}`, '-derivedDataPath', join(app, 'build-sim'), 'CODE_SIGNING_ALLOWED=NO'], { cwd: app, env });
      let out = '';
      build.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      build.stderr.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      const code = await new Promise<number | null>((resolve) => build.on('close', resolve));
      // What failed, and how: the lines that say so, not the whole build.
      const said = out.split('\n').filter((line) => /error:|failed|XCTAssert|passed|\*\* TEST/i.test(line)).slice(-40).join('\n');
      console.log(`pictures of the screens: ${shots}\n${said}`);
      expect(code, said).toBe(0);
      // The phone's video is a video file every player takes, smaller than what it was made from is long, with its length in its name.
      expect(filmed?.name).toMatch(/^Video \(\d+ s\)\.mp4$/);
      expect(filmed!.bytes.length).toBeGreaterThan(10_000);
      expect(filmed!.bytes.subarray(4, 8).toString('latin1')).toBe('ftyp');
      // Its index stands in front, so that it plays while it comes.
      expect(filmed!.bytes.indexOf('moov', 0, 'latin1')).toBeLessThan(filmed!.bytes.indexOf('mdat', 0, 'latin1'));
      // What the phone did in the project is with the computer: the issue taken and moved on, a new one, the vote.
      type Issue = { id: string; title: string; status: string; assignee?: { name?: string } };
      let issues: Issue[] = [];
      const moved = () => issues.some((i) => i.id === issue.id && i.status === 'done' && i.assignee?.name === 'Lena') && issues.some((i) => i.title === 'Regeln aufschreiben');
      for (let i = 0; i < 100 && !moved(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        issues = (await pc.issues('Spiele')) as Issue[];
      }
      expect(moved(), JSON.stringify(issues.map((i) => [i.title, i.status, i.assignee?.name]))).toBe(true);
      expect((await pc.proposals('Spiele')).find((p) => p.id === proposal.id)).toMatchObject({ yes: 1, no: 0, myVote: { choice: 'yes' } });
      // What it said on the website came while it was there.
      expect(saidThere).toBe(true);
      // The look rolled on the phone is the person's, and the name is theirs as before (changed there, and back).
      let me = await pc.profile();
      for (let i = 0; i < 100 && !(me.avatar && me.name === 'Lena'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        me = await pc.profile();
      }
      expect(me.avatar).toBeDefined();
      expect(me.name).toBe('Lena');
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
      clearInterval(speaking);
      clearInterval(filming);
      clearInterval(visiting);
      page?.closeAllConnections();
      page?.close();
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
