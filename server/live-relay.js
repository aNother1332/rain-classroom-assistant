import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';

class RelaySocket extends EventEmitter {
  readyState=1;
  frames=[];
  sequence=0;
  bytes=0;
  touched=Date.now();
  send(data) {
    if(this.readyState!==1)return;
    if(Buffer.byteLength(data)>256*1024)data='{"type":"ready"}';
    const frame={seq:++this.sequence,data};
    const size=Buffer.byteLength(data);
    this.frames.push(frame);this.bytes+=size;
    while(this.frames.length>128||this.bytes>256*1024)this.bytes-=Buffer.byteLength(this.frames.shift().data);
    this.emit('frame');
  }
  close(code=1000,reason='') {
    if(this.readyState===3)return;
    this.readyState=3;this.code=code;this.reason=reason;this.closedAt=Date.now();
    this.emit('close');this.emit('frame');
  }
}

export class LiveRelay {
  constructor(connect,{waitMs=0}={}) {
    this.connect=connect;this.waitMs=waitMs;this.streams=new Map();
    this.cleanup=setInterval(()=>{
      for(const [id,s] of this.streams) {
        if(Date.now()-s.touched>60000)s.close(1001,'IDLE');
        if(s.closedAt&&Date.now()-s.closedAt>30000)this.streams.delete(id);
      }
    },15000);this.cleanup.unref();
  }
  start(uid,data,token) {
    const key=uid+':'+String(data.requestId||randomUUID()).slice(0,100);
    for(const [id,s] of this.streams)if(s.key===key){s.touched=Date.now();return {stream:id};}
    for(const [id,s] of this.streams)if(s.uid===uid&&s.readyState===3)this.streams.delete(id);
    if(this.streams.size>=64)throw new AppError('课堂连接较多，请稍后重试',429,'LIVE_CAPACITY');
    const owned=[...this.streams.entries()].filter(([,s])=>s.uid===uid&&s.readyState===1);
    if(owned.length>=2)owned[0][1].close(1001,'REPLACED');
    const id=randomUUID(),socket=new RelaySocket();socket.uid=uid;socket.key=key;
    this.streams.set(id,socket);this.connect(socket);
    queueMicrotask(()=>socket.emit('message',Buffer.from(JSON.stringify({token,accountId:data.accountId,lessonId:data.lessonId}))));
    return {stream:id};
  }
  owned(uid,id) {
    const s=this.streams.get(id);
    if(!s||s.uid!==uid)throw new AppError('课堂连接已失效，正在重新连接',410,'LIVE_GONE');
    s.touched=Date.now();return s;
  }
  async poll(uid,id,cursor=0) {
    const s=this.owned(uid,id);
    cursor=Number.isSafeInteger(cursor)&&cursor>=0?cursor:0;
    if(this.waitMs>0&&s.readyState===1&&!s.frames.some(f=>f.seq>cursor))await new Promise(resolve=>{
      let timer;
      const done=()=>{clearTimeout(timer);s.off('frame',done);resolve();};
      s.once('frame',done);timer=setTimeout(done,this.waitMs);
    });
    return {frames:s.frames.filter(f=>f.seq>cursor),closed:s.readyState===3,code:s.code||1000,
      resync:!!s.frames.length&&cursor<s.frames[0].seq-1};
  }
  stop(uid,id){this.owned(uid,id).close();return {closed:true};}
  close(){clearInterval(this.cleanup);for(const s of this.streams.values())s.close();this.streams.clear();}
}
