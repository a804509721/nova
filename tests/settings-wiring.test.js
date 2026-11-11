'use strict';
// 设置页接线守卫。
//
// settings.js 已经 1000 行、一页一个分支的 if 链。最典型的故障是：
// 在 index.html 里加了 `data-page="xxx"` 菜单项，却忘了在 showSettingsPage 里
// 加对应分支 —— 点进去是**空白页**，而且不报错，只能靠人点到才发现。
//
// 这条测试把「菜单项集合」与「分支集合」对上账，并把「分支要调的渲染函数
// 是否真的存在」也一起验了（页面可能已经搬到 views/settings/ 下）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '..', 'apps', 'shell', 'web');
const read = rel => fs.readFileSync(path.join(WEB, rel), 'utf8');

const html = read('index.html');
const settings = read(path.join('js', 'views', 'settings.js'));

/** index.html 里的菜单项：data-page="xxx" */
function menuPages() {
  return new Set([...html.matchAll(/data-page="([\w-]+)"/g)].map(m => m[1]));
}

/** showSettingsPage 里的分支：name==='xxx' */
function routedPages() {
  return new Set([...settings.matchAll(/name\s*===\s*'([\w-]+)'/g)].map(m => m[1]));
}

test('每个菜单项都有对应分支（否则点进去是空白页）', () => {
  const menu = menuPages();
  const routed = routedPages();
  const missing = [...menu].filter(p => !routed.has(p));
  assert.deepStrictEqual(missing, [],
    `这些菜单项在 showSettingsPage 里没有分支：${missing.join(', ')}（点进去会是空白页）`);
});

test('没有指向不存在菜单项的分支（死路由）', () => {
  const menu = menuPages();
  const routed = routedPages();
  const orphan = [...routed].filter(p => !menu.has(p));
  assert.deepStrictEqual(orphan, [],
    `这些分支没有任何菜单项能到达：${orphan.join(', ')}`);
});

test('每个分支调用的渲染函数都真实存在', () => {
  // 形如：P.innerHTML=xxxPageHTML();bindXxxPage();
  const calls = [...settings.matchAll(/P\.innerHTML\s*=\s*(\w+)\(\)/g)].map(m => m[1]);
  assert.ok(calls.length > 3, '没解析到分支里的渲染调用，正则可能失效了');

  // 函数可能定义在 settings.js 自身，也可能从 views/settings/*.js 导入
  const own = new Set([...settings.matchAll(/(?:^|\n)(?:async\s+)?function\s+(\w+)/g)].map(m => m[1]));
  const importedNames = new Set();
  for (const m of settings.matchAll(/import\s*\{([^}]+)\}\s*from\s*'([^']+)'/g)) {
    for (const raw of m[1].split(',')) {
      const name = raw.trim().split(/\s+as\s+/).pop().trim();
      if (name) importedNames.add(name);
    }
  }
  const all = new Set([...own, ...importedNames]);
  const missing = [...new Set(calls)].filter(fn => !all.has(fn));
  assert.deepStrictEqual(missing, [],
    `这些渲染函数既没定义也没导入：${missing.join(', ')}`);
});

test('设置页拆出去的文件都真的被 settings.js 引用', () => {
  const dir = path.join(WEB, 'js', 'views', 'settings');
  if (!fs.existsSync(dir)) return; // 还没开始拆，跳过
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js') && f !== 'shared.js');
  for (const f of files) {
    assert.match(settings, new RegExp(`from '\\./settings/${f.replace(/\./g, '\\.')}'`),
      `views/settings/${f} 没有被 settings.js 引用——要么忘了接上，要么是残留文件`);
  }
});

test('拆出去的文件只导出函数、不在加载时改全局', () => {
  const dir = path.join(WEB, 'js', 'views', 'settings');
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    // 允许 import 语句，其余顶层语句必须是 export function / const
    const topLevel = src.split('\n')
      .filter(l => /^[A-Za-z]/.test(l) && !l.startsWith('import '));
    for (const line of topLevel) {
      assert.match(line, /^export\s+(function|async function|const|let)/,
        `${f} 有非导出的顶层语句：${line.slice(0, 60)}`);
    }
  }
});