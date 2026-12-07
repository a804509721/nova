'use strict';
const { payWithRetry } = require('../pay/retry');
module.exports = amount => payWithRetry(amount, 3);
