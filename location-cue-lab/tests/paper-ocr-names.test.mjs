import test from 'node:test';
import assert from 'node:assert/strict';
import { ocrNameCandidates,searchOcrNames,ocrSearchCounts,OCR_NAME_CALLS } from '../lib/paper-ocr-names.mjs';
import { ruleFor,ocrFoundByClue,mapFoundNote,OCR_RAISED_NOTE,NAME_RAISED_NOTE } from '../lib/paper-rules.mjs';
import { toInspection } from '../lib/paper-inspection.mjs';

// Synthetic photo: nothing here is a real place. One degree of latitude is about 111 km.
const HERE={latitude:10,longitude:20},at=metres=>({latitude:10+metres/111_195,longitude:20});
const IMAGE={width:1000,height:1000};
// A line as the OCR tool returns it: a box in fractions of the image.
const line=(id,text,[left,top,right,bottom],score=0.95)=>({id,text,score,polygon:[[left,top],[right,top],[right,bottom],[left,bottom]]});
const map=places=>{
  const asked=[];
  const search=async query=>{asked.push(query);const found=places[query]??[];return {status:found.length?'resolved':'no_result',total:found.length,places:found.map((place,index)=>({title:`place ${index}`,category:'',...place}))};};
  search.asked=asked;return search;
};

test('what is typed: sure lines with a letter, taller first, each text once',()=>{
  const lines=[line('ocr-0','small print',[0.1,0.8,0.4,0.82]),line('ocr-1','ALDER HALL',[0.1,0.1,0.6,0.2]),line('ocr-2','02-123-4567',[0.1,0.5,0.4,0.55]),
    line('ocr-3','blurred',[0.1,0.6,0.4,0.7],0.5),line('ocr-4','A',[0.7,0.6,0.72,0.7]),line('ocr-5','Alder  Hall',[0.1,0.9,0.3,0.93])];
  assert.deepEqual(ocrNameCandidates(lines,IMAGE),[{kind:'line',text:'ALDER HALL',lineIds:['ocr-1']},{kind:'line',text:'small print',lineIds:['ocr-0']}]);
});

test('a line right under another is typed joined first; a line is also typed up to its digits and as its Korean part',()=>{
  const sign=[line('ocr-0','Alder',[0.2,0.10,0.5,0.20]),line('ocr-1','Hall',[0.2,0.21,0.5,0.31])];
  assert.deepEqual(ocrNameCandidates(sign,IMAGE).map(item=>[item.kind,item.text,item.lineIds]),[['join','Alder Hall',['ocr-0','ocr-1']],['line','Alder',['ocr-0']],['line','Hall',['ocr-1']]]);
  // Too far below, or beside it: not joined.
  assert.deepEqual(ocrNameCandidates([sign[0],line('ocr-1','Hall',[0.2,0.5,0.5,0.6])],IMAGE).map(item=>item.kind),['line','line']);
  assert.deepEqual(ocrNameCandidates([sign[0],line('ocr-1','Hall',[0.55,0.10,0.8,0.20])],IMAGE).map(item=>item.kind),['line','line']);
  assert.deepEqual(ocrNameCandidates([line('ocr-0','Birch Mart 02-123-4567',[0.1,0.1,0.9,0.2])],IMAGE).map(item=>[item.kind,item.text]),[['line','Birch Mart 02-123-4567'],['head','Birch Mart']]);
  assert.deepEqual(ocrNameCandidates([line('ocr-0','자작나무 BIRCH',[0.1,0.1,0.9,0.2])],IMAGE).map(item=>[item.kind,item.text]),[['line','자작나무 BIRCH'],['hangul','자작나무']]);
});

test('a text is found when the first result is near; the record keeps counts and line ids only',async()=>{
  const lines=[line('ocr-0','Alder Hall',[0.1,0.1,0.6,0.2]),line('ocr-1','Happy Mart',[0.1,0.3,0.5,0.38]),line('ocr-2','Nowhere Inn',[0.1,0.5,0.4,0.55])];
  const search=map({'Alder Hall':[at(300)],'Happy Mart':[at(40_000),at(200),at(1),at(2),at(3)]});
  const found=await searchOcrNames({reading:{lines},image:IMAGE,position:HERE,search});
  assert.equal(found.status,'done');
  assert.deepEqual(found.texts,[{kind:'line',lineIds:['ocr-0'],found:true,count:1,atLeast:false},{kind:'line',lineIds:['ocr-1'],found:false,count:5,atLeast:true},{kind:'line',lineIds:['ocr-2'],found:false,count:0,atLeast:false}]);
  const kept=JSON.stringify(found);
  for(const secret of ['Alder','Happy','place 0','latitude','10.00'])assert.ok(!kept.includes(secret),secret);
});

