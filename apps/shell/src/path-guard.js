'use strict';
/**
 * 项目内路径解析边界。
 *
 * 约定：
 *  - 传入路径一律视为「相对于当前项目根」的相对路径，开头的 / 或 \ 会被剥掉。
 *  - `~` 不做家目录展开，直接拒绝——否则会把家目录当成项目内子目录（Windows 上会真的建出名为 `~` 的目录）。
 *  - 含 NUL 字节的路径直接拒绝。
 *  - resolve 之后必须仍在项目根内；已存在的最近祖先做 realpath 比较，防止符号链接逃逸。
 *
 * 返回绝对路径；越界返回 null。
 */
const path = require('path');
const fs = require('fs');

const MAX_WALK = 64;

function isInside(root, abs) {
  return abs === root || abs.startsWith(root + path.sep);
}

// 对「最近的已存在祖先」做 realpath，再把尚未创建的部分拼回去
function realpathLoose(p) {
  let cur = p;
  const tail = [];
  for (let i = 0; i < MAX_WALK; i++) {
    try {
      if (fs.existsSync(cur)) break;
    } catch {
      break;
    }
    const up = path.dirname(cur);
    if (up === cur) break;
    tail.unshift(path.basename(cur));
    cur = up;
  }
  let real;
  try {
    real = fs.realpathSync(cur);
  } catch {
    return p;
  }
  return tail.length ? path.join(real, ...tail) : real;
}

function resolveInside(root, p) {
  if (!root) return null;
  const raw = p === undefined || p === null ? '' : String(p);
  if (raw.includes('\0')) return null;
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) return null;

  const abs = path.resolve(root, raw.replace(/^[/\\]+/, ''));
  if (!isInside(root, abs)) return null;

  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return abs; // 项目根还不存在时只做字符串边界判断
  }
  const realAbs = realpathLoose(abs);
  if (!isInside(realRoot, realAbs)) return null;
  return abs;
}

module.exports = { resolveInside, isInside };
