import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../adapters/git.mjs';
import { createController } from '../controller.mjs';
import { createExecutor, resolveWorkspace } from '../executor.mjs';
import { acceptPlan, contractFor } from '../delivery/contract.mjs';
import { automaticQuick, beginRecovery, checkpoint, RecoveryChoiceError, recoveryOptions } from '../src/core/recovery.mjs';
import { coordinate, explicitReturn, implementationNodes } from '../src/core/coordination.mjs';
import { applyLeadDecision, leadReturn, newLead } from '../src/workflows/lead.mjs';
import { createQuickFlow } from '../src/workflows/quick.mjs';
import { dataMarker, manifest } from '../src/contracts/repository-policy.mjs';

const assignments=['first','second'].map((owner,i)=>({owner,moduleId:'',steps:[i]}));
const tests=['node --check server.mjs','node --check extra.mjs'];
const proposal={route:'quick',summary:'调整两个模块',reason:'依次修改',steps:['更新入口','添加模块'],
  assignments,review:true,tests,modules:['Codex','Git'],observations:[]};
const done=summary=>({summary,needsLead:false,issue:'none',ask:''});
const resume={route:'resume',summary:'沿用审批',review:false};
function reuse({nodes},count=nodes.length) {
  const selected=nodes.slice(0,count);
  return {...resume,reuse:{prefix:selected.map(n=>n.key),acceptDraft:selected.some(n=>n.state==='draft'),
    reason:'保留已核对的改动'}};
}
const history=task=>task.lead.history.map(h=>h.recovery).filter(Boolean);
const update=(task,patch)=>Object.assign(task,patch);

function returned() {
  const task={id:'fixture',route:'auto',workspace:'source',baseline:'a'.repeat(40),title:'Example',
    description:'Example',planVersion:0,approvedVersion:null,lead:newLead(),attempt:2,previousAttempts:[]};
  task.delivery=contractFor(task);
  task.lead.work.push({id:'w1',state:'done',version:1,kind:'inspect',summary:'固定输入'});
  update(task,applyLeadDecision(task,{...proposal,inputs:['w1']}));
  task.approvedVersion=1;
  task.approvedAt=new Date().toISOString();
  task.delivery=acceptPlan(task,'tester',task.approvedAt);
  const run=beginRecovery(task,task.attempt);
  const [a,b]=implementationNodes(assignments,task.plan);
  run.nodes.push(checkpoint(run.scope,2,a,null,'b'.repeat(40),'1',done('first')));
  run.nodes.push(checkpoint(run.scope,2,b,run.nodes[0].key,'c'.repeat(40),'2',
    {needsLead:true,issue:'input',summary:'second'}));
  run.state='failed';
  update(task,leadReturn(task,'请核对'));
  return task;
}

test('只接受当前任务的连续前缀，草稿需明确选用，重排后缀不影响前段',()=>{
  const original=returned();
  const options=recoveryOptions(original);
  const choice=reuse(options);
  const [a,b]=choice.reuse.prefix;
  const decide=(overrides,task=structuredClone(original))=>
    applyLeadDecision(task,{...choice,reuse:{...choice.reuse,...overrides}});
  for (const patch of [{prefix:[b]},{prefix:[a,a]},{prefix:[a,'unknown']},{prefix:[b,a]},
    {acceptDraft:false},{reason:' '},{path:'elsewhere'},{commit:'d'.repeat(40)}]) {
    assert.throws(()=>decide(patch),/复用/);
  }
  for (const change of [
    task=>task.id='another',task=>task.description+='!',task=>task.baseline='d'.repeat(40),
    task=>task.approvedAt+='!',task=>task.approvedVersion++,task=>task.plan.tests.reverse(),
    task=>task.delivery.approvals[0].actor='other',task=>task.lead.work[0].summary+='!',
    task=>task.lead.review=false,task=>task.lead.assignments.reverse(),
    task=>history(task)[0].nodes[0].summary+='!',task=>history(task)[0].nodes[1].tree='d'.repeat(40),
    task=>history(task)[0].nodes[1].previous=null,task=>history(task)[0].nodes.reverse(),
    task=>update(task,leadReturn(task,'补充要求','user')),
    task=>update(task,applyLeadDecision(task,proposal)),
  ]) {
    const task=structuredClone(original);
    change(task);
    assert.throws(()=>decide({},task));
  }
  for (const route of ['quick','delegate','answer','revise','standard']) {
    assert.throws(()=>applyLeadDecision(structuredClone(original),{...proposal,route,reuse:choice.reuse}),RecoveryChoiceError);
  }
  const next=structuredClone(original);
  update(next,applyLeadDecision(next,{...reuse(options,1),assignments:[assignments[0],{...assignments[1],owner:'new'}]}));
  assert.deepEqual(beginRecovery(next,4).nodes.map(n=>n.key),[a]);
  for (const patch of [{lead:undefined},{multi:{}},{workflow:{}},{androidHandoff:{}},{parentTaskId:'parent'},
    {delivery:{requestedRoute:'quick'}}]) assert.equal(automaticQuick({...original,...patch}),false);
});

test('补充说明保留原轮实施会话及自测证据，其他路线沿用原行为',()=>{
  const blocked={...returned(),status:'blocked',error:'验证失败',worktree:'worktree',
    implementationThreadId:'writer',failureTests:[{command:tests[0],passed:false,output:'failed'}]};
  const returnedToLead=leadReturn(structuredClone(blocked),'补充说明','user');
  assert.deepEqual(returnedToLead.previousAttempts,[{attempt:blocked.attempt,worktree:blocked.worktree,
    threadId:blocked.implementationThreadId,tests:blocked.failureTests,error:blocked.error,endedAt:blocked.updatedAt}]);
  assert.equal(returnedToLead.lead.history.at(-1).worktree,undefined);
  for (const patch of [{route:'standard',workflow:{}},{route:'multi',multi:{mode:'build',lines:[]}},
    {androidHandoff:{}},{delivery:{requestedRoute:'quick'}}]) {
    const other=leadReturn({...structuredClone(blocked),...patch},'补充说明','user');
    assert.equal(other.previousAttempts,undefined);
    assert.equal(other.error,null);
    assert.equal(other.lead.history.at(-1).worktree,patch.androidHandoff ? undefined : blocked.worktree);
  }
});

