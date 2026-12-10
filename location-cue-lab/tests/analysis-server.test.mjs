import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readdirSync,readFileSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sharp } from '../lib/config.mjs';
import { createAnalysisApp } from '../analysis-server.mjs';
import { parseFeatures } from '../lib/adapters.mjs';
import { paperStages,regionStage,ruleStage } from '../lib/paper-llm.mjs';

const fence='```',KEY='test-key';
const stages=()=>{const env={OPENAI_MODEL:'fixture-model'};return {paper:paperStages(env),rules:ruleStage(env),regions:regionStage(env)};};
const photo=(background='#e4dccd')=>sharp({create:{width:160,height:120,channels:3,background}}).jpeg().toBuffer();
// Answers by step, told apart by the prompt. `fail` names a step whose answer is unusable.
function fakeLlm({fail=null}={}){
  const calls=[];
  const llm=async({text,imageBytes})=>{
    const step=text.includes('You judge how far each clue narrows')?'rules':text.includes('search phrases for an object detector')?'targets':text.includes('pieces of text that were read in this photo')?'hints':text.includes('clues that were written about this photo')?'point':text.includes('one card per clue')?'display':'detector';
    calls.push(step);
    assert.equal(Boolean(imageBytes),['detector','hints','point'].includes(step));
    const answer=step===fail?'no answer':{
      detector:`List:\n${fence}python\ncandidate_categories = [\n"Signage"\n]\n${fence}\n\nThink: a sign and a gate.\n\nJson:\n${fence}json\n{"Signage": "Sign reads \\"CAFE ONE\\"", "Gate": "A red gate"}\n${fence}\n`,
      rules:`${fence}json\n${JSON.stringify({clues:{'clue-0':{class:'identifier',situation:'흔한 이름의 상호',basis:'같은 이름이 많을 수 있음',unit:'few'},'clue-1':{class:'structure',situation:'특징적인 문',basis:'비슷한 문이 있을 수 있음',unit:'few'}},combinations:[{type:'A1',clueIds:['clue-0','clue-1'],unit:'point',reason:'상호와 문이 함께 보임'}]})}\n${fence}`,
      targets:`${fence}json\n{"clue-0": ["sign"], "clue-1": ["red gate"]}\n${fence}`,
      hints:`${fence}json\n{}\n${fence}`,point:`${fence}json\n{}\n${fence}`,
      display:`${fence}json\n${JSON.stringify({clues:{'clue-0':{label:'간판 "CAFE ONE"',reason:'같은 이름 다수 가능'},'clue-1':{label:'붉은 문',reason:'비슷한 문 존재 가능'}}})}\n${fence}`,
    }[step];
    return {text:answer,raw:{responseId:`r-${calls.length}`,usage:null}};
  };
  llm.calls=calls;return llm;
}
const tools={
  ocr:async()=>({engine:'PaddleOCR',version:'fixture',coordinateSpace:'analysis-normalized',lines:[{id:'ocr-0',text:'CAFE ONE',score:0.9,polygon:[[0.1,0.2],[0.3,0.2],[0.3,0.25],[0.1,0.25]]}]}),
  detect:async(bytes,queries)=>({engine:'Grounding DINO',model:'fixture',revision:'r',requests:queries.map(query=>({cueId:query.cueId,query:query.query,detections:[{id:`${query.cueId}-0`,bbox:[0.5,0.5,0.8,0.9],score:0.7,label:query.query}]}))}),
  segment:async(bytes,boxes)=>({engine:'SAM',model:'fixture',revision:'r',masks:boxes.map(box=>({id:box.id,score:0.9,size:[2,4],counts:[1,2,5]}))}),
};
async function withApp(options,body){
  const directory=mkdtempSync(resolve(tmpdir(),'analysis-server-test-'));
  const app=createAnalysisApp({directory,apiKey:KEY,stages,tools,requireConfiguration:false,masks:true,evidence:false,display:false,allowedHosts:[],...options});
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  const base=`http://127.0.0.1:${app.server.address().port}`;
  const send=(bytes,key,headers={},fields={})=>{const form=new FormData();form.append('photo',new Blob([bytes],{type:'image/jpeg'}),'photo.jpg');form.append('locationRole','capture');
    for(const [name,value] of Object.entries(fields))form.append(name,value);
    return fetch(`${base}/api/inspections`,{method:'POST',headers:{'X-Analysis-Api-Key':KEY,'Idempotency-Key':key,'X-Analysis-Consent':'true',...headers},body:form});};
  const read=id=>fetch(`${base}/api/inspections/${id}`,{headers:{'X-Analysis-Api-Key':KEY}});
  const settled=async id=>{for(let i=0;i<200;i++){const value=await (await read(id)).json();if(['completed','failed'].includes(value.status))return value;await new Promise(done=>setTimeout(done,20));}throw new Error('not settled');};
  try{await body({app,base,send,read,settled,directory});}finally{await app.close();rmSync(directory,{recursive:true,force:true});}
}

