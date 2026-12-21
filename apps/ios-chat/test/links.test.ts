import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { personUrl, postUrl } from '@weave/core';

/*
 * The links Weave Chat finds in what people write (Sources/LinkText.swift), built for the Mac and asked here. No
 * simulator: on any Mac with Xcode's tools, with the other tests.
 */

type Part = { text: string; link?: string; target?: string };
const source = join(import.meta.dirname, '..', 'Sources', 'LinkText.swift');

describe.skipIf(process.platform !== 'darwin')('the links in a message', () => {
  let dir: string;
  let program: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'weave-chat-links-'));
    program = join(dir, 'links');
    const main = join(dir, 'main.swift');
    writeFileSync(main, `import Foundation
let parts = LinkText.parts(CommandLine.arguments[1]).map { part -> [String: String] in
    var said = ["text": part.text]
    said["link"] = part.link
    said["target"] = part.target.map { String(describing: $0).components(separatedBy: "(")[0] }
    return said
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: parts))
`);
    execFileSync('xcrun', ['swiftc', '-o', program, main, source], { stdio: 'inherit' });
  }, 120_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const parts = (text: string) => JSON.parse(execFileSync(program, [text], { encoding: 'utf8' })) as Part[];
  const links = (text: string) => parts(text).filter((part) => part.link);

  it('finds web addresses as people write them', () => {
    expect(parts('Schau mal: https://example.org/a?b=1, gut?')).toEqual([{ text: 'Schau mal: ' }, { text: 'example.org/a?b=1', link: 'https://example.org/a?b=1', target: 'web' }, { text: ', gut?' }]);
    expect(links('www.spiegel.de und github.com/weave/app')).toMatchObject([{ link: 'https://www.spiegel.de' }, { link: 'https://github.com/weave/app' }]);
    expect(links('an kati@example.org')).toMatchObject([{ text: 'kati@example.org', link: 'mailto:kati@example.org' }]);
    expect(links('(siehe https://de.wikipedia.org/wiki/Weben_(Handwerk))')).toMatchObject([{ link: 'https://de.wikipedia.org/wiki/Weben_(Handwerk)' }]);
  });

  it('leaves alone what is none', () => {
    for (const text of ['Steht in README.md', 'um 12:30 bei node.js', 'weave:wallet:abc', '![Bild](https://example.org/a.png'.slice(0, 7), '[x](javascript:alert(1))']) expect(links(text), text).toEqual([]);
  });

  it('takes a link by its name, unless the name is another address', () => {
    expect(links('[die Karte](https://example.org/karte) dazu')).toEqual([{ text: 'die Karte', link: 'https://example.org/karte', target: 'web' }]);
    expect(links('[bank.de](https://elsewhere.com/login)')).toMatchObject([{ text: 'elsewhere.com/login' }]);
    expect(links('[www.bank.de](https://bank.de/login)')).toMatchObject([{ text: 'www.bank.de' }]);
  });

  it("knows Weave's own links", () => {
    const space = { id: 'NqgQabcdefgh', name: 'Weave' };
    const post = postUrl({ id: 'aq1iabcdefgh', title: 'Links from Claude Code', space, board: 'ideas' });
    expect(links(`Dazu ${post}.`)).toEqual([{ text: 'links from claude code', link: post, target: 'post' }]);
    expect(links(post.replace('http://weave.localhost:7710/', 'siehe '))).toMatchObject([{ text: 'links from claude code', target: 'post' }]);
    expect(links(postUrl({ id: 'x', title: 'Weave', space, project: true }))).toMatchObject([{ text: 'weave', target: 'post' }]);
    expect(links(personUrl('Phil', 'did:key:z6MkfP5Q3XPCFjz1abcdef'))).toMatchObject([{ text: '@phil', target: 'person' }]);
    expect(links('weave:post:aq1iabcd')).toMatchObject([{ text: 'post', target: 'post' }]);
    expect(links('weave:group:aq1iabcd')).toMatchObject([{ text: 'place', target: 'place' }]);
    expect(links('Komm dazu: weave:invite:abc_DEF-123')).toEqual([{ text: 'invitation', link: 'weave:invite:abc_DEF-123', target: 'invite' }]);
    expect(links(`https://web.martl.io/j/abcd1234#${'k'.repeat(22)}`)).toMatchObject([{ text: 'invitation', target: 'welcome' }]);
  });
});
