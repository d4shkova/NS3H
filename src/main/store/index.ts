import { randomBytes } from 'node:crypto';
import type {
  SecretKind,
  ConfigSnapshot,
  Credential,
  Folder,
  Host,
  SerialConfig,
  Settings,
} from '@shared/config.js';
import type { SshAuth, SshTarget } from '@shared/types.js';
import type { SecretsStore } from '../secrets/store.js';
import { createCredentialsStore, removeCredential, upsertCredential } from './credentials.js';
import {
  createHostsStore,
  detachCredential,
  removeFolder,
  removeHost,
  upsertFolder,
  upsertHost,
} from './hosts.js';
import { applySettings, createSettingsStore } from './settings.js';

export function newConfigId(prefix: 'hst' | 'crd' | 'fld'): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

interface ResolvedBase {
  hostId: string;
  name: string;
  /** The host's "Log all sessions" setting (§4.1). */
  logging: boolean;
}

/** A saved host resolved into whatever its protocol needs to connect. */
export type ResolvedHostSession =
  | (ResolvedBase & { kind: 'ssh'; target: SshTarget })
  | (ResolvedBase & { kind: 'telnet'; target: { name: string; address: string; port: number } })
  | (ResolvedBase & { kind: 'serial'; serial: SerialConfig });

export interface CredentialSecrets {
  /** Omitted means "unchanged"; an empty string clears the stored secret. */
  password?: string;
  passphrase?: string;
}

/**
 * Owns the three config files and the secret vault, and keeps them consistent —
 * deleting a credential also clears its secrets and detaches the hosts using it.
 */
export class ConfigService {
  private readonly hosts;
  private readonly credentials;
  private readonly settings;

  constructor(
    private readonly secrets: SecretsStore,
    dir?: string,
  ) {
    // Built here rather than as field initialisers: those run before parameter
    // properties are assigned, so `dir` would still be undefined.
    this.hosts = createHostsStore(dir);
    this.credentials = createCredentialsStore(dir);
    this.settings = createSettingsStore(dir);
  }

  async snapshot(): Promise<ConfigSnapshot> {
    return {
      hosts: await this.hosts.read(),
      credentials: await this.credentials.read(),
      settings: await this.settings.read(),
      secrets: this.secrets.status(),
    };
  }

  async saveHost(host: Host, secrets?: CredentialSecrets): Promise<ConfigSnapshot> {
    await this.hosts.update((file) => upsertHost(file, host));
    // An inline credential keys its secret by host ID (§4.1).
    if (host.inlineCredential) await this.writeSecrets(host.id, secrets);
    return this.snapshot();
  }

  async deleteHost(hostId: string): Promise<ConfigSnapshot> {
    await this.hosts.update((file) => removeHost(file, hostId));
    await this.secrets.forget(hostId);
    return this.snapshot();
  }

  async saveFolder(folder: Folder): Promise<ConfigSnapshot> {
    await this.hosts.update((file) => upsertFolder(file, folder));
    return this.snapshot();
  }

  async deleteFolder(folderId: string): Promise<ConfigSnapshot> {
    await this.hosts.update((file) => removeFolder(file, folderId));
    return this.snapshot();
  }

  async saveCredential(
    credential: Credential,
    secrets?: CredentialSecrets,
  ): Promise<ConfigSnapshot> {
    await this.credentials.update((file) => upsertCredential(file, credential));
    await this.writeSecrets(credential.id, secrets);
    return this.snapshot();
  }

  async deleteCredential(credentialId: string): Promise<ConfigSnapshot> {
    await this.credentials.update((file) => removeCredential(file, credentialId));
    await this.hosts.update((file) => detachCredential(file, credentialId));
    await this.secrets.forget(credentialId);
    return this.snapshot();
  }

  /**
   * Forgets every credential, and every secret behind one, while keeping the hosts.
   *
   * This is what the launch screen's reset does. Hosts survive with their addresses,
   * ports, folders and logging intact; what goes is anything that could authenticate.
   * Their credential links go with it — a host pointing at a credential that no longer
   * exists would fail at connect rather than prompting, which is the wrong answer.
   */
  async resetCredentials(): Promise<ConfigSnapshot> {
    await this.credentials.write({ version: 1, credentials: [] });
    await this.hosts.update((file) => ({
      ...file,
      hosts: file.hosts.map((host) => ({ ...host, credentialId: null, inlineCredential: null })),
    }));
    await this.secrets.clearAll();
    return this.snapshot();
  }

  async saveSettings(patch: Partial<Settings>): Promise<ConfigSnapshot> {
    await this.settings.update((current) => applySettings(current, patch));
    return this.snapshot();
  }

  /**
   * Builds what a saved host needs to connect, plus the logging facts the session
   * needs. An SSH secret that cannot be read — no keychain, or never stored —
   * degrades to an inline prompt rather than failing.
   */
  async resolveHost(hostId: string): Promise<ResolvedHostSession | null> {
    const host = (await this.hosts.read()).hosts.find((entry) => entry.id === hostId);
    if (!host) return null;
    const base = { hostId: host.id, name: host.name, logging: host.logging };

    if (host.protocol === 'serial') {
      if (!host.serial?.path) return null;
      return { ...base, kind: 'serial', serial: host.serial };
    }

    if (!host.address) return null;

    if (host.protocol === 'telnet') {
      return {
        ...base,
        kind: 'telnet',
        target: { name: host.name, address: host.address, port: host.port ?? 23 },
      };
    }

    const via = host.jumpHostId ? await this.jumpTarget(host.jumpHostId, [host.id]) : undefined;
    return {
      ...base,
      kind: 'ssh',
      target: {
        name: host.name,
        address: host.address,
        port: host.port ?? 22,
        auth: await this.resolveAuth(host),
        ...(via ? { via } : {}),
      },
    };
  }

