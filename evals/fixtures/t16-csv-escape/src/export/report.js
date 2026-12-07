'use strict';
const { toRow } = require('../csv/row');
module.exports = () => toRow(['plain', 'a,b', 'say "hi"', 'line1\nline2']);
