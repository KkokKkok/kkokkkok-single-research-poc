import test from 'node:test';
import assert from 'node:assert/strict';
import { searchRunNames,nameTargets,nameSearchCounts,NAME_RADIUS_M } from '../lib/paper-names.mjs';
import { ruleFor,ruleMarks,usedClueIds,NAME_RAISED_NOTE,RAISED_NOTE } from '../lib/paper-rules.mjs';
import { toInspection } from '../lib/paper-inspection.mjs';

// Synthetic photo: nothing here is a real place. One degree of latitude is about 111 km.
const HERE={latitude:10,longitude:20},at=metres=>({latitude:10+metres/111_195,longitude:20});
const clue=(id,detail,textTargets,rule)=>({id,category:'Signage',detail,textTargets,objectTargets:[],regions:[],rule:{situation:'',basis:'',...rule}});
const photo=()=>({id:'run-1',status:'extracted',errors:[],image:{width:160,height:120},modelCalls:[],rules:{version:'test',createdAt:'2026-12-09T00:00:00.000Z'},clues:[
  clue('clue-0','A sign reads "Alder Hall"',['Alder Hall'],{class:'identifier',unit:'few',situation:'고유명이 일부만 읽힘'}),
  clue('clue-1','A shop sign reads "Happy Mart"',['Happy Mart'],{class:'identifier',unit:'few',situation:'흔한 이름의 상호·기관'}),
  clue('clue-2','A plate reads "Birch Tower 3"',['Birch Tower 3'],{class:'identifier',unit:'point',situation:'건물명 + 동 번호'}),
  clue('clue-3','A building number "103"',['103'],{class:'identifier',unit:'city',situation:'단지명 없는 아파트 동 번호'}),
  clue('clue-4','A cafe chain logo "Moon Cafe"',['Moon Cafe'],{class:'chain',unit:'city',situation:'전국 규모 브랜드만 보임'}),
  clue('clue-5','A red brick gate',[],{class:'structure',unit:'few',situation:'특징적인 외관'}),
]});
const store={saved:0,saveRun(run){this.saved++;return run;}};
// A map that knows two names: one 300 m from the photo, one in another town.
const map=(places={'Alder Hall':[at(300),at(9000)],'Happy Mart':[at(40_000),at(200)]})=>{
  const asked=[];
  const search=async query=>{asked.push(query);const found=places[query]??[];return {status:found.length?'resolved':'no_result',total:found.length,places:found.map((place,index)=>({title:`place ${index}`,category:'',...place}))};};
  search.asked=asked;return search;
};

test('only names below high that hold a letter are typed into the map',async()=>{
  assert.deepEqual(nameTargets(photo()).map(item=>item.id),['clue-0','clue-1']);
  const search=map(),run=await searchRunNames({store,run:photo(),position:HERE,search});
  assert.deepEqual(search.asked,['Alder Hall','Happy Mart']);
  assert.equal(run.nameSearch.status,'done');assert.equal(run.nameSearch.radiusM,NAME_RADIUS_M);
  // The first result decides: the second name's place near the photo is second in its list.
  assert.deepEqual(run.nameSearch.clues,[{clueId:'clue-0',texts:1,found:true},{clueId:'clue-1',texts:1,found:false}]);
  assert.deepEqual(nameSearchCounts(run),{status:'done',tried:2,found:1,searches:2});
});

test('a name the map shows near the photo is high, and says why; the others keep the sheet reading',async()=>{
  const run=await searchRunNames({store,run:photo(),position:HERE,search:map()}),judge=ruleFor(run);
  assert.deepEqual(judge(run.clues[0]),{...judge(run.clues[0]),risk:'high',unit:'few',raised:{from:'medium',by:'name_search'}});
  assert.equal(judge(run.clues[1]).risk,'medium');assert.equal(judge(run.clues[1]).raised,undefined);
  // High by the sheet already: not raised, no note.
  assert.equal(judge(run.clues[2]).risk,'high');assert.equal(judge(run.clues[2]).raised,undefined);
  assert.deepEqual(ruleMarks(run).counts,{high:2,medium:2,low:2});
  assert.ok(usedClueIds(run).has('clue-0'));assert.ok(!usedClueIds(run).has('clue-1'));
  const factors=toInspection({...run,display:{clues:{'clue-0':{label:'간판 "Alder Hall"',reason:'일부 판독'}}}},{status:'completed'}).riskFactors;
  assert.equal(factors[0].modelRisk,'high');assert.deepEqual(factors[0].raised,{from:'medium',by:'name_search'});
  assert.equal(factors[0].description,`A sign reads "Alder Hall" ${NAME_RAISED_NOTE}`);
  assert.notEqual(NAME_RAISED_NOTE,RAISED_NOTE);
  assert.equal(factors[1].modelRisk,'medium');assert.equal(factors[1].raised,undefined);
});

