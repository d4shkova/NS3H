import { randomBytes } from 'node:crypto';
import type { WebContents } from 'electron';
import type {
  AuthPromptRequest,
  HostKeyPromptRequest,
  NoticeLevel,
  SessionInfo,
  SessionLoggingResult,
  SshTarget,
} from '@shared/types.js';
import { IpcChannel } from '@shared/ipc.js';
import { SshConnection } from '../ssh/connection.js';
import { TelnetConnection, type TelnetTarget } from '../telnet/connection.js';
import { SerialConnection } from '../serial/connection.js';
import { LocalConnection } from '../local/connection.js';
import type { SerialConfig } from '@shared/config.js';
import type { HostKeyIdentity } from '../ssh/fingerprint.js';
import { KnownHostsStore, verifyHostKey } from '../store/knownHosts.js';
import type { LogService, SessionLogRequest } from '../logging/index.js';
import { SftpSession } from '../ssh/sftp.js';
import { guardTransfers, type FileTransport } from '../files/transport.js';
import { ScpTransport } from '../files/scp.js';
import type { SessionTransferMode } from '@shared/transfer.js';
import type { SessionLogWriter } from '../logging/writer.js';

/** How long output is gathered before it is sent on; see `emitData`. */
const DATA_BATCH_MS = 4;

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

/** What every protocol has to provide the manager. */
interface Transport {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
  sendBreak?(): Promise<void>;
}

interface Session {
  info: SessionInfo;
  connection: Transport;
  /**
   * Identifies this connection attempt. A reconnect reuses the session id, so the
   * connection being replaced would otherwise keep writing to the new one's log and
   * overwriting its status as it tears down; every callback checks this first.
   */
  token: object;
  /** Opened on demand for file transfer; SSH sessions only. Held as the in-flight
   * promise so concurrent requests share one channel. */
  sftp?: Promise<SftpSession>;
  /** Null until the log opens, or for good when logging is off. */
  log: SessionLogWriter | null;
  /**
   * Output that arrived while the log file was still being opened. Small and
   * short-lived, but dropping it would lose the device's banner and first prompt.
   */
  pending: Buffer[];
  logging: boolean;
  /**
   * What this session would log under, remembered from the moment it connected so the
   * toolbar can start logging later — including on a host whose setting is "off", which
   * never opened a log at all.
   */
  descriptor?: SessionLogRequest;
}

export interface OpenSshOptions {
  /** Absent for quick connections, which log under `_quick/<address>/`. */
  hostId?: string;
  /** Per §5.1 quick connections always log; saved hosts follow their own setting. */
  logging: boolean;
}

/**
 * How a session was opened, kept so it can be opened the same way again.
 *
 * Held for as long as the tab exists rather than only while the connection is up: the
 * point of Reconnect is that it works on a session that has already dropped. For SSH
 * that means an already-resolved target, secret included — the same one the live
 * connection holds — so it is dropped in `close`, when the tab goes.
 */
type SessionSpec =
  | { kind: 'ssh'; target: SshTarget; options: OpenSshOptions }
  | { kind: 'telnet'; target: TelnetTarget; options: OpenSshOptions }
  | { kind: 'serial'; name: string; config: SerialConfig; options: OpenSshOptions }
  | { kind: 'local'; options: OpenSshOptions };

