#!/usr/bin/env node

'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const utils = require('../utils.js');

assert(!module.parent);
assert(__dirname === process.cwd());

const target = process.argv[2] || 'host';
const output = './test-output.exe';

function includedMap(log) {
  const lines = log.split('\n');
  const mappy = {};

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.indexOf('The file was included') < 0) {
      continue;
    }
    const file = (lines[i + 1] || '').trim();
    if (!file) {
      continue;
    }
    mappy[file.replace(/\\/g, '/')] = line.split(' as ')[1] || '';
  }

  return mappy;
}

function findStore(mappy, suffix) {
  const key = Object.keys(mappy).find(function (file) {
    return file.endsWith(suffix);
  });
  assert(key, suffix);
  return mappy[key];
}

function pack(cwd, input, extraArgs) {
  const inspect = ['inherit', 'pipe', 'inherit'];
  return utils.pkg.sync(
    ['--debug', '--target', target, '--output', output, input].concat(
      extraArgs || [],
    ),
    Object.assign({ cwd: cwd }, { stdio: inspect }),
  );
}

let log = pack(__dirname, '.');
let mappy = includedMap(log);

assert.strictEqual(
  findStore(mappy, '/node_modules/files-lib/lib/index.js'),
  'bytecode (no sources)',
);
assert.strictEqual(
  findStore(mappy, '/node_modules/files-lib/lib/extra.js'),
  'bytecode (no sources)',
);
assert.strictEqual(
  findStore(mappy, '/node_modules/files-lib/lib/extra.mjs'),
  'bytecode (no sources)',
);
assert.strictEqual(
  findStore(mappy, '/node_modules/files-lib/data.json'),
  'DISCLOSED code (with sources)',
);
assert.strictEqual(
  findStore(mappy, '/asset-keep.js'),
  'DISCLOSED code (with sources)',
);
assert.strictEqual(
  findStore(mappy, '/relative-verify.js'),
  'bytecode (no sources)',
);

let binary = fs.readFileSync(path.join(__dirname, output));
assert(
  !binary.includes(Buffer.from("exports.marker = 'FILES_LIB_INDEX_SOURCE_MARKER'")),
);
assert(!binary.includes(Buffer.from("exports.source = 'FILES_LIB_EXTRA_SOURCE_MARKER'")));
assert(
  !binary.includes(Buffer.from("export const source = 'FILES_LIB_MJS_SOURCE_MARKER'")),
);
assert(
  !binary.includes(
    Buffer.from("exports.marker = 'RELATIVE_VERIFY_SOURCE_MARKER'"),
  ),
);
assert(binary.includes(Buffer.from("exports.marker = 'ASSET_KEEP_SOURCE_MARKER'")));

const runtime = utils.spawn.sync('./' + path.basename(output), [], {
  cwd: __dirname,
});
assert.strictEqual(runtime, 'ok\n');
utils.vacuum.sync(output);

log = pack(__dirname, '.', ['--public-packages=files-lib']);
mappy = includedMap(log);
assert.strictEqual(
  findStore(mappy, '/node_modules/files-lib/lib/index.js'),
  'DISCLOSED code (with sources)',
);
binary = fs.readFileSync(path.join(__dirname, output));
assert(binary.includes(Buffer.from("exports.marker = 'FILES_LIB_INDEX_SOURCE_MARKER'")));
utils.vacuum.sync(output);

log = pack(__dirname, './nobc-index.js', ['--no-bytecode']);
mappy = includedMap(log);
assert.strictEqual(
  findStore(mappy, '/node_modules/files-lib/lib/index.js'),
  'DISCLOSED code (with sources)',
);
assert.strictEqual(
  findStore(mappy, '/relative-verify.js'),
  'DISCLOSED code (with sources)',
);
binary = fs.readFileSync(path.join(__dirname, output));
assert(
  binary.includes(Buffer.from("exports.marker = 'FILES_LIB_INDEX_SOURCE_MARKER'")),
);
assert(
  binary.includes(
    Buffer.from("exports.marker = 'RELATIVE_VERIFY_SOURCE_MARKER'"),
  ),
);
const noBytecodeRuntime = utils.spawn.sync('./' + path.basename(output), [], {
  cwd: __dirname,
});
assert.strictEqual(noBytecodeRuntime, 'nobc-ok\n');
utils.vacuum.sync(output);

const toplevel = path.join(__dirname, 'toplevel');
log = pack(toplevel, '.');
mappy = includedMap(log);
assert.strictEqual(findStore(mappy, '/lib/extra.js'), 'bytecode (no sources)');
assert.strictEqual(findStore(mappy, '/lib/extra.mjs'), 'bytecode (no sources)');
binary = fs.readFileSync(path.join(toplevel, output));
assert(!binary.includes(Buffer.from("exports.source = 'TOPLEVEL_JS_SOURCE_MARKER'")));
assert(
  !binary.includes(Buffer.from("export const source = 'TOPLEVEL_MJS_SOURCE_MARKER'")),
);
const toplevelRuntime = utils.spawn.sync('./' + path.basename(output), [], {
  cwd: toplevel,
});
assert.strictEqual(toplevelRuntime, 'toplevel-ok\n');
utils.vacuum.sync(path.join(toplevel, output));