test('已有同轮记录只补缺失的结构化证据，保留首次结束时间及原错误',()=>{
  const task=returned();
  const run=history(task)[0];
  run.tests=[{command:tests[0],passed:true},{command:tests[1],passed:false}];
  run.error='验证未通过';
  task.previousAttempts=[{attempt:run.attempt,threadId:'writer',worktree:'tree',
    tests:run.tests.slice(0,1),error:null,endedAt:'first'}];
  update(task,leadReturn(task,'核对结果','user'));
  const expected=[{attempt:run.attempt,threadId:'writer',worktree:'tree',tests:run.tests,error:run.error,endedAt:'first'}];
  assert.deepEqual(task.previousAttempts,expected);
  update(task,leadReturn(task,'再次补充','user'));
  assert.deepEqual(task.previousAttempts,expected);
});

test('首次持久化执行轮次即绑定 running 决定，中断重启不会再次消费旧选择',async()=>{
  const task=returned();
  task.implementationThreadId='previous-turn';
  task.attempt++;
  update(task,applyLeadDecision(task,reuse(recoveryOptions(task))));
  let saved;
  const stop=new AbortController();
  const flow=createQuickFlow({stateDir:'state',shutdown:stop.signal,stopSignal:()=>stop.signal,runTimeoutMs:5000,
    save(task,patch) {
      saved=structuredClone({...task,...patch});
      if (patch.status==='implementing') throw new Error('interrupted');
      return saved;
    }});
  for (let count=1;count<=3;count++) {
    await assert.rejects(flow(task),/interrupted/);
    const current=history(saved).at(-1);
    assert.equal(current.state,'running');
    assert.equal(current.attempt,saved.attempt);
    assert.equal(saved.implementationThreadId,null);
    assert.equal(current.nodes.length,2);
    saved.previousAttempts.push({attempt:saved.attempt});
    await flow({...saved,status:'queued',worktree:null});
    assert.equal(saved.lead.pending,'decide');
    assert.equal(history(saved).at(-1).state,'interrupted');
    assert.equal(recoveryOptions(saved).remaining,3-count);
    update(task,structuredClone(saved));
    task.attempt++;
    const choice=reuse(recoveryOptions(task));
    if (count===3) {
      assert.throws(()=>applyLeadDecision(structuredClone(task),choice),/上限/);
      update(task,applyLeadDecision(task,resume));
      assert.deepEqual(beginRecovery(task,task.attempt+1).nodes,[]);
    } else update(task,applyLeadDecision(task,choice));
  }
  const changed=returned();
  update(changed,applyLeadDecision(changed,reuse(recoveryOptions(changed))));
  update(changed,leadReturn(changed,'新要求','user'));
  assert.equal(history(changed).at(-1).state,'superseded');
  assert.equal(recoveryOptions(changed),undefined);
  const stale=returned();
  update(stale,applyLeadDecision(stale,reuse(recoveryOptions(stale))));
  history(stale)[0].nodes[0].summary+='!';
  await flow(stale);
  assert.equal(saved.status,'blocked');
  assert.equal(history(saved).at(-1).state,'rejected');
  assert.equal(saved.lead.pending,'decide');
});

test('正常输入提问继续协作，主动交回直接停止，逐条证据随当前决定保存',async()=>{
  const task=returned();
  const [self,peer]=implementationNodes(assignments,task.plan);
  const question={...done('核对'),issue:'input',ask:peer.id};
  assert.equal(explicitReturn(question),false);
  let replies=0;
  const team={self,peers:[peer],reply(){replies++;return done('答复');}};
  const result=await coordinate(team,({exchange})=>exchange ? done('继续') : question);
  assert.equal(result.summary,'继续');
  for (const change of [{needsLead:true},{issue:'boundary'}]) {
    const direct={...question,...change};
    assert.equal(explicitReturn(direct),true);
    assert.equal((await coordinate(team,()=>direct)).needsLead,true);
  }
  assert.equal(replies,1);

  task.attempt++;
  update(task,applyLeadDecision(task,reuse(recoveryOptions(task))));
  const writes=[];
  const stop=new AbortController();
  const flow=createQuickFlow({stateDir:'state',shutdown:stop.signal,stopSignal:()=>stop.signal,runTimeoutMs:5000,
    save(task,patch) {
      const fresh=structuredClone({...task,...patch});
      writes.push(structuredClone(fresh));
      return fresh;
    },
    executor:{implement({recovery}) {
      for (const command of tests) recovery.record({test:{command,passed:true}});
      recovery.record({review:done('已复核')});
      throw new Error('候选树校验失败');
    }},
  });
  await flow(task);
  assert.deepEqual(writes.map(t=>history(t).at(-1).tests.length),[0,1,2,2,2]);
  const last=writes.at(-1);
  assert.equal(last.status,'blocked');
  assert.equal(history(last).at(-1).state,'failed');
  assert.equal(history(last).at(-1).review.summary,'已复核');
  assert.deepEqual(last.failureTests.map(v=>v.command),tests);
});

const baseFiles=['server.mjs','old.mjs','package.json','package-lock.json',manifest];

test('首次分流前连续三次预检失败，恢复后只计一次实际决策',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'quick-preflight-')));
  const workspace=join(root,'source'),stateDir=join(root,'state'),marker=join(workspace,dataMarker);
  let controller;
  t.after(async()=>{await controller?.close();await rm(root,{recursive:true,force:true});});
  await mkdir(workspace);
  const calls=[];
  controller=createController({stateDir,async resolveWorkspace(workspace) {
    await writeFile(marker,'{}');
    return {workspace,baseline:'a'.repeat(40)};
  },executor:{plan({task,leadTurn}) {
    calls.push([task.route,task.attempt,leadTurn]);
    return proposal;
  }}});
  const db=await readFile(join(stateDir,'tasks.sqlite'));
  assert.equal(db.subarray(0,16).toString(),'SQLite format 3\0');
  const {id,attempt}=await controller.create({workspace,route:'auto',description:'Example'});
  for (let i=0;i<3;i++) {
    await t.waitFor(()=>assert.equal(controller.get(id).status,'blocked'));
    const blocked=controller.get(id);
    assert.equal(blocked.executionStop?.stage,'preflight');
    assert.equal(blocked.executionStop.previousStatus,'queued');
    assert.match(blocked.error,/数据仓/);
    assert.equal(blocked.route,'auto');
    assert.equal(blocked.plan,null);
    assert.equal(blocked.attempt,attempt);
    assert.deepEqual(blocked.previousAttempts,[]);
    assert.deepEqual(blocked.lead.history,[]);
    assert.deepEqual(calls,[]);
    if (i<2) controller.retry(id);
  }
  await rm(marker);
  controller.retry(id);
  await t.waitFor(()=>assert.equal(controller.get(id).status,'awaiting_approval'));
  const planned=controller.get(id);
  assert.equal(planned.route,'quick');
  assert.equal(planned.approvedVersion,null);
  assert.equal(planned.attempt,attempt+1);
  assert.deepEqual(planned.previousAttempts,[]);
  assert.deepEqual(planned.lead.history.map(item=>item.kind),['quick']);
  assert.deepEqual(calls,[['auto',planned.attempt,true]]);
});

