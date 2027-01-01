'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { resolveModule } = require('../../lib-es5/resolver');
const {
  prepareImports,
  transformESMtoCJS,
} = require('../../lib-es5/esm-transformer');
const { BuildReport, verifyResolution } = require('../../lib-es5/build-report');
const {
  parseInput,
  resolveFlags,
  validatePkgConfig,
} = require('../../lib-es5/config');
const { STORE_BLOB, STORE_CONTENT } = require('../../lib-es5/common');
const walk = require('../../lib-es5/walker').default;

const { follow } = require('../../lib-es5/follow');
const { execFileSync } = require('node:child_process');
const { need, system } = require('@sunjingyun/pkg-fetch');
const nodeRange = 'node24.18.0';

function fixture(t) {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-node24-')),
  );
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const file = (name, data) => {
    const dest = path.join(base, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(
      dest,
      typeof data === 'string' ? data : JSON.stringify(data),
    );
    return dest;
  };
  const config = {
    name: 'app',
    imports: {
      '#local': { import: './import.mjs', require: './require.cjs' },
      '#dep': 'dual',
    },
  };
  const configPath = file('package.json', config);
  file('require.cjs', 'module.exports = 42');
  file('import.mjs', 'export default 24');
  const entry = file('entry.js', '');
  const dep = 'node_modules/dual/';
  file(dep + 'package.json', {
    name: 'dual',
    exports: {
      '.': { node: { import: './import.mjs', require: './require.cjs' } },
      './sync': [{ 'module-sync': './sync.mjs', default: './require.cjs' }],
      './condition': { custom: './import.mjs', default: './require.cjs' },
    },
  });
  file(dep + 'import.mjs', 'export default 24');
  file(dep + 'require.cjs', 'module.exports = 42');
  file(
    dep + 'sync.mjs',
    'const x = () => 24; export { x as "module.exports" };',
  );
  const report = new BuildReport();
  const run = (options = {}) =>
    walk({ base, config, configPath, toplevel: true }, entry, configPath, {
      bytecode: true,
      report,
      ...options,
    });
  return { base, entry, file, report, run };
}

test('exports, imports, module-sync, custom conditions and native parity', (t) => {
  const { base, entry } = fixture(t);
  const edges = [];
  for (const [specifier, kind, suffix] of [
    ['dual', 'require', 'require.cjs'],
    ['dual', 'import', 'import.mjs'],
    ['dual/sync', 'require', 'sync.mjs'],
    ['#local', 'dynamic-import', 'import.mjs'],
    ['#dep', 'require', 'require.cjs'],
  ]) {
    const { resolved } = resolveModule(specifier, { basedir: base, kind });
    assert.equal(path.basename(resolved), suffix);
    edges.push({ importer: entry, specifier, kind, resolved });
  }
  assert.equal(
    path.basename(
      resolveModule('dual/sync', { basedir: base, moduleSync: false }).resolved,
    ),
    'require.cjs',
  );
  assert.equal(
    path.basename(
      resolveModule('dual/condition', { basedir: base, conditions: ['custom'] })
        .resolved,
    ),
    'import.mjs',
  );
  if (process.features.require_module) {
    const binary = process.env.PKG_TEST_NODE || process.execPath;
    assert.deepEqual(verifyResolution(binary, edges).differences, []);
    assert.equal(
      verifyResolution(binary, [{ ...edges[0], resolved: entry }]).differences
        .length,
      1,
    );
  }
});

test('module.exports interop and strict top-level await', () => {
  const result = transformESMtoCJS(
    'const f = () => 42; export { f as "module.exports" };',
    'mod.mjs',
    true,
  );
  const mod = { exports: {} };
  new Function('module', result.code)(mod);
  assert.equal(mod.exports(), 42);
  assert.throws(
    () => transformESMtoCJS('await ready();', 'mod.mjs', true),
    /Top-level await/,
  );
  assert.doesNotThrow(() =>
    transformESMtoCJS(
      'export async function f() { await ready(); }',
      'mod.mjs',
      true,
    ),
  );
});

