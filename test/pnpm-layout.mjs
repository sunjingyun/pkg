import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = fileURLToPath(new URL('../lib-es5/bin.js', import.meta.url));
for (const layout of ['isolated', 'hoisted']) {
  test('pnpm ' + layout + ' preserves scoped links, exports and two versions', t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-layout-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const write = (name, data) => {
      const file = path.join(cwd, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    };
    write('pnpm-workspace.yaml', 'nodeLinker: ' + layout + '\n');
    write('package.json', {
      name: 'app', private: true, dependencies: { left: 'file:./left', right: 'file:./right' }
    });
    for (const [name, version] of [['left', 1], ['right', 2]]) {
      write(name + '/package.json', {
        name, version: '1.0.0', main: 'index.cjs',
        dependencies: { '@sample/data': 'file:../data' + version }
      });
      write(name + '/index.cjs', "module.exports = require('@sample/data')");
      const dir = 'data' + version;
      write(dir + '/package.json', {
        name: '@sample/data', version: version + '.0.0', exports: './entry.cjs'
      });
      write(dir + '/entry.cjs', "module.exports = n => require('fs').readFileSync(require('path').join(__dirname, 'locales', n), 'utf8')");
      write(dir + '/locales/en.txt', 'version-' + version);
      write(dir + '/locales/unrelated.js', 'module.exports = "private"');
    }
    write('main.js', "console.log(require('left')(process.argv[2]), require('right')(process.argv[2]))");
    write('config.json', { pkg: {
      protectSources: true, strictBytecode: true, report: 'report.json',
      moduleAssets: { '@sample/data': ['locales/*.txt'] }
    } });
    execFileSync('pnpm', ['install', '--offline', '--ignore-scripts'], { cwd });
    const run = (cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();
    assert.equal(run(process.execPath, ['main.js', 'en.txt']), 'version-1 version-2');
    run(process.execPath, [cli, 'main.js', '-c', 'config.json', '-t', 'node24.18.0', '-o', 'app.exe']);
    fs.rmSync(path.join(cwd, 'node_modules'), { recursive: true });
    assert.equal(run(path.join(cwd, 'app.exe'), ['en.txt']), 'version-1 version-2');
    const report = JSON.parse(fs.readFileSync(path.join(cwd, 'report.json')));
    assert.equal(report.sourceAudit.length, 0);
    assert.equal(report.failures.length, 0);
    assert.equal(report.outputs.filter(o => o.snap.endsWith('/en.txt')).length, 2);
  });
}
