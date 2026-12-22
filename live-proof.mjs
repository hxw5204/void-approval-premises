#!/usr/bin/env node
// VOID live-proof log: template, validator, local-evidence capture.
//
//   node live-proof.mjs --init ../16-live-proof-log.json [--site <host>]
//   node live-proof.mjs --check ../16-live-proof-log.json
//   node live-proof.mjs --local [--out ../16-live-proof-local.json]
//   node live-proof.mjs --self-test
//
// --check is the gate for claiming L3 (live) / L4 (fresh-site) in copy:
// every act must carry a timestamp, the measured verdict, how it was
// observed (trigger vs Re-evaluate), delay seconds, and a screenshot
// file that exists. Placeholders fail. A log that passes --check is
// the only source Devpost/JUDGES [LIVE: ...] placeholders may quote.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const build = dirname(fileURLToPath(import.meta.url));

// act -> expected verdict. Order is the judge reproduction order.
export const ACTS = [
  ['install', null],          // fresh-site only; verdict n/a
  ['seed', 'valid'],
  ['typo-silent', 'valid'],
  ['cap-900-silent', 'valid'],
  ['cap-5000-void', 'void'],
  ['rollback-heals', 'valid'],
  ['unbound', 'unbound'],
  ['rovo-valid', 'valid'],
  ['rovo-void', 'void'],
  ['mcp-check', null],        // verdict must match panel at call time
];
const REQUIRED_CORE = ['seed', 'typo-silent', 'cap-900-silent',
  'cap-5000-void', 'rollback-heals', 'unbound'];

export function template(site = '') {
  return {
    schema: 'void-live-proof/1',
    site,                       // e.g. example.atlassian.net
    environment: '',            // development | production
    installer: '',              // who installed (fresh-site: not the builder)
    freshSite: false,           // true only if not hand-configured
    installationLink: '',       // Sharing link used (fresh-site)
    seededIssueKey: '',         // real key printed by the panel
    seededProjectKey: '',
    specPageId: '',
    specPageTitle: '',
    startedAt: '',              // ISO, install/seed start
    finishedAt: '',             // ISO, last act
    judgeMinutes: null,         // install -> unbound, unguided
    acts: ACTS.map(([act, expected]) => ({
      act, expectedVerdict: expected, verdict: '', at: '',
      observedVia: '',          // trigger | re-evaluate | panel-open | rovo | mcp
      delaySeconds: null,       // edit save -> verdict visible
      diff: '', changedBy: '', screenshot: '', notes: '',
    })),
    forgeLogs: '',              // one line: trigger event shape seen in logs
    failures: [],               // every failure, verbatim; empty only if none
  };
}

