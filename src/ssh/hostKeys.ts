import * as crypto from 'node:crypto';

/** What is on record for a server, from known_hosts files and our own store. */
export interface KnownKeys {
  /** Raw public keys accepted for this host. */
  trusted: Buffer[];
  /** Keys marked `@revoked`. */
  revoked: Buffer[];
}

export type HostKeyVerdict = 'trusted' | 'unknown' | 'changed' | 'revoked';

/** Signature algorithms by the type of key they need. */
const ALGORITHMS: Record<string, string[]> = {
  'ssh-ed25519': ['ssh-ed25519'],
  'ecdsa-sha2-nistp256': ['ecdsa-sha2-nistp256'],
  'ecdsa-sha2-nistp384': ['ecdsa-sha2-nistp384'],
  'ecdsa-sha2-nistp521': ['ecdsa-sha2-nistp521'],
  'ssh-rsa': ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'],
};

/**
 * Keys that OpenSSH `known_hosts` content lists for a host. Handles hashed
 * names, `[host]:port`, wildcards, negation, and `@revoked`. `@cert-authority`
 * lines are skipped: we compare keys, not certificates.
 */
export function readKnownHosts(content: string, host: string, port: number): KnownKeys {
  const names = port === 22 ? [host.toLowerCase()] : [`[${host.toLowerCase()}]:${port}`];
  const known: KnownKeys = { trusted: [], revoked: [] };

  for (const line of content.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (!fields[0] || fields[0].startsWith('#')) {
      continue;
    }
    const marker = fields[0].startsWith('@') ? fields.shift() : undefined;
    const [patterns, , encodedKey] = fields;
    if (!encodedKey || (marker && marker !== '@revoked') || !matches(patterns, names)) {
      continue;
    }
    (marker ? known.revoked : known.trusted).push(Buffer.from(encodedKey, 'base64'));
  }
  return known;
}

export function checkHostKey(key: Buffer, known: KnownKeys): HostKeyVerdict {
  if (known.revoked.some((entry) => entry.equals(key))) {
    return 'revoked';
  }
  if (known.trusted.some((entry) => entry.equals(key))) {
    return 'trusted';
  }
  // A server may have several keys, but we ask for the types we know first (see
  // preferredAlgorithms). Being shown any other key means the known one is gone.
  return preferredAlgorithms(known).length > 0 ? 'changed' : 'unknown';
}

/** Key type from the wire format: a length-prefixed name comes first. */
export function keyType(key: Buffer): string {
  const length = key.length >= 4 ? key.readUInt32BE(0) : 0;
  return length > 0 && length <= key.length - 4 ? key.toString('latin1', 4, 4 + length) : 'unknown';
}

/** The fingerprint as `ssh-keygen -l` prints it. */
export function fingerprint(key: Buffer): string {
  return `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/**
 * Signature algorithms to ask for first, so a server with several keys offers
 * one we can check instead of one we have never seen.
 */
export function preferredAlgorithms(known: KnownKeys): string[] {
  const types = new Set(known.trusted.map(keyType));
  return [...types].flatMap((type) => ALGORITHMS[type] ?? []);
}

function matches(patterns: string, names: string[]): boolean {
  let matched = false;
  for (const pattern of patterns.split(',')) {
    if (pattern.startsWith('|1|')) {
      const [, , salt, hash] = pattern.split('|');
      matched ||= names.some(
        (name) =>
          crypto.createHmac('sha1', Buffer.from(salt ?? '', 'base64')).update(name).digest('base64') === hash,
      );
      continue;
    }
    const negated = pattern.startsWith('!');
    if (names.some((name) => wildcard(negated ? pattern.slice(1) : pattern).test(name))) {
      if (negated) {
        return false;
      }
      matched = true;
    }
  }
  return matched;
}

function wildcard(pattern: string): RegExp {
  const source = pattern
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${source}$`);
}
