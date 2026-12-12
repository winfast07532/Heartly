/* ═══════════════════════════════════════════════════
   HEARTLY SYNC — real-time cross-device sync (Ana ↔ Robert)
   Backed by Supabase. Does NOT change the data model —
   it just moves the exact same JSON blob that saveState()
   already builds into a shared cloud row, and pushes/pulls
   it in real time via Supabase Realtime.

   Load order requirement: this file must load AFTER
   state.js (needs applyState/saveState) and AFTER the
   Supabase JS CDN script, and BEFORE login.js runs doLogin.
═══════════════════════════════════════════════════ */

const SUPABASE_URL = 'https://kwtcdaapoqknerwvplze.supabase.co';
const SUPABASE_KEY = 'sb_publishable_uQzy4bdgclCGitmi0lEiyw_zralr47Z';
const SYNC_ROW_ID  = 'heartly-couple'; // fixed id — single shared row for the two of you
const SYNC_TABLE   = 'couple_state';
const LOCAL_KEY    = 'heartly_v1'; // must match STORAGE_KEY in state.js

// Big pictures travel as small references (js/media.js). If that script is missing the app still works, inline as before.
const Media = window.HeartlyMedia || { encodeState: async s => s, decodeState: async s => s, hasInlineMedia: () => false, attach(){} };
let _mediaMigrationTried = false;

