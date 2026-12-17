import type { SessionStatus } from '@shared/types.js';
import { ansi } from '@renderer/components/Terminal/theme.js';
import { terminals } from '@renderer/terminals/registry.js';
import { useConfig } from './config.js';
import { useSessions } from './sessions.js';

/** How long to wait between tries, and how many to make: about five minutes in all. */
export const RECONNECT_DELAY_MS = 10_000;
export const RECONNECT_ATTEMPTS = 30;

interface Pending {
  timer: ReturnType<typeof setTimeout> | null;
  attempt: number;
}

/** Sessions that reached "connected" at least once — only those are redialled. */
const established = new Set<string>();
const pending = new Map<string, Pending>();

/**
 * Redials a session that dropped, when Settings asks for it — a switch reloading, a link
 * flapping, a console server restarting.
 *
 * Only a session that had connected is retried, so a typo in an address or a refused
 * password does not loop. Each try waits ten seconds and says so in the terminal; any
 * key pressed in the meantime stops it, which is also how "I typed exit on purpose"
 * is told apart from a drop.
 */
export function noteSessionStatus(sessionId: string, status: SessionStatus): void {
  if (status === 'connected') {
    established.add(sessionId);
    stop(sessionId);
    return;
  }
  if (status === 'connecting') {
    const entry = pending.get(sessionId);
    if (entry?.timer) clearTimeout(entry.timer);
    if (entry) entry.timer = null;
    return;
  }
  if (status !== 'closed' && status !== 'error') return;
  if (!established.has(sessionId)) return;
  if (!useConfig.getState().snapshot.settings.autoReconnect) return;
  const tab = useSessions.getState().tabs.find((entry) => entry.id === sessionId);
  // A local shell that ends was exited, not dropped: there is nothing to redial.
  if (!tab || tab.protocol === 'local') return;
  schedule(sessionId);
}

function schedule(sessionId: string): void {
  const previous = pending.get(sessionId);
  if (previous?.timer) return;
  const attempt = (previous?.attempt ?? 0) + 1;
  if (attempt > RECONNECT_ATTEMPTS) {
    terminals.write(sessionId, ansi.warn('Auto-reconnect gave up. Use Reconnect on the tab to try again.'));
    forget(sessionId);
    return;
  }

  const seconds = Math.round(RECONNECT_DELAY_MS / 1000);
  terminals.write(
    sessionId,
    ansi.info(
      `Reconnecting in ${seconds}s (attempt ${attempt} of ${RECONNECT_ATTEMPTS}) — press any key to cancel.`,
    ),
  );
  const timer = setTimeout(() => {
    const entry = pending.get(sessionId);
    if (entry) entry.timer = null;
    const tab = useSessions.getState().tabs.find((candidate) => candidate.id === sessionId);
    if (!tab || tab.status === 'connected' || tab.status === 'connecting') return;
    void useSessions.getState().reconnect(sessionId, { background: true });
  }, RECONNECT_DELAY_MS);
  pending.set(sessionId, { timer, attempt });
}

/** A key pressed in a session that is waiting to be redialled cancels the redial. */
export function cancelOnInput(sessionId: string): boolean {
  const entry = pending.get(sessionId);
  if (!entry?.timer) return false;
  forget(sessionId);
  terminals.write(sessionId, ansi.info('Auto-reconnect cancelled.'));
  return true;
}

/** The tab has gone; nothing more to do for it. */
export function forget(sessionId: string): void {
  stop(sessionId);
  established.delete(sessionId);
}

function stop(sessionId: string): void {
  const entry = pending.get(sessionId);
  if (entry?.timer) clearTimeout(entry.timer);
  pending.delete(sessionId);
}
