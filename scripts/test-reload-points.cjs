// Browser test for the Storage-backed picture sync (js/media.js + js/sync.js), using a stubbed Supabase.
// Run: PLAYWRIGHT_MODULE=<path to playwright> node scripts/test-media-sync.cjs
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..'),M=require(root+'/js/state-merge.js');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};
const PHOTO='data:image/jpeg;base64,'+'P'.repeat(540000),GRID=Buffer.alloc(350000,7).toString('base64');

const mkCloud=()=>({id:'heartly-couple',data:{ptsVal:24929,petWalletTotal:-3980,petEarnedTotal:600,totalPtsEarned:78334,hasSeenWelcome:true,currentStreak:3,
  petState:{revision:179,pet:{name:'Mochi'},owned:[]},shopMemoryJar:true,shopMood:true,sentLetters:[{id:'s1',title:'hi',ts:1,read:false}],ED:{notes:[{l:'n1'}],letters:[{l:'Love Letter 1'},{l:'Love Letter 2'}],surprises:[]}},updated_at:new Date().toISOString()});
async function scenario(browser,name,seed){
  const cloud=mkCloud(),saves=[],conflicts=[];
  const ctx=await browser.newContext({viewport:{width:390,height:844}});
  await ctx.addInitScript(([seedJson])=>{const s=JSON.parse(seedJson);for(const k of Object.keys(s))localStorage.setItem(k,JSON.stringify(s[k])==='undefined'?'':(typeof s[k]==='string'?s[k]:JSON.stringify(s[k])));},[JSON.stringify(seed(cloud.data))]);
  await ctx.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.hostname==='cdn.jsdelivr.net')return route.fulfill({contentType:'application/javascript',body:`window.supabase={createClient(){return {auth:{async getSession(){return {data:{session:{access_token:'t'}}}},async refreshSession(){return {}}},
      async rpc(name,args){if(name==='heartly_save_state')return (await fetch('/__save',{method:'POST',body:JSON.stringify(args)})).json();return {data:'ana',error:null}},
      storage:{from(){return {async upload(){return {error:null}},async download(){return {data:null,error:{message:'none'}}}}}},
      from(){let cols='';return {select(c){cols=c;return this},eq(){return this},async maybeSingle(){return (await fetch('/__db?cols='+encodeURIComponent(cols))).json()}}},
      channel(){return {on(){return this},subscribe(cb){queueMicrotask(()=>cb('SUBSCRIBED'));return this}}}};}};`});
    if(u.hostname!=='127.0.0.1')return route.abort();
    if(u.pathname==='/__save'){
      const args=JSON.parse(route.request().postData());saves.push(args);
      try{const m=M.state(args.base_data,args.next_data,cloud.data);
        if(Number(m.ptsVal)<0)throw Error('SAVE_CONFLICT: points already spent on another device');
        cloud.data=m;cloud.updated_at=new Date().toISOString();return route.fulfill({json:{data:cloud,error:null}});}
      catch(e){conflicts.push(e.message);return route.fulfill({json:{data:null,error:{message:e.message}}});}
    }
    if(u.pathname==='/__db')return route.fulfill({json:{data:u.searchParams.get('cols')==='updated_at'?{updated_at:cloud.updated_at}:cloud,error:null}});
    try{const f=path.resolve(root,u.pathname.slice(1));if(!f.startsWith(root+path.sep))throw Error();return route.fulfill({body:fs.readFileSync(f),contentType:mime[path.extname(f)]||'application/octet-stream'});}catch(_){return route.fulfill({status:404,body:''});}
  });
  const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:9755/index.html');
  await page.evaluate(async()=>{currentUser='ana';checkAchievements=()=>{};triggerAllUIRenders=()=>{};refreshStreakUI=()=>{};await initSync();for(const id of ['LOGIN','splash','INTRO'])document.getElementById(id).style.display='none';saveState();});
  for(let i=0;i<80&&!(saves.length>0&&await page.evaluate(()=>!_isPushing&&!_pushQueued));i++)await new Promise(r=>setTimeout(r,100));
  await new Promise(r=>setTimeout(r,800));
  const mem=await page.evaluate(()=>({pts:ptsVal,wallet:petWalletTotal}));
  console.log(name.padEnd(34),'saves',saves.length,'conflicts',JSON.stringify(conflicts),'| first next ptsVal',saves[0]&&saves[0].next_data.ptsVal,'| cloud ptsVal',cloud.data.ptsVal,'| app ptsVal',mem.pts,errors.length?errors:'');
  assert.deepEqual(conflicts,[],name+': no SAVE_CONFLICT');
  assert.equal(cloud.data.ptsVal,24929,name+': cloud points unchanged');
  assert.equal(cloud.data.shopMemoryJar,true,name+': shop flags unchanged');
  assert(cloud.data.sentLetters.some(x=>x.id==='s1'),name+': existing sent letter kept');
  assert.equal(cloud.data.ED.letters.length,2,name+': library letters kept');
  assert.equal(cloud.data.petWalletTotal,-3980,name+': pet wallet unchanged');
  assert.equal(mem.pts,24929,name+': app points unchanged');
  assert.deepEqual(errors,[],name+': no page errors');
  await ctx.close();return {conflicts,cloud,mem,saves};
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
  const full=d=>JSON.parse(JSON.stringify(d));
  await scenario(browser,'S0 warm local, not flagged',d=>({heartly_v1:full(d)}));
  await scenario(browser,'S1 flagged, base == cloud',d=>({heartly_v1:full(d),heartly_unsynced:'1',heartly_sync_base:full(d)}));
  await scenario(browser,'S2 flagged, stale base',d=>{const b=full(d);b.ptsVal=20000;b.petWalletTotal=-1000;b.totalPtsEarned=70000;b.petState.revision=150;return {heartly_v1:full(d),heartly_unsynced:'1',heartly_sync_base:b};});
  await scenario(browser,'S3 flagged, local lags cloud',d=>{const l=full(d);l.ptsVal=21000;l.petWalletTotal=-1000;l.petState.revision=150;const b=full(l);return {heartly_v1:l,heartly_unsynced:'1',heartly_sync_base:b};});
  await scenario(browser,'S4 flagged, default local (evicted)',d=>({heartly_unsynced:'1',heartly_sync_base:full(d)}));
 await scenario(browser,'S6 flagged, blank local snapshot',d=>({heartly_v1:{ptsVal:0,petWalletTotal:0,sentLetters:[],ED:{notes:[],letters:[],surprises:[]},shopMemoryJar:false,shopMood:false},heartly_unsynced:'1',heartly_sync_base:full(d)}));
 await scenario(browser,'S7 flagged, damaged local',d=>({heartly_v1:{ptsVal:-50,sentLetters:null,ED:null,shopMemoryJar:false},heartly_unsynced:'1',heartly_sync_base:full(d)}));
 // S5: a save really failed last session. The unsynced letter must survive the reload, and points must not move.
  const r5=await scenario(browser,'S5 failed save, unsynced letter',d=>{const l=full(d);l.ptsVal=21000;l.petWalletTotal=-1000;l.petState.revision=150;l.sentLetters=[{id:'s2',title:'unsent-to-cloud',ts:2,read:false},...l.sentLetters];const b=full(l);b.sentLetters=b.sentLetters.slice(1);return {heartly_v1:l,heartly_unsynced:'1',heartly_sync_base:b};});
  assert(r5.cloud.data.sentLetters.some(x=>x.id==='s2'),'S5: the unsynced letter reached the cloud');
  console.log('PASS: reloading with stale local snapshots never changes points; unsynced content is kept.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});