async function fixture(t,{bootstrap=false,independent=false,steps=proposal.steps,commands=tests,write,decide,decisionThread,check,review}) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'quick-recovery-')));
  const workspace=join(root,'source'),stateDir=join(root,'state');
  let controller;
  t.after(async()=>{await controller?.close();await rm(root,{recursive:true,force:true});});
  await mkdir(workspace);
  await git(workspace,['init','--quiet']);
  for (const name of ['server.mjs','old.mjs']) await writeFile(join(workspace,name),'// base');
  if (bootstrap) {
    const pkg={name:'multiagenter',private:true,version:'1.0.0'};
    await mkdir(join(workspace,'scripts'));
    await writeFile(join(workspace,manifest),JSON.stringify(baseFiles));
    await writeFile(join(workspace,'package.json'),JSON.stringify(pkg));
    await writeFile(join(workspace,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{'':pkg}}));
  }
  await git(workspace,['add','.']);
  await git(workspace,['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','base']);
  const baseline=await git(workspace,['rev-parse','HEAD']);
  const calls={writes:[],writeThreads:[],checks:[],reviews:[],decisions:[],roles:[]};
  const client={startThread({workingDirectory:dir,sandboxMode}) {
    return {async runStreamed(prompt,{outputSchema}) {
      async function* events() {
        const threadId='turn-'+calls.roles.length;
        const facts=outputSchema.properties.route && JSON.parse(prompt.split('当前事实与历史 ').at(-1).split('\n')[0]);
        if (!facts?.plan || decisionThread?.(calls.decisions.length+1)!==false) {
          yield {type:'thread.started',thread_id:threadId};
        }
        let result;
        if (facts) {
          if (!facts.plan) result={...proposal,steps,tests:commands};
          else {
            calls.decisions.push(facts);
            result=await decide(facts.recovery,calls,dir,outputSchema);
          }
        } else if (sandboxMode==='workspace-write') {
          calls.writes.push(dir);
          calls.writeThreads.push(threadId);
          const first=JSON.parse(prompt.split('\n本节点 ').at(-1).split('\n')[0]).id==='write-1';
          const name=first?'server.mjs':'extra.mjs';
          if (write) result=await write(dir,prompt,calls,first);
          else {
            await writeFile(join(dir,name),'// '+name);
            result=done(name);
          }
        } else {
          assert.equal(sandboxMode,'read-only');
          assert.match(prompt,/只读复核/);
          calls.reviews.push(dir);
          result=review ? await review(dir,calls) : done('通过');
        }
        yield {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(result)}};
        yield {type:'turn.completed'};
      }
      return {events:events()};
    }};
  }};
  function boot() {
    const executor=createExecutor({stateDir,client,selectModel({role}) {
      calls.roles.push(role);
      return {model:'synthetic',choices:[],onThread(){}};
    },async testCommand(command,dir,signal,options) {
      calls.checks.push(command);
      assert.equal(Boolean(options.bootstrap),bootstrap);
      assert.equal(await git(dir,['rev-parse','HEAD']),baseline);
      return {command,passed:true,output:'ok',...await check?.(command,dir,calls)};
    }});
    controller=createController({stateDir,executor,resolveWorkspace});
  }
  boot();
  const {id}=await controller.create({workspace,route:'auto',description:'Example',requireIndependentQA:independent});
  async function wait(status) {
    await t.waitFor(()=>{
      const task=controller.get(id);
      assert.equal(task.status,status,task.error || undefined);
    },{timeout:20000,interval:10});
    return controller.get(id);
  }
  await wait('awaiting_approval');
  controller.approve(id,1);
  return {calls,workspace,baseline,wait,get controller() {return controller;},replan(note) {
    return controller.replan(id,{revision:controller.get(id).lead.revision,note});
  },async retry() {
    await controller.close();
    boot();
    assert.equal(controller.get(id).status,'blocked');
    controller.retry(id);
  }};
}

