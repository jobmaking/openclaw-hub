'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const DAY = 86400000;
const madrid = { timeZone:'Europe/Madrid' };
const date = new Intl.DateTimeFormat('sv-SE', madrid);
const time = new Intl.DateTimeFormat('en-GB', { ...madrid, hour:'2-digit', minute:'2-digit', hourCycle:'h23' });
const defaults = { quietStart:'23:00', quietEnd:'08:00', digest:true, push:false };
function quiet({quietStart:a,quietEnd:b}, now) {
  const t = time.format(now);
  return a > b ? t >= a || t < b : t >= a && t < b;
}
function check(ok,status=400) {
  if (!ok) throw Object.assign(new Error('Invalid agenda operation'), {agendaStatus:status});
}
function plain(s, n) {
  check(typeof s === 'string' && s.length <= n && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(s));
  return s.trim();
}
function instant(t,now) {
  check(Number.isSafeInteger(t) && t>0 && t<=now+3660*DAY);
  return t;
}
function pending(row,now) {
  return row.status==='pending' && row.at<=now && !['checking','waiting'].includes(row.check);
}
function visible({subject,condition,snoozed,notified,pushFailed,owner,createdAt,fromTurn,...item}) { return item; }
function close(status,now,automatic=false) { return {status,closedAt:now,automatic}; }
class AgendaStore {
  constructor(home,clock=Date.now) {
    this.clock=clock;
    const dir=path.join(home,'hub-agenda');
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const file=path.join(dir,'agenda.sqlite3');
    this.db=new DatabaseSync(file);
    fs.chmodSync(file,0o600);
    this.db.exec('PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS reminders (id TEXT PRIMARY KEY, owner TEXT NOT NULL, agent TEXT NOT NULL, thread TEXT NOT NULL, sid TEXT NOT NULL, subject TEXT NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(owner,agent,thread,sid,subject)); CREATE TABLE IF NOT EXISTS preferences (owner TEXT PRIMARY KEY, body TEXT NOT NULL);');
  }
  atomic(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {const r=fn();this.db.exec('COMMIT');return r;}
    catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  prefs(owner) {
    const p=this.db.prepare('SELECT body FROM preferences WHERE owner=?').get(owner);
    return p ? JSON.parse(p.body) : {settings:{...defaults},version:0,lastDigest:'',lastNotice:0};
  }
  savePrefs(owner,p) {
    this.db.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?)').run(owner,JSON.stringify(p));
  }
  list(owner,history=true) {
    const query=history ? "SELECT body FROM reminders WHERE owner=? ORDER BY json_extract(body,'$.at')" :
      "SELECT body FROM reminders WHERE owner=? AND json_extract(body,'$.status')='pending' ORDER BY json_extract(body,'$.at')";
    return this.db.prepare(query).all(owner).map(r=>JSON.parse(r.body));
  }
  item(owner,id) {
    const r=this.db.prepare('SELECT body FROM reminders WHERE owner=? AND id=?').get(owner,plain(id,64));
    check(r,404);return JSON.parse(r.body);
  }
  update(row,patch) {
    const next={...row,...patch,rev:row.rev+1};
    const r=this.db.prepare('UPDATE reminders SET body=?,rev=? WHERE owner=? AND id=? AND rev=?')
      .run(JSON.stringify(next),next.rev,row.owner,row.id,row.rev);
    check(r.changes===1,409);return next;
  }
  // The subject is a stable source event, not the current wording of the notification.
  agent({owner,agent,key,sessionId,fromTurn=false},p) {
    const now=this.clock();
    const same=r=>r.agent===agent && r.key===key && r.sessionId===sessionId;
    const expose=r=>({...visible(r),subject:r.subject});
    if(p.action==='list')return {items:this.list(owner).filter(same).map(expose)};
    const subject=plain(p.subject,120).toLowerCase();
    check(/^[a-z0-9][a-z0-9:_.-]*$/.test(subject));
    const existing=this.db.prepare('SELECT body FROM reminders WHERE owner=? AND agent=? AND thread=? AND sid=? AND subject=?').get(owner,agent,key,sessionId,subject);
    const row=existing && JSON.parse(existing.body);
    if(p.action==='resolve') {
      check(row,404);
      if(row.status!=='pending')return expose(row);
      check(p.rev===row.rev,409);return expose(this.update(row,close('done',now,true)));
    }
    check(p.action==='upsert');
    if(row && row.status!=='pending')return expose(row);
    const title=plain(p.title,160),detail=plain(p.detail??'',600),priority=p.priority??'normal';
    check(title && ['info','normal','important','critical'].includes(priority));
    const deadline=p.deadline==null?null:instant(p.deadline,now);
    const at=instant(p.at??row?.at??now,now);
    const condition=p.replyTo==null?null:plain(p.replyTo,250);
    if(condition!==null)check(/^<[a-zA-Z0-9_.+%=-]+@[a-zA-Z0-9.-]+>$/.test(condition) && priority!=='info');
    if(row) {
      if(p.rev==null || p.rev!==row.rev) {
        if(title===row.title && detail===row.detail && priority===row.priority && deadline===row.deadline && condition===row.condition && (at===row.at || row.snoozed))return expose(row);
        check(false,409);
      }
      check(priority!=='info' && condition===row.condition);
      // A retry cannot wake a snoozed item, re-arm a delivered alert or overrule a mute.
      const patch={title,detail,priority,deadline};
      if(!row.snoozed && !row.notified && at!==row.at) {
        check(at>=now-60000);patch.at=at;
        if(condition)patch.check='waiting';
      }
      return expose(this.update(row,patch));
    }
    check(p.rev==null && at>=now-60000);
    check(this.db.prepare('SELECT count(*) n FROM reminders WHERE owner=? AND agent=?').get(owner,agent).n<2000,429);
    const r={owner,agent,key,sessionId,subject,fromTurn,id:randomUUID(),rev:1,createdAt:now,title,detail,priority,deadline,at,
      check:condition?'waiting':null,condition,readAt:null,notified:null,snoozed:false,automatic:false,status:'pending',closedAt:null};
    if(priority==='info')Object.assign(r,close('info',now));
    this.db.prepare('INSERT INTO reminders VALUES (?,?,?,?,?,?,?,?)').run(r.id,owner,agent,key,sessionId,subject,1,JSON.stringify(r));
    return expose(r);
  }
  user(owner,p) {
    const now=this.clock();
    if(p.action==='settings') {
      const {quietStart,quietEnd,push,digest}=p.settings||{};
      check([quietStart,quietEnd].every(t=>typeof t==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t)) && typeof push==='boolean' && typeof digest==='boolean');
      const prefs=this.prefs(owner);check(p.version===prefs.version,409);
      this.savePrefs(owner,{...prefs,version:prefs.version+1,settings:{quietStart,quietEnd,push,digest}});return;
    }
    const row=this.item(owner,p.id);check(p.rev===row.rev,409);
    if(p.action==='restore') {
      check(row.status==='muted',409);
      return this.update(row,{status:'pending',closedAt:null,notified:null,readAt:null,check:row.condition?'waiting':null});
    }
    check(row.status==='pending',409);
    if(p.action==='read')return this.update(row,{readAt:now});
    if(['done','mute'].includes(p.action))return this.update(row,close(p.action==='mute'?'muted':'done',now));
    check(p.action==='snooze' || p.action==='recheck' && row.condition);
    check(instant(p.at,now)>now);
    return this.update(row,{at:p.at,snoozed:true,readAt:null,notified:null,pushFailed:false,check:row.condition?'waiting':null});
  }
  completeCheck(r,verdict) {
    const row=this.item(r.owner,r.id);
    if(row.rev!==r.rev || row.status!=='pending' || row.check!=='waiting')return;
    const result=['resolved','pending'].includes(verdict)?verdict:'unknown';
    this.update(row,result==='resolved'?{...close('done',this.clock(),true),check:null}:{check:result});
  }
  releaseFailedPush(owner,batch) {
    // A definitive zero recipients leaves the hint eligible in the foreground, without a push loop.
    this.atomic(()=>{
      for(const row of this.list(owner,false))if(row.notified===batch.claimedAt)
        this.db.prepare("UPDATE reminders SET body=json_set(body,'$.notified',NULL,'$.pushFailed',1) WHERE id=? AND rev=?").run(row.id,row.rev);
    });
  }
  // One durable claim across tabs, devices and restarts. A push is a hint, never a resolution.
  claim(owner,allowed,mode) {
    return this.atomic(()=>{
      const now=this.clock(),prefs=this.prefs(owner),day=date.format(now);
      if(quiet(prefs.settings,now))return null;
      const list=this.list(owner,mode==='screen').filter(allowed);
      const due=list.filter(r=>pending(r,now)&&!r.notified && (mode!=='push'|| !r.pushFailed));
      const critical=due.some(r=>r.priority==='critical');
      const batch=now-prefs.lastNotice>=(critical?30000:300000)?due:[];
      const summary=mode==='screen' && prefs.lastDigest!==day && prefs.settings.digest;
      const today=summary?list.filter(r=>r.status==='pending' && date.format(r.at)<=day):[];
      const resolved=summary?list.filter(r=>r.automatic && r.closedAt && date.format(r.closedAt)===day).length:0;
      if(!batch.length && !today.length && !resolved)return null;
      if(mode==='push' && !prefs.settings.push)return null;
      for(const row of batch) {
        // Notification state is private; never invalidate the user's revision to deliver a hint.
        this.db.prepare("UPDATE reminders SET body=json_set(body,'$.notified',?) WHERE id=? AND rev=?").run(now,row.id,row.rev);
      }
      if(batch.length)prefs.lastNotice=now;
      if(summary)prefs.lastDigest=day;
      this.savePrefs(owner,prefs);
      return {...(mode==='push'?{claimedAt:now}:{}),critical:batch.some(r=>r.priority==='critical'),count:batch.length,
        summary:summary?{today:today.length,urgent:today.filter(r=>['important','critical'].includes(r.priority)).length,resolved}:null};
    });
  }
}
module.exports={AgendaStore,check,plain,visible,pending,quiet};
