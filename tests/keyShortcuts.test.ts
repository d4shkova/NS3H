import { describe, expect, it } from 'vitest';
import { fontStack, matchShortcut, type KeyLike } from '../src/renderer/terminals/shortcuts.js';

const key = (k: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...mods,
});

describe('app shortcuts', () => {
  it('leaves the keys a shell or a router CLI uses alone on Windows and Linux', () => {
    for (const k of ['f', 'w', 'c', 'v', 'r', 'a', 'e']) {
      expect(matchShortcut(key(k, { ctrlKey: true }), false)).toBeNull();
    }
  });

  it('uses Ctrl+Shift for find, close, copy and paste off macOS', () => {
    expect(matchShortcut(key('F', { ctrlKey: true, shiftKey: true }), false)).toBe('find');
    expect(matchShortcut(key('W', { ctrlKey: true, shiftKey: true }), false)).toBe('closeTab');
    expect(matchShortcut(key('C', { ctrlKey: true, shiftKey: true }), false)).toBe('copy');
    expect(matchShortcut(key('V', { ctrlKey: true, shiftKey: true }), false)).toBe('paste');
  });

  it('uses Command on macOS, and leaves Ctrl to the terminal', () => {
    expect(matchShortcut(key('f', { metaKey: true }), true)).toBe('find');
    expect(matchShortcut(key('w', { metaKey: true }), true)).toBe('closeTab');
    expect(matchShortcut(key('f', { ctrlKey: true }), true)).toBeNull();
    expect(matchShortcut(key('v', { metaKey: true }), true)).toBeNull();
  });

  it('zooms and switches tabs', () => {
    expect(matchShortcut(key('=', { ctrlKey: true }), false)).toBe('zoomIn');
    expect(matchShortcut(key('+', { ctrlKey: true, shiftKey: true }), false)).toBe('zoomIn');
    expect(matchShortcut(key('-', { metaKey: true }), true)).toBe('zoomOut');
    expect(matchShortcut(key('0', { ctrlKey: true }), false)).toBe('zoomReset');
    expect(matchShortcut(key('Tab', { ctrlKey: true }), true)).toBe('nextTab');
    expect(matchShortcut(key('Tab', { ctrlKey: true, shiftKey: true }), false)).toBe('prevTab');
  });

  it('builds a font stack that always ends in a monospace fallback', () => {
    expect(fontStack('Fira Code')).toMatch(/^'Fira Code', .*monospace$/);
    expect(fontStack('')).toMatch(/monospace$/);
  });
});