test('自举最后一段主动交回草稿，全量复用只重跑正式验证和原定复核',async t=>{
  const f=await fixture(t,{bootstrap:true,
    async write(dir,prompt,calls,first) {
      if (first) {
        await writeFile(join(dir,'server.mjs'),'// first');
        return done('入口已改');
      }
      await rm(join(dir,'old.mjs'));
      await writeFile(join(dir,'extra.mjs'),'// second');
      await writeFile(join(dir,manifest),JSON.stringify([...baseFiles.filter(n=>n!=='old.mjs'),'extra.mjs']));
      return {summary:'需要核对',needsLead:false,issue:'boundary',ask:'write-1'};
    },
    async decide(options,calls,dir,schema) {
      assert.ok(schema.properties.reuse);
      assert.deepEqual(options.nodes.map(n=>n.state),['done','draft']);
      assert.equal(options.nodes[1].issue,'boundary');
      assert.equal(options.error,null);
      const handoff=calls.decisions.at(-1).latest.findLast(item=>item.kind==='execution');
      assert.deepEqual(handoff.problems,[{id:'write-2',owner:'second',moduleId:'',steps:[1],issue:'boundary'}]);
      assert.equal(handoff.summary,options.nodes[1].summary);
      assert.doesNotMatch(JSON.stringify(calls.decisions),/worktree|refs\/multiagenter|"tree":/);
      await writeFile(join(calls.writes[0],'server.mjs'),'// changed afterwards');
      await git(calls.writes[0],['add','.']);
      return reuse(options);
    },
    async check(command,dir,calls) {
      assert.notEqual(dir,calls.writes[0]);
      assert.equal(await readFile(join(dir,'server.mjs'),'utf8'),'// first');
      assert.equal(await readFile(join(dir,'extra.mjs'),'utf8'),'// second');
      await assert.rejects(readFile(join(dir,'old.mjs')),{code:'ENOENT'});
      assert.equal(await git(dir,['diff','--cached','--name-status','--no-renames']),
        'A\textra.mjs\nD\told.mjs\nM\t'+manifest+'\nM\tserver.mjs');
    },
  });
  const task=await f.wait('delivered');
  assert.deepEqual(f.calls.roles,['plan','implement','implement','plan','review']);
  assert.deepEqual(f.calls.checks,tests);
  assert.deepEqual(f.calls.reviews,[task.worktree]);
  assert.equal(await git(f.calls.writes[0],['rev-parse','HEAD']),f.baseline);
  assert.equal(await readFile(join(f.calls.writes[0],'server.mjs'),'utf8'),'// changed afterwards');
  assert.equal(await git(task.worktree,['rev-parse','HEAD^']),f.baseline);
  assert.equal(await git(task.worktree,['log','-1','--format=%s']),'Update Multiagenter framework');
  assert.equal(await git(f.workspace,['status','--porcelain']),'');
  const [original,verified]=history(task);
  const [handoff]=task.previousAttempts;
  assert.equal(original.error,null);
  assert.equal(task.previousAttempts.length,1);
  assert.equal(handoff.attempt,original.attempt);
  assert.equal(handoff.worktree,f.calls.writes[0]);
  assert.equal(handoff.threadId,f.calls.writeThreads.at(-1));
  assert.deepEqual(handoff.tests,[]);
  assert.equal(handoff.error,null);
  assert.deepEqual(verified.prefix,original.nodes.map(n=>n.key));
  assert.equal(verified.reason,'保留已核对的改动');
  assert.equal(verified.state,'succeeded');
  assert.equal(verified.review.summary,'通过');
});

test('自测失败只重做后段，复核退回后重新完整验证，独立验收仍待处理',async t=>{
  const f=await fixture(t,{independent:true,
    async write(dir,prompt,calls,first) {
      if (first) {
        await writeFile(join(dir,'server.mjs'),'// saved');
        return done('上游交接');
      }
      if (calls.writes.length===3) {
        assert.match(prompt,/上游交接/);
        assert.doesNotMatch(prompt,/废弃后段/);
        assert.equal(await readFile(join(dir,'server.mjs'),'utf8'),'// saved');
        await assert.rejects(readFile(join(dir,'extra.mjs')),{code:'ENOENT'});
      }
      await writeFile(join(dir,'extra.mjs'),'// '+calls.writes.length);
      return done(calls.writes.length===2?'废弃后段':'新后段');
    },
    check(command,dir,calls) {
      if (calls.checks.length===2) return {passed:false,output:'first failure'};
    },
    review(dir,calls) {
      return calls.reviews.length===1 ? {summary:'再核对',needsLead:true,issue:'scope'} : done('已核对');
    },
    decide(options,calls) {
      if (calls.decisions.length===1) {
        assert.equal(options.tests[1].output,'first failure');
        return reuse(options,1);
      }
      assert.equal(options.reviewResult.summary,'再核对');
      assert.deepEqual(options.tests.map(v=>v.passed),[true,true]);
      return reuse(options);
    },
  });
  const task=await f.wait('pending_acceptance');
  assert.equal(task.delivery.items.find(i=>i.independent).status,'pending');
  assert.equal(task.delivery.approvals.length,1);
  assert.equal(f.calls.writes.length,3);
  assert.deepEqual(f.calls.checks,[...tests,...tests,...tests]);
  assert.equal(f.calls.reviews.length,2);
  assert.equal(new Set([...f.calls.writes,...f.calls.reviews]).size,3);
  assert.equal(await git(task.worktree,['show','HEAD:extra.mjs']),'// 3');
  assert.deepEqual(history(task).map(r=>r.state),['failed','failed','succeeded']);
  assert.deepEqual(history(task)[0].tests.map(r=>r.passed),[true,false]);
  const [failed,reviewed]=history(task);
  assert.equal(failed.error,'候选自测失败：'+tests[1]+'\nfirst failure');
  assert.deepEqual(task.previousAttempts.map(a=>[a.attempt,a.error,a.tests]),[
    [failed.attempt,failed.error,failed.tests],[reviewed.attempt,null,reviewed.tests],
  ]);
});

test('自举直接重试把本轮复用拒绝原因交给主 Agent，后续决策只接收各自证据',async t=>{
  const rejections=[];
  const f=await fixture(t,{bootstrap:true,
    async write(dir,prompt,calls,first) {
      const name=first?'server.mjs':'extra.mjs';
      await writeFile(join(dir,name),'// '+name);
      if (!first) await writeFile(join(dir,manifest),JSON.stringify([...baseFiles,name]));
      return done(name);
    },
    check(command,dir,calls) {
      if (calls.checks.length===1) return {passed:false,output:'first failure'};
      if (calls.checks.length===3) return {passed:false,output:'later failure'};
    },
    decide(options,calls,dir) {
      const facts=calls.decisions.at(-1);
      assert.ok(!JSON.stringify(facts).includes(dir));
      const turn=calls.decisions.length;
      if (turn===1) {
        assert.equal(facts.recoveryRejection,undefined);
        return {...proposal,tests:[],reuse:reuse(options).reuse};
      }
      if (turn<=3) {
        const rejected=rejections.at(-1);
        assert.deepEqual(facts.recoveryRejection,{attempt:rejected.attempt,reason:rejected.error});
        assert.notEqual(facts.recoveryRejection.reason,options.error);
        assert.ok(!JSON.stringify(facts).includes(rejected.previousAttempts[0].worktree));
        if (turn===2) {
          const choice=reuse(options);
          choice.reuse.prefix.shift();
          return choice;
        }
        return reuse(options,1);
      }
      assert.equal(facts.recoveryRejection,undefined);
      assert.equal(options.tests.at(-1).output,'later failure');
      return reuse(options);
    },
  });
  for (const reason of [/只有恢复/,/连续|首段/]) {
    const rejected=await f.wait('blocked');
    assert.match(rejected.error,reason);
    assert.equal(rejected.rejectedRecoveryAttempt,rejected.attempt);
    assert.equal(rejected.approvedVersion,1);
    assert.equal(rejected.candidate,null);
    assert.equal(rejected.worktree,null);
    assert.equal(rejected.attempt,history(rejected)[0].attempt+rejections.length+1);
    assert.equal(f.calls.writes.length,2);
    assert.deepEqual(f.calls.checks,[tests[0]]);
    rejections.push(rejected);
    await f.retry();
  }
  const delivered=await f.wait('delivered');
  assert.deepEqual(delivered.previousAttempts.filter(item=>item.recoveryRejected),rejections.map(rejected=>({
    attempt:rejected.attempt,worktree:null,threadId:rejected.planThreadId,
    tests:[],error:rejected.error,endedAt:rejected.updatedAt,recoveryRejected:true,
  })));
  const [original,partial,verified]=history(delivered);
  assert.deepEqual(partial.prefix,[original.nodes[0].key]);
  assert.deepEqual(verified.prefix,partial.nodes.map(node=>node.key));
  assert.deepEqual(f.calls.checks,[tests[0],...tests,...tests]);
  assert.equal(f.calls.writes.length,3);
  assert.equal(f.calls.decisions.length,4);
  assert.deepEqual(f.calls.reviews,[delivered.worktree]);
});

