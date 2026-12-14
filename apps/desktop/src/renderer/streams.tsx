import { useState, type FormEvent } from 'react';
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
 * finds it.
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
  return (
    <>
      {empty && streams && !streams.length && <p className="empty">{t('stream.none', { space: space.name })}</p>}
      {(streams ?? []).map((s) => (
        <StreamCard key={s.id} stream={s} />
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
  return stream?.open ? <StreamCard stream={stream} /> : <p className="small muted">{t('stream.ended')}</p>;
}

function StreamCard({ stream }: { stream: StreamInfo }) {
  const { t } = useTexts();
  const host = stream.host.name ?? shortDid(stream.host.did);
  let main;
  if (stream.hosting)
    main = (
      <>
        {stream.preview && <iframe className="stream-player" src={`${stream.preview}?embed&self`} title={stream.name} />}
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
  else if (stream.watching)
    main = (
      <>
        <iframe className="stream-player" src={`${stream.watching.url}?embed&on=${encodeURIComponent(t('stream.sound.on'))}`} title={stream.name} allow="autoplay" />
        <span className="small muted">{t('stream.depth', { depth: stream.watching.depth, name: host, feeding: stream.watching.feeding })}</span>{' '}
        <AsyncButton onClick={() => attempt(() => api('leaveStream', stream.id).then(bump))}>{t('stream.leave')}</AsyncButton>
      </>
    );
  else if (bridge.web) main = <span className="small muted">{t('stream.web')}</span>;
  else
    main = (
      <AsyncButton className="default play" onClick={() => attempt(() => api('watchStream', stream.id).then(bump))}>
        ▶ {t('stream.watch')}
      </AsyncButton>
    );
  return (
    <article className="room window stream">
      <div className="title-bar">
        <div className="title-bar-text">{stream.name}</div>
      </div>
      <div className="window-body">
        <div className="room-head">
          <span className="live-dot" /> {t('stream.by', { name: host })}
        </div>
        <div className="room-main">{main}</div>
      </div>
    </article>
  );
}

/** Start a stream in a space; from a chat, its card goes into that channel. */
export function StartStreamDialog({ space, channel, onClose }: { space: Pick<SpaceInfo, 'id' | 'name'>; channel?: string; onClose(): void }) {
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
    const started = await attempt(() => api<StreamInfo>('startStream', { space: space.id, name: name.trim() || t('stream.start.name.placeholder'), ...(chosen ? { camera: chosen, ...(mic ? { microphone: mic } : {}) } : {}), ...(channel ? { channel } : {}) }), t('stream.started', { space: space.name }));
    setBusy(false);
    if (started) {
      bump();
      onClose();
    }
  };
  return (
    <Modal title={t('stream.start.title')} subtitle={t('stream.how', { space: space.name })} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} className="stack">
        <label>
          {t('stream.start.name')}
          <input autoFocus value={name} placeholder={t('stream.start.name.placeholder')} onChange={(e) => setName(e.target.value)} maxLength={80} />
        </label>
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
            {t('stream.start.go')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
