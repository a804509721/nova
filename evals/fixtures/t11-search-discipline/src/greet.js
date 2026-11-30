'use strict';
const settings = require('./config/settings');

function greet() {
  return settings.greeting;
}

module.exports = { greet };
