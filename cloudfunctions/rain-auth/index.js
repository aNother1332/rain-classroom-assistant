const cloud = require('wx-server-sdk');
const { handle } = require('./bridge');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
exports.main = async (event={}) => handle(event,cloud.getWXContext(),process.env);
