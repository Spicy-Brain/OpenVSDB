/** An error in words a user can act on; the original goes into `details`. */
export function toUserError(error: unknown): { message: string; details?: string } {
  if (error instanceof Error) {
    const code = (error as { code?: string }).code;

    if (code === 'ER_ACCESS_DENIED_ERROR') {
      return { message: 'MySQL access denied. Check username/password and privileges.', details: error.message };
    }

    if (code === 'ECONNREFUSED') {
      return { message: 'MySQL connection refused. Check host, port, and network access.', details: error.message };
    }

    if (code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') {
      return {
        message:
          'This server needs an encrypted connection to check the password. Turn on SSL or an SSH tunnel for the ' +
          'connection, or allow cleartext authentication if you trust the network.',
        details: error.message,
      };
    }

    // The driver replaces the code of this error with its own.
    const mismatch = /does not match certificate's altnames: (.*)/.exec(error.message);
    if (mismatch) {
      return {
        message:
          `The server's certificate is for another name (${mismatch[1]}). Enter the name on the certificate as ` +
          '"Server Name" in the SSL settings, or turn off "Check server name" there.',
        details: error.message,
      };
    }

    return { message: error.message, details: error.stack };
  }

  return { message: 'Unknown error.' };
}
