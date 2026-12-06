// ═══════════════════════════════════════════════════════════
// Heartly — backup-state
//
// Built after a real incident on 2026-08-25 where the "Reset All
// Data" dev tool overwrote the entire couple_state row (including
// real written letters/notes) with no way to recover it — no
// Supabase backups on the free plan, no usable local copy either.
//
// This function is the fix: an independent, append-only history of
// couple_state that nothing else in the app can ever overwrite,
// mirrored to a private GitHub repo so it doesn't even depend on
// this Supabase project staying healthy.
//
// Actions (POST body: { action, ... }):
//   { action: "run" }                 → take a snapshot now (used by cron AND the "Backup Now" button)
//   { action: "list" }                → last 30 snapshot summaries (for the Dev tab UI)
//   { action: "restore", id: <int> }  → restore a specific snapshot back into couple_state
//                                        (takes a safety snapshot of the CURRENT state first)
//
// Deploy:  supabase functions deploy backup-state --no-verify-jwt
// Schedule (Dashboard → Edge Functions → backup-state → Cron):
//   0 */6 * * *   (every 6 hours)
// Secrets: none required directly — the GitHub token lives in
// Postgres Vault (see migration github_backup_token_vault) and is
// fetched via the get_github_backup_token() RPC, which only
// service_role can call.
// ═══════════════════════════════════════════════════════════

import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const SUPABASE_URL              = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const SYNC_TABLE  = "couple_state";
const SYNC_ROW_ID = "heartly-couple";

const GITHUB_OWNER = "winfast07532";
const GITHUB_REPO  = "heartly-backups";
const GITHUB_BRANCH = "main";

// BUG (fixed): this function is called directly from the browser
// (the Dev tab's Cloud Backups card), exactly like send-push — but
// unlike send-push, it never sent CORS headers. Browsers silently
// discard any cross-origin fetch() response missing
// Access-Control-Allow-Origin, and never even reach this code for
// the preflight OPTIONS request without a matching handler. That's
// the entire "could not load backups / couldn't fetch" error.
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SHOP_FLAG_KEYS = [
  "shopStreakShield", "shopDailyBonus", "shopDailyGiftBox", "shopHotStreak",
  "shopVIPPass", "shopCoupleSong", "shopAnniversaryCard", "shopMemoryJar",
  "shopLoveMap", "shopCountdown", "shopGoodNight", "shopCoupleGoals",
  "shopDateNight", "shopDailyQuestion", "shopPhotoOfDay", "shopLuckySpin",
  "shopPuzzleOfWeek", "shopMood", "shopWishList", "shopWriteToRob",
];

function contentCounts(data: any) {
  const ED = data?.ED || {};
  const shopOwned = SHOP_FLAG_KEYS.filter((k) => !!data?.[k]).length;
  return {
    // Letter Library — the actual written content
    notes: Array.isArray(ED.notes) ? ED.notes.length : 0,
    surprises: Array.isArray(ED.surprises) ? ED.surprises.length : 0,
    letters: Array.isArray(ED.letters) ? ED.letters.length : 0,
    // Progress
    pts: data?.ptsVal ?? null,
    pet: !!data?.petState?.pet,
    petItems: data?.petState?.owned?.length || 0,
    petRevision: data?.petState?.revision || 0,
    streak: data?.currentStreak ?? null,
    bestStreak: data?.bestStreak ?? null,
    achievements: data?.earnedAchievements ? Object.keys(data.earnedAchievements).length : 0,
    // Shop — how many features are owned, out of how many exist
    shopItemsOwned: shopOwned,
    shopItemsTotal: SHOP_FLAG_KEYS.length,
    // Other real content collections
    memories: Array.isArray(data?.memoryJarItems) ? data.memoryJarItems.length : 0,
    goals: Array.isArray(data?.coupleGoalsList) ? data.coupleGoalsList.length : 0,
    dateNightIdeas: Array.isArray(data?.dateNightIdeas) ? data.dateNightIdeas.length : 0,
    sentLetters: Array.isArray(data?.sentLetters) ? data.sentLetters.length : 0,
    loveLangsSet: Array.isArray(data?.currentLoveLangs) && data.currentLoveLangs.length > 0,
  };
}