let _sb = null;
let _channel = null;
let _applyingRemote = false; // guard: don't re-push while applying an incoming update
let _lastPushedAt = 0;       // guard: don't re-apply the echo of our OWN write
let _lastAppliedUpdatedAt = null; // guard: don't re-apply/re-toast unchanged data on refocus
let _syncReady = false;
let _initialSyncCompleted = false; // "we stopped WAITING" — timeout can set this
let _realDataConfirmed = false;    // "we actually know what's in the cloud" — ONLY a real pull success sets this. THIS is what's allowed to gate pushRemoteState.
let _lastPullTime = 0;
let _initPromise = null;
let _isPushing = false;
let _pushQueued = false; // was: the actual stale stateObj — see _flushPendingPushIfAny for why that was unsafe
let _conflictNoticeShown=false;
let _syncBase=null,_syncDirty=false,_editVersion=0,_syncConflict=false,_pendingStateWrite=null;
let _pushGeneration=0,_retryTimer=null,_retryDelay=0,_lastFailToast=0;
const DIRTY_KEY='heartly_unsynced',BASE_KEY='heartly_sync_base';
// Edits are flagged on disk too: if a save fails (offline, timeout) and the app is reloaded before it
// retries, the next startup merges those edits into the cloud copy instead of overwriting them.
window.heartlyMarkDirty=()=>{_syncDirty=true;_editVersion++;};
function _flagUnsynced(){try{localStorage.setItem(DIRTY_KEY,'1');}catch(_){}}
// Closing the app with edits not yet saved counts as unsynced work too.
window.addEventListener('pagehide',()=>{if(_syncDirty||_pushQueued||_isPushing||_pendingStateWrite)_flagUnsynced();});
// Phone browsers allow only ~5 MB of localStorage, and the shared state used to carry ~1 MB of pictures. Writes here
// must never throw into the sync code (a full device used to turn a successful cloud save into a "could not save" error),
// and the copies that are only a convenience (conflict archive, synced base) give way first when space runs out.
const _DISPOSABLE_KEYS=['heartly_conflict_archive','heartly_unsynced_conflict',BASE_KEY];
function _safeSetLocal(key,value){
  try{localStorage.setItem(key,value);return true;}catch(_){}
  for(const k of _DISPOSABLE_KEYS){
    if(k===key)continue;
    try{localStorage.removeItem(k);}catch(__){}
    try{localStorage.setItem(key,value);return true;}catch(___){}
  }
  console.warn('[Heartly sync] device storage is full — could not cache',key);
  return false;
}
window.heartlySafeSetLocal=_safeSetLocal;
function _persistBase(){
  try{
    const json=JSON.stringify(_syncBase);
    // The base is only used for startup recovery; skip it when it is large (an old row that still held pictures).
    if(json.length>300000){localStorage.removeItem(BASE_KEY);return;}
    _safeSetLocal(BASE_KEY,json);
  }catch(_){}
}
// Free space left behind by older versions (full-size archives and bases written while pictures were still inline).
(function _trimOldCaches(){
  try{for(const k of ['heartly_conflict_archive','heartly_unsynced_conflict',BASE_KEY]){const v=localStorage.getItem(k);if(v&&v.length>300000)localStorage.removeItem(k);}}catch(_){}
})();
// Startup recovery for content that never reached the cloud (a letter written while a save was failing, then the app
// was reloaded). It is ADDITIVE ONLY: the cloud copy is the truth, and the only thing carried over from this device
// is list items that exist locally but are in neither the last synced copy nor the cloud. It can never delete,
// overwrite or change a value (points, pet, shop flags, settings), so a blank, stale or damaged local snapshot
// cannot hurt the shared data. An earlier version merged the whole state and could do exactly that.
const _MERGE_SKIP_LISTS=new Set(['txLog','ptsLog']);
function _itemKey(item){return item&&typeof item==='object'&&item.id!==undefined&&item.id!==null?'id:'+item.id:'json:'+JSON.stringify(item);}
function _additions(remoteList,localList,baseList,prepend){
  if(!Array.isArray(remoteList)||!Array.isArray(localList))return null;
  const known=new Set([...remoteList,...(Array.isArray(baseList)?baseList:[])].map(_itemKey));
  const added=localList.filter(item=>item&&typeof item==='object'&&!known.has(_itemKey(item)));
  return added.length?(prepend?[...added,...remoteList]:[...remoteList,...added]):null;
}
async function _mergeUnsyncedLocal(remote){
  try{
    if(localStorage.getItem(DIRTY_KEY)!=='1')return null;
    const base=JSON.parse(localStorage.getItem(BASE_KEY)||'null'),local=JSON.parse(localStorage.getItem(LOCAL_KEY)||'null');
    if(!base||!local)return null;
    let out=null;
    const put=(target,key,list)=>{if(!list)return;if(!out)out=structuredClone(remote);(target==='ED'?(out.ED=out.ED||{}):out)[key]=list;};
    for(const key of Object.keys(local)){
      if(_MERGE_SKIP_LISTS.has(key)||!Array.isArray(local[key]))continue;
      put('top',key,_additions(remote[key],local[key],base[key],key==='sentLetters'));
    }
    if(local.ED&&typeof local.ED==='object')for(const key of Object.keys(local.ED))put('ED',key,_additions(remote.ED&&remote.ED[key],local.ED[key],base.ED&&base.ED[key],false));
    return out; // null when there is nothing to recover
  }catch(e){console.warn('[Heartly sync] could not recover unsynced local edits —',e);return null;}
}
// A failed save used to be swallowed until the next edit. Keep the pending request, retry with backoff and say why.
// "Could not reach the cloud" used to be shown for every kind of failure, including server rejections and an
// expired sign-in, which made real problems look like connection trouble. Now the message matches the cause.
function _describeFailure(message){
  const m=String(message||'');
  if(m.includes('HEARTLY_REFRESH_REQUIRED'))return {kind:'refresh',text:'Please close and reopen Heartly to keep saving.'};
  if(/sign in to heartly|jwt|not authenticated|invalid claim|token/i.test(m))return {kind:'auth',text:'Your sign-in expired. Reconnecting and retrying…'};
  if(/quota/i.test(m))return {kind:'storage',text:'This device is low on storage, so Heartly could not keep a local copy. Your changes are still saved to the cloud.'};
  if(!m||/failed to fetch|networkerror|network request failed|load failed|timed out|aborted|offline/i.test(m))return {kind:'network',text:'Could not reach the cloud. Your changes are kept on this device and will retry.'};
  return {kind:'server',text:'Heartly could not save just now ('+m.slice(0,90)+'). Your changes are kept on this device and will retry.'};
}
function _handlePushFailure(message){
  const why=_describeFailure(message);
  _flagUnsynced();
  window.heartlyLastSyncError={at:Date.now(),kind:why.kind,message:String(message||'')};
  if(window.heartlyDiag)window.heartlyDiag.add('sync',why.kind+': '+String(message||''));
  updateSyncIndicator('offline');
  console.warn('[Heartly sync] save failed ('+why.kind+') —',message);
  _retryDelay=why.kind==='auth'&&!_retryDelay?1500:Math.min((_retryDelay||2500)*2,60000);
  if(why.kind==='auth'&&_sb)_sb.auth.refreshSession().catch(()=>{});
  clearTimeout(_retryTimer);
  _retryTimer=setTimeout(()=>{if(_syncDirty&&typeof saveState==='function')saveState(true);},_retryDelay);
  if(typeof T==='function'&&Date.now()-_lastFailToast>60000){_lastFailToast=Date.now();T(why.text);}
}
// Same-field edits from two devices are merged automatically (see state-merge.js), so a real conflict is now rare:
// only "points already spent on another device". Never block the app or show a warning: keep a private copy of
// this device's unsynced state, reload the latest cloud save and carry on.
function recoverFromSaveConflict(snapshot,message){
  try{_safeSetLocal('heartly_conflict_archive',JSON.stringify({at:Date.now(),data:Media.slim(snapshot),message}));}catch(_){}
  document.getElementById('save-conflict')?.remove();
  _syncConflict=false;_pendingStateWrite=null;_pushQueued=false;
  setTimeout(async()=>{
    _syncDirty=false;clearTimeout(_saveTimer);_lastAppliedUpdatedAt=null;
    await _pullRemoteState(true);
    if(typeof T==='function')T('Updated with the latest from Heartly.');
  },300);
}