type Pending<T> = { resolve: (value: T) => void };

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  /** Outlives the session it describes; see `SessionSpec`. */
  private readonly specs = new Map<string, SessionSpec>();
  /**
   * The last window size the renderer reported for each session, kept for as long as the
   * tab does.
   *
   * A reconnect builds a brand new connection, which starts from the protocol default of
   * 80x24 — and the renderer has no reason to send the size again, because from its side
   * nothing resized. The device then believed the terminal was 80 columns wide while it
   * was drawn much wider, and recalling a long line from the shell's history drew it over
   * the lines above. Remembering the size here is what makes a reconnected session pick
   * up at the width it already had.
   */
  private readonly sizes = new Map<string, { cols: number; rows: number }>();
  private readonly hostKeyPrompts = new Map<string, Pending<boolean>>();
  private readonly authPrompts = new Map<string, Pending<string[] | null>>();
  /** Output waiting to go to the window; see `emitData`. */
  private readonly outbound = new Map<string, Buffer[]>();
  private outboundTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly sender: WebContents,
    private readonly logs: LogService | null = null,
    private readonly knownHosts = new KnownHostsStore(),
  ) {}

  openSsh(target: SshTarget, options: OpenSshOptions = { logging: true }): string {
    const sessionId = newId('ses');
    this.start(sessionId, { kind: 'ssh', target, options });
    return sessionId;
  }

  private startSsh(sessionId: string, target: SshTarget, options: OpenSshOptions): void {
    const info: SessionInfo = {
      id: sessionId,
      protocol: 'ssh',
      name: target.name,
      address: target.address,
      port: target.port,
      username: target.auth.username,
      status: 'connecting',
    };

    // See `Session.token`: everything below belongs to this attempt, and goes quiet the
    // moment a reconnect has replaced it.
    const token = {};
    const current = () => this.sessions.get(sessionId)?.token === token;

    const connection = new SshConnection(target, {
      onData: (chunk) => {
        if (!current()) return;
        this.record(sessionId, chunk);
        this.emitData(sessionId, chunk);
      },
      onConnected: (negotiation) => {
        if (!current()) return;
        info.status = 'connected';
        info.negotiation = negotiation;
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'connected', negotiation });
        void this.startLog(
          sessionId,
          options,
          {
            name: target.name,
            address: target.address,
            port: target.port,
            protocol: 'ssh',
            user: target.auth.username,
            crypto: {
              kex: negotiation.kex,
              cipher: negotiation.cipher,
              mac: negotiation.mac,
              hostKey: `${negotiation.hostKeyType} ${negotiation.fingerprint}`,
            },
          },
        );
      },
      onClosed: (detail) => {
        if (!current()) return;
        info.status = 'closed';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'closed', detail });
        void this.finish(sessionId);
      },
      onError: (detail) => {
        if (!current()) return;
        info.status = 'error';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'error', detail });
        void this.finish(sessionId);
      },
      onNotice: (level: NoticeLevel, text: string) => {
        if (!current()) return;
        this.emit(IpcChannel.sessionNotice, { sessionId, level, text });
      },
      verifyHostKey: (identity, endpoint) => this.resolveHostKey(sessionId, endpoint, identity),
      promptAuth: (request) => this.askAuth(sessionId, request),
    });

    this.sessions.set(sessionId, {
      info,
      connection,
      token,
      log: null,
      pending: [],
      logging: options.logging,
    });
    this.restoreSize(sessionId);
    this.emit(IpcChannel.sessionStatus, { sessionId, status: 'connecting' });
    void connection.open();
  }

  openTelnet(target: TelnetTarget, options: OpenSshOptions = { logging: true }): string {
    const sessionId = newId('ses');
    this.start(sessionId, { kind: 'telnet', target, options });
    return sessionId;
  }

  private startTelnet(sessionId: string, target: TelnetTarget, options: OpenSshOptions): void {
    const info: SessionInfo = {
      id: sessionId,
      protocol: 'telnet',
      name: target.name,
      address: target.address,
      port: target.port,
      username: '',
      status: 'connecting',
    };

    const token = {};
    const current = () => this.sessions.get(sessionId)?.token === token;

    const connection = new TelnetConnection(target, {
      onData: (chunk) => {
        if (!current()) return;
        this.record(sessionId, chunk);
        this.emitData(sessionId, chunk);
      },
      onConnected: () => {
        if (!current()) return;
        info.status = 'connected';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'connected' });
        void this.startLog(sessionId, options, {
          name: target.name,
          address: target.address,
          port: target.port,
          protocol: 'telnet',
        });
      },
      onClosed: (detail) => {
        if (!current()) return;
        info.status = 'closed';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'closed', detail });
        void this.finish(sessionId);
      },
      onError: (detail) => {
        if (!current()) return;
        info.status = 'error';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'error', detail });
        void this.finish(sessionId);
      },
      onNotice: (level, text) => {
        if (!current()) return;
        this.emit(IpcChannel.sessionNotice, { sessionId, level, text });
      },
    });

    this.sessions.set(sessionId, {
      info,
      connection,
      token,
      log: null,
      pending: [],
      logging: options.logging,
    });
    this.restoreSize(sessionId);
    this.emit(IpcChannel.sessionStatus, { sessionId, status: 'connecting' });
    connection.open();
  }

  openSerial(
    name: string,
    config: SerialConfig,
    options: OpenSshOptions = { logging: true },
  ): string {
    const sessionId = newId('ses');
    this.start(sessionId, { kind: 'serial', name, config, options });
    return sessionId;
  }

  private startSerial(
    sessionId: string,
    name: string,
    config: SerialConfig,
    options: OpenSshOptions,
  ): void {
    const info: SessionInfo = {
      id: sessionId,
      protocol: 'serial',
      name,
      address: config.path,
      port: config.baudRate,
      username: '',
      status: 'connecting',
    };

    const token = {};
    const current = () => this.sessions.get(sessionId)?.token === token;

    const connection = new SerialConnection(config, {
      onData: (chunk) => {
        if (!current()) return;
        this.record(sessionId, chunk);
        this.emitData(sessionId, chunk);
      },
      onConnected: () => {
        if (!current()) return;
        info.status = 'connected';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'connected' });
        void this.startLog(sessionId, options, {
          name,
          address: config.path,
          port: config.baudRate,
          protocol: 'serial',
          serial: {
            path: config.path,
            baudRate: config.baudRate,
            dataBits: config.dataBits,
            parity: config.parity,
            stopBits: config.stopBits,
            flowControl: config.flowControl,
          },
        });
      },
      onClosed: (detail) => {
        if (!current()) return;
        info.status = 'closed';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'closed', detail });
        void this.finish(sessionId);
      },
      onError: (detail) => {
        if (!current()) return;
        info.status = 'error';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'error', detail });
        void this.finish(sessionId);
      },
      onNotice: (level, text) => {
        if (!current()) return;
        this.emit(IpcChannel.sessionNotice, { sessionId, level, text });
      },
    });

    this.sessions.set(sessionId, {
      info,
      connection,
      token,
      log: null,
      pending: [],
      logging: options.logging,
    });
    this.restoreSize(sessionId);
    this.emit(IpcChannel.sessionStatus, { sessionId, status: 'connecting' });
    connection.open();
  }

  /** A shell on this computer. Not logged unless the toolbar turns it on. */
  openLocal(options: OpenSshOptions = { logging: false }): string {
    const sessionId = newId('ses');
    this.start(sessionId, { kind: 'local', options });
    return sessionId;
  }

  private startLocal(sessionId: string, options: OpenSshOptions): void {
    const info: SessionInfo = {
      id: sessionId,
      protocol: 'local',
      name: 'Terminal',
      address: 'localhost',
      port: 0,
      username: '',
      status: 'connecting',
    };

    const token = {};
    const current = () => this.sessions.get(sessionId)?.token === token;

    const connection = new LocalConnection({
      onData: (chunk) => {
        if (!current()) return;
        this.record(sessionId, chunk);
        this.emitData(sessionId, chunk);
      },
      onConnected: () => {
        if (!current()) return;
        info.status = 'connected';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'connected' });
        void this.startLog(sessionId, options, {
          name: 'Terminal',
          address: 'localhost',
          port: 0,
          protocol: 'local',
        });
      },
      onClosed: (detail) => {
        if (!current()) return;
        info.status = 'closed';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'closed', detail });
        void this.finish(sessionId);
      },
      onError: (detail) => {
        if (!current()) return;
        info.status = 'error';
        this.emit(IpcChannel.sessionStatus, { sessionId, status: 'error', detail });
        void this.finish(sessionId);
      },
      onNotice: (level, text) => {
        if (!current()) return;
        this.emit(IpcChannel.sessionNotice, { sessionId, level, text });
      },
    });

    this.sessions.set(sessionId, {
      info,
      connection,
      token,
      log: null,
      pending: [],
      logging: options.logging,
    });
    this.restoreSize(sessionId);
    this.emit(IpcChannel.sessionStatus, { sessionId, status: 'connecting' });
    connection.open();
  }

  /** Records how the session was opened, then opens it. */
  private start(sessionId: string, spec: SessionSpec): void {
    this.specs.set(sessionId, spec);
    switch (spec.kind) {
      case 'ssh':
        this.startSsh(sessionId, spec.target, spec.options);
        return;
      case 'telnet':
        this.startTelnet(sessionId, spec.target, spec.options);
        return;
      case 'serial':
        this.startSerial(sessionId, spec.name, spec.config, spec.options);
        return;
      case 'local':
        this.startLocal(sessionId, spec.options);
        return;
    }
  }

  /**
   * Dials the same target again under the same session id (§ tab context menu).
   *
   * Keeping the id is the whole point: the renderer's tab, the terminal it owns and its
   * scrollback, and the pane it was dragged to all belong to that id, and a reconnect
   * that made a new session would leave the user with a fresh tab at the end of the
   * strip and a dead one to close. A session that is still up is dropped first — this is
   * also how a wedged connection is redialled — and a new log file opens with the new
   * connection, since the gap is real and one file spanning both would hide it.
   */
  reconnect(sessionId: string): void {
    const spec = this.specs.get(sessionId);
    if (!spec) throw new Error('That session cannot be reconnected.');

    // Detached before it is dialled again, so the old connection's parting status and
    // any last output land on a session this manager no longer has.
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.connection.close();
      void this.finish(sessionId);
    }

    this.start(sessionId, spec);
  }

  /** SFTP runs over the session that is already authenticated (§ phase 9). */
  private sftpFor(sessionId: string): Promise<SftpSession> {
    const session = this.sessions.get(sessionId);
    if (!session) return Promise.reject(new Error('That session is no longer open.'));
    if (session.info.protocol !== 'ssh') {
      return Promise.reject(
        new Error('File transfer needs an SSH session — telnet and serial cannot carry it.'),
      );
    }
    // The in-flight promise is what is cached, not just the result: opening the pane
    // fires a home lookup and a listing together, and awaiting the result would let
    // both open their own channel — one of which is then leaked until the session ends.
    if (session.sftp) return session.sftp;

    const connection = session.connection as SshConnection;
    const opening = connection.openSftp().then((wrapper) => {
      // A device that drops the subsystem later must not leave a dead handle cached.
      const forget = () => {
        if (session.sftp === opening) session.sftp = undefined;
      };
      wrapper.on('close', forget);
      wrapper.on('end', forget);
      return new SftpSession(wrapper);
    });

    session.sftp = opening;
    opening.catch(() => {
      // A refusal is retried on the next request rather than remembered forever: the
      // subsystem can be enabled on the device without reconnecting the session.
      if (session.sftp === opening) session.sftp = undefined;
    });
    return opening;
  }

  /**
   * The session's own transfer channel behind the same interface a standalone connection
   * implements, so the transfer pane and its IPC handlers do not care which they have.
   *
   * `scp` is the way in for gear that runs an SCP server and no SFTP subsystem — very
   * common on switches and routers, where the SFTP channel is simply refused. Both modes
   * ride the session that is already authenticated; `close` is a no-op either way,
   * because the channel belongs to the session and goes when it does.
   */
  async transport(sessionId: string, mode: SessionTransferMode = 'sftp'): Promise<FileTransport> {
    if (mode === 'scp') return this.scpFor(sessionId);

    const connection = this.sessions.get(sessionId)?.connection as SshConnection;
    const sftp = await this.sftpFor(sessionId);
    const transport: FileTransport = {
      home: () => sftp.realpath('.'),
      list: (path) => sftp.list(path),
      download: (remotePath, localDirectory, onProgress) =>
        sftp.download(remotePath, localDirectory, onProgress),
      upload: (localPath, remoteDirectory, onProgress) =>
        sftp.upload(localPath, remoteDirectory, onProgress),
      rename: (path, name) => sftp.rename(path, name),
      remove: (path, directory) => sftp.remove(path, directory),
      chmod: (path, mode) => sftp.chmod(path, mode),
      mkdir: (path) => sftp.mkdir(path),
      close: () => {},
    };
    return guardTransfers(transport, (run) => connection.whileTransferring(run));
  }

  /** SCP over the open session. Each transfer is its own exec channel, so there is
   * nothing to cache and nothing to leak. */
  private scpFor(sessionId: string): FileTransport {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('That session is no longer open.');
    if (session.info.protocol !== 'ssh') {
      throw new Error('File transfer needs an SSH session — telnet and serial cannot carry it.');
    }
    const connection = session.connection as SshConnection;
    return guardTransfers(
      new ScpTransport((command) => connection.exec(command)),
      (run) => connection.whileTransferring(run),
    );
  }

  /** Serial, or SSH / telnet to a console server that passes a break on. */
  async sendBreak(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session?.connection.sendBreak) {
      throw new Error('This session cannot send a break.');
    }
    await session.connection.sendBreak();
    this.emit(IpcChannel.sessionNotice, {
      sessionId,
      level: 'info',
      text: 'Sent break.',
    });
  }

  write(sessionId: string, data: string): void {
    this.sessions.get(sessionId)?.connection.write(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    if (cols < 1 || rows < 1) return;
    this.sizes.set(sessionId, { cols, rows });
    this.sessions.get(sessionId)?.connection.resize(cols, rows);
  }

  /**
   * Tells a freshly built connection how big its terminal already is, before it is
   * opened — so an SSH session asks for a pty of the right size rather than resizing one
   * moment later, and telnet negotiates the true window from the start.
   */
  private restoreSize(sessionId: string): void {
    const size = this.sizes.get(sessionId);
    if (!size) return;
    this.sessions.get(sessionId)?.connection.resize(size.cols, size.rows);
  }

  close(sessionId: string): void {
    // Before the early return: a session that has already dropped still has a spec, and
    // this is the call that says the tab has gone and the target is not needed again.
    this.specs.delete(sessionId);
    this.sizes.delete(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.connection.close();
    void this.finish(sessionId);
  }

  /** Sessions that are up or on their way up — what closing the window would cut off. */
  liveCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.info.status === 'connected' || session.info.status === 'connecting') count += 1;
    }
    return count;
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.close(id);
  }

  /** Flushes every open log — called on app quit so nothing is left in a buffer. */
  async flushAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.log?.close()));
  }

  /**
   * §2 — logging happens in main, on the raw stream. The terminal can be backgrounded
   * or destroyed and the session keeps writing.
   */
  private record(sessionId: string, chunk: Buffer): void {
    const session = this.sessions.get(sessionId);
    if (!session || !session.logging) return;
    if (session.log) session.log.write(chunk);
    else session.pending.push(Buffer.from(chunk));
  }

  private async startLog(
    sessionId: string,
    options: OpenSshOptions,
    descriptor: Omit<SessionLogRequest, 'hostId'>,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Kept whether or not this session logs: the toolbar can turn logging on later,
    // and the header it writes has to say the same things this one would have.
    session.descriptor = { hostId: options.hostId, ...descriptor };
    if (!session.logging) return;

    try {
      // No log directory means nothing will ever open, so the session stops buffering
      // rather than holding every byte of its output waiting for a file.
      if (!(await this.openLog(sessionId))) this.stopLogging(sessionId);
    } catch (error) {
      this.stopLogging(sessionId, error as Error);
    }
  }

  /**
   * Opens the session's log file and starts writing to it. Returns the path, or null
   * when no log directory has been chosen — logging is blocked until it is (§4.3).
   */
  private async openLog(sessionId: string): Promise<string | null> {
    const session = this.sessions.get(sessionId);
    if (!session || !this.logs || !session.descriptor || session.log) return null;

    const log = await this.logs.begin(session.descriptor);
    if (!log) return null;

    // Logging was turned off, or the session ended, while the file was opening.
    if (!this.sessions.has(sessionId) || !session.logging) {
      await log.close();
      return null;
    }

    for (const chunk of session.pending) log.write(chunk);
    session.pending = [];
    session.log = log;
    // A disk that fills, or a network share that goes away, mid-session: the recording
    // stops and the user is told, instead of the toolbar saying "Logging" over nothing.
    log.onError = (error) => {
      if (this.sessions.get(sessionId)?.log === log) {
        this.stopLogging(sessionId, new Error(`could not write ${log.path} (${error.message})`));
      }
    };
    session.info.logPath = log.path;
    // A dedicated event: re-emitting `status` would look like a second connect,
    // and the renderer would print the connection banner again — mid-line, on top
    // of whatever the device had already sent.
    this.emit(IpcChannel.sessionLog, { sessionId, logPath: log.path, logging: true });
    return log.path;
  }

  /** Turns logging off for a session, reporting why when it was not the user's doing. */
  private stopLogging(sessionId: string, error?: Error): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const log = session.log;
    session.logging = false;
    session.log = null;
    session.pending = [];
    session.info.logPath = undefined;
    // Closed after the session has been detached from it, so output arriving during the
    // final flush is not written to a file the user has just stopped.
    void log?.close();

    if (error) {
      this.emit(IpcChannel.sessionNotice, {
        sessionId,
        level: 'error',
        text: `Session logging is off: ${error.message}`,
      });
    }
    this.emit(IpcChannel.sessionLog, { sessionId, logPath: null, logging: false });
  }

  /**
   * Starts or stops logging for one session, leaving the host's own setting alone
   * (§5.1 — the saved setting is the default, not a lock).
   *
   * Turning it back on opens a fresh file rather than reopening the last one: the gap
   * is real, and a single file that silently skips a few minutes would be worse than
   * two that each say when they started. Nothing captured while logging was off is
   * backfilled, for the same reason.
   */
  async setLogging(sessionId: string, logging: boolean): Promise<SessionLoggingResult> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('That session is no longer open.');

    if (!logging) {
      this.stopLogging(sessionId);
      return { logging: false, logPath: null };
    }

    session.logging = true;
    session.pending = [];
    if (session.log) return { logging: true, logPath: session.log.path };

    // Not connected yet: the log opens with the session, the way it would have.
    if (!session.descriptor) {
      this.emit(IpcChannel.sessionLog, { sessionId, logPath: null, logging: true });
      return { logging: true, logPath: null };
    }

    try {
      const path = await this.openLog(sessionId);
      if (path) return { logging: true, logPath: path };
      this.stopLogging(sessionId);
      return {
        logging: false,
        logPath: null,
        reason: 'No log directory has been chosen — pick one in Settings.',
      };
    } catch (error) {
      this.stopLogging(sessionId, error as Error);
      return { logging: false, logPath: null, reason: (error as Error).message };
    }
  }

  private async finish(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    // A channel still being opened is closed as soon as it arrives; a rejected open
    // has nothing to close, and its error has already been reported to the caller.
    void session.sftp?.then((sftp) => sftp.end()).catch(() => {});
    await session.log?.close();
  }

  respondHostKey(promptId: string, accepted: boolean): void {
    const pending = this.hostKeyPrompts.get(promptId);
    if (!pending) return;
    this.hostKeyPrompts.delete(promptId);
    pending.resolve(accepted);
  }

  respondAuth(promptId: string, responses: string[] | null): void {
    const pending = this.authPrompts.get(promptId);
    if (!pending) return;
    this.authPrompts.delete(promptId);
    pending.resolve(responses);
  }

  /**
   * Public because a standalone transfer connection (§ phase 12) has no session but must
   * go through the same known-hosts check and the same modal — a key is a key, whether a
   * terminal or a file pane is behind it.
   */
  async resolveHostKey(
    sessionId: string,
    target: { address: string; port: number },
    identity: HostKeyIdentity,
  ): Promise<boolean> {
    const file = await this.knownHosts.read();
    const verdict = verifyHostKey(file, target.address, target.port, identity.fingerprint);

    if (verdict.kind === 'trusted') return true;

    const promptId = newId('hkp');
    const request: HostKeyPromptRequest = {
      id: promptId,
      sessionId,
      address: target.address,
      port: target.port,
      keyType: identity.keyType,
      fingerprint: identity.fingerprint,
      ...(verdict.kind === 'changed'
        ? {
            previous: {
              keyType: verdict.previous.keyType,
              fingerprint: verdict.previous.fingerprint,
              acceptedAt: verdict.previous.acceptedAt,
            },
          }
        : {}),
    };

    const accepted = await new Promise<boolean>((resolve) => {
      this.hostKeyPrompts.set(promptId, { resolve });
      this.emit(IpcChannel.hostKeyPrompt, request);
    });

    if (accepted) {
      await this.knownHosts.accept({
        address: target.address,
        port: target.port,
        keyType: identity.keyType,
        fingerprint: identity.fingerprint,
        acceptedAt: new Date().toISOString(),
      });
    }
    return accepted;
  }

  private askAuth(
    sessionId: string,
    request: Omit<AuthPromptRequest, 'id' | 'sessionId'>,
  ): Promise<string[] | null> {
    const promptId = newId('aup');
    return new Promise((resolve) => {
      this.authPrompts.set(promptId, { resolve });
      this.emit(IpcChannel.authPrompt, { ...request, id: promptId, sessionId });
    });
  }

  /**
   * Output is gathered for a few milliseconds and sent as one message.
   *
   * A device dumping `show tech-support` hands over thousands of small packets a
   * second, and each used to become its own IPC message and its own terminal write.
   * A short window keeps typing feeling instant — an echo waits at most this long —
   * while a flood goes over in a few large pieces instead of many tiny ones.
   */
  private emitData(sessionId: string, chunk: Buffer): void {
    // A copy, because the Buffer is pooled and is reused once this returns.
    const queued = this.outbound.get(sessionId);
    if (queued) queued.push(Buffer.from(chunk));
    else this.outbound.set(sessionId, [Buffer.from(chunk)]);
    this.outboundTimer ??= setTimeout(() => this.flushOutbound(), DATA_BATCH_MS);
  }

  private flushOutbound(): void {
    if (this.outboundTimer) clearTimeout(this.outboundTimer);
    this.outboundTimer = null;
    if (this.outbound.size === 0) return;
    const batches = [...this.outbound];
    this.outbound.clear();
    for (const [sessionId, chunks] of batches) {
      const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      this.send(IpcChannel.sessionData, { sessionId, data: new Uint8Array(data) });
    }
  }

  /** Everything else keeps its place after the output that came before it. */
  private emit(channel: string, payload: unknown): void {
    this.flushOutbound();
    this.send(channel, payload);
  }

  private send(channel: string, payload: unknown): void {
    if (this.sender.isDestroyed()) return;
    this.sender.send(channel, payload);
  }
}
