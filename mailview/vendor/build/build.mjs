// Rebuilds the vendored parsers in work/mailview/vendor/ (postal-mime.js,
// msgreader.js, purify.js). Needs Node 18 or newer and the npm registry once.
//
//   cd work/mailview/vendor/build
//   npm ci --ignore-scripts
//   node build.mjs ..
//
// Every version is pinned in package.json and package-lock.json, and esbuild
// runs with this folder as its working directory, so the output is
// byte-identical to the committed files wherever the folder is copied.
// Do not commit node_modules; delete it after the build.
//
// Usage: node build.mjs <output vendor dir>
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2];
if (!out) { console.error('usage: node build.mjs <outdir>'); process.exit(1); }
mkdirSync(out, { recursive: true });
const nm = join(here, 'node_modules');
const pkg = (p) => JSON.parse(readFileSync(join(nm, p, 'package.json'), 'utf8'));
const lic = (p) => {
  for (const f of ['LICENSE', 'LICENSE.txt', 'LICENSE.md']) {
    try { return readFileSync(join(nm, p, f), 'utf8').trim(); } catch (_) {}
  }
  throw new Error('no licence file in ' + p);
};
const header = (parts) => '/*!\n' + parts.map(p => {
  const j = pkg(p);
  return ` * ${j.name} ${j.version} (${j.license})\n * ` + lic(p).replace(/\*\//g, '* /').split(/\r?\n/).join('\n * ');
}).join('\n *\n') + '\n */\n';

// absWorkingDir keeps esbuild's module path comments relative to this folder
// (node_modules/..., src/...) instead of the absolute path of whoever built it.
const common = { absWorkingDir: here, bundle: true, format: 'esm', platform: 'browser', target: 'es2020', minify: false, legalComments: 'inline', write: false, logLevel: 'warning' };

// postal-mime (.eml)
let r = await build({ ...common, entryPoints: [join(nm, 'postal-mime/dist/esm/postal-mime.js')] });
writeFileSync(join(out, 'postal-mime.js'), header(['postal-mime']) + r.outputFiles[0].text);

// msgreader + decompressrtf (.msg); iconv-lite swapped for a TextDecoder shim
r = await build({ ...common, entryPoints: [join(here, 'src/msg-entry.js')], alias: { 'iconv-lite': join(here, 'src/iconv-shim.js') }, nodePaths: [nm] });
writeFileSync(join(out, 'msgreader.js'), header(['@kenjiuno/msgreader', '@kenjiuno/decompressrtf']) +
  '/* Bundled with esbuild 0.28.2. iconv-lite (a Node dependency of msgreader) is replaced by a\n   small TextDecoder-based shim exposing decode/encode/encodingExists. */\n' + r.outputFiles[0].text);

// DOMPurify ships a single ES module with its own licence header; copied as is
// (renamed to .js so every static host serves it as JavaScript)
writeFileSync(join(out, 'purify.js'), readFileSync(join(nm, 'dompurify/dist/purify.es.mjs'), 'utf8'));
console.log('ok');
