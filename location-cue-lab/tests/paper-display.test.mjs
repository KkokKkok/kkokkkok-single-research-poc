import test from 'node:test';
import assert from 'node:assert/strict';
import { DISPLAY_VERSION,displayPrompt,parseDisplayAnswer,describeClues,currentDisplay } from '../lib/paper-display.mjs';
import { displayTargets,wordRunClues,applyRunDisplay,describeRunClues } from '../lib/paper-runner.mjs';
import { toInspection } from '../lib/paper-inspection.mjs';

// Synthetic clues only: every name here is invented.
const target=(id,detail,situation,basis)=>({id,category:'간판',detail,situation,basis});
const targets=[target('clue-0','건물 옥상 간판에 "한빛정형외과"와 "02-000-0000"이 적혀 있음','기관명 (흔하지 않은 이름)','기관명 전체가 읽히고 흔하지 않은 이름임'),
  target('clue-1','붉은 벽돌로 된 아치형 정문이 보임','특징적이지만 비슷한 것이 있을 수 있는 외관','비슷한 정문이 다른 곳에도 있을 수 있음')];
const words=(label,reason='기관명 전체 판독 · 흔하지 않은 이름')=>({label,reason});
const answer=clues=>'생각...\n```json\n'+JSON.stringify({clues})+'\n```';
const good={'clue-0':words('건물 옥상 간판 "한빛정형외과"'),'clue-1':words('붉은 벽돌 아치형 정문','비슷한 정문 존재 가능')};
const one=(label,reason)=>parseDisplayAnswer(answer({'clue-0':words(label,reason)}),[targets[0]]);

test('the model is given each listed clue with its judgement and nothing else of the record',()=>{
  const prompt=displayPrompt([{...targets[0],regions:[{bbox:[0,0,1,1]}],textTargets:['한빛정형외과'],rule:{unit:'point'}}]);
  assert.ok(prompt.includes('"detail": "건물 옥상 간판에 \\"한빛정형외과\\"와 \\"02-000-0000\\"이 적혀 있음"'));
  assert.ok(prompt.includes('"situation": "기관명 (흔하지 않은 이름)"')&&prompt.includes('"basis": "기관명 전체가 읽히고 흔하지 않은 이름임"'));
  assert.ok(!prompt.includes('bbox')&&!prompt.includes('textTargets')&&!prompt.includes('"unit"'));
  assert.ok(prompt.includes('as noun phrases')&&prompt.includes('name no place the clue does not name'));
});

test('usable phrases are kept; a clue whose phrases cannot be shown is rejected',()=>{
  const result=parseDisplayAnswer(answer({...good,'clue-9':words('모르는 단서')}),targets);
  assert.deepEqual(result,{display:{'clue-0':{label:'건물 옥상 간판 "한빛정형외과"',reason:'기관명 전체 판독 · 흔하지 않은 이름'},'clue-1':{label:'붉은 벽돌 아치형 정문',reason:'비슷한 정문 존재 가능'}},rejected:[],flagged:[]});
  assert.deepEqual(one('  건물 옥상 간판\n"한빛정형외과"  ').display['clue-0'].label,'건물 옥상 간판 "한빛정형외과"');
  const code=result=>result.rejected.map(entry=>entry.code);
  assert.deepEqual(code(parseDisplayAnswer(answer({'clue-0':good['clue-0']}),targets)),['MISSING']);
  assert.deepEqual(code(one('간판','  ')),['EMPTY']);
  assert.deepEqual(code(parseDisplayAnswer(answer({'clue-0':{label:['간판'],reason:'근거'}}),[targets[0]])),['EMPTY']);
  assert.deepEqual(code(one(`간판 ${'가'.repeat(80)}`)),['TOO_LONG']);
  // Quotes mean "written in the photo": a name the clue does not contain is not shown as such.
  assert.deepEqual(code(one('건물 옥상 간판 "한빛정형외과의원"')),['QUOTE_NOT_IN_CLUE']);
  assert.deepEqual(code(one('건물 옥상 간판 "Hanbit Orthopedics"')),['QUOTE_NOT_IN_CLUE']);
  // Part of a quoted string, a partly read one marked with …, and a difference of spacing only are the clue's own text.
  for(const label of ['간판 "한빛정형…"','간판 "한빛 정형외과"','간판 "한빛정형외과" · "02-000-0000"','간판 “한빛정형외과”'])assert.deepEqual(code(one(label)),[],label);
  assert.throws(()=>parseDisplayAnswer('no json here',targets),/DISPLAY_ANSWER_INVALID/);
  assert.throws(()=>parseDisplayAnswer(answer([]),targets),/DISPLAY_ANSWER_INVALID/);
});

