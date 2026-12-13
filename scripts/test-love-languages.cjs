// Browser test: duplicated love languages in the cloud are cleaned up, edited values survive, and opening the profile
// before the cloud state arrives no longer adds another set.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..'),M=require(root+'/js/state-merge.js');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};
const NAMES=[['Words of Affirmation',85],['Quality Time',72],['Acts of Service',60],['Receiving Gifts',48],['Physical Touch',35]];
const copy=(v)=>NAMES.map(([name,d])=>({name,color:'x',default:d,value:name==='Quality Time'?v:d}));
async function run(browser,name,{copies,openProfileEarly}){
  const langs=[];for(let i=0;i<copies;i++)langs.push(...copy(i===3?90:72)); // one copy carries Ana's edit (Quality Time = 90)
  const cloud={id:'heartly-couple',updated_at:new Date().toISOString(),data:{ptsVal:900,petWalletTotal:0,totalPtsEarned:900,hasSeenWelcome:true,currentLoveLangs:langs}};
  const ctx=await browser.newContext({viewport:{width:390,height:844}});
  await ctx.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.hostname==='cdn.jsdelivr.net')return route.fulfill({contentType:'application/javascript',body:`window.supabase={createClient(){return {auth:{async getSession(){return {data:{session:{access_token:'t'}}}},async refreshSession(){return {}}},async rpc(n,a){if(n==='heartly_save_state')return (await fetch('/__save',{method:'POST',body:JSON.stringify(a)})).json();return {data:'ana',error:null}},storage:{from(){return {async upload(){return {error:null}},async download(){return {data:null,error:{message:'x'}}}}}},from(){let c='';return {select(x){c=x;return this},eq(){return this},async maybeSingle(){return (await fetch('/__db?cols='+encodeURIComponent(c))).json()}}},channel(){return {on(){return this},subscribe(cb){queueMicrotask(()=>cb('SUBSCRIBED'));return this}}}};}};`});
    if(u.hostname!=='127.0.0.1')return route.abort();
    if(u.pathname==='/__save'){const a=JSON.parse(route.request().postData());cloud.data=M.state(a.base_data,a.next_data,cloud.data);cloud.updated_at=new Date().toISOString();return route.fulfill({json:{data:cloud,error:null}});}
    if(u.pathname==='/__db')return route.fulfill({json:{data:u.searchParams.get('cols')==='updated_at'?{updated_at:cloud.updated_at}:cloud,error:null}});
    try{const f=path.resolve(root,u.pathname.slice(1));if(!f.startsWith(root+path.sep))throw Error();return route.fulfill({body:fs.readFileSync(f),contentType:mime[path.extname(f)]||'application/octet-stream'});}catch(_){return route.fulfill({status:404,body:''});}
  });
  const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:9755/index.html');
  await page.evaluate(async(early)=>{currentUser='ana';checkAchievements=()=>{};triggerAllUIRenders=()=>{};refreshStreakUI=()=>{};if(early)loadLoveLanguages();await initSync();for(const id of ['LOGIN','splash','INTRO'])document.getElementById(id).style.display='none';},openProfileEarly);
  for(let i=0;i<60;i++){await new Promise(r=>setTimeout(r,100));if(await page.evaluate(()=>!_isPushing&&!_pushQueued&&_realDataConfirmed))if(i>25)break;}
  await new Promise(r=>setTimeout(r,1500));
  const mem=await page.evaluate(()=>currentLoveLangs.map(l=>l.name+'='+l.value));
  const cl=cloud.data.currentLoveLangs.map(l=>l.name+'='+l.value);
  console.log(name.padEnd(36),'memory',mem.length,'cloud',cl.length,errors.length?errors:'');
  assert.equal(mem.length,5,name+': 5 entries in the app');
  assert.equal(new Set(cloud.data.currentLoveLangs.map(l=>l.name)).size,5,name+': one entry per language in the cloud');
  assert.equal(cl.length,5,name+': cloud list cleaned to 5');
  if(copies>1)assert(cl.includes('Quality Time=90'),name+': the edited value was kept');
  assert.deepEqual(errors,[],name+': no page errors');
  await ctx.close();
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
  await run(browser,'12 copies in the cloud',{copies:12,openProfileEarly:false});
  await run(browser,'clean cloud, profile opens early',{copies:1,openProfileEarly:true});
  await run(browser,'12 copies, profile opens early',{copies:12,openProfileEarly:true});
  console.log('PASS: love languages are deduplicated, edits survive, and no new copies are added.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e.message||e);process.exit(1)});
