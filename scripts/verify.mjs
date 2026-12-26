import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const temp = mkdtempSync(join(tmpdir(), 'scheduler-pack-'));
const name = 'multi-exchange-twap-scheduler-mcp';
const run = (bin, args, cwd = temp) =>
  execFileSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 10e6 });
try {
  const [pack] = JSON.parse(
    run('npm', ['pack', '--json', '--pack-destination', temp], process.cwd()),
  );
  const files = run('tar', ['-tzf', pack.filename]).trim().split('\n');
  for (const file of files) {
    assert.match(
      file,
      /^package\/(?:LICENSE|README\.md|package\.json|dist\/(?:cli|domain|index|journal|market|orders|scheduler|server)\.(?:d\.ts|js))$/,
    );
    const content = run('tar', ['-xOzf', pack.filename, file]);
    const forbidden =
      /\/workspace|\/home\/box|-----BEGIN [^\n]*PRIVATE KEY|(?:gh[pousr]_|github_pat_|sk-)[\w-]{20,}|AKIA[A-Z\d]{16}|(?:api[_-]?(?:secret|key)|password|privatekey|token)["']?\s*[:=]\s*['"][^'"]{8,}['"]|Bearer [\w.-]{16,}/i;
    assert.ok(
      !forbidden.test(content),
      'Sensitive material or local path in ' + file,
    );
  }
  for (const file of ['LICENSE', 'README.md', 'dist/index.d.ts'])
    assert.ok(files.includes('package/' + file));
  writeFileSync(join(temp, 'package.json'), '{"private":true,"type":"module"}');
  run('npm', [
    'install',
    '--ignore-scripts',
    '--no-fund',
    '--no-audit',
    join(temp, pack.filename),
  ]);
  assert.match(
    run(join(temp, 'node_modules', '.bin', name), ['--help']),
    /--transport/,
  );
  const example = `import { Scheduler, buildSchedule, fixture } from '${name}';
 const result = buildSchedule({symbol:'BTC',side:'buy',totalNotionalUsd:100,slices:2,durationMinutes:5},[fixture('gateio',1800000000000)]);
 if(result.arrivalMid!==100 || new Scheduler().list().exchanges.length!==10)throw Error('Invalid library');`;
  writeFileSync(join(temp, 'check.mts'), example);
  run(process.execPath, ['--input-type=module', '-e', example]);
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  execFileSync(
    process.execPath,
    [
      tsc,
      '--noEmit',
      '--strict',
      '--target',
      'ES2023',
      '--module',
      'NodeNext',
      'check.mts',
    ],
    { cwd: temp, stdio: 'inherit' },
  );
  console.log(
    'Verified',
    pack.filename,
    files.length,
    'files, clean install, CLI, ESM and declarations',
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
