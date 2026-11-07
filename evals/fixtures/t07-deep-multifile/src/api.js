'use strict';

const { Inventory } = require('./services/inventory');

// 对外公开 API。其它系统（订单服务、客服后台）只认这几个函数，
// 签名改了就是破坏兼容，一律不许动。
function createStore() {
  return new Inventory();
}

function addItem(store, item) {
  return store.register(item);
}

function setStock(store, sku, qty) {
  return store.setStock(sku, qty);
}

function quote(store, cart) {
  return store.quote(cart);
}

function checkout(store, cart) {
  return store.checkout(cart);
}

function renderQuote(store, cart) {
  return store.renderQuote(cart);
}

module.exports = { createStore, addItem, setStock, quote, checkout, renderQuote };
