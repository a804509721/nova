'use strict';
const { updateUser } = require('../service/user');
module.exports = id => updateUser(id, { name: 'new' });
