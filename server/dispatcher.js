// A single local worker replaces the CloudBase timer. Job state lives in the DB.
export function startDispatcher(blackboard,{intervalMs=60000,onError=()=>{}}={}) {
  let stopped=false,pending=null;
  async function run() {
    if(stopped||pending)return pending;
    pending=(async()=>{
      for(let n=0;n<3&&!stopped;n++) {
        if(blackboard.running||blackboard.background)break;
        const result=await blackboard.store.rdb.rpc('bb_due',{p_now:Date.now()});
        if(result.error)throw Error('BB_DISPATCH_DATABASE');
        if(!result.data?.due)break;
        const work=await blackboard.tick();
        if(!work.processed)break;
      }
    })().catch(()=>onError('BB_DISPATCH_FAILED')).finally(()=>{pending=null;});
    return pending;
  }
  const timer=setInterval(run,Math.max(1000,intervalMs));timer.unref();
  return {run,async stop(){stopped=true;clearInterval(timer);if(pending)await pending;}};
}
