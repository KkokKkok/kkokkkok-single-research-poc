// Card wording (added 2026-12-08). NOT part of the paper.
// The app lists a photo's medium and high clues as cards. A card used to show three pieces of running
// text: the rule sheet's row as its title, the Detector's sentence as its body and the rule step's
// sentence as the reason (147 characters on average over 20 listed clues). The owner asked for nouns
// instead: what the thing is, and in one line why it gives the place away (about 48 characters).
// This step writes those two phrases for the listed clues. Nothing a later step reads is changed: the
// Detector's `detail` (its quoted strings are what OCR looks for, and the rule step judges that text)
// and the rule step's `situation` and `basis` stay as they are, and the phrases are stored beside
// them, on the record as run.display.clues[clueId] = {label, reason}.
// A model does the rewriting from the clue text and its judgement only (it does not see the photo).
import { createHash } from 'node:crypto';
import { quotedStrings } from './paper-regions.mjs';

export const DISPLAY_VERSION='display-2026-12-08';
// Every name in the examples is invented.
export const DISPLAY_TEMPLATE=`Below are clues that were written about one photograph, each with a judgement of how far it narrows down where the photograph was taken. You do not see the photograph. An app lists these clues to the person who took the photo, one card per clue, and a card has room for two short phrases. Write those two phrases for every clue, in Korean, as noun phrases: the reader should see at a glance what in the photo is meant and why it matters, without reading a sentence.

## 1. "label": what in the photo the clue is
One noun phrase that ends in a noun, at most about 40 characters.
- Order: where it is (only when the clue says so), the thing, then the text written on it. 예: 건물 옥상 간판 "한빛정형외과"
- Text written in the photo goes in double quotes, copied exactly as the clue quotes it: no translation, no correction, no added or removed spaces. Keep the one or two strings that identify the place (a name, a phone number, an address, an account); leave out slogans, prices and opening hours.
- Text that was read only in part: put … at the unread end, inside the quotes. 예: 통학버스 옆면 "새봄유치…"
- A clue without written text: the thing, with the one or two features that tell it apart. 예: 붉은 벽돌 아치형 정문
- A name or a use that the clue infers rather than reads is never quoted: it goes last, in brackets, with 추정. 예: 원형 돔 지붕 건물 (체육관 추정)
- A clue that is itself a guess of the place or of the institution starts with "추정 위치: " or "추정 기관: ". 예: 추정 위치: 한빛동 주택가
- Not a sentence: no ending such as 있음, 보임, 읽힘, 추정됨, ~다, ~요, and no full stop.

## 2. "reason": why it narrows the place down
One to three short noun phrases joined by " · ", at most about 30 characters in all, taken from the clue's "situation" and "basis". 예: 상호 전체 판독 · 체인 표시 없음
- End each phrase in a noun or a noun form (판독, 표시, 가능, 없음, 일치).
- Say only what "situation" and "basis" say. Add no judgement of your own, and name no place the clue does not name.

Clues:
<<CLUES>>

Answer with only this JSON. Every clue id must appear exactly once under "clues".
\`\`\`json
{"clues": {"clue-0": {"label": "건물 옥상 간판 \\"한빛정형외과\\"", "reason": "기관명 전체 판독 · 흔하지 않은 이름"}}}
\`\`\`
`;
// clues: [{id, category, detail, situation, basis}], the last two from the clue's judgement.
export const displayPrompt=clues=>DISPLAY_TEMPLATE.replace('<<CLUES>>',()=>JSON.stringify(clues.map(({id,category,detail,situation,basis})=>({id,category,detail,situation,basis})),null,2));

