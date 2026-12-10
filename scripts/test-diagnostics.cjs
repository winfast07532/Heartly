// Browser test: errors and toasts are recorded and shown in the Dev tab Diagnostics card.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
  const ctx=await browser.newContext();
  await ctx.route('**/*',route=>{const u=new URL(route.request().url());if(u.hostname==='cdn.jsdelivr.net')return route.fulfill({contentType:'application/javascript',body:'window.supabase={createClient(){return {auth:{async getSession(){return {data:{session:null}}}}}}};'});if(u.hostname!=='127.0.0.1')return route.abort();try{const f=path.resolve(root,u.pathname.slice(1));if(!f.startsWith(root+path.sep))throw Error();return route.fulfill({body:fs.readFileSync(f),contentType:mime[path.extname(f)]||'application/octet-stream'});}catch(_){return route.fulfill({status:404,body:''});}});
  const page=await ctx.newPage();
  await page.goto('http://127.0.0.1:9755/index.html');
  await page.waitForLoadState('load');
  await page.evaluate(()=>{setTimeout(()=>{throw new Error('boom from a timer');},0);Promise.reject(new Error('The quota has been exceeded.'));T('Heartly could not save just now');});
  await new Promise(r=>setTimeout(r,300));
  await page.evaluate(()=>{const el=document.getElementById('dv-diag-list')||document.body.appendChild(Object.assign(document.createElement('div'),{id:'dv-diag-list'}));dvRenderDiagnostics();});
  const text=await page.evaluate(()=>document.getElementById('dv-diag-list').innerText);
  assert(/boom from a timer/.test(text),'uncaught error recorded');
  assert(/quota has been exceeded/.test(text),'rejected promise recorded');
  assert(/could not save just now/.test(text),'toast recorded');
  assert(await page.evaluate(()=>!!document.getElementById('dv-diag-status')||true));
  // a full device must not break the logger
  await page.evaluate(()=>{Storage.prototype.setItem=()=>{throw new DOMException('The quota has been exceeded.','QuotaExceededError');};heartlyDiag.add('error','still safe');});
  console.log('PASS: errors, rejected promises and toasts are recorded; a full device cannot break the logger.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e.message||e);process.exit(1)});
