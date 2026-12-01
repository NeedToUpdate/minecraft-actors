// Overlays Minecraft 26.2/26.3 data onto the installed minecraft-data package.
//
// Why: the live server runs Paper 26.3 (protocol 777). minecraft-data 3.119 on npm has no
// 26.3 data, and the server has no ViaBackwards. The 26.3 data is in an open upstream PR
// stack (PrismarineJS/minecraft-data #1301 + #1345). This pins the reviewed commit, fetches
// only the files the new versions reference, and adds their entries to the package's index.
// Remove this script once a minecraft-data release on npm includes 26.3.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REPO = 'https://github.com/suisarbre/minecraft-data.git';
const COMMIT = '312f3cada17a7d9e2e1a1834fe26f17296163096'; // PR #1345 head, reviewed 2026-11-29
const VERSIONS = ['26.2', '26.3'];

const pkgDir = path.resolve('node_modules/minecraft-data');
const dataDir = path.join(pkgDir, 'minecraft-data', 'data');
const marker = path.join(pkgDir, '.mc-actors-26.3-overlay');
const indexFile = path.join(pkgDir, 'data.js');
const pristineIndex = path.join(pkgDir, 'data.orig.js');

if (!existsSync(pkgDir)) process.exit(0);
if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === COMMIT) {
  console.log(`[setup-mcdata] 26.3 overlay already at ${COMMIT.slice(0, 10)}`);
  process.exit(0);
}

const work = mkdtempSync(path.join(tmpdir(), 'mcdata-'));
const git = (...args) => execFileSync('git', args, { cwd: work, stdio: ['ignore', 'ignore', 'inherit'] });
const sparse = (patterns) => { writeFileSync(path.join(work, '.git/info/sparse-checkout'), patterns.join('\n') + '\n'); git('read-tree', '-mu', 'HEAD'); };

try {
  git('init', '-q');
  git('remote', 'add', 'origin', REPO);
  git('config', 'core.sparseCheckout', 'true');
  git('fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', COMMIT);
  git('update-ref', 'HEAD', 'FETCH_HEAD');

  sparse(['data/dataPaths.json']);
  const incoming = JSON.parse(readFileSync(path.join(work, 'data/dataPaths.json'), 'utf8'));

  // Every file a new version references, wherever it lives (often an older version's dir).
  const wanted = VERSIONS.flatMap((v) => Object.entries(incoming.pc[v]).map(([k, dir]) => ({ v, k, dir })));
  sparse(['data/dataPaths.json', 'data/pc/common/', ...wanted.map(({ k, dir }) => `data/${dir}/${k}.*`)]);

  const copyDir = (rel, overwrite) => {
    const from = path.join(work, 'data', rel);
    if (!existsSync(from)) return;
    mkdirSync(path.join(dataDir, rel), { recursive: true });
    for (const f of readdirSync(from)) {
      const to = path.join(dataDir, rel, f);
      if (overwrite || !existsSync(to)) copyFileSync(path.join(from, f), to);
    }
  };
  copyDir('pc/common', true);
  for (const dir of new Set(wanted.map((w) => w.dir))) copyDir(dir, VERSIONS.some((v) => dir === `pc/${v}`));

  // Index entries in the same shape bin/generate_data.js produces.
  const entry = (v) => {
    const lines = Object.entries(incoming.pc[v]).map(([k, dir]) => {
      const loc = `minecraft-data/data/${dir}/`;
      if (existsSync(path.join(pkgDir, loc, `${k}.json`))) return `      get ${k} () { return require("./${loc}${k}.json") }`;
      const file = readdirSync(path.join(pkgDir, loc)).find((f) => f.startsWith(k + '.'));
      if (!file) throw new Error(`[setup-mcdata] ${v}: referenced file missing: ${loc}${k}`);
      return `      ${k}: __dirname + '/${loc}${file}'`;
    });
    return `    '${v}': {\n${lines.join(',\n')}\n    }`;
  };

  if (!existsSync(pristineIndex)) copyFileSync(indexFile, pristineIndex);
  const index = readFileSync(pristineIndex, 'utf8');
  const pcEnd = index.indexOf("\n  },\n  'bedrock'");
  if (pcEnd < 0) throw new Error('[setup-mcdata] unexpected data.js layout; cannot find end of pc section');
  writeFileSync(indexFile, index.slice(0, pcEnd) + ',\n' + VERSIONS.map(entry).join(',\n') + index.slice(pcEnd));

  // Register the versions so minecraft-data resolves "26.3" and protocol 777.
  const shippedPaths = JSON.parse(readFileSync(path.join(dataDir, 'dataPaths.json'), 'utf8'));
  for (const v of VERSIONS) shippedPaths.pc[v] = incoming.pc[v];
  writeFileSync(path.join(dataDir, 'dataPaths.json'), JSON.stringify(shippedPaths, null, 2));

  writeFileSync(marker, COMMIT);
  console.log(`[setup-mcdata] overlaid pc ${VERSIONS.join(', ')} from ${COMMIT.slice(0, 10)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