test('literal imports use the import branch and preserve deferred loading', async (t) => {
  const { file, run, report, entry } = fixture(t);
  file('entry.js', 'module.exports = () => import("dual");');
  const { records } = await run({ strictBytecode: true });
  assert(
    report.edges.some(
      (e) => e.kind === 'dynamic-import' && e.resolved.endsWith('import.mjs'),
    ),
  );
  const loaded = [];
  const mod = { exports: {} };
  new Function('module', 'require', records[entry].body.toString())(
    mod,
    (name) => {
      loaded.push(name);
      return 24;
    },
  );
  const pending = mod.exports();
  assert.deepEqual(loaded, []);
  assert.equal((await pending).default, 24);
  assert.match(loaded[0], /import.mjs$/);
});

test('second resolution keeps exports and imports when ignoring another manifest', async (t) => {
  const { base } = fixture(t);
  const options = {
    basedir: base,
    kind: 'import',
    ignoreFile: path.join(base, 'unrelated/package.json'),
  };
  assert.equal(
    await follow('dual', options),
    path.join(base, 'node_modules/dual/import.mjs'),
  );
  assert.equal(await follow('#local', options), path.join(base, 'import.mjs'));
});

test('workspace symlinks and importer-specific dynamic dependencies', async (t) => {
  const { file, run, report, base } = fixture(t);
  file('packages/sdk/package.json', { name: 'sdk', exports: './index.cjs' });
  file('packages/sdk/index.cjs', 'module.exports = name => require(name)');
  const nested = file(
    'packages/sdk/node_modules/helper/index.js',
    'module.exports = 42',
  );
  file('node_modules/helper/index.js', 'module.exports = 0');
  const link = path.join(base, 'node_modules/sdk');
  fs.symlinkSync(path.join(base, 'packages/sdk'), link, 'junction');
  assert.equal(
    resolveModule('sdk', { basedir: base }).resolved,
    path.join(base, 'packages/sdk/index.cjs'),
  );
  file('entry.js', 'require("sdk")');
  const { records, symLinks } = await run({
    includeModules: [{ from: 'sdk', modules: ['helper'] }, 'dual'],
  });
  assert.equal(records[nested][STORE_BLOB], true);
  assert.equal(symLinks[link], path.join(base, 'packages/sdk'));
  assert(report.edges.some((e) => e.kind === 'dynamic'));
  assert(
    report.edges.some((e) => e.kind === 'include' && e.specifier === 'dual'),
  );
  assert(
    report.edges.some((e) => e.kind === 'include' && e.resolved === nested),
  );
});

test('strict flags, required vs optional edges and disclosure audit', async (t) => {
  const { file, run, report } = fixture(t);
  const flags = resolveFlags(
    parseInput([
      '--strict-bytecode',
      '--verify-resolution',
      '--report',
      'out.json',
      '.',
    ]).flags,
    {},
  );
  assert(flags.strictBytecode && flags.verifyResolution);
  assert.equal(flags.report, 'out.json');
  assert.throws(() =>
    resolveFlags({}, { strictBytecode: true, fallbackToSource: true }),
  );
  assert.throws(() =>
    validatePkgConfig({ includeModules: [{ from: 'x', modules: [1] }] }),
  );
  file('entry.js', 'try { require("not-installed-optional") } catch {}');
  await run({ strictBytecode: true });
  assert(report.edges.some((edge) => edge.optional && edge.error));
  file('entry.js', 'require("not-installed-required")');
  await assert.rejects(run({ strictBytecode: true }), /not-installed-required/);
  await assert.rejects(
    run({ includeModules: ['missing-include'] }),
    /missing-include/,
  );
  assert.throws(
    () =>
      report.collect({ x: { file: 'bad.js', [STORE_CONTENT]: true } }, true),
    /Unexpected/,
  );
  const output = file('audit.json', '');
  await report.save(output);
  assert.equal(
    JSON.parse(fs.readFileSync(output)).modules.at(-1).disclosure,
    'unexpected',
  );
});

