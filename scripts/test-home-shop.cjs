// Browser test for the Storage-backed picture sync (js/media.js + js/sync.js), using a stubbed Supabase.
// Run: PLAYWRIGHT_MODULE=<path to playwright> node scripts/test-media-sync.cjs
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..'),M=require(root+'/js/state-merge.js');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};
const PHOTO='data:image/jpeg;base64,'+'P'.repeat(540000),GRID=Buffer.alloc(350000,7).toString('base64');


const mkCloud=()=>({id:'heartly-couple',data:{ptsVal:5000,petWalletTotal:0,petEarnedTotal:0,totalPtsEarned:5000,hasSeenWelcome:true,
  shopMemoryJar:true,shopMood:true,shopLoveMap:true,shopWishList:true,shopDailyBonus:true,
  petState:{revision:1,pet:{name:'Mochi'},owned:[]},sentLetters:[],ED:{notes:[],letters:[],surprises:[]}},updated_at:new Date().toISOString()});
async function run(browser,name,{seedLocal,decodeFails}){
  const cloud=mkCloud();
  const ctx=await browser.newContext({viewport:{width:390,height:844}});
  if(seedLocal)await ctx.addInitScript(([j])=>localStorage.setItem('heartly_v1',j),[JSON.stringify(cloud.data)]);
  await ctx.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.hostname==='cdn.jsdelivr.net')return route.fulfill({contentType:'application/javascript',body:`window.supabase={createClient(){return {auth:{async getSession(){return {data:{session:{access_token:'t'}}}},async refreshSession(){return {}}},
      async rpc(name,args){if(name==='heartly_save_state')return (await fetch('/__save',{method:'POST',body:JSON.stringify(args)})).json();return {data:'ana',error:null}},
      storage:{from(){return {async upload(){return {error:null}},async download(){return {data:null,error:{message:'none'}}}}}},
      from(){let cols='';return {select(c){cols=c;return this},eq(){return this},async maybeSingle(){return (await fetch('/__db?cols='+encodeURIComponent(cols))).json()}}},
      channel(){return {on(){return this},subscribe(cb){queueMicrotask(()=>cb('SUBSCRIBED'));return this}}}};}};`});
    if(u.hostname!=='127.0.0.1')return route.abort();
    if(u.pathname==='/__save'){const args=JSON.parse(route.request().postData());cloud.data=M.state(args.base_data,args.next_data,cloud.data);cloud.updated_at=new Date().toISOString();return route.fulfill({json:{data:cloud,error:null}});}
    if(u.pathname==='/__db')return route.fulfill({json:{data:u.searchParams.get('cols')==='updated_at'?{updated_at:cloud.updated_at}:cloud,error:null}});
    try{const f=path.resolve(root,u.pathname.slice(1));if(!f.startsWith(root+path.sep))throw Error();return route.fulfill({body:fs.readFileSync(f),contentType:mime[path.extname(f)]||'application/octet-stream'});}catch(_){return route.fulfill({status:404,body:''});}
  });
  const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:9755/index.html');
  // Real startup order: the home page is evaluated once, then cloud state arrives (slowly, or after a timeout).
  await page.evaluate(async()=>{currentUser='ana';checkAchievements=()=>{};refreshStreakUI=()=>{};for(const id of ['LOGIN','splash','INTRO'])document.getElementById(id).style.display='none';applyShopUnlocks();});
  const before=await page.evaluate(()=>document.getElementById('memory-jar-home')?.style.display);
  await page.evaluate(()=>initSync());
  await new Promise(r=>setTimeout(r,2000)); // incoming-state UI refresh is debounced by 600 ms
  const after=await page.evaluate(()=>({jar:document.getElementById('memory-jar-home')?.style.display,mood:document.getElementById('rob-mood-home-card')?.style.display,map:document.getElementById('love-map-home')?.style.display,flag:shopMemoryJar}));
  console.log(name.padEnd(30),'before sync:',before,'| after sync:',JSON.stringify(after),errors.length?errors:'');
  assert.equal(after.flag,true,name+': state has the shop flag');
  assert.equal(after.jar,'block',name+': Memory Jar card shown on home');
  assert.equal(after.mood,'block',name+': Mood card shown on home');
  assert.equal(after.map,'block',name+': Love Map shown on home');
  assert.deepEqual(errors,[],name+': no page errors');
  await ctx.close();
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
  await run(browser,'empty local, cloud arrives',{seedLocal:false});
  await run(browser,'warm local, cloud arrives',{seedLocal:true});
  console.log('PASS: shop items appear on the home page after cloud state arrives.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e.message||e);process.exit(1)});
