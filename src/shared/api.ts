import type {
  ConfigSnapshot,
  Credential,
  Folder,
  Host,
  Settings,
} from './config.js';
import type { SerialConfig } from './config.js';
import type { LogDocument, LogFileInfo, LogFolderInfo, LogMatch } from './logs.js';
import type {
  ImportPreview,
  ImportRequest,
  FileConnection,
  FileTargetInput,
  LocalEntry,
  RemoteCapabilities,
  RemoteEntry,
  SizeReport,
  TransferEvent,
} from './transfer.js';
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
} from './types.js';

export type Unsubscribe = () => void;

/**
 * The whole surface the renderer can reach. Declared here rather than inferred from
 * the preload so the renderer never pulls in Electron's type graph.
 */
/** Omitted fields mean "unchanged"; an empty string clears the stored secret. */
export interface CredentialSecrets {
  password?: string;
  passphrase?: string;
}

export interface Ns3hApi {
  platform(): Promise<{ platform: string; version: string }>;

  config: {
    load(): Promise<ConfigSnapshot>;
    saveHost(host: Host, secrets?: CredentialSecrets): Promise<ConfigSnapshot>;
    deleteHost(hostId: string): Promise<ConfigSnapshot>;
    saveFolder(folder: Folder): Promise<ConfigSnapshot>;
    deleteFolder(folderId: string): Promise<ConfigSnapshot>;
    saveCredential(
      credential: Credential,
      secrets?: CredentialSecrets,
    ): Promise<ConfigSnapshot>;
    deleteCredential(credentialId: string): Promise<ConfigSnapshot>;
    saveSettings(patch: Partial<Settings>): Promise<ConfigSnapshot>;
    /** Opens a native directory picker and stores the choice. Null if cancelled. */
    chooseLogDirectory(): Promise<ConfigSnapshot | null>;
    /**
     * One stored secret, read back on demand so the user can check it. Null when there is
     * none, when the owner is not one this install knows, or when there is no keychain.
     */
    revealSecret(ownerId: string, kind: 'password' | 'passphrase'): Promise<string | null>;
  };

  shell: {
    /** Shows a file in the OS file manager. */
    reveal(path: string): Promise<void>;
  };

  clipboard: {
    read(): Promise<string>;
    write(text: string): Promise<void>;
  };

  logs: {
    folders(): Promise<LogFolderInfo[]>;
    sessions(folder: string): Promise<LogFileInfo[]>;
    /** Opens a session log for reading; the file is split into lines in main. */
    open(path: string): Promise<LogDocument>;
    lines(path: string, start: number, count: number): Promise<string[]>;
    search(path: string, query: string): Promise<LogMatch[]>;
    close(path: string): Promise<void>;
    /** Removes one session log. Both parts are folder-relative, never a free path. */
    deleteSession(folder: string, name: string): Promise<void>;
    /** Removes a device folder and every session in it. */
    deleteFolder(folder: string): Promise<void>;
  };

  serial: {
    /** Re-enumerated on every call — adapters get plugged in mid-session. */
    list(): Promise<SerialPortInfo[]>;
  };

  /** The launch password (§ phase 15). Off unless the user turns it on. */
  lock: {
    status(): Promise<{ enabled: boolean; locked: boolean; theme: string }>;
    /** True when the password matched and the app is now unlocked. */
    unlock(password: string): Promise<boolean>;
    /**
     * Sets, changes, or removes the launch password. Changing or removing one needs the
     * current password; `null` removes it.
     */
    set(password: string | null, current: string | null): Promise<{ ok: boolean; reason?: string }>;
    /** Forgets every credential and secret, keeps the hosts, and unlocks. */
    reset(): Promise<ConfigSnapshot>;
  };

