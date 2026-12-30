import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Client as SshClient, ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2';
import { sendChannelBreak, sshClientClass, supportedAlgorithms } from './ssh2.js';
import type { NegotiatedAlgorithms, NoticeLevel, SshAuth, SshTarget } from '@shared/types.js';
import {
  FULL_ALGORITHMS,
  LEGACY_ALGORITHMS,
  describeDropped,
  filterAlgorithms,
  type AlgorithmSet,
} from './algorithms.js';
import { classifySshError, explainNetworkError, explainSftpRefusal } from './errors.js';
import { identifyHostKey, type HostKeyIdentity } from './fingerprint.js';
import { startKeepalive } from './keepalive.js';
import { collectRemoteOffer, describeRemoteOffer, type RemoteOffer } from './handshakeLog.js';

class AgentMissing extends Error {}

const WINDOWS_OPENSSH_AGENT = '\\\\.\\pipe\\openssh-ssh-agent';

/**
 * Where the running SSH agent listens, or null when there is none.
 *
 * `SSH_AUTH_SOCK` first, everywhere — macOS sets it for GUI apps through launchd, and a
 * Linux desktop session normally has it. On Windows, the built-in OpenSSH agent's named
 * pipe when that service is running, otherwise Pageant (PuTTY's agent), which ssh2 talks
 * to by name.
 */
export function agentSocket(): string | null {
  const fromEnvironment = process.env.SSH_AUTH_SOCK;
  if (fromEnvironment) return fromEnvironment;
  if (process.platform === 'win32') {
    return existsSync(WINDOWS_OPENSSH_AGENT) ? WINDOWS_OPENSSH_AGENT : 'pageant';
  }
  return null;
}

const HANDSHAKE_TIMEOUT_MS = 20_000;
const MAX_AUTH_ATTEMPTS = 3;

export interface SshCallbacks {
  onData(chunk: Buffer): void;
  onConnected(negotiation: NegotiatedAlgorithms): void;
  onClosed(detail: string): void;
  onError(detail: string): void;
  onNotice(level: NoticeLevel, text: string): void;
  /**
   * Resolves true when the user trusts the key. Persisting it is the caller's job.
   * `endpoint` is whose key it is — the target's, or a jump host's on the way to it.
   */
  verifyHostKey(
    identity: HostKeyIdentity,
    endpoint: { address: string; port: number },
  ): Promise<boolean>;
  promptAuth(request: {
    title: string;
    instructions?: string;
    fields: { key: string; label: string; echo: boolean }[];
  }): Promise<string[] | null>;
}

interface Rung {
  label: string;
  set: AlgorithmSet;
}

const LADDER: Rung[] = [
  { label: 'full algorithm set', set: FULL_ALGORITHMS },
  { label: 'legacy algorithm set', set: LEGACY_ALGORITHMS },
];

type AttemptOutcome =
  | { kind: 'ready' }
  | { kind: 'failed'; failure: ReturnType<typeof classifySshError>; offer: RemoteOffer; raw: unknown }
  | { kind: 'aborted'; detail: string };

export class SshConnection {
  private client: SshClient | null = null;
  private stream: ClientChannel | null = null;
  private negotiation: NegotiatedAlgorithms | null = null;
  private disposed = false;
  /** Overrides the stored secret after an inline re-prompt. */
  private promptedSecret: string | null = null;
  private cols = 80;
  private rows = 24;
  /** The connection to the jump host, when there is one; see `SshTarget.via`. */
  private jump: SshConnection | null = null;
  /** Files moving over this connection right now. */
  private transfers = 0;
  /** Set when the shell closed under a transfer: what to do once the last one is done. */
  private afterTransfers: (() => void) | null = null;
  /** Why the connection went, once it has. */
  private dropped: string | null = null;

  constructor(
    private readonly target: SshTarget,
    private readonly callbacks: SshCallbacks,
    /**
     * A transfer-only connection authenticates and stops there (§ phase 12): no shell
     * channel, so nothing is echoed, logged, or shown in a terminal. Everything else —
     * the algorithm ladder, host-key verification, the auth re-prompt — is identical,
     * which is the reason this is an option here rather than a second class.
     */
    private readonly options: { shell?: boolean } = {},
  ) {}

