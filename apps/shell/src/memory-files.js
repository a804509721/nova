'use strict';
/**
 * 跨会话身份与用户画像（外壳侧）。
 * ============================================================
 * 内核读完 SOUL.md / USER.md 后写进系统提示；外壳这边没有系统提示，
 * 只能在每次 run 组装 prompt 时把它们拼在最前面——否则 codex / hermes /
 * dsh / 远程节点 这些执行器根本看不到这两个文件，"跨会话记忆"只对内核对。
 *
 * 查找顺序：项目内 `.nova/` 覆盖全局 `~/.nova/`（换项目可以换人格）。
 * 两个文件都不存在时**不注入任何东西**——写死一段默认人设只会让人以为改不动。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_BUDGET = 2048;
const TRUNC_MARK = '\n…（已截断）';

function candidates(name, workspace, home) {
  const out = [];
  if (workspace) out.push(path.join(workspace, '.nova', name));
  out.push(path.join(home || os.homedir(), '.nova', name));
  return out;
}

function readLimited(file, budget) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
  if (!text) return null;
  let truncated = false;
  if (text.length > budget) {
    let cut = text.slice(0, budget);
    const nl = cut.lastIndexOf('\n');
    if (nl > budget * 0.6) cut = cut.slice(0, nl);
    text = cut.replace(/\s+$/, '') + TRUNC_MARK;
    truncated = true;
  }
  return { text, source: file, truncated, bytes: text.length };
}

function loadIdentity(opts = {}) {
  const budget = Number(opts.budget) || DEFAULT_BUDGET;
  const { workspace, home } = opts;
  const out = {};
  for (const [key, name] of [['soul', 'SOUL.md'], ['user', 'USER.md']]) {
    let found = null;
    for (const file of candidates(name, workspace, home)) {
      found = readLimited(file, budget);
      if (found) break;
    }
    out[key] = found || { text: '', source: '', truncated: false, bytes: 0 };
  }
  return out;
}

function formatIdentity(identity) {
  if (!identity) return '';
  const soul = (identity.soul && identity.soul.text) || '';
  const user = (identity.user && identity.user.text) || '';
  const parts = [];
  if (soul) parts.push('【你是谁】（SOUL.md，来自 ' + sourceName(identity.soul) + '）\n' + soul);
  if (user) parts.push('【关于用户】（USER.md，来自 ' + sourceName(identity.user) + '）\n' + user);
  return parts.join('\n\n');
}

function sourceName(entry) {
  const src = (entry && entry.source) || '';
  if (!src) return '?';
  const dir = path.dirname(src);
  return path.basename(dir) === '.nova' ? path.join(path.basename(path.dirname(dir)), '.nova', path.basename(src)) : src;
}

module.exports = { loadIdentity, formatIdentity, candidates, readLimited, DEFAULT_BUDGET };
