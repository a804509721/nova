'use strict';
/**
 * 人设 / 用户画像的**写入**侧（外壳）。
 * ============================================================
 * 这里刻意只剩「设置页要用的读写」：完整内容、体积上限、.bak、原子写。
 *
 * 解析与注入**不在这里**。以前这里有一份完整的 loadIdentity/formatIdentity——
 * 预算 2048、行边界截断、拼接措辞——和 kernel/nova_kernel/core/identity.py
 * 是同一套规则写了两遍。结果不是报错，是两条路径说两种话：
 * 对话路径注入「【你是谁】（SOUL.md，来自 x/.nova/SOUL.md）」，
 * agent 路径注入「## Who You Are (SOUL.md)」。同一份文件，两个"我是谁"。
 *
 * 现在唯一的事实源是 identity.py：外壳要注入块时走 identity-bridge.js
 * （起 scripts/identity-block.py 拿 JSON），本文件不再解析任何 markdown。
 * 想改格式就改 identity.py 一处，两条路径同时变。
 *
 * 落点顺序（未变）：项目内 `.nova/` 覆盖全局 `~/.nova/`——换项目可以换人格。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/* ============================================================
 * 设置页读写（人设与记忆）
 *
 * 读取返回**完整内容**（不截断）——界面上要能编辑；注入时才按预算截断
 * （预算在 identity.py 里，那才是事实源）。
 * 保存要三件事：限制体积、留一份 .bak、原子写。前两条是为了让人敢在这里改：
 * 一个手滑清空 SOUL.md，等于把 agent 的人格抹了。
 * ============================================================ */

const EDIT_CAP = 8192;

function pathFor(scope, name, workspace, home) {
  const base = scope === 'global' ? (home || os.homedir()) : (workspace || process.cwd());
  return path.join(base, '.nova', name);
}

function readRaw(file) {
  try {
    return { text: fs.readFileSync(file, 'utf8'), exists: true };
  } catch {
    return { text: '', exists: false };
  }
}

/** 给设置页用：完整内容 + 每份文件的落点与是否已存在。 */
function readIdentityRaw(opts = {}) {
  const { workspace, home } = opts;
  const out = { paths: {}, content: {} };
  for (const [key, name] of [['soul', 'SOUL.md'], ['user', 'USER.md']]) {
    const wsPath = pathFor('workspace', name, workspace, home);
    const glPath = pathFor('global', name, workspace, home);
    const ws = readRaw(wsPath);
    const gl = readRaw(glPath);
    out.paths[key] = { workspace: wsPath, global: glPath, workspaceExists: ws.exists, globalExists: gl.exists };
    // 编辑目标默认用「当前生效的那一份」：项目内有就用项目，否则全局
    out.content[key] = ws.exists ? ws.text : (gl.exists ? gl.text : '');
    out.content[key + 'Scope'] = ws.exists ? 'workspace' : 'global';
  }
  return out;
}

/**
 * 保存人设 / 用户画像。
 * @returns {{ok:boolean, written?:string[], error?:string}}
 */
function saveIdentity(opts = {}) {
  const { workspace, home, scope, soul, user } = opts;
  const written = [];
  for (const [key, name, value] of [['soul', 'SOUL.md', soul], ['user', 'USER.md', user]]) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text.length > EDIT_CAP) {
      return { ok: false, error: `${name} 超过 ${EDIT_CAP} 字符（当前 ${text.length}），请精简后再存` };
    }
    const file = pathFor(scope || 'workspace', name, workspace, home);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file)) {
        try { fs.copyFileSync(file, file + '.bak'); } catch {}
      }
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, file);
      written.push(file);
    } catch (e) {
      return { ok: false, error: `${name} 写入失败：${e.message}` };
    }
  }
  return { ok: true, written };
}

module.exports = {
  readIdentityRaw, saveIdentity, pathFor, readRaw, EDIT_CAP,
};