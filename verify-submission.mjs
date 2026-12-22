#!/usr/bin/env node
// VOID submission gate (new 2026-12-14). Run before production deploy,
// before repo publish, and before Devpost submit:
//   node verify-submission.mjs            # report, exit 1 on any RED
//   node verify-submission.mjs --strict   # also fail on WARN
// Checks only local files. Live claims (install link, video, Rovo/MCP)
// must be proven on a fresh site and recorded in the live-proof log;
// this script flags where those proofs are still missing from copy.
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const build = dirname(fileURLToPath(import.meta.url));
const root = join(build, '..');
const strict = process.argv.includes('--strict');
let red = 0, warn = 0;
const say = (level, msg) => {
  if (level === 'RED') red++; if (level === 'WARN') warn++;
  console.log(`${level.padEnd(4)} ${msg}`);
};
const read = (p) => existsSync(p) ? readFileSync(p, 'utf8') : null;

// 1. Tests / benchmark actually pass, and copy quotes the real counts.
let testCount = null;
try {
  const out = execFileSync('npm', ['test'], { cwd: build, encoding: 'utf8' });
  testCount = Number(/tests (\d+)/.exec(out)?.[1]);
  say('OK', `npm test passes (${testCount} tests)`);
} catch { say('RED', 'npm test FAILS'); }
try {
  const out = execFileSync('npm', ['run', 'benchmark'],
    { cwd: build, encoding: 'utf8' });
  say(/13\/13/.test(out) ? 'OK' : 'RED', 'benchmark 13/13 fixture tasks');
} catch { say('RED', 'benchmark FAILS'); }

// Package layout keeps the docs beside build/; the repo keeps them in docs/.
function docPath(f) {
  const repo = join(build, 'docs', f);
  return existsSync(repo) ? repo : join(root, f);
}
const judgeFacing = [
  ['build/README.md', join(build, 'README.md')],
  ['build/JUDGES.md', join(build, 'JUDGES.md')],
  ['10-devpost-entry.md', docPath('10-devpost-entry.md')],
  ['05-demo-script.md', docPath('05-demo-script.md')],
];
for (const [name, path] of judgeFacing) {
  const text = read(path);
  if (!text) { say('RED', `${name} missing`); continue; }
  const stale = [...text.matchAll(/\b17 (?:tests|automated tests)\b|17\/17/g)];
  if (stale.length) say('RED',
    `${name}: stale test count (says 17, actual ${testCount}) x${stale.length}`);
  if (/fixture-rendered prototype|wiring is (?:still )?in progress|handlers evaluate a stored snapshot/.test(text))
    say('RED', `${name}: describes pre-wiring state; contradicts shipped code`);
  const verify = (text.match(/\[(?:VERIFY|LIVE)[:\]]/g) || []).length;
  if (verify) say('WARN',
    `${name}: ${verify} [VERIFY]/[LIVE] placeholders — fill from live-proof log or cut`);
  const pay = (text.match(/PAY-142/g) || []).length;
  if (pay) say('RED',
    `${name}: PAY-142 x${pay} — fictional key in judge copy; seed key is site-dependent`);
  const pct = (text.match(/\b(?:40|69|20)%/g) || []).length;
  if (pct) say('WARN',
    `${name}: benchmark percentages x${pct} — denominators differ, quote task table instead`);
  const counts = [...text.matchAll(/\b(\d+) (?:automated )?tests\b/g)]
    .map((m) => Number(m[1]));
  for (const c of counts) {
    if (testCount && c !== testCount) say('RED',
      `${name}: says ${c} tests, actual ${testCount}`);
  }
}

// 2. Manifest: modules, scopes, app.id present. The Rovo agent and
// rovo:mcp were removed for the submission (never invoked live; rovo:mcp
// needs app.rovo from 2027-01-05, which the CLI schema rejects). The
// settled version has no Rovo surface at all: ANY appearance — a
// rovo/action module or the app.rovo flag — is RED (Dot R2: the old
// check passed a manifest that declared both, as long as they came
// as a pair).
const manifest = read(join(build, 'manifest.yml')) ?? '';
for (const mod of ['jira:issuePanel', 'trigger:'])
  say(manifest.includes(mod) ? 'OK' : 'RED', `manifest has ${mod}`);
const declaresRovo = /^ {2}(rovo:agent|rovo:mcp|action):\s*$/m.test(manifest);
const appRovo = /^ {2}rovo:\s*$/m.test(manifest);
say(declaresRovo || appRovo ? 'RED' : 'OK',
  declaresRovo || appRovo
    ? 'manifest declares a Rovo/MCP/action surface — the settled version has none'
    : 'manifest declares no Rovo/MCP/action surface (none claimed)');