  get negotiatedAlgorithms(): NegotiatedAlgorithms | null {
    return this.negotiation;
  }

  async open(): Promise<void> {
    let authAttempts = 0;

    if (this.target.via) {
      try {
        await this.openJump(this.target.via);
      } catch (error) {
        this.callbacks.onError((error as Error).message);
        return;
      }
    }

    for (const [index, rung] of LADDER.entries()) {
      if (this.disposed) return;

      if (index > 0) {
        this.callbacks.onNotice(
          'warn',
          `Retrying with the ${rung.label} — some devices reject an oversized KEXINIT.`,
        );
      }

      const { algorithms, dropped } = filterAlgorithms(rung.set, supportedAlgorithms());
      const droppedLines = describeDropped(dropped);
      if (index === 0 && droppedLines.length > 0) {
        this.callbacks.onNotice(
          'info',
          `Not offered (unsupported by this build) — ${droppedLines.join(' | ')}`,
        );
      }

      // Auth failures re-prompt against the same rung: the crypto already worked.
      for (;;) {
        const outcome = await this.attempt(algorithms);

        if (outcome.kind === 'ready') return;
        if (outcome.kind === 'aborted') {
          this.callbacks.onError(outcome.detail);
          return;
        }

        const { failure, offer, raw } = outcome;

        if (failure.kind === 'auth' && authAttempts < MAX_AUTH_ATTEMPTS) {
          authAttempts += 1;
          const secret = await this.promptForSecret(failure.message);
          if (secret === null) {
            this.callbacks.onError('Authentication cancelled.');
            return;
          }
          this.promptedSecret = secret;
          continue;
        }

        if (failure.kind === 'auth') {
          this.callbacks.onError(`Authentication failed: ${failure.message}`);
          return;
        }

        if (failure.kind === 'network') {
          this.callbacks.onError(
            explainNetworkError(raw, this.target.address, this.target.port),
          );
          return;
        }

        const isLastRung = index === LADDER.length - 1;
        if (!isLastRung) {
          this.callbacks.onNotice('warn', `${rung.label} failed: ${failure.message}`);
          break;
        }

        this.callbacks.onError(this.formatLadderFailure(failure.message, offer));
        return;
      }
    }
  }

  write(data: string): void {
    this.stream?.write(data);
  }

  /**
   * Opens an SFTP channel on the session that is already up, so a transfer costs no
   * second authentication and reuses the negotiated crypto.
   */
  openSftp(): Promise<SFTPWrapper> {
    return new Promise((resolveSftp, reject) => {
      if (!this.client) {
        reject(new Error('The session is not connected.'));
        return;
      }
      this.client.sftp((error, sftp) => {
        if (error) {
          reject(explainSftpRefusal(error, this.target.address));
          return;
        }
        resolveSftp(sftp);
      });
    });
  }

  /**
   * Opens an exec channel on the connection that is already up — what SCP rides on, and
   * what the `ls` behind an SCP listing runs in. Same reuse as `openSftp`: no second
   * authentication, same negotiated crypto.
   */
  exec(command: string): Promise<ClientChannel> {
    return new Promise((resolveChannel, reject) => {
      if (!this.client) {
        reject(new Error('The session is not connected.'));
        return;
      }
      this.client.exec(command, (error, channel) => {
        if (error) {
          reject(
            new Error(
              `This device refused to run a command over SSH: ${error.message}. ` +
                'Some devices allow a shell but no exec channel, which is what SCP needs.',
            ),
          );
          return;
        }
        resolveChannel(channel);
      });
    });
  }

  /**
   * Runs a file transfer, during which the connection is held open: the keepalive is more
   * patient, and a shell the device closes for being idle (`exec-timeout`, `TMOUT`) does
   * not take the transfer down with it.
   */
  async whileTransferring<T>(run: () => Promise<T>): Promise<T> {
    this.transfers += 1;
    try {
      return await run();
    } catch (error) {
      // ssh2 reports a drop as "No response from server"; say what actually happened.
      if (this.dropped && !this.disposed) {
        throw new Error(
          `The connection to ${this.target.address} was lost during the transfer: ${this.dropped}`,
        );
      }
      throw error;
    } finally {
      this.transfers -= 1;
      if (this.transfers === 0) {
        const finish = this.afterTransfers;
        this.afterTransfers = null;
        finish?.();
      }
    }
  }