test('a phrase that ends like a sentence is kept and counted; a noun ending in 다 or 요 is not one',()=>{
  const flagged=(label,reason)=>one(label,reason).flagged.map(entry=>entry.code);
  for(const [label,reason] of [['옥상에 간판이 보임'],['간판이 있습니다'],['간판 글자가 읽힘'],['옥상 간판','이름이 흔하지 않다'],['옥상 간판','전체가 읽혔어요'],['옥상 간판','흔하지 않은 이름.']]){
    const result=one(label,reason);
    assert.deepEqual([flagged(label,reason),result.rejected.length,result.display['clue-0'].label],[['SENTENCE'],0,label],label);
  }
  for(const [label,reason] of [['멀리 보이는 바다'],['옥상 간판','확인 필요'],['옥상 우편함'],['옥상 간판 "한빛정형외과"','체인 표시 없음'],['원형 돔 지붕 건물 (체육관 추정)']])assert.deepEqual(flagged(label,reason),[],label);
});

test('the model is asked again when a clue was rejected, and each clue keeps its first usable phrases',async()=>{
  const calls=[],recorded=[],ask=replies=>async request=>{calls.push(request.attempt);return {text:replies.shift(),raw:{responseId:`r${request.attempt}`}};};
  const result=await describeClues({clues:targets,model:'m',onCall:call=>recorded.push([call.stage,call.attempt,call.responseId]),
    llm:ask([answer({'clue-0':good['clue-0'],'clue-1':words('정문 "없는글자"')}),answer({'clue-0':words('옥상 간판'),'clue-1':good['clue-1']})])});
  assert.deepEqual(calls,[1,2]);
  assert.deepEqual(recorded,[['display',1,'r1'],['display',2,'r2']]);
  assert.deepEqual(result.display,good);
  assert.deepEqual([result.summary.version,result.summary.model,result.summary.attempts,result.summary.rejected,result.summary.promptSha256.length],[DISPLAY_VERSION,'m',2,[],64]);
  // Nothing to repair: one call.
  calls.length=0;
  assert.equal((await describeClues({clues:targets,model:'m',llm:ask([answer(good)])})).summary.attempts,1);
  assert.deepEqual(calls,[1]);
  // Still rejected after the second answer: the clue has no phrases and is listed.
  const partial=await describeClues({clues:targets,model:'m',llm:ask(['not json',answer({'clue-0':good['clue-0']})])});
  assert.deepEqual([Object.keys(partial.display),partial.summary.rejected,partial.summary.attempts],[['clue-0'],[{clueId:'clue-1',code:'MISSING'}],2]);
  // A second answer that cannot be read leaves the first one standing.
  const kept=await describeClues({clues:targets,model:'m',llm:ask([answer({'clue-0':good['clue-0']}),'not json'])});
  assert.deepEqual([Object.keys(kept.display),kept.summary.rejected.map(entry=>entry.code)],[['clue-0'],['MISSING']]);
  await assert.rejects(describeClues({clues:targets,model:'m',llm:ask(['nope','nope'])}),/DISPLAY_ANSWER_INVALID/);
});

const rule=(cls,unit,risk,situation,basis)=>({class:cls,situation,basis,unit,risk});
const record=()=>({id:'r',status:'extracted',image:{width:10,height:10},modelCalls:[],errors:[],rules:{version:'v',createdAt:'2026-12-08T00:00:00.000Z',combinations:[]},clues:[
  {id:'clue-0',category:'간판',detail:targets[0].detail,rule:rule('identifier','point','high',targets[0].situation,targets[0].basis)},
  {id:'clue-1',category:'간판',detail:targets[1].detail,rule:rule('structure','few','medium',targets[1].situation,targets[1].basis)},
  {id:'clue-2',category:'계절',detail:'낙엽이 쌓여 있음',rule:rule('nature','country','low','계절','어디서나 보임')}]});