async function commitToGithub(supabase: any, snapshot: any, takenAt: string) {
  const { data: token, error: tokenErr } = await supabase.rpc("get_github_backup_token");
  if (tokenErr || !token) {
    console.warn("[backup-state] no GitHub token available:", tokenErr?.message);
    return { ok: false, reason: tokenErr?.message || "no token" };
  }

  const safeName = takenAt.replace(/[:.]/g, "-");
  const path = `backups/${safeName}.json`;
  const body = JSON.stringify({ takenAt, counts: contentCounts(snapshot), data: snapshot });
  const b64 = btoa(unescape(encodeURIComponent(body)));

  const res = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${path}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "heartly-backup-function",
      },
      body: JSON.stringify({
        message: `Backup ${takenAt}`,
        content: b64,
        branch: GITHUB_BRANCH,
      }),
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    console.warn("[backup-state] GitHub commit failed:", res.status, errText);
    return { ok: false, reason: `GitHub ${res.status}` };
  }
  // Pictures are stored once, by content hash, in Storage. Mirror any the repo doesn't have yet so a backup
  // never depends on Storage alone. Best effort: a failure here never fails the backup itself.
  try { await mirrorBlobs(supabase, snapshot, token); } catch (e) { console.warn("[backup-state] blob mirror failed:", (e as Error).message); }
  return { ok: true, path };
}

function collectBlobHashes(node: any, out: Set<string>) {
  if (!node || typeof node !== "object") return;
  if (typeof node.$blob === "string" && /^[0-9a-f]{64}$/.test(node.$blob)) { out.add(node.$blob); return; }
  for (const v of Array.isArray(node) ? node : Object.values(node)) collectBlobHashes(v, out);
}

