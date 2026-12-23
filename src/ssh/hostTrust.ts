import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { KnownKeys, fingerprint, keyType, readKnownHosts } from './hostKeys';

const STATE_KEY = 'openvsdb.sshHostKeys';

/** Decides which SSH servers we talk to. */
export interface HostTrust {
  knownKeys(host: string, port: number): Promise<KnownKeys>;
  /** Ask the user about a key nobody vouches for, and remember a yes. */
  confirmNewKey(host: string, port: number, key: Buffer): Promise<boolean>;
}

/**
 * Trust on first use, like the `ssh` command: keys in the user's known_hosts
 * files count, unknown ones are confirmed once. Accepted keys are kept in
 * local extension state, never written to known_hosts and never synced.
 */
export class SshHostTrust implements HostTrust {
  constructor(private readonly state: vscode.Memento) {}

  async knownKeys(host: string, port: number): Promise<KnownKeys> {
    const known: KnownKeys = {
      trusted: (this.accepted()[address(host, port)] ?? []).map((key) => Buffer.from(key, 'base64')),
      revoked: [],
    };
    for (const file of [path.join(os.homedir(), '.ssh', 'known_hosts'), '/etc/ssh/ssh_known_hosts']) {
      const content = await fs.readFile(file, 'utf8').catch(() => '');
      const entries = readKnownHosts(content, host, port);
      known.trusted.push(...entries.trusted);
      known.revoked.push(...entries.revoked);
    }
    return known;
  }

  async confirmNewKey(host: string, port: number, key: Buffer): Promise<boolean> {
    const trust = 'Trust and Connect';
    const answer = await vscode.window.showWarningMessage(
      `Connect to the SSH server ${address(host, port)}?`,
      {
        modal: true,
        detail: `This server has not been seen before.\n\n${keyType(key)}\n${fingerprint(key)}\n\nOnly continue if this fingerprint matches the server's. The key is remembered, and you will be warned if it ever changes.`,
      },
      trust,
    );
    if (answer !== trust) {
      return false;
    }
    const accepted = this.accepted();
    const keys = accepted[address(host, port)] ?? [];
    await this.state.update(STATE_KEY, {
      ...accepted,
      [address(host, port)]: [...keys, key.toString('base64')],
    });
    return true;
  }

  /** Command: drop a remembered key, e.g. after a server was rebuilt. */
  async promptAndForget(): Promise<void> {
    const accepted = this.accepted();
    const items = Object.entries(accepted).map(([label, keys]) => ({
      label,
      detail: keys.map((key) => fingerprint(Buffer.from(key, 'base64'))).join(', '),
    }));
    if (items.length === 0) {
      void vscode.window.showInformationMessage('OpenVSDB has not remembered any SSH host keys.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Forget the SSH host key of…' });
    if (picked) {
      const { [picked.label]: _forgotten, ...rest } = accepted;
      await this.state.update(STATE_KEY, rest);
      void vscode.window.showInformationMessage(`Forgot the SSH host key of ${picked.label}.`);
    }
  }

  private accepted(): Record<string, string[]> {
    return this.state.get<Record<string, string[]>>(STATE_KEY) ?? {};
  }
}

function address(host: string, port: number): string {
  return port === 22 ? host.toLowerCase() : `[${host.toLowerCase()}]:${port}`;
}
