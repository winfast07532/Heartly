// Browser test for the Storage-backed picture sync (js/media.js + js/sync.js), using a stubbed Supabase.
// Run: PLAYWRIGHT_MODULE=<path to playwright> node scripts/test-media-sync.cjs
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..'),M=require(root+'/js/state-merge.js');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};
const PHOTO='data:image/jpeg;base64,'+'P'.repeat(540000),GRID=Buffer.alloc(350000,7).toString('base64');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
  let cloud={id:'heartly-couple',data:{ptsVal:500,petWalletTotal:0,totalPtsEarned:500,hasSeenWelcome:true,
     photoOfDayData:{dataUrl:PHOTO,date:'2026-12-01'},pixelArtState:{custom:{custom_c1:{id:'custom_c1',gridBytes:GRID,cols:700,rows:500,colors:{'7':'#aabbcc'},title:'t'}},works:{}},
     sentLetters:[{title:'hi',ts:1,read:false}]},updated_at:new Date().toISOString()};
  const storage=new Map(),saves=[];let storageDown=false;let rowFetches=0,headFetches=0;
  async function boot(ctx){
   await ctx.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.hostname==='cdn.jsdelivr.net')return route.fulfill({contentType:'application/javascript',body:`window.supabase={createClient(){
      return {
        auth:{async getSession(){return {data:{session:{access_token:'verified-test-session'}}}}},
        async rpc(name,args){if(name==='heartly_save_state')return (await fetch('/__save',{method:'POST',body:JSON.stringify(args)})).json();return {data:'ana',error:null}},
        storage:{from(){return {
          async upload(p,blob){const t=await blob.text();return (await fetch('/__storage/'+p,{method:'POST',body:t})).json()},
          async download(p){const r=await fetch('/__storage/'+p);if(r.status!==200)return {data:null,error:{message:'Object not found'}};return {data:new Blob([await r.text()]),error:null}}
        }}},
        from(){let cols='';return {select(c){cols=c;return this},eq(){return this},
          async maybeSingle(){return (await fetch('/__db?cols='+encodeURIComponent(cols))).json()},
          upsert(){return {select(){return this},async single(){return {data:null,error:{message:'no upsert in test'}}}}}}},
        channel(){return {on(){return this},subscribe(cb){queueMicrotask(()=>cb('SUBSCRIBED'));return this}}}
      };}};`});
    if(u.hostname!=='127.0.0.1')return route.abort();
    if(u.pathname.startsWith('/__storage/')){
     const key=u.pathname.slice('/__storage/'.length);
     if(route.request().method()==='POST'){if(storageDown)return route.fulfill({json:{error:{message:'Storage unavailable'}}});if(storage.has(key))return route.fulfill({json:{error:{message:'The resource already exists',statusCode:'409'}}});storage.set(key,route.request().postData());return route.fulfill({json:{error:null}});}
     return storage.has(key)?route.fulfill({body:storage.get(key)}):route.fulfill({status:404,body:''});
    }
    if(u.pathname==='/__save'){
     const args=JSON.parse(route.request().postData());saves.push(args);
     try{cloud.data=M.state(args.base_data,args.next_data,cloud.data);cloud.updated_at=new Date().toISOString();return route.fulfill({json:{data:cloud,error:null}});}catch(e){return route.fulfill({json:{data:null,error:{message:e.message}}});}
    }
    if(u.pathname==='/__db'){
     if(u.searchParams.get('cols')==='updated_at'){headFetches++;return route.fulfill({json:{data:{updated_at:cloud.updated_at},error:null}});}
     rowFetches++;return route.fulfill({json:{data:cloud,error:null}});
    }
    try{const f=path.resolve(root,u.pathname.slice(1));if(!f.startsWith(root+path.sep))throw Error();return route.fulfill({body:fs.readFileSync(f),contentType:mime[path.extname(f)]||'application/octet-stream'});}catch(_){return route.fulfill({status:404,body:''});}
   });
   const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(/Heartly|failed|rror/.test(m.text()))console.log('  [page]',m.text().slice(0,200));});
   await page.goto('http://127.0.0.1:9755/index.html');
   await page.evaluate(async()=>{currentUser='ana';checkAchievements=()=>{};triggerAllUIRenders=()=>{};refreshStreakUI=()=>{};await initSync();for(const id of ['LOGIN','splash','INTRO'])document.getElementById(id).style.display='none';});
   return {page,errors};
  }

  // Device 1: the cloud row still holds inline pictures (pre-migration). The first save must replace them with references.
  const ctx1=await browser.newContext({viewport:{width:390,height:844}});
  const d1=await boot(ctx1);
  assert.equal(await d1.page.evaluate(()=>photoOfDayData.dataUrl.length),PHOTO.length,'device 1 keeps the picture inline in memory');
  // The first-pull migration save fires ~800 ms after the pull; wait until pushes have been quiet for 1.5 s.
  const settle=async page=>{let last=-1,quietSince=Date.now();for(let i=0;i<150;i++){await new Promise(r=>setTimeout(r,100));const busy=await page.evaluate(()=>_isPushing||_pushQueued);if(saves.length!==last||busy){last=saves.length;quietSince=Date.now();}else if(Date.now()-quietSince>1500)return;}};
  await settle(d1.page);
  assert(cloud.data.photoOfDayData.dataUrl.$blob,'cloud row now holds a reference, not the image');
  assert(cloud.data.pixelArtState.custom.custom_c1.gridBytes.$blob,'pixel grid is a reference too');
  assert(JSON.stringify(cloud.data).length<5000,'cloud row is small: '+JSON.stringify(cloud.data).length);
  assert.equal(storage.size,2,'both blobs are in Storage');
  assert.equal(await d1.page.evaluate(()=>photoOfDayData.dataUrl.length),PHOTO.length,'in-memory picture untouched after the save');
  assert.equal(await d1.page.evaluate(()=>sentLetters.length),1);

  // A normal edit now sends a small request and uploads nothing.
  const before=saves.length,sizeBefore=storage.size;
  assert.equal(await d1.page.evaluate(()=>{sentLetters.unshift({id:heartlyNewId(),type:'note',title:'new',ts:2,read:false});return saveState(true);}),true);
  assert.equal(cloud.data.sentLetters.length,2,'new letter is in the cloud');
  assert(JSON.stringify(saves.at(-1)).length<8000,'save payload is small: '+JSON.stringify(saves.at(-1)).length);
  assert.equal(storage.size,sizeBefore);assert(saves.length>before);
  assert.equal(await d1.page.evaluate(()=>sentLetters.length),2,'letter still on screen after the save');

  // Idle polls only ask for the timestamp.
  await d1.page.evaluate(()=>{_lastPullTime=0;return _pullRemoteState(false);});
  const rowsBefore=rowFetches;await d1.page.evaluate(()=>{_lastPullTime=0;return _pullRemoteState(false);});
  assert.equal(rowFetches,rowsBefore,'an unchanged row is not downloaded again');assert(headFetches>0);

  // Device 2: fresh browser, no cache. It must download the references and end up with the real pictures and letters.
  const ctx2=await browser.newContext({viewport:{width:390,height:844}});
  const d2=await boot(ctx2);await settle(d2.page);
  assert.equal(await d2.page.evaluate(()=>photoOfDayData.dataUrl===undefined?-1:photoOfDayData.dataUrl.length),PHOTO.length,'device 2 loaded the picture from Storage');
  assert.equal(await d2.page.evaluate(()=>getStateSnapshot().pixelArtState.custom.custom_c1.gridBytes.length),GRID.length,'device 2 loaded the pixel grid from Storage');
  assert.equal(await d2.page.evaluate(()=>sentLetters.length),2);

  // Storage unreachable on device 2: a save keeps the picture inline instead of losing it or failing.
  storage.clear();storageDown=true;
  assert.equal(await d2.page.evaluate(()=>{photoOfDayData={...photoOfDayData,dataUrl:'N'.repeat(5000)};return saveState(true);}),true);
  assert.equal(typeof cloud.data.photoOfDayData.dataUrl,'string','fallback: inline when Storage is unavailable');
  assert.deepEqual([...d1.errors,...d2.errors],[],'no page errors');
  console.log('PASS: media migration, small saves, light polls, fresh-device load, Storage-down fallback.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});
