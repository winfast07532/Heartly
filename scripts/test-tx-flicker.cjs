// Browser test: repeated saves/renders must not rebuild the recent-transactions list (which replays its animation).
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
  await page.goto('http://127.0.0.1:9755/index.html');await page.waitForLoadState('load');
  const r=await page.evaluate(()=>{
    txLog=[{ts:Date.now()-60000,type:'earn',icon:'💕',title:'Read a letter',amt:'+10'},{ts:Date.now()-120000,type:'spend',icon:'🛒',title:'Bought a theme',amt:'-100'}];
    renderTxHistory();
    const list=document.getElementById('tx-list');const firstRow=list.querySelector('.tx-item');
    for(let i=0;i<20;i++)renderTxHistory();                 // twenty saves in a row
    const same=list.querySelector('.tx-item')===firstRow;   // same DOM node = no rebuild = no flicker
    txLog.unshift({ts:Date.now(),type:'earn',icon:'🎮',title:'Played a game',amt:'+5'});renderTxHistory();
    return {same,rows:list.querySelectorAll('.tx-item').length,rebuiltOnChange:list.querySelector('.tx-item')!==firstRow};
  });
  assert.equal(r.same,true,'unchanged history is not rebuilt');
  assert.equal(r.rows,3,'a new transaction still shows up');
  assert.equal(r.rebuiltOnChange,true,'changed history is rebuilt');
  assert.deepEqual(errors,[],'no page errors');
  console.log('PASS: the transactions list only changes when its contents change.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e.message||e);process.exit(1)});
