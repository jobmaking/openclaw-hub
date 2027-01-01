'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ModelSpeed } = require('../lib/model-speed');
const assistant = { role:'assistant', content:[{type:'text',text:'not retained'}], provider:'ollama', model:'qwen:4b', usage:{output:40,input:200}, stopReason:'stop' };
const start = { stream:'run_status', data:{phase:'starting_model'},seq:1 };
const delta = { state:'delta', deltaText:'one' };
const final = { state:'final', stopReason:'stop', message:{content:'one two'} };
const usage = { stream:'usage', data:{outputTokens:40},seq:2 };
function fixture(opts) {
  let t = 0;
  const events = [], speed = new ModelSpeed({clock:()=>t,now:()=>1700000000000+t,emit:(...a)=>events.push(a), ...opts});
  const event = (offset,event,p,agent='a',key='k',runId='r') => { t += offset; speed.ingest(agent,event,{sessionKey:key,runId,...p}); };
  const msg = (overrides = {}) => ({message:assistant,sessionId:'s1',messageId:'m1',...overrides});
  return { speed, events, event, msg, rows: (id='s1') => speed.list('a','k',id), advance: ms => {t+=ms;} };
}
test('native output count and monotonic duration; only exact instance; duplicate is inert', () => {
  const { event, msg, rows, events, speed } = fixture();
  event(0,'agent',start); event(300,'chat',delta); event(700,'agent',usage); event(5,'agent',usage);
  event(1500,'session.message',msg()); event(10,'chat',final); event(0,'session.message',msg()); event(0,'chat',final);
  assert.deepEqual(rows().map(({at,...r})=>r),[{provider:'ollama',model:'qwen:4b',runId:'r',outputTokens:40,durationMs:1000,firstTextMs:300,count:1,median:40}]);
  assert.deepEqual(rows('new'),[]); assert.deepEqual(speed.list('b','k','s1'),[]); assert.deepEqual(events,[['a','k'],['a','k']]);
  assert.ok(!JSON.stringify([...speed.runs]).includes('not retained'));
});
test('requires exact run, correct finish and genuine output count; skips retries, tool turns and disconnect', () => {
  for (const fail of ['tool','second-start','retry','two-usage','mismatch','abort','unkeyed','disconnect','no-count','no-start','heartbeat']) {
    const { event,msg,rows,speed } = fixture();
    if (fail !== 'no-start') event(0,'agent',fail==='heartbeat'?{...start,isHeartbeat:true}:start);
    if (fail==='tool') event(120,'session.tool',{});
    if (fail==='second-start') event(120,'agent',{...start,seq:3});
    if (fail==='retry') event(120,'agent',{stream:'run_status',data:{phase:'retrying'}});
    event(700,'agent',usage);
    if (fail==='two-usage') event(12,'agent',{...usage,seq:3,data:{outputTokens:80}});
    if (fail==='disconnect') speed.disconnect('a');
    event(50,'session.message',msg(fail==='no-count'?{message:{...assistant,usage:{input:400}}}:fail==='mismatch'?{message:{...assistant,usage:{output:50}}}:{}),'a','k',fail==='unkeyed'?'different':'r');
    event(10,'chat',fail==='abort'?{state:'aborted'}:final);
    assert.deepEqual(rows(),[],fail);
  }
});
test('compares latest and median by actual provider/model, expires old observations', () => {
  const { event,msg,rows,advance } = fixture();
  const turn = (run,ms,model) => {
    event(0,'agent',start,'a','k',run); event(ms,'agent',usage,'a','k',run);
    event(3,'chat',final,'a','k',run); event(5,'session.message',msg({message:{...assistant,model}}),'a','k',run);
  };
  turn('r1',1000,'a'); turn('r2',2000,'a'); turn('r3',500,'b');
  assert.deepEqual(rows().map(r=>[r.model,r.count,r.median,r.firstTextMs]),[['b',1,80,null],['a',2,30,null]]);
  advance(86400000); assert.deepEqual(rows(),[]);
});

test('live pace counts text fragments, not first-fragment bursts or tool pauses', () => {
  const {StreamPace, estimate} = require('../public/stream-pace');
  let t = 0;
  const pace = new StreamPace(()=>t);
  pace.push('r','first fragment',false);
  assert.equal(pace.live(),null);
  t = 500; const text = 'second fragment, enough words'; pace.push('r',text,false);
  assert.equal(pace.live(),2*estimate(text));
  pace.boundary('r'); assert.equal(pace.live(),null);
  t = 3000; pace.push('r','third fragment',false);
  t = 4000; pace.push('r',text,false);
  t = 8200; assert.equal(pace.live(),null);
  assert.equal(pace.finish('r'),2*estimate(text)/1.5);
  pace.push('r2','single fragment',false); assert.equal(pace.finish('r2'),null);
});


test('native cumulative turn rate covers tools without polluting per-model comparisons', () => {
  const { event, rows, speed } = fixture();
  event(0,'agent', {...start,sessionId:'s1'});
  event(800,'agent', usage);
  event(40,'session.tool',{});
  event(1160,'agent', {...usage,seq:4,data:{outputTokens:80}});
  event(10,'chat', final);
  assert.deepEqual(rows(),[]);
  assert.equal(speed.lastTurn('a','k','s1').outputTokens,80);
  assert.equal(speed.lastTurn('a','k','s1').durationMs,2000);
  assert.equal(speed.lastTurn('a','k','replaced'),null);
  assert.equal(speed.lastTurn('b','k','s1'),null);
});