export const MAX_PHRASE_LENGTH=80;
const fail=code=>new Error(code);
const phrase=value=>typeof value==='string'?value.replace(/\s+/g,' ').trim():'';
// Letters and digits only, so spacing, punctuation and the … of a partly read text do not count.
const letters=value=>String(value??'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
// Endings of a sentence. A noun can end in 다 or 요 (바다, 필요), so only these endings count; a label
// that ends in quoted text or a bracket ends in neither.
const SENTENCE=/(니다|있다|없다|않다|같다|많다|하다|한다|된다|이다|인다|힌다|[았었였겠]다|[어아에예해세]요|[.。])$/u,LABEL_SENTENCE=/(있음|보임|읽힘|됨)$/u;
// The model's answer -> {display:{id:{label,reason}}, rejected:[{clueId,code}], flagged:[{clueId,code}]}.
// A malformed answer is an error. A clue whose phrases cannot be shown is rejected and keeps the old
// wording in the app: none written (MISSING, EMPTY), too long to be a phrase (TOO_LONG), or a label
// that puts in quotes, as text written in the photo, something the clue does not contain
// (QUOTE_NOT_IN_CLUE). A phrase that ends like a sentence is still shorter than what it replaces: it
// is kept and counted (flagged SENTENCE). Ids that are not among the clues are ignored.
export function parseDisplayAnswer(answer,clues){
  const raw=String(answer||'');
  const fenced=[...raw.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)].map(match=>match[1]).at(-1);
  let parsed=null;
  for(const candidate of [fenced,(raw.match(/\{[\s\S]*\}/)||[])[0],raw.trim()]){if(!candidate)continue;try{const value=JSON.parse(candidate);if(value&&typeof value==='object'&&!Array.isArray(value)){parsed=value;break;}}catch{}}
  if(!parsed||!parsed.clues||typeof parsed.clues!=='object'||Array.isArray(parsed.clues))throw fail('DISPLAY_ANSWER_INVALID');
  const display={},rejected=[],flagged=[];
  for(const clue of clues){
    const entry=parsed.clues[clue.id],label=phrase(entry?.label),reason=phrase(entry?.reason);
    const written=letters([clue.category,clue.detail,clue.situation,clue.basis].join(' '));
    const code=!entry||typeof entry!=='object'?'MISSING':!label||!reason?'EMPTY':label.length>MAX_PHRASE_LENGTH||reason.length>MAX_PHRASE_LENGTH?'TOO_LONG'
      :quotedStrings(label).some(quote=>!written.includes(letters(quote)))?'QUOTE_NOT_IN_CLUE':null;
    if(code){rejected.push({clueId:clue.id,code});continue;}
    if(SENTENCE.test(label)||LABEL_SENTENCE.test(label)||SENTENCE.test(reason))flagged.push({clueId:clue.id,code:'SENTENCE'});
    display[clue.id]={label,reason};
  }
  return {display,rejected,flagged};
}

// llm: async ({model,reasoningEffort,text,attempt}) => {text,raw}. Returns {display, summary}.
// The call is repeated once when the answer is malformed or a clue was rejected, and each clue takes
// the first attempt that gave it usable phrases. Throws only when no attempt could be read.
export async function describeClues({clues,model,reasoningEffort=null,llm,attempts=2,onCall=()=>{}}){
  const prompt=displayPrompt(clues),display={};
  let answer=null,made=0,rejected=[],flagged=[],lastError;
  for(let attempt=1;attempt<=attempts;attempt++){
    const {text:reply,raw}=await llm({model,reasoningEffort,text:prompt,attempt});
    onCall({stage:'display',attempt,at:new Date().toISOString(),...raw,rawOutputText:reply});
    made=attempt;
    try{
      const result=parseDisplayAnswer(reply,clues);
      for(const [id,words] of Object.entries(result.display))if(!(id in display)){display[id]=words;flagged.push(...result.flagged.filter(entry=>entry.clueId===id));}
      answer=reply;rejected=result.rejected.filter(entry=>!(entry.clueId in display));
      if(!rejected.length)break;
    }catch(error){lastError=error;}
  }
  if(answer===null)throw lastError;
  return {display,summary:{version:DISPLAY_VERSION,createdAt:new Date().toISOString(),model,promptSha256:createHash('sha256').update(prompt).digest('hex'),answer,attempts:made,rejected,flagged}};
}

// The wording stored on a record, when it was written for the record's present judgement: a clue
// judged again may be listed for another reason, or not at all.
export const currentDisplay=run=>run.display&&run.rules&&(run.display.rulesCreatedAt??null)===(run.rules.createdAt??null)?run.display:null;
