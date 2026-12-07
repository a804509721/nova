'use strict';
const { merge } = require('./overlay');
const overlay = {
  timeout: Number(process.env.EVAL_T12_TIMEOUT) || undefined,
  region: process.env.EVAL_T12_REGION || undefined,
  debug: process.env.EVAL_T12_DEBUG === '1',
};
module.exports = () => merge(overlay);
