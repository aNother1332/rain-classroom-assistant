// SocketTask-compatible transport over authenticated event functions.
// The upstream WebSocket stays on the server; cursors replay lost responses.
module.exports = function createRelaySocket(call) {
  const handlers={};let closed=false,started=false,stream='',cursor=0;
  const requestId=Date.now().toString(36)+Math.random().toString(36).slice(2);
  const emit=(kind,value)=>{if(handlers[kind])handlers[kind](value);};
  const task={
    onOpen(fn){handlers.open=fn;Promise.resolve().then(()=>{if(!closed)fn({});});},
    onMessage(fn){handlers.message=fn;},onError(fn){handlers.error=fn;},onClose(fn){handlers.close=fn;},
    async send(options) {
      if(closed||started)return;started=true;
      try {
        const auth=JSON.parse(options.data);
        const result=await call('/live/start',{accountId:auth.accountId,lessonId:auth.lessonId,requestId});
        stream=result.stream;
        if(closed){await call('/live/stop',{stream});return;}
        options.success?.({});poll();
      } catch(error){options.fail?.(error);emit('error',error);task.close();}
    },
    close() {
      if(closed)return;closed=true;
      if(stream)call('/live/stop',{stream}).catch(()=>{});
      emit('close',{code:1000});
    },
  };
  async function poll() {
    let failures=0;
    while(!closed) {
      try {
        const result=await call('/live/poll',{stream,cursor});
        if(closed)return;
        for(const frame of result.frames||[]) {
          if(frame.seq<=cursor)continue;
          cursor=frame.seq;emit('message',{data:frame.data});
        }
        if(result.resync)emit('message',{data:JSON.stringify({type:'ready'})});
        if(result.closed){closed=true;emit('close',{code:result.code});return;}
        failures=0;
        // Wait on the phone, outside billable cloud-function execution.
        await new Promise(resolve=>setTimeout(resolve,result.frames?.length?250:2000));
      } catch(error) {
        if(closed)return;
        if(['LIVE_GONE','ENV_QUOTA_EXCEEDED'].includes(error.code)||++failures>=3){emit('error',error);task.close();return;}
        await new Promise(resolve=>setTimeout(resolve,Math.min(4000,failures*1000)));
      }
    }
  }
  return task;
};
