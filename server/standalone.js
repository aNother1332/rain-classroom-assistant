import {createApplication} from './index.js';
import {startDispatcher} from './dispatcher.js';

process.umask(0o077);
if(process.env.STORE_BACKEND!=='sqlite')throw Error('Standalone requires STORE_BACKEND=sqlite');
if(!process.env.WX_APP_ID||!process.env.WX_APP_SECRET)throw Error('Standalone requires official WeChat login configuration');
const app=createApplication();
const worker=process.env.BB_DISPATCH_ENABLED==='true'
  ?startDispatcher(app.blackboard,{onError:code=>console.error(code)}):null;
app.server.listen(Number(process.env.PORT||8787),process.env.HOST||'127.0.0.1',()=>{
  console.log('Rain standalone service started');
  worker?.run();
});
let watchFlight;
const watchTimer=setInterval(()=>{
  if(!watchFlight)watchFlight=app.classWatch?.tick().catch(()=>console.error('WATCH_TICK_FAILED'))
    .finally(()=>{watchFlight=null;});
},1000);
watchTimer.unref();
let stopping=false;
async function stop() {
  if(stopping)return;stopping=true;
  clearInterval(watchTimer);
  const drained=new Promise(resolve=>app.server.close(resolve));
  app.liveRelay.close();
  for(const client of app.wss.clients)client.close(1001,'SERVICE_RESTART');
  await worker?.stop();
  if(watchFlight)await watchFlight;
  if(app.blackboard.background)await app.blackboard.background;
  await drained;app.store.close();
}
process.on('SIGTERM',()=>stop().catch(()=>{process.exitCode=1;}));
process.on('SIGINT',()=>stop().catch(()=>{process.exitCode=1;}));
