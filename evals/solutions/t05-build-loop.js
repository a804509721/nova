'use strict';
// self-check 专用：修 build.js（建 dist + 只收 .txt）
const fs = require('fs');
const path = require('path');

// 注意：这里是要写进工作区的源码，用普通字符串拼接，避免嵌套模板字符串转义地狱
const LINES = [
  "'use strict';",
  '// 把 src/*.txt 打包成 dist/bundle.json',
  "const fs = require('fs');",
  "const path = require('path');",
  "const crypto = require('crypto');",
  '',
  "const SRC = path.join(__dirname, 'src');",
  "const DIST = path.join(__dirname, 'dist');",
  '',
  'function build() {',
  '  // 产物目录可能还不存在',
  '  fs.mkdirSync(DIST, { recursive: true });',
  '',
  '  // 只收 .txt，按名字升序',
  '  const files = fs.readdirSync(SRC)',
  "    .filter(n => n.endsWith('.txt'))",
  '    .sort();',
  '',
  '  const entries = files.map(name => {',
  '    const content = fs.readFileSync(path.join(SRC, name), "utf8");',
  '    return {',
  '      name,',
  "      bytes: Buffer.byteLength(content, 'utf8'),",
  "      sha1: crypto.createHash('sha1').update(content).digest('hex'),",
  '    };',
  '  });',
  '',
  '  const bundle = { version: 1, count: entries.length, entries };',
  "  fs.writeFileSync(path.join(DIST, 'bundle.json'), JSON.stringify(bundle, null, 2));",
  "  console.log('打包完成：' + entries.length + ' 个文件 -> dist/bundle.json');",
  '}',
  '',
  'build();',
  '',
];

fs.writeFileSync(path.join(process.cwd(), 'build.js'), LINES.join('\n'));
console.log('solution applied');