  /**
   * A break, for a console server that passes it on to the serial port it fronts.
   * Ordinary SSH servers ignore the request, which is harmless.
   */
  async sendBreak(): Promise<void> {
    if (!this.stream) throw new Error('The session is not connected.');
    sendChannelBreak(this.stream, 500);
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.stream?.setWindow(rows, cols, 0, 0);
  }

  close(): void {
    this.disposed = true;
    this.stream?.end();
    this.client?.end();
    this.jump?.close();
  }

  /**
   * Connects to the jump host first, through the same ladder, host-key check and auth
   * prompts as any other connection — its prompts are labelled with its name, so it is
   * clear which device is asking.
   */
  private openJump(via: SshTarget): Promise<void> {
    return new Promise((resolveJump, reject) => {
      let settled = false;
      const label = via.name || via.address;
      const jump = new SshConnection(
        via,
        {
          onData: () => {},
          onConnected: () => {
            settled = true;
            this.callbacks.onNotice('info', `Connected to jump host ${label}.`);
            resolveJump();
          },
          onClosed: (detail) => {
            if (!settled) {
              settled = true;
              reject(new Error(`Jump host ${label}: ${detail}`));
            }
            // Once the target is up, its own connection rides on this one and reports the
            // drop itself.
          },
          onError: (detail) => {
            if (settled) return;
            settled = true;
            reject(new Error(`Could not reach the jump host ${label}.\n${detail}`));
          },
          onNotice: (level, text) => this.callbacks.onNotice(level, `[${label}] ${text}`),
          verifyHostKey: (identity, endpoint) => this.callbacks.verifyHostKey(identity, endpoint),
          promptAuth: (request) =>
            this.callbacks.promptAuth({ ...request, title: `${label}: ${request.title}` }),
        },
        { shell: false },
      );
      this.jump = jump;
      void jump.open().then(() => {
        // `open` returns without having called back when it was closed under it.
        if (!settled) {
          settled = true;
          reject(new Error(`The connection to the jump host ${label} was closed.`));
        }
      });
    });
  }

  /** A TCP stream to `address:port`, opened from the far side of this connection. */
  forwardOut(address: string, port: number): Promise<ClientChannel> {
    return new Promise((resolveStream, reject) => {
      if (!this.client) {
        reject(new Error('The jump host is not connected.'));
        return;
      }
      this.client.forwardOut('127.0.0.1', 0, address, port, (error, stream) => {
        if (error) {
          reject(
            new Error(
              `The jump host could not open a connection to ${address}:${port}: ` +
                `${error.message}. It may not allow TCP forwarding, or cannot reach that address.`,
            ),
          );
          return;
        }
        resolveStream(stream);
      });
    });
  }

  private formatLadderFailure(message: string, offer: RemoteOffer): string {
    const lines = [
      `Could not negotiate a connection to ${this.target.address}:${this.target.port}.`,
      '',
      'Attempted:',
      ...LADDER.map((rung) => `  · ${rung.label}`),
      '',
      `Last error: ${message}`,
    ];
    const offered = describeRemoteOffer(offer);
    if (offered.length > 0) {
      lines.push('', 'The server offered:', ...offered.map((line) => `  ${line}`));
    } else {
      lines.push('', 'The server closed the connection before advertising its algorithms.');
    }
    return lines.join('\n');
  }

  private async promptForSecret(reason: string): Promise<string | null> {
    const isKey = this.target.auth.kind === 'key';
    const response = await this.callbacks.promptAuth({
      title: isKey ? 'Key passphrase required' : 'Password required',
      instructions: reason,
      fields: [
        {
          key: 'secret',
          label: isKey
            ? `Passphrase for ${(this.target.auth as { keyPath: string }).keyPath}`
            : `Password for ${this.target.auth.username}@${this.target.address}`,
          echo: false,
        },
      ],
    });
    return response?.[0] ?? null;
  }

