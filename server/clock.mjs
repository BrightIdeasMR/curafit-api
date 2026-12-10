import {AsyncLocalStorage} from 'node:async_hooks';
import {localDate,validTimeZone} from '../coaching-shared.mjs';
/** @typedef {{ timestamp?: number; timeZone?: string }} ClockContextStore */
/** @type {AsyncLocalStorage<number | ClockContextStore>} */
const context=new AsyncLocalStorage();
export const clockNow=()=>{
 const store=context.getStore();
 if(typeof store==='number')return store;
 return store?.timestamp??Date.now();
};
export const clockTimeZone=()=>{
 const store=context.getStore();
 if(typeof store==='object'&&store!==null&&store.timeZone&&validTimeZone(store.timeZone))return store.timeZone;
 return 'Africa/Cairo';
};
export const isoNow=()=>new Date(clockNow()).toISOString();
export const clockDate=()=>localDate(clockNow(),clockTimeZone());
/**
 * @template T
 * @param {number | ClockContextStore | null | undefined} timestampOrContext
 * @param {() => T} operation
 * @returns {T}
 */
export function withClock(timestampOrContext,operation){
 const prev=context.getStore();
 if(timestampOrContext==null)return operation();
 if(typeof timestampOrContext==='number'){
  const tz=typeof prev==='object'&&prev!==null&&prev.timeZone?prev.timeZone:'Africa/Cairo';
  return context.run({timestamp:timestampOrContext,timeZone:tz},operation);
 }
 const prevTs=typeof prev==='number'?prev:(typeof prev==='object'&&prev!==null?prev.timestamp:undefined);
 const prevTz=typeof prev==='object'&&prev!==null&&prev.timeZone?prev.timeZone:'Africa/Cairo';
 return context.run({
  timestamp:timestampOrContext.timestamp??prevTs??Date.now(),
  timeZone:validTimeZone(timestampOrContext.timeZone)?timestampOrContext.timeZone:prevTz
 },operation);
}