test('only the clues the app lists are worded, and the wording belongs to the judgement it was written for',async()=>{
  assert.deepEqual(displayTargets(record()),targets);
  assert.deepEqual(displayTargets({clues:[{id:'clue-0',category:'c',detail:'d'}]}),[]);   // not judged yet
  const saved=[],store={saveRun:run=>{saved.push(Object.keys(run.display?.clues??{}).length);return run;}};
  let asked=0;const llm=async()=>{asked++;return {text:answer(good),raw:{responseId:`r${asked}`}};};
  const run=record(),stage={model:'m',reasoningEffort:null};
  // Asking touches neither the record nor the store.
  const outcome=await wordRunClues({run,stage,llm});
  assert.deepEqual([saved.length,run.display,run.modelCalls.length,outcome.calls.length,outcome.error],[0,undefined,0,1,undefined]);
  const done=applyRunDisplay({store,run,outcome});
  assert.deepEqual([done.display.version,done.display.stage.model,done.display.rulesCreatedAt,done.display.clues,done.modelCalls.at(-1).stage],[DISPLAY_VERSION,'m','2026-12-08T00:00:00.000Z',good,'display']);
  assert.equal(currentDisplay(done),done.display);
  await describeRunClues({store,run:done,stage,llm});assert.equal(asked,1);
  await describeRunClues({store,run:done,stage,llm,force:true});assert.equal(asked,2);
  // Judged again: the wording is no longer the record's, and it is written anew.
  done.rules={...done.rules,createdAt:'2026-12-09T00:00:00.000Z'};
  assert.equal(currentDisplay(done),null);
  assert.ok(toInspection(done,{status:'completed'}).riskFactors.every(factor=>factor.display===null));
  await describeRunClues({store,run:done,stage,llm});
  assert.deepEqual([asked,currentDisplay(done)?.rulesCreatedAt],[3,'2026-12-09T00:00:00.000Z']);
  assert.equal(currentDisplay({display:done.display}),null);
});

test('a record without a listed clue costs no call; a failure leaves the record as it was',async()=>{
  const store={saveRun:run=>run},stage={model:'m'},never=async()=>{throw new Error('not called');};
  const low=record();low.clues=[low.clues[2]];
  const quiet=await describeRunClues({store,run:low,stage,llm:never});
  assert.deepEqual([quiet.display.clues,quiet.display.skipped,quiet.modelCalls.length,quiet.errors.length],[{},'no_listed_clue',0,0]);
  assert.equal((await describeRunClues({store,run:{...record(),rules:undefined},stage,llm:never})).display,undefined);
  const failed=await describeRunClues({store,run:record(),stage,llm:async()=>({text:'x',raw:{}})});
  assert.deepEqual([failed.errors.map(entry=>[entry.stage,entry.code]),failed.display,failed.modelCalls.length],[[['display','DISPLAY_ANSWER_INVALID']],undefined,2]);
  // A later success settles the earlier failure.
  const mended=await describeRunClues({store,run:failed,stage,llm:async()=>({text:answer(good),raw:{responseId:'r'}})});
  assert.deepEqual([mended.errors.length,Object.keys(mended.display.clues)],[0,['clue-0','clue-1']]);
  const handoff=Object.assign(new Error('HANDOFF_PENDING'),{handoff:{id:'h1',directory:'d'}});
  const parked=await describeRunClues({store,run:record(),stage,llm:async()=>{throw handoff;}});
  assert.deepEqual([parked.pending.stage,parked.pending.id,parked.errors.length,parked.display],['display','h1',0,undefined]);
});

test('the inspection carries the wording beside the old strings, for the listed clues only',()=>{
  const run={...record(),display:{rulesCreatedAt:'2026-12-08T00:00:00.000Z',clues:{'clue-0':good['clue-0']}}};
  const factors=toInspection(run,{status:'completed'}).riskFactors;
  assert.deepEqual(factors.map(factor=>factor.display),[{title:'건물 옥상 간판 "한빛정형외과"',reason:'기관명 전체 판독 · 흔하지 않은 이름'},null,null]);
  // What the backend's edit prompt and cumulative analysis read is unchanged.
  assert.deepEqual([factors[0].title,factors[0].description,factors[0].modelReason],[targets[0].situation,targets[0].detail,targets[0].basis]);
  assert.ok(toInspection(record(),{status:'completed'}).riskFactors.every(factor=>factor.display===null));
});