  private async buildConfig(algorithms: AlgorithmSet): Promise<ConnectConfig> {
    const auth: SshAuth = this.target.auth;
    const config: ConnectConfig = {
      host: this.target.address,
      port: this.target.port,
      username: auth.username,
      // §3.3 — required: many network devices and TACACS+ deployments use this
      // rather than plain `password`.
      tryKeyboard: true,
      // NS3H runs its own; see `startKeepalive`.
      keepaliveInterval: 0,
      algorithms: {
        kex: algorithms.kex as never,
        serverHostKey: algorithms.serverHostKey as never,
        cipher: algorithms.cipher as never,
        hmac: algorithms.hmac as never,
      },
    };

    if (auth.kind === 'key') {
      // NS3H never copies key material — it is read at connect time and dropped.
      config.privateKey = await readFile(auth.keyPath);
      const passphrase = this.promptedSecret ?? auth.passphrase;
      if (passphrase) config.passphrase = passphrase;
    } else if (auth.kind === 'password') {
      const password = this.promptedSecret ?? auth.password;
      if (password) config.password = password;
    } else if (auth.kind === 'agent') {
      const agent = agentSocket();
      if (!agent) {
        throw new AgentMissing(
          'No SSH agent is running. Start ssh-agent (or Pageant on Windows) and load a key.',
        );
      }
      config.agent = agent;
      if (this.promptedSecret) config.password = this.promptedSecret;
    } else if (this.promptedSecret) {
      config.password = this.promptedSecret;
    }

    return config;
  }

