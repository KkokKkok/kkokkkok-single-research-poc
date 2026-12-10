// Text the OCR read, typed into the map (owner's request of 2026-12-10). NOT part of the paper.
// The name search (paper-names.mjs) types what the language model quoted. This step types what the
// OCR model read, and no language model takes part in it: the lines are picked by fixed rules, each
// goes to the place search, and a text is "found" when the first result lies within the radius of
// where the photo was taken. It runs beside the model steps, on the whole-photo reading the analysis
// starts when a photo arrives.
//   On the research photos (75 photos, PoC scripts/ocr-name-search.mjs, 2026-12-10): 14 photos had a
//   found text with these lines and 20 searches a photo, 16 with the added forms below and no limit;
//   the language model's quotes found 25. Of the typed texts about 1 in 100 was "found" at another
//   marked place too: that is how often the first result is near by chance.
// What is typed (all of it decided here, none of it knows which line is a name):
//   - a line read with a score of at least OCR_NAME_MIN_SCORE, with a letter in it and at least two
//     characters besides spaces; the same text once; taller lines first
//   - join   a line right under another (heights within 0.6, gap up to 0.7 of a height, overlapping
//            sideways by half the narrower one), joined top to bottom, typed before its lines
//   - head   a line up to its first digits or bracket ("name 02-123-4567" -> "name")
//   - hangul the Korean part of a line that also has Latin letters
//   - at most OCR_NAME_CALLS searches, the shorter forms of a text that found nothing included
//   Tried on the research photos and left out: lines side by side (14 typed, none found), the Latin
//   part (6, none), the first word of a line (39 typed: 2 found, 2 "found" at another place).
// What goes out: the text, to the place search. The position is never sent: it is used here only for
// the distance, and nothing of it is kept. The record keeps, per typed text, which OCR lines it was
// made of, whether it found the place and how many places the search returned: no text (the lines
// are on run.regions.ocr), no title, no distance, no coordinate.
//   run.ocrSearch = {version, createdAt, service, radiusM, status, searches, truncated,
//                    texts:[{kind, lineIds, found, count, atLeast}]}
//   status: 'done' | 'none' (no line to type) | 'no_position' | 'unavailable' (reason: its status)
//   count: places the search returned (PLACE_SEARCH_LIMIT at most); atLeast: the list was full.
// What follows from it (paper-rules.mjs ruleFor): a clue one of whose OCR lines was found is
//   - raised to high when the sheet reads it as an identifier below high (raised.by 'ocr_search')
//   - given the number of places when it is high already (mapFound)
import { withShorterQueries } from './paper-runner.mjs';
import { scorePlaceSearch,PLACE_SEARCH_LIMIT } from './paper-score.mjs';
import { haversineM,NAME_RADIUS_M } from './paper-names.mjs';
import { ocrFoundByClue } from './paper-rules.mjs';

export const OCR_SEARCH_VERSION='ocr-search-v1';
export const OCR_NAME_MIN_SCORE=0.85;
export const OCR_NAME_CALLS=20;

