'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const vm=require('node:vm');
const {release,isNewer,scripts,idleScript}=require('../workspace.cjs');
test('The desktop shell distinguishes a fresh interface from a stale one',()=>{
 for(const val of ['v2','1.2','2.3.4-beta','../1.0.0',null,{},''])assert.equal(release(val),'');
 assert(isNewer('1.10.0','1.9.9'));assert(isNewer('2.0.0','1.99.0'));assert(isNewer('1.1.10','1.1.9'));
 assert(!isNewer('1.10.0','1.10.0'));assert(!isNewer('1.9.0','1.10.0'));assert(!isNewer('invalid','1.0.0'));
});
test('Only known workspace actions reach visible controls in an authenticated document',()=>{
 let hits=0,hidden=false,modal=false,login=false; const app={classList:{contains:()=>login},contains:()=>true};
 const document={getElementById:id=>id==='app'?app:{click:()=>hits++,closest:()=>hidden},querySelector:()=>modal};
 assert.deepEqual(Object.keys(scripts),['directory','work','projects']);
 for (const script of Object.values(scripts))assert.equal(vm.runInNewContext(script,{document}),'ok');
 hidden=true;assert.equal(vm.runInNewContext(scripts.work,{document}),'unavailable');
 modal=true;assert.equal(vm.runInNewContext(scripts.projects,{document}),'modal');
 login=true;assert.equal(vm.runInNewContext(scripts.directory,{document}),'login');assert.equal(hits,3);
});
test('Voluntary update is deferred when a draft, work, transfer or dialog is active',()=>{
 const state={current:'chat'};let draft={},dialog=false;
 const check=()=>vm.runInNewContext(idleScript,{state,readDraft:()=>draft,document:{querySelector:()=>dialog,querySelectorAll:()=>[]}});
 assert(check()); dialog=true;assert(!check());dialog=false;
 for(const key of ['files','text','voiceNote','submission']){draft={[key]:'test'};assert(!check());}
 draft={};for(const key of ['historyLoading','streamBubble','pendingFiles','filter']){state[key]='a';assert(!check());delete state[key];}assert(check());
});