test('how near is the radius: 1 km by default, and the caller may narrow it',async()=>{
  const far=map({'Alder Hall':[at(990)],'Happy Mart':[at(1010)]});
  assert.deepEqual((await searchRunNames({store,run:photo(),position:HERE,search:far})).nameSearch.clues.map(item=>item.found),[true,false]);
  assert.deepEqual((await searchRunNames({store,run:photo(),position:HERE,search:far,radiusM:500})).nameSearch.clues.map(item=>item.found),[false,false]);
});

test('without a position nothing is typed; without a name nothing is asked',async()=>{
  const search=map(),run=await searchRunNames({store,run:photo(),position:null,search});
  assert.equal(run.nameSearch.status,'no_position');assert.deepEqual(search.asked,[]);assert.deepEqual(run.nameSearch.clues,[]);
  assert.equal(ruleFor(run)(run.clues[0]).risk,'medium');
  assert.equal((await searchRunNames({store,run:photo(),position:{latitude:91,longitude:0},search})).nameSearch.status,'no_position');
  const plain={...photo(),clues:photo().clues.slice(2)};
  assert.equal((await searchRunNames({store,run:plain,position:HERE,search})).nameSearch.status,'none');assert.deepEqual(search.asked,[]);
  // Not judged yet: there is no reading to raise.
  const unjudged={...photo(),rules:undefined};
  assert.equal((await searchRunNames({store,run:unjudged,position:HERE,search})).nameSearch,undefined);
});

test('a search that cannot be used is a status, not an error, and what was found before it stays',async()=>{
  let calls=0;
  const failing=async query=>(++calls===1?{status:'resolved',total:1,places:[{title:'x',category:'',...at(100)}]}:{status:'key_missing'});
  const run=await searchRunNames({store,run:photo(),position:HERE,search:failing});
  assert.equal(run.nameSearch.status,'unavailable');assert.equal(run.nameSearch.reason,'key_missing');
  assert.deepEqual(run.nameSearch.clues.map(item=>item.found),[true,false]);assert.deepEqual(run.errors,[]);
  const thrown=await searchRunNames({store,run:photo(),position:HERE,search:async()=>{throw new Error('socket');}});
  assert.equal(thrown.nameSearch.status,'unavailable');assert.equal(thrown.nameSearch.reason,'request_failed');assert.deepEqual(thrown.errors,[]);
});

test('a text that finds nothing is typed shorter, within the call limit; a record searched once is left alone',async()=>{
  const long=photo();long.clues[0].textTargets=['Alder Hall East Wing Annex'];long.clues[0].detail='A sign reads "Alder Hall East Wing Annex"';
  const search=map(),run=await searchRunNames({store,run:long,position:HERE,search});
  assert.deepEqual(search.asked.slice(0,4),['Alder Hall East Wing Annex','Alder Hall East Wing','Alder Hall East','Alder Hall']);
  assert.equal(run.nameSearch.clues[0].found,true);
  const capped=map(),short=await searchRunNames({store,run:(()=>{const value=photo();value.clues[0].textTargets=['Alder Hall East Wing Annex'];return value;})(),position:HERE,search:capped,maxCalls:2});
  assert.equal(capped.asked.length,2);assert.equal(short.nameSearch.searches,2);assert.equal(short.nameSearch.truncated,true);assert.equal(short.nameSearch.clues[0].found,false);
  const again=map();await searchRunNames({store,run,position:HERE,search:again});assert.deepEqual(again.asked,[]);
});

test('the record keeps no position, no place name and no distance',async()=>{
  const run=await searchRunNames({store,run:photo(),position:HERE,search:map()}),text=JSON.stringify(run.nameSearch);
  assert.deepEqual(Object.keys(run.nameSearch).sort(),['clues','createdAt','radiusM','searches','service','status','truncated','version']);
  assert.ok(!/latitude|longitude|distance|title|place 0/i.test(text));
});