const compact=text=>text.replace(/\s+/g,'');
const usable=text=>/\p{L}/u.test(text)&&compact(text).length>=2;
const boundsOf=polygon=>{const xs=polygon.map(point=>point[0]),ys=polygon.map(point=>point[1]);return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)];};
function partsOf(text){
  const parts=[],head=text.split(/[\d(（\[]/)[0].replace(/[\s\-–—.,·:|/]+$/,'').trim();
  if(head&&head!==text)parts.push({kind:'head',text:head});
  if(/\p{Script=Latin}{2}/u.test(text)){
    const hangul=(text.match(/[\p{Script=Hangul}\s]+/gu)||[]).map(part=>part.trim()).filter(part=>compact(part).length>=2);
    if(hangul.length)parts.push({kind:'hangul',text:hangul.join(' ')});
  }
  return parts.filter(part=>usable(part.text));
}
// lines: [{id,text,score,polygon}] with polygons in fractions of the image; image: {width,height}.
// Returns the texts to type, in order: [{kind,text,lineIds}].
export function ocrNameCandidates(lines,image,{minScore=OCR_NAME_MIN_SCORE}={}){
  const good=(lines||[]).map(line=>({id:line.id,text:String(line.text??'').trim(),score:line.score,box:boundsOf(line.polygon)})).filter(line=>line.score>=minScore&&usable(line.text));
  // Sizes in pixels: the fractions of a wide photo are not square.
  const px=good.map(line=>({line,left:line.box[0]*image.width,right:line.box[2]*image.width,top:line.box[1]*image.height,bottom:line.box[3]*image.height,h:(line.box[3]-line.box[1])*image.height}));
  const base=px.map(item=>({kind:'line',text:item.line.text,lineIds:[item.line.id],tall:item.h}));
  for(const a of px){
    const below=px.filter(b=>b!==a&&Math.min(a.h,b.h)/Math.max(a.h,b.h)>=0.6&&b.top>=a.bottom-0.3*a.h&&b.top-a.bottom<=0.7*Math.max(a.h,b.h)
      &&Math.min(a.right,b.right)-Math.max(a.left,b.left)>=0.5*Math.min(a.right-a.left,b.right-b.left)).sort((x,y)=>x.top-y.top)[0];
    if(below)base.push({kind:'join',text:`${a.line.text} ${below.line.text}`,lineIds:[a.line.id,below.line.id],tall:Math.max(a.h,below.h)});
  }
  base.sort((a,b)=>b.tall-a.tall||(a.kind==='line')-(b.kind==='line'));
  const seen=new Set(),list=[];
  const add=(kind,text,lineIds)=>{const key=compact(text).toLowerCase();if(seen.has(key))return;seen.add(key);list.push({kind,text,lineIds});};
  for(const entry of base){add(entry.kind,entry.text,entry.lineIds);if(entry.kind==='line')for(const part of partsOf(entry.text))add(part.kind,part.text,entry.lineIds);}
  return list;
}
const validPosition=position=>Number.isFinite(position?.latitude)&&Number.isFinite(position?.longitude)&&Math.abs(position.latitude)<=90&&Math.abs(position.longitude)<=180;

// reading: what the OCR tool returned for the whole photo ({lines}). search: query => {status,places}.
// Returns the record to keep as run.ocrSearch; saves nothing, so it can run beside the other steps.
export async function searchOcrNames({reading,image,position,search,distance=haversineM,radiusM=NAME_RADIUS_M,maxCalls=OCR_NAME_CALLS}){
  const result={version:OCR_SEARCH_VERSION,createdAt:new Date().toISOString(),service:'naver_apihub_local',radiusM,status:'done',searches:0,truncated:false,texts:[]};
  const candidates=ocrNameCandidates(reading?.lines,image);
  if(!candidates.length)return {...result,status:'none'};
  if(!validPosition(position))return {...result,status:'no_position'};
  const counted=async query=>{result.searches++;return search(query);};
  try{
    for(const candidate of candidates){
      if(result.searches>=maxCalls){result.truncated=true;break;}
      const score=await withShorterQueries(candidate.text,query=>result.searches>=maxCalls?{status:'no_result',total:0,results:[],topWithinRadius:null}:scorePlaceSearch({query,truth:position,search:counted,distance,radiusM}));
      if(score.blocked){result.status='unavailable';result.reason=score.status;break;}
      const count=score.total??0;
      result.texts.push({kind:candidate.kind,lineIds:candidate.lineIds,found:score.topWithinRadius===true,count,atLeast:count>=PLACE_SEARCH_LIMIT});
    }
  }catch{result.status='unavailable';result.reason='request_failed';}
  return result;
}
// For a log line and for the inspection. Counts only. unlinked: found texts none of whose lines is
// tied to a clue (the model did not quote them).
export function ocrSearchCounts(run){
  if(!run?.ocrSearch)return null;
  const texts=run.ocrSearch.texts||[],found=texts.filter(text=>text.found);
  const tied=new Set((run.clues||[]).flatMap(clue=>(clue.regions||[]).filter(region=>region.source==='paddleocr'&&region.id?.startsWith(`${clue.id}-ocr-`)).map(region=>region.id.slice(`${clue.id}-ocr-`.length))));
  return {status:run.ocrSearch.status,typed:texts.length,found:found.length,unlinked:found.filter(text=>!text.lineIds.some(id=>tied.has(id))).length,clues:ocrFoundByClue(run).size,searches:run.ocrSearch.searches};
}
