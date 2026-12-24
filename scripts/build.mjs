import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const out = resolve(root, 'dist');
const base = 'https://github.com/MaksimPeterburgskiy/clankwall/releases/latest/download/clankwall';
const license = (await readFile(resolve(root, 'LICENSE'), 'utf8')).trimEnd();
assert.match(pkg.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);

const METADATA = [
  ['name', 'Clankwall'],
  ['namespace', 'clankwall'],
  ['version', pkg.version],
  ['description', pkg.description],
  ['updateURL', `${base}.meta.js`],
  ['downloadURL', `${base}.user.js`],
  ['license', 'MIT'],
  ['match', 'https://x.com/*'],
  ['grant', 'GM.getValue'],
  ['grant', 'GM.setValue'],
  ['grant', 'GM.deleteValue'],
  ['grant', 'GM.listValues'],
  ['grant', 'GM.xmlHttpRequest'],
  ['grant', 'GM.registerMenuCommand'],
  ['grant', 'GM.notification'],
  ['grant', 'GM_addValueChangeListener'],
  ['connect', 'clankwall.vogel.dev'],
  ['connect', 'blockedforaireply.com'],
  ['run-at', 'document-idle'],
  ['sandbox', 'DOM'],
  ['noframes', ''],
];

function header() {
  const width = Math.max(...METADATA.map(([k]) => k.length)) + 2;
  const lines = METADATA.map(([k, v]) => `// @${k.padEnd(width - 1)}${v}`.trimEnd());
  return ['// ==UserScript==', ...lines, '// ==/UserScript==', ''].join('\n');
}

async function bundle() {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['src/main.ts'],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    legalComments: 'inline',
    charset: 'utf8',
    write: false,
  });
  const body = result.outputFiles[0].text;
  assert.doesNotMatch(
    body,
    /==\/?UserScript==|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|\bimport\s*\(/,
  );
  const meta = header();
  const script =
    meta +
    '\n' +
    license
      .split('\n')
      .map((line) => `// ${line}`.trimEnd())
      .join('\n') +
    '\n\n' +
    body;
  return { meta, script };
}

const { meta, script } = await bundle();
await mkdir(out, { recursive: true });
const metadata = resolve(out, 'clankwall.meta.js');
const userscript = resolve(out, 'clankwall.user.js');
await writeFile(metadata, meta);
await writeFile(userscript, script);

if (process.argv.includes('--check')) {
  const rebuilt = await bundle();
  const release = await readFile(userscript, 'utf8');
  assert.equal(rebuilt.script, release);
  assert.equal(rebuilt.meta, await readFile(metadata, 'utf8'));
  assert(release.startsWith(rebuilt.meta));
  const values = (key) => Array.from(meta.matchAll(new RegExp(`^// @${key} +(.+)$`, 'gm')), (m) => m[1]);
  assert.deepEqual(values('version'), [pkg.version]);
  assert.deepEqual(values('connect'), ['clankwall.vogel.dev', 'blockedforaireply.com']);
  assert.deepEqual(values('match'), ['https://x.com/*']);
  assert.doesNotMatch(meta, /^\/\/ @(require|resource|include|installURL)\b/m);
  assert.deepEqual(values('updateURL'), [`${base}.meta.js`]);
  assert.deepEqual(values('downloadURL'), [`${base}.user.js`]);
  const readme = await readFile(resolve(root, 'README.md'), 'utf8');
  assert(readme.includes(`(${base}.user.js)`), 'Check the install link in the README');
}
console.log(`Built Clankwall ${pkg.version} in dist/`);
