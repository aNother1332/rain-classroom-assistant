import {AppError} from '../errors.js';
import {PlatformClient,teachermateOrigin,coordinate} from './client.js';
import {TM} from './protocol.js';

export function normalizeSigns(rows) {
  if(!Array.isArray(rows))throw new AppError('微助教返回格式已变化，请重新绑定',502,'PLATFORM_FORMAT');
  return rows.filter(row=>/^\d+$/.test(String(row.signId))&&/^\d+$/.test(String(row.courseId))).map(row=>({
    id:String(row.signId),courseId:String(row.courseId),title:String(row.name||'课堂签到').slice(0,200),
    kind:[row.ifFace,row.needFace,row.ifPhoto].some(value=>Number(value)===1)?'official':Number(row.isQR)===1?'qr':Number(row.isGPS)===1?'location':'normal',requiresLocation:Number(row.isGPS)===1,startedAt:0,
  }));
}
export function normalizeCourses(rows) {
  if(!Array.isArray(rows))throw new AppError('微助教课程返回格式已变化，请稍后重试',502,'PLATFORM_FORMAT');
  const courses=[];
  for(const row of rows){
    if(!row||!/^\d{1,24}$/.test(String(row.id))||typeof row.name!=='string'||!row.name.trim())throw new AppError('微助教课程信息不完整，请稍后重试',502,'PLATFORM_FORMAT');
    courses.push({id:String(row.id),courseId:String(row.id),title:row.name.trim().slice(0,200),teacher:'',
      code:typeof row.code==='string'||typeof row.code==='number'?String(row.code).slice(0,80):'',
      startYear:Number.isInteger(row.startYear)&&row.startYear>=1900&&row.startYear<=2200?String(row.startYear):'',
      term:typeof row.term==='string'?row.term.slice(0,80):''});
  }
  return [...new Map(courses.map(course=>[course.id,course])).values()];
}
export class Teachermate {
  constructor(request){this.request=request;}
  client(session){return new PlatformClient({hosts:new Set([new URL(session.origin).hostname]),request:this.request,headers:{openId:session.openId}});}
  async courses(session){return normalizeCourses(await this.client(session).json(session.origin+TM.courses));}
  async active(session) {return normalizeSigns(await this.client(session).json(session.origin+TM.active));}
  async qrIdentity(account){
    const roles=await this.client(account.session).json(account.session.origin+'/wechat-api/v2/students/role');
    if(!Array.isArray(roles))throw new AppError('学生身份返回格式已变化',502,'PLATFORM_FORMAT');
    const own=roles.filter(role=>String(role.student_id)===account.identity.id);
    if(!own.length)throw new AppError('学生身份已失效，请更新登录',401,'PLATFORM_AUTH');
    const numbers=[...new Set(own.map(role=>role.student_number).filter(v=>typeof v==='string'||typeof v==='number').map(v=>String(v).trim()).filter(v=>v&&v.length<=80))];
    if(!numbers.length)throw new AppError('未取得可核对的学号，暂时无法确认二维码签到结果',400,'STUDENT_NUMBER_REQUIRED');
    return numbers;
  }
  async bind(data) {
    if(typeof data.officialLink!=='string'||data.officialLink.length>2048)throw new AppError('请填写微助教官方链接或会话凭据');
    const value=data.officialLink.trim();
    const url=value.startsWith('https://')?teachermateOrigin(value):null;
    const openId=url?.searchParams.get('openid')||(!url?value:'');
    if(!/^[A-Za-z0-9_-]{10,256}$/.test(openId))throw new AppError('官方链接中缺少有效的 openid');
    const session={origin:url?.origin||'https://v18.teachermate.cn',openId};
    const client=this.client(session);
    const roles=await client.json(session.origin+'/wechat-api/v2/students/role');
    if(!Array.isArray(roles)||!roles.length||!roles.some(role=>role.student_id))throw new AppError('微助教凭据已失效或未绑定学生身份',401,'PLATFORM_AUTH');
    let name='微助教账号';
    try {
      const info=await client.json(session.origin+'/wechat-api/v2/students');
      const entry=Array.isArray(info)?info.flat().find(x=>x.item_name==='name'):null;
      if(entry?.item_value)name=String(entry.item_value).slice(0,100);
    }catch(error){if(error.code==='PLATFORM_AUTH')throw error;}
    const courses=await this.courses(session);
    return {identity:{id:String(roles.find(role=>role.student_id).student_id),name},session,courses,coursesSource:'official',activities:[]};
  }
  async refresh(account) {
    return {courses:await this.courses(account.session),coursesSource:'official',session:account.session};
  }
  async activities(account){return {activities:await this.active(account.session),session:account.session};}
  async sign(account,_course,activity,proof,onSubmit) {
    if(['official','qr'].includes(activity.kind))throw new AppError('本次二维码签到需要微助教官方微信授权',400,'OFFICIAL_REQUIRED');
    const form={courseId:activity.courseId,signId:activity.id};
    if(activity.kind==='location') {const point=coordinate(proof.location);form.lon=String(point.longitude);form.lat=String(point.latitude);}
    await onSubmit();
    const result=await this.client(account.session).json(account.session.origin+TM.sign,{method:'POST',form});
    if(Number(result?.errorCode)===305)return {state:'success',message:'官方已签到',session:account.session};
    if(result&&Object.hasOwn(result,'errorCode')&&Number(result.errorCode)!==0)return {state:'failed',message:'微助教未接受签到，请在官方页面核对',session:account.session};
    if((typeof result?.studentRank==='number'||typeof result?.studentRank==='string'&&/^\d+$/.test(result.studentRank))&&Number.isInteger(Number(result.studentRank))&&Number(result.studentRank)>=0)return {state:'success',message:'签到成功',session:account.session};
    return {state:'unknown',message:'平台未返回明确签到结果，请在官方页面核对',session:account.session};
  }
}