test('a photo sent the way the backend sends it comes back as a completed inspection',async()=>{
  const llm=fakeLlm();
  await withApp({llm},async({send,read,settled,base})=>{
    const key=randomUUID(),bytes=await photo();
    const accepted=await send(bytes,key);
    assert.equal(accepted.status,202);
    const first=await accepted.json();
    assert.equal(first.inspectionId,key);
    assert.ok(['queued','processing','completed'].includes(first.status));
    const done=await settled(key);
    assert.equal(done.status,'completed');
    assert.equal(done.inspectionId,key);
    assert.deepEqual(done.riskSummary,{score:null,level:'high'});   // a grade, no number
    assert.deepEqual(done.pipelineStages,{visualObservation:'completed',ocr:'completed',objectDetection:'completed'});
    assert.deepEqual(done.riskFactors.map(factor=>[factor.id,factor.type,factor.modelRisk,factor.bbox,factor.coordinateSpace]),
      [['clue-0','text','medium',[0.1,0.2,0.3,0.25],'analysis-normalized'],['clue-1','building','medium',[0.5,0.5,0.8,0.9],'analysis-normalized']]);
    assert.equal(done.riskFactors[0].title,'흔한 이름의 상호');
    assert.equal(done.riskFactors[0].regions[0].polygon.length,4);
    assert.deepEqual(done.riskFactors[1].regions[0].mask,{size:[2,4],counts:[1,2,5],score:0.9});
    assert.deepEqual(done.combinations.map(combo=>[combo.clueIds,combo.risk]),[[['clue-0','clue-1'],'high']]);
    // Nothing of the model's raw answers, the photo's hash or the settings leaves the server.
    assert.deepEqual(Object.keys(done).sort(),['combinations','error','image','inspectionId','mock','model','pipelineStages','pipelineVersion','progress','riskFactors','riskSummary','status','visualObservations']);
    assert.deepEqual(llm.calls,['detector','rules','targets']);
    // The same key and photo give the same inspection without another analysis; another photo is refused.
    const again=await send(bytes,key);
    assert.equal(again.status,202);
    assert.equal((await again.json()).status,'completed');
    assert.equal((await send(await photo('#102030'),key)).status,409);
    assert.equal(llm.calls.length,3);
    assert.equal((await fetch(`${base}/api/health`)).status,200);
  });
});

test('requests the backend would not send are refused',async()=>{
  await withApp({llm:fakeLlm()},async({send,read,base})=>{
    const bytes=await photo(),key=randomUUID();
    assert.equal((await send(bytes,key,{'X-Analysis-Api-Key':'wrong'})).status,401);
    assert.equal((await send(bytes,key,{'X-Analysis-Consent':'false'})).status,400);
    assert.equal((await send(bytes,'not-a-uuid')).status,400);
    assert.equal((await send(Buffer.from('not an image'),key)).status,415);
    assert.equal((await send(bytes,key,{Origin:'http://example.com'})).status,403);
    assert.equal((await read(randomUUID())).status,404);
    assert.equal((await read('nope')).status,400);
    assert.equal((await fetch(`${base}/api/inspections/${randomUUID()}`)).status,401);
    assert.equal((await fetch(`${base}/api/inspections`,{method:'POST',headers:{'X-Analysis-Api-Key':KEY,'Idempotency-Key':key,'X-Analysis-Consent':'true','Content-Type':'application/json'},body:'{}'})).status,415);
  });
  await withApp({llm:fakeLlm(),apiKey:''},async({send})=>{assert.equal((await send(await photo(),randomUUID())).status,503);});
});

