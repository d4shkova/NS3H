import { describe, expect, it } from 'vitest';
import { LocalConnection, defaultShell } from '../src/main/local/connection.js';

describe('defaultShell', () => {
  it('uses $SHELL as a login shell on macOS and Linux', () => {
    expect(defaultShell('linux', { SHELL: '/usr/bin/fish' })).toEqual({
      file: '/usr/bin/fish',
      args: ['-l'],
    });
    expect(defaultShell('darwin', {}).file).toBe('/bin/zsh');
    expect(defaultShell('linux', {}).file).toBe('/bin/bash');
  });

  it('uses PowerShell on Windows', () => {
    expect(defaultShell('win32', {}).file).toBe('powershell.exe');
  });
});

describe.skipIf(process.platform === 'win32')('LocalConnection', () => {
  it('runs a shell and reports when it exits', async () => {
    let output = '';
    const result = await new Promise<string>((resolve, reject) => {
      const connection = new LocalConnection({
        onData: (chunk) => {
          output += chunk.toString('utf8');
        },
        onConnected: () => {
          connection.resize(100, 30);
          connection.write('echo ns3h-$((40+2))\r');
          connection.write('exit\r');
        },
        onClosed: (detail) => resolve(detail),
        onError: (detail) => reject(new Error(detail)),
        onNotice: () => {},
      });
      connection.open();
    });
    expect(output).toContain('ns3h-42');
    expect(result).toMatch(/exited/);
  }, 15000);
});