test('执行中停止后补充说明保留本轮已完成的自测',async t=>{
  const f=await fixture(t,{
    check(command,dir,calls) {
      if (calls.checks.length===2) f.controller.stopAll();
    },
    decide:()=>resume,
  });
  const stopped=await f.wait('blocked');
  assert.equal(stopped.executionStop.previousStatus,'implementing');
  assert.deepEqual(stopped.failureTests,[]);
  const completed=[{command:tests[0],passed:true,output:'ok'}];
  assert.deepEqual(history(stopped)[0].tests,completed);
  await t.waitFor(()=>assert.equal(f.controller.executionState().stopping,false));
  f.controller.resumeExecution();
  const queued=f.replan('继续核对');
  assert.deepEqual(queued.previousAttempts,[{attempt:stopped.attempt,worktree:stopped.worktree,
    threadId:stopped.implementationThreadId,tests:completed,error:stopped.error,endedAt:stopped.updatedAt}]);
  const delivered=await f.wait('delivered');
  assert.deepEqual(delivered.previousAttempts,queued.previousAttempts);
  assert.deepEqual(f.calls.checks,[...tests,...tests]);
});

for (const direct of [true,false]) {
  test((direct?'停止后直接重试':'阻塞后补充说明')+'，连续预检失败和重启不重复计轮或丢失证据',async t=>{
    const completed=[{command:tests[0],passed:true,output:'ok'}];
    const f=await fixture(t,{
      check(command,dir,calls) {
        if (calls.checks.length!==2) return;
        if (direct) f.controller.stopAll();
        else throw new Error('命令中断');
      },
      decide(options) {
        if (direct) {
          assert.deepEqual(options.tests,completed);
          return reuse(options);
        }
        assert.equal(options,undefined);
        return resume;
      },
    });
    const original=await f.wait('blocked');
    if (direct) {
      assert.equal(original.executionStop.previousStatus,'implementing');
      assert.deepEqual(original.failureTests,[]);
      await t.waitFor(()=>assert.equal(f.controller.executionState().stopping,false));
      f.controller.resumeExecution();
    } else assert.equal(original.error,'命令中断');
    assert.deepEqual(history(original)[0].tests,completed);
    const expected=[{attempt:original.attempt,worktree:original.worktree,threadId:original.implementationThreadId,
      tests:completed,error:original.error,endedAt:original.updatedAt}];
    const marker=join(f.workspace,dataMarker);
    await writeFile(marker,'{}');
    const queued=direct ? f.controller.retry(original.id) : f.replan('补充范围');
    assert.equal(queued.attempt,original.attempt);
    assert.deepEqual(queued.previousAttempts,expected);
    for (let i=0;i<2;i++) {
      const pending=await f.wait('blocked');
      assert.match(pending.error,/数据仓/);
      assert.equal(pending.executionStop.stage,'preflight');
      assert.equal(f.calls.decisions.length,0);
      assert.equal(pending.attempt,original.attempt);
      assert.equal(pending.worktree,null);
      assert.equal(pending.implementationThreadId,null);
      assert.deepEqual(pending.failureTests,[]);
      assert.deepEqual(pending.previousAttempts,expected);
      if (i===0) await f.retry();
    }
    await rm(marker);
    await f.retry();
    const delivered=await f.wait('delivered');
    assert.deepEqual(delivered.previousAttempts,expected);
    assert.equal(f.calls.decisions.length,1);
    assert.equal(delivered.attempt,original.attempt+2);
    assert.deepEqual(history(delivered).map(run=>run.attempt),[original.attempt,delivered.attempt]);
    assert.notEqual(delivered.worktree,original.worktree);
    assert.equal(delivered.implementationThreadId,direct ? null : f.calls.writeThreads.at(-1));
    assert.equal(f.calls.writes.length,direct ? 2 : 4);
    assert.deepEqual(f.calls.checks,[...tests,...tests]);
    assert.deepEqual(f.calls.reviews,[delivered.worktree]);
  });
}