test('producer audits actual output and stops on fabrication errors', async (t) => {
  const { file, report } = fixture(t);
  const binaryPath = file(
    'base',
    '\0' +
      '// BAKERY '.repeat(20) +
      '// PAYLOAD_POSITION //// PAYLOAD_SIZE //// PRELUDE_POSITION //// PRELUDE_SIZE //',
  );
  const output = file('output', '');
  const producer = require('../../lib-es5/producer').default;
  const fabricator = require('../../lib-es5/fabricator');
  const args = {
    backpack: {
      entrypoint: '/app.js',
      prelude: '',
      stripes: [
        { store: STORE_BLOB, snap: '/app.js', buffer: Buffer.from('source') },
      ],
    },
    bakes: [],
    slash: '/',
    symLinks: {},
    doCompress: 0,
    report,
    target: { output, binaryPath },
  };
  const mock = t.mock.method(fabricator, 'fabricateTwice', (...args) => {
    process.nextTick(args.at(-1), new Error('compile failure'));
  });
  await assert.rejects(
    producer({ ...args, strictBytecode: true }),
    /compile failure/,
  );
  assert.equal(report.failures[0].action, 'abort');
  assert.equal(report.outputs.length, 0);
  await producer({ ...args, fallbackToSource: true });
  assert.equal(report.outputs[0].store, 'content');
  assert.equal(report.failures.at(-1).action, 'source');
  await producer(args);
  assert.equal(report.failures.at(-1).action, 'skip');
  assert.equal(report.outputs.length, 1);
  mock.mock.mockImplementation((...args) =>
    process.nextTick(args.at(-1), null, Buffer.from('blob')),
  );
  await producer({ ...args, strictBytecode: true });
  assert.equal(report.outputs.at(-1).store, 'bytecode');
  assert.equal(report.outputs.at(-1).bytes, 4);
  const content = {
    store: STORE_CONTENT,
    snap: '/app.js',
    buffer: Buffer.from('raw'),
  };
  const protectedArgs = {
    ...args,
    protectSources: true,
    backpack: { ...args.backpack, stripes: [content] },
  };
  await assert.rejects(producer(protectedArgs), /Unexpected source in output/);
  assert.equal(report.sourceAudit.at(-1).disclosure, 'unexpected');
  content.disclosure = 'allowlist';
  await producer({ ...protectedArgs, doCompress: 1 });
  assert.equal(report.sourceAudit.at(-1).disclosure, 'allowlist');
  content.snap = '/app.js.map';
  await assert.rejects(producer(protectedArgs), /Unexpected source in output/);
});

test('static imports, re-exports and CommonJS resolve distinct branches', async (t) => {
  const { file, run, report, base } = fixture(t);
  file('entry.js', 'require("./entry.mjs"); require("dual");');
  file(
    'entry.mjs',
    'import value from "dual"; export { default as local } from "#local"; export default value;',
  );
  const { records } = await run({ strictBytecode: true });
  assert(records[path.join(base, 'node_modules/dual/require.cjs')][STORE_BLOB]);
  assert(records[path.join(base, 'node_modules/dual/import.mjs')][STORE_BLOB]);
  assert(records[path.join(base, 'import.mjs')][STORE_BLOB]);
  assert.match(
    records[path.join(base, 'entry.mjs')].body.toString(),
    /dual\/import.js/,
  );
  assert(
    report.edges.some((e) => e.kind === 'import' && e.specifier === '#local'),
  );
  assert(report.transformations.includes(path.join(base, 'entry.mjs')));
});

test('explicit assets and public packages remain auditable', async (t) => {
  const { base, file, run, report } = fixture(t);
  file('entry.js', 'require("dual");');
  const asset = file('client.js', 'module.exports = 1');
  const configPath = path.join(base, 'package.json');
  const config = { pkg: { assets: ['client.js'] } };
  const { records } = await walk(
    { base, configPath, config, toplevel: true },
    path.join(base, 'entry.js'),
    configPath,
    { strictBytecode: true, publicPackages: ['dual'], report },
  );
  report.collect(records, true);
  assert(
    report.modules.some(
      (item) => item.file === asset && item.disclosure === 'asset',
    ),
  );
  assert(
    report.modules.some(
      (item) =>
        item.file.endsWith('require.cjs') && item.disclosure === 'public',
    ),
  );
  assert.throws(
    () =>
      new BuildReport().collect(
        { x: { file: 'client.js.map', [STORE_CONTENT]: true } },
        true,
      ),
    /Unexpected/,
  );
  file('entry.js', 'require("dual/private")');
  file('node_modules/dual/private.js', '');
  await assert.rejects(run({ strictBytecode: true }), /dual\/private/);
});

