'use strict';

const fs = require('fs');
const path = require('path');

const lib = require('files-lib');
const extraJs = require('files-lib/lib/extra.js');
const extraMjs = require('files-lib/lib/extra.mjs');
const loadExtra = require('files-lib/lib/load-extra.mjs');
const loadOnly = require('files-lib/lib/load-only.mjs');
const assetPath = path.join(__dirname, 'asset-keep.js');
const verifyPath = path.join(__dirname, 'relative-verify.js');
const verify = require(verifyPath);
const assetSource = fs.readFileSync(assetPath, 'utf8');

if (!lib.ok) {
  throw new Error('files-lib failed');
}
if (extraJs.kind !== 'cjs' || extraJs.marker !== 'FILES_LIB_JS_EXPORT') {
  throw new Error('extra.js export mismatch');
}
if (extraMjs.kind !== 'esm' || extraMjs.marker !== 'FILES_LIB_MJS_EXPORT') {
  throw new Error('extra.mjs export mismatch');
}
if (loadExtra.kind !== 'esm' || loadExtra.marker !== 'FILES_LIB_MJS_EXPORT') {
  throw new Error('load-extra.mjs resolved to the wrong module');
}
if (loadOnly.kind !== 'esm-only' || loadOnly.marker !== 'FILES_LIB_ONLY_MJS_EXPORT') {
  throw new Error('load-only.mjs export mismatch');
}
if (!verify.ok || verify.marker !== 'RELATIVE_VERIFY_SOURCE_MARKER') {
  throw new Error('relative-verify failed');
}
if (!assetSource.includes('ASSET_KEEP_SOURCE_MARKER')) {
  throw new Error('asset source missing');
}

console.log('ok');