// Flushes any push that got queued (via pushRemoteState) while we
// didn't yet know what was really in the cloud.
//
// BUG (fixed): this used to store and later push the EXACT stateObj
// object captured at the moment saveState() first ran — built from
// whatever local vars were in memory BEFORE the real remote data
// ever got merged in via applyState(). By the time this flushed
// (right after a successful pull), the real data had already been
// applied — but this then pushed the old stale pre-merge object
// straight over it anyway, silently re-clobbering it a second time.
// Now this just remembers THAT a save was requested, and re-runs
// saveState() fresh — which rebuilds the object from current
// in-memory state, correctly reflecting whatever applyState() just
// merged in.
function _flushPendingPushIfAny(){
  if(_pushQueued && !_isPushing){
    _pushQueued = false;
    if(typeof saveState === 'function') saveState();
  }
}

function updateSyncIndicator(status){
  if(typeof window.pixelArtDidSync === 'function') window.pixelArtDidSync(status);
  const el = document.getElementById('sync-dot');
  if(!el) return;
  el.className = 'sync-dot ' + status;
  if(status === 'syncing'){
    el.title = 'Syncing...';
  } else if(status === 'offline'){
    el.title = 'Not synced' + (window.heartlyLastSyncError ? ' — ' + window.heartlyLastSyncError.kind + ': ' + window.heartlyLastSyncError.message.slice(0,120) : ' — connection issue');
  } else if(status === 'synced'){
    el.title = 'Synced';
    clearTimeout(window._syncDotTimeout);
    window._syncDotTimeout = setTimeout(() => {
      el.className = 'sync-dot';
    }, 2000);
  }
}

