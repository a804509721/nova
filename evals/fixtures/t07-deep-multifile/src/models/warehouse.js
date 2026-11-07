'use strict';

const { assertPositiveInt, assertNonNegativeInt, assertNonEmptyString } = require('../utils/validate');

// 库存台账：只管"每个 sku 还有多少件"，不管价格。
class Warehouse {
  constructor() {
    this._stock = new Map();
  }

  // 入库
  add(sku, qty) {
    assertNonEmptyString(sku, 'sku');
    assertPositiveInt(qty, 'qty');
    this._stock.set(sku, this.qtyOf(sku) + qty);
    return this.qtyOf(sku);
  }

  // 出库；库存不够直接抛，不做部分扣减
  remove(sku, qty) {
    assertNonEmptyString(sku, 'sku');
    assertPositiveInt(qty, 'qty');
    const have = this.qtyOf(sku);
    if (have < qty) {
      throw new RangeError(`库存不足：${sku} 现有 ${have}，需要 ${qty}`);
    }
    this._stock.set(sku, have - qty);
    return this._stock.get(sku);
  }

  // 覆盖式设置（盘库用）
  set(sku, qty) {
    assertNonEmptyString(sku, 'sku');
    assertNonNegativeInt(qty, 'qty');
    this._stock.set(sku, qty);
    return qty;
  }

  qtyOf(sku) {
    return this._stock.get(sku) || 0;
  }

  skus() {
    return [...this._stock.keys()].sort();
  }

  snapshot() {
    const out = {};
    for (const sku of this.skus()) out[sku] = this._stock.get(sku);
    return out;
  }
}

module.exports = { Warehouse };
