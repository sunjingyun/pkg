'use strict';

const extraJs = require('./lib/extra.js');
const extraMjs = require('./lib/extra.mjs');

if (extraJs.kind !== 'cjs' || extraJs.marker !== 'TOPLEVEL_JS_EXPORT') {
  throw new Error('toplevel extra.js export mismatch');
}
if (extraMjs.kind !== 'esm' || extraMjs.marker !== 'TOPLEVEL_MJS_EXPORT') {
  throw new Error('toplevel extra.mjs export mismatch');
}

console.log('toplevel-ok');
