// Browser test for the Storage-backed picture sync (js/media.js + js/sync.js), using a stubbed Supabase.
// Run: PLAYWRIGHT_MODULE=<path to playwright> node scripts/test-media-sync.cjs
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..'),M=require(root+'/js/state-merge.js');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};

const PHOTO='data:image/jpeg;base64,'+'P'.repeat(800000);
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
  const cloud={id:'heartly-couple',data:{ptsVal:900,petWalletTotal:0,totalPtsEarned:900,hasSeenWelcome:true,photoOfDayData:{dataUrl:PHOTO,date:'d'},sentLetters:[{id:'s1',title:'hi',ts:1,read:false}]},updated_at:new Date().toISOString()};
  const storage=new Map(),toasts=[];
  const ctx=await browser.newContext({viewport:{width:390,height:844}});
  // A phone-sized localStorage: stale 900 KB archive + 800 KB inline base from an older version already fill most of it.
  await ctx.addInitScript(([photo])=>{
    const raw=Storage.prototype.setItem,LIMIT=2400000;
    const used=()=>Object.keys(localStorage).reduce((n,k)=>n+k.length+(localStorage.getItem(k)||'').length,0);
    if(!localStorage.getItem('heartly_v1')){
      raw.call(localStorage,'heartly_v1',JSON.stringify({ptsVal:900,petWalletTotal:0,totalPtsEarned:900,hasSeenWelcome:true,photoOfDayData:{dataUrl:photo,date:'d'},sentLetters:[{id:'s1',title:'hi',ts:1,read:false}]}));
      raw.call(localStorage,'heartly_conflict_archive','A'.repeat(900000));
      raw.call(localStorage,'heartly_sync_base','B'.repeat(800000));
    }
    Storage.prototype.setItem=function(k,v){
      const prev=(this.getItem(k)||'').length+k.length;
      if(used()-prev+k.length+String(v).length>LIMIT){const e=new DOMException('The quota has been exceeded.','QuotaExceededError');throw e;}
      return raw.call(this,k,v);
    };
  },[PHOTO]);
  await ctx.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.hostname==='cdn.jsdelivr.net')return route.fulfill({contentType:'application/javascript',body:`window.supabase={createClient(){return {auth:{async getSession(){return {data:{session:{access_token:'t'}}}},async refreshSession(){return {}}},
      async rpc(name,args){if(name==='heartly_save_state')return (await fetch('/__save',{method:'POST',body:JSON.stringify(args)})).json();return {data:'ana',error:null}},
      storage:{from(){return {async upload(p,blob){const t=await blob.text();return (await fetch('/__storage/'+p,{method:'POST',body:t})).json()},async download(p){const r=await fetch('/__storage/'+p);return r.status!==200?{data:null,error:{message:'none'}}:{data:new Blob([await r.text()]),error:null}}}}},
      from(){let cols='';return {select(c){cols=c;return this},eq(){return this},async maybeSingle(){return (await fetch('/__db?cols='+encodeURIComponent(cols))).json()}}},
      channel(){return {on(){return this},subscribe(cb){queueMicrotask(()=>cb('SUBSCRIBED'));return this}}}};}};`});
    if(u.hostname!=='127.0.0.1')return route.abort();
    if(u.pathname.startsWith('/__storage/')){const key=u.pathname.slice(11);if(route.request().method()==='POST'){if(storage.has(key))return route.fulfill({json:{error:{message:'The resource already exists',statusCode:'409'}}});storage.set(key,route.request().postData());return route.fulfill({json:{error:null}});}return storage.has(key)?route.fulfill({body:storage.get(key)}):route.fulfill({status:404,body:''});}
    if(u.pathname==='/__save'){const args=JSON.parse(route.request().postData());cloud.data=M.state(args.base_data,args.next_data,cloud.data);cloud.updated_at=new Date().toISOString();return route.fulfill({json:{data:cloud,error:null}});}
    if(u.pathname==='/__db')return route.fulfill({json:{data:u.searchParams.get('cols')==='updated_at'?{updated_at:cloud.updated_at}:cloud,error:null}});
    try{const f=path.resolve(root,u.pathname.slice(1));if(!f.startsWith(root+path.sep))throw Error();return route.fulfill({body:fs.readFileSync(f),contentType:mime[path.extname(f)]||'application/octet-stream'});}catch(_){return route.fulfill({status:404,body:''});}
  });
  const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:9755/index.html');
  await page.evaluate(async()=>{window.__toasts=[];const orig=window.T;window.T=function(m){window.__toasts.push(String(m));return orig&&orig.apply(this,arguments);};currentUser='ana';checkAchievements=()=>{};triggerAllUIRenders=()=>{};refreshStreakUI=()=>{};await initSync();for(const id of ['LOGIN','splash','INTRO'])document.getElementById(id).style.display='none';});
  const ok=await page.evaluate(()=>{sentLetters.unshift({id:heartlyNewId(),type:'note',title:'written on a full phone',ts:2,read:false});return saveState(true);});
  await new Promise(r=>setTimeout(r,1500));
  const res=await page.evaluate(()=>({toasts:window.__toasts,archive:(localStorage.getItem('heartly_conflict_archive')||'').length,base:(localStorage.getItem('heartly_sync_base')||'').length,cached:JSON.parse(localStorage.getItem('heartly_v1')||'{}').sentLetters?.length}));
  console.log('result:',JSON.stringify(res),'save returned',ok);
  assert(res.toasts.every(t=>!/quota|could not save|could not reach/i.test(t)),'no storage/save error toast shown: '+JSON.stringify(res.toasts));
  assert(cloud.data.sentLetters.some(l=>l.title==='written on a full phone'),'the letter reached the cloud');
  assert.equal(res.cached,2,'the local cache was still updated (old copies were freed)');
  assert(res.archive<300000&&res.base<300000,'oversized old copies were cleared');
  assert.deepEqual(errors,[],'no page errors');
  console.log('PASS: a nearly-full phone storage no longer shows an error or loses a save.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e.message||e);process.exit(1)});
