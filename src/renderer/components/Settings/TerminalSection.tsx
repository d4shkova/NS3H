import { useEffect, useState } from 'react';
import { useConfig } from '@renderer/stores/config.js';
import { MAX_FONT_SIZE, MIN_FONT_SIZE } from '@renderer/terminals/shortcuts.js';
import styles from '../Forms/form.module.css';
import own from './SettingsView.module.css';

const MAC = /Mac/i.test(navigator.userAgent);
const MOD = MAC ? '⌘' : 'Ctrl+Shift+';
const ZOOM = MAC ? '⌘' : 'Ctrl+';

/** Fonts commonly installed with a terminal or an editor; any other name can be typed. */
const FONT_SUGGESTIONS = [
  'JetBrains Mono',
  'SF Mono',
  'Menlo',
  'Monaco',
  'Cascadia Mono',
  'Consolas',
  'Fira Code',
  'Source Code Pro',
  'DejaVu Sans Mono',
  'Ubuntu Mono',
  'Courier New',
];

/**
 * A number box that saves when it is left or Enter is pressed, not on every keystroke —
 * typing "14" should not resize every terminal to 1 on the way.
 */
function NumberSetting({
  id,
  value,
  min,
  max,
  onCommit,
}: {
  id: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
}): JSX.Element {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const parsed = Number.parseInt(text, 10);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, parsed));
    setText(String(clamped));
    if (clamped !== value) onCommit(clamped);
  };
  return (
    <input
      id={id}
      type="number"
      min={min}
      max={max}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commit();
      }}
    />
  );
}

export function TerminalSection(): JSX.Element {
  const settings = useConfig((state) => state.snapshot.settings);
  const saveSettings = useConfig((state) => state.saveSettings);
  const [font, setFont] = useState(settings.fontFamily);
  useEffect(() => setFont(settings.fontFamily), [settings.fontFamily]);

  const commitFont = () => {
    const trimmed = font.trim();
    if (trimmed && trimmed !== settings.fontFamily) void saveSettings({ fontFamily: trimmed });
    else setFont(settings.fontFamily);
  };

  return (
    <>
      <div className={styles.section}>
        <div className={styles.sectionTitle}>Text</div>
        <div className={styles.field}>
          <label htmlFor="fontFamily">Font</label>
          <input
            id="fontFamily"
            list="terminal-fonts"
            value={font}
            onChange={(event) => setFont(event.target.value)}
            onBlur={commitFont}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitFont();
            }}
          />
          <datalist id="terminal-fonts">
            {FONT_SUGGESTIONS.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          <p className={styles.hint}>
            Any monospaced font installed on this computer. One that is missing falls back
            to the default.
          </p>
        </div>
        <div className={styles.row}>
          <div className={styles.field}>
            <label htmlFor="fontSize">Font size</label>
            <NumberSetting
              id="fontSize"
              value={settings.fontSize}
              min={MIN_FONT_SIZE}
              max={MAX_FONT_SIZE}
              onCommit={(fontSize) => void saveSettings({ fontSize })}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="scrollback">Scrollback lines</label>
            <NumberSetting
              id="scrollback"
              value={settings.scrollback}
              min={100}
              max={1_000_000}
              onCommit={(scrollback) => void saveSettings({ scrollback })}
            />
          </div>
        </div>
        <p className={own.hint}>
          {ZOOM}+ and {ZOOM}− change the size from a session, {ZOOM}0 resets it. Scrollback is
          how far back each session keeps; a very large number uses more memory per tab.
        </p>
      </div>

      <div className={styles.section}>
        <div className={styles.sectionTitle}>Copy and paste</div>
        <p className={own.status}>
          Selecting text in a session copies it. Right-click pastes
          {MAC ? ', as does ⌘V.' : ', as does Ctrl+Shift+V; Ctrl+Shift+C copies.'}
        </p>
        <label className={own.toggle}>
          <input
            type="checkbox"
            checked={settings.pasteWarnMultiline}
            onChange={(event) => void saveSettings({ pasteWarnMultiline: event.target.checked })}
          />
          Warn before pasting more than one line
        </label>
        <p className={own.hint}>
          A multi-line paste runs each line as it arrives. With the warning off, it is sent
          straight to the device.
        </p>
      </div>

      <div className={styles.section}>
        <div className={styles.sectionTitle}>Connection</div>
        <label className={own.toggle}>
          <input
            type="checkbox"
            checked={settings.autoReconnect}
            onChange={(event) => void saveSettings({ autoReconnect: event.target.checked })}
          />
          Reconnect automatically when a session drops
        </label>
        <p className={own.hint}>
          Tries again every 10 seconds for about five minutes — long enough for most devices
          to reload. Only sessions that had connected are retried. Press any key in the
          session to stop it.
        </p>
      </div>

      <div className={styles.section}>
        <div className={styles.sectionTitle}>Shortcuts</div>
        <p className={own.hint}>
          {MOD}F find · {MOD}W close tab · Ctrl+Tab / Ctrl+Shift+Tab switch tabs · {ZOOM}+ / {ZOOM}− /{' '}
          {ZOOM}0 text size
          {MAC ? '' : ' · Ctrl+Shift+C copy · Ctrl+Shift+V paste'}
        </p>
      </div>
    </>
  );
}
