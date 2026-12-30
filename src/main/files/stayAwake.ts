import { powerSaveBlocker } from 'electron';

let active = 0;
let blocker: number | null = null;

/**
 * Runs a transfer with the computer kept from going to sleep. A large one runs for hours
 * with nobody at the keyboard, and sleep drops the connection under it. The display may
 * still turn off.
 */
export async function stayAwake<T>(run: () => Promise<T>): Promise<T> {
  active += 1;
  blocker ??= powerSaveBlocker.start('prevent-app-suspension');
  try {
    return await run();
  } finally {
    active -= 1;
    if (active === 0 && blocker !== null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
  }
}