async function mirrorBlobs(supabase: any, snapshot: any, token: string) {
  const hashes = new Set<string>();
  collectBlobHashes(snapshot, hashes);
  const base = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/blobs`;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "heartly-backup-function" };
  for (const hash of hashes) {
    const head = await fetch(`${base}/${hash}.txt?ref=${GITHUB_BRANCH}`, { headers });
    if (head.status === 200) continue;
    if (head.status !== 404) { console.warn("[backup-state] blob check failed:", hash, head.status); continue; }
    const { data: file, error } = await supabase.storage.from("heartly-media").download(`blobs/${hash}`);
    if (error || !file) { console.warn("[backup-state] blob missing in Storage:", hash); continue; }
    const text = await file.text();
    const put = await fetch(`${base}/${hash}.txt`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ message: `Blob ${hash.slice(0, 12)}`, content: btoa(unescape(encodeURIComponent(text))), branch: GITHUB_BRANCH }),
    });
    if (!put.ok) console.warn("[backup-state] blob commit failed:", hash, put.status);
  }
}

async function runBackup(supabase: any, source: string) {
  const { data: row, error } = await supabase
    .from(SYNC_TABLE)
    .select("data")
    .eq("id", SYNC_ROW_ID)
    .maybeSingle();

  if (error || !row?.data) {
    return { ok: false, reason: error?.message || "couple_state row not found" };
  }

  const takenAt = new Date().toISOString();

  const { error: insertErr } = await supabase
    .from("couple_state_backups")
    .insert({ snapshot: row.data, source, taken_at: takenAt });
  if (insertErr) {
    return { ok: false, reason: `db insert failed: ${insertErr.message}` };
  }

  await supabase.rpc("prune_old_backups");

  const github = await commitToGithub(supabase, row.data, takenAt);

  return { ok: true, takenAt, counts: contentCounts(row.data), github };
}

// The list view only needs counts, and a snapshot row is ~850 KB (almost all of it
// two base64 images). Selecting just the small top-level keys through PostgREST's
// JSON path syntax keeps each row to a few KB instead of shipping ~25 MB per call.
const COUNT_KEYS = [
  "ED", "ptsVal", "petState", "currentStreak", "bestStreak", "earnedAchievements",
  "memoryJarItems", "coupleGoalsList", "dateNightIdeas", "sentLetters", "currentLoveLangs",
  ...SHOP_FLAG_KEYS,
];
const LIST_SELECT = "id, taken_at, source, " + COUNT_KEYS.map((k) => `${k}:snapshot->${k}`).join(", ");

async function listBackups(supabase: any) {
  const { data, error } = await supabase
    .from("couple_state_backups")
    .select(LIST_SELECT)
    .order("taken_at", { ascending: false })
    .limit(30);
  if (error) return { ok: false, reason: error.message };

  const items = (data || []).map((row: any) => {
    const partial: any = {};
    for (const k of COUNT_KEYS) partial[k] = row[k];
    return { id: row.id, takenAt: row.taken_at, source: row.source, counts: contentCounts(partial) };
  });
  return { ok: true, items };
}

async function restoreBackup(supabase: any, id: number) {
  const { data: backup, error } = await supabase
    .from("couple_state_backups")
    .select("snapshot, taken_at")
    .eq("id", id)
    .maybeSingle();
  if (error || !backup) return { ok: false, reason: error?.message || "backup not found" };

  // Safety snapshot of whatever is live RIGHT NOW, before we overwrite
  // it — so a restore can never itself be an unrecoverable mistake.
  const safety = await runBackup(supabase, "pre-restore");
  if (!safety.ok) return { ok: false, reason: "Safety backup failed. Nothing was restored." };

  const { error: updateErr } = await supabase
    .from(SYNC_TABLE)
    .upsert({
      id: SYNC_ROW_ID,
      data: backup.snapshot,
      updated_by: "backup-restore",
      updated_at: new Date().toISOString(),
    });
  if (updateErr) return { ok: false, reason: updateErr.message };

  return { ok: true, restoredFrom: backup.taken_at };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const denied=(reason: string,status=401)=>new Response(JSON.stringify({ok:false,reason}),{status,headers:{...corsHeaders,"Content-Type":"application/json"}});
  if(req.method!=="POST")return denied("Use POST.",405);
  let cron=false,memberRole: string|null=null;
  const cronKey=req.headers.get("x-heartly-backup-key");
  if(cronKey){const result=await supabase.rpc("heartly_backup_cron_authorized",{candidate:cronKey});cron=!result.error&&result.data===true;}
  if(!cron){
    const authorization=req.headers.get("authorization")||"";
    if(!authorization.startsWith("Bearer "))return denied("Sign in to manage Heartly backups.");
    const userClient=createClient(SUPABASE_URL,"sb_publishable_uQzy4bdgclCGitmi0lEiyw_zralr47Z",{global:{headers:{Authorization:authorization}},auth:{persistSession:false}});
    const {data,error}=await userClient.auth.getUser(authorization.slice(7));
    if(error||!data.user?.email_confirmed_at||data.user.is_anonymous)return denied("Please sign in again.");
    const membership=await userClient.rpc("heartly_member_role");
    if(membership.error||!["robert","ana"].includes(membership.data))return denied("This account cannot access this Heartly home.",403);
    memberRole=membership.data;
  }

  let action = "run";
  let body: any = {};
  try {
    body = await req.json();
    if (body?.action) action = body.action;
  } catch {
    // No/empty body (e.g. the cron trigger) — default action "run".
  }

  let result;
  if(cron && action!=="run")return denied("Scheduled backups cannot list or restore snapshots.",403);
  if(["list","restore"].includes(action)&&memberRole!=="robert")return denied("Only a developer account can manage snapshots.",403);
  if (action === "list") {
    result = await listBackups(supabase);
  } else if (action === "restore") {
    if (typeof body.id !== "number") {
      result = { ok: false, reason: "missing numeric 'id'" };
    } else {
      result = await restoreBackup(supabase, body.id);
    }
  } else {
    result = await runBackup(supabase, body.source || "cron");
  }

  return new Response(JSON.stringify(result), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
});
