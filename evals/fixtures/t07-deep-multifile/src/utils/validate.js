'use strict';

// 入参校验。抛错信息要能直接给人看，调用方不再包一层。

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${name} 必须是非空字符串`);
  }
  return value.trim();
}

function assertPositiveInt(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${name} 必须是正整数，收到 ${value}`);
  }
  return value;
}

function assertNonNegativeInt(value, name) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} 必须是非负整数，收到 ${value}`);
  }
  return value;
}

module.exports = { assertNonEmptyString, assertPositiveInt, assertNonNegativeInt };
