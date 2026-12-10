/* ═══════════════════════════════════════════════════
   HEARTLY DIAGNOSTICS — a small on-device log of errors and notices.
   Toasts disappear after ~2 seconds and phone consoles are out of reach, so an error like "quota exceeded" could
   not be read or reported. This keeps the last 40 events (uncaught errors, rejected promises, sync failures and
   every toast) in localStorage and shows them in Dev → Tools → Diagnostics, with a Copy button.
   Load order: first, so it sees errors from every other script.
═══════════════════════════════════════════════════ */
(function(){
  const KEY='heartly_diag_log',MAX=40;
  const read=()=>{try{const v=JSON.parse(localStorage.getItem(KEY)||'[]');return Array.isArray(v)?v:[];}catch(_){return [];}};
  function add(kind,message,where){
    try{
      const list=read();
      list.push({t:new Date().toISOString(),kind,msg:String(message==null?'':message).slice(0,300),where:where?String(where).slice(0,120):undefined});
      while(list.length>MAX)list.shift();
      localStorage.setItem(KEY,JSON.stringify(list));
    }catch(_){} // a full device must never turn the logger into another error
  }
  window.addEventListener('error',e=>add('error',e.message,(e.filename||'').split('/').pop()+':'+e.lineno));
  window.addEventListener('unhandledrejection',e=>add('promise',(e.reason&&e.reason.message)||e.reason));
  // Record every toast too, once utils.js has defined T().
  window.addEventListener('load',()=>{
    const original=window.T;
    if(typeof original==='function'&&!original.__diag){
      const wrapped=function(message){add('toast',String(message).replace(/<[^>]*>/g,''));return original.apply(this,arguments);};
      wrapped.__diag=true;window.T=wrapped;
    }
  });
  const esc=s=>String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
  function render(){
    const box=document.getElementById('dv-diag-list');if(!box)return;
    const list=read().slice().reverse();
    box.innerHTML=list.length?list.map(e=>`<div style="font-size:11px;padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06);word-break:break-word"><span style="color:var(--dev-tx2)">${esc(e.t.replace('T',' ').slice(5,19))} · ${esc(e.kind)}</span><br>${esc(e.msg)}${e.where?` <span style="color:var(--dev-tx2)">(${esc(e.where)})</span>`:''}</div>`).join(''):'<div style="font-size:11px;color:var(--dev-tx2);text-align:center;padding:10px 0">Nothing recorded yet.</div>';
    const status=document.getElementById('dv-diag-status');
    if(status)status.textContent=list.length+' recent event'+(list.length===1?'':'s')+' on this device';
  }
  async function copy(){
    const text=read().map(e=>`${e.t} [${e.kind}] ${e.msg}${e.where?' ('+e.where+')':''}`).join('\n')||'(empty)';
    try{await navigator.clipboard.writeText(text);if(typeof T==='function')T('📋 Copied');}
    catch(_){const ta=document.createElement('textarea');ta.value=text;document.body.appendChild(ta);ta.select();try{document.execCommand('copy');}catch(__){}ta.remove();}
  }
  function clear(){try{localStorage.removeItem(KEY);}catch(_){}render();}
  window.heartlyDiag={add,read};
  window.dvRenderDiagnostics=render;window.dvCopyDiagnostics=copy;window.dvClearDiagnostics=clear;
})();
