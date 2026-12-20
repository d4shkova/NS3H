import { describe, expect, it } from 'vitest';
import { complete, splitForCompletion } from '../src/renderer/components/Transfer/pathComplete.js';

const dirs = (...names: string[]) => names.map((name) => ({ name, directory: true }));

describe('splitForCompletion', () => {
  it('lists the parent folder', () => {
    expect(splitForCompletion('/etc/ss')).toMatchObject({ dir: '/etc', partial: 'ss' });
    expect(splitForCompletion('/et')).toMatchObject({ dir: '/', partial: 'et' });
    expect(splitForCompletion('C:\\Us')).toMatchObject({ dir: 'C:\\', partial: 'Us' });
    expect(splitForCompletion('etc')).toBeNull();
  });
});

describe('complete', () => {
  it('finishes a single folder match and adds a separator', () => {
    expect(complete('/et', dirs('etc', 'home'))).toEqual({ text: '/etc/', matches: [] });
    expect(complete('C:\\Us', dirs('Users'))).toEqual({ text: 'C:\\Users\\', matches: [] });
  });

  it('extends to the common prefix and reports the choices', () => {
    expect(complete('/home/po', dirs('polarbears', 'polaris', 'other'))).toEqual({
      text: '/home/polar',
      matches: ['polarbears', 'polaris'],
    });
  });

  it('ignores files and falls back to case-insensitive', () => {
    expect(
      complete('/x/us', [{ name: 'user.txt', directory: false }, ...dirs('Users')]),
    ).toEqual({ text: '/x/Users/', matches: [] });
  });

  it('leaves the text alone with no match', () => {
    expect(complete('/zz', dirs('etc'))).toEqual({ text: '/zz', matches: [] });
  });
});
