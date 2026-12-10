/* ═══════════════════════════════════════════════════
   HEARTLY MEDIA — keeps big base64 blobs out of the shared couple_state row.
   ~97% of the row was two blobs: photoOfDayData.dataUrl and pixelArtState.custom[*].gridBytes.
   On the wire (RPC, cloud row, realtime) each blob is a small reference {"$blob":"<sha256>","n":<length>};
   the text itself lives in the private Supabase Storage bucket "heartly-media" under blobs/<sha256>
   (content-addressed: identical content is stored once, objects are never edited or deleted).
   In memory, in localStorage and in the pixel-art game the state keeps its old inline shape, so no other
   code changes. Both forms are accepted everywhere: inline values pass through untouched, which keeps old
   backups restorable and lets the first save after this update migrate the existing images.
   Load order: before sync.js.
═══════════════════════════════════════════════════ */
(function(root){
  const BUCKET='heartly-media',MIN_BYTES=2048;
  // Paths are walked with '*' standing for "every key of this object".
  const FIELDS=[['photoOfDayData','dataUrl'],['pixelArtState','custom','*','gridBytes']];
  let client=null;const uploaded=new Set(),memory=new Map(),hashMemo=new Map();
  let dbPromise=null;

  // Nothing in here may be able to hang a sync: every device-cache and network step has a deadline.
  const withTimeout=(promise,ms,onTimeout)=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>onTimeout?resolve(onTimeout()):reject(Error('timed out')),ms);
    promise.then(v=>{clearTimeout(timer);resolve(v);},e=>{clearTimeout(timer);reject(e);});
  });
  const isRef=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&typeof v.$blob==='string';
  const isBig=v=>typeof v==='string'&&v.length>=MIN_BYTES;

  async function sha256Hex(text){
    if(hashMemo.has(text))return hashMemo.get(text);
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
    const hex=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    hashMemo.set(text,hex);if(hashMemo.size>8)hashMemo.delete(hashMemo.keys().next().value);
    return hex;
  }

  // Device cache so a blob is downloaded at most once per device. Falls back to memory if IndexedDB is unavailable.
  function openDb(){
    if(dbPromise)return dbPromise;
    dbPromise=withTimeout(new Promise(resolve=>{
      try{
        const req=indexedDB.open('heartly-media',1);
        req.onupgradeneeded=()=>req.result.createObjectStore('blobs');
        req.onsuccess=()=>resolve(req.result);req.onerror=()=>resolve(null);req.onblocked=()=>resolve(null);
      }catch(_){resolve(null);}
    }),3000,()=>null);
    return dbPromise;
  }
  async function cacheGet(hash){
    if(typeof memory.get(hash)==='string')return memory.get(hash);
    const db=await openDb();if(!db)return null;
    return withTimeout(new Promise(resolve=>{try{const r=db.transaction('blobs').objectStore('blobs').get(hash);r.onsuccess=()=>resolve(typeof r.result==='string'?r.result:null);r.onerror=()=>resolve(null);}catch(_){resolve(null);}}),3000,()=>null);
  }
  async function cacheSet(hash,text){
    memory.set(hash,text);if(memory.size>6)memory.delete(memory.keys().next().value);
    const db=await openDb();if(!db)return;
    await withTimeout(new Promise(resolve=>{try{const tx=db.transaction('blobs','readwrite');tx.objectStore('blobs').put(text,hash);tx.oncomplete=tx.onerror=tx.onabort=()=>resolve();}catch(_){resolve();}}),3000,()=>undefined);
  }

  async function upload(hash,text){
    if(uploaded.has(hash))return;
    // A blob that is in this device's cache was either uploaded or downloaded earlier, so it exists in Storage.
    // Without this check every app launch re-uploaded ~1 MB of pictures just to be told they already exist.
    if(await cacheGet(hash)!==null){uploaded.add(hash);return;}
    if(!client)throw Error('media client not attached');
    const {error}=await withTimeout(client.storage.from(BUCKET).upload('blobs/'+hash,new Blob([text],{type:'text/plain'}),{contentType:'text/plain',upsert:false}),30000);
    // "already exists" is success: the object is content-addressed, so it holds exactly this text.
    if(error&&!/already exists|duplicate|resource already|409/i.test(String(error.message||'')+String(error.statusCode||'')+String(error.error||'')))throw error;
    uploaded.add(hash);await cacheSet(hash,text);
  }
  async function download(hash){
    const cached=await cacheGet(hash);if(cached!==null)return cached;
    if(!client)throw Error('media client not attached');
    const {data,error}=await withTimeout(client.storage.from(BUCKET).download('blobs/'+hash),30000);
    if(error||!data)throw Error('Could not load saved picture '+hash.slice(0,8)+': '+(error&&error.message||'missing'));
    const text=await data.text();
    if(await sha256Hex(text)!==hash)throw Error('Saved picture '+hash.slice(0,8)+' failed its integrity check');
    uploaded.add(hash);await cacheSet(hash,text);return text;
  }

  // Copy-on-write rewrite along a path: untouched branches keep their identity, nothing is mutated.
  async function rewrite(node,path,fn){
    if(!path.length)return fn(node);
    if(node===null||typeof node!=='object'||Array.isArray(node))return node;
    const [head,...rest]=path,keys=head==='*'?Object.keys(node):(Object.prototype.hasOwnProperty.call(node,head)?[head]:[]);
    let out=node;
    const results=await Promise.all(keys.map(key=>rewrite(node[key],rest,fn)));
    keys.forEach((key,i)=>{if(results[i]!==node[key]){if(out===node)out={...node};out[key]=results[i];}});
    return out;
  }
  async function rewriteAll(state,fn){let out=state;for(const path of FIELDS)out=await rewrite(out,path,fn);return out;}

  // inline -> reference. If Storage is unavailable the value stays inline, so a save is never blocked or lossy.
  async function encodeState(state){
    return rewriteAll(state,async value=>{
      if(!isBig(value))return value;
      try{const hash=await sha256Hex(value);await upload(hash,value);return {$blob:hash,n:value.length};}
      catch(e){console.warn('[Heartly media] keeping picture inline —',e&&e.message||e);return value;}
    });
  }
  // reference -> inline. Throws if a referenced blob cannot be loaded: callers must not apply a partial state.
  async function decodeState(state){
    return rewriteAll(state,async value=>isRef(value)?download(value.$blob):value);
  }
  function hasInlineMedia(state){
    let found=false;
    const walk=(node,path)=>{
      if(found||node===null||typeof node!=='object'||Array.isArray(node))return;
      if(path.length===1){if(isBig(node[path[0]]))found=true;return;}
      const [head,...rest]=path;
      for(const key of head==='*'?Object.keys(node):[head])walk(node[key],rest);
    };
    for(const path of FIELDS)walk(state,path);
    return found;
  }

  // A copy of the state without the big picture strings, for places that only need the text content
  // (conflict archives): the pictures themselves live in Storage.
  function slim(state){
    const rewriteSync=(node,path)=>{
      if(!path.length)return isBig(node)?undefined:node;
      if(node===null||typeof node!=='object'||Array.isArray(node))return node;
      const [head,...rest]=path,keys=head==='*'?Object.keys(node):(Object.prototype.hasOwnProperty.call(node,head)?[head]:[]);
      let out=node;
      for(const key of keys){const next=rewriteSync(node[key],rest);if(next!==node[key]){if(out===node)out={...node};if(next===undefined)delete out[key];else out[key]=next;}}
      return out;
    };
    let out=state;for(const path of FIELDS)out=rewriteSync(out,path);return out;
  }

  const api={attach(c){client=c;},encodeState,decodeState,hasInlineMedia,isRef,slim,_test:{setCache:(h,t)=>memory.set(h,t),FIELDS}};
  if(typeof module!=='undefined')module.exports=api;else root.HeartlyMedia=api;
})(globalThis);