for (const direct of [true,false]) {
  test('待重新审批时连续预检及决策失败，'+(direct?'直接重试':'补充说明')+'分轮保留证据',async t=>{
    let oldChoice;
    const f=await fixture(t,{
      decisionThread:turn=>turn!==2 || !direct,
      check(command,dir,calls) {
        if (calls.checks.length===1) return {passed:false,output:'first failure'};
      },
      decide(options,calls) {
        if (calls.decisions.length===1) {
          assert.equal(options.tests[0].passed,false);
          oldChoice=reuse(options);
          return {...proposal,summary:'调整方案'};
        }
        assert.equal(options,undefined);
        return calls.decisions.length===2 ? oldChoice : resume;
      },
    });
    const revised=await f.wait('awaiting_approval');
    assert.equal(revised.planVersion,2);
    assert.equal(revised.approvedVersion,null);
    assert.ok(revised.planThreadId);
    const [original]=history(revised);
    const [evidence]=revised.previousAttempts;
    assert.equal(revised.previousAttempts.length,1);
    assert.equal(evidence.attempt,original.attempt);
    assert.equal(evidence.worktree,f.calls.writes[0]);
    assert.equal(evidence.threadId,f.calls.writeThreads.at(-1));
    assert.deepEqual(evidence.tests,[{command:tests[0],passed:false,output:'first failure'}]);
    assert.equal(evidence.error,'候选自测失败：'+tests[0]+'\nfirst failure');

    const marker=join(f.workspace,dataMarker);
    await writeFile(marker,'{}');
    f.replan('补充说明');
    for (let i=0;i<2;i++) {
      const blocked=await f.wait('blocked');
      assert.match(blocked.error,/数据仓/);
      assert.equal(blocked.executionStop?.stage,'preflight');
      assert.equal(blocked.attempt,revised.attempt);
      assert.deepEqual(blocked.previousAttempts,revised.previousAttempts);
      assert.equal(f.calls.decisions.length,1);
      if (i===0) await f.retry();
    }

    await rm(marker);
    await f.retry();
    const rejected=await f.wait('blocked');
    assert.match(rejected.error,/复用/);
    assert.equal(rejected.attempt,revised.attempt+1);
    assert.equal(rejected.approvedVersion,null);
    assert.equal(rejected.candidate,null);
    assert.deepEqual(rejected.previousAttempts,[evidence]);
    assert.equal(rejected.implementationThreadId,null);
    if (direct) assert.equal(rejected.planThreadId,null);
    else {
      assert.ok(rejected.planThreadId);
      assert.notEqual(rejected.planThreadId,revised.planThreadId);
    }
    const expected=[evidence,{attempt:rejected.attempt,worktree:null,threadId:rejected.planThreadId,tests:[],
      error:rejected.error,endedAt:rejected.updatedAt}];
    if (direct) await f.retry();
    else {
      const note='继续核对';
      for (let i=0;i<2;i++) {
        const queued=f.replan(note);
        assert.deepEqual(queued.previousAttempts,expected);
        assert.equal(queued.lead.history.at(-1).summary,note);
      }
    }
    const waiting=await f.wait('awaiting_approval');
    assert.equal(waiting.attempt,rejected.attempt+1);
    assert.equal(waiting.approvedVersion,null);
    assert.equal(waiting.worktree,null);
    assert.equal(waiting.implementationThreadId,null);
    assert.deepEqual(waiting.previousAttempts,expected);
    assert.deepEqual(history(waiting),[original]);
    assert.equal(f.calls.decisions.length,3);
    assert.equal(f.calls.writes.length,2);
    assert.deepEqual(f.calls.checks,[tests[0]]);

    f.controller.approve(waiting.id,2);
    const delivered=await f.wait('delivered');
    assert.equal(delivered.attempt,waiting.attempt+1);
    assert.deepEqual(delivered.previousAttempts,expected);
    assert.deepEqual(history(delivered).map(run=>[run.approvedVersion,run.prefix]),[[1,[]],[2,[]]]);
    assert.equal(f.calls.writes.length,4);
    assert.deepEqual(f.calls.checks,[tests[0],...tests]);
    assert.deepEqual(f.calls.reviews,[delivered.worktree]);
  });
}

for (const stage of ['test','review']) {
  test('重复失败阻塞，重启后手动重试可重新选择失败轮次或从头实施 '+stage,async t=>{
    let fail=true;
    const f=await fixture(t,{
      check() {if (fail && stage==='test') return {passed:false,output:'failure'};},
      review() {return fail ? {summary:'failure',issue:'input',needsLead:true} : done('ok');},
      decide(options,calls) {
        assert.equal(options.nodes.length,2);
        if (calls.decisions.length===1) return reuse(options);
        if (calls.decisions.length===2) return reuse(options,1);
        return resume;
      },
    });
    const first=await f.wait('blocked');
    assert.match(first.error,/未取得进展/);
    assert.equal(first.candidate,null);
    assert.equal(f.calls.writes.length,2);
    assert.equal(first.implementationThreadId,null);
    assert.equal(history(first).at(-1).state,'failed');
    await f.retry();
    const again=await f.wait('blocked');
    assert.equal(f.calls.decisions[1].recovery.attempt,first.attempt);
    assert.equal(f.calls.writes.length,3);
    assert.equal(again.previousAttempts.at(-1).threadId,null);
    assert.equal(again.implementationThreadId,f.calls.writeThreads[2]);
    assert.equal(again.candidate,null);
    assert.equal(history(again).at(-1).source,first.attempt);
    assert.equal(history(again).at(-1).tests.at(-1).passed,stage==='review');
    fail=false;
    await f.retry();
    const delivered=await f.wait('delivered');
    assert.equal(f.calls.decisions[2].recovery.attempt,again.attempt);
    assert.equal(delivered.previousAttempts.at(-1).threadId,f.calls.writeThreads[2]);
    assert.equal(f.calls.writes.length,5);
    assert.deepEqual(history(delivered).at(-1).prefix,[]);
    assert.equal(delivered.candidate.tests.length,tests.length);
  });
}

