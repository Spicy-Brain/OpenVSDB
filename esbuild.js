// Builds the extension host (Node/CJS -> dist/extension.js, and the database
// drivers in dist/drivers/) and the webview assets (browser/IIFE ->
// dist/*.js|css) with esbuild. Type-checking is separate: `tsc --noEmit` (see
// the check-types / watch:types scripts).
//
// Flags:
//   --watch       incremental rebuilds (used by the F5 background task)
//   --serve       watch + serve the repo root so dev/ harness pages get live reload
//   --production  minified output, no sourcemaps, and THIRD_PARTY_NOTICES.txt
//                 (used by vscode:prepublish)
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const serve = process.argv.includes('--serve');
const watch = process.argv.includes('--watch') || serve;
const production = process.argv.includes('--production');

// Overridable so multiple harness instances can run side by side.
const SERVE_PORT = Number(process.env.PORT) || 8378;

// Emits the "[watch] build started/finished" lines that the
// connor4312.esbuild-problem-matchers $esbuild-watch matcher parses, collapsed
// across both contexts so VS Code sees one begin/end pair per rebuild wave.
let activeBuilds = 0;
const problemMatcherPlugin = {
  name: 'problem-matcher',
  setup(build) {
    build.onStart(() => {
      activeBuilds += 1;
      if (activeBuilds === 1) {
        console.log('[watch] build started');
      }
    });
    build.onEnd((result) => {
      for (const error of result.errors) {
        console.error(`✘ [ERROR] ${error.text}`);
        if (error.location) {
          console.error(`    ${error.location.file}:${error.location.line}:${error.location.column}:`);
        }
      }
      activeBuilds = Math.max(0, activeBuilds - 1);
      if (activeBuilds === 0) {
        console.log('[watch] build finished');
      }
    });
  },
};

// The drivers take longer to load than the rest of the extension, and SQLite
// needs neither. So each is a file of its own, which an import in our code reads
// when it runs. mysql2 has two entry points that share most of their code.
const drivers = { mysql2: ['mysql2', 'mysql2/promise'], ssh2: ['ssh2'] };
const driversPlugin = {
  name: 'drivers',
  setup(build) {
    build.onResolve({ filter: /^drivers\// }, ({ path: name }) => ({ path: name, namespace: 'driver' }));
    build.onLoad({ filter: /.*/, namespace: 'driver' }, ({ path: name }) => ({
      contents: drivers[path.basename(name)].map((entry) => `exports['${entry}'] = require('${entry}');`).join('\n'),
      resolveDir: __dirname,
    }));

    build.onResolve({ filter: /^(mysql2|ssh2)(\/promise)?$/, namespace: 'file' }, ({ path: entry }) => ({
      path: entry,
      namespace: 'driver-import',
    }));
    build.onLoad({ filter: /.*/, namespace: 'driver-import' }, ({ path: entry }) => ({
      contents: `module.exports = require('./drivers/${entry.split('/')[0]}.js')['${entry}'];`,
    }));

    // Native parts fit one system and one Node.js version. Without them ssh2 uses node:crypto.
    build.onResolve({ filter: /\.node$|^cpu-features$/ }, ({ path: name }) => ({ path: name, namespace: 'native' }));
    build.onLoad({ filter: /.*/, namespace: 'native' }, () => ({ contents: `throw new Error('Not included.');` }));
  },
};

/** @type {import('esbuild').BuildOptions} */
const extensionOptions = {
  entryPoints: {
    extension: 'src/extension.ts',
    // SQLite runs in a process of its own (see src/db/sqliteProcess.ts), so its
    // entry point has to be a file next to the extension's.
    sqliteHost: 'src/db/sqliteHost.ts',
    'drivers/mysql2': 'drivers/mysql2',
    'drivers/ssh2': 'drivers/ssh2',
    // ssh2 runs this on Windows to reach Pageant, and looks for it in ../util.
    'util/pagent': 'node_modules/ssh2/util/pagent.exe',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: ['node22'],
  // VS Code provides 'vscode', and only the tests need 'tsx/cjs'.
  external: ['vscode', 'tsx/cjs', './drivers/*'],
  loader: { '.exe': 'copy' },
  outdir: 'dist',
  minify: production,
  sourcemap: !production,
  metafile: production,
  logLevel: 'silent',
  plugins: [driversPlugin, problemMatcherPlugin],
};

/** @type {import('esbuild').BuildOptions} */
const webviewOptions = {
  entryPoints: ['media/tablePanel.js', 'media/main.js', 'media/queryPanel.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  outdir: 'dist',
  minify: production,
  sourcemap: production ? false : 'inline',
  metafile: production,
  logLevel: 'silent',
  plugins: [problemMatcherPlugin],
  loader: {
    '.css': 'css',
    '.png': 'dataurl',
    '.svg': 'dataurl',
    '.gif': 'dataurl',
    '.woff': 'dataurl',
    '.woff2': 'dataurl',
    '.ttf': 'dataurl',
  },
};

/** Licences ask for their text to go along with the code. */
function writeNotices(metafiles) {
  const packages = new Set();
  for (const { outputs } of metafiles) {
    for (const { inputs } of Object.values(outputs)) {
      for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
        const folder = /^.*node_modules\/(@[^/]+\/)?[^/]+/.exec(file)?.[0];
        if (folder && bytesInOutput > 0) {
          packages.add(folder);
        }
      }
    }
  }

  const notices = [...packages].sort().map((folder) => {
    const { name, version } = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
    const files = fs.readdirSync(folder).filter((file) => /^(licen[cs]e|copying|notice)/i.test(file));
    if (files.length === 0) {
      throw new Error(`${name} is bundled, but has no licence file to include.`);
    }
    const texts = files.map((file) => fs.readFileSync(path.join(folder, file), 'utf8').trim());
    return [`${'='.repeat(80)}\n${name} ${version}`, ...texts].join('\n\n');
  });
  fs.writeFileSync(
    'THIRD_PARTY_NOTICES.txt',
    `OpenVSDB includes the following third-party software.\n\n${notices.join('\n\n')}\n`,
  );
}

async function main() {
  if (production) {
    // What an earlier build left behind would be packaged too.
    fs.rmSync('dist', { recursive: true, force: true });
  }
  const extensionCtx = await esbuild.context(extensionOptions);
  const webviewCtx = await esbuild.context(webviewOptions);

  if (watch) {
    await Promise.all([extensionCtx.watch(), webviewCtx.watch()]);

    if (serve) {
      // Serving the repo root lets dev/*.html reference /dist and /media, and
      // exposes esbuild's /esbuild SSE endpoint for live reload.
      // Only this machine may read it: without a host it is open to the network.
      const { port } = await webviewCtx.serve({ servedir: '.', host: '127.0.0.1', port: SERVE_PORT });
      console.log(`[serve] harness: http://127.0.0.1:${port}/dev/table.html · /dev/explorer.html · /dev/query.html`);
    }

    console.log('[esbuild] watching...');
  } else {
    const results = await Promise.all([extensionCtx.rebuild(), webviewCtx.rebuild()]);
    if (production) {
      writeNotices(results.map((result) => result.metafile));
    }
    await Promise.all([extensionCtx.dispose(), webviewCtx.dispose()]);
    console.log('[esbuild] build complete.');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
