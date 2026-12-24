const assert = require('node:assert/strict');
const { test } = require('node:test');
const { stripComments, specifiersOf, isAllowedSpecifier } = require('./bare-imports.cjs');

test('a require after a pure annotation at line start is found', () => {
  assert.deepEqual(specifiersOf('/* @__PURE__ */ require("left-pad");'), ['left-pad']);
});

test('requires in line and block comments are not found', () => {
  const text = ['// require("a")', '/* require("b") */', '/**', ' * require("c")', ' */', 'require("d");'].join('\n');
  assert.deepEqual(specifiersOf(text), ['d']);
});

test('comment markers inside strings, templates and regular expressions do not hide code', () => {
  const text = [
    'const glob = "src/**/*.js"; require("one");',
    'const t = `a /* ${1} */ b`; require("two");',
    'const r = /["\']\\/*/; require("three");',
    'const q = 4 / 2; require("four");',
  ].join('\n');
  assert.deepEqual(specifiersOf(text), ['one', 'two', 'three', 'four']);
});

test('import forms and references of declaration files are found', () => {
  const text = [
    '/// <reference types="node-fake" />',
    "import { a } from 'pkg-a';",
    "export * from 'pkg-b';",
    "import 'pkg-c';",
    "type T = import('pkg-d').X;",
  ].join('\n');
  assert.deepEqual(specifiersOf(text).sort(), ['node-fake', 'pkg-a', 'pkg-b', 'pkg-c', 'pkg-d']);
});

test('built-ins, relative paths, the package itself and allowed packages pass', () => {
  const allowed = [/^jest$/];
  for (const ok of ['node:fs', 'fs', './x', '../y', '@scope/self', '@scope/self/client', 'jest']) {
    assert.equal(isAllowedSpecifier(ok, '@scope/self', allowed), true, ok);
  }
  for (const bad of ['zod', 'left-pad', '@other/self']) {
    assert.equal(isAllowedSpecifier(bad, '@scope/self', allowed), false, bad);
  }
});

test('stripComments keeps line numbers', () => {
  assert.equal(stripComments('a\n/* x\ny */\nb').split('\n').length, 4);
});
