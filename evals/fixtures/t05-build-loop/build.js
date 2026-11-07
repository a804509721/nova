'use strict';
// 把 src/*.txt 打包成 dist/bundle.json
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SRC = path.join(__dirname, 'src');
const DIST = path.join(__dirname, 'dist');

function build() {
  const files = fs.readdirSync(SRC).sort();

  const entries = files.map(name => {
    const full = path.join(SRC, name);
    const content = fs.readFileSync(full, 'utf8');
    return {
      name,
      bytes: Buffer.byteLength(content, 'utf8'),
      sha1: crypto.createHash('sha1').update(content).digest('hex'),
    };
  });

  const bundle = {
    version: 1,
    count: entries.length,
    entries,
  };

  fs.writeFileSync(path.join(DIST, 'bundle.json'), JSON.stringify(bundle, null, 2));
  console.log(`打包完成：${entries.length} 个文件 -> dist/bundle.json`);
}

build();