for (const direct of [true,false]) {
  test('重复主动交回阻塞，'+(direct?'直接重试':'补充说明后重试')+'保留交接及本轮阻塞原因',async t=>{
    const summary='需要核对交接';
    const problem={id:'write-2',owner:'second',moduleId:'',steps:[1],issue:'boundary'};
    const notes=Array.from({length:11},(_,i)=>'补充说明 '+(i+1));
    let blocked;
    const f=await fixture(t,{
      async write(dir,prompt,calls,first) {
        const file=first ? 'server.mjs' : 'extra.mjs';
        await writeFile(join(dir,file),'// '+calls.writes.length);
        if (!first && calls.writes.length<=4) return {...done(summary),needsLead:direct,issue:problem.issue};
        return done(file);
      },
      decide(options,calls,dir,schema) {
        const facts=calls.decisions.at(-1);
        const handoff=facts.latest.findLast(item=>item.kind==='execution');
        assert.equal(handoff.summary,summary);
        assert.deepEqual(handoff.problems,[problem]);
        if (!blocked) {
          assert.equal(handoff.error,undefined);
          assert.equal(options.error,null);
          return resume;
        }
        assert.equal(handoff.attempt,blocked.attempt);
        assert.equal(handoff.error,blocked.error);
        if (!direct) {
          assert.deepEqual(facts.updates,notes);
          assert.ok(facts.latest.length<=10);
          assert.ok(!JSON.stringify(facts).includes(blocked.worktree));
          assert.equal(options,undefined);
          assert.equal(schema.properties.reuse,undefined);
          return resume;
        }
        assert.equal(options.attempt,blocked.attempt);
        assert.equal(options.error,blocked.error);
        assert.equal(options.nodes.at(-1).summary,summary);
        return reuse(options);
      },
    });
    blocked=await f.wait('blocked');
    assert.match(blocked.error,/未取得进展/);
    assert.ok(!blocked.error.includes(summary));
    assert.equal(blocked.candidate,null);
    const [first,repeat]=history(blocked);
    assert.equal(first.error,null);
    assert.equal(blocked.previousAttempts[0].error,null);
    assert.equal(repeat.attempt,blocked.attempt);
    assert.equal(repeat.error,blocked.error);
    assert.deepEqual(f.calls.checks,[]);
    const expected=[...blocked.previousAttempts,{
      attempt:blocked.attempt,worktree:blocked.worktree,threadId:blocked.implementationThreadId,
      tests:[],error:blocked.error,endedAt:blocked.updatedAt,
    }];
    if (!direct) {
      const marker=join(f.workspace,dataMarker);
      await writeFile(marker,'{}');
      for (const note of notes) {
        assert.deepEqual(f.replan(note).previousAttempts,expected);
        const pending=await f.wait('blocked');
        assert.equal(pending.executionStop?.stage,'preflight');
        assert.match(pending.error,/数据仓/);
        assert.equal(pending.attempt,blocked.attempt);
        assert.deepEqual(pending.previousAttempts,expected);
      }
      assert.equal(f.calls.decisions.length,1);
      await rm(marker);
    }
    await f.retry();
    const delivered=await f.wait('delivered');
    assert.deepEqual(delivered.previousAttempts,expected);
    assert.equal(f.calls.decisions.length,2);
    assert.equal(f.calls.writes.length,direct ? 4 : 6);
    assert.deepEqual(f.calls.checks,tests);
    assert.deepEqual(f.calls.reviews,[delivered.worktree]);
  });
}

test('连续四轮在不同命令失败且省略复用时，第五轮仍从头实施',async t=>{
  const commands=[...tests,'node --check old.mjs','node --check helper.mjs'];
  let failed=0;
  const f=await fixture(t,{commands,
    async write(dir,prompt,calls,first) {
      const names=first ? ['server.mjs'] : ['extra.mjs','helper.mjs'];
      for (const name of names) await writeFile(join(dir,name),'// '+name);
      return done(names.join(', '));
    },
    check(command) {
      if (command===commands[failed]) {
        failed++;
        return {passed:false,output:'failed check'};
      }
    },
    decide:()=>resume,
  });
  const delivered=await f.wait('delivered');
  assert.deepEqual(history(delivered).map(run=>run.prefix.length),[0,0,0,0,0]);
  assert.deepEqual(f.calls.decisions.map(d=>d.recovery.remaining),[3,3,3,3]);
  assert.deepEqual(f.calls.checks,[...commands.flatMap((_,i)=>commands.slice(0,i+1)),...commands]);
  assert.equal(f.calls.writes.length,10);
  assert.deepEqual(f.calls.reviews,[delivered.worktree]);
});

test('补充要求使断点失效，同一审批从头实施和重启后仍拒绝第四次复用',async t=>{
  let pass=false;
  const f=await fixture(t,{
    check(command,dir,calls) {
      if (!pass) return {passed:false,output:'failure '+calls.checks.length};
    },
    decide:options=>!options || pass ? resume : reuse(options),
  });
  const exhausted=await f.wait('blocked');
  assert.match(exhausted.error,/复用上限/);
  assert.deepEqual(history(exhausted).map(run=>run.prefix.length),[0,2,2,2]);
  const decisions=f.calls.decisions.length;
  f.replan('补充要求');
  const denied=await f.wait('blocked');
  assert.equal(f.calls.decisions[decisions].recovery,undefined);
  const failed=history(denied).at(-1);
  assert.deepEqual(failed.prefix,[]);
  assert.equal(f.calls.writes.length,4);
  assert.match(denied.error,/复用上限/);
  assert.equal(denied.worktree,null);
  assert.equal(denied.implementationThreadId,null);
  assert.deepEqual(denied.failureTests,[]);
  const original=denied.previousAttempts.at(-1);
  assert.equal(original.attempt,failed.attempt);
  assert.ok(original.attempt<denied.attempt);
  assert.equal(original.threadId,f.calls.writeThreads.at(-1));
  assert.equal(original.worktree,f.calls.writes.at(-1));
  assert.deepEqual(original.tests,failed.tests);
  assert.equal(original.tests.at(-1).passed,false);
  await f.retry();
  const restarted=await f.wait('blocked');
  assert.match(restarted.error,/复用上限/);
  assert.equal(f.calls.decisions.at(-1).recovery.remaining,0);
  assert.equal(f.calls.writes.length,4);
  assert.deepEqual(restarted.previousAttempts.at(-2),original);
  const decision=restarted.previousAttempts.at(-1);
  assert.equal(decision.attempt,denied.attempt);
  assert.ok(denied.planThreadId);
  assert.equal(decision.threadId,denied.planThreadId);
  assert.equal(decision.worktree,null);
  assert.deepEqual(decision.tests,[]);
  pass=true;
  await f.retry();
  const delivered=await f.wait('delivered');
  assert.equal(delivered.delivery.approvals.length,1);
  assert.equal(f.calls.writes.length,6);
  assert.deepEqual(history(delivered).at(-1).prefix,[]);
});

