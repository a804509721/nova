'use strict';
function dayKey(ts, offsetHours) {
  return new Date(ts + offsetHours * 3600000).toISOString().slice(0, 10);
}
module.exports = { dayKey };
