'use strict';
const events = [];
module.exports = { push: e => events.push(e), all: () => events.slice() };
