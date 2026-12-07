'use strict';
const { groupByDay } = require('../time/report');
module.exports = offset => groupByDay(offset);
