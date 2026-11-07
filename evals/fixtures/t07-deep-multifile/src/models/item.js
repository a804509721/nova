'use strict';

const { assertNonEmptyString, assertNonNegativeInt } = require('../utils/validate');
const { toCents } = require('../utils/money');

// 商品主数据：单价一律存"分"，外部可以传 '19.99' 这种字符串进来转换。
class Item {
  constructor({ sku, name, price, tags }) {
    this.sku = assertNonEmptyString(sku, 'sku');
    this.name = assertNonEmptyString(name, 'name');
    this.unitCents = toCents(price);
    if (!Number.isInteger(this.unitCents) || this.unitCents < 0) {
      throw new TypeError(`price 必须是非负数，收到 ${price}`);
    }
    this.tags = Array.isArray(tags) ? tags.slice() : [];
  }

  // 单价换成"元"字符串，只用于展示
  get unitPriceText() {
    const { formatCents } = require('../utils/money');
    return formatCents(this.unitCents);
  }

  hasTag(tag) {
    return this.tags.includes(tag);
  }
}

// 购物车一行
function makeLine(item, qty) {
  assertNonNegativeInt(qty, 'qty');
  return {
    sku: item.sku,
    qty,
    unitCents: item.unitCents,
    lineCents: item.unitCents * qty,
  };
}

module.exports = { Item, makeLine };
