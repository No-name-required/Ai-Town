// Builds docs/ (the published output served by the Cloudflare Worker and Netlify).
// Runs the normal Vite build, then packs the JS bundle into gzip+base64 parts
// written to docs/v2/bundle-00.b64 …; docs/loader.js reassembles them from
// ./v2/. Parts are staged under v2/ so a new build can be uploaded next to the
// live one and docs/loader.js is switched only once every part is in place
// (never point the production loader at an incomplete bundle).
//
//   node scripts/build-docs.mjs
//
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const out = path.join(root, 'docs');
const PART = 5280;

execSync('npx vite build', { cwd: root, stdio: 'inherit' });

const assetsDir = path.join(dist, 'assets');
const jsFile = fs.readdirSync(assetsDir).find((f) => /^index-.*\.js$/.test(f));
const cssFile = fs.readdirSync(assetsDir).find((f) => /^index-.*\.css$/.test(f));
if (!jsFile || !cssFile) throw new Error('Expected dist/assets/index-*.js and index-*.css — did the Vite build run?');

const js = fs.readFileSync(path.join(assetsDir, jsFile));
const gz = zlib.gzipSync(js, { level: 9 });
const b64 = gz.toString('base64');
const parts = [];
for (let i = 0; i < b64.length; i += PART) parts.push(b64.slice(i, i + PART));

const v2 = path.join(out, 'v2');
fs.mkdirSync(path.join(out, 'assets'), { recursive: true });
fs.mkdirSync(v2, { recursive: true });
// clear old hashed assets + bundles so nothing stale is left behind
for (const f of fs.readdirSync(path.join(out, 'assets'))) {
  if (/^index-.*\.(js|css)$/.test(f)) fs.rmSync(path.join(out, 'assets', f));
}
// legacy top-level parts (pre-v2) are no longer used by the loader — remove them
for (const f of fs.readdirSync(out)) {
  if (/^bundle-\d+\.b64$/.test(f)) fs.rmSync(path.join(out, f));
}
// previous v2 parts are replaced by this build
for (const f of fs.readdirSync(v2)) {
  if (/^bundle-\d+\.b64$/.test(f)) fs.rmSync(path.join(v2, f));
}

fs.writeFileSync(path.join(out, 'assets', cssFile), fs.readFileSync(path.join(assetsDir, cssFile)));
const names = [];
parts.forEach((p, i) => {
  const n = String(i).padStart(2, '0');
  names.push(n);
  fs.writeFileSync(path.join(v2, `bundle-${n}.b64`), p);
});

fs.writeFileSync(path.join(out, 'index.html'), `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AI Village — Your Town of Agents</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link href="https://fonts.googleapis.com/css2?family=Fredoka:wght@500;600;700&family=Nunito:ital,wght@0,400;0,600;0,700;0,800;0,900;1,400&display=swap" rel="stylesheet" />
    <link rel="stylesheet" crossorigin href="./assets/${cssFile}">
  </head>
  <body>
    <div id="root"></div>
    <script src="./loader.js"></script>
  </body>
</html>
`);

fs.writeFileSync(path.join(out, 'loader.js'), `// Loads the compressed village bundle from small base64 parts and starts the app.
(async () => {
  const parts = ${JSON.stringify(names)};
  let b64 = '';
  for (const part of parts) {
    const res = await fetch(\`./v2/bundle-\${part}.b64\`);
    if (!res.ok) throw new Error(\`Could not load bundle-\${part}.b64 (\${res.status})\`);
    b64 += (await res.text()).replace(/\\s+/g, '');
  }
  const bin = atob(b64);
  const gz = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
  const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
  const code = await new Response(stream).text();
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  await import(url);
})().catch((err) => {
  console.error(err);
  const root = document.getElementById('root');
  if (root) {
    root.innerHTML = '<div style="font-family:system-ui,sans-serif;padding:32px 20px;text-align:center;color:#17351f">' +
      '<h1>🏡 The village could not load</h1>' +
      '<p>Please refresh the page in an up-to-date browser. If it still fails, the full source is at ' +
      '<a href="https://github.com/No-name-required/Ai-Town">github.com/No-name-required/Ai-Town</a>.</p></div>';
  }
});
`);
if (!fs.existsSync(path.join(out, '.nojekyll'))) fs.writeFileSync(path.join(out, '.nojekyll'), '');

console.log(`docs/ built: JS ${js.length} B → gzip ${gz.length} B → base64 ${b64.length} chars → ${parts.length} parts in docs/v2/ (${names.join(', ')}); loader points at ./v2/bundle-; CSS ${cssFile} (${fs.statSync(path.join(out, 'assets', cssFile)).size} B)`);