function initSync(){
  if(_initPromise) return _initPromise;
  if(typeof window.supabase === 'undefined' || !window.supabase.createClient){
    console.warn('[Heartly sync] Supabase library not loaded — running offline-only.');
    _initialSyncCompleted = true;
    _initPromise = Promise.resolve();
    return _initPromise;
  }
  _sb = _sb || window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
  Media.attach(_sb);
  _syncReady = true;
  console.log('[Heartly sync] initializing…');
  updateSyncIndicator('syncing');

  _initPromise = new Promise((resolve) => {
    let resolved = false;
    const timeout = setTimeout(() => {
      if(!resolved) {
        resolved = true;
        _initialSyncCompleted = true; // stop making the caller wait —
        // but do NOT set _realDataConfirmed here. This used to be the
        // same flag, which was the actual bug: on a slow pull (cold
        // connection, spotty mobile network — completely normal, not
        // an edge case), this timeout fired, and pushRemoteState()
        // treated "we stopped waiting" as "we know what's in the
        // cloud" and pushed immediately. checkAndUpdateStreak() runs
        // on every single login right after this and calls
        // saveState() — so on any slow-pull login, the device's
        // still-default local state got pushed straight over the
        // real shared row. That is what "every refresh erases the
        // data" actually was. Now: the app can proceed and render
        // locally without hanging, but nothing pushes to the cloud
        // until a pull has genuinely succeeded — the 15s poll
        // fallback below keeps retrying in the background.
        console.warn('[Heartly sync] initial pull timed out — proceeding locally, pushes stay queued until a real pull succeeds');
        updateSyncIndicator('offline');
        _subscribeToRemote();
        resolve();
      }
    }, 12000); // was 3.5s, then 6s — real mobile networks + a Realtime handshake + first-time picture download exceed that

    _pullRemoteState(true).then(() => {
      _initialSyncCompleted = true;
      if(!resolved){
        resolved = true;
        clearTimeout(timeout);
        _subscribeToRemote();
        resolve();
      }
    }).catch(err => {
      console.warn('[Heartly sync] initial pull promise rejected —', err);
      _initialSyncCompleted = true;
      // NOTE: intentionally NOT calling _flushPendingPushIfAny() or
      // setting _realDataConfirmed here — the pull actually failed,
      // so we still don't know what's in the cloud. Same reasoning
      // as the timeout branch above.
      if(!resolved){
        resolved = true;
        clearTimeout(timeout);
        _subscribeToRemote();
        resolve();
      }
    });
  });

  // Realtime websockets get silently dropped when a phone locks/backgrounds
  // (very common for iOS PWAs). There's no reliable "reconnected" event we
  // can trust, so just re-pull whenever the app becomes visible/focused
  // again — cheap, and guarantees you never get stuck stale until reload.
  document.addEventListener('visibilitychange', () => {
    if(document.visibilityState === 'visible' && _syncReady) _pullRemoteState(false);
  });
  window.addEventListener('focus', () => {
    if(_syncReady) _pullRemoteState(false);
  });

  // Always-on periodic fallback polling (every 15 seconds) to ensure devices stay synced
  // even if WebSockets are blocked, drop, or if Supabase Replication is disabled in the dashboard.
  if(!window._heartlyPollFallback){
    window._heartlyPollFallback = setInterval(() => _pullRemoteState(false), 15000);
  }

  return _initPromise;
}

async function _pullRemoteState(force = false){
  if(!force && (Date.now() - _lastPullTime) < 5000){
    console.log('[Heartly sync] skipping pull — throttled');
    return;
  }
  _lastPullTime = Date.now();
  updateSyncIndicator('syncing');
  const pullGeneration=_pushGeneration;
  try {
    // Idle polls only ask for the timestamp; the full row is downloaded only when it has changed.
    if(!force&&_realDataConfirmed&&_lastAppliedUpdatedAt&&!_syncDirty&&!_isPushing){
      const {data:head,error:headError}=await _sb.from(SYNC_TABLE).select('updated_at').eq('id',SYNC_ROW_ID).maybeSingle();
      if(!headError&&head&&head.updated_at===_lastAppliedUpdatedAt){updateSyncIndicator('synced');_flushPendingPushIfAny();return;}
    }
    const { data, error } = await _sb
      .from(SYNC_TABLE)
      .select('data, updated_by, updated_at')
      .eq('id', SYNC_ROW_ID)
      .maybeSingle();

    if(error){
      console.warn('[Heartly sync] pull failed —', error.message, error);
      updateSyncIndicator('offline');
      return;
    }

    // A save started or finished while this download was in flight, so the row may predate it. Applying it
    // would put the old lists (without the letter just sent) back on screen and into the local cache.
    if(pullGeneration!==_pushGeneration||_isPushing){_lastPullTime=0;return;}
    if(data&&data.updated_at&&_lastAppliedUpdatedAt&&Date.parse(data.updated_at)<Date.parse(_lastAppliedUpdatedAt))return;

    if(data && data.data){
      if(data.updated_at && data.updated_at === _lastAppliedUpdatedAt){
        _realDataConfirmed = true;
        updateSyncIndicator('synced');
        _flushPendingPushIfAny();
        return; // nothing changed since we last applied this — skip (e.g. just refocused the tab)
      }
      console.log('[Heartly sync] pulled remote state, last updated by', data.updated_by || '(unknown)');
      const applied = await _applyIncoming(data.data, data.updated_by, data.updated_at);
      if(!applied){updateSyncIndicator('offline');return;} // pictures could not be loaded: apply nothing, confirm nothing
      _realDataConfirmed = true;
      // One-time migration: a row that still holds inline pictures is rewritten with references by the next save.
      if(!_mediaMigrationTried&&Media.hasInlineMedia(data.data)){_mediaMigrationTried=true;setTimeout(()=>{if(typeof saveState==='function')saveState();},800);}
      if(!_conflictNoticeShown){_conflictNoticeShown=true;try{const copy=localStorage.getItem('heartly_unsynced_conflict');if(copy){localStorage.setItem('heartly_conflict_archive',copy);localStorage.removeItem('heartly_unsynced_conflict');}document.getElementById('save-conflict')?.remove();_syncConflict=false;}catch(_){}}
      updateSyncIndicator('synced');
      _flushPendingPushIfAny();
    } else {
      // No shared row yet — this is the very first device to sync.
      // Seed the cloud with whatever's already on this device.
      // _realDataConfirmed must be set BEFORE calling _pushLocalNow():
      // that goes through the normal pushRemoteState() gate, which
      // would otherwise just re-queue itself forever, since nothing
      // else will ever flip this flag in a true "no row yet" case.
      console.log('[Heartly sync] no remote row yet — seeding from local state');
      _realDataConfirmed = true;
      await _pushLocalNow();
      updateSyncIndicator('synced');
      _flushPendingPushIfAny();
    }
  } catch(e){
    console.warn('[Heartly sync] pull error —', e);
    updateSyncIndicator('offline');
  }
}

