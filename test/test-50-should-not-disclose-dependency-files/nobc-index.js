'use strict';

const fs = require('fs');
const path = require('path');

const lib = require('files-lib');
const extraJs = require('files-lib/lib/extra.js');
const verifyPath = path.join(__dirname, 'relative-verify.js');
const verify = require(verifyPath);
const assetSource = fs.readFileSync(
  path.join(__dirname, 'asset-keep.js'),
  'utf8',
);

if (!lib.ok || extraJs.kind !== 'cjs' || !verify.ok) {
  throw new Error('nobc runtime failed');
}
if (!assetSource.includes('ASSET_KEEP_SOURCE_MARKER')) {
  throw new Error('asset source missing');
}

console.log('nobc-ok');