test('a failed step ends the inspection as failed or as completed without boxes, and a deleted one is gone',async()=>{
  await withApp({llm:fakeLlm({fail:'detector'})},async({send,settled})=>{
    const key=randomUUID();await send(await photo(),key);
    const failed=await settled(key);
    assert.equal(failed.status,'failed');
    assert.ok(failed.error.message);
    assert.deepEqual(failed.riskFactors,[]);
  });
  // No region targets: the clues and their risks are still shown, without boxes, and the result is marked partial.
  await withApp({llm:fakeLlm({fail:'targets'})},async({send,read,settled,base,app})=>{
    const key=randomUUID();await send(await photo(),key);
    const done=await settled(key);
    assert.equal(done.status,'completed');
    assert.deepEqual(done.riskFactors.map(factor=>[factor.modelRisk,factor.bbox]),[['medium',null],['medium',null]]);
    assert.equal(done.pipelineStages.ocr,'failed');
    const removed=await fetch(`${base}/api/inspections/${key}`,{method:'DELETE',headers:{'X-Analysis-Api-Key':KEY}});
    assert.equal(removed.status,204);
    assert.equal((await read(key)).status,404);
    assert.equal(app.store.listRuns().length,0);
    assert.equal((await fetch(`${base}/api/inspections/${key}`,{method:'DELETE',headers:{'X-Analysis-Api-Key':KEY}})).status,204);
  });
});

