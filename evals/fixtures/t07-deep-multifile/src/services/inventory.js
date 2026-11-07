'use strict';

const { Item, makeLine } = require('../models/item');
const { Warehouse } = require('../models/warehouse');
const { assertPositiveInt } = require('../utils/validate');
const { formatCents } = require('../utils/money');
const pricing = require('./pricing');

// 库存 + 报价的门面。对外只有这一层，别的地方不直接碰 models。
class Inventory {
  constructor() {
    this.warehouse = new Warehouse();
    this.items = new Map();
  }

  register({ sku, name, price, tags }) {
    const item = new Item({ sku, name, price, tags });
    this.items.set(item.sku, item);
    return item;
  }

  getItem(sku) {
    const item = this.items.get(sku);
    if (!item) throw new Error(`没有这个商品：${sku}`);
    return item;
  }

  setStock(sku, qty) {
    this.getItem(sku); // 未注册的 sku 不许入库
    return this.warehouse.set(sku, qty);
  }

  // cart: [{ sku, qty }]
  quote(cart) {
    if (!Array.isArray(cart) || cart.length === 0) {
      throw new TypeError('cart 必须是非空数组');
    }
    const lines = cart.map(({ sku, qty }) => {
      assertPositiveInt(qty, 'qty');
      const item = this.getItem(sku);
      const stocked = this.warehouse.qtyOf(sku);
      if (stocked < qty) {
        throw new RangeError(`库存不足：${sku} 现有 ${stocked}，需要 ${qty}`);
      }
      return makeLine(item, qty);
    });

    const subtotalCents = pricing.subtotalOf(lines);
    const numerator = pricing.discountNumerator(subtotalCents);
    return {
      lines,
      subtotalCents,
      discount: pricing.discountText(subtotalCents),
      totalCents: pricing.payableCents(subtotalCents),
    };
  }

  // 下单：先扣库存，再返回报价
  checkout(cart) {
    const q = this.quote(cart); // quote 会校验库存，这里扣减是安全的
    for (const line of q.lines) {
      this.warehouse.remove(line.sku, line.qty);
    }
    return q;
  }

  // 报价单文本，给客服直接复制
  renderQuote(cart) {
    const q = this.quote(cart);
    const lines = q.lines.map(l =>
      `${l.sku}\t${l.qty}\t${formatCents(l.unitCents)}\t${formatCents(l.lineCents)}`);
    lines.push(`小计\t${formatCents(q.subtotalCents)}\t折扣 ${q.discount}\t应付 ${formatCents(q.totalCents)}`);
    return lines.join('\n');
  }
}

module.exports = { Inventory };
