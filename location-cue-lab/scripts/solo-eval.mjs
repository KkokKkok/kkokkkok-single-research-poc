// Single-photo analysis of a set of photos, timed, with a viewer page to judge the result by hand.
// Each photo goes through the same steps the app's analysis server runs (analysis-server.mjs
// analyzeRun: Detector clues -> rule sheet -> regions -> text recheck -> pointing -> masks), one photo
// at a time, with the Claude API (ANTHROPIC_API_KEY, ANALYSIS_MODEL, ANALYSIS_EFFORT). `run` costs money.
//   node scripts/solo-eval.mjs run <photo or folder> ... [--name <batch>] [--until rules]   (a photo already analyzed in the batch is not sent again; a failed one is; --until rules stops after the two model steps that decide the grade and starts no tool)
//   node scripts/solo-eval.mjs viewer [--name <batch>]    (writes the page again from the stored records; no model call)
//   node scripts/solo-eval.mjs report [--name <batch>]    (times per photo and what the reviewer answered so far)
// A batch lives under private-data/solo-eval/<name>/, apart from the research records and the app's:
//   paper/         the records and analysis images (PaperStore)
//   batch.json     which file became which record
//   viewer/        the page (index.html, data.js, images/)
//   reviews.json   the reviewer's answers, written by scripts/viewer-server.mjs
// Serve the page:  node scripts/viewer-server.mjs --dir private-data/solo-eval/<name>/viewer --reviews private-data/solo-eval/<name>/reviews.json
import { readFileSync,writeFileSync,mkdirSync,existsSync,statSync,readdirSync } from 'node:fs';
import { resolve,basename,extname } from 'node:path';

// The Node packages and Python environments are borrowed from the earlier PoC on this machine.
if(!process.env.KKOK_LEGACY_ROOT&&existsSync('C:/KKokKKok/KkokKkok-PoC/package.json'))process.env.KKOK_LEGACY_ROOT='C:/KKokKKok/KkokKkok-PoC';
const { dataDir,sharp }=await import('../lib/config.mjs');
const { prepareImage,realAdapters,sha }=await import('../lib/adapters.mjs');
const { PaperStore }=await import('../lib/paper-store.mjs');
const { viewerData,VIEWER_HTML }=await import('../lib/paper-viewer.mjs');
const { analyzeRun,modelProvider }=await import('../analysis-server.mjs');
const { startToolWorkers,stopToolWorkers }=await import('../lib/tool-workers.mjs');
const { extractImage,judgeRunRules }=await import('../lib/paper-runner.mjs');

