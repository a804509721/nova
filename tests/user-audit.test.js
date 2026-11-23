'use strict';
// User audit (step 4/4) + resume anchor regressions.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  shouldAudit, makeRecord, writeRecord, resolveRecord, expirePending, auditPath,
} = require('../apps/shell/src/user-audit');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-audit-'));

test('shouldAudit requires execute + side effect + turn%N', () => {
  const base = { intent: 'execute', changedFiles: 2, sideEffectTools: [], turn: 3, every: 3 };
  assert.equal(shouldAudit(base), true);
  assert.equal(shouldAudit({ ...base, intent: 'answer' }), false);
  assert.equal(shouldAudit({ ...base, changedFiles: 0, sideEffectTools: [] }), false);
  assert.equal(shouldAudit({ ...base, turn: 4 }), false);
  assert.equal(shouldAudit({ ...base, sideEffectTools: ['commit'], changedFiles: 0 }), true);
});

test('write / resolve record lifecycle', () => {
  const rec = makeRecord({ convId: 'c1', turn: 3, intent: 'execute', gateVerdict: 'verified', changedFiles: ['a.js'] });
  assert.equal(rec.status, 'pending');
  assert.equal(rec.accepted, null);
  assert.equal(writeRecord(tmp, rec), true);
  assert.equal(resolveRecord(tmp, 'c1', true), true);
  const lines = fs.readFileSync(auditPath(tmp), 'utf8').trim().split('\n').map(JSON.parse);
  const last = lines[lines.length - 1];
  assert.equal(last.status, 'accepted');
  assert.equal(last.accepted, true);
});

test('resolve missing conv returns false', () => {
  assert.equal(resolveRecord(tmp, 'nonexistent', true), false);
});

test('expirePending marks stale records timeout, accepted stays null', () => {
  const rec = makeRecord({ convId: 'c2', turn: 6, intent: 'execute', gateVerdict: 'verified', changedFiles: [] });
  rec.at = Date.now() - 999999;
  writeRecord(tmp, rec);
  const n = expirePending(tmp, 1000);
  assert.ok(n >= 1);
  const lines = fs.readFileSync(auditPath(tmp), 'utf8').trim().split('\n').map(JSON.parse);
  const last = lines[lines.length - 1];
  assert.equal(last.status, 'timeout');
  assert.equal(last.accepted, null);
});

test('resume marker writes taskAnchor/sourceTurn fields', () => {
  const routes = fs.readFileSync(path.join(__dirname, '..', 'apps/shell/src/http-routes.js'), 'utf8');
  assert.match(routes, /taskAnchor, sourceTurn/, 'restart marker must carry anchor fields');
  const ws = fs.readFileSync(path.join(__dirname, '..', 'apps/shell/src/ws-handler.js'), 'utf8');
  assert.match(ws, /forceExecute:\s*true/, 'resume run must force execute mode');
});
