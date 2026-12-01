const relaySocket=require('./live-relay');

module.exports=function preferredLive(call,connectNative,classify) {
  const handlers={};let current,closed=false,opened=false,openDelivered=false,usingRelay=false,auth;
  const emit=(name,value)=>handlers[name]?.(value);
  const deliverOpen=()=>{if(opened&&!closed&&!openDelivered&&handlers.open){openDelivered=true;emit('open',{});}};
  const closeCurrent=()=>{const socket=current;current=null;if(socket)socket.close();};
  const task={
    onOpen(fn){handlers.open=fn;Promise.resolve().then(deliverOpen);},
    onMessage(fn){handlers.message=fn;},onError(fn){handlers.error=fn;},onClose(fn){handlers.close=fn;},
    send(options){auth=options;if(opened&&current&&!closed)current.send(options);},
    close(){if(closed)return;closed=true;clearTimeout(timer);closeCurrent();emit('close',{code:1000});},
  };
  function bind(socket,native) {
    current=socket;opened=false;
    socket.onOpen(()=>{
      if(closed||current!==socket)return;opened=true;clearTimeout(timer);
      if(openDelivered&&auth)socket.send(auth);else deliverOpen();
    });
    socket.onMessage(value=>{if(!closed&&current===socket)emit('message',value);});
    socket.onError(error=>{
      if(closed||current!==socket)return;
      if(native)fallback(error);else {emit('error',error);task.close();}
    });
    socket.onClose(value=>{
      if(closed||current!==socket)return;
      if(native&&!opened){fallback();return;}
      closed=true;current=null;clearTimeout(timer);emit('close',value);
    });
  }
  function fallback(failure) {
    if(closed||usingRelay)return;
    if(failure){const error=classify(failure);if(error.code==='ENV_QUOTA_EXCEEDED'){emit('error',error);task.close();return;}}
    usingRelay=true;clearTimeout(timer);closeCurrent();bind(relaySocket(call),false);
  }
  const timer=setTimeout(()=>fallback(),8000);
  Promise.resolve().then(connectNative).then(socket=>{
    if(closed||usingRelay){socket.close();return;}
    bind(socket,true);
  },fallback);
  return task;
};