function _subscribeToRemote(){
  _channel = _sb
    .channel('heartly-couple-state')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: SYNC_TABLE, filter: `id=eq.${SYNC_ROW_ID}` },
      (payload) => {
        const incoming = payload.new && payload.new.data;
        if(!incoming) return;

        // Skip if this matches what we already applied
        if(payload.new.updated_at && payload.new.updated_at === _lastAppliedUpdatedAt){
          return;
        }
        if(payload.new.updated_at&&_lastAppliedUpdatedAt&&Date.parse(payload.new.updated_at)<Date.parse(_lastAppliedUpdatedAt))return;

        console.log('[Heartly sync] incoming remote change from', payload.new.updated_by || '(unknown)');
        updateSyncIndicator('syncing');
        _applyIncoming(incoming, payload.new.updated_by, payload.new.updated_at).then(ok => updateSyncIndicator(ok ? 'synced' : 'offline'));
      }
    )
    .subscribe((status, err) => {
      console.log('[Heartly sync] realtime channel status:', status, err || '');
      if(status === 'CHANNEL_ERROR' || status === 'TIMED_OUT'){
        updateSyncIndicator('offline');
      } else if(status === 'SUBSCRIBED'){
        updateSyncIndicator('synced');
      }
    });
}

async function _applyIncoming(dataBlob, updatedBy, updatedAt){
  const blocked=()=>_realDataConfirmed&&updatedBy!=='backup-restore'&&(_syncDirty||_isPushing||_syncConflict)&&updatedBy!=='pet-game';
  if(blocked())return true;
  const petOnly=updatedBy==='pet-game' && _realDataConfirmed && typeof window.petCloudAcknowledged==='function';

  // Pictures live in Storage and are cached per device; load them first so the state is applied whole or not at all.
  let inline=dataBlob,unsyncedWire=null;
  if(!petOnly){
    try{
      unsyncedWire=_realDataConfirmed?null:await _mergeUnsyncedLocal(dataBlob);
      inline=await Media.decodeState(unsyncedWire||dataBlob);
    }catch(e){console.warn('[Heartly sync] could not load saved pictures —',e);return false;}
    if(blocked())return true; // a save started while the pictures were loading
  }
  if(updatedBy==='backup-restore'){_syncDirty=false;_syncConflict=false;_pendingStateWrite=null;document.getElementById('save-conflict')?.remove();}

  // Apply confirmed cloud data only when it cannot replace pending edits.
  // Pending edits are merged by the row-locked save RPC; pet deltas remain live.
  _applyingRemote = true;
  try {
    if(petOnly){
      window.petCloudAcknowledged(dataBlob);
    }else {
      applyState(inline);_syncBase=structuredClone(dataBlob);
      if(unsyncedWire){_syncDirty=true;_pushQueued=true;}
      else if(!_realDataConfirmed){_syncDirty=false;try{localStorage.removeItem(DIRTY_KEY);}catch(_){}}
      _persistBase();
    }
    window.dispatchEvent(new Event('heartly-pet-state'));
    if(!petOnly && typeof window.pixelArtCloudReceived === 'function') window.pixelArtCloudReceived(inline.pixelArtState);
    const cached=petOnly?Object.assign(JSON.parse(localStorage.getItem(LOCAL_KEY)||'{}'),{petState,petWalletTotal,petEarnedTotal,ptsVal,totalPtsEarned}):inline;
    _safeSetLocal(LOCAL_KEY, JSON.stringify(cached));
    if(updatedAt) _lastAppliedUpdatedAt = updatedAt;
  } catch(e){
    console.warn('[Heartly sync] failed to apply incoming state —', e);
  }
  _applyingRemote = false;

  // Best-effort UI refresh so the change is visible without a manual reload
  if(typeof refreshStreakUI === 'function') refreshStreakUI();
  if(typeof refreshPtsChg === 'function') refreshPtsChg();
  if(typeof applyTheme === 'function' && typeof activeTheme !== 'undefined' && activeTheme) applyTheme(activeTheme, null, true);
  const el = document.getElementById('pts-display');
  if(el && typeof ptsVal !== 'undefined') el.textContent = Math.floor(ptsVal).toLocaleString();

  // Re-render UI components with the newly synced state — debounced.
  // The other person's app can write state on lots of small actions in
  // quick succession (reading a message, switching tabs, editing in Dev),
  // and each write used to trigger its own full triggerAllUIRenders() pass
  // immediately. Several card grids re-render their DOM on every call,
  // replaying their .3s fadeUp entrance animation each time — with writes
  // landing seconds apart, that looked/felt like the whole app was
  // "refreshing" every few seconds. Now rapid-fire incoming updates
  // within a short window collapse into a single re-render instead of one
  // per write.
  clearTimeout(window._heartlyRenderDebounce);
  window._heartlyRenderDebounce = setTimeout(() => {
    if(typeof triggerAllUIRenders === 'function') triggerAllUIRenders();
  }, 600);

  // Previously toasted "Synced with Robert/Ana" here on every single
  // incoming update. Since the other person's app pushes state on lots of
  // small actions (marking a message read, switching tabs, etc.), this
  // fired constantly and felt like spam. The sync-dot indicator already
  // communicates live sync status quietly — no toast needed.
  return true;
}

