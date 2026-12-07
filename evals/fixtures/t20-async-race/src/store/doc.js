'use strict';
let value = 0;
module.exports = { get: () => value, set: v => { value = v; } };
