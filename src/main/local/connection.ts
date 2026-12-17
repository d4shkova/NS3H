import { homedir } from 'node:os';
import type { IPty } from '@lydell/node-pty';
import type { NoticeLevel } from '@shared/types.js';

export interface LocalCallbacks {
  onData(chunk: Buffer): void;
  onConnected(): void;
  onClosed(detail: string): void;
  onError(detail: string): void;
  onNotice(level: NoticeLevel, text: string): void;
}

/**
 * The shell this computer would give a new terminal window: $SHELL on macOS and Linux,
 * PowerShell on Windows (falling back to cmd if it is missing).
 */
export function defaultShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[] } {
  if (platform === 'win32') {
    return { file: 'powershell.exe', args: ['-NoLogo'] };
  }
  const file = env.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  // A login shell reads the profile, as Terminal.app and most Linux terminals do.
  return { file, args: ['-l'] };
}

/** node-pty is native, so it is loaded on first use rather than at startup. */
let pending: Promise<typeof import('@lydell/node-pty')> | null = null;
function loadPty(): Promise<typeof import('@lydell/node-pty')> {
  pending ??= import('@lydell/node-pty');
  return pending;
}

/** A shell on this computer, in a pseudo-terminal, behind the same shape as a device. */
export class LocalConnection {
  private pty: IPty | null = null;
  private disposed = false;
  private cols = 80;
  private rows = 24;

  constructor(private readonly callbacks: LocalCallbacks) {}

  open(): void {
    void loadPty().then(
      (module) => {
        if (!this.disposed) this.start(module);
      },
      (error: unknown) => {
        this.callbacks.onError(
          `Local terminal support could not be loaded: ${(error as Error).message}. ` +
            'This build may be missing its native terminal binding.',
        );
      },
    );
  }

  private start(module: typeof import('@lydell/node-pty')): void {
    const shell = defaultShell();
    let pty: IPty;
    try {
      pty = this.spawn(module, shell.file, shell.args);
    } catch (error) {
      if (process.platform !== 'win32') {
        this.callbacks.onError(`Could not start ${shell.file}: ${(error as Error).message}`);
        return;
      }
      try {
        pty = this.spawn(module, 'cmd.exe', []);
      } catch (fallback) {
        this.callbacks.onError(`Could not start a shell: ${(fallback as Error).message}`);
        return;
      }
    }

    this.pty = pty;
    pty.onData((data) => this.callbacks.onData(Buffer.from(data, 'utf8')));
    pty.onExit(({ exitCode }) => {
      this.pty = null;
      if (this.disposed) return;
      this.callbacks.onClosed(`The shell exited (code ${exitCode}).`);
    });
    this.callbacks.onConnected();
  }

  private spawn(module: typeof import('@lydell/node-pty'), file: string, args: string[]): IPty {
    const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    return module.spawn(file, args, {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: homedir(),
      env: env as Record<string, string>,
    });
  }

  write(data: string): void {
    this.pty?.write(data);
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    try {
      this.pty?.resize(cols, rows);
    } catch {
      // The shell can exit between the resize being asked for and arriving.
    }
  }

  close(): void {
    this.disposed = true;
    const pty = this.pty;
    this.pty = null;
    try {
      pty?.kill();
    } catch {
      // Already gone.
    }
  }
}
