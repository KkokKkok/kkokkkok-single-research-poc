// Keeps the tools loaded between photos: one resident process each for OCR and for the grounding
// environment (detector and segmenter), started here and ended with this process.
// The workers run scripts/worker-server.py, which calls the same functions as the one-shot scripts
// (ocr.py extract, detect.py detect, segment.py segment) with the same input, so what a tool answers
// is unchanged. What changes is that Python, the libraries and the model are loaded once, not per call:
// measured 2026-12-03 on this machine, OCR 33 s -> 14 s, two detector phrases 28 s -> 14 s, masks 17 s -> 10 s.
// How a call reaches a worker is adapters.mjs runPython: it goes to <KIND>_URL when that is set. This
// module sets OCR_URL / GROUNDING_URL once a worker has answered a warm-up request, and removes it if
// the worker ends, so before and after that calls start a process per call, as they always did.
// A URL already set (a worker someone else runs, docker/compose.yaml) is left alone.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { root,pythonPath,sharp } from './config.mjs';
import { toolEnv,workerUrl } from './adapters.mjs';

const freePort=()=>new Promise((accept,reject)=>{const probe=createServer();probe.on('error',reject);probe.listen(0,'127.0.0.1',()=>{const {port}=probe.address();probe.close(()=>accept(port));});});
const post=async(url,body,timeout)=>{const response=await fetch(`${url}/run`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(timeout)});if(!response.ok)throw new Error(`worker ${response.status}`);await response.arrayBuffer();};
// One small request per model, so the first photo does not pay for loading it.
const WARM_UP={
  ocr:async(url,image)=>post(url,{image},300000),
  features:async(url,image)=>post(url,{image},300000),
  grounding:async(url,image)=>{await post(url,{image,queries:[{cueId:'warm',query:'object'}]},300000);await post(url,{image,boxes:[{id:'warm',bbox:[0.25,0.25,0.75,0.75]}],maskSide:64},300000);},
};
const children=new Set();
let hooked=false;
export const stopToolWorkers=()=>{for(const child of [...children])child.kill();};

// Resolves when every worker is ready or has given up: {ocr:true|false, grounding:true|false, ...}.
// The features worker is started only where its Python is named (FEATURES_PYTHON): it is an optional tool.
export async function startToolWorkers({kinds=['ocr','grounding',...(process.env.FEATURES_PYTHON?['features']:[])],log=()=>{},warm=true}={}){
  if(!hooked){hooked=true;process.on('exit',stopToolWorkers);}
  const image=(await sharp({create:{width:320,height:320,channels:3,background:{r:128,g:128,b:128}}}).jpeg().toBuffer()).toString('base64');
  const ready={};
  await Promise.all(kinds.map(async kind=>{
    const name=`${kind.toUpperCase()}_URL`;
    if(workerUrl(kind)){ready[kind]=true;return;}
    const started=Date.now(),seconds=()=>Math.round((Date.now()-started)/100)/10;
    let child=null;
    try{
      const port=await freePort(),url=`http://127.0.0.1:${port}`;
      // The worker watches this process and ends when it does, also when it is killed.
      child=spawn(pythonPath(kind),['-B','-X','utf8',resolve(root,'scripts','worker-server.py'),kind,'--port',String(port),'--parent-pid',String(process.pid)],{env:toolEnv(kind),windowsHide:true,stdio:'ignore'});
      children.add(child);
      let ended=false;
      const gone=new Promise(done=>{const end=()=>{ended=true;children.delete(child);if(process.env[name]===url){delete process.env[name];log({toolWorker:kind,state:'ended'});}done();};child.on('exit',end);child.on('error',end);});
      const up=async()=>{for(;;){if(ended)throw new Error('worker ended');try{if((await fetch(`${url}/health`,{signal:AbortSignal.timeout(2000)})).ok)return;}catch{}if(Date.now()-started>120000)throw new Error('worker did not start');await new Promise(wait=>setTimeout(wait,250));}};
      await Promise.race([up(),gone.then(()=>{throw new Error('worker ended');})]);
      if(warm)await Promise.race([WARM_UP[kind](url,image),gone.then(()=>{throw new Error('worker ended');})]);
      process.env[name]=url;ready[kind]=true;log({toolWorker:kind,state:'ready',seconds:seconds()});
    }catch(error){
      child?.kill();ready[kind]=false;log({toolWorker:kind,state:'unavailable',reason:String(error?.message||error).slice(0,80),seconds:seconds()});
    }
  }));
  return ready;
}
