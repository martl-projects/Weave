/*
 * Avatars for an app on WeaveNode (AvatarRenderer.swift): everyone's figure is a few numbers (a public weave.avatar
 * event), drawn by Weave avatar's renderer, the pinned release every Weave ships (avatar3d/weave-avatar.js, put next
 * to this page by build.ts; three.js and the figure, about 3 MB, loaded when the first picture is asked for). What the
 * desktop's avatar.tsx does in its page, for an app that has none.
 *
 *   from the app  weaveAvatars.draw(id, {kind: 'face', did, own, person?, agent?})   a head: `own` is the figure of
 *                     whoever it is (a person's, or an agent's own), null for the one their key makes; for an agent
 *                     without one, its person's body (`person`, or the one their key makes) with a screen for a head
 *                 weaveAvatars.draw(id, {kind: 'group', people: [{did, figure}], width, height})   a group photo
 *                 weaveAvatars.draw(id, {kind: 'sticker', scene, size, frame, did, own, person?, agent?})   whoever
 *                     it is in a scene (a pose with things around it: "hello", "coffee"): close up (a chat's
 *                     sticker), or frame 'full', all of the figure (a post's picture)
 *                 weaveAvatars.scenes(id)                                             the scenes there are
 *                 weaveAvatars.roll(id)                                               a new figure, as the dice of the desktop's editor make one
 *   to the app    {id, url} (a PNG as a data: address) | {id, scenes: [{id, label}]} | {id, figure} | {id, error}
 */
const app = (message) => window.webkit.messageHandlers.avatars.postMessage(JSON.stringify(message));

let lib;
const renderer = () => (lib ??= import('./avatar3d/weave-avatar.js'));

/** An agent's figure when its person set none: their body, a screen for a head, made from the agent's own seed (avatar.tsx). */
function agentDefault(l, person, personDid, seed) {
  const own = l.Avatar.screenFromSeed(seed);
  const pick = (keys) => Object.fromEntries(keys.map((k) => [k, own[k]]));
  const SMILES = [1, 2, 3, 5, 6, 7, 25];
  const OPEN = [0, 4, 5, 6, 7, 22];
  return { ...(person ?? l.Avatar.fromSeed(personDid)), ...pick(['screen', 'screenColor', 'frameColor', 'eyes', 'eyeColor']), mouth: SMILES[own.mouth % SMILES.length], brows: OPEN[own.brows % OPEN.length], head: 1 };
}

// One at a time: the renderer has one canvas.
let last = Promise.resolve();

window.weaveAvatars = {
  draw(id, job) {
    last = last.then(async () => {
      try {
        const l = await renderer();
        let url;
        if (job.kind === 'group') {
          url = await l.groupSnapshot(job.people.map((p) => p.figure ?? l.Avatar.fromSeed(p.did)), job.width, job.height, {});
        } else {
          const figure = job.own ?? (job.agent ? agentDefault(l, job.person ?? null, job.did, `${job.did}·${job.agent}`) : l.Avatar.fromSeed(job.did));
          url = job.kind === 'sticker' ? await l.sceneSnapshot(figure, job.scene, job.size, job.frame === 'full' ? 'full' : 'close') : await l.snapshot(figure, 'face');
        }
        app({ id, url });
      } catch (error) {
        app({ id, error: String(error?.message ?? error) });
      }
    });
  },
  scenes(id) {
    renderer().then(
      (l) => app({ id, scenes: l.SCENES.map(({ id, label }) => ({ id, label })) }),
      (error) => app({ id, error: String(error?.message ?? error) }),
    );
  },
  roll(id) {
    renderer().then(
      (l) => app({ id, figure: l.Avatar.random() }),
      (error) => app({ id, error: String(error?.message ?? error) }),
    );
  },
};
app({ loaded: true });
