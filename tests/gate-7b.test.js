'use strict';
// Verdict 7b regression (step 3/4): "claims edit but did nothing this turn".
// Target: the user's "你刚才对的一个都没有改啊" — model restated last turn's
//成果 as its own, with zero write calls this turn. But pure confirmations
// (prevTurnHadChanges=false) must still pass as chat-only.
const test = require('node:test');
const assert = require('node:assert');
const { verifyCompletion } = require('../apps/shell/src/completion-gate');

const base = {
  rc: 0, stopped: false, hasGit: true,
  changedFiles: 0, fileWriteCalls: 0, shellCalls: 0,
  prevTurnHadChanges: false,
};
const run = (over) => verifyCompletion(Object.assign({}, base, over));

test('claimed edit + zero write + prev had changes -> claimed-no-action fail', () => {
  const r = run({ text: '已经帮你改好了，修改已应用。', prevTurnHadChanges: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'claimed-no-action');
});

test('same claim but prev had NO changes -> chat-only pass (no false alarm)', () => {
  const r = run({ text: '之前的修改已上线。', prevTurnHadChanges: false });
  assert.equal(r.ok, true);
  assert.equal(r.code, 'chat-only');
});

test('claimed edit with a real write call still caught by verdict 3', () => {
  const r = run({ text: '已修改完成。', fileWriteCalls: 2, prevTurnHadChanges: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'no-file-change');
});

test('real change this turn -> verified, even if prev also had changes', () => {
  const r = run({ text: '已改好。', changedFiles: 3, prevTurnHadChanges: true });
  assert.equal(r.ok, true);
  assert.equal(r.code, 'changed');
});

test('short confirmation text without edit claim -> chat-only pass', () => {
  const r = run({ text: '是的，没有沙箱机制。', prevTurnHadChanges: true });
  assert.equal(r.ok, true);
  assert.equal(r.code, 'chat-only');
});
