import { describe, expect, it } from 'vitest';
import { people, sync } from './helpers/people.ts';

/*
 * A space's own stickers (weave.sticker): a picture under a name, shown where a message says :name:. Any member adds
 * one; only whoever added it, or those who run the space, change or remove it.
 */

const { person } = people('stickers');
const picture = (of: string) => ({ data: Buffer.from(of).toString('base64'), type: 'image/png' });

describe("a space's stickers", { timeout: 60_000 }, () => {
  it('are added by members, seen by all of them, and removed only by their own or by who runs the space', async () => {
    const martl = person('martl');
    const lena = person('Lena');
    await martl.createGroup('Crew');
    await lena.joinSpace(await martl.invite('Crew'));
    sync(martl, lena);
    sync(lena, martl);

    const cat = await lena.putBlob(picture('a cat'));
    expect(await lena.addSticker({ space: 'Crew', name: 'Cat', image: cat })).toMatchObject([{ name: 'cat', image: cat, by: { did: lena.identity.author } }]);
    await expect(lena.addSticker({ space: 'Crew', name: 'x', image: cat })).rejects.toThrow(/2 to 21/);
    await expect(lena.addSticker({ space: 'Crew', name: 'dog', image: 'https://example.com/dog.png' })).rejects.toThrow(/uploaded image/);
    sync(lena, martl);
    expect(await martl.stickers('Crew')).toMatchObject([{ name: 'cat', image: cat, by: { name: 'Lena' } }]);

    // martl runs the group: his own sticker, and Lena can't take it or put hers in its place.
    const dog = await martl.putBlob(picture('a dog'));
    await martl.addSticker({ space: 'Crew', name: 'dog', image: dog });
    sync(martl, lena);
    await expect(lena.removeSticker({ space: 'Crew', name: 'dog' })).rejects.toThrow(/only martl or those who run Crew/);
    await expect(lena.addSticker({ space: 'Crew', name: 'dog', image: cat })).rejects.toThrow(/has a sticker :dog: already/);
    // Written past the check all the same: nobody takes it.
    await lena.publish({ kind: 'weave.sticker', body: { name: 'dog', image: '' }, space: 'Crew' });
    sync(lena, martl);
    expect((await martl.stickers('Crew')).map((s) => s.name)).toEqual(['cat', 'dog']);

    // Her own she changes and removes; who runs the group removes any.
    const kitten = await lena.putBlob(picture('a kitten'));
    expect((await lena.addSticker({ space: 'Crew', name: 'cat', image: kitten })).find((s) => s.name === 'cat')?.image).toBe(kitten);
    sync(lena, martl);
    expect((await martl.removeSticker({ space: 'Crew', name: 'cat' })).map((s) => s.name)).toEqual(['dog']);
    await expect(martl.removeSticker({ space: 'Crew', name: 'cat' })).rejects.toThrow(/no sticker :cat:/);
    sync(martl, lena);
    expect((await lena.stickers('Crew')).map((s) => s.name)).toEqual(['dog']);
  });
});
