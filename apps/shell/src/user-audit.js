'use strict';
/**
 * User audit (step 4/4) — the human-in-the-loop tier of completion checking.
 *
 * User's locked decision: "machine verification + spot check". Machine gate is
 * completion-gate.js; this module is the human tier — it must be implemented,
 * not left as a hook. Scope is deliberately small and side-effect-free except
 * for appending audit.jsonl.
 *
 * @typedef {{convId:string, turn:number, intent:string, gateVerdict:string,
 *            changedFiles:string[], at:number, accepted:boolean|null,
 *            status:'pending'|'accepted'|'rejected'|'timeout'}} AuditRecord
 */
const fs = require('fs');
const path = require('path');

const AUDIT_FILE = 'audit.jsonl';

/** Should this run be spot-checked? All conditions must hold. */
function shouldAudit({ intent, changedFiles, sideEffectTools, turn, every }) {
  if (intent !== 'execute') return false;
  const hadEffect = (Number(changedFiles) > 0) || (Array.isArray(sideEffectTools) && sideEffectTools.length > 0);
  if (!hadEffect) return false;
  const n = Number(every) > 0 ? Number(every) : 3;
  return Number(turn) > 0 && Number(turn) % n === 0;
}

function auditPath(dataDir) {
  return path.join(dataDir || '.', AUDIT_FILE);
}

function makeRecord({ convId, turn, intent, gateVerdict, changedFiles }) {
  return {
    convId, turn: Number(turn) || 0, intent: intent || 'execute',
    gateVerdict: gateVerdict || '', changedFiles: changedFiles || [],
    at: Date.now(), accepted: null, status: 'pending',
  };
}

/** Append a record (JSONL, one object per line). Never throws to caller. */
function writeRecord(dataDir, rec) {
  try {
    fs.mkdirSync(dataDir || '.', { recursive: true });
    fs.appendFileSync(auditPath(dataDir), JSON.stringify(rec) + '\n', 'utf8');
    return true;
  } catch (e) {
    try { console.warn('[audit] write failed:', e.message); } catch {}
    return false;
  }
}

/** Resolve a pending record for convId: set accepted true/false. */
function resolveRecord(dataDir, convId, accepted) {
  try {
    const file = auditPath(dataDir);
    if (!fs.existsSync(file)) return false;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let rec; try { rec = JSON.parse(lines[i]); } catch { continue; }
      if (rec.convId !== convId || rec.status !== 'pending') continue;
      rec.accepted = !!accepted;
      rec.status = accepted ? 'accepted' : 'rejected';
      rec.resolvedAt = Date.now();
      lines[i] = JSON.stringify(rec);
      fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
      return true;
    }
  } catch (e) {
    try { console.warn('[audit] resolve failed:', e.message); } catch {}
  }
  return false;
}

/** Mark stale pending records as timeout (older than maxAgeMs). */
function expirePending(dataDir, maxAgeMs) {
  const maxAge = Number(maxAgeMs) > 0 ? Number(maxAgeMs) : 180000;
  let expired = 0;
  try {
    const file = auditPath(dataDir);
    if (!fs.existsSync(file)) return 0;
    const now = Date.now();
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((ln) => {
      let rec; try { rec = JSON.parse(ln); } catch { return ln; }
      if (rec.status === 'pending' && now - (rec.at || 0) > maxAge) {
        rec.status = 'timeout'; rec.accepted = null; rec.resolvedAt = now; expired++;
      }
      return JSON.stringify(rec);
    });
    if (expired) fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  } catch {}
  return expired;
}

module.exports = { shouldAudit, makeRecord, writeRecord, resolveRecord, expirePending, auditPath };