test('without a position nothing is typed; without a line nothing is asked; the calls are limited',async()=>{
  const search=map({}),lines=[line('ocr-0','Alder Hall',[0.1,0.1,0.6,0.2])];
  assert.equal((await searchOcrNames({reading:{lines},image:IMAGE,position:null,search})).status,'no_position');
  assert.equal((await searchOcrNames({reading:{lines:[]},image:IMAGE,position:HERE,search})).status,'none');
  assert.deepEqual(search.asked,[]);
  const many=Array.from({length:30},(_,index)=>line(`ocr-${index}`,`Name${String.fromCharCode(65+index%26)}${index}x`,[0.1,index/40,0.5,index/40+0.02]));
  const limited=await searchOcrNames({reading:{lines:many},image:IMAGE,position:HERE,search});
  assert.equal(limited.searches,OCR_NAME_CALLS);assert.equal(limited.truncated,true);
  const blocked=await searchOcrNames({reading:{lines},image:IMAGE,position:HERE,search:async()=>({status:'key_missing'})});
  assert.equal(blocked.status,'unavailable');assert.equal(blocked.reason,'key_missing');
});

// A record after the region step: clue-0 and clue-2 are tied to OCR lines, clue-1 to none.
const clue=(id,detail,rule,lineIds=[])=>({id,category:'Signage',detail,textTargets:[],objectTargets:[],rule:{situation:'',basis:'',...rule},
  regions:lineIds.map(lineId=>({id:`${id}-ocr-${lineId}`,source:'paddleocr',kind:'text',bbox:[0.1,0.1,0.2,0.2]}))});
const record=texts=>({id:'run-1',status:'extracted',errors:[],image:{width:160,height:120},modelCalls:[],rules:{version:'test',createdAt:'2026-12-10T00:00:00.000Z'},
  ocrSearch:{version:'ocr-search-v1',status:'done',searches:texts.length,truncated:false,texts},clues:[
    clue('clue-0','A sign reads "Alder"',{class:'identifier',unit:'few'},['ocr-0']),
    clue('clue-1','A shop sign reads "Happy Mart"',{class:'identifier',unit:'few'}),
    clue('clue-2','A plate reads "Birch Tower 3"',{class:'identifier',unit:'point'},['ocr-2','ocr-3']),
    clue('clue-3','A cafe chain logo "Moon Cafe"',{class:'chain',unit:'city'},['ocr-4']),
  ]});
const found=(lineIds,count,kind='line')=>({kind,lineIds,found:true,count,atLeast:count>=5});

test('a found line raises its identifier clue; a clue high already gets the number of places',()=>{
  const run=record([found(['ocr-0','ocr-1'],1,'join'),found(['ocr-3'],5),found(['ocr-2'],3),found(['ocr-4'],2),found(['ocr-9'],1),{kind:'line',lineIds:['ocr-5'],found:false,count:4,atLeast:false}]);
  assert.deepEqual([...ocrFoundByClue(run)],[['clue-0',{count:1,atLeast:false}],['clue-2',{count:3,atLeast:false}],['clue-3',{count:2,atLeast:false}]]);
  const judge=ruleFor(run);
  assert.equal(judge(run.clues[0]).risk,'high');assert.deepEqual(judge(run.clues[0]).raised,{from:'medium',by:'ocr_search'});
  assert.equal(judge(run.clues[1]).risk,'medium');
  assert.equal(judge(run.clues[2]).raised,undefined);assert.deepEqual(judge(run.clues[2]).mapFound,{count:3,atLeast:false});
  // A chain's name near by says little: not raised.
  assert.notEqual(judge(run.clues[3]).risk,'high');assert.equal(judge(run.clues[3]).raised,undefined);
  const factors=toInspection({...run,display:{rulesCreatedAt:'2026-12-10T00:00:00.000Z',clues:{'clue-2':{label:'건물 표지 "Birch Tower 3"',reason:'동 번호까지 보임'}}}},{status:'completed'}).riskFactors;
  assert.equal(factors[0].modelRisk,'high');assert.equal(factors[0].description,`A sign reads "Alder" ${OCR_RAISED_NOTE}`);
  assert.equal(factors[2].description,'A plate reads "Birch Tower 3" (지도에서 해당 지점이 3곳으로 찾아짐)');
  assert.equal(factors[2].display.reason,'동 번호까지 보임 (지도에서 해당 지점이 3곳으로 찾아짐)');
  assert.deepEqual(factors[2].mapFound,{count:3,atLeast:false});assert.equal(factors[1].mapFound,undefined);
  assert.deepEqual(ocrSearchCounts(run),{status:'done',typed:6,found:5,unlinked:1,clues:3,searches:6});
});

test('the note says one place, several, or "or more" when the list was full; the name search keeps its own reason',()=>{
  assert.equal(mapFoundNote({count:1,atLeast:false}),'(지도에서 해당 지점이 1곳으로 찾아짐)');
  assert.equal(mapFoundNote({count:5,atLeast:true}),'(지도에서 해당 지점이 5곳 이상으로 찾아짐)');
  const run={...record([found(['ocr-0'],1)]),nameSearch:{clues:[{clueId:'clue-0',texts:1,found:true}]}};
  assert.deepEqual(ruleFor(run)(run.clues[0]).raised,{from:'medium',by:'name_search'});
  assert.ok(toInspection(run,{status:'completed'}).riskFactors[0].description.endsWith(NAME_RAISED_NOTE));
  // Before the region step no line is tied to a clue: nothing changes.
  const early={...record([found(['ocr-0'],1)])};early.clues=early.clues.map(item=>({...item,regions:[]}));
  assert.equal(ruleFor(early)(early.clues[0]).risk,'medium');
});