test('a record a restart interrupted is taken up again when the server starts',async()=>{
  const directory=mkdtempSync(resolve(tmpdir(),'analysis-server-test-'));
  try{
    // The first server never gets an answer; it is closed with the record still queued.
    let release;const stuck=new Promise(done=>{release=done;});
    const first=createAnalysisApp({directory,apiKey:KEY,stages,tools,requireConfiguration:false,llm:async()=>{await stuck;throw new Error('STOPPED');}});
    await new Promise(done=>first.server.listen(0,'127.0.0.1',done));
    const key=randomUUID(),form=new FormData();form.append('photo',new Blob([await photo()],{type:'image/jpeg'}),'photo.jpg');
    await fetch(`http://127.0.0.1:${first.server.address().port}/api/inspections`,{method:'POST',headers:{'X-Analysis-Api-Key':KEY,'Idempotency-Key':key,'X-Analysis-Consent':'true'},body:form});
    const run=first.store.getRun(key);
    release();await first.close();
    // Put back as the interrupted server left it.
    run.status='queued';run.errors=[];run.service={...run.service,state:'processing'};first.store.saveRun(run);
    const llm=fakeLlm(),second=createAnalysisApp({directory,apiKey:KEY,stages,tools,requireConfiguration:false,llm});
    await new Promise(done=>second.server.listen(0,'127.0.0.1',done));
    try{
      let value;
      for(let i=0;i<200;i++){value=second.store.getRun(key);if(value.service.state==='completed')break;await new Promise(done=>setTimeout(done,20));}
      assert.equal(value.service.state,'completed');
      assert.equal(value.clues.length,2);
    }finally{await second.close();}
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('the log says where each step spent its time and how long the whole analysis took',async()=>{
  const entries=[];
  await withApp({llm:fakeLlm(),log:entry=>entries.push(entry)},async({send,settled})=>{
    const key=randomUUID();
    await send(await photo(),key);
    await settled(key);
    for(let i=0;i<100&&!entries.some(entry=>entry.state);i++)await new Promise(done=>setTimeout(done,10));
    const step=name=>entries.find(entry=>entry.step===name);
    assert.deepEqual(Object.keys(step('extraction').parts),['model']);
    assert.equal(step('extraction').parts.model.calls,1);
    // Region linking asks the model for detector phrases, reads the text and runs the detector.
    assert.deepEqual([step('regions').parts.model.calls,step('regions').parts.ocr.calls,step('regions').parts.detect.calls],[1,1,1]);
    assert.equal(step('masks').parts.segment.calls,1);
    for(const entry of entries.filter(entry=>entry.step))assert.ok(Object.values(entry.parts??{}).every(part=>part.seconds>=0));
    const last=entries.find(entry=>entry.state);
    assert.equal(last.state,'completed');
    assert.ok(last.totalSeconds>=0&&last.waitedSeconds>=0);
    // Which source each clue's box has: the quoted sign was read by OCR, the gate boxed by the detector.
    assert.deepEqual(last.boxes,{paddleocr:1,grounding_dino:1});
    // Times and counts only: nothing of the photo or the model's answers is logged.
    assert.deepEqual(Object.keys(last).sort(),['boxes','clues','errors','inspectionId','state','totalSeconds','waitedSeconds']);
  });
});

test('a cancelled inspection stops: the running tool is ended, nothing more is called, and one still waiting never starts',async()=>{
  let release,stopped=0;const started=new Promise(done=>{release=done;});
  // OCR that never ends until the service ends it, the way a killed process rejects.
  let end;const slow={...tools,ocr:()=>new Promise((_,reject)=>{end=()=>reject(Object.assign(new Error('OCR_FAILED'),{detail:{reason:'stopped'}}));release();}),stop:()=>{stopped++;end?.();}};
  const llm=fakeLlm(),entries=[];
  await withApp({llm,tools:slow,log:entry=>entries.push(entry)},async({send,settled,base})=>{
    const cancel=id=>fetch(`${base}/api/inspections/${id}/cancel`,{method:'POST',headers:{'X-Analysis-Api-Key':KEY}});
    const first=randomUUID(),second=randomUUID();
    await send(await photo(),first);await send(await photo('#102030'),second);
    await started;
    // The one waiting its turn is taken out of the queue.
    const waitingAnswer=await cancel(second);
    assert.equal(waitingAnswer.status,200);
    assert.equal((await waitingAnswer.json()).status,'failed');
    assert.equal((await cancel(first)).status,200);
    const done=await settled(first);
    assert.equal(done.status,'failed');
    assert.equal(stopped,1);
    assert.deepEqual(llm.calls,['detector','rules','targets']);
    for(let i=0;i<100&&entries.filter(entry=>entry.state).length<2;i++)await new Promise(done=>setTimeout(done,10));
    // The step whose OCR was ended records that too, before the cancellation.
    assert.deepEqual(entries.filter(entry=>entry.state).map(entry=>entry.errors),[['service:CANCELLED'],['regions:OCR_FAILED','service:CANCELLED']]);
    // Cancelling again, or one that never existed, changes nothing.
    assert.equal((await cancel(first)).status,200);
    assert.equal((await cancel(randomUUID())).status,404);
    assert.equal((await fetch(`${base}/api/inspections/${first}/cancel`,{headers:{'X-Analysis-Api-Key':KEY}})).status,405);
  });
});

test('the card wording is asked for beside the region steps and is in the completed inspection',async()=>{
  const llm=fakeLlm(),entries=[];
  await withApp({llm,display:true,log:entry=>entries.push(entry)},async({send,settled,app})=>{
    const key=randomUUID();await send(await photo(),key);
    const done=await settled(key);
    assert.equal(done.status,'completed');
    // Asked right after the judgement, before the region step's own model call; no photo is sent with it.
    assert.deepEqual(llm.calls,['detector','rules','display','targets']);
    assert.deepEqual(done.riskFactors.map(factor=>factor.display),[{title:'간판 "CAFE ONE"',reason:'같은 이름 다수 가능'},{title:'붉은 문',reason:'비슷한 문 존재 가능'}]);
    // The strings the backend reads for edits and the cumulative analysis are the ones from before.
    assert.deepEqual([done.riskFactors[0].title,done.riskFactors[0].description,done.riskFactors[0].modelReason],['흔한 이름의 상호','Sign reads "CAFE ONE"','같은 이름이 많을 수 있음']);
    const run=app.store.getRun(key);
    assert.deepEqual([typeof run.service.seconds.display,typeof run.service.seconds.displayAlongside,run.display.rulesCreatedAt],['number','number',run.rules.createdAt]);
    assert.deepEqual(run.modelCalls.map(call=>call.stage).filter(stage=>stage==='display'),['display']);
    for(let i=0;i<100&&!entries.some(entry=>entry.state);i++)await new Promise(done=>setTimeout(done,10));
    // The call is in no step's parts: the region step still counts one model call of its own.
    assert.equal(entries.find(entry=>entry.step==='regions').parts.model.calls,1);
    assert.equal(entries.find(entry=>entry.step==='display').parts,undefined);
    assert.deepEqual(entries.find(entry=>entry.state).errors,[]);
  });
  // An answer that cannot be used: the inspection completes with the old wording, and the log says so.
  const failing=fakeLlm({fail:'display'}),failures=[];
  await withApp({llm:failing,display:true,log:entry=>failures.push(entry)},async({send,settled})=>{
    const key=randomUUID();await send(await photo(),key);
    const done=await settled(key);
    assert.equal(done.status,'completed');
    assert.deepEqual(done.riskFactors.map(factor=>[factor.display,factor.modelRisk,factor.bbox!==null]),[[null,'medium',true],[null,'medium',true]]);
    assert.deepEqual(done.pipelineStages,{visualObservation:'completed',ocr:'completed',objectDetection:'completed'});
    for(let i=0;i<100&&!failures.some(entry=>entry.state);i++)await new Promise(done=>setTimeout(done,10));
    assert.deepEqual(failures.find(entry=>entry.state).errors,['display:DISPLAY_ANSWER_INVALID']);
    assert.deepEqual(failing.calls.filter(step=>step==='display').length,2);
  });
});

test('evidence is added after the inspection is completed, and a record deleted meanwhile stays deleted',async()=>{
  const evidenceAnswer=JSON.stringify({evidence:[{subject:'shop_sign',aspect:'text',text:'CAFE ONE',textComplete:true,clueIds:['clue-0']},{subject:'gate',aspect:'appearance',color:['red'],material:[],clueIds:['clue-1']}],skipped:[]});
  // The evidence call waits until the test lets it answer.
  const gated=()=>{const base=fakeLlm();let release;const open=new Promise(done=>{release=done;});let asked=0;
    const llm=async request=>{if(!request.text.includes('Rewrite them as evidence records'))return base(request);asked++;assert.equal(request.imageBytes??null,null);await open;return {text:evidenceAnswer,raw:{responseId:'r-evidence',usage:null}};};
    return {llm,release,asked:()=>asked};};
  const until=async check=>{for(let i=0;i<200;i++){if(check())return;await new Promise(done=>setTimeout(done,20));}throw new Error('did not happen');};
  const first=gated();
  await withApp({llm:first.llm,evidence:true},async({send,settled,app})=>{
    const key=randomUUID();await send(await photo(),key);
    // Completed while the evidence call is still unanswered.
    assert.equal((await settled(key)).status,'completed');
    await until(()=>first.asked()===1);
    assert.equal(app.store.getRun(key).evidence,undefined);
    first.release();
    await until(()=>app.store.getRun(key).evidence);
    const run=app.store.getRun(key);
    assert.deepEqual(run.evidence.map(item=>[item.key,item.clueIds]),[['text|CAFEONE',['clue-0']],[run.evidence[1].key,['clue-1']]]);
    assert.equal(run.service.state,'completed');
    assert.equal(typeof run.service.seconds.evidence,'number');
  });
  const second=gated();
  await withApp({llm:second.llm,evidence:true},async({send,settled,base,app})=>{
    const key=randomUUID();await send(await photo(),key);
    await settled(key);await until(()=>second.asked()===1);
    assert.equal((await fetch(`${base}/api/inspections/${key}`,{method:'DELETE',headers:{'X-Analysis-Api-Key':KEY}})).status,204);
    second.release();
    await new Promise(done=>setTimeout(done,100));
    assert.equal(app.store.listRuns().length,0);
  });
});

// Synthetic position and a synthetic map: the sign's name is 400 m from where the photo was taken.
test('a name the map shows near the photo is high in the inspection, and the position is kept nowhere',async()=>{
  const entries=[],asked=[];
  const search=async query=>{asked.push(query);return query==='CAFE ONE'?{status:'resolved',total:1,places:[{title:'x',category:'',latitude:10.0036,longitude:20}]}:{status:'no_result',total:0,places:[]};};
  await withApp({llm:fakeLlm(),display:true,names:{search,radiusM:1000},log:entry=>entries.push(entry)},async({send,settled,directory})=>{
    const key=randomUUID(),done=await (async()=>{assert.equal((await send(await photo(),key,{}, {latitude:'10.0000000',longitude:'20.0000000'})).status,202);return settled(key);})();
    assert.deepEqual(asked,['CAFE ONE']);
    const sign=done.riskFactors.find(factor=>factor.id==='clue-0'),gate=done.riskFactors.find(factor=>factor.id==='clue-1');
    assert.equal(sign.modelRisk,'high');assert.deepEqual(sign.raised,{from:'medium',by:'name_search'});assert.equal(sign.unit,'few');
    assert.match(sign.description,/지도에서 이 이름을 찾으면/);assert.match(sign.display.reason,/지도에서 이 이름을 찾으면/);
    assert.equal(gate.modelRisk,'medium');assert.equal(gate.raised,undefined);
    for(let i=0;i<100&&!entries.some(entry=>entry.state);i++)await new Promise(done=>setTimeout(done,10));
    const step=entries.find(entry=>entry.step==='names');
    assert.deepEqual(step.names,{status:'done',tried:1,found:1,searches:1});assert.equal(step.parts.search.calls,1);
    // Neither the record nor the log holds the position.
    const files=readdirSync(directory,{recursive:true}).filter(name=>String(name).endsWith('.json')).map(name=>readFileSync(resolve(directory,String(name)),'utf8'));
    assert.ok(files.length>0);
    for(const text of [...files,JSON.stringify(entries),JSON.stringify(done)])assert.ok(!/10\.00|20\.00|latitude|longitude/.test(text));
  });
});

test('without a position the name keeps the sheet reading, and a position that cannot be one is refused',async()=>{
  const asked=[],search=async query=>{asked.push(query);return {status:'no_result',total:0,places:[]};};
  await withApp({llm:fakeLlm(),names:{search,radiusM:1000}},async({send,settled,app})=>{
    const key=randomUUID();
    await send(await photo(),key);
    const done=await settled(key);
    assert.equal(done.riskFactors.find(factor=>factor.id==='clue-0').modelRisk,'medium');
    assert.deepEqual(asked,[]);assert.equal(app.store.getRun(key).nameSearch.status,'no_position');
    for(const fields of [{latitude:'10.0'},{longitude:'20.0'},{latitude:'91',longitude:'20'},{latitude:'abc',longitude:'20'},{latitude:'10',longitude:'181'}])
      assert.equal((await send(await photo('#101010'),randomUUID(),{},fields)).status,400);
  });
  // Turned off: the step does not run at all.
  await withApp({llm:fakeLlm(),names:null},async({send,settled,app})=>{
    const key=randomUUID();
    await send(await photo(),key,{}, {latitude:'10.0',longitude:'20.0'});
    await settled(key);
    assert.equal(app.store.getRun(key).nameSearch,undefined);
  });
});

// The OCR's own reading goes to the same map, beside the model steps (paper-ocr-names.mjs).
test('the OCR lines are typed into the map once the photo is read; the record keeps counts, and it can be turned off',async()=>{
  const entries=[],asked=[];
  const search=async query=>{asked.push(query);return query==='CAFE ONE'?{status:'resolved',total:1,places:[{title:'x',category:'',latitude:10.0036,longitude:20}]}:{status:'no_result',total:0,places:[]};};
  await withApp({llm:fakeLlm(),names:{search,radiusM:1000},log:entry=>entries.push(entry)},async({send,settled,app})=>{
    const key=randomUUID();
    await send(await photo(),key,{}, {latitude:'10.0000000',longitude:'20.0000000'});
    await settled(key);
    // The name search and the OCR search both type the sign's text: the map is asked once.
    assert.deepEqual(asked,['CAFE ONE']);
    const kept=app.store.getRun(key).ocrSearch;
    assert.equal(kept.status,'done');assert.deepEqual(kept.texts,[{kind:'line',lineIds:['ocr-0'],found:true,count:1,atLeast:false}]);
    assert.ok(!/CAFE|latitude|10\.00/.test(JSON.stringify(kept)));
    for(let i=0;i<100&&!entries.some(entry=>entry.state);i++)await new Promise(done=>setTimeout(done,10));
    assert.deepEqual(entries.find(entry=>entry.step==='ocrSearch').ocrSearch,{status:'done',typed:1,found:1,unlinked:0,clues:1,searches:1});
  });
  await withApp({llm:fakeLlm(),names:{search,radiusM:1000},ocrSearch:false},async({send,settled,app})=>{
    const key=randomUUID();
    await send(await photo('#202020'),key,{}, {latitude:'10.0',longitude:'20.0'});
    await settled(key);
    assert.equal(app.store.getRun(key).ocrSearch,undefined);
  });
});

test('the photo keypoints are kept beside the photo while it is analysed, deleted with it, and never stop the analysis',async()=>{
  const floats=values=>Buffer.from(new Float32Array(values).buffer);
  const answer={version:'fixture-v1',model:'fixture',width:160,height:120,count:2,dim:3,keypoints:floats([1,2,3,4]).toString('base64'),descriptors:floats([1,0,0,0,1,0]).toString('base64')};
  let asked=0;
  const features=async bytes=>{asked++;assert.ok(bytes.length>0);return parseFeatures(answer);};
  await withApp({llm:fakeLlm(),tools:{...tools,features},photoFeatures:true},async({send,settled,app,base})=>{
    const key=randomUUID();
    await send(await photo(),key);
    const done=await settled(key);
    assert.equal(done.status,'completed');assert.equal(asked,1);
    // The inspection the backend reads says nothing about them; the record says they are there.
    assert.ok(!JSON.stringify(done).includes('eatures'));
    const run=app.store.getRun(key);
    assert.deepEqual({...run.photoFeatures,createdAt:null},{status:'done',version:'fixture-v1',model:'fixture',width:160,height:120,count:2,dim:3,createdAt:null});
    assert.equal(typeof run.service.seconds.featuresAlongside,'number');
    const file=readFileSync(app.store.featuresPath(key)),end=file.indexOf(10);
    assert.deepEqual(JSON.parse(file.subarray(0,end).toString('utf8')),app.store.featuresHeader(key));
    assert.equal(file.length-end-1,2*2*4+2*3*4);
    assert.deepEqual([...new Float32Array(new Uint8Array(file.subarray(end+1,end+17)).buffer)],[1,2,3,4]);
    assert.equal((await fetch(`${base}/api/inspections/${key}`,{method:'DELETE',headers:{'X-Analysis-Api-Key':KEY}})).status,204);
    assert.equal(existsSync(app.store.featuresPath(key)),false);
  });
  // A tool that fails: the inspection completes and the record says the keypoints are missing.
  await withApp({llm:fakeLlm(),tools:{...tools,features:async()=>{throw new Error('FEATURES_FAILED');}},photoFeatures:true},async({send,settled,app})=>{
    const key=randomUUID();
    await send(await photo('#303030'),key);
    assert.equal((await settled(key)).status,'completed');
    assert.equal(app.store.getRun(key).photoFeatures.status,'failed');
    assert.equal(existsSync(app.store.featuresPath(key)),false);
  });
  // Off (the default without FEATURES_PYTHON / FEATURES_URL): the tool is not called.
  await withApp({llm:fakeLlm(),tools:{...tools,features},photoFeatures:false},async({send,settled,app})=>{
    const key=randomUUID();asked=0;
    await send(await photo('#404040'),key);
    await settled(key);
    assert.equal(asked,0);assert.equal(app.store.getRun(key).photoFeatures,undefined);
  });
  assert.throws(()=>parseFeatures({...answer,count:3}),/FEATURES_INVALID/);
});
