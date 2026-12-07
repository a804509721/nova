'use strict';
function toRow(fields) {
  // 只挡了逗号：引号和换行照样把下游 parser 的列冲散
  return fields.map(f => /[,]/.test(String(f)) ? '"' + f + '"' : String(f)).join(',');
}
module.exports = { toRow };