test('import-only includes resolve from extensionless mjs contexts', async (t) => {
  const { file, run, report } = fixture(t);
  file('nested/caller.mjs', 'export const load = name => import(name)');
  file('nested/node_modules/only/package.json', {
    name: 'only',
    exports: { import: './index.mjs' },
  });
  const target = file('nested/node_modules/only/index.mjs', 'export default 7');
  file('entry.js', 'require("./nested/caller.mjs")');
  const { records } = await run({
    strictBytecode: true,
    includeModules: [{ from: './nested/caller', modules: ['only'] }],
  });
  assert.equal(records[target][STORE_BLOB], true);
  assert(
    report.edges.some(
      (e) => e.kind === 'dynamic' && e.specifier === 'import(...)',
    ),
  );
  assert(
    report.edges.some(
      (e) => e.kind === 'dynamic-import' && e.resolved === target,
    ),
  );
});

test('failed CommonJS lowering preserves input unless strict', async () => {
  const source = 'await import("dual")';
  const transform = (strict) =>
    prepareImports(
      source,
      false,
      async () => './target.mjs',
      () => {},
      async () => [],
      strict,
      'example.cjs',
    );
  assert.equal(await transform(false), source);
  await assert.rejects(transform(true), /top-level await/i);
});

test('packed variable imports and source exceptions match Node through a linked root', (t) => {
  const { base, file, entry } = fixture(t);
  const link = base + '-link';
  fs.symlinkSync(base, link, 'junction');
  t.after(() => fs.unlinkSync(link));
  file('modules/oauth2/public/oauth2/authorize.js', 'window.authorize = true');
  file('modules/oauth2/public/oauth2/allowed.js', 'window.allowed = true');
  file('modules/oauth2/public/oauth2/private.js', 'module.exports = 1337');
  file('only.mjs', 'export default 1');
  file(
    'caller.mjs',
    `
    export async function check(name) {
      return [(await import(name)).default, import.meta.resolve('node:fs'),
        import.meta.resolve('./only.mjs').endsWith('/only.mjs'),
        import.meta.resolve('dual').endsWith('/dual/import.mjs'),
        import.meta.resolve(name).endsWith('/dual/import.mjs')];
    }
  `,
  );
  file(
    'entry.js',
    `
    const fs = require('fs');
    const read = file => fs.readFileSync(__dirname + '/modules/oauth2/public/oauth2/' + file + '.js', 'utf8');
    (async name => {
      console.log(JSON.stringify([require(name), (await import(name)).default,
        ...await require('./caller.mjs').check(name), read('authorize'), read('allowed'),
        process.pkg ? read('private').includes('1337') : false]));
    })(process.argv[2]);
  `,
  );
  file('config.json', {
    pkg: {
      includeModules: ['dual'],
      assets: [
        'modules/oauth2/**/**',
        'modules/oauth2/public/oauth2/authorize.js',
      ],
      sourceAllowlist: ['modules/oauth2/public/oauth2/allowed.js'],
    },
  });
  const binary = path.join(
    base,
    process.platform === 'win32' ? 'app.exe' : 'app',
  );
  execFileSync(process.execPath, [
    path.resolve(__dirname, '../../lib-es5/bin.js'),
    path.join(link, 'entry.js'),
    '-c',
    path.join(link, 'config.json'),
    '--strict-bytecode',
    '-t',
    nodeRange,
    '-o',
    binary,
  ]);
  const expected = execFileSync(process.execPath, [entry, 'dual'], {
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(expected).slice(0, 3), [42, 24, 24]);
  assert.equal(execFileSync(binary, ['dual'], { encoding: 'utf8' }), expected);
});

test('pkg-fetch sourceless module.exports round trip', async (t) => {
  const { fabricateTwice, shutdown } = require('../../lib-es5/fabricator');
  t.after(shutdown);
  const cached =
    process.env.PKG_TEST_NODE ||
    (await need({
      nodeRange,
      platform: system.hostPlatform,
      arch: system.hostArch,
    }));
  const binaryPath =
    !process.env.PKG_TEST_NODE && fs.existsSync(cached + '-signed')
      ? cached + '-signed'
      : cached;
  const filename = '/snapshot/sample.mjs';
  const result = transformESMtoCJS(
    'const f = () => 42; export { f as "module.exports" };',
    filename,
    true,
  );
  const blob = await new Promise((resolve, reject) => {
    fabricateTwice(
      [],
      { binaryPath },
      filename,
      Buffer.from(result.code),
      (error, buffer) => (error ? reject(error) : resolve(buffer)),
    );
  });
  const output = execFileSync(
    binaryPath,
    [
      '-e',
      `
    const cachedData = require('node:fs').readFileSync(0);
    const script = new (require('node:vm').Script)(undefined, {
      cachedData, sourceless: true, filename: '/snapshot/sample.mjs',
    });
    const mod = { exports: {} };
    script.runInThisContext()(mod.exports, require, mod);
    console.log(script.cachedDataRejected, mod.exports());
  `,
    ],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        PKG_EXECPATH: 'PKG_INVOKE_NODEJS',
      },
      input: blob,
    },
  );
  assert.equal(output.toString().trim(), 'false 42');
});

