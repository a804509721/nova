'use strict';
const read = require('./config/reader');
module.exports = function endpoint() {
  const c = read();
  return c.region + ':' + c.timeout + ':' + c.retries + ':' + c.debug;
};