const [command,...rest]=process.argv.slice(2);
const flags={},positional=[];
for(let i=0;i<rest.length;i++){if(rest[i]==='--name')flags.name=rest[++i];else if(rest[i]==='--until')flags.until=rest[++i];else positional.push(rest[i]);}
if(flags.until!==undefined&&flags.until!=='rules'){console.error('--until takes only: rules');process.exit(1);}
const PHOTO=/\.(jpe?g|png|webp)$/i;
const files=positional.flatMap(path=>{const full=resolve(path);return statSync(full).isDirectory()?readdirSync(full).filter(name=>PHOTO.test(name)).sort().map(name=>resolve(full,name)):[full];});
const name=String(flags.name||(positional[0]?basename(statSync(resolve(positional[0])).isDirectory()?resolve(positional[0]):resolve(positional[0],'..')):'')).replace(/[<>:"/\\|?*]/g,'_');
if(!['run','viewer','report'].includes(command)||!name||(command==='run'&&!files.length)){
  console.error(readFileSync(new URL(import.meta.url),'utf8').split('\n').slice(4,7).map(line=>line.replace(/^\/\/ ?/,'')).join('\n'));process.exit(1);
}
const directory=resolve(dataDir,'solo-eval',name),batchPath=resolve(directory,'batch.json'),reviewsPath=resolve(directory,'reviews.json');
mkdirSync(directory,{recursive:true});
const store=new PaperStore(directory);
const batch=existsSync(batchPath)?JSON.parse(readFileSync(batchPath,'utf8')):{name,photos:[]};
const saveBatch=()=>writeFileSync(batchPath,JSON.stringify(batch,null,1));

const STEP_KO={extraction:'단서 추출',rules:'규칙 판정',ocrAlongside:'OCR (추출과 동시에, 총 시간에 겹침)',regions:'영역 연결',textRecheck:'글자 다시 읽기',unreadQuotes:'못 읽은 글자 → 물체',pointing:'모델이 짚기',masks:'마스크'};
// What the page and the report show about how long a record took.
function timingOf(run){
  const service=run.service||{},total=(Date.parse(service.finishedAt)-Date.parse(service.startedAt))/1000;
  return {state:service.state??'failed',totalSeconds:Number.isFinite(total)?Math.round(total*10)/10:null,
    steps:Object.entries(service.seconds||{}).map(([step,seconds])=>({step,ko:STEP_KO[step]||step,seconds,parts:service.parts?.[step]||{}})),
    errors:(run.errors||[]).map(entry=>`${entry.stage}:${entry.code}`)};
}
const records=()=>batch.photos.map(photo=>({photo,run:store.getRun(photo.runId)})).filter(entry=>entry.run);
// --until rules: the Detector clues and the rule sheet, the two steps that decide the photo's grade, in the
// order and with the settings analyzeRun gives them. Nothing is looked for in the photo, so no tool runs:
// for measuring how steady the grade is over repeated runs, or what another model makes of the same photo.
async function gradeOnly({id,stages,llm,onStep}){
  let run=store.getRun(id);
  run.service={...run.service,state:'processing',startedAt:new Date().toISOString()};store.saveRun(run);
  const timed=async(step,call)=>{const started=Date.now();run=await call()??run;run.service={...run.service,seconds:{...run.service?.seconds,[step]:Math.round((Date.now()-started)/100)/10}};store.saveRun(run);onStep(step,run,{});};
  const read=()=>['extracted','classified'].includes(run.status);
  await timed('extraction',()=>extractImage({store,prepared:{bytes:store.image(id),image:run.image},stages:stages.paper,llm,run,detectorPrompt:stages.detectorPrompt??null}));
  if(read()&&run.clues.length)await timed('rules',()=>judgeRunRules({store,run,stage:stages.rules,llm}));
  run.service={...run.service,state:read()&&(!run.clues.length||run.rules)?'completed':'failed',finishedAt:new Date().toISOString()};
  return store.saveRun(run);
}

async function writeViewer(){
  const out=resolve(directory,'viewer');mkdirSync(resolve(out,'images'),{recursive:true});
  // A record that failed before it had clues is listed too: its time and its failure are results.
  const entries=records().map(({photo,run})=>({run,title:photo.file,folder:name}));
  const data=viewerData(entries,{reviewAll:true});
  const stage=entries[0]?.run.stages?.detector;
  data.evaluation={name,model:stage?.model??null,effort:stage?.reasoningEffort??stage?.effort??null};
  for(const [index,photo] of data.photos.entries()){
    photo.timing=timingOf(entries[index].run);
    writeFileSync(resolve(out,'images',`${photo.id}.jpg`),await sharp(store.image(photo.id)).resize({width:1100,height:1100,fit:'inside',withoutEnlargement:true}).jpeg({quality:84}).toBuffer());
  }
  writeFileSync(resolve(out,'data.js'),`window.VIEWER_DATA=${JSON.stringify(data)};\n`);
  writeFileSync(resolve(out,'index.html'),VIEWER_HTML);
  return out;
}

if(command==='run'){
  const provider=modelProvider();
  if(provider.name==='claude'&&!process.env.ANTHROPIC_API_KEY&&!process.env.ANTHROPIC_AUTH_TOKEN){console.error('ANTHROPIC_API_KEY is not set (.env).');process.exit(1);}
  console.log(JSON.stringify({batch:name,photos:files.length,model:provider.stages().paper.detector.model,via:provider.name,directory}));
  // The tools stay loaded between photos, as in the analysis server (ANALYSIS_RESIDENT_TOOLS=false: a process per call).
  if(flags.until!=='rules'&&process.env.ANALYSIS_RESIDENT_TOOLS!=='false')console.log(JSON.stringify({toolWorkers:await startToolWorkers({log:entry=>console.log(JSON.stringify(entry))})}));
  for(const path of files){
    const bytes=readFileSync(path),originalSha256=sha(bytes),file=basename(path);
    let entry=batch.photos.find(photo=>photo.originalSha256===originalSha256);
    const earlier=entry&&store.getRun(entry.runId);
    if(earlier?.service?.state==='completed'){console.log(JSON.stringify({file,skipped:'already analyzed',runId:earlier.id}));continue;}
    // A record that failed or was cut off starts again from the photo, so its time is one whole analysis.
    if(earlier)store.deleteRun(earlier.id);
    const prepared=await prepareImage(bytes);
    const run=store.createRun(prepared.image,prepared.bytes,provider.stages().paper);
    run.service={state:'queued',originalSha256,receivedAt:new Date().toISOString()};store.saveRun(run);
    if(entry)entry.runId=run.id;else batch.photos.push(entry={file,originalSha256,runId:run.id});
    saveBatch();
    const parts={};
    let done;
    const onStep=(step,now,spent)=>{parts[step]=spent;console.log(JSON.stringify({file,step,seconds:now.service.seconds[step],parts:spent}));};
    try{
      done=flags.until==='rules'?await gradeOnly({id:run.id,stages:provider.stages(),llm:provider.llm,onStep})
        :await analyzeRun({store,id:run.id,stages:provider.stages(),llm:provider.llm,tools:realAdapters,masks:process.env.ANALYSIS_INCLUDE_MASKS!=='false',onStep});
    }catch(error){
      // A step threw instead of recording its error (the server does the same): the record ends as failed.
      done=store.getRun(run.id);done.service={...done.service,state:'failed',finishedAt:new Date().toISOString()};done.errors.push({stage:'service',code:'ANALYSIS_FAILED',at:new Date().toISOString()});
      console.error(`${file}: ${error?.message||error}`);
    }
    done.service={...done.service,parts};store.saveRun(done);
    const timing=timingOf(done);
    console.log(JSON.stringify({file,state:timing.state,totalSeconds:timing.totalSeconds,clues:done.clues.length,boxed:done.clues.filter(clue=>clue.regions?.length).length,errors:timing.errors}));
    if(timing.state!=='completed')process.exitCode=2;
  }
  realAdapters.stop?.();stopToolWorkers();
  // A grade-only batch has no boxes to look at, so no page is written for it.
  if(flags.until!=='rules')console.log(JSON.stringify({viewer:await writeViewer(),reviews:reviewsPath}));
}else if(command==='viewer'){
  console.log(JSON.stringify({viewer:await writeViewer(),photos:records().length,reviews:reviewsPath}));
}else{
  const reviews=existsSync(reviewsPath)?JSON.parse(readFileSync(reviewsPath,'utf8')).reviews||{}:{};
  const tally={clue:{right:0,partial:0,wrong:0},box:{right:0,partial:0,wrong:0,missing:0,na:0}};
  let missed=0,missedPhotos=0,clues=0,seconds=[];
  for(const {photo,run} of records()){
    const timing=timingOf(run);if(timing.totalSeconds!==null)seconds.push(timing.totalSeconds);
    console.log(JSON.stringify({file:photo.file,state:timing.state,totalSeconds:timing.totalSeconds,steps:Object.fromEntries(timing.steps.map(step=>[step.step,step.seconds])),clues:run.clues.length,boxed:run.clues.filter(clue=>clue.regions?.length).length,errors:timing.errors}));
    clues+=run.clues.length;
    for(const clue of run.clues){const answer=reviews[`${run.id}/${clue.id}`]||{};for(const field of ['clue','box'])if(answer[field] in tally[field])tally[field][answer[field]]++;}
    const count=reviews[`${run.id}/photo`]?.missed;
    if(count!==undefined){missed+=Number(count);missedPhotos++;}
  }
  const share=(part,whole)=>whole?Math.round(part/whole*1000)/10:null;
  const found=tally.clue.right+tally.clue.partial,judgedClues=found+tally.clue.wrong,judgedBoxes=tally.box.right+tally.box.partial+tally.box.wrong+tally.box.missing;
  console.log(JSON.stringify({photos:seconds.length,averageSeconds:seconds.length?Math.round(seconds.reduce((sum,value)=>sum+value,0)/seconds.length*10)/10:null,minSeconds:seconds.length?Math.min(...seconds):null,maxSeconds:seconds.length?Math.max(...seconds):null,clues}));
  console.log(JSON.stringify({clueExtraction:{...tally.clue,judged:judgedClues,ofClues:clues,precisionPercent:share(tally.clue.right,judgedClues),precisionWithPartialPercent:share(found,judgedClues),
    missed,photosWithMissedCount:missedPhotos,recallPercent:missedPhotos?share(found,found+missed):null}}));
  console.log(JSON.stringify({boxes:{...tally.box,judged:judgedBoxes,accuracyPercent:share(tally.box.right,judgedBoxes),accuracyWithPartialPercent:share(tally.box.right+tally.box.partial,judgedBoxes)}}));
}
