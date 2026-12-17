import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, Menu, app, dialog, shell } from 'electron';
import {
  closeAllSessions,
  flushAllLogs,
  initialiseLock,
  liveSessionCount,
  registerIpc,
} from './ipc/index.js';
import { dhShim } from './ssh/ssh2.js';
import { flushWithDeadline } from './lifecycle.js';

const dirname = fileURLToPath(new URL('.', import.meta.url));
const isMac = process.platform === 'darwin';

/** Set once the user has agreed to drop their sessions, so they are asked only once. */
let leavingConfirmed = false;

/**
 * Asks before a quit or a window close cuts off live sessions. A switch mid-change or a
 * console mid-recovery should not be lost to a stray click on the close button.
 */
function confirmLeaving(window: BrowserWindow | null): boolean {
  if (leavingConfirmed) return true;
  const count = liveSessionCount();
  if (count === 0) return true;
  const options = {
    type: 'warning' as const,
    buttons: ['Quit', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: count === 1 ? 'A session is still open.' : `${count} sessions are still open.`,
    detail: 'Quitting disconnects them. Their logs are saved.',
  };
  const choice = window
    ? dialog.showMessageBoxSync(window, options)
    : dialog.showMessageBoxSync(options);
  leavingConfirmed = choice === 0;
  return leavingConfirmed;
}

/**
 * The application menu, set on purpose rather than left to Electron's default.
 *
 * The default binds Ctrl/Cmd+R to reload — which throws away every session in the
 * window — and Ctrl/Cmd+W to close it, and both are keys people press in a shell all
 * day. macOS needs a menu for Cmd+C / Cmd+V / Quit to exist at all; elsewhere the window
 * has no menu bar, so there is no menu.
 */
function installMenu(): void {
  if (process.env.ELECTRON_RENDERER_URL) return; // dev keeps reload and devtools
  if (!isMac) {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      {
        label: 'Window',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          { role: 'togglefullscreen' },
          { type: 'separator' },
          // Cmd+W closes the session tab, inside the app.
          { role: 'close', accelerator: 'Cmd+Shift+W' },
        ],
      },
    ]),
  );
}

function createWindow(): BrowserWindow {
  leavingConfirmed = false;
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    show: false,
    backgroundColor: '#0A0A0B',
    // §6.1 — hiddenInset on macOS, a matching custom title bar elsewhere.
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 14 } }
      : { frame: false }),
    ...(isMac ? { vibrancy: 'sidebar' as const } : {}),
    // Lets the first click on a background window reach the page, so a drag that starts
    // the moment the user comes back from another app selects (and copies) text instead
    // of only bringing the window forward. macOS only; other platforms already do this.
    acceptFirstMouse: true,
    webPreferences: {
      preload: join(dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.once('ready-to-show', () => window.show());

  window.on('close', (event) => {
    if (!confirmLeaving(window)) event.preventDefault();
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  const devServer = process.env.ELECTRON_RENDERER_URL;
  if (devServer) {
    void window.loadURL(devServer);
  } else {
    void window.loadFile(join(dirname, '../renderer/index.html'));
  }

  return window;
}

app.whenReady().then(() => {
  if (dhShim.patched.length > 0) {
    console.log(
      `NS3H: restored DH groups this runtime is missing — ${dhShim.patched.join(', ')}`,
    );
  }
  registerIpc();
  installMenu();
  // Read before the window exists: the app has to come up already sealed, rather than
  // painting itself and then deciding.
  void initialiseLock().finally(() => createWindow());

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});

let quitting = false;

/**
 * §5.3 — logs flush on session close and on app quit. Quit is deferred until the
 * buffers are on disk, otherwise the last couple of seconds of a session are lost.
 *
 * The second `quit` is scheduled with `setImmediate` rather than called outright. This
 * handler has just cancelled a termination the OS is still processing, and a `quit`
 * raised from inside that dispatch is dropped — on macOS the app then simply stays up,
 * and the user has to ask a second time to get the quit that already ran its flush.
 * Handing it to the next turn of the loop lets the cancellation finish first, so one
 * Quit is one quit.
 */
app.on('before-quit', (event) => {
  if (quitting) return; // the flush has already run — let this one through
  event.preventDefault();
  if (!confirmLeaving(BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null)) {
    return;
  }
  quitting = true;
  void flushWithDeadline(flushAllLogs).then(() => {
    closeAllSessions();
    setImmediate(() => app.quit());
  });
});