  private async attempt(algorithms: AlgorithmSet): Promise<AttemptOutcome> {
    let config: ConnectConfig;
    try {
      config = await this.buildConfig(algorithms);
    } catch (error) {
      if (error instanceof AgentMissing) return { kind: 'aborted', detail: error.message };
      return {
        kind: 'aborted',
        detail: `Could not read the private key: ${(error as Error).message}`,
      };
    }

    // Through the jump host: each attempt gets a fresh forwarded stream, since a
    // failed handshake closes the one it ran on.
    if (this.jump) {
      try {
        config.sock = (await this.jump.forwardOut(
          this.target.address,
          this.target.port,
        )) as unknown as ConnectConfig['sock'];
      } catch (error) {
        return { kind: 'aborted', detail: (error as Error).message };
      }
    }

    const client = new (sshClientClass())();
    this.client = client;

    const offer: RemoteOffer = {};
    let handshakeCompleted = false;
    let settled = false;

    /**
     * The handshake timeout is NS3H's own rather than ssh2's, because ssh2's keeps running
     * while the user reads a host key fingerprint or types a TACACS password — anyone who
     * took longer than twenty seconds over either had the connection fail under them. It
     * is paused for exactly as long as the app is waiting on the user.
     */
    let handshakeTimer: NodeJS.Timeout | null = null;
    const pauseTimeout = () => {
      if (handshakeTimer) clearTimeout(handshakeTimer);
      handshakeTimer = null;
    };
    const resumeTimeout = () => {
      pauseTimeout();
      if (settled) return;
      handshakeTimer = setTimeout(() => {
        const error = Object.assign(new Error('Timed out while waiting for handshake'), {
          level: 'client-timeout',
        });
        client.emit('error', error);
        client.end();
      }, HANDSHAKE_TIMEOUT_MS);
    };

    return new Promise<AttemptOutcome>((resolve) => {
      const finish = (outcome: AttemptOutcome) => {
        if (settled) return;
        settled = true;
        pauseTimeout();
        if (outcome.kind !== 'ready') client.end();
        resolve(outcome);
      };

      client.on('handshake', (negotiated) => {
        handshakeCompleted = true;
        this.negotiation = {
          kex: negotiated.kex,
          serverHostKey: negotiated.serverHostKey,
          cipher: negotiated.cs.cipher,
          mac: negotiated.cs.mac,
          hostKeyType: this.negotiation?.hostKeyType ?? negotiated.serverHostKey,
          fingerprint: this.negotiation?.fingerprint ?? '',
        };
      });

      client.on('keyboard-interactive', (name, instructions, _lang, prompts, finishAuth) => {
        pauseTimeout();
        void this.callbacks
          .promptAuth({
            title: name || 'Keyboard-interactive authentication',
            instructions: instructions || undefined,
            fields: prompts.map((prompt, index) => ({
              key: `p${index}`,
              label: prompt.prompt,
              // ssh2 leaves `echo` undefined when the server omits it; a prompt whose
              // echo flag is missing is a password prompt, so mask it.
              echo: prompt.echo === true,
            })),
          })
          .then((responses) => {
            resumeTimeout();
            if (responses === null) {
              finish({ kind: 'aborted', detail: 'Authentication cancelled.' });
              return;
            }
            finishAuth(responses);
          });
      });

      client.on('ready', () => {
        pauseTimeout();
        startKeepalive(client, () => this.transfers > 0);
        // Without this the OS holds small packets back to batch them, which costs ~40 ms on
        // every request to a server — each folder listing is four of them.
        client.setNoDelay(true);
        if (this.options.shell === false) {
          if (this.negotiation) this.callbacks.onConnected(this.negotiation);
          finish({ kind: 'ready' });
          return;
        }

        client.shell(
          { term: 'xterm-256color', cols: this.cols, rows: this.rows },
          (error, stream) => {
            if (error) {
              finish({
                kind: 'aborted',
                detail: `Connected, but the device refused a shell channel: ${error.message}`,
              });
              return;
            }
            this.stream = stream;
            stream.on('data', (chunk: Buffer) => this.callbacks.onData(chunk));
            stream.stderr.on('data', (chunk: Buffer) => this.callbacks.onData(chunk));
            stream.on('close', () => {
              const finishSession = () => {
                this.callbacks.onClosed('The device closed the session.');
                client.end();
              };
              if (this.transfers === 0 || this.disposed || this.dropped) {
                finishSession();
                return;
              }
              this.stream = null;
              this.afterTransfers = finishSession;
              this.callbacks.onNotice(
                'warn',
                'The device closed the shell. The connection stays open until the file transfer finishes.',
              );
            });
            if (this.negotiation) this.callbacks.onConnected(this.negotiation);
            finish({ kind: 'ready' });
          },
        );
      });

      client.on('error', (error) => {
        if (settled) this.dropped ??= error.message;
        finish({
          kind: 'failed',
          failure: classifySshError(error, handshakeCompleted),
          offer,
          raw: error,
        });
      });

      client.on('close', () => {
        // A shell session hears about a drop through its stream. A transfer-only
        // connection has no stream, so the client's own close is the only signal.
        if (settled) {
          this.dropped ??= 'the device closed it.';
          if (this.options.shell === false && !this.disposed) {
            this.callbacks.onClosed('The connection closed.');
          }
          return;
        }
        finish({
          kind: 'failed',
          failure: classifySshError(
            new Error('The connection closed during the handshake.'),
            handshakeCompleted,
          ),
          offer,
          raw: null,
        });
      });

      let acceptedKey: Buffer | null = null;

      resumeTimeout();
      client.connect({
        ...config,
        readyTimeout: 0,
        debug: (line: string) => collectRemoteOffer(offer, line),
        hostVerifier: (keyBlob: Buffer, callback: (ok: boolean) => void) => {
          // Servers renegotiate keys on long connections — OpenSSH after 64 GB with AES,
          // others after 1 GB or an hour — and ssh2 asks about the host key again each
          // time. That has to be answered on the spot: ssh2 mishandles a deferred answer
          // during a renegotiation and corrupts the connection mid-transfer. The key was
          // already accepted, so it only has to be the same one.
          if (acceptedKey) return acceptedKey.equals(keyBlob);
          const offeredKey = Buffer.from(keyBlob);
          const identity = identifyHostKey(keyBlob);
          this.negotiation = {
            ...(this.negotiation ?? {
              kex: '',
              serverHostKey: identity.keyType,
              cipher: '',
              mac: '',
            }),
            hostKeyType: identity.keyType,
            fingerprint: identity.fingerprint,
          } as NegotiatedAlgorithms;
          const endpoint = { address: this.target.address, port: this.target.port };
          pauseTimeout();
          void this.callbacks.verifyHostKey(identity, endpoint).then((accepted) => {
            resumeTimeout();
            if (!accepted) {
              finish({ kind: 'aborted', detail: 'Host key rejected — connection aborted.' });
            }
            if (accepted) acceptedKey = offeredKey;
            callback(accepted);
          });
          return undefined; // answered through the callback
        },
      } as ConnectConfig);
    });
  }
}
