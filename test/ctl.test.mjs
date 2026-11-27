// The ctl pid-identity parser (src/scripts/ctl.mjs tasklistImageIsNode):
// stop() refuses to kill unless the pidfile's pid parses as a node image, so
// the parser's verdicts are pinned here on hermetic strings -- tasklist is
// never spawned. Importing ctl.mjs must also be side-effect-free: the isMain
// guard is what makes this import safe (without it, importing would run an
// action against the real hub).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tasklistImageIsNode } from '../src/scripts/ctl.mjs';

// The row shape `tasklist /FO CSV /NH` actually prints on a match.
const NODE_ROW = '"node.exe","4242","Console","1","52,000 K"';

test('a node.exe CSV row verifies the pid', () => {
  assert.equal(tasklistImageIsNode(NODE_ROW), true);
  // Windows reports the image name case-insensitively; either spelling is node.
  assert.equal(tasklistImageIsNode('"Node","4242","Console","1","52,000 K"'), true);
});

test('a row for another image does not verify', () => {
  // The recycled-pid case stop() exists to refuse.
  assert.equal(tasklistImageIsNode('"svchost.exe","4242","System","0","12,000 K"'), false);
  assert.equal(tasklistImageIsNode('"nodewrapper.exe","4242","Console","1","52,000 K"'), false);
});

test('missing or garbage output does not verify', () => {
  // The INFO line tasklist prints when the filter matches nothing (its text
  // is locale-dependent, so only "no CSV row" is pinned, not the wording).
  assert.equal(tasklistImageIsNode('INFO: No tasks are running which match the specified criteria.'), false);
  assert.equal(tasklistImageIsNode(''), false);
  assert.equal(tasklistImageIsNode(null), false);
  assert.equal(tasklistImageIsNode('node.exe'), false);
  assert.equal(tasklistImageIsNode('garbage'), false);
});
