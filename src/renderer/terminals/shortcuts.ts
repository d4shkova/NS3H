/**
 * The app's keyboard shortcuts, decided in one place so the terminal knows which keys
 * to let through to the app instead of sending them to the device.
 *
 * Terminal keys win wherever there is a clash. On Windows and Linux, Ctrl+F, Ctrl+W,
 * Ctrl+C and Ctrl+V all mean something to a shell or a router CLI (forward a character,
 * delete a word, interrupt, quoted insert), so the app takes Ctrl+Shift+… the way other
 * terminal emulators do. On macOS the Command key is free, so it is Cmd+….
 */

export type ShortcutAction =
  | 'find'
  | 'closeTab'
  | 'nextTab'
  | 'prevTab'
  | 'zoomIn'
  | 'zoomOut'
  | 'zoomReset'
  | 'copy'
  | 'paste';

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function matchShortcut(event: KeyLike, mac: boolean): ShortcutAction | null {
  const key = event.key.toLowerCase();
  if (event.altKey) return null;

  // Tab switching is the same everywhere.
  if (event.ctrlKey && !event.metaKey) {
    if (key === 'tab') return event.shiftKey ? 'prevTab' : 'nextTab';
    if (key === 'pagedown') return 'nextTab';
    if (key === 'pageup') return 'prevTab';
  }

  // Zoom: Cmd on macOS, Ctrl elsewhere. `+` arrives with Shift on most layouts.
  const zoomModifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (zoomModifier) {
    if (key === '=' || key === '+') return 'zoomIn';
    if (key === '-' || key === '_') return 'zoomOut';
    if (key === '0' && !event.shiftKey) return 'zoomReset';
  }

  if (mac) {
    if (!event.metaKey || event.ctrlKey) return null;
    // Cmd+C and Cmd+V are left to the Edit menu; the paste is caught on its way in.
    if (key === 'f' && !event.shiftKey) return 'find';
    if (key === 'w' && !event.shiftKey) return 'closeTab';
    return null;
  }

  if (!event.ctrlKey || event.metaKey || !event.shiftKey) return null;
  switch (key) {
    case 'f':
      return 'find';
    case 'w':
      return 'closeTab';
    case 'c':
      return 'copy';
    case 'v':
      return 'paste';
    default:
      return null;
  }
}

/** Font size bounds — the same as the settings store clamps to. */
export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 32;
export const DEFAULT_FONT_SIZE = 13;

/** The terminal font, with fallbacks for a family that is not installed. */
export function fontStack(family: string): string {
  const fallbacks = "'JetBrains Mono', 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace";
  const trimmed = family.trim();
  if (!trimmed) return fallbacks;
  return `'${trimmed.replace(/'/g, '')}', ${fallbacks}`;
}