  /**
   * A jump host, resolved the same way a host being opened is, including a jump host of
   * its own. A chain that loops back on itself is refused rather than followed forever.
   */
  private async jumpTarget(hostId: string, seen: string[]): Promise<SshTarget> {
    if (seen.includes(hostId) || seen.length > 4) {
      throw new Error('The jump hosts for this host form a loop. Check each one’s jump host.');
    }
    const host = (await this.hosts.read()).hosts.find((entry) => entry.id === hostId);
    if (!host || host.protocol !== 'ssh' || !host.address) {
      throw new Error('This host’s jump host no longer exists, or is not an SSH host.');
    }
    const via = host.jumpHostId
      ? await this.jumpTarget(host.jumpHostId, [...seen, host.id])
      : undefined;
    return {
      name: host.name,
      address: host.address,
      port: host.port ?? 22,
      auth: await this.resolveAuth(host),
      ...(via ? { via } : {}),
    };
  }

  /**
   * Hands one stored secret back for the user to read.
   *
   * This is the single exception to "secrets are resolved in main and never reach the
   * interface", and it is deliberate: a password you cannot read is a password you cannot
   * check, and the alternative is people keeping a second copy somewhere worse. It is a
   * pull, not a push — nothing is sent until the eye is clicked on that field.
   *
   * Only an owner this install actually has is answered, so the channel cannot be used to
   * sweep the vault for keys NS3H did not write.
   */
  async revealSecret(ownerId: string, kind: SecretKind): Promise<string | null> {
    const known =
      (await this.credentials.read()).credentials.some((entry) => entry.id === ownerId) ||
      (await this.hosts.read()).hosts.some(
        (host) => host.id === ownerId && host.inlineCredential !== null,
      );
    if (!known) return null;
    return this.secrets.get(ownerId, kind);
  }

  /**
   * A saved credential resolved for a standalone transfer connection (§ phase 12), which
   * has no host record behind it. Secrets are read here, in main, exactly as they are for
   * a session — the renderer asks by id and never sees one.
   */
  async resolveCredential(credentialId: string): Promise<SshAuth | null> {
    const credential = (await this.credentials.read()).credentials.find(
      (entry) => entry.id === credentialId,
    );
    if (!credential) return null;

    if (credential.type === 'agent') return { kind: 'agent', username: credential.username };
    if (credential.type === 'key' && credential.keyPath) {
      const passphrase = await this.secrets.get(credential.id, 'passphrase');
      return {
        kind: 'key',
        username: credential.username,
        keyPath: credential.keyPath,
        ...(passphrase ? { passphrase } : {}),
      };
    }

    const password = await this.secrets.get(credential.id, 'password');
    return password
      ? { kind: 'password', username: credential.username, password }
      : { kind: 'prompt', username: credential.username };
  }

  private async resolveAuth(host: Host): Promise<SshAuth> {
    if (host.inlineCredential) {
      const inline = host.inlineCredential;
      if (inline.type === 'agent') return { kind: 'agent', username: inline.username };
      if (inline.type === 'key' && inline.keyPath) {
        const passphrase = await this.secrets.get(host.id, 'passphrase');
        return {
          kind: 'key',
          username: inline.username,
          keyPath: inline.keyPath,
          ...(passphrase ? { passphrase } : {}),
        };
      }
      const password = await this.secrets.get(host.id, 'password');
      return password
        ? { kind: 'password', username: inline.username, password }
        : { kind: 'prompt', username: inline.username };
    }

    if (host.credentialId) {
      const credential = (await this.credentials.read()).credentials.find(
        (entry) => entry.id === host.credentialId,
      );
      if (credential) {
        if (credential.type === 'key' && credential.keyPath) {
          const passphrase = await this.secrets.get(credential.id, 'passphrase');
          return {
            kind: 'key',
            username: credential.username,
            keyPath: credential.keyPath,
            ...(passphrase ? { passphrase } : {}),
          };
        }
        const password = await this.secrets.get(credential.id, 'password');
        return password
          ? { kind: 'password', username: credential.username, password }
          : { kind: 'prompt', username: credential.username };
      }
    }

    return { kind: 'prompt', username: '' };
  }

  private async writeSecrets(ownerId: string, secrets?: CredentialSecrets): Promise<void> {
    if (!secrets) return;
    // With no keychain the secret cannot be stored, but the host or credential itself
    // still should be — failing the whole save would leave the record on disk and the
    // UI unaware of it. The snapshot's `secrets` status is what tells the user, and
    // the forms warn before submit.
    if (!this.secrets.status().available) return;
    for (const kind of ['password', 'passphrase'] as const) {
      const value = secrets[kind];
      if (value === undefined) continue; // unchanged
      if (value === '') await this.secrets.clear(ownerId, kind);
      else await this.secrets.set(ownerId, kind, value);
    }
  }
}
