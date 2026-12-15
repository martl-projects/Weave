import { useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import type { SpaceInfo, StreamInfo } from '@weave/node/client';
import { Icon } from './icons.tsx';
import { api, bridge, bump, shortDid, useApi } from './lib.ts';
import { attempt, AsyncButton, Modal } from './ui.tsx';
import { Page } from './views.tsx';
import { useTexts } from './texts.tsx';

/*
 * Live streams in a group or project (packages/node/src/streams.ts): start one
 * (a camera, or a test picture), watch one in a frame of its own page on this
 * computer, end yours. The picture goes from member to member; nobody else
 * finds it. Members join in with their own camera: their parts show next to
 * the stream's picture, as one stage.
 */

/** A group's Live: its streams, and starting one. */
export function GroupLiveView({ space }: { space: SpaceInfo }) {
  const { t } = useTexts();
  const [starting, setStarting] = useState(false);
  return (
    <Page
      title={<><Icon name="megaphone" /> {t('nav.live')} · g/{space.name}</>}
      actions={
        <button onClick={() => setStarting(true)}>
          <Icon name="plus" /> {t('stream.start.button')}
        </button>
      }
    >
      <StreamList space={space} empty />
      {starting && <StartStreamDialog space={space} onClose={() => setStarting(false)} />}
    </Page>
  );
}

/** A project's streams, inside its Live (next to its websites). */
export function StreamsSection({ space }: { space: SpaceInfo }) {
  const { t } = useTexts();
  const [starting, setStarting] = useState(false);
  return (
    <section className="streams">
      <h3>
        <Icon name="megaphone" /> {t('stream.section')}{' '}
        <button onClick={() => setStarting(true)}>
          <Icon name="plus" /> {t('stream.start.button')}
        </button>
      </h3>
      <StreamList space={space} />
      {starting && <StartStreamDialog space={space} onClose={() => setStarting(false)} />}
    </section>
  );
}

function StreamList({ space, empty = false }: { space: SpaceInfo; empty?: boolean }) {
  const { t } = useTexts();
  const { data: streams } = useApi(() => api<StreamInfo[]>('streams', space.id).catch(() => [] as StreamInfo[]), [space.id]);
  const stages = (streams ?? []).filter((s) => !s.stage);
  return (
    <>
      {empty && streams && !stages.length && <p className="empty">{t('stream.none', { space: space.name })}</p>}
      {stages.map((s) => (
        <StreamCard key={s.id} stream={s} parts={partsOf(streams ?? [], s.id)} space={space} />
      ))}
      <p className="small muted">{t('stream.how', { space: space.name })}</p>
    </>
  );
}

/** Under a chat message that started a stream: the stream itself, to watch right there, or that it's over. */
export function ChatStreamCard({ space, id }: { space: Pick<SpaceInfo, 'id'>; id: string }) {
  const { t } = useTexts();
  const { data: streams } = useApi(() => api<StreamInfo[]>('streams', space.id).catch(() => [] as StreamInfo[]), [space.id, id]);
  if (!streams) return null;
  const stream = streams.find((s) => s.id === id);
  return stream?.open ? <StreamCard stream={stream} parts={partsOf(streams, stream.id)} space={space} /> : <p className="small muted">{t('stream.ended')}</p>;
}

/** The guests' parts of a stream that are on. */
const partsOf = (streams: StreamInfo[], stage: string): StreamInfo[] => streams.filter((p) => p.stage === stage && p.open);

/** The pictures of a stage this computer has: its own (as the others see it) and those it watches. */
function StageTiles({ all }: { all: StreamInfo[] }) {
  const { t } = useTexts();
  const tiles = all.flatMap((p) => {
    const who = p.mine ? t('stream.stage.you') : (p.host.name ?? shortDid(p.host.did));
    if (p.hosting && p.preview) return [{ id: p.id, who, src: `${p.preview}?embed&self` }];
    if (p.watching) return [{ id: p.id, who, src: `${p.watching.url}?embed&on=${encodeURIComponent(t('stream.sound.on'))}` }];
    return [];
  });
  if (!tiles.length) return null;
  if (all.length === 1) return <iframe className="stream-player" src={tiles[0]!.src} title={all[0]!.name} allow="autoplay" />;
  return (
    <div className="stream-stage">
      {tiles.map((x) => (
        <figure key={x.id}>
          <iframe className="stream-player" src={x.src} title={x.who} allow="autoplay" />
          <figcaption>{x.who}</figcaption>
        </figure>
      ))}
    </div>
  );
}

function StreamCard({ stream, parts, space }: { stream: StreamInfo; parts: StreamInfo[]; space: Pick<SpaceInfo, 'id'> }) {
  const { t } = useTexts();
  const [joining, setJoining] = useState(false);
  const host = stream.host.name ?? shortDid(stream.host.did);
  const all = [stream, ...parts];
  // Your own part of it, if you are on its stage.
  const mine = parts.find((p) => p.mine);
  const onStage = parts.length ? t('stream.stage', { names: all.map((p) => (p.mine ? t('stream.stage.you') : (p.host.name ?? shortDid(p.host.did)))).join(', ') }) : '';
  const join = !bridge.web && !stream.mine && !mine && <button onClick={() => setJoining(true)}>🎥 {t('stream.join')}</button>;
  const offStage = mine && <AsyncButton onClick={() => attempt(() => api('stopStream', mine.id).then(bump))}>{t('stream.stage.leave')}</AsyncButton>;
  let main;
  if (stream.hosting)
    main = (
      <>
        <StageTiles all={all} />
        <span>{t('stream.mine', { n: stream.audience?.watching ?? 0 })}</span>{' '}
        <AsyncButton onClick={() => attempt(() => api('stopStream', stream.id).then(bump))}>{t('stream.stop')}</AsyncButton>
      </>
    );
  else if (stream.mine)
    main = (
      <>
        <span className="small muted">{t('stream.mine.elsewhere')}</span>{' '}
        <AsyncButton onClick={() => attempt(() => api('stopStream', stream.id).then(bump))}>{t('stream.stop')}</AsyncButton>
      </>
    );
  else if (stream.watching || mine)
    main = (
      <>
        <StageTiles all={all} />
        {stream.watching && <span className="small muted">{t('stream.depth', { depth: stream.watching.depth, name: host, feeding: stream.watching.feeding })}</span>}{' '}
        {join}
        {offStage}
        {!mine && <AsyncButton onClick={() => attempt(() => api('leaveStream', stream.id).then(bump))}>{t('stream.leave')}</AsyncButton>}
      </>
    );
  else if (bridge.web) main = <span className="small muted">{t('stream.web')}</span>;
  else
    main = (
      <>
        <AsyncButton className="default play" onClick={() => attempt(() => api('watchStream', stream.id).then(bump))}>
          ▶ {t('stream.watch')}
        </AsyncButton>{' '}
        {join}
      </>
    );
  return (
    <article className="room window stream">
      <div className="title-bar">
        <div className="title-bar-text">{stream.name}</div>
      </div>
      <div className="window-body">
        <div className="room-head">
          <span className="live-dot" /> {t('stream.by', { name: host })}
          {onStage && <span className="small muted"> · {onStage}</span>}
        </div>
        <div className="room-main">{main}</div>
      </div>
      {/* Out of the chat's scrolling, as starting one from a chat is. */}
      {joining && createPortal(<StartStreamDialog space={{ id: space.id, name: '' }} stage={stream} onClose={() => setJoining(false)} />, document.body)}
    </article>
  );
}

/** Start a stream in a space; from a chat, its card goes into that channel. With a stage: join that stream with your own camera. */
export function StartStreamDialog({ space, channel, stage, onClose }: { space: Pick<SpaceInfo, 'id' | 'name'>; channel?: string; stage?: StreamInfo; onClose(): void }) {
  const { t } = useTexts();
  const [name, setName] = useState('');
  // The cameras here; the first is picked, a test picture is the other choice ('' below).
  const { data: cameras } = useApi(() => api<string[]>('cameras').catch(() => [] as string[]), []);
  const [camera, setCamera] = useState<string>();
  const chosen = camera ?? cameras?.[0] ?? '';
  // Sound: the camera's own microphone if it has one, else the first; or none.
  const { data: microphones } = useApi(() => api<string[]>('microphones').catch(() => [] as string[]), []);
  const [microphone, setMicrophone] = useState<string>();
  const ownMic = (microphones ?? []).find((m) => chosen && m.includes(chosen.trim())) ?? microphones?.[0];
  const mic = microphone ?? ownMic ?? '';
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const source = chosen ? { camera: chosen, ...(mic ? { microphone: mic } : {}) } : {};
    const started = stage
      ? await attempt(() => api<StreamInfo>('joinStream', { stream: stage.id, ...source }), t('stream.joined'))
      : await attempt(() => api<StreamInfo>('startStream', { space: space.id, name: name.trim() || t('stream.start.name.placeholder'), ...source, ...(channel ? { channel } : {}) }), t('stream.started', { space: space.name }));
    setBusy(false);
    if (started) {
      bump();
      onClose();
    }
  };
  return (
    <Modal
      title={stage ? t('stream.join.title') : t('stream.start.title')}
      subtitle={stage ? t('stream.join.how', { name: stage.host.name ?? shortDid(stage.host.did) }) : t('stream.how', { space: space.name })}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)} className="stack">
        {!stage && (
          <label>
            {t('stream.start.name')}
            <input autoFocus value={name} placeholder={t('stream.start.name.placeholder')} onChange={(e) => setName(e.target.value)} maxLength={80} />
          </label>
        )}
        <label>
          {t('stream.start.camera')}
          <select value={chosen} onChange={(e) => setCamera(e.target.value)} disabled={!cameras}>
            {(cameras ?? []).map((c) => (
              <option key={c} value={c}>
                {c.trim()}
              </option>
            ))}
            <option value="">{t('stream.start.test')}</option>
          </select>
          {cameras && !cameras.length && <span className="small muted">{t('stream.start.camera.hint')}</span>}
        </label>
        {chosen && (
          <label>
            {t('stream.start.microphone')}
            <select value={mic} onChange={(e) => setMicrophone(e.target.value)} disabled={!microphones}>
              {(microphones ?? []).map((m) => (
                <option key={m} value={m}>
                  {m.trim()}
                </option>
              ))}
              <option value="">{t('stream.start.no.sound')}</option>
            </select>
          </label>
        )}
        <div className="actions">
          <button type="submit" className="default" disabled={busy}>
            {stage ? t('stream.join.go') : t('stream.start.go')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
