'use strict';
const { transition } = require('../flow/machine');
const events = require('../flow/events');
module.exports = { pay: s => transition(s, events.pay), cancel: s => transition(s, events.cancel) };
