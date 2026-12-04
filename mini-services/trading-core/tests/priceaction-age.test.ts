import { test, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
test('price action panel: bars-ago 0-3, hidden beyond, dropped when failed', () => {
  const x:any = parseStrategyScript(readFileSync('examples/price_action_panel.msl','utf8')); if(!x.ok) throw new Error(x.error)
  const c:any[]=[]; let p=100; let sd=2; const r=()=>((sd=(sd*1664525+1013904223)%4294967296)/4294967296)
  for(let i=0;i<200;i++){const o=p;p+=(r()-0.5)*0.4;c.push({time:1_700_000_040+i*60,open:o,close:p,high:Math.max(o,p)+0.15,low:Math.min(o,p)-0.15,volume:1})}
  // flat then a hammer at a fresh low (bar 150), then quiet drift up (does not close below hammer low)
  let base=100; for(let i=100;i<150;i++){c[i]={time:c[i].time,open:base-0.05*(i-100)/50,close:base-0.05*(i-100)/50+0.01,high:base+0.2-0.05*(i-100)/50,low:base-0.2-0.05*(i-100)/50,volume:1}}
  const lowPrev=Math.min(...c.slice(100,150).map(k=>k.low))
  c[150]={time:c[150].time,open:lowPrev+0.38,close:lowPrev+0.4,high:lowPrev+0.42,low:lowPrev-0.2,volume:1}
  for(let i=151;i<156;i++) c[i]={time:c[i].time,open:lowPrev+0.4,close:lowPrev+0.41,high:lowPrev+0.46,low:lowPrev+0.36,volume:1}
  const run=(i:number,inp:any={})=>{const sl=c.slice(0,i+1);return evaluateStrategyScript(x.ast,{},undefined,{close:sl.map(k=>k.close),high:sl.map(k=>k.high),low:sl.map(k=>k.low),open:sl.map(k=>k.open),time:sl.map(k=>k.time),volume:sl.map(k=>1),asset:'T'} as any,undefined,{nowMs:(sl[sl.length-1].time+61)*1000},{keyPrefix:'z'+i+Math.random(),barTimeSec:sl[sl.length-1].time},undefined,{showWaiting:true,minScore:50,...inp} as any) as any}
  // default (showWaiting false): hidden at age 4; failed setup dropped
  const h4=run(154,{view:'rejection',showWaiting:false}); expect(h4.panel?.hide).toBe(true)
  const keep=c[152]; c[152]={...keep,close:lowPrev-0.3,low:lowPrev-0.35,open:lowPrev+0.4,high:lowPrev+0.45}
  const f=run(153,{view:'rejection',showWaiting:false}); expect(f.panel?.hide).toBe(true); c[152]=keep
  for(let k=0;k<=5;k++){const o=run(150+k,{view:'rejection'}); if(o.error) throw new Error(o.error)
    const col=(l:string)=>o.panel.cols.find((q:any)=>q.label===l)?.value
    if(k<=3){expect(o.direction).toBe('call');expect(Number(col('Bars ago'))).toBe(k)}else expect(o.direction).toBe('none')}
}, 60000)
