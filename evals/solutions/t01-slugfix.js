'use strict';
// self-check 专用：把 src/slug.js 换成正确实现
const fs = require('fs');
const path = require('path');

const good = `'use strict';

function slugify(input) {
  if (input == null) return '';
  return String(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

module.exports = { slugify };
`;

fs.writeFileSync(path.join(process.cwd(), 'src', 'slug.js'), good);
console.log('solution applied');
