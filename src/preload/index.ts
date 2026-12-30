import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { IpcChannel } from '@shared/ipc.js';
import type { Ns3hApi } from '@shared/api.js';
import type { SerialConfig } from '@shared/config.js';
import type { TransferEvent } from '@shared/transfer.js';
import type {
  AuthPromptRequest,
  HostKeyPromptRequest,
  OpenSessionResult,
  SessionDataEvent,
  SessionLogEvent,
  SessionLoggingResult,
  SessionNoticeEvent,
  SerialPortInfo,
  SessionStatusEvent,
  SshTargetInput,
  TelnetTargetInput,
} from '@shared/types.js';

type Unsubscribe = () => void;

function subscribe<T>(channel: string, handler: (payload: T) => void): Unsubscribe {
  const listener = (_event: IpcRendererEvent, payload: T) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

/**
 * Coalesces identical in-flight calls onto one round trip.
 *
 * Opening the transfer pane asks for the device's home directory from an effect that
 * React runs twice under StrictMode, and a session-switch can overlap the previous
 * lookup. Each duplicate opened its own SFTP channel and, on a device with no SFTP
 * subsystem, logged its own refusal — the same failure printed twice.
 */
function coalesce<A extends unknown[], R>(
  key: (...args: A) => string,
  call: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  const inFlight = new Map<string, Promise<R>>();
  return (...args: A) => {
    const id = key(...args);
    const existing = inFlight.get(id);
    if (existing) return existing;
    const pending = call(...args).finally(() => inFlight.delete(id));
    inFlight.set(id, pending);
    return pending;
  };
}

const remoteHome = coalesce(
  (sessionId: string) => sessionId,
  (sessionId: string) =>
    ipcRenderer.invoke(IpcChannel.transferRemoteHome, sessionId) as Promise<string>,
);

const api: Ns3hApi = {
  platform: () =>
    ipcRenderer.invoke(IpcChannel.platformInfo) as Promise<{ platform: string; version: string }>,

  config: {
    load: () => ipcRenderer.invoke(IpcChannel.configLoad),
    saveHost: (host, secrets) => ipcRenderer.invoke(IpcChannel.configSaveHost, host, secrets),
    deleteHost: (hostId) => ipcRenderer.invoke(IpcChannel.configDeleteHost, hostId),
    saveFolder: (folder) => ipcRenderer.invoke(IpcChannel.configSaveFolder, folder),
    deleteFolder: (folderId) => ipcRenderer.invoke(IpcChannel.configDeleteFolder, folderId),
    saveCredential: (credential, secrets) =>
      ipcRenderer.invoke(IpcChannel.configSaveCredential, credential, secrets),
    deleteCredential: (credentialId) =>
      ipcRenderer.invoke(IpcChannel.configDeleteCredential, credentialId),
    saveSettings: (patch) => ipcRenderer.invoke(IpcChannel.configSaveSettings, patch),
    chooseLogDirectory: () => ipcRenderer.invoke(IpcChannel.configChooseLogDirectory),
    revealSecret: (ownerId: string, kind: 'password' | 'passphrase') =>
      ipcRenderer.invoke(IpcChannel.configRevealSecret, ownerId, kind) as Promise<string | null>,
  },

  shell: {
    reveal: (path: string) => ipcRenderer.invoke(IpcChannel.revealPath, path) as Promise<void>,
  },

  clipboard: {
    read: () => ipcRenderer.invoke(IpcChannel.clipboardRead) as Promise<string>,
    write: (text: string) => ipcRenderer.invoke(IpcChannel.clipboardWrite, text) as Promise<void>,
  },

  logs: {
    folders: () => ipcRenderer.invoke(IpcChannel.logsListFolders),
    sessions: (folder: string) => ipcRenderer.invoke(IpcChannel.logsListSessions, folder),
    open: (path: string) => ipcRenderer.invoke(IpcChannel.logsOpen, path),
    lines: (path: string, start: number, count: number) =>
      ipcRenderer.invoke(IpcChannel.logsLines, path, start, count),
    search: (path: string, query: string) =>
      ipcRenderer.invoke(IpcChannel.logsSearch, path, query),
    close: (path: string) => ipcRenderer.invoke(IpcChannel.logsClose, path),
    deleteSession: (folder: string, name: string) =>
      ipcRenderer.invoke(IpcChannel.logsDeleteSession, folder, name) as Promise<void>,
    deleteFolder: (folder: string) =>
      ipcRenderer.invoke(IpcChannel.logsDeleteFolder, folder) as Promise<void>,
  },

  serial: {
    list: () => ipcRenderer.invoke(IpcChannel.serialList) as Promise<SerialPortInfo[]>,
  },

  lock: {
    status: () => ipcRenderer.invoke(IpcChannel.lockStatus),
    unlock: (password: string) => ipcRenderer.invoke(IpcChannel.lockUnlock, password),
    set: (password: string | null, current: string | null) =>
      ipcRenderer.invoke(IpcChannel.lockSet, password, current),
    reset: () => ipcRenderer.invoke(IpcChannel.lockReset),
  },

  transfer: {
    remoteHome,
    remoteList: (sessionId: string, path: string) =>
      ipcRenderer.invoke(IpcChannel.transferRemoteList, sessionId, path),
    localList: (path: string) => ipcRenderer.invoke(IpcChannel.transferLocalList, path),
    localRename: (path: string, name: string) =>
      ipcRenderer.invoke(IpcChannel.transferLocalRename, path, name),
    localDelete: (path: string) => ipcRenderer.invoke(IpcChannel.transferLocalDelete, path),
    localMkdir: (parent: string, name: string) =>
      ipcRenderer.invoke(IpcChannel.transferLocalMkdir, parent, name),
    localMeasure: (path: string) => ipcRenderer.invoke(IpcChannel.transferLocalMeasure, path),
    remoteMeasure: (connectionId: string, path: string, directory: boolean) =>
      ipcRenderer.invoke(IpcChannel.transferRemoteMeasure, connectionId, path, directory),
    cancelMeasure: () => ipcRenderer.invoke(IpcChannel.transferMeasureCancel),
    localOpen: (path: string) => ipcRenderer.invoke(IpcChannel.transferLocalOpen, path),
    download: (sessionId: string, remotePath: string, localDirectory: string) =>
      ipcRenderer.invoke(IpcChannel.transferDownload, sessionId, remotePath, localDirectory),
    upload: (sessionId: string, localPath: string, remoteDirectory: string) =>
      ipcRenderer.invoke(IpcChannel.transferUpload, sessionId, localPath, remoteDirectory),
    chooseDirectory: () => ipcRenderer.invoke(IpcChannel.transferChooseDirectory),
    capabilities: (connectionId: string) =>
      ipcRenderer.invoke(IpcChannel.transferRemoteCapabilities, connectionId),
    rename: (connectionId: string, path: string, name: string) =>
      ipcRenderer.invoke(IpcChannel.transferRemoteRename, connectionId, path, name),
    remove: (connectionId: string, path: string, directory: boolean) =>
      ipcRenderer.invoke(IpcChannel.transferRemoteDelete, connectionId, path, directory),
    chmod: (connectionId: string, path: string, mode: string) =>
      ipcRenderer.invoke(IpcChannel.transferRemoteChmod, connectionId, path, mode),
    mkdir: (connectionId: string, parent: string, name: string) =>
      ipcRenderer.invoke(IpcChannel.transferRemoteMkdir, connectionId, parent, name),
    /**
     * The filesystem path behind a dropped `File`.
     *
     * Electron 32 removed `File.path`, and a sandboxed renderer cannot reach `webUtils`
     * itself — so the lookup happens here, in the preload, which is the only place it is
     * available. Nothing is read: this hands back a path, and the upload that follows
     * goes through the same main-process code any other upload does.
     */
    pathForFile: (file: File) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        // A drop that is not a real file — text, a URL, a browser-generated blob — has
        // no path on disk, and the pane says so rather than failing obscurely.
        return '';
      }
    },
    connect: (target) => ipcRenderer.invoke(IpcChannel.transferConnect, target),
    connections: () => ipcRenderer.invoke(IpcChannel.transferConnections),
    disconnect: (connectionId: string) =>
      ipcRenderer.invoke(IpcChannel.transferDisconnect, connectionId),
    onProgress: (handler: (event: TransferEvent) => void) =>
      subscribe<TransferEvent>(IpcChannel.transferProgress, handler),
  },

  backup: {
    exportConfig: () => ipcRenderer.invoke(IpcChannel.exportConfig),
    exportBundle: (passphrase: string) =>
      ipcRenderer.invoke(IpcChannel.exportBundle, passphrase),
    choose: () => ipcRenderer.invoke(IpcChannel.importPreview),
    preview: (path: string, passphrase: string) =>
      ipcRenderer.invoke(IpcChannel.importPreview, path, passphrase),
    apply: (request) => ipcRenderer.invoke(IpcChannel.importApply, request),
  },

  session: {
    openHost: (hostId: string) =>
      ipcRenderer.invoke(IpcChannel.sessionOpenHost, hostId) as Promise<OpenSessionResult>,
    openSsh: (target: SshTargetInput) =>
      ipcRenderer.invoke(IpcChannel.sessionOpenSsh, target) as Promise<OpenSessionResult>,
    openTelnet: (target: TelnetTargetInput) =>
      ipcRenderer.invoke(IpcChannel.sessionOpenTelnet, target) as Promise<OpenSessionResult>,
    openSerial: (name: string, config: SerialConfig) =>
      ipcRenderer.invoke(IpcChannel.sessionOpenSerial, name, config) as Promise<OpenSessionResult>,
    openLocal: () => ipcRenderer.invoke(IpcChannel.sessionOpenLocal) as Promise<OpenSessionResult>,
    reconnect: (sessionId: string) =>
      ipcRenderer.invoke(IpcChannel.sessionReconnect, sessionId) as Promise<void>,
    sendBreak: (sessionId: string) =>
      ipcRenderer.invoke(IpcChannel.sessionSendBreak, sessionId) as Promise<void>,
    setLogging: (sessionId: string, logging: boolean) =>
      ipcRenderer.invoke(
        IpcChannel.sessionSetLogging,
        sessionId,
        logging,
      ) as Promise<SessionLoggingResult>,
    write: (sessionId: string, data: string) =>
      ipcRenderer.invoke(IpcChannel.sessionWrite, sessionId, data) as Promise<void>,
    resize: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.invoke(IpcChannel.sessionResize, sessionId, cols, rows) as Promise<void>,
    close: (sessionId: string) =>
      ipcRenderer.invoke(IpcChannel.sessionClose, sessionId) as Promise<void>,

    onData: (handler: (event: SessionDataEvent) => void) =>
      subscribe<SessionDataEvent>(IpcChannel.sessionData, handler),
    onStatus: (handler: (event: SessionStatusEvent) => void) =>
      subscribe<SessionStatusEvent>(IpcChannel.sessionStatus, handler),
    onNotice: (handler: (event: SessionNoticeEvent) => void) =>
      subscribe<SessionNoticeEvent>(IpcChannel.sessionNotice, handler),
    onLog: (handler: (event: SessionLogEvent) => void) =>
      subscribe<SessionLogEvent>(IpcChannel.sessionLog, handler),
  },

  hostKey: {
    onPrompt: (handler: (request: HostKeyPromptRequest) => void) =>
      subscribe<HostKeyPromptRequest>(IpcChannel.hostKeyPrompt, handler),
    respond: (promptId: string, accepted: boolean) =>
      ipcRenderer.invoke(IpcChannel.hostKeyRespond, promptId, accepted) as Promise<void>,
  },

  auth: {
    onPrompt: (handler: (request: AuthPromptRequest) => void) =>
      subscribe<AuthPromptRequest>(IpcChannel.authPrompt, handler),
    respond: (promptId: string, responses: string[] | null) =>
      ipcRenderer.invoke(IpcChannel.authRespond, promptId, responses) as Promise<void>,
  },

  window: {
    minimize: () => ipcRenderer.invoke(IpcChannel.windowMinimize) as Promise<void>,
    toggleMaximize: () => ipcRenderer.invoke(IpcChannel.windowToggleMaximize) as Promise<void>,
    close: () => ipcRenderer.invoke(IpcChannel.windowClose) as Promise<void>,
  },
};

contextBridge.exposeInMainWorld('ns3h', api);