test('拒绝已替换的中间 Git 树，补充说明和重试保留原轮阻塞证据',async t=>{
  const decisionError='本次决策失败';
  const noSessionError='决策会话未启动';
  const f=await fixture(t,{
    decisionThread:turn=>turn!==3,
    check(command,dir,calls) {if (calls.checks.length===1) return {passed:false};},
    async decide(options,calls,dir) {
      if (calls.decisions.length>1) {
        assert.equal(options,undefined);
        if (calls.decisions.length===2) throw new Error(decisionError);
        if (calls.decisions.length===3) throw new Error(noSessionError);
        return resume;
      }
      const ref='refs/multiagenter/recovery/'+options.nodes[0].key;
      await git(dir,['update-ref',ref,await git(dir,['rev-parse','HEAD^{tree}'])]);
      return reuse(options);
    },
  });
  const task=await f.wait('blocked');
  assert.match(task.error,/断点 Git 树/);
  assert.equal(task.candidate,null);
  assert.equal(f.calls.writes.length,2);
  assert.equal(f.calls.checks.length,1);
  assert.equal(f.calls.reviews.length,0);

  const notes=['核对输入','补充边界','补充边界'];
  const original=current=>current.previousAttempts.filter(item=>item.attempt===task.attempt);
  const preserved=[{attempt:task.attempt,worktree:task.worktree,threadId:task.implementationThreadId,
    tests:task.failureTests,error:task.error,endedAt:task.updatedAt}];
  for (const note of notes) assert.deepEqual(original(f.replan(note)),preserved);
  const decision=await f.wait('blocked');
  assert.equal(decision.attempt,task.attempt+1);
  assert.equal(decision.error,decisionError);
  assert.equal(decision.worktree,null);
  assert.equal(decision.implementationThreadId,null);
  assert.ok(decision.planThreadId);
  assert.notEqual(decision.planThreadId,task.planThreadId);
  assert.deepEqual(decision.failureTests,[]);
  assert.deepEqual(decision.lead.history.filter(h=>h.kind==='user').map(h=>[h.attempt,h.summary]),
    notes.map(note=>[task.attempt,note]));
  assert.deepEqual(original(decision),preserved);

  await f.retry();
  const noSession=await f.wait('blocked');
  assert.equal(noSession.attempt,decision.attempt+1);
  assert.equal(noSession.error,noSessionError);
  assert.equal(noSession.planThreadId,null);
  const archived={attempt:decision.attempt,worktree:null,threadId:decision.planThreadId,
    tests:[],error:decisionError,endedAt:decision.updatedAt};
  assert.deepEqual(noSession.previousAttempts,[...decision.previousAttempts,archived]);
  const expected=[...noSession.previousAttempts,{attempt:noSession.attempt,worktree:null,threadId:null,
    tests:[],error:noSessionError,endedAt:noSession.updatedAt}];
  for (const note of notes) assert.deepEqual(f.replan(note).previousAttempts,expected);
  const delivered=await f.wait('delivered');
  assert.deepEqual(original(delivered),preserved);
  assert.deepEqual(delivered.previousAttempts,expected);
  assert.notEqual(delivered.worktree,task.worktree);
  assert.equal(await git(task.worktree,['rev-parse','HEAD']),f.baseline);
  assert.deepEqual(f.calls.checks,[tests[0],...tests]);
});

for (const register of [true,false]) {
  test('自举复用新增源码的首段，'+(register?'后段补登记成功':'后段漏登记时在正式自测前拒绝'),async t=>{
    const f=await fixture(t,{bootstrap:true,steps:['新增模块','更新公开清单'],
      async write(dir,prompt,calls,first) {
        if (first) {
          await writeFile(join(dir,'extra.mjs'),'// new');
          return done('已新增模块');
        }
        assert.match(prompt,/已新增模块/);
        assert.equal(await git(dir,['diff','--cached','--name-status']),'A\textra.mjs');
        assert.deepEqual(JSON.parse(await readFile(join(dir,manifest),'utf8')),baseFiles);
        const original=calls.writes.length===2;
        if (original || register) await writeFile(join(dir,manifest),JSON.stringify([...baseFiles,'extra.mjs']));
        return {...done('核对登记'),needsLead:original};
      },
      decide(options) {
        assert.deepEqual(options.nodes.map(n=>n.state),['done','draft']);
        assert.equal(options.error,null);
        return reuse(options,1);
      },
    });
    const task=await f.wait(register?'delivered':'blocked');
    const [original,restored]=history(task);
    assert.equal(task.previousAttempts[0].error,null);
    assert.equal(original.error,null);
    assert.deepEqual(restored.prefix,[original.nodes[0].key]);
    assert.equal(f.calls.writes.length,3);
    assert.notEqual(f.calls.writes[0],f.calls.writes[2]);
    assert.deepEqual(f.calls.checks,register?tests:[]);
    assert.deepEqual(f.calls.reviews,register?[task.worktree]:[]);
    if (register) {
      assert.equal(await git(task.worktree,['show','HEAD:extra.mjs']),'// new');
      assert.deepEqual(JSON.parse(await git(task.worktree,['show','HEAD:'+manifest])),[...baseFiles,'extra.mjs']);
    } else {
      assert.match(task.error,/与公开清单/);
      assert.equal(restored.error,task.error);
      assert.equal(task.candidate,null);
    }
  });
}

test('自举中间树清单格式无效时不保存、不启动后段或正式验证',async t=>{
  const f=await fixture(t,{bootstrap:true,async write(dir) {
    await writeFile(join(dir,manifest),JSON.stringify([...baseFiles,manifest]));
    return done('完成');
  }});
  const task=await f.wait('blocked');
  assert.match(task.error,/公开清单无效/);
  assert.equal(history(task)[0].nodes.length,0);
  assert.equal(f.calls.writes.length,1);
  assert.equal(f.calls.checks.length,0);
  assert.equal(task.candidate,null);
});

test('验证时改变文件仍阻断候选，保留已执行的命令及复核证据',async t=>{
  const f=await fixture(t,{
    async check(command,dir,calls) {
      if (calls.checks.length===1) return {passed:false};
      await writeFile(join(dir,'extra.mjs'),'// unexpected');
    },
    decide:options=>reuse(options),
  });
  const task=await f.wait('blocked');
  assert.match(task.error,/改变了候选文件/);
  assert.equal(task.candidate,null);
  assert.equal(await git(task.worktree,['rev-parse','HEAD']),f.baseline);
  assert.deepEqual(task.failureTests.map(v=>v.command),tests);
  assert.deepEqual(history(task).at(-1).tests,task.failureTests);
  assert.equal(history(task).at(-1).review.summary,'通过');
});
