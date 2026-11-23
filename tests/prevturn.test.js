'use strict';
// Review fix C1/C2 regression: prevTurnHadChanges must reflect ONLY the
// immediately preceding turn, not "any diff anywhere in conversation history".
// The computation lives inline in agent-service.js doneCb, so we extract the
// same pure helper here and assert both the helper and the integration source.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// Pure mirror of the fixed algorithm (kept in sync with agent-service.js:764+).
function prevTurnHadChanges(msgs) {
  const userIdx = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i] && msgs[i].role === 'user') userIdx.push(i);
  }
  if (userIdx.length >= 2) {
    const start = userIdx[userIdx.length - 2];
    const end = userIdx[userIdx.length - 1];
    for (let i = start + 1; i < end; i++) {
      const m = msgs[i];
      if (m && m.mode === 'diff' && (m.diffFiles || []).length > 0) return true;
    }
  }
  return false;
}
const U = (i) => ({ role: 'user', content: 'u' + i });
const D = (files) => ({ role: 'assistant', mode: 'diff', diffFiles: files });
const A = () => ({ role: 'assistant', mode: 'agent' });

test('old-workaround regression: diff 3 turns ago must NOT count as previous turn', () => {
  // This is the exact case the whole-history .some() got wrong.
  const msgs = [U(1), D(['a.js']), A(), U(2), A(), U(3), A()];
  assert.equal(prevTurnHadChanges(msgs), false,
    'diff in turn 1 must not make turn 3 think previous turn had changes');
});

test('immediately preceding turn with diff -> true', () => {
  const msgs = [U(1), D(['a.js']), A(), U(2), D(['b.js']), A(), U(3), A()];
  assert.equal(prevTurnHadChanges(msgs), true);
});

test('previous turn chat-only (no diff) -> false even if earlier turns had diffs', () => {
  const msgs = [U(1), D(['a.js']), A(), U(2), A(), U(3), A()];
  assert.equal(prevTurnHadChanges(msgs), false);
});

test('first turn (no previous user) -> false', () => {
  assert.equal(prevTurnHadChanges([U(1), A()]), false);
});

test('empty diffFiles does not count as a real change', () => {
  const msgs = [U(1), D([]), A(), U(2), A()];
  assert.equal(prevTurnHadChanges(msgs), false);
});

test('integration: agent-service.js uses userIdx window, not whole-history some()', () => {
  const src = fs.readFileSync(path.join(__dirname, '../apps/shell/src/agent-service.js'), 'utf8');
  assert.ok(src.includes('userIdx[userIdx.length - 2]') && src.includes('userIdx[userIdx.length - 1]'),
    'must compute previous-turn window via last two user indices');
  assert.ok(!src.includes('prevTurnHadChanges = msgs.some('),
    'whole-history .some() must be gone');
});
