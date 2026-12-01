import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const root = resolve(import.meta.dirname, '..');
const devTools = process.argv[2] || process.env.WECHAT_DEVTOOLS_PATH || (process.platform === 'win32' ? 'C:/Program Files (x86)/Tencent/微信web开发者工具' : '/Applications/wechatwebdevtools.app');
const compilerRoot = join(devTools, 'resources/app.asar.unpacked/node_modules/wcc-exec');
const wcc = join(compilerRoot, 'wcc.exe'), wcsc = join(compilerRoot, 'wcsc.exe');
if (!existsSync(wcc) || !existsSync(wcsc)) throw new Error('未找到微信官方编译器，请设置 WECHAT_DEVTOOLS_PATH。');
const app = JSON.parse(readFileSync(join(root, 'miniprogram/app.json'), 'utf8'));
function files(dir, prefix='') {
  return readdirSync(dir,{withFileTypes:true}).flatMap(e => e.name==='node_modules'?[]:e.isDirectory()
    ? files(join(dir,e.name),prefix+e.name+'/') : [prefix+e.name]);
}
const sources = files(join(root,'miniprogram'));
for (const [exe, args] of [
  [wcc, ['-o', join(tmpdir(), 'rain-wxml-compiled.js'), ...sources.filter(p=>p.endsWith('.wxml')||p.endsWith('.wxs'))]],
  [wcsc, ['-o', join(tmpdir(), 'rain-wxss-compiled.js'), ...sources.filter(p=>p.endsWith('.wxss'))]],
]) {
  const r = spawnSync(exe, args, { cwd: join(root, 'miniprogram'), encoding: 'utf8', windowsHide: true });
  if (r.error || r.status !== 0) throw new Error(r.error?.message || r.stderr || r.stdout || '微信编译失败');
}
console.log(`微信官方编译器通过：${app.pages.length} 个 WXML 页面及全部 WXS、WXSS。未执行上传发布。`);
