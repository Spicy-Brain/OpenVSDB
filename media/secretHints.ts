import { passwordTarget, sshSecretTarget } from '../src/state/connectionInput';
import type { MySqlServer, SshTunnelOptions } from '../src/types';

const KEPT = 'Unchanged';
const ENTER_AGAIN = 'Enter it again for this server';

/** What the empty field for the MySQL password says: whether saving keeps the stored one. */
export function passwordHint(saved: MySqlServer | undefined, current: MySqlServer): string {
  if (!saved) {
    return '';
  }
  return passwordTarget(saved) === passwordTarget(current) ? KEPT : ENTER_AGAIN;
}

/** Whether saving drops the stored password, which the user should hear before. */
export function losesPassword(saved: MySqlServer | undefined, current: MySqlServer): boolean {
  return passwordHint(saved, current) === ENTER_AGAIN;
}

/**
 * What the empty field for the SSH secret says: whether saving keeps the one
 * that was stored with the connection. It is not kept for another server or key.
 */
export function sshSecretHint(saved: SshTunnelOptions | undefined, current: SshTunnelOptions): string {
  const target = sshSecretTarget(current);
  if (!saved?.host || !target) {
    return '';
  }
  if (target === sshSecretTarget(saved)) {
    return KEPT;
  }
  return current.authMethod === 'password' ? ENTER_AGAIN : 'Enter it if the key has one';
}