// Called by state.js's saveState() every time it writes to localStorage
async function pushRemoteState(stateObj){
  if(_applyingRemote&&_syncReady){_pushQueued=true;return false;}
  if(!_syncReady || _syncConflict) return false;
  if(!_realDataConfirmed){
    // BUG (fixed): this used to check _initialSyncCompleted, which a
    // timed-out (not actually successful) pull could also set — see
    // the long comment in initSync(). That let a save fire before we
    // ever confirmed what's really in the cloud, pushing local
    // defaults straight over real shared data. _realDataConfirmed
    // only ever becomes true after an actual successful pull.
    _pushQueued = true;
    console.warn('[Heartly sync] push queued — real cloud state not confirmed yet');
    return;
  }
  if(_isPushing){
    _pushQueued = true;
    return;
  }
  
  _isPushing = true;
  _pushGeneration++;
  _lastPushedAt = Date.now();
  updateSyncIndicator('syncing');
  const version=_editVersion;
  try {
    // Pictures go out as small references (js/media.js); encodeState keeps a picture inline if Storage is unreachable.
    const wireNext=await Media.encodeState(stateObj);
    const request=_pendingStateWrite||{base_data:_syncBase||{},next_data:structuredClone(wireNext),request_id:crypto.randomUUID()};
    _pendingStateWrite=request;
    const {data:savedRow,error}=await _sb.rpc('heartly_save_state',request);
    if(error){
      if(error.message?.includes('SAVE_CONFLICT')){_pendingStateWrite=null;recoverFromSaveConflict(getStateSnapshot(),error.message);return false;}
      _handlePushFailure(error.message);return false;
    }
    if(!savedRow?.data)throw Error('Save response is incomplete');
    _pendingStateWrite=null;
    // Anything that needs a network round trip happens first; the result is applied in one synchronous step so an
    // edit made meanwhile is never overwritten (if one slips in, the loop recomputes against the newer state).
    let displayInline=null,savedInline=null,newer=false;
    for(let attempt=0;attempt<3;attempt++){
      const seen=_editVersion,current=getStateSnapshot();
      newer=_editVersion!==version||JSON.stringify(request.next_data)!==JSON.stringify(wireNext);
      let display=savedRow.data;
      if(newer){try{display=HeartlyMerge.state(request.next_data,await Media.encodeState(current),savedRow.data);}catch(e){_syncBase=structuredClone(savedRow.data);_persistBase();recoverFromSaveConflict(current,e.message);return false;}}
      if((current.petState?.revision||0)>(display.petState?.revision||0)){
        display={...display,petState:current.petState,ptsVal:display.ptsVal+current.petWalletTotal-(display.petWalletTotal||0),totalPtsEarned:display.totalPtsEarned+current.petEarnedTotal-(display.petEarnedTotal||0),petWalletTotal:current.petWalletTotal,petEarnedTotal:current.petEarnedTotal,txLog:HeartlyMerge.merge([],display.txLog||[],current.txLog||[],'txLog'),ptsLog:HeartlyMerge.merge([],display.ptsLog||[],current.ptsLog||[],'ptsLog')};
      }
      try{savedInline=await Media.decodeState(savedRow.data);displayInline=display===savedRow.data?savedInline:await Media.decodeState(display);}
      catch(e){console.warn('[Heartly sync] saved, but could not load pictures yet —',e);displayInline=null;}
      if(_editVersion!==seen&&attempt<2)continue;
      break;
    }
    _syncBase=structuredClone(savedRow.data);_persistBase();_retryDelay=0;clearTimeout(_retryTimer);
    if(displayInline){
      _lastAppliedUpdatedAt=savedRow.updated_at;
      _applyingRemote=true;try{applyState(displayInline);_safeSetLocal(LOCAL_KEY,JSON.stringify(displayInline));}finally{_applyingRemote=false;}
    }// else: the next pull applies this row (and retries the picture download); _lastAppliedUpdatedAt is left unset on purpose
    _syncDirty=newer;_pushQueued=newer;if(!newer){try{localStorage.removeItem(DIRTY_KEY);}catch(_){}}
    if(savedInline&&typeof window.pixelArtCloudAcknowledged==='function')window.pixelArtCloudAcknowledged(savedInline.pixelArtState);
    window.dispatchEvent(new Event('heartly-pet-state'));
    if(typeof refreshPtsChg==='function')refreshPtsChg();if(typeof renderTxHistory==='function')renderTxHistory();
    const balance=document.getElementById('pts-display');if(balance)balance.textContent=Math.floor(ptsVal).toLocaleString();
    updateSyncIndicator('synced');return true;
  } catch(e){
    _handlePushFailure(e&&e.message);
    return false;
  } finally {
    _isPushing = false;
    _pushGeneration++;
    // Same staleness fix as _flushPendingPushIfAny: re-run saveState()
    // fresh rather than replaying the stateObj captured whenever this
    // call started queuing.
    if(_pushQueued&&!_syncConflict){
      _pushQueued = false;
      setTimeout(() => { if(typeof saveState === 'function') saveState(); }, 50);
    }
  }
}

async function _pushLocalNow(){
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    if(!raw) return;
    await pushRemoteState(JSON.parse(raw));
  } catch(e){
    console.warn('[Heartly sync] initial seed failed —', e);
  }
}

window.initSync = initSync;
window.pushRemoteState = pushRemoteState;

// Milestone receipts and bonuses are committed once under the shared row lock.
let _milestoneQueue=Promise.resolve();
window.claimGameMilestones=function(game,legacy){
  _milestoneQueue=_milestoneQueue.then(async()=>{
    if(await saveState(true)!==true)return;
    const {data,error}=await _sb.rpc('heartly_claim_game_milestones',{game_name:game,legacy_claims:legacy||{}});
    if(error){T('Milestone reward could not sync. It will be retried next time you play.');return;}
    await _applyIncoming(data.data,'game-milestone',data.updated_at);
    if(data.awarded)T('🏆 +'+data.awarded+' points — shared game milestone!');
  }).catch(error=>console.warn('Milestone sync:',error));
  return _milestoneQueue;
};
