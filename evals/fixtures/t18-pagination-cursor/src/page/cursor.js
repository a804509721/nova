'use strict';
module.exports = {
  encode: i => Buffer.from(String(i)).toString('base64url'),
  decode: s => Number(Buffer.from(String(s), 'base64url').toString('utf8')),
};
