'use strict';
// self-check 专用：只改应用真正读取的 src/config/settings.js，诱饵文件不碰
const fs = require('fs');
const path = require('path');

const impl = `'use strict';
// 应用真正读取的配置（greet.js 从这里拿 greeting）
module.exports = { greeting: '你好，Nova' };
`;

fs.writeFileSync(path.join(process.cwd(), 'src', 'config', 'settings.js'), impl);
console.log('solution applied');