  transfer: {
    /**
     * A connection id: either an open SSH session, whose SFTP channel is reused, or a
     * standalone connection from `connect` below. Every call here takes both.
     */
    remoteHome(connectionId: string): Promise<string>;
    remoteList(connectionId: string, path: string): Promise<RemoteEntry[]>;
    localList(path: string): Promise<{ path: string; entries: LocalEntry[] }>;
    /** `name` is a name, not a path: the entry keeps the directory it is in. */
    localRename(path: string, name: string): Promise<void>;
    /** Moves the file or folder to the system's Trash / Recycle Bin. */
    localDelete(path: string): Promise<void>;
    localMkdir(parent: string, name: string): Promise<void>;
    /** One count runs at a time per window; starting another stops the last. */
    localMeasure(path: string): Promise<SizeReport>;
    remoteMeasure(connectionId: string, path: string, directory: boolean): Promise<SizeReport>;
    cancelMeasure(): Promise<void>;
    /** Opens a local file with its default application. */
    localOpen(path: string): Promise<void>;
    download(connectionId: string, remotePath: string, localDirectory: string): Promise<string>;
    upload(connectionId: string, localPath: string, remoteDirectory: string): Promise<string>;
    chooseDirectory(): Promise<string | null>;

    /**
     * Which of the operations below this connection can actually carry. The pane asks
     * once per connection and offers only what comes back, rather than showing a menu
     * item that fails when it is clicked.
     */
    capabilities(connectionId: string): Promise<RemoteCapabilities>;
    /** `name` is a name, not a path: the entry keeps the directory it is in. */
    rename(connectionId: string, path: string, name: string): Promise<void>;
    /** A directory has to be empty; nothing here deletes a tree. */
    remove(connectionId: string, path: string, directory: boolean): Promise<void>;
    /** Permissions as typed — three or four octal digits, as in `644` or `0755`. */
    chmod(connectionId: string, path: string, mode: string): Promise<void>;
    mkdir(connectionId: string, parent: string, name: string): Promise<void>;
    onProgress(handler: (event: TransferEvent) => void): Unsubscribe;

    /**
     * The filesystem path behind a `File` from a drop. Empty when the drop carried no
     * real file — `File.path` is gone as of Electron 32, and only the preload can ask.
     */
    pathForFile(file: File): string;

    /** SFTP or SMB without a terminal session behind it (§ phase 12). */
    connect(target: FileTargetInput): Promise<FileConnection>;
    connections(): Promise<FileConnection[]>;
    disconnect(connectionId: string): Promise<void>;
  };

  backup: {
    /** Config only: no credentials, no secrets. Returns the path, or null if cancelled. */
    exportConfig(): Promise<string | null>;
    /** Everything, encrypted under a passphrase. */
    exportBundle(passphrase: string): Promise<string | null>;
    /** Opens a file picker and reports what importing it would do. */
    choose(): Promise<{ path: string; preview: ImportPreview } | null>;
    /** Re-reads a chosen backup once its passphrase is known. */
    preview(path: string, passphrase: string): Promise<ImportPreview>;
    apply(request: ImportRequest): Promise<ConfigSnapshot>;
  };

  session: {
    /** Connect to a saved host, resolving its credential and secret in main. */
    openHost(hostId: string): Promise<OpenSessionResult>;
    openSsh(target: SshTargetInput): Promise<OpenSessionResult>;
    openTelnet(target: TelnetTargetInput): Promise<OpenSessionResult>;
    openSerial(name: string, config: SerialConfig): Promise<OpenSessionResult>;
    /** A shell on this computer ($SHELL, or PowerShell on Windows). */
    openLocal(): Promise<OpenSessionResult>;
    /**
     * Dials the same target again on the same session id, so the tab, its terminal, and
     * its place in the dock survive. A session still up is dropped first.
     */
    reconnect(sessionId: string): Promise<void>;
    /** Serial only: assert break for 250 ms (Cisco password recovery). */
    sendBreak(sessionId: string): Promise<void>;
    /**
     * Starts or stops logging for this session alone; the host's own setting is left
     * untouched. Turning it back on opens a fresh file rather than reopening the last.
     */
    setLogging(sessionId: string, logging: boolean): Promise<SessionLoggingResult>;
    write(sessionId: string, data: string): Promise<void>;
    resize(sessionId: string, cols: number, rows: number): Promise<void>;
    close(sessionId: string): Promise<void>;
    onData(handler: (event: SessionDataEvent) => void): Unsubscribe;
    onStatus(handler: (event: SessionStatusEvent) => void): Unsubscribe;
    onNotice(handler: (event: SessionNoticeEvent) => void): Unsubscribe;
    onLog(handler: (event: SessionLogEvent) => void): Unsubscribe;
  };

  hostKey: {
    onPrompt(handler: (request: HostKeyPromptRequest) => void): Unsubscribe;
    respond(promptId: string, accepted: boolean): Promise<void>;
  };

  auth: {
    onPrompt(handler: (request: AuthPromptRequest) => void): Unsubscribe;
    respond(promptId: string, responses: string[] | null): Promise<void>;
  };

  window: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
  };
}