test('broad asset globs, explicit allowlist and development exclusions', async (t) => {
  const { base, entry, file, report } = fixture(t);
  const secret = file('modules/server.js', 'module.exports = 42');
  const client = file('modules/public/client.js', 'window.ready = true');
  const css = file('modules/style.css', 'a{}');
  file('entry.js', 'require("dual")');
  const dev = [
    '.ts',
    '.d.ts',
    '.tsx',
    '.cts',
    '.mts',
    '.js.map',
    '.css.map',
    '.tsbuildinfo',
    '.jsx',
    '.js.flow',
  ].map((ext) => file('modules/private' + ext, 'hidden'));
  const config = {
    pkg: {
      assets: ['modules/**', 'node_modules/**'],
      sourceAllowlist: ['modules/public/**/*.js'],
    },
  };
  const configPath = file('package.json', config);
  const { records } = await walk(
    { base, config, configPath, toplevel: true },
    entry,
    configPath,
    { report, strictBytecode: true },
  );
  report.collect(records, true);
  assert(records[secret][STORE_BLOB]);
  assert(!records[secret][STORE_CONTENT]);
  assert(records[client][STORE_CONTENT]);
  assert.equal(records[client].disclosure, 'allowlist');
  assert(records[css][STORE_CONTENT]);
  for (const name of dev) assert(!records[name], name);
  const dep = path.join(base, 'node_modules/dual/require.cjs');
  assert(records[dep][STORE_BLOB]);
  assert(!records[dep][STORE_CONTENT]);
  assert(report.filtered.some((f) => f.reason === 'dependency-asset'));
  assert(report.filtered.some((f) => f.reason === 'development'));
});

test('files skips secondary releases but resolved references and scripts remain', async (t) => {
  const { file, entry, base, report } = fixture(t);
  const dep = 'node_modules/multi/';
  file(dep + 'package.json', {
    name: 'multi',
    main: './dist/main/index.js',
    files: ['dist', 'src', 'lib', 'data.json'],
  });
  file(
    dep + 'dist/main/index.js',
    'module.exports = require("../esm/runtime.js")',
  );
  const needed = file(dep + 'dist/esm/runtime.js', 'module.exports = 1');
  const scripted = file(dep + 'dist/esm/lazy.js', 'module.exports = 2');
  const redundant = file(dep + 'dist/esm/unused.js', 'export const unused = 1');
  const src = file(dep + 'src/index.js', 'require("./input.ts")');
  const declaration = file(
    dep + 'lib/private.d.ts',
    'export declare const secret: number;',
  );
  const map = file(dep + 'lib/index.js.map', { sourcesContent: ['secret'] });
  const data = file(dep + 'data.json', { ok: true });
  file('entry.js', 'require("multi")');
  const config = { pkg: { scripts: [dep + 'dist/esm/lazy.js'] } };
  const configPath = file('package.json', config);
  const { records } = await walk(
    { base, config, configPath, toplevel: true },
    entry,
    configPath,
    { report, strictBytecode: true },
  );
  for (const name of [src, redundant, map, declaration])
    assert(!records[name], name);
  for (const name of [needed, scripted])
    assert(records[name][STORE_BLOB], name);
  assert(records[data][STORE_CONTENT]);
  assert(report.filtered.some((f) => f.file === redundant));
});

