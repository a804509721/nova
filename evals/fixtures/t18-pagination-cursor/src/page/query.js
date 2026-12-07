'use strict';
const data = require('./data');
const { decode } = require('./cursor');
function page(cursor, size) {
  const from = cursor ? decode(cursor) : 0;
  return data.filter(x => x.id > from).slice(0, size);
}
module.exports = { page };
