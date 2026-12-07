'use strict';
const { increment } = require('../async/write');
module.exports = n => Promise.all(Array.from({ length: n }, () => increment()));
