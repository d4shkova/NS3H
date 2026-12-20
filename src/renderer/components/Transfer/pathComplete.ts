/**
 * Tab completion for the typed folder path. Pure, so it is tested without a pane: the
 * pane lists the folder `split` names and hands the entries back to `complete`.
 */

export interface PathCandidate {
  name: string;
  directory: boolean;
}

/**
 * Where the folder being typed into ends. `dir` is what to list, `prefix` is what the
 * finished path starts with, `partial` is the half-typed name. Null when there is no
 * separator yet, so nothing to list.
 */
export function splitForCompletion(
  draft: string,
): { dir: string; prefix: string; partial: string; separator: string } | null {
  const cut = Math.max(draft.lastIndexOf('/'), draft.lastIndexOf('\\'));
  if (cut < 0) return null;
  const separator = draft[cut];
  const prefix = draft.slice(0, cut + 1);
  // `/etc/` lists as `/etc`; `/` and `C:\` stay as they are.
  const trimmed = draft.slice(0, cut);
  const dir = trimmed === '' || /^[A-Za-z]:$/.test(trimmed) ? prefix : trimmed;
  return { dir, prefix, partial: draft.slice(cut + 1), separator };
}

function commonPrefix(names: string[]): string {
  let common = names[0] ?? '';
  for (const name of names.slice(1)) {
    let i = 0;
    while (i < common.length && i < name.length && common[i] === name[i]) i++;
    common = common.slice(0, i);
  }
  return common;
}

/**
 * The completed text and the folders that still match. One match finishes the name and
 * adds a separator; several extend it as far as they agree, the way a shell does.
 * Matching is exact-case first, then case-insensitive if exact finds nothing.
 */
export function complete(
  draft: string,
  entries: PathCandidate[],
): { text: string; matches: string[] } {
  const parts = splitForCompletion(draft);
  if (!parts) return { text: draft, matches: [] };
  const folders = entries
    .filter((entry) => entry.directory && entry.name !== '..' && entry.name !== '.')
    .map((entry) => entry.name);

  let matches = folders.filter((name) => name.startsWith(parts.partial));
  if (matches.length === 0) {
    const lower = parts.partial.toLowerCase();
    matches = folders.filter((name) => name.toLowerCase().startsWith(lower));
  }
  matches.sort((a, b) => a.localeCompare(b));

  if (matches.length === 0) return { text: draft, matches };
  if (matches.length === 1) {
    return { text: parts.prefix + matches[0] + parts.separator, matches: [] };
  }
  const common = commonPrefix(matches);
  const text = common.length > parts.partial.length ? parts.prefix + common : draft;
  return { text, matches };
}
