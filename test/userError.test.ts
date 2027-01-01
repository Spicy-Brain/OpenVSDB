import { strict as assert } from 'assert';
import { toUserError } from '../src/userError';

const failure = (message: string, properties: object = {}) => Object.assign(new Error(message), properties);

describe('toUserError', () => {
  const cases: Array<[string, Error, RegExp]> = [
    ['a wrong password', failure("Access denied for user 'x'", { code: 'ER_ACCESS_DENIED_ERROR' }), /access denied.*username/i],
    ['a missing password', failure("Access denied for user 'x'@'y' (using password: NO)", { code: 'ER_ACCESS_DENIED_ERROR' }), /without a password.*Enter the password/],
    ['a closed port', failure('connect ECONNREFUSED 127.0.0.1:1', { code: 'ECONNREFUSED' }), /refused.*host and port/],
    ['an unknown host', failure('getaddrinfo ENOTFOUND nope', { code: 'ENOTFOUND', hostname: 'nope' }), /^Host "nope" was not found/],
    ['a name server that is away', failure('getaddrinfo EAI_AGAIN db', { code: 'EAI_AGAIN', hostname: 'db' }), /^Host "db" was not found/],
    ['a server that does not answer', failure('connect ETIMEDOUT', { code: 'ETIMEDOUT' }), /did not answer.*VPN/],
    ['a network without a route', failure('connect EHOSTUNREACH 10.0.0.1:1', { code: 'EHOSTUNREACH' }), /did not answer.*VPN/],
    ['an SSH server that does not answer', failure('Timed out while waiting for handshake', { level: 'client-timeout' }), /did not answer/],
    // The driver overwrites the code of these.
    ["MySQL's own certificate", failure('self signed certificate in certificate chain', { code: 'HANDSHAKE_SSL_ERROR' }), /known authority.*"CA path".*"Verify certificate"/],
    ['a self-signed certificate', failure('self-signed certificate'), /"CA path"/],
    ['an unknown issuer', failure('unable to get local issuer certificate'), /"CA path"/],
    ['an incomplete chain', failure('unable to verify the first certificate'), /"CA path"/],
    ["another server's certificate", failure("Hostname/IP does not match certificate's altnames: Host: a. is not b"), /another name.*"Check server name"/],
    ['a missing certificate file', failure("ENOENT: no such file or directory, open '/nope/ca.pem'", { code: 'ENOENT', path: '/nope/ca.pem' }), /^File not found: \/nope\/ca\.pem$/],
    ['a locked SSH key', failure('Cannot parse privateKey: Encrypted private OpenSSH key detected, but no passphrase given'), /SSH key needs a passphrase/],
    ['a wrong passphrase', failure('Cannot parse privateKey: OpenSSH key integrity check failed -- bad passphrase?'), /passphrase of the SSH key is wrong/],
    ['a wrong passphrase for an older key', failure('Cannot parse privateKey: Malformed OpenSSH private key. Bad passphrase?'), /passphrase of the SSH key is wrong/],
    ['a refused SSH login', failure('All configured authentication methods failed', { level: 'client-authentication' }), /refused the login.*SSH user/],
    ['a folder where a file is expected', failure('EISDIR: illegal operation on a directory, read', { code: 'EISDIR' }), /folder.*path of the file/],
    ['a certificate file that is none', failure('error:0480006C:PEM routines::no start line', { code: 'ERR_OSSL_PEM_NO_START_LINE' }), /not a PEM file/],
    ['a connection that was closed meanwhile', failure('Pool is closed.'), /was closed.*Try again/],
    ['a certificate checked against an IP address', failure("Hostname/IP does not match certificate's altnames: Host: localhost. is not in the cert's altnames: IP Address:10.0.0.1, DNS:db.test"), /DNS:db\.test.*IP address cannot be checked.*"Server name"/],
  ];

  for (const [name, error, expected] of cases) {
    it(`says what to do about ${name}`, () => {
      const { message, details } = toUserError(error);
      assert.match(message, expected);
      assert.equal(details, error.message, 'the original stays available');
    });
  }

  it('passes on what it does not know', () => {
    assert.equal(toUserError(failure("Table 'shop.x' doesn't exist", { code: 'ER_NO_SUCH_TABLE' })).message, "Table 'shop.x' doesn't exist");
    assert.equal(toUserError('text').message, 'Unknown error.');
  });
});
