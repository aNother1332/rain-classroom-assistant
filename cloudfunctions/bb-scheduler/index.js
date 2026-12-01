const cloud = require('wx-server-sdk');
const cloudbase = require('@cloudbase/node-sdk');
cloud.init({env:cloud.DYNAMIC_CURRENT_ENV});
const database=cloudbase.init({env:cloudbase.SYMBOL_CURRENT_ENV}).rdb();
exports.main = async event => {
  if(cloud.getWXContext().OPENID || event.Type!=='Timer')throw new Error('仅允许云端定时任务调用');
  const endpoint=process.env.BB_ENDPOINT;
  const secret=process.env.BB_CRON_SECRET;
  if(!endpoint||!secret)throw new Error('任务配置未完成');
  // Query PG before waking a scale-to-zero container for an empty schedule.
  const probe=await database.rpc('bb_due',{p_now:Date.now()});
  if(probe.error)throw new Error('任务计划查询失败');
  if(!probe.data?.due)return {processed:0,failed:0,idle:true};
  const started=Date.now();let processed=0,failed=0;
  for(let i=0;i<30&&Date.now()-started<500000;i++) {
    const response=await fetch(endpoint+'/internal/bb/tick',{
      method:'POST',headers:{'Content-Type':'application/json','X-BB-Scheduler':secret},body:'{}',
      signal:AbortSignal.timeout(285000),redirect:'error',
    });
    if(!response.ok)throw new Error('任务服务不可用（HTTP '+response.status+'）');
    const result=await response.json();
    if(!result.processed)break;
    processed++;if(result.ok===false)failed++;
  }
  return {processed,failed};
};
