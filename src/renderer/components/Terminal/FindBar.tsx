import { useEffect, useRef, useState } from 'react';
import type { ISearchOptions } from '@xterm/addon-search';
import { terminals } from '@renderer/terminals/registry.js';
import styles from './FindBar.module.css';

const DECORATIONS: ISearchOptions['decorations'] = {
  matchBackground: '#6E5A1E',
  matchBorder: '#6E5A1E',
  matchOverviewRuler: '#D7B24A',
  activeMatchBackground: '#FF9632',
  activeMatchBorder: '#FFFFFF',
  activeMatchColorOverviewRuler: '#FF9632',
};

/**
 * Find in the active session's scrollback — Cmd+F on macOS, Ctrl+Shift+F elsewhere.
 * Enter goes to the next match, Shift+Enter to the previous, Escape closes.
 */
export function FindBar({ sessionId, onClose }: { sessionId: string; onClose: () => void }): JSX.Element {
  const [term, setTerm] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [results, setResults] = useState<{ index: number; count: number } | null>(null);
  const input = useRef<HTMLInputElement | null>(null);

  const search = terminals.get(sessionId)?.search;

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [sessionId]);

  useEffect(() => {
    if (!search) return undefined;
    const subscription = search.onDidChangeResults((event) =>
      setResults({ index: event.resultIndex, count: event.resultCount }),
    );
    return () => {
      subscription.dispose();
      search.clearDecorations();
    };
  }, [search]);

  const options = (incremental: boolean): ISearchOptions => ({
    caseSensitive,
    incremental,
    decorations: DECORATIONS,
  });

  const next = (incremental = false) => {
    if (!search) return;
    if (!term) {
      search.clearDecorations();
      setResults(null);
      return;
    }
    search.findNext(term, options(incremental));
  };
  const previous = () => {
    if (search && term) search.findPrevious(term, options(false));
  };

  // Searching as you type, from where the last match was.
  useEffect(() => {
    next(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [term, caseSensitive]);

  const close = () => {
    search?.clearDecorations();
    onClose();
    terminals.focus(sessionId);
  };

  const summary =
    !term || !results
      ? ''
      : results.count === 0
        ? 'No matches'
        : results.index < 0
          ? `${results.count}+ matches`
          : `${results.index + 1} of ${results.count}`;

  return (
    <div className={styles.bar} role="search">
      <input
        ref={input}
        className={styles.input}
        value={term}
        placeholder="Find in session"
        aria-label="Find in session"
        onChange={(event) => setTerm(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            if (event.shiftKey) previous();
            else next();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            close();
          }
        }}
      />
      <span className={styles.count}>{summary}</span>
      <button
        type="button"
        className={`${styles.button} ${caseSensitive ? styles.on : ''}`}
        aria-pressed={caseSensitive}
        title="Match case"
        onClick={() => setCaseSensitive((value) => !value)}
      >
        Aa
      </button>
      <button type="button" className={styles.button} title="Previous (Shift+Enter)" onClick={previous}>
        ↑
      </button>
      <button type="button" className={styles.button} title="Next (Enter)" onClick={() => next()}>
        ↓
      </button>
      <button type="button" className={styles.button} title="Close (Esc)" onClick={close}>
        ✕
      </button>
    </div>
  );
}
