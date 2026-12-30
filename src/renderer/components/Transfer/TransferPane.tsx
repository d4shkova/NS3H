import { useCallback, useEffect, useState } from 'react';
import type {
  LocalEntry,
  RemoteCapabilities,
  RemoteEntry,
  TransferEvent,
} from '@shared/transfer.js';
import { sourceIdFor, useTransfers, type TransferTab } from '@renderer/stores/transfers.js';
import { FileMenu, type FileMenuItem, type FileMenuState } from './FileMenu.js';
import { FileDialog, type FileDialogState } from './FileDialog.js';
import { SizeDialog, type SizeDialogState } from './SizeDialog.js';
import { formatBytes, modeProblem, nameProblem, octalFromPermissions } from './fileActions.js';
import { complete, splitForCompletion, type PathCandidate } from './pathComplete.js';
import styles from './TransferView.module.css';

/**
 * A remote side that cannot be listed is still usable: SCP has no listing operation, and
 * the `ls` NS3H falls back to does not exist on a switch. The pane then works from a path
 * the user types, which is how anyone moves a firmware image anyway.
 */
function isNotBrowsable(message: string): boolean {
  return /cannot list|not a directory listing/i.test(message);
}

/**
 * The current folder, shown as text until clicked; then an input the user can type a
 * folder into. Enter goes there, Escape or clicking away puts the old path back, and Tab
 * completes a folder name — several matches show as a list to pick from.
 */