export function validate(log, baseDir = '.') {
  const errors = [];
  const warnings = [];
  const bad = (m) => errors.push(m);
  if (!log || log.schema !== 'void-live-proof/1') bad('schema must be void-live-proof/1');
  for (const f of ['site', 'environment', 'seededIssueKey', 'seededProjectKey',
                   'specPageId', 'specPageTitle', 'startedAt', 'finishedAt']) {
    if (!String(log?.[f] ?? '').trim()) bad(`missing ${f}`);
  }
  if (log?.seededIssueKey && log?.seededProjectKey
      && !log.seededIssueKey.startsWith(`${log.seededProjectKey}-`)) {
    bad(`seededIssueKey ${log.seededIssueKey} not in project ${log.seededProjectKey}`);
  }
  const t0 = Date.parse(log?.startedAt ?? '');
  const t1 = Date.parse(log?.finishedAt ?? '');
  if (!(t1 >= t0)) bad('finishedAt before startedAt');
  if (log?.freshSite) {
    if (!log.installationLink) bad('freshSite log needs installationLink');
    if (log.environment !== 'production') bad('freshSite must be production + Sharing');
    if (!(log.judgeMinutes > 0)) bad('freshSite needs judgeMinutes');
    else if (log.judgeMinutes > 10) warnings.push(
      `judgeMinutes ${log.judgeMinutes} > 10 — 12/19 kill line: cut bonus, keep one reproducible loop`);
  }
  const byAct = new Map((log?.acts ?? []).map((a) => [a.act, a]));
  let lastAt = 0;
  for (const [act, expected] of ACTS) {
    const a = byAct.get(act);
    const core = REQUIRED_CORE.includes(act);
    if (!a || (!a.verdict && !a.at)) {
      if (core) bad(`act ${act}: missing verdict`);
      else warnings.push(`act ${act}: not recorded (bonus/install claim not allowed)`);
      continue;
    }
    if (expected && a.verdict !== expected) {
      bad(`act ${act}: verdict ${a.verdict}, expected ${expected}`);
    }
    const at = Date.parse(a.at ?? '');
    if (!at) bad(`act ${act}: missing/invalid timestamp`);
    else {
      if (at < lastAt) bad(`act ${act}: timestamp goes backwards`);
      lastAt = Math.max(lastAt, at);
    }
    if (!a.observedVia) bad(`act ${act}: observedVia required (trigger vs re-evaluate decides copy)`);
    if (['typo-silent', 'cap-900-silent', 'cap-5000-void', 'rollback-heals'].includes(act)
        && !(a.delaySeconds >= 0)) {
      bad(`act ${act}: delaySeconds required (measured, not guessed)`);
    }
    if (act === 'cap-5000-void' && !/5000/.test(a.diff ?? '')) {
      bad('act cap-5000-void: diff must quote the 5000 crossing');
    }
    if (!a.screenshot) bad(`act ${act}: screenshot required`);
    else if (!existsSync(resolve(baseDir, a.screenshot))) {
      bad(`act ${act}: screenshot not found: ${a.screenshot}`);
    }
    if (/\[LIVE|\[VERIFY|PAY-142|TODO|TBD/.test(JSON.stringify(a))) {
      bad(`act ${act}: placeholder or fictional key left in log`);
    }
  }
  if (!String(log?.forgeLogs ?? '').trim()) {
    warnings.push('forgeLogs empty — trigger event shape unrecorded');
  }
  return { errors, warnings };
}

function localEvidence() {
  const run = (cmd, args) => {
    try {
      return { ok: true, out: execFileSync(cmd, args,
        { cwd: build, encoding: 'utf8', timeout: 180_000 }) };
    } catch (e) {
      return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
    }
  };
  const test = run('npm', ['test']);
  const bench = run('npm', ['run', 'benchmark']);
  const demo = run('npm', ['run', 'demo']);
  const panel = run('npm', ['run', 'panel:test']);
  const hash = (rel) => createHash('sha256')
    .update(readFileSync(join(build, rel))).digest('hex').slice(0, 16);
  return {
    schema: 'void-local-evidence/1',
    capturedAt: new Date().toISOString(),
    level: 'L2 local only — not live, not fresh-site',
    tests: { pass: test.ok,
             count: Number(/tests (\d+)/.exec(test.out)?.[1] ?? 0) },
    benchmark: { pass: bench.ok && /13\/13/.test(bench.out), tasks: '13/13' },
    demo: { pass: demo.ok },
    panelSmoke: { pass: panel.ok,
                  count: (panel.out.match(/^✓/gm) ?? []).length },
    hashes: {
      'manifest.yml': hash('manifest.yml'),
      'src/index.js': hash('src/index.js'),
      'src/atlassian.js': hash('src/atlassian.js'),
      'static/void-panel/index.html': hash('static/void-panel/index.html'),
    },
  };
}

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
if (args.includes('--help') || !args.length) {
  console.log('usage: live-proof.mjs --init <log.json> [--site <host>]'
    + ' | --check <log.json> | --local [--out <file>] | --self-test');
} else if (args.includes('--init')) {
  const path = opt('--init');
  writeFileSync(path, JSON.stringify(template(opt('--site') ?? ''), null, 2) + '\n');
  console.log(`wrote ${path} — fill every act from the live run, then --check`);
} else if (args.includes('--check')) {
  const path = opt('--check');
  const log = JSON.parse(readFileSync(path, 'utf8'));
  const { errors, warnings } = validate(log, dirname(resolve(path)));
  for (const w of warnings) console.log(`WARN ${w}`);
  for (const e of errors) console.log(`RED  ${e}`);
  console.log(errors.length
    ? `\n${errors.length} RED — do not quote this log in submission copy`
    : '\nlive-proof log OK — [LIVE] placeholders may quote it');
  process.exit(errors.length ? 1 : 0);
} else if (args.includes('--local')) {
  const evidence = localEvidence();
  const out = opt('--out');
  if (out) writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence, null, 2));
  const ok = evidence.tests.pass && evidence.benchmark.pass
    && evidence.demo.pass && evidence.panelSmoke.pass;
  process.exit(ok ? 0 : 1);
} else if (args.includes('--self-test')) {
  // Synthetic complete log against this file as a stand-in screenshot.
  const log = template('example.atlassian.net');
  Object.assign(log, { environment: 'production', installer: 'stranger',
    freshSite: true, installationLink: 'https://example.invalid/install',
    seededIssueKey: 'DEMO-4', seededProjectKey: 'DEMO', specPageId: '123',
    specPageTitle: 'Payments checkout v2 — spec',
    startedAt: '2026-12-19T18:00:00Z', finishedAt: '2026-12-19T18:08:00Z',
    judgeMinutes: 8, forgeLogs: 'avi:confluence:updated:page content.id' });
  log.acts.forEach((a, i) => Object.assign(a, {
    verdict: a.expectedVerdict ?? 'valid',
    at: `2026-12-19T18:0${i}:00Z`, observedVia: 'trigger',
    delaySeconds: 3, diff: a.act === 'cap-5000-void' ? '500 -> 5000' : '',
    screenshot: 'live-proof.mjs',
  }));
  const good = validate(log, build);
  const broken = validate(template(), build);
  console.log(`self-test complete-log errors=${good.errors.length} (want 0), `
    + `empty-template errors=${broken.errors.length} (want >0)`);
  process.exit(good.errors.length === 0 && broken.errors.length > 0 ? 0 : 1);
} else {
  console.error('unknown args; see --help');
  process.exit(2);
}
