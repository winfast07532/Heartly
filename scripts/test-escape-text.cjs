// Browser test: user-typed text containing HTML-like characters is shown literally, not interpreted.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
  const ctx=await browser.newContext();
  await ctx.route('**/*',route=>{const u=new URL(route.request().url());if(u.hostname==='cdn.jsdelivr.net')return route.fulfill({contentType:'application/javascript',body:'window.supabase={createClient(){return {auth:{async getSession(){return {data:{session:null}}}}}}};'});if(u.hostname!=='127.0.0.1')return route.abort();try{const f=path.resolve(root,u.pathname.slice(1));if(!f.startsWith(root+path.sep))throw Error();return route.fulfill({body:fs.readFileSync(f),contentType:mime[path.extname(f)]||'application/octet-stream'});}catch(_){return route.fulfill({status:404,body:''});}});
  const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:9755/index.html');
  await page.waitForLoadState('load');
  const res=await page.evaluate(()=>{
    const tricky=['I <3 you','love<you and more','<b>bold</b>','<img src=x onerror="window.__xss=1">','Tom & "Jerry" \'s'];
    const out={};
    currentUser='robert';showRobertView();
    memoryJarItems=tricky.map(t=>({text:t,date:'d'}));coupleGoalsList=tricky.map(t=>({text:t,done:false}));dateNightIdeas=tricky.slice();
    dvRenderMemoryList();dvRenderGoalsList();dvRenderDateNightList();
    for(const id of ['dv-memory-list','dv-goals-list','dv-datenight-list']){
      const el=document.getElementById(id);
      out[id]={texts:[...el.querySelectorAll('.dv-item-text')].map(e=>e.textContent),tags:el.querySelectorAll('b,img').length};
    }
    out.xss=window.__xss||0;
    return {out,tricky};
  });
  for(const [id,r] of Object.entries(res.out)){ if(id==='xss')continue;
    assert.deepEqual(r.texts,res.tricky,id+': every text shown exactly as typed');
    assert.equal(r.tags,0,id+': no HTML elements created from typed text');
  }
  assert.equal(res.out.xss,0,'typed HTML never runs');
  assert.deepEqual(errors,[],'no page errors');
  console.log('PASS: typed text with <, >, & and quotes is displayed literally.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e.message||e);process.exit(1)});