say(/^\s+id: ari:cloud:ecosystem::app\//m.test(manifest) ? 'OK' : 'RED',
  'manifest app.id set');
const scopes = [...manifest.matchAll(/^\s+- ((?:read|write|delete|storage):[\w.:-]+)$/gm)]
  .map((m) => m[1]);
// 13 scopes: CG-47 added read/write:app-data:jira and the seed
// rollback needs delete:page:confluence; each is argued in the
// README scope table. Growth past 13 is RED.
say(scopes.length <= 13 ? 'WARN' : 'RED',
  `manifest scopes (${scopes.length}): ${scopes.join(', ')} — justify each in Devpost copy`);

for (const rel of ['manifest.yml', 'roadmap/rovo/mcp-tools.json']) {
  const text = read(join(build, rel)) ?? '';
  say(/PAY-142|e\.g\. PAY\b/.test(text) ? 'RED' : 'OK',
    `${rel}: no fictional seeded-key example for judges/Rovo to copy`);
}
try {
  execFileSync('node', ['live-proof.mjs', '--self-test'],
    { cwd: build, encoding: 'utf8' });
  say('OK', 'live-proof validator self-test');
} catch { say('RED', 'live-proof validator self-test FAILS'); }
const liveLogFile = ['16-live-proof-log.json', 'live-proof-log.json']
  .map((f) => [join(root, f), join(build, f), join(build, 'docs', f)]).flat()
  .find((p) => existsSync(p));
say(liveLogFile ? 'OK' : 'WARN',
  'live-proof log present (L3/L4 evidence) — absent means no live claim in copy');
if (liveLogFile) {
  try {
    execFileSync('node', ['live-proof.mjs', '--check', liveLogFile],
      { cwd: build, encoding: 'utf8' });
    say('OK', 'live-proof log passes live-proof.mjs --check');
  } catch { say('RED', 'live-proof log FAILS live-proof.mjs --check'); }
}

// 3. Panel build is fresh and self-contained.
const panel = read(join(build, 'static/void-panel/index.html')) ?? '';
say(panel.length > 50_000 ? 'OK' : 'RED',
  `panel single file ${(panel.length / 1024).toFixed(0)} KiB`);
say(/(?:src|href)=[\"']https?:\/\//.test(panel)
  ? 'WARN' : 'OK', 'panel external URLs (expect none)');
try {
  execFileSync('node', ['static/build.mjs', '--check'],
    { cwd: build, encoding: 'utf8' });
  say('OK', 'panel index.html matches src (build --check)');
} catch { say('RED', 'panel index.html stale vs src — npm run panel:build'); }
// The smoke suite is EXECUTED here, not counted (Dot R2): counting
// check(' lines in the source proved the file exists, not that the
// panel works.
try {
  const out = execFileSync('node', ['static/smoke.mjs'],
    { cwd: build, encoding: 'utf8' });
  const passed = (out.match(/✓/g) ?? []).length;
  say('OK', `panel smoke executed: ${passed} checks passed`);
} catch (e) {
  say('RED', `panel smoke FAILS when executed: ${String(e.stdout ?? '').trim().slice(-300)}`);
}

// 4. No secrets in publishable tree (node_modules excluded).
const secretRe = /(api[_-]?token|password|secret|private[_-]?key)\s*[:=]\s*['"](?![<{])[^'"]{8,}['"]|ATATT[\w-]{20,}|sk-[A-Za-z0-9]{20,}/i;
const walk = (dir) => readdirSync(dir).flatMap((e) => {
  if (e === 'node_modules' || e === '.git') return [];
  const p = join(dir, e);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
let leaks = 0;
for (const f of walk(build)) {
  if (!/\.(js|mjs|md|yml|json|html|sh|svg)$/.test(f)) continue;
  if (secretRe.test(readFileSync(f, 'utf8'))) { leaks++; say('RED', `possible secret in ${f}`); }
}
if (!leaks) say('OK', 'no secret-shaped strings in build/ (excl. node_modules)');

// 5. Repo hygiene for public publish.
const gitignore = read(join(build, '.gitignore')) ?? '';
for (const pat of ['node_modules', '.env', '*.log'])
  say(gitignore.includes(pat) ? 'OK' : 'WARN', `.gitignore covers ${pat}`);
say(existsSync(join(build, 'LICENSE')) ? 'OK' : 'WARN',
  existsSync(join(build, 'LICENSE')) ? 'LICENSE file present'
    : 'no LICENSE file (pick one before public repo)');

console.log(`\n${red} RED, ${warn} WARN` +
  (red ? ' — do not submit/publish' : strict && warn ? ' — strict fail' : ' — local gate green'));
process.exit(red || (strict && warn) ? 1 : 0);
