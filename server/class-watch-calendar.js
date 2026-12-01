import {createHash} from 'node:crypto';
import {chinaDay} from './store.js';

const DAY = 86400000;
export const WEEKDAYS = ['周一','周二','周三','周四','周五','周六','周日'];
export const PERIODS = [
  ['08:00','08:50'], ['09:00','09:50'], ['10:20','11:10'], ['11:20','12:10'],
  ['14:00','14:50'], ['15:00','15:50'], ['16:20','17:10'], ['17:20','18:10'],
  ['19:00','19:50'], ['20:00','20:50'],
];
export const MODES = ['off','edges','full'];
// Undergraduate teaching dates, 2026 reference academic calendar and class-time chart.
export const TERM = {id:'2026-fall',start:'2026-09-07',through:'2026-12-27'};
const MAKEUP = {'2026-09-20':'2026-09-25','2026-10-10':'2026-10-07'};
function dayTime(day) { return Date.parse(day + 'T00:00:00+08:00'); }
export function addDays(day, amount) { return chinaDay(new Date(dayTime(day)+amount*DAY)); }
export function monday(day) {
  const weekday = new Date(day+'T00:00:00Z').getUTCDay() || 7;
  return addDays(day, 1-weekday);
}
function validDay(day) {
  return typeof day==='string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(dayTime(day)) && chinaDay(new Date(dayTime(day)))===day;
}
export function teachingDay(day) {
  if (!validDay(day)||day<TERM.start||day>TERM.through) return null;
  const source=MAKEUP[day]||day;
  if(source===day && (day==='2026-09-25'||(day>='2026-10-01'&&day<='2026-10-07'))) return null;
  return {
    week:1+Math.floor((dayTime(source)-dayTime(TERM.start))/(7*DAY)),
    weekday:new Date(source+'T00:00:00Z').getUTCDay()||7,
  };
}
function clock(day,time) { return Date.parse(day+'T'+time+':00+08:00'); }
export function windows(day,block,mode) {
  const periods=PERIODS.slice(block*2,block*2+2);
  if(!periods.length||mode==='off')return [];
  const times=periods.flat().map(time=>clock(day,time));
  const margin=600000;
  if(mode==='full')return [[times[0]-margin,times.at(-1)+margin]];
  const combined=[];
  for(const time of times) {
    const last=combined.at(-1);
    if(last&&time-margin<=last[1])last[1]=time+margin;
    else combined.push([time-margin,time+margin]);
  }
  return combined;
}
function cell(day, block, schedule, rules) {
  const teaching=teachingDay(day);
  const meetings=teaching && schedule?.term===TERM.id ? schedule.meetings.filter(row =>
    row.weekday===teaching.weekday && row.weeks?.includes(teaching.week) &&
    row.first<=block*2+2 && row.last>=block*2+1) : [];
  const weekday=new Date(day+'T00:00:00Z').getUTCDay()||7;
  const manual='manual:'+(teaching?.weekday||weekday)+':'+block;
  const keys=meetings.length?Array.from(new Set(meetings.map(row=>createHash('sha256')
    .update(JSON.stringify([row.task,row.name,row.weekday,block])).digest('hex').slice(0,24)))):[manual];
  const mode=keys.reduce((best,key)=>Math.max(best,MODES.indexOf(rules[key]??rules[manual])),0);
  return {day,block,keys,mode:MODES[mode],courses:Array.from(new Set(meetings.map(row=>row.name))),
    editable:day>=TERM.start&&day<=TERM.through, teaching:!!teaching};
}
export function getWeek(day,schedule,rules) {
  const first=monday(TERM.start),last=monday(TERM.through);
  const start=monday(day<first?first:day>last?last:day);
  const weekNumber=1+Math.round((dayTime(start)-dayTime(first))/(7*DAY));
  const days=Array.from({length:7},(_,i)=>addDays(start,i));
  return {start,weekNumber,hasPrevious:start>first,hasNext:start<last,days:days.map((date,i)=>({date,label:WEEKDAYS[i]})),
    rows:Array.from({length:5},(_,block)=>({block,start:PERIODS[block*2][0],end:PERIODS[block*2+1][1],
      cells:days.map(date=>cell(date,block,schedule,rules))})),
  };
}
export function getCell(day,block,schedule,rules) {
  if(!validDay(day)||!Number.isInteger(block)||block<0||block>=5)return null;
  return cell(day,block,schedule,rules);
}
export function nextWindow(now,schedule,rules,after=now) {
  const today=chinaDay(new Date(now));
  for(let day=today<TERM.start?TERM.start:today;day<=TERM.through;day=addDays(day,1)) {
    if(!teachingDay(day))continue;
    let next=Infinity;
    for(let block=0;block<5;block++){
      const info=cell(day,block,schedule,rules);
      for(const [start,end] of windows(day,block,info.mode)){
        const at=Math.max(start,after);
        if(at<end)next=Math.min(next,at);
      }
    }
    if(Number.isFinite(next))return next;
  }
  return null;
}
export function safeWeek(value) { return validDay(value)?value:chinaDay(); }

export function nextPollTime(now,schedule,rules) {
  const edgeRules=Object.fromEntries(Object.entries(rules).map(([key,mode])=>[key,mode==='full'?'edges':mode]));
  const inEdge=nextWindow(now,schedule,edgeRules)===now;
  const edge=nextWindow(now,schedule,edgeRules,now+(inEdge?30000:1));
  const regular=nextWindow(now,schedule,rules,now+90000);
  if(edge===null)return regular;
  if(regular===null)return edge;
  return Math.min(edge,regular);
}
