const NO_ANSWER = 'The server did not answer. Check the host and port, and whether you need a VPN.';

/** An error in words a user can act on; the original goes into `details`. */
export function toUserError(error: unknown): { message: string; details?: string } {
  if (!(error instanceof Error)) {
    return { message: 'Unknown error.' };
  }
  const explanation = explain(error);
  return explanation
    ? { message: explanation, details: error.message }
    : { message: error.message, details: error.stack };
}

function explain(error: Error): string | undefined {
  const { code, hostname, path, level } = error as {
    code?: string;
    hostname?: string;
    path?: string;
    level?: string;
  };

  switch (code) {
    case 'ER_ACCESS_DENIED_ERROR':
      if (/\(using password: NO\)/.test(error.message)) {
        return 'MySQL refused the login without a password. Enter the password in the settings of the connection.';
      }
      return 'MySQL access denied. Check username/password and privileges.';

    case 'ECONNREFUSED':
      return 'The server refused the connection. Check the host and port, and that the server is running.';

    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return hostname ? `Host "${hostname}" was not found. Check the host name.` : undefined;

    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return NO_ANSWER;

    case 'ENOENT':
      return path ? `File not found: ${path}` : undefined;

    case 'EISDIR':
      return "A file path in the connection's settings leads to a folder. Enter the path of the file.";

    case 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED':
      return (
        'This server needs an encrypted connection to check the password. Turn on SSL or an SSH tunnel for the ' +
        'connection, or allow cleartext authentication if you trust the network.'
      );
  }

  // ssh2 names the phase that took too long instead of giving a code.
  if (level === 'client-timeout') {
    return NO_ANSWER;
  }

  if (/^Cannot parse privateKey: Encrypted .* no passphrase given$/.test(error.message)) {
    return 'The SSH key needs a passphrase. Enter it in the SSH settings.';
  }
  if (/^Cannot parse privateKey: .*bad passphrase\?$/i.test(error.message)) {
    return 'The passphrase of the SSH key is wrong. Enter it again in the SSH settings.';
  }
  if (error.message === 'All configured authentication methods failed') {
    return 'The server refused the login. Check the SSH user, and the password or key. One-time codes are not supported.';
  }

  if (error.message === 'Pool is closed.') {
    return 'The connection was closed. Try again to reconnect.';
  }

  // The driver replaces the codes of certificate errors with its own.
  if (/self[- ]signed certificate|unable to (get (local )?issuer|verify the first) certificate/i.test(error.message)) {
    return (
      `The server's certificate is not signed by a known authority. In the SSL settings, enter its CA file as "CA path" ` +
      `(for a certificate MySQL made itself, the server's ca.pem), or turn off "Verify certificate".`
    );
  }

  if (/PEM routines:.*no start line/.test(error.message)) {
    return 'A certificate or key file in the SSL settings is not a PEM file. Check the paths there.';
  }

  const mismatch = /does not match certificate's altnames: (.*)/.exec(error.message);
  if (mismatch) {
    // Node.js looks for this name if it was given an IP address.
    const isAddress = mismatch[1].startsWith('Host: localhost.');
    return (
      `The server's certificate is for another name (${mismatch[1]}). ${isAddress ? 'An IP address cannot be checked. ' : ''}` +
      'Enter a host name from the certificate as "Server name" in the SSL settings, or turn off "Check server name" there.'
    );
  }

  return undefined;
}
