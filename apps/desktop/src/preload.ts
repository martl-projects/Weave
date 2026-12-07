import { contextBridge, ipcRenderer } from 'electron';
import type { FeedItem } from '@weave/node/client';

/** The only bridge between the sandboxed renderer and the main process. */
contextBridge.exposeInMainWorld('weave', {
  state: () => ipcRenderer.invoke('weave:state'),
  reconnect: (restart: boolean) => ipcRenderer.invoke('weave:reconnect', restart),
  init: (name: string) => ipcRenderer.invoke('weave:init', name),
  restore: (words: string, backup?: string) => ipcRenderer.invoke('weave:restore', words, backup),
  enroll: (link: string) => ipcRenderer.invoke('weave:enroll', link),
  openApp: (url: string, title: string) => ipcRenderer.invoke('weave:open-app', url, title),
  pickFolder: (title: string) => ipcRenderer.invoke('weave:pick-folder', title),
  pickFile: (title: string) => ipcRenderer.invoke('weave:pick-file', title),
  reveal: (path: string) => ipcRenderer.invoke('weave:reveal', path),
  show: () => ipcRenderer.invoke('weave:show'),
  summon: (askedBy?: string) => ipcRenderer.invoke('weave:summon', askedBy),
  mentions: (action: 'show' | 'hide') => ipcRenderer.invoke('weave:mentions', action),
  overlay: (on?: boolean) => ipcRenderer.invoke('weave:overlay', on),
  route: (hash: string) => ipcRenderer.invoke('weave:route', hash),
  workOn: (post: string, choice?: unknown) => ipcRenderer.invoke('weave:work-on', post, choice),
  newSession: (input: unknown) => ipcRenderer.invoke('weave:new-session', input),
  connectAgent: (input: unknown) => ipcRenderer.invoke('weave:connect-agent', input),
  showSession: (host: string) => ipcRenderer.invoke('weave:show-session', host),
  pick: (text: string) => ipcRenderer.invoke('weave:pick', text),
  closePicker: () => ipcRenderer.invoke('weave:picker'),
  fitPicker: (height: number) => ipcRenderer.invoke('weave:picker-fit', height),
  onPickerDone: (listener: (delivered: 'pasted' | 'clipboard') => void) => {
    ipcRenderer.on('weave:picker-done', (_event, delivered: 'pasted' | 'clipboard') => listener(delivered));
  },
  onPickerOpen: (listener: (tab: string) => void) => {
    ipcRenderer.on('weave:picker-open', (_event, tab: string) => listener(tab));
  },
  onPanelSession: (listener: (session: string) => void) => {
    ipcRenderer.on('weave:panel-session', (_event, session: string) => listener(session));
  },
  onRoute: (listener: (hash: string) => void) => {
    ipcRenderer.on('weave:route', (_event, hash: string) => listener(hash));
  },
  platform: process.platform,
  windowControl: (action: string) => ipcRenderer.invoke('weave:window', action),
  onWindowState: (listener: (state: { maximized: boolean; focused: boolean }) => void) => {
    ipcRenderer.on('weave:window-state', (_event, state) => listener(state));
  },
  attention: () => ipcRenderer.invoke('weave:attention'),
  language: (setting: string) => ipcRenderer.invoke('weave:language', setting),
  // New versions (src/update.ts): where one stands, what to do about it, and the setting.
  update: {
    state: () => ipcRenderer.invoke('weave:update'),
    action: (action: string) => ipcRenderer.invoke('weave:update-action', action),
    setAuto: (on: boolean) => ipcRenderer.invoke('weave:update-auto', on),
    onChange: (listener: (view: unknown) => void) => {
      ipcRenderer.on('weave:update', (_event, view: unknown) => listener(view));
    },
  },
  lensBase: (release: string) => `weave-lens://lens/${encodeURIComponent(release)}/`,
  // Answers {result} or {error, name?, values?} (main.ts): bridge.ts throws the error, with its name for the reader's language.
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('weave:call', method, args),
  onEvent: (listener: (item: FeedItem) => void) => {
    ipcRenderer.on('weave:event', (_event, item: FeedItem) => listener(item));
  },
  onLink: (listener: (link: string) => void) => {
    ipcRenderer.on('weave:link', (_event, link: string) => listener(link));
  },
});