function PathField({
  path,
  placeholder,
  onGo,
  list,
}: {
  path: string;
  placeholder?: string;
  onGo: (path: string) => void;
  list: (dir: string) => Promise<PathCandidate[]>;
}): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const [matches, setMatches] = useState<string[]>([]);

  const close = () => {
    setDraft(null);
    setMatches([]);
  };

  const tab = async (text: string) => {
    const parts = splitForCompletion(text);
    if (!parts) return;
    try {
      const result = complete(text, await list(parts.dir));
      setDraft((current) => (current === text ? result.text : current));
      setMatches(result.matches);
    } catch {
      // A folder that cannot be listed simply does not complete.
      setMatches([]);
    }
  };

  if (draft === null) {
    return (
      <div
        className={`${styles.path} ${styles.pathEditable}`}
        title={`${path} — click to type a folder`}
        tabIndex={0}
        role="button"
        onClick={() => setDraft(path)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setDraft(path);
          }
        }}
      >
        {path || placeholder}
      </div>
    );
  }

  const pick = (name: string) => {
    const parts = splitForCompletion(draft);
    if (!parts) return;
    const text = parts.prefix + name + parts.separator;
    setDraft(text);
    setMatches([]);
  };

  return (
    <div className={styles.pathEditWrap}>
      <input
        className={`${styles.path} ${styles.pathInput}`}
        value={draft}
        autoFocus
        spellCheck={false}
        onFocus={(event) => event.target.select()}
        onChange={(event) => {
          setDraft(event.target.value);
          setMatches([]);
        }}
        onBlur={close}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            const typed = draft.trim();
            close();
            if (typed && typed !== path) onGo(typed);
          } else if (event.key === 'Escape') {
            close();
          } else if (event.key === 'Tab') {
            event.preventDefault();
            void tab(draft);
          }
        }}
      />
      {matches.length > 0 && (
        <ul className={styles.pathMatches}>
          {matches.map((name) => (
            <li
              key={name}
              // mousedown, not click: a click would blur the input and close it first.
              onMouseDown={(event) => {
                event.preventDefault();
                pick(name);
              }}
            >
              {name}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The dual pane for one open transfer: this computer on the left, the remote side on the
 * right. One of these per tab, and the tab is what remembers where it was — a pane is
 * remounted every time the user looks at another tab or another screen.
 */
export function TransferPane({ tab }: { tab: TransferTab }): JSX.Element {
  const patch = useTransfers((state) => state.patch);
  const sourceId = sourceIdFor(tab);

  const [local, setLocal] = useState<{ path: string; entries: LocalEntry[] }>({
    path: '',
    entries: [],
  });
  const [remote, setRemote] = useState<RemoteEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  const [manualPath, setManualPath] = useState('');
  const [transfers, setTransfers] = useState<TransferEvent[]>([]);
  const [menu, setMenu] = useState<FileMenuState | null>(null);
  const [dialog, setDialog] = useState<FileDialogState | null>(null);
  const [sizing, setSizing] = useState<SizeDialogState | null>(null);
  /**
   * The one highlighted row, on either side. Its actions are laid out as buttons under
   * the panes — the same list the right-click menu offers, without having to know to
   * right-click.
   */
  const [selected, setSelected] = useState<{ side: 'local' | 'remote'; path: string } | null>(
    null,
  );
  /**
   * What this connection can do beyond listing and transferring. Nothing until the far
   * end has answered, so a menu opened in that moment offers only what always works.
   */
  const [can, setCan] = useState<RemoteCapabilities>({
    rename: false,
    remove: false,
    chmod: false,
    mkdir: false,
  });
  /**
   * How many transfers are in flight, not whether one is. Dropping a second batch while
   * the first is still going is legitimate, and a plain boolean would let whichever
   * finished first re-enable the arrows under the one still running.
   */
  const [active, setActive] = useState(0);
  const busy = active > 0;
  const started = () => setActive((count) => count + 1);
  const finished = () => setActive((count) => count - 1);

  const loadLocal = useCallback(async (path: string) => {
    try {
      setLocal(await window.ns3h.transfer.localList(path));
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, []);

  const loadRemote = useCallback(
    async (path: string) => {
      try {
        setRemote(await window.ns3h.transfer.remoteList(sourceId, path));
        patch(tab.key, { path, browsable: true });
        setError(null);
      } catch (cause) {
        const message = (cause as Error).message;
        if (isNotBrowsable(message)) {
          // Not a failure to report as one: the pane switches to typed paths, keeps the
          // path the user asked for, and both directions still work.
          setRemote([]);
          patch(tab.key, { path, browsable: false });
          setError(null);
          return;
        }
        setError(message);
      }
    },
    [sourceId, patch, tab.key],
  );

  useEffect(() => {
    void loadLocal('');
  }, [loadLocal]);

  // The tab remembers where it was; only a tab that has never been opened asks the far
  // end where to start.
  useEffect(() => {
    let current = true;

    if (tab.path) {
      void loadRemote(tab.path);
      return () => {
        current = false;
      };
    }

    void window.ns3h.transfer
      .remoteHome(sourceId)
      .then((home) => {
        if (current) void loadRemote(home);
      })
      .catch((cause: Error) => {
        if (current) setError(cause.message);
      });
    return () => {
      current = false;
    };
    // Deliberately keyed on the source alone: re-running this on every path change would
    // fight the user's own navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceId]);

  useEffect(() => {
    return window.ns3h.transfer.onProgress((event) => {
      // Every pane hears every transfer; only its own belong on its strip.
      if (event.sessionId !== sourceId) return;
      setTransfers((current) => {
        const rest = current.filter((entry) => entry.id !== event.id);
        // Finished transfers linger briefly so the result is readable.
        return [...rest, event].slice(-4);
      });
      if (event.status === 'done') {
        void loadLocal(local.path);
        if (tab.path) void loadRemote(tab.path);
      }
    });
  }, [loadLocal, loadRemote, local.path, sourceId, tab.path]);

  // Asked once per connection: what a protocol can do does not change while it is open.
  useEffect(() => {
    let current = true;
    void window.ns3h.transfer
      .capabilities(sourceId)
      .then((reported) => {
        if (current) setCan(reported);
      })
      .catch(() => {
        // A connection that cannot answer gets the menu it would have had before any of
        // this existed: download, upload, and navigation.
        if (current) setCan({ rename: false, remove: false, chmod: false, mkdir: false });
      });
    return () => {
      current = false;
    };
  }, [sourceId]);

  /** Whole folders go over SFTP only: SCP and SMB here move one file at a time. */
  const foldersSupported = tab.protocol === 'sftp' && !(tab.kind === 'session' && tab.mode === 'scp');

  /**
   * Asks before a transfer replaces something already there. Only what the panes are
   * showing can be checked, which is exactly where the transfer is going.
   */
  const confirmOverwrite = (names: string[], where: string, run: () => void) => {
    if (names.length === 0) {
      run();
      return;
    }
    const list = names.length <= 5 ? names.join(', ') : `${names.slice(0, 5).join(', ')} and ${names.length - 5} more`;
    setDialog({
      title: names.length === 1 ? `Replace ${names[0]}?` : `Replace ${names.length} items?`,
      body:
        `${list} already ${names.length === 1 ? 'exists' : 'exist'} in ${where}. ` +
        `Replacing overwrites ${names.length === 1 ? 'it' : 'them'} — a folder is merged ` +
        'file by file.',
      confirmLabel: 'Replace',
      danger: true,
      onConfirm: async () => run(),
    });
  };

  const download = (entry: RemoteEntry) => {
    const clash = local.entries.some((existing) => existing.name === entry.name);
    confirmOverwrite(clash ? [entry.name] : [], local.path, () => void downloadNow(entry));
  };

  const uploadPaths = (paths: string[]) => {
    if (paths.length === 0 || !tab.path) return;
    const names = paths.map((path) => path.split(/[\\/]/).pop() ?? path);
    const clashes = tab.browsable
      ? names.filter((name) => remote.some((existing) => existing.name === name))
      : [];
    confirmOverwrite(clashes, tab.path, () => void uploadNow(paths));
  };

  const downloadNow = async (entry: RemoteEntry) => {
    started();
    setError(null);
    try {
      await window.ns3h.transfer.download(sourceId, entry.path, local.path);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      finished();
    }
  };

  /**
   * Sends files to whatever directory the remote pane is showing. One at a time: the
   * progress strip holds a handful of rows, and a device being handed four firmware
   * images at once is not faster for it.
   */
  const uploadNow = async (paths: string[]) => {
    started();
    setError(null);
    const failures: string[] = [];

    for (const path of paths) {
      try {
        await window.ns3h.transfer.upload(sourceId, path, tab.path);
      } catch (cause) {
        // One file failing does not cancel the rest — a folder among the dropped files
        // is the usual reason, and the others are still worth sending.
        failures.push(`${path.split(/[\\/]/).pop()}: ${(cause as Error).message}`);
      }
    }

    if (failures.length > 0) setError(failures.join('\n'));
    finished();
  };

  /**
   * A drop from outside the app. Electron 32 removed `File.path`, so the preload resolves
   * each one through `webUtils`; anything without a path on disk — dragged text, a URL,
   * an image from a web page — has nothing to send and says so.
   */
  const dropFiles = async (event: React.DragEvent) => {
    event.preventDefault();
    setDropping(false);

    const dropped = [...event.dataTransfer.files];
    if (dropped.length === 0) return;

    const paths = dropped.map((file) => window.ns3h.transfer.pathForFile(file)).filter(Boolean);
    if (paths.length === 0) {
      setError(
        'That drop carried no file from disk — dragged text, a link, or an image from a ' +
          'web page has nothing to upload. Drag a file from a file manager instead.',
      );
      return;
    }

    uploadPaths(paths);
  };

  const refreshRemote = () => {
    if (tab.path) void loadRemote(tab.path);
  };

  /**
   * Runs one file operation and reloads the pane behind it.
   *
   * The failure is thrown on rather than caught: the dialog that asked for the name is
   * still open, and showing it there — beside the box that needs the change — beats
   * closing it and putting the reason at the top of the pane.
   */
  const operate = async (run: () => Promise<void>) => {
    await run();
    refreshRemote();
  };

  const renameEntry = (entry: RemoteEntry) =>
    setDialog({
      title: `Rename ${entry.name}`,
      input: {
        label: 'New name',
        value: entry.name,
        validate: nameProblem,
        hint: 'The entry keeps the directory it is in.',
      },
      confirmLabel: 'Rename',
      onConfirm: (name) =>
        operate(() => window.ns3h.transfer.rename(sourceId, entry.path, name)),
    });

  const chmodEntry = (entry: RemoteEntry) =>
    setDialog({
      title: `Permissions for ${entry.name}`,
      body: entry.permissions ? `Currently ${entry.permissions}.` : undefined,
      input: {
        label: 'Mode',
        value: octalFromPermissions(entry.permissions),
        placeholder: '644',
        validate: modeProblem,
        hint: 'Octal, as in 644 for rw-r--r-- or 755 for rwxr-xr-x.',
      },
      confirmLabel: 'Apply',
      onConfirm: (mode) => operate(() => window.ns3h.transfer.chmod(sourceId, entry.path, mode)),
    });

  const deleteEntry = (entry: RemoteEntry) =>
    setDialog({
      title: `Delete ${entry.name}?`,
      body: entry.directory
        ? `${entry.path} is deleted from the device. A directory has to be empty first — ` +
          'nothing here deletes a tree.'
        : `${entry.path} is deleted from the device. There is no undo and no recycle bin.`,
      confirmLabel: 'Delete',
      danger: true,
      onConfirm: () =>
        operate(() => window.ns3h.transfer.remove(sourceId, entry.path, entry.directory)),
    });

  const newFolder = () =>
    setDialog({
      title: 'New folder',
      body: `Created in ${tab.path}.`,
      input: { label: 'Name', value: '', validate: nameProblem },
      confirmLabel: 'Create',
      onConfirm: (name) => operate(() => window.ns3h.transfer.mkdir(sourceId, tab.path, name)),
    });

  /** What can be done to one entry on the device side. */
  const remoteEntryItems = (entry: RemoteEntry): FileMenuItem[] => {
    const items: FileMenuItem[] = [];
    if (entry.directory) {
      items.push({ label: 'Open', onSelect: () => void loadRemote(entry.path) });
      if (foldersSupported) {
        items.push({
          label: 'Download folder to this computer',
          disabled: busy,
          onSelect: () => download(entry),
        });
      }
    } else {
      items.push({
        label: 'Download to this computer',
        disabled: busy,
        onSelect: () => download(entry),
      });
    }
    items.push({
      label: 'Check size',
      onSelect: () =>
        setSizing({
          ...entry,
          measure: () =>
            window.ns3h.transfer.remoteMeasure(sourceId, entry.path, entry.directory),
        }),
    });
    if (can.rename) items.push({ label: 'Rename…', onSelect: () => renameEntry(entry) });
    if (can.chmod) {
      items.push({ label: 'Change permissions…', onSelect: () => chmodEntry(entry) });
    }
    if (can.remove) {
      items.push({ label: 'Delete…', danger: true, onSelect: () => deleteEntry(entry) });
    }
    items.push({
      label: 'Copy path',
      separated: true,
      onSelect: () => void window.ns3h.clipboard.write(entry.path),
    });
    return items;
  };

  /** The menu for a row on the device side, or for the empty space around the rows. */
  const remoteMenu = (event: React.MouseEvent, entry?: RemoteEntry) => {
    event.preventDefault();
    event.stopPropagation();
    if (entry) setSelected({ side: 'remote', path: entry.path });

    const items: FileMenuItem[] = entry ? remoteEntryItems(entry) : [];

    // Not on a side that cannot be listed: SCP reports these because it has a shell to
    // run them in, and a device with no `ls` has none of the rest of them either.
    const canCreate = can.mkdir && tab.path !== '' && tab.browsable;
    if (canCreate) items.push({ label: 'New folder…', separated: !entry, onSelect: newFolder });
    items.push({ label: 'Refresh', separated: !entry && !canCreate, onSelect: refreshRemote });

    setMenu({ x: event.clientX, y: event.clientY, subject: entry?.path ?? tab.path, items });
  };

  const refreshLocal = () => void loadLocal(local.path);

  /** Runs one operation on this computer and reloads its pane. Failures stay in the dialog. */
  const operateLocal = async (run: () => Promise<void>) => {
    await run();
    refreshLocal();
  };

  const renameLocal = (entry: LocalEntry) =>
    setDialog({
      title: `Rename ${entry.name}`,
      input: {
        label: 'New name',
        value: entry.name,
        validate: nameProblem,
        hint: 'The entry keeps the folder it is in.',
      },
      confirmLabel: 'Rename',
      onConfirm: (name) => operateLocal(() => window.ns3h.transfer.localRename(entry.path, name)),
    });

  const deleteLocal = (entry: LocalEntry) =>
    setDialog({
      title: `Delete ${entry.name}?`,
      body: `${entry.path} is moved to the Trash (Recycle Bin on Windows)${
        entry.directory ? ', along with everything inside it' : ''
      }. It can be restored from there.`,
      confirmLabel: 'Move to Trash',
      danger: true,
      onConfirm: () => operateLocal(() => window.ns3h.transfer.localDelete(entry.path)),
    });

  const newLocalFolder = () =>
    setDialog({
      title: 'New folder',
      body: `Created in ${local.path}.`,
      input: { label: 'Name', value: '', validate: nameProblem },
      confirmLabel: 'Create',
      onConfirm: (name) => operateLocal(() => window.ns3h.transfer.localMkdir(local.path, name)),
    });

  /** What can be done to one entry on this computer. */
  const localEntryItems = (entry: LocalEntry): FileMenuItem[] => {
    const items: FileMenuItem[] = [];
    // `..` is the way up, not a real entry: it can be opened and nothing else.
    if (entry.name === '..') {
      items.push({ label: 'Open', onSelect: () => void loadLocal(entry.path) });
      return items;
    }
    if (entry.directory) {
      items.push({ label: 'Open', onSelect: () => void loadLocal(entry.path) });
      if (foldersSupported) {
        items.push({
          label: `Upload folder to ${tab.path || 'the device'}`,
          disabled: busy || !tab.path,
          onSelect: () => uploadPaths([entry.path]),
        });
      }
    } else {
      items.push({
        label: `Upload to ${tab.path || 'the device'}`,
        disabled: busy || !tab.path,
        onSelect: () => uploadPaths([entry.path]),
      });
      items.push({
        label: 'Open with default app',
        onSelect: () =>
          void window.ns3h.transfer
            .localOpen(entry.path)
            .catch((cause: Error) => setError(cause.message)),
      });
    }
    items.push({
      label: 'Check size',
      onSelect: () =>
        setSizing({ ...entry, measure: () => window.ns3h.transfer.localMeasure(entry.path) }),
    });
    items.push({ label: 'Rename…', onSelect: () => renameLocal(entry) });
    items.push({ label: 'Delete…', danger: true, onSelect: () => deleteLocal(entry) });
    items.push({
      label: 'Show in file manager',
      separated: true,
      onSelect: () => void window.ns3h.shell.reveal(entry.path),
    });
    items.push({
      label: 'Copy path',
      onSelect: () => void window.ns3h.clipboard.write(entry.path),
    });
    return items;
  };

  /** The same, for this computer. */
  const localMenu = (event: React.MouseEvent, entry?: LocalEntry) => {
    event.preventDefault();
    event.stopPropagation();
    if (entry) setSelected({ side: 'local', path: entry.path });

    const items: FileMenuItem[] = entry ? localEntryItems(entry) : [];
    if (!entry) items.push({ label: 'New folder…', onSelect: newLocalFolder });

    items.push({
      label: 'Change directory…',
      separated: true,
      onSelect: () => {
        void window.ns3h.transfer.chooseDirectory().then((chosen) => {
          if (chosen) void loadLocal(chosen);
        });
      },
    });
    items.push({ label: 'Refresh', onSelect: refreshLocal });

    setMenu({ x: event.clientX, y: event.clientY, subject: entry?.path ?? local.path, items });
  };

  const selectedLocal =
    selected?.side === 'local'
      ? local.entries.find((entry) => entry.path === selected.path)
      : undefined;
  const selectedRemote =
    selected?.side === 'remote' ? remote.find((entry) => entry.path === selected.path) : undefined;
  const selectedName = selectedLocal?.name ?? selectedRemote?.name;
  const selectedItems = selectedLocal
    ? localEntryItems(selectedLocal)
    : selectedRemote
      ? remoteEntryItems(selectedRemote)
      : [];

  const localUp = () => {
    const parent = local.entries.find((entry) => entry.name === '..');
    if (parent) void loadLocal(parent.path);
  };
  const remoteUp = () => void loadRemote(tab.path.replace(/\/[^/]+\/?$/, '') || '/');

  return (
    <>
      {error && (
        <p className={styles.error} onClick={() => setError(null)} role="alert">
          {error}
          {/* The failure the SFTP error was hiding: the device has no SFTP subsystem, but
              very likely does have an SCP server. */}
          {tab.kind === 'session' && /SFTP channel/i.test(error) && (
            <button
              type="button"
              className={styles.errorAction}
              onClick={(event) => {
                event.stopPropagation();
                patch(tab.key, { mode: 'scp', path: '', browsable: true });
              }}
            >
              Try SCP instead
            </button>
          )}
        </p>
      )}

      <div className={styles.panes}>
        <section className={styles.pane}>
          <header className={styles.paneHead}>
            <span className={styles.paneTitle}>This computer</span>
            <span className={styles.paneHint}>Click a file for options</span>
            <span className={styles.headButtons}>
              <button type="button" onClick={newLocalFolder} disabled={!local.path}>
                New folder
              </button>
              <button
                type="button"
                onClick={async () => {
                  const chosen = await window.ns3h.transfer.chooseDirectory();
                  if (chosen) void loadLocal(chosen);
                }}
              >
                Change
              </button>
            </span>
          </header>
          <div className={styles.pathRow}>
            <button
              type="button"
              className={styles.upButton}
              disabled={!local.entries.some((entry) => entry.name === '..')}
              onClick={localUp}
              title="Go up one folder"
            >
              ↑ Up
            </button>
            <PathField
              path={local.path}
              onGo={(path) => void loadLocal(path)}
              list={async (dir) => (await window.ns3h.transfer.localList(dir)).entries}
            />
          </div>
          {/* The empty space below the rows carries the pane's own menu, so a directory
              with nothing in it is not a dead end. */}
          <div
            className={styles.list}
            onContextMenu={(event) => localMenu(event)}
            onClick={(event) => {
              if (event.target === event.currentTarget) setSelected(null);
            }}
          >
            {local.entries.map((entry) => (
              <div
                key={entry.path}
                className={`${styles.row} ${
                  selectedLocal?.path === entry.path ? styles.rowSelected : ''
                }`}
                onClick={() => setSelected({ side: 'local', path: entry.path })}
                onContextMenu={(event) => localMenu(event, entry)}
                onDoubleClick={() =>
                  entry.directory ? void loadLocal(entry.path) : uploadPaths([entry.path])
                }
                title={
                  entry.directory ? 'Double-click to open' : `Double-click to upload to ${tab.path}`
                }
              >
                <span className={styles.name}>
                  {entry.directory ? '▸ ' : '   '}
                  {entry.name}
                </span>
                <span className={styles.size}>{entry.directory ? '' : formatBytes(entry.size)}</span>
              </div>
            ))}
          </div>
        </section>

        {/* Dropping a file from the desktop uploads it to whatever directory is open
            here. `dragOver` must cancel the default for a drop to fire at all, and the
            containment check guards against the dragleave that fires when the pointer
            crosses from the pane onto a row inside it. */}
        <section
          className={`${styles.pane} ${dropping ? styles.dropping : ''}`}
          onDragOver={(event) => {
            if (!tab.path) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
            if (!dropping) setDropping(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDropping(false);
            }
          }}
          onDrop={(event) => void dropFiles(event)}
        >
          <header className={styles.paneHead}>
            <span className={styles.paneTitle}>
              {tab.kind === 'standalone' ? 'Remote' : 'Device'}
            </span>
            <span className={styles.paneHint}>Click a file for options</span>
            <span className={styles.headButtons}>
              {can.mkdir && tab.browsable && tab.path !== '' && (
                <button type="button" onClick={newFolder}>
                  New folder
                </button>
              )}
              <button type="button" onClick={refreshRemote} disabled={!tab.path}>
                Refresh
              </button>
            </span>
          </header>
          <div className={styles.pathRow}>
            <button
              type="button"
              className={styles.upButton}
              disabled={!tab.browsable || !tab.path || tab.path === '/'}
              onClick={remoteUp}
              title="Go up one folder"
            >
              ↑ Up
            </button>
            <PathField
              path={tab.path}
              placeholder="…"
              onGo={(path) => void loadRemote(path)}
              list={(dir) => window.ns3h.transfer.remoteList(sourceId, dir)}
            />
          </div>

          {dropping && (
            <div className={styles.dropHint} aria-hidden="true">
              Drop to upload to <code>{tab.path}</code>
            </div>
          )}

          {!tab.browsable && (
            <div className={styles.manual}>
              <p className={styles.manualNote}>
                This device cannot list a directory over SCP — there is no listing operation
                in the protocol, and it has no <code>ls</code>. Type where files should go,
                or the full path of one to fetch.
              </p>
              <form
                className={styles.manualRow}
                onSubmit={(event) => {
                  event.preventDefault();
                  const typed = manualPath.trim();
                  if (typed) patch(tab.key, { path: typed });
                }}
              >
                <input
                  value={manualPath}
                  placeholder="flash:  ·  /var/tmp  ·  bootflash:image.bin"
                  onChange={(event) => setManualPath(event.target.value)}
                />
                <button type="submit">Use</button>
              </form>
              <p className={styles.manualNote}>
                Uploads go to <code>{tab.path || '—'}</code>. To fetch a file, set that box to
                its full path and press Fetch.
              </p>
              <button
                type="button"
                className={styles.manualFetch}
                disabled={busy || !tab.path}
                onClick={() =>
                  void download({
                    name: tab.path.split(/[/:]/).pop() ?? tab.path,
                    path: tab.path,
                    directory: false,
                    symlink: false,
                    size: 0,
                    modified: '',
                    permissions: '',
                  })
                }
              >
                Fetch {tab.path || 'a file'}
              </button>
            </div>
          )}

          <div
            className={styles.list}
            onContextMenu={(event) => remoteMenu(event)}
            onClick={(event) => {
              if (event.target === event.currentTarget) setSelected(null);
            }}
          >
            {remote.map((entry) => (
              <div
                key={entry.path}
                className={`${styles.row} ${
                  selectedRemote?.path === entry.path ? styles.rowSelected : ''
                }`}
                onClick={() => setSelected({ side: 'remote', path: entry.path })}
                onContextMenu={(event) => remoteMenu(event, entry)}
                onDoubleClick={() =>
                  entry.directory ? void loadRemote(entry.path) : download(entry)
                }
                title={
                  entry.directory
                    ? 'Double-click to open'
                    : `Double-click to download to ${local.path}`
                }
              >
                <span className={styles.name}>
                  {entry.directory ? '▸ ' : '   '}
                  {entry.name}
                </span>
                <span className={styles.perms}>{entry.permissions}</span>
                <span className={styles.size}>
                  {entry.directory ? '' : formatBytes(entry.size)}
                </span>
              </div>
            ))}
          </div>
        </section>
      </div>

      {selectedName && (
        <div className={styles.actions} role="toolbar" aria-label={`Actions for ${selectedName}`}>
          <span className={styles.actionsSubject}>
            {selectedLocal ? 'This computer' : tab.kind === 'standalone' ? 'Remote' : 'Device'}
            {' · '}
            <strong>{selectedName}</strong>
          </span>
          <div className={styles.actionButtons}>
            {selectedItems.map((item) => (
              <button
                key={item.label}
                type="button"
                disabled={item.disabled}
                className={item.danger ? styles.actionDanger : undefined}
                onClick={item.onSelect}
              >
                {item.label}
              </button>
            ))}
            <button
              type="button"
              className={styles.actionClose}
              onClick={() => setSelected(null)}
              title="Clear the selection"
              aria-label="Clear the selection"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {menu && <FileMenu menu={menu} onDismiss={() => setMenu(null)} />}
      {dialog && <FileDialog dialog={dialog} onClose={() => setDialog(null)} />}
      {sizing && <SizeDialog dialog={sizing} onClose={() => setSizing(null)} />}

      {transfers.length > 0 && (
        <div className={styles.transfers}>
          {transfers.map((entry) => (
            <div key={entry.id} className={styles.transfer}>
              <span className={styles.transferName}>
                {entry.direction === 'download' ? '←' : '→'} {entry.name}
              </span>
              {entry.status === 'running' && (
                <span className={styles.progress}>
                  <span
                    className={styles.bar_}
                    style={{
                      width: `${entry.total ? Math.min(100, (entry.transferred / entry.total) * 100) : 0}%`,
                    }}
                  />
                </span>
              )}
              <span className={styles.transferState}>
                {entry.status === 'done'
                  ? 'done'
                  : entry.status === 'error'
                    ? (entry.detail ?? 'failed')
                    : `${formatBytes(entry.transferred)} / ${formatBytes(entry.total)}`}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
