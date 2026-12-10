// Names that lead to the place (owner's decision of 2026-12-09). NOT part of the paper.
// The rule sheet is read from the clue text alone, so a name it reads as "a few places" (a common
// name, a name read in part) stays medium even when typing it into a map shows the very place the
// photo was taken at. This step does that typing: each text quoted by a name clue below high goes to
// the place search, and when the first result lies within the radius of where the photo was taken,
// the clue is high (paper-rules.mjs ruleFor, raised.by 'name_search').
// On the research photos (75 photos, searches kept from 2026-11): of the 22 names the sheet read as
// "few", the first result was within 1 km for 11, within 500 m for 10.
// What goes out: the quoted text, to the place search. The position is never sent: it is used here
// only for the distance, and nothing of it is kept. The record keeps, per clue, how many texts were
// typed and whether one of them found the place: no title, no distance, no coordinate.
//   run.nameSearch = {version, createdAt, service, radiusM, status, searches, truncated, clues:[{clueId,texts,found}]}
//   status: 'done'         every text was typed (or the call limit was reached: truncated)
//           'none'         the photo has no name clue to try
//           'no_position'  the caller gave no position: nothing was typed
//           'unavailable'  the place search could not be used (reason: its status); the clues found
//                          before that keep their result
import { ruleOf } from './paper-rules.mjs';
import { placeQueries,withShorterQueries } from './paper-runner.mjs';
import { scorePlaceSearch } from './paper-score.mjs';
import { quotedStrings } from './paper-regions.mjs';

export const NAME_SEARCH_VERSION='name-search-v1';
// The marking place of the cumulative analysis is 1 km around a point; the same size is "near" here.
export const NAME_RADIUS_M=1000;
// Searches for one photo at most, the shorter forms of a text that found nothing included. The
// research photos needed 5 at most for their name clues.
export const NAME_SEARCH_CALLS=12;
// Great-circle distance in metres. The evaluation measures with the paper's geodesic engine, a Python
// process per distance (about half a second); "within 1 km" does not need it, and the two differ by
// well under one percent.
export function haversineM(from,to){
  const rad=Math.PI/180,dLat=(to.latitude-from.latitude)*rad,dLon=(to.longitude-from.longitude)*rad;
  const h=Math.sin(dLat/2)**2+Math.cos(from.latitude*rad)*Math.cos(to.latitude*rad)*Math.sin(dLon/2)**2;
  return 2*6371008.8*Math.asin(Math.sqrt(h));
}
const hasLetter=text=>/\p{L}/u.test(text);
// The clues to try: judged an identifier (a name, an address, a number) by the sheet, not high
// already, and quoting a text with a letter in it. A number alone (a building number, a bus route)
// names nothing a map search can find; of the 9 such clues read as "city" on the research photos none
// led to the place. The quoted texts are the ones the place search types (paper-runner.mjs
// placeQueries): the Detector's quotes, read from the clue's sentence until the region step lists them.
export const nameTargets=run=>(run.clues||[]).filter(clue=>{const rule=ruleOf(clue);return rule.judged&&rule.class==='identifier'&&rule.risk!=='high'&&(clue.textTargets??quotedStrings(clue.detail)).some(hasLetter);});
const validPosition=position=>Number.isFinite(position?.latitude)&&Number.isFinite(position?.longitude)&&Math.abs(position.latitude)<=90&&Math.abs(position.longitude)<=180;

// position: {latitude,longitude} of where the photo was taken, or null. search: query => {status,places}.
// A record that has its result is left alone unless force is set. Never fails the record: a search
// that cannot be used is a status, and the clues keep the sheet's reading.
export async function searchRunNames({store,run,position,search,distance=haversineM,radiusM=NAME_RADIUS_M,maxCalls=NAME_SEARCH_CALLS,force=false}){
  if(!run.rules||(run.nameSearch&&!force))return run;
  const targets=new Set(nameTargets(run).map(clue=>clue.id));
  const result={version:NAME_SEARCH_VERSION,createdAt:new Date().toISOString(),service:'naver_apihub_local',radiusM,status:'done',searches:0,truncated:false,clues:[]};
  const save=()=>{run.nameSearch=result;return store.saveRun(run);};
  if(!targets.size){result.status='none';return save();}
  if(!validPosition(position)){result.status='no_position';return save();}
  const byClue=new Map([...targets].map(id=>[id,{clueId:id,texts:0,found:false}]));
  const counted=async query=>{result.searches++;return search(query);};
  try{
    for(const entry of placeQueries(run,Infinity)){
      const mine=entry.clueIds.filter(id=>targets.has(id));
      if(!mine.length||!hasLetter(entry.query))continue;
      // A clue one of whose texts found the place needs no further typing.
      if(mine.every(id=>byClue.get(id).found))continue;
      if(result.searches>=maxCalls){result.truncated=true;break;}
      const score=await withShorterQueries(entry.query,query=>result.searches>=maxCalls?{status:'no_result',total:0,results:[],topWithinRadius:null}:scorePlaceSearch({query,truth:position,search:counted,distance,radiusM}));
      if(score.blocked){result.status='unavailable';result.reason=score.status;break;}
      for(const id of mine){const clue=byClue.get(id);clue.texts++;if(score.topWithinRadius===true)clue.found=true;}
    }
  }catch{result.status='unavailable';result.reason='request_failed';}
  result.clues=[...byClue.values()];
  return save();
}
// How many names were tried and how many led to the place: for a log line. Counts only.
export const nameSearchCounts=run=>run.nameSearch?{status:run.nameSearch.status,tried:run.nameSearch.clues.length,found:run.nameSearch.clues.filter(entry=>entry.found).length,searches:run.nameSearch.searches}:null;
