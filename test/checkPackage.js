// Packages the extension the way it is published, and checks what is inside:
// only the expected files, nothing about this machine, no private keys, and no
// database driver that loads before a connection needs it.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const EXPECTED = [
  '[Content_Types].xml',
  'extension.vsixmanifest',
  'extension/LICENSE.txt',
  'extension/THIRD_PARTY_NOTICES.txt',
  'extension/changelog.md',
  'extension/dist/drivers/mysql2.js',
  'extension/dist/drivers/ssh2.js',
  'extension/dist/extension.js',
  'extension/dist/main.css',
  'extension/dist/main.js',
  'extension/dist/queryPanel.css',
  'extension/dist/queryPanel.js',
  'extension/dist/sqliteHost.js',
  'extension/dist/tablePanel.css',
  'extension/dist/tablePanel.js',
  'extension/dist/util/pagent.exe',
  'extension/media/activity-bar.svg',
  'extension/media/database.svg',
  'extension/media/icon.png',
  'extension/media/main.css',
  'extension/package.json',
  'extension/readme.md',
];

// Part of ssh2's code: it signs with this key to see whether Node.js can.
const SSH2_TEST_KEY = 'MC4CAQAwBQYDK2VwBCIEIHKj+sVa9WcD/q2DJUJaf43Kptc8xYuUQA4bOFj9vC8T';

const UNWANTED = {
  'the path of the build folder': (text) => text.includes(process.cwd()),
  'the path of the home folder': (text) => text.includes(os.homedir()),
  'a private key': (text) =>
    /[\w+/=]{4}(\\[rn]|\s)+-----END [A-Z ]*PRIVATE KEY/.test(text.replace(SSH2_TEST_KEY, '')),
  'a source map': (text) => /[#@] sourceMappingURL=/.test(text),
};

const problems = [];
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'openvsdb-package-'));
try {
  const vsix = path.join(folder, 'openvsdb.vsix');
  const unpacked = path.join(folder, 'unpacked');
  execFileSync('npx', ['--yes', '@vscode/vsce', 'package', '--out', vsix], { stdio: 'inherit' });
  execFileSync('unzip', ['-q', vsix, '-d', unpacked]);

  const files = fs
    .readdirSync(unpacked, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(unpacked, path.join(entry.parentPath, entry.name)));
  problems.push(...files.filter((file) => !EXPECTED.includes(file)).map((file) => `${file} is not expected.`));
  problems.push(...EXPECTED.filter((file) => !files.includes(file)).map((file) => `${file} is missing.`));

  for (const file of files) {
    const text = fs.readFileSync(path.join(unpacked, file), 'latin1');
    for (const [what, isIn] of Object.entries(UNWANTED)) {
      if (isIn(text)) {
        problems.push(`${file} contains ${what}.`);
      }
    }
  }

  // Outside this folder nothing can come from node_modules, as for a user.
  const dist = path.join(unpacked, 'extension/dist');
  const load = Module._load;
  const vscode = Object.create(new Proxy({}, { get: () => class {} }));
  Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
  require(path.join(dist, 'extension.js'));
  const loaded = Object.keys(require.cache).filter((file) => file.includes(`${path.sep}drivers${path.sep}`));
  problems.push(...loaded.map((file) => `${path.basename(file)} loads together with the extension.`));
  for (const driver of ['mysql2', 'ssh2']) {
    require(path.join(dist, 'drivers', driver));
  }
} finally {
  fs.rmSync(folder, { recursive: true, force: true });
}

console.log(problems.length ? `\n${problems.join('\n')}` : '\nThe package is as expected.');
process.exitCode = problems.length ? 1 : 0;
