'use strict';
const { can } = require('../auth/check');
module.exports = (role, action) => can(role, action);