test('dependency asset settings cannot whitelist their own JS', async (t) => {
  const { file, run } = fixture(t);
  file('entry.js', 'require("third")');
  file('node_modules/third/package.json', {
    name: 'third',
    main: 'index.js',
    pkg: { assets: ['index.js'], sourceAllowlist: ['**/*'] },
  });
  const moduleFile = file('node_modules/third/index.js', 'module.exports = 42');
  const { records } = await run();
  assert(records[moduleFile][STORE_BLOB]);
  assert(!records[moduleFile][STORE_CONTENT]);
});

test('inline map removal respects string literals and transform results', () => {
  const { stripInlineMaps } = require('../../lib-es5/source-policy');
  const code = 'const text = "//# sourceMappingURL=data:literal";';
  assert.equal(
    stripInlineMaps(
      code + '\n//# sourceMappingURL=data:application/json;base64,AAAA',
      'index.js',
    ),
    code + '\n',
  );
  assert.equal(
    stripInlineMaps(
      'a{}/*# sourceMappingURL=data:application/json;base64,AAAA */',
      'x.css',
    ),
    'a{}',
  );
  const { STORE_STAT } = require('../../lib-es5/common');
  const { stripes } = require('../../lib-es5/packer').default({
    records: {
      '/client.js': {
        file: '/client.js',
        body: Buffer.from(code + '\n/*# sourceMappingURL=data:secret */'),
        [STORE_STAT]: {},
        [STORE_CONTENT]: true,
        disclosure: 'allowlist',
      },
    },
    entrypoint: '/client.js',
    bytecode: true,
    symLinks: {},
  });
  assert.equal(stripes[0].buffer.toString(), code + '\n');
  assert.equal(stripes[0].disclosure, 'allowlist');
});

test('source protection and compatibility flags', () => {
  assert.equal(resolveFlags({}, {}).protectSources, true);
  assert.equal(resolveFlags({ bytecode: false }, {}).protectSources, false);
  assert.equal(resolveFlags({ sea: true }, {}).protectSources, false);
  assert.equal(resolveFlags({ public: true }, {}).public, true);
  assert.equal(
    resolveFlags(parseInput(['--no-protect-sources', '.']).flags, {})
      .protectSources,
    false,
  );
  assert.deepEqual(
    resolveFlags(
      parseInput(['--source-allowlist', 'client.js,web/**', '.']).flags,
      {},
    ).sourceAllowlist,
    ['client.js', 'web/**'],
  );
  assert.throws(() =>
    resolveFlags({ 'protect-sources': true, public: true }, {}),
  );
  assert.throws(() => resolveFlags({ 'fallback-to-source': true }, {}));
  assert.throws(() =>
    require('../../lib-es5/source-policy').allowSources('/app', ['../**']),
  );
});

test('allowlisted globs cannot expose an unrelated symlink target', async (t) => {
  const { base, entry, file, report } = fixture(t);
  const secret = file('private/key.js', 'module.exports = 42');
  const alias = path.join(base, 'public', 'link.js');
  fs.mkdirSync(path.dirname(alias));
  try {
    fs.symlinkSync(secret, alias, 'file');
  } catch (err) {
    if (err.code === 'EPERM') return t.skip('symlink permission required');
    throw err;
  }
  const config = {
    pkg: { assets: ['public/**'], sourceAllowlist: ['public/**'] },
  };
  const configPath = file('package.json', config);
  const { records } = await walk(
    { base, config, configPath, toplevel: true },
    entry,
    configPath,
    { report },
  );
  assert(records[secret][STORE_BLOB]);
  assert(!records[secret][STORE_CONTENT]);
});

test('built-in dictionary exceptions work with a broad top-level asset glob', async (t) => {
  const { base, entry, file } = fixture(t);
  file('entry.js', 'require("uglify-js")');
  file('node_modules/uglify-js/package.json', {
    name: 'uglify-js',
    main: 'tools/node.js',
  });
  file('node_modules/uglify-js/tools/node.js', 'module.exports = 1');
  const lib = file('node_modules/uglify-js/lib/x.js', 'var x = 1');
  const config = { pkg: { assets: ['node_modules/**'] } };
  const configPath = file('package.json', config);
  const { records } = await walk(
    { base, config, configPath, toplevel: true },
    entry,
    configPath,
    {},
  );
  assert(records[lib][STORE_CONTENT]);
  assert.equal(records[lib].disclosure, 'dictionary');
});

test('legacy mode and SEA keep their raw asset handling', async (t) => {
  const { base, entry, file } = fixture(t);
  const client = file('web/site.js', 'window.ok = true');
  const map = file('web/site.js.map', '{}');
  for (const mode of [
    { protectSources: false },
    { bytecode: false },
    { seaMode: true },
  ]) {
    const config = { pkg: { assets: ['web/**'] } };
    const configPath = file('package.json', config);
    const { records } = await walk(
      { base, config, configPath, toplevel: true },
      entry,
      configPath,
      mode,
    );
    assert(records[client][STORE_CONTENT]);
    assert(records[map][STORE_CONTENT]);
  }
});

test('secondary module entries are filtered only during files collection', () => {
  const { alternateDistribution } = require('../../lib-es5/source-policy');
  const base = path.resolve('virtual-package');
  const candidates = [
    'lib/index.js',
    'lib/helper.js',
    'dist/cjs/helper.js',
    'dist/esm/example.js',
    'dist/esnext/example.js',
    'dist.es2015/index.js',
    'src/browser.js',
    'examples/example.js',
    'build.es6.js',
    'module-entry.js',
  ].map((name) => path.join(base, name));
  const filter = alternateDistribution(
    base,
    { main: './lib/index.js', module: './module-entry.js' },
    candidates,
  );
  assert.deepEqual(candidates.map(filter), [
    false,
    true,
    false,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
  ]);
});

test('an exact dependency asset needs a source exception to ship raw JS', async (t) => {
  const { base, entry, file } = fixture(t);
  const name = 'node_modules/dual/require.cjs';
  const config = { pkg: { assets: [name] } };
  const configPath = file('package.json', config);
  const run = (sourceAllowlist) =>
    walk({ base, config, configPath, toplevel: true }, entry, configPath, {
      sourceAllowlist,
    });
  const target = path.join(base, name);
  const protectedFiles = (await run([])).records;
  assert(protectedFiles[target][STORE_BLOB]);
  assert(!protectedFiles[target][STORE_CONTENT]);
  const allowedFiles = (await run([name])).records;
  assert(allowedFiles[target][STORE_CONTENT]);
  assert.equal(allowedFiles[target].disclosure, 'allowlist');
});

test('moduleAssets collect data only and report missing files', async (t) => {
  const { file, run, report } = fixture(t);
  file('entry.js', 'require("dual")');
  file('node_modules/dual/locale/en.json', {});
  file('node_modules/dual/locale/private.js', 'module.exports = 1;');
  const { records } = await run({ moduleAssets: { dual: ['locale/*'] } });
  assert.equal(Object.keys(records).filter(name => name.endsWith('/private.js')).length, 0);
  assert.deepEqual(report.packages.find(p => p.name === 'dual').assets, [path.join('locale', 'en.json')]);
  for (const rule of ['../secrets', '/tmp/key', 'C:\\app\\key', '!*.js']) {
    assert.throws(() => validatePkgConfig({ moduleAssets: { dual: [rule] } }), /moduleAssets/);
  }
});

test('moduleAssets reject missing dependency instances and patterns', async (t) => {
  const { run, file } = fixture(t);
  file('entry.js', 'require("dual")');
  await assert.rejects(run({ moduleAssets: { dual: ['missing/*.json'] } }), /Missing module asset/);
  await assert.rejects(run({ moduleAssets: { unknown: ['data.json'] } }), /No resolved dependency/);
});
