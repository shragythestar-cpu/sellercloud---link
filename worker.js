// sellercloud-link: a small, READ-ONLY bridge between Sellercloud and the Production Hub.
//
// It holds the Sellercloud login only as Cloudflare secrets (never in monday or the app).
// It READS from Sellercloud: sign-in, product search, stock, photos, kit recipes.
// The one exception is kit assembly (POST /assemble), which changes stock and stays SWITCHED OFF
// until ASSEMBLE_ENABLED = yes. See the "Kit assembly" section below.
// Second exception (Nov 25): /temu-backlog marks old unshipped Temu orders shipped, only while switched on. See "Temu backlog".
// Third exception (Nov 25): /labels-autoship marks a Temu order shipped once its label is printed, only while switched on
// (plus a one-order test call). See "Labels auto mark shipped".
// Its only writes are to ONE monday board, "Sellercloud Products" (SYNC_BOARD_ID), never the
// Production Schedule boards, and posts to ONE Google Chat space (CHAT_WEBHOOK) from /pull.
//
// Settings (Cloudflare > this worker > Settings > Variables and Secrets):
//   SC_TEAM      (Text)   your Sellercloud team name, used to look up your API server
//   SC_USERNAME  (Secret) the view-only API employee's username
//   SC_PASSWORD  (Secret) that employee's password
//   APP_KEY      (Secret, required) a long random string you make up; every call must send it
//                as ?key=... or header X-App-Key. Without it set, every call is refused.
//   WAREHOUSE_COMPANY (Text, optional, default 317 = "WAREHOUSE") the warehouse company id or exact name
//                (or id) in Sellercloud; products under any other company are left out.
//   COUNT_WAREHOUSES (Text, optional, default 3232 = Skustack Warehouse) comma-separated warehouse
//                ids or names that count toward available stock.
//   ALLOWED_ORIGINS (Text, optional) comma-separated web origins allowed to call from a browser
//                page; by default only monday.com pages (*.monday.com, *.monday.app).
//   SC_SERVER    (Text, optional) your API server address, if you'd rather skip the team lookup
//   Kit assembly (all optional; assembly is off unless ASSEMBLE_ENABLED = yes):
//   ASSEMBLE_KEY (Secret) the only key that works for /assemble and /assemble/preview
//   ASSEMBLE_ENABLED (Text) "yes" turns the real assembly call on; anything else keeps it off
//   ASSEMBLE_MAX_QTY (Text, default 1) most kits one press may assemble
//   ASSEMBLE_WAREHOUSE (Text, default 3232 = Skustack Warehouse) the only warehouse it assembles in
//   BRIDGE_BIN   (Text, default 0.1oz_Bulk_Bin) the bin the break-down puts the 0.1 units into and the assembly takes them from
//   EXPIRY_DATE  (Text, optional) expiry date sent with disassembles and bin adjusts, e.g. 2099-12-31T00:00:00.
//                Left empty, no date is sent where Sellercloud allows it, else 2099-12-31.
//   SC_SOAP_URL  (Text, optional) the SOAP service address, if it isn't https://<server>.ws.sellercloud.com/scservice.asmx
//
// Endpoints (all GET, except POST /assemble):
//   /health                         checks the settings and that sign-in works
//   /products?q=&inStock=1&page=1&pageSize=50
//                                   search warehouse-company products (q = keyword or SKU);
//                                   inStock=1 keeps only items with available qty > 0
//   /qty?sku=SKU[&warehouse=ID]     qty per warehouse with name and Sellable flag; countedAvailable
//                                   is the total over warehouses that count (Sellable by default);
//                                   warehouses with 0 and 0 are hidden unless &all=1;
//                                   &raw=1 also shows Sellercloud's own Skustack row and any bins in it
//   /companies                      Sellercloud company ids and names, and which one is the warehouse company
//   /pull?sku=SKU&qty=N[&note=]     posts "please bring to the production room" for that SKU to the
//                                   Google Chat space (CHAT_WEBHOOK), once a minute per SKU at most
//   /kitimport[?job=ID]             read-only: Sellercloud's Kits import template columns, recent queued jobs,
//                                   and one job's full status (to see why a kit import saved nothing)
//   /apidocs[?q=word]               lists Sellercloud API endpoints matching a word (default: bins)
//   /sync[?dry=1]                   run one ~20-second batch of the copy now and show progress
//                                   (dry=1: count only, write nothing). Each batch continues where
//                                   the last stopped; the 30-minute trigger keeps it going.
//   /warehouses                     warehouse ids, names, Sellable flag, and whether each counts
//   POST /assemble/refresh {sku} (ASSEMBLE_KEY) refresh one product on the Sellercloud Products board now;
//                                   without sku: the full copy in short steps ({start:true} first, repeat while continue:true)
//   Sync settings (optional): SYNC_EVERY_MINUTES (30), SYNC_MAX_CALLS per run (300), SYNC_QUIET_MINUTES (3: the sync
//                waits until the Hub has made no call for this long), SYNC_MAX_DEFER_MINUTES (10: it runs anyway after this).
//                A KV namespace bound as TOKEN_KV makes the shared sign-in, the 30-minute gate and the Hub-in-use mark
//                reliable across Cloudflare locations (without it they use Cloudflare's cache, which is per location).
//                Kit setup and produce NEED TOKEN_KV (Nov 19): it keeps each run's "already sent" records.
//   POST /assemble/clear {itemId} (ASSEMBLE_KEY) Shragy's press only: forget one production's run records so it can
//                                   run again. Nothing in Sellercloud changes.
//   /images?sku=SKU                 photo links for one product
//   /soapops[?q=word]               lists Sellercloud SOAP calls whose name matches a word (default: bin)
//   /bins?sku=SKU[&raw=1]           the product's bins and qty in Skustack Warehouse (read-only)
//   /assemble/preview?sku=&qty=[&fromBin=]  (ASSEMBLE_KEY) kit recipe, parts needed vs Skustack and bin qty
//   /assemble/bins?q=text[&raw=1]  (ASSEMBLE_KEY) bin names in Skustack Warehouse matching the text, for autocomplete (&all=1: every name)
//   The Kits pop-up's read routes (/assemble/preview, plan, kit, bridge, bins, find) reuse Sellercloud answers for a short
//   time (bin list 10 min, catalog and kit parts 1 min, stock and bin qty 15 s); add &fresh=1 to read Sellercloud now.
//   POST /assemble {sku,qty,itemId,fromBin,toBin[,source,perKit]}  (ASSEMBLE_KEY, only when ASSEMBLE_ENABLED = yes)
//   /assemble/kit?sku=SKU          (ASSEMBLE_KEY) a product's kit parts and qty per kit (read-only)
//   POST /bins/contents {bins:[names]} (APP_KEY or ASSEMBLE_KEY; Nov 25) READ-ONLY: each bin of Skustack Warehouse with
//     exists, totalQty and skus [{sku, qty}] (up to 25 bins; each kept 60 s).
//   Split runs (Nov 24): POST /assemble/job and /assemble/plan take outputs [{itemId, final, qty, toBin, fba?}] (2 to 6):
//     one break-down, one assembly per part into its bin at the same units per kit, leftover removed once; every card
//     of the run is locked to the main card. Every plan answer has features { splitOutputs: true, maxOutputs: 6 }.
//   Live-board copy (Nov 24): every 5 minutes (cron */5) reads the live Production Schedule (READ ONLY) and copies its
//     open productions (group Production Schedule, not Done) to the Hub board 18439411777. Stopped Nov 26; back on Dec 2
//     for live items created from MIRROR_NEW_FROM on only (switch: MIRROR_STOPPED in the code). GET /mirror/status
//     (ASSEMBLE_KEY or APP_KEY). Writes only to the Hub board, through mirrorMutate.
//   Labels (Nov 24; nothing calls Sellercloud). Carrier (Nov 24): upload data takes a batch-level `carrier`; batches and
//     /labels/batch show `carrier` and `carriers` (worked out from the lines for older batches); /labels/batches and
//     /labels/stats take ?carrier=; /labels/stats adds `carriers`.
//   Label downloads (Nov 24): /labels/file honours Range: bytes=a-b (206). POST /labels/file-link {batchId} (Hub key) gives a
//     15-minute signed link to GET /labels/dl (no key in it), which streams the PDF straight to the browser.: POST /labels/upload (multipart file + data JSON; header X-Labels-Key =
//     Secret LABELS_KEY, 501 until it's set); GET /labels/batches?from=&to=, /labels/batch?batchId=, /labels/file?batchId=,
//     /labels/product-days?from=&to=&platform=|otherThan=a,b&carrier= (read-only: per product per day units/labels/spend).
//     /labels/stats?from=&to=&groupBy=day|week|month, POST /labels/downloaded {batchId,by} (ASSEMBLE_KEY or APP_KEY).
//     Each label may carry win (Woot item number, Dec 28), returned on its line in /labels/batch and /labels/day.
//     PDFs in KV (TOKEN_KV, labels:file:<batchId>); batches and lines in the SQLite Durable Object LabelStore (binding LABELS).
//   Scan station (Nov 25): the Hub's FBM printing tab (GET /scan only says so now). With the Hub key:
//     GET /labels/day?date= (the day's batches, lines, printed packages, UPC links; each line has scSku, its Sellercloud SKU,
//     learned read-only from one Sellercloud order per product title and kept in KV labels:titlesku:v1); GET /labels/upc?upc= (Sellercloud
//     products with that UPC, read-only, kept 7 days in KV, plus saved links); POST /labels/printed {items:[{batchId,pkg}],by}; POST /labels/unprinted {items:[{batchId,pkg}]} (takes printed marks back off);
//     POST /labels/link {upc,sku[,remove]}. The page prints a scanned product's labels grouped by units per package.
//     GET /labels/photo?sku= (read-only: the catalog image, else Sellercloud product images; also tried without the platform name; kept 7 days in KV; none kept 1 hour).
//   /assemble/platforms  (ASSEMBLE_KEY) platforms for "Create final SKU": prefix and company each (company: Text PLATFORM_COMPANY_<KEY>)
//   POST /assemble/create-product {sku,name?,platform? or companyName/companyId,sourceSku?,productType?,itemId?}
//     (ASSEMBLE_KEY, only when ASSEMBLE_ENABLED = yes) creates ONE product in that company. Refuses an SKU that exists
//     in any company; never sends twice for the same SKU (KV record), no retries.
//   /assemble/companies  (ASSEMBLE_KEY) every Sellercloud company with its id (read-only)
//   /assemble/catalog?company=ID_or_NAME[&q=WORD&sku=SKU&page=1&raw=1]  (ASSEMBLE_KEY) products in any company (read-only)
//   /assemble/find?q=WORD[&page=1]  (ASSEMBLE_KEY) search warehouse-company products in Sellercloud for the
//                                   final pick, out-of-stock ones included (read-only; 1-2 Sellercloud calls)
//   /assemble/bridge?sku=SOURCE    (ASSEMBLE_KEY) the source's 0.1 oz bridge product: from its kit parts, and
//                                   products named like it with 0.1oz (read-only)
//   /assemble/plan?source=&final=&fromBin=&produced=[&finalSize=&sourceSize=&itemId=]  (ASSEMBLE_KEY) checks each step of the 0.1 flow for a
//                                   production (0.1 product, source kit, disassemble, final kit, assemble) and says
//                                   which are already in place. Read-only.
//   POST /assemble/setup {source,final,fromBin,produced}  (ASSEMBLE_KEY, only when ASSEMBLE_ENABLED = yes) creates the 0.1 product and sets the source
//                                   and final kits, ONLY where the plan says they're missing. Kit parts only, never stock.
//   POST /assemble/produce {source,final,fromBin,toBin,produced,itemId}  (ASSEMBLE_KEY, only when ASSEMBLE_ENABLED = yes)
//                                   disassembles the source in the From bin into 0.1 units, assembles the finals, then
//                                   removes the small 0.1 leftover (less than one final's worth) from the From bin
//   Mix kits (one final from 2+ sources): plan, setup and produce take sources (2+ SKUs: JSON array, repeated
//                                   ?sources= or a comma list) instead of source, plus types (picked per source:
//                                   {"SKU":"lb"|"oz"} or "SKU:lb,SKU:oz") and maxDiffPct (weight check, default 10).
//                                   Each source breaks down into its own 0.1 product in the 0.1 bin; the final's recipe
//                                   gets one line per 0.1 product (this run's units ÷ produced); one assembly; each
//                                   0.1 product's leftover removed. Weight in vs final size × produced: over the limit,
//                                   or a source type not clear (unknownTypes), blocks setup and produce.
//   Background runs (Durable Object JobQueue, binding JOBS; ASSEMBLE_KEY):
//     POST /assemble/job {the fields setup and produce take, itemId, userId[, fba]}  checks the kit (read-only) and
//                                   queues it; the worker then runs setup and produce by itself, one step at a time.
//     GET  /assemble/job?itemId=a[&itemIds=b,c] or ?jobIds=x,y   each job's state, step n of total, steps, result.
//     GET  /assemble/jobs[?active=1]   every job (active=1: running, waiting, or finished and not acked yet).
//     POST /assemble/job/cancel {itemId|jobId}   only before it starts.   POST /assemble/job/ack {jobIds}   board written.
//   /soapops?type=Name                          the fields of one SOAP data type and their types (read-only)
//   /kittool?sku=KIT                            read-only: the kit as the web Kit tab loads it (delta host); never saves
//   /cachecheck                                 whether the worker's saved-step memory works on this address (read-only)
//   /assemblediag[?part=calls|send|stock|rest&sku=FINAL&fromBin=&toBin=] read-only assemble checks, one light part per call                 read-only: every Sellercloud assemble call and its fields, kit part fields,
//                                   the Kits import columns, kit/assemble API endpoints, the kit's parts as Sellercloud stores them,
//                                   the kit's and parts' stock with every bin-row field (lot, expiry), and the expiry date we'd send

let cachedBase = null;
let cachedToken = null; // { value, expiresAt }

let reqOrigin = "";
let reqEnv = {};

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders(), ...extra },
  });

function originAllowed(origin, env) {
  if (!origin) return false;
  let host;
  try { host = new URL(origin).hostname; } catch { return false; }
  if (!origin.startsWith("https://")) return false;
  const list = (env.ALLOWED_ORIGINS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (list.length) return list.includes(origin);
  return /(^|\.)monday\.com$/i.test(host) || /(^|\.)monday\.app$/i.test(host);
}

function corsHeaders() {
  const h = { vary: "Origin" };
  if (originAllowed(reqOrigin, reqEnv)) {
    h["access-control-allow-origin"] = reqOrigin;
    h["access-control-allow-methods"] = "GET, POST, OPTIONS";
    h["access-control-allow-headers"] = "X-App-Key, Content-Type";
  }
  return h;
}

async function getBase(env) {
  if (cachedBase) return cachedBase;
  let endpoint = (env.SC_SERVER || "").trim();
  if (!endpoint) {
    if (!env.SC_TEAM) throw new HttpError(500, "SC_TEAM is not set in the worker settings.");
    const r = await fetch(
      "https://api.sellercloud.com/api/server-by-team/?team=" + encodeURIComponent(env.SC_TEAM)
    );
    if (!r.ok) throw new HttpError(502, `Sellercloud server lookup failed (${r.status}).`);
    const info = await r.json();
    endpoint = info.RestApiEndpoint || info.restApiEndpoint || "";
    if (!endpoint) throw new HttpError(502, "Sellercloud server lookup returned no RestApiEndpoint. Check SC_TEAM.");
  }
  endpoint = endpoint.replace(/\/+$/, "");
  // Docs: token is at [RestApiEndpoint]/api/token and calls at .../rest/api/...
  cachedBase = /\/api$/i.test(endpoint) ? endpoint : endpoint + "/api";
  return cachedBase;
}

// Sellercloud limits sign-ins: Nov 19 15:01 UTC its /token answered 409 {"Error":"Too many requests.","RateLimitResetTime":...}.
// So the worker signs in as rarely as it can:
// - one sign-in at a time per worker instance (calls side by side wait for the one in flight);
// - the token is kept for all worker instances until shortly before it expires: in KV if a TOKEN_KV binding is added,
//   otherwise in Cloudflare's cache (both inside his Cloudflare account, never sent anywhere else);
// - after a refused sign-in nobody tries again before Sellercloud's RateLimitResetTime (a refused try can count too).
const TOKEN_KEY = "sc-token-v1";
const BLOCK_KEY = "sc-signin-blocked-v1";
const internalReq = (k) => new Request("https://sellercloud-link.internal/" + k);
async function sharedGet(env, k) {
  try {
    if (env.TOKEN_KV) return await env.TOKEN_KV.get(k, "json");
    const hit = await caches.default.match(internalReq(k));
    return hit ? await hit.json() : null;
  } catch { return null; }
}
async function sharedPut(env, k, val, secs) {
  secs = Math.max(60, Math.floor(secs));
  try {
    if (env.TOKEN_KV) return await env.TOKEN_KV.put(k, JSON.stringify(val), { expirationTtl: secs });
    await caches.default.put(internalReq(k), new Response(JSON.stringify(val), { headers: { "cache-control": `max-age=${secs}` } }));
  } catch {}
}
async function sharedDel(env, k) {
  try { if (env.TOKEN_KV) await env.TOKEN_KV.delete(k); else await caches.default.delete(internalReq(k)); } catch {}
}
let signInBlockedUntil = 0;
// Drops the kept token (Sellercloud answered 401 to it).
async function dropToken(env) { cachedToken = null; await sharedDel(env, TOKEN_KEY); }

let tokenPending = null;
async function getToken(env, base) {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  if (!tokenPending) tokenPending = tokenFromSharedOrSignIn(env, base).finally(() => { tokenPending = null; });
  return tokenPending;
}
async function tokenFromSharedOrSignIn(env, base) {
  const kept = await sharedGet(env, TOKEN_KEY);
  if (kept?.value && kept.expiresAt > Date.now() + 60_000) { cachedToken = kept; return kept.value; }
  return signIn(env, base);
}
// How long a sign-in may wait for Sellercloud's reset time: up to 30 s from the start of the call.
const signInWaitEnd = () => Math.max(deadline, callStart + 30_000);
async function signIn(env, base) {
  if (!env.SC_USERNAME || !env.SC_PASSWORD)
    throw new HttpError(500, "SC_USERNAME or SC_PASSWORD is not set in the worker settings.");
  let r, text = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    // Someone (this or another instance) was refused: wait for Sellercloud's reset time, or say when to try.
    const blocked = Math.max(signInBlockedUntil, Number((await sharedGet(env, BLOCK_KEY))?.until) || 0);
    if (blocked > Date.now()) {
      if ((quickBusy && blocked - Date.now() > QUICK_WAIT_MS) || blocked + 500 > signInWaitEnd()) throw signInLimitError(blocked);
      await sleep(blocked - Date.now() + 500);
      const kept = await sharedGet(env, TOKEN_KEY); // another instance may have signed in meanwhile
      if (kept?.value && kept.expiresAt > Date.now() + 60_000) { cachedToken = kept; return kept.value; }
    }
    const now = Date.now();
    subrequests++; scCalls++;
    r = await fetch(base + "/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ Username: env.SC_USERNAME, Password: env.SC_PASSWORD }),
    });
    if (r.ok) {
      const t = await r.json();
      if (!t.access_token) throw new HttpError(502, "Sellercloud sign-in returned no token.");
      // Docs disagree on 30 vs 60 minutes, so trust the response; fall back to 25 minutes.
      const secs = Number(t.expires_in) > 0 ? Number(t.expires_in) : 1500;
      cachedToken = { value: t.access_token, expiresAt: now + secs * 1000 };
      await sharedPut(env, TOKEN_KEY, cachedToken, secs - 120);
      return cachedToken.value;
    }
    text = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    if (r.status === 409 || r.status === 429) {
      noteRefusal("sign-in", r.status, text, r);
      const until = Date.now() + busyWait(r, attempt, text, 120_000);
      signInBlockedUntil = Math.max(signInBlockedUntil, until);
      await sharedPut(env, BLOCK_KEY, { until: signInBlockedUntil }, (signInBlockedUntil - Date.now()) / 1000 + 5);
      continue; // the loop top waits for the reset time (or reports it)
    }
    if (r.status === 400 || r.status === 401 || r.status === 403 || attempt === 2) break;
    await sleep(3000 * (attempt + 1));
  }
  cachedToken = null;
  const said = text ? ` Sellercloud said: ${text}` : "";
  if (r.status === 400 || r.status === 401 || r.status === 403)
    throw new HttpError(502, `Sellercloud sign-in failed (${r.status}). Check the username and password secrets.${said}`);
  if (r.status === 409 || r.status === 429) throw signInLimitError(signInBlockedUntil);
  throw new HttpError(503, `Sellercloud turned the sign-in away (${r.status}) after 3 tries. Wait a minute, then press Run again.${said}`);
}
function signInLimitError(until) {
  let t;
  try { t = new Date(until).toLocaleTimeString("en-US", { timeZone: reqEnv?.TIME_ZONE || "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit" }); }
  catch { t = new Date(until).toISOString().slice(11, 19) + " UTC"; }
  return Object.assign(new HttpError(503, `Sellercloud is limiting sign-ins right now. It allows the next one at ${t}; the worker will sign in then and keep that sign-in for later calls.`),
    { busy: true, call: "sign-in", said: lastRefusal?.said || null, retryAt: new Date(until).toISOString() });
}

// The only kind of data call this worker makes to Sellercloud: a GET.
// In the Kits pop-up's read routes the answer is kept for a short time (readTtl), so a second look within
// seconds doesn't call Sellercloud again (Nov 19: the pop-up hit Sellercloud's "too many requests" limit).
async function scGet(env, path, params = {}) {
  const base = await getBase(env);
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, String(x)));
    else url.searchParams.set(k, String(v));
  }
  const text = await cachedRead("rest", url.toString(), readTtl("rest", path), () => scGetText(env, base, url, path));
  return JSON.parse(text);
}
async function scGetText(env, base, url, path) {
  let renewed = false;
  for (let attempt = 0; attempt < 7; attempt++) {
    await waitIfBusy();
    const token = await getToken(env, base);
    subrequests++; scCalls++;
    const r = await fetch(url.toString(), {
      method: "GET",
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    });
    if (r.status === 401 && !renewed) {
      await dropToken(env); // token expired early; sign in once more
      renewed = true;
      continue;
    }
    // Too many requests (Sellercloud answers 409 or 429; Nov 19 it was 409 while the 2-minute sync ran):
    // wait as long as it asks (capped) and try again, then give up with a "busy" answer the Hub can retry.
    if (r.status === 409 || r.status === 429) {
      const said = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
      noteRefusal(path, r.status, said, r);
      const ms = busyWait(r, attempt, said);
      noteBusy(ms);
      // The Final SKU search waits too when Sellercloud's reset is only a few seconds away (once), before using the board.
      if ((!quickBusy || (attempt === 0 && ms <= QUICK_WAIT_MS)) && attempt < 6 && Date.now() + ms < deadline) { await sleep(ms); continue; }
      throw busyError(r.status, path, said, r);
    }
    if (!r.ok) {
      const text = (await r.text()).slice(0, 300);
      throw new HttpError(502, `Sellercloud ${path} failed (${r.status}). ${text}`);
    }
    return r.text();
  }
  throw busyError(409);
}

// How long to wait after a "too many requests" answer: Retry-After or the reset time Sellercloud sends,
// else 1.5, 3, 4.5 s and so on; never more than 10 s at a time.
function busyWait(r, attempt, said = "", cap = 10000) {
  // Sellercloud puts the reset time in the body: {"Error":"Too many requests.","RateLimitResetTime":"...Z"} (Nov 19).
  const m = /"RateLimitResetTime"\s*:\s*"([^"]+)"/i.exec(said || "");
  if (m) { const ms = Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(m[1]) ? m[1] : m[1] + "Z") - Date.now(); if (Number.isFinite(ms)) return Math.min(cap, Math.max(500, ms + 500)); }
  const ra = Number(r.headers.get("retry-after"));
  if (ra > 0) return Math.min(10000, ra * 1000 + 250);
  const reset = Number(r.headers.get("x-ratelimit-reset") || r.headers.get("ratelimit-reset"));
  if (reset > 0) { const ms = reset > 1e9 ? reset * 1000 - Date.now() : reset * 1000; if (ms > 0) return Math.min(10000, ms + 250); }
  return Math.min(10000, 1500 * (attempt + 1)) + Math.floor(Math.random() * 700); // a little jitter so retries don't line up
}
// Once Sellercloud says "too many requests", the worker's other calls wait out the same time instead of
// adding to the pile (per worker instance).
let busyUntil = 0;
const noteBusy = (ms) => { busyUntil = Math.max(busyUntil, Date.now() + ms); };
async function waitIfBusy() {
  const ms = busyUntil - Date.now();
  if (ms <= 0) return;
  if ((quickBusy && ms > QUICK_WAIT_MS) || Date.now() + ms >= deadline) throw Object.assign(busyError(lastRefusal?.status || 409), { said: lastRefusal?.said || null,
    message: `Sellercloud refused a call a moment ago (${lastRefusal?.status || 409}).${lastRefusal?.said ? " Sellercloud said: " + lastRefusal.said : ""}` });
  await sleep(ms);
}

// Short-lived copies of Sellercloud reads, shared by all worker instances (Cloudflare's cache). Only used in the
// Kits pop-up's GET routes (readCacheOn), never in setup, produce or assemble, which always read fresh; ?fresh=1 skips it.
let readCacheOn = false;
// The Final SKU search doesn't wait out a "too many requests": it answers from the Sellercloud Products board at once.
let quickBusy = false;
const QUICK_WAIT_MS = 4500;
const READ_ROUTES = /^\/assemble\/(preview|plan|kit|bridge|bins|find)$/;
function readTtl(kind, what) {
  if (kind === "soap") return { WarehouseBin_ListAll: 600, ProductKit_GetKitDetails: 60, ProductWarehouseBin_ListAll_New: 15 }[what] || 0;
  if (/^\/catalog/i.test(what)) return 60;
  if (/^\/inventory/i.test(what)) return 15;
  return 0;
}
async function cachedRead(kind, keyText, ttl, fn) {
  if (!readCacheOn || !(ttl > 0)) return fn();
  let key = null;
  try {
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(kind + "|" + keyText)));
    key = new Request("https://sellercloud-link.internal/read/" + [...h].map((b) => b.toString(16).padStart(2, "0")).join(""));
    const hit = await caches.default.match(key);
    if (hit) return hit.text();
  } catch {}
  const text = await fn();
  if (key) await caches.default.put(key, new Response(text, { headers: { "cache-control": `max-age=${ttl}` } })).catch(() => {});
  return text;
}
// Drops one kept read (e.g. the bin list after new bins are made), so the next GET reads Sellercloud again.
async function dropCachedRead(kind, keyText) {
  try {
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(kind + "|" + keyText)));
    await caches.default.delete(new Request("https://sellercloud-link.internal/read/" + [...h].map((b) => b.toString(16).padStart(2, "0")).join("")));
  } catch {}
}
// Sellercloud's own answer is kept with the error (and the last one on /health), so a 409 that isn't really
// "too many requests" shows what it was.
let lastRefusal = null;

// ── Live calls first (Nov 19) ──
// Sellercloud allows 10,800 REST calls an hour per user per IP address, all endpoints together (its "REST API Rate
// Limiting" page); over that it answers {"Error":"Too many requests.","RateLimitResetTime":...}. The 2-minute sync with
// up to 900 calls a run was far over it. Now: the Hub's calls (Kits pop-up, assembly, qty check, crew pull) mark the Hub
// as in use, and the 30-minute sync waits while it is (up to SYNC_MAX_DEFER_MINUTES, default 10) and steps aside in the
// middle of a run, continuing on the next timer tick. The sync also only re-reads a product's Skustack qty when its
// totals changed (plus 1/48 of products per pass, so each is re-read about once a day).
let scCalls = 0, scTallied = 0; // Sellercloud calls made by this instance (REST, sign-in, SOAP)
const HUB_ACTIVE = "hub-active-v1";
let hubMarkedAt = 0;
async function markHubActive(env) {
  if (Date.now() - hubMarkedAt < 20_000) return;
  hubMarkedAt = Date.now();
  await sharedPut(env, HUB_ACTIVE, { at: hubMarkedAt }, 3600);
}
async function hubActiveAt(env) { return Number((await sharedGet(env, HUB_ACTIVE))?.at) || 0; }
const syncQuietMs = (env) => Math.max(1, parseInt(env.SYNC_QUIET_MINUTES || "3", 10) || 3) * 60_000;
const syncMaxDeferMs = (env) => Math.max(0, parseInt(env.SYNC_MAX_DEFER_MINUTES ?? "10", 10) || 0) * 60_000;
// About how many Sellercloud calls the worker made this hour and last hour (all instances; a rough count).
const hourKey = (t) => "sc-calls-" + new Date(t).toISOString().slice(0, 13);
async function tallyCalls(env) {
  const add = scCalls - scTallied;
  if (add <= 0) return;
  scTallied = scCalls;
  const k = hourKey(Date.now());
  const had = Number((await sharedGet({}, k))?.n) || 0; // Cloudflare's cache only (no KV writes for a rough count)
  await sharedPut({}, k, { n: had + add }, 7300);
}
async function callCounts(env) {
  const now = Date.now();
  return { thisHour: Number((await sharedGet({}, hourKey(now)))?.n) || 0, lastHour: Number((await sharedGet({}, hourKey(now - 3600_000)))?.n) || 0,
    limitPerHour: 10800, note: "Rough count of the worker's Sellercloud calls (UTC hours). Sellercloud's limit is 10,800 an hour." };
}
function noteRefusal(call, status, said, r) {
  lastRefusal = { at: new Date().toISOString(), call, status, said: said || null,
    retryAfter: r?.headers?.get?.("retry-after") || null, reset: r?.headers?.get?.("x-ratelimit-reset") || r?.headers?.get?.("ratelimit-reset") || null };
  // Kept for all instances too (Cloudflare's cache), so /health shows the latest refusal whichever instance got it.
  sharedPut({}, "sc-last-refusal-v1", lastRefusal, 7200).catch(() => {});
}
async function latestRefusal() {
  const kept = await sharedGet({}, "sc-last-refusal-v1");
  if (!lastRefusal) return kept;
  if (!kept) return lastRefusal;
  return kept.at > lastRefusal.at ? kept : lastRefusal;
}
// When Sellercloud takes calls again, from its RateLimitResetTime (ISO), or null.
function resetFrom(said) {
  const m = /"RateLimitResetTime"\s*:\s*"([^"]+)"/i.exec(said || "");
  if (!m) return null;
  const t = Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(m[1]) ? m[1] : m[1] + "Z");
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function timeET(iso) {
  try { return new Date(iso).toLocaleTimeString("en-US", { timeZone: reqEnv?.TIME_ZONE || "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit" }) + " ET"; }
  catch { return new Date(iso).toISOString().slice(11, 19) + " UTC"; }
}
const busyError = (status, call = "", said = "", r = null) => {
  if (call) noteRefusal(call, status, said, r);
  const where = call === "sign-in" ? "turned the sign-in away" : "is busy";
  return Object.assign(new HttpError(503, `Sellercloud ${where} (${status}${/too many/i.test(said) || status === 429 ? ", too many requests" : ""}).` +
    `${said ? " Sellercloud said: " + said : ""} Try again in a moment.`), { busy: true, said: said || null, call: call || null });
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const num = (x) => (typeof x === "number" ? x : Number(x) || 0);

function slimProduct(p) {
  return {
    sku: p.ID ?? p.ProductID ?? null,
    name: p.ProductName ?? null,
    companyId: p.CompanyID ?? null,
    company: p.CompanyName ?? null,
    upc: p.UPC ?? null,
    imageUrl: p.ImageUrl ?? null,
    available: num(p.InventoryAvailableQty),
    physical: num(p.PhysicalQty),
    reserved: num(p.ReservedQty),
    active: p.ActiveStatus ?? null,
  };
}

// Warehouse id -> { name, sellable }, cached for 6 hours. Tries the full list first, then single lookups.
let whCache = { info: {}, listLoadedAt: 0 };
const WH_TTL = 6 * 60 * 60 * 1000;

const whName = (w) => w?.Name ?? w?.WarehouseName ?? w?.Code ?? w?.Description ?? null;
const whId = (w) => w?.ID ?? w?.Id ?? w?.WarehouseID ?? null;
function whSellable(w) {
  if (!w || typeof w !== "object") return null;
  for (const [k, v] of Object.entries(w)) {
    if (/sellable/i.test(k) && !/non|not|un/i.test(k)) {
      if (typeof v === "boolean") return v;
      if (v === 1 || v === 0) return v === 1;
      if (v === "true" || v === "false") return v === "true";
    }
  }
  return null;
}
const whInfo = (w) => ({ name: whName(w), sellable: whSellable(w) });

let whListLoading = null;
async function loadWarehouseList(env) {
  whCache = { info: {}, listLoadedAt: Date.now() };
  try {
    const data = await scGet(env, "/Warehouses", { pageNumber: 1, pageSize: 500 });
    const list = Array.isArray(data) ? data : data?.Items || data?.Warehouses || [];
    for (const w of list) if (whId(w) != null) whCache.info[whId(w)] = whInfo(w);
  } catch {
    // fall back to single lookups
  }
}

async function warehouseInfo(env, ids) {
  if (Date.now() - whCache.listLoadedAt > WH_TTL) {
    if (!whListLoading) whListLoading = loadWarehouseList(env).finally(() => { whListLoading = null; });
  }
  if (whListLoading) await whListLoading;
  const missing = [...new Set(ids)].filter((id) => id != null && !(id in whCache.info));
  for (const id of missing.slice(0, 20)) {
    try {
      const w = await scGet(env, "/Warehouses/" + encodeURIComponent(id));
      whCache.info[id] = whInfo(Array.isArray(w) ? w[0] : w);
    } catch {
      whCache.info[id] = { name: null, sellable: null };
    }
  }
  return whCache.info;
}

// Which warehouses count for the production qty check (default: Skustack Warehouse only). COUNT_WAREHOUSES is a
// comma-separated list of warehouse names or ids; if it isn't set, Sellercloud's Sellable flag decides.
const countSetting = (env) => (env.COUNT_WAREHOUSES || "3232").trim(); // 3232 = Skustack Warehouse
function counts(env, w) {
  const list = countSetting(env).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (list.length) return list.includes(String(w.warehouseId)) || list.includes((w.warehouse || "").toLowerCase());
  return w.sellable === true;
}

// Only products under the warehouse company count. WAREHOUSE_COMPANY (Text, required for /qty and
// /products) is that company's exact name or id in Sellercloud.
let learnedCompanyId = null;
const companySetting = (env) => (env.WAREHOUSE_COMPANY || "317").trim(); // 317 = "WAREHOUSE" company in Sellercloud
function companyMatches(env, p) {
  const want = companySetting(env).toLowerCase();
  if (!want) return false;
  const ok = String(p.CompanyID ?? "") === want || (p.CompanyName || "").trim().toLowerCase() === want;
  if (ok && p.CompanyID != null) learnedCompanyId = p.CompanyID;
  return ok;
}
function warehouseCompanyId(env) {
  const v = companySetting(env);
  return /^\d+$/.test(v) ? v : learnedCompanyId;
}
function needCompany(env) {
  if (!companySetting(env)) throw new HttpError(500, "WAREHOUSE_COMPANY is empty.");
}
// Nov 23 (his yes): a kit's FINAL SKU may be under WAREHOUSE or any platform company in PLATFORMS (Temu, LG DEALS LLC,
// EAST AND WEST SALES, Walmart company, WOOT, or a PLATFORM_COMPANY_<KEY> override, by name or id).
// Sources, kit parts and the 0.1 products stay WAREHOUSE only; the warehouse is still only ASSEMBLE_WAREHOUSE.
function isPlatformCompany(env, p) {
  const names = new Set(platformList(env).map((x) => normCo(x.company)).filter(Boolean));
  return names.has(normCo(p.CompanyName)) || (p.CompanyID != null && names.has(normCo(p.CompanyID)));
}
const finalCompanyOk = (env, p) => companyMatches(env, p) || isPlatformCompany(env, p);
const notFinalCompany = (sku, p) => `${sku} belongs to ${p.CompanyName || "another company"}, which isn't WAREHOUSE or a platform company.`;


// ───────────────────────── Hourly copy into monday ─────────────────────────
// Reads Warehouse-company products from Sellercloud (read-only) and writes them to ONE monday board,
// the "Sellercloud Products" board named in SYNC_BOARD_ID. It refuses to write anywhere else.
//   MONDAY_TOKEN  (Secret) a monday API token you create
//   SYNC_BOARD_ID (Text)   18440651605
//   SC_PRODUCT_URL (Text, optional) product page link with {sku}; default
//                  https://lgd.delta.sellercloud.com/catalog/catalog-details.aspx?ID={sku}

const LIVE_BOARDS = new Set(["18410399966", "18439411777"]); // never write to these
const COLS = {
  sku: "sc_sku", sellable: "sc_sellable", total: "sc_total", physical: "sc_physical",
  photo: "sc_photo", link: "sc_link", upc: "sc_upc", changed: "sc_synced",
};
const BOARD_NAME = "Sellercloud Products";

let subrequests = 0;
// Each call stops waiting on Sellercloud after about 20 s and answers { continue: true } (Nov 19: a long call was cut off).
let deadline = Infinity;
let callStart = Date.now();
const timeUp = () => Date.now() > deadline;
const countFetch = () => { subrequests++; };

async function mondayApi(env, query, variables = {}) {
  countFetch();
  const r = await fetch("https://api.monday.com/v2", {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: env.MONDAY_TOKEN },
    body: JSON.stringify({ query, variables }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.errors || data.error_message)
    throw new HttpError(502, "monday API error: " + JSON.stringify(data.errors || data.error_message || r.status).slice(0, 300));
  return data.data;
}

function syncBoardId(env) {
  const id = String(env.SYNC_BOARD_ID || "").trim();
  if (!/^\d+$/.test(id)) throw new HttpError(500, "SYNC_BOARD_ID is not set.");
  if (LIVE_BOARDS.has(id)) throw new HttpError(500, "SYNC_BOARD_ID points at a production board. Refusing to write.");
  if (!env.MONDAY_TOKEN) throw new HttpError(500, "MONDAY_TOKEN is not set.");
  return id;
}

// Read-only search of the Sellercloud Products board by name or SKU (text contains), for when Sellercloud is busy.
// Matches every word of the search (any order), in the name or in the SKU, so "Temu - Hersheys C Kisses Blue Cookies N
// Cream 1lb" finds "Hersheys C Kisses Blue Cookies N Cream bulk by lb" style rows only when all words are there; if that
// finds nothing, the longest words alone are tried.
async function boardSearch(env, q) {
  const boardId = syncBoardId(env);
  const words = [...new Set(String(q).toLowerCase().split(/[^a-z0-9.]+/i).filter((w) => w.length >= 2))].slice(0, 8);
  const run = async (ws, col) => {
    const rules = (ws.length ? ws : [q]).map((w) => `{column_id:"${col}", compare_value:${gql([w])}, operator:contains_text}`).join(",");
    const d = await mondayApi(env, `query($b:[ID!],$c:[String!]){ boards(ids:$b){ items_page(limit:25, query_params:{operator:and, rules:[${rules}]}){
      items{ id name column_values(ids:$c){ id text value } } } } }`, { b: [boardId], c: [COLS.sku, COLS.physical, COLS.sellable, COLS.photo, COLS.upc] });
    return d.boards?.[0]?.items_page?.items || [];
  };
  let found = [...(await run(words, "name")), ...(await run(words, COLS.sku))];
  if (!found.length && words.length > 2) {
    const longest = [...words].sort((a, b) => b.length - a.length).slice(0, 3);
    found = [...(await run(longest, "name")), ...(await run(longest, COLS.sku))];
  }
  const urlTemplate = env.SC_PRODUCT_URL || "https://lgd.delta.sellercloud.com/catalog/catalog-details.aspx?ID={sku}";
  return found.map((it) => {
    const cv = Object.fromEntries(it.column_values.map((c) => [c.id, c]));
    const sku = (cv[COLS.sku]?.text || "").trim();
    let photo = null;
    try { photo = JSON.parse(cv[COLS.photo]?.value || "null")?.url || null; } catch {}
    return { sku, name: it.name, physical: num(cv[COLS.physical]?.text), available: num(cv[COLS.sellable]?.text), upc: cv[COLS.upc]?.text || null, imageUrl: photo, company: "WAREHOUSE",
      link: sku ? urlTemplate.replace("{sku}", encodeURIComponent(sku)) : null };
  }).filter((x, i, a) => x.sku && a.findIndex((y) => y.sku.toLowerCase() === x.sku.toLowerCase()) === i);
}

async function readBoard(env, boardId) {
  const d = await mondayApi(env, `query($b:[ID!]){ boards(ids:$b){ name description groups{ id title } } }`, { b: [boardId] });
  const b = d.boards?.[0];
  if (!b) throw new HttpError(500, "Sync board not found.");
  if (b.name !== BOARD_NAME) throw new HttpError(500, `Sync board is named "${b.name}", not "${BOARD_NAME}". Refusing to write.`);
  const inStock = b.groups.find((g) => /^in stock$/i.test(g.title))?.id;
  const outStock = b.groups.find((g) => /^out of stock$/i.test(g.title))?.id;
  if (!inStock || !outStock) throw new HttpError(500, 'Sync board needs groups "In stock" and "Out of stock".');

  const items = new Map(); // sku (lower case) -> item
  const dups = []; // extra rows for a SKU already seen
  const ids = Object.values(COLS).filter((c) => c !== COLS.link);
  let cursor = null;
  let first = true;
  while (first || cursor) {
    const q = first
      ? `query($b:[ID!],$c:[String!]){ boards(ids:$b){ items_page(limit:500){ cursor items{ id name group{id} column_values(ids:$c){ id text value } } } } }`
      : `query($cur:String!,$c:[String!]){ next_items_page(limit:500, cursor:$cur){ cursor items{ id name group{id} column_values(ids:$c){ id text value } } } }`;
    const d = await mondayApi(env, q, first ? { b: [boardId], c: ids } : { cur: cursor, c: ids });
    const page = first ? d.boards[0].items_page : d.next_items_page;
    for (const it of page.items) {
      const cv = Object.fromEntries(it.column_values.map((c) => [c.id, c]));
      const sku = (cv[COLS.sku]?.text || "").trim();
      if (!sku) continue;
      let photo = "";
      try { photo = JSON.parse(cv[COLS.photo]?.value || "null")?.url || ""; } catch {}
      const row = {
        id: it.id, name: it.name, group: it.group?.id,
        sellable: cv[COLS.sellable]?.text ?? "", total: cv[COLS.total]?.text ?? "",
        physical: cv[COLS.physical]?.text ?? "", upc: cv[COLS.upc]?.text ?? "", photo,
        checked: (() => { // "YYYY-MM-DD HH:MM:SS" in UTC, from the date column's stored value
          try { const v = JSON.parse(cv[COLS.changed]?.value || "null"); return v?.date ? `${v.date} ${v.time || "00:00:00"}` : ""; }
          catch { return ""; }
        })(),
      };
      // One row per SKU (exact, any case). If the board has more, keep the most recently synced one;
      // the sync removes the others (Nov 19: Test2/Test3 0.1oz each had a stale second row).
      const key = sku.toLowerCase();
      const had = items.get(key);
      if (!had) items.set(key, row);
      else if ((row.checked || "") > (had.checked || "")) { dups.push(had); items.set(key, row); }
      else dups.push(row);
    }
    cursor = page.cursor;
    first = false;
  }
  return { inStock, outStock, items, dups, description: b.description || "" };
}

async function warehouseCompanyIdForSync(env) {
  const id = warehouseCompanyId(env);
  if (id) return id;
  try {
    const data = await scGet(env, "/Companies", { pageNumber: 1, pageSize: 500 });
    const list = Array.isArray(data) ? data : data?.Items || data?.Companies || [];
    const want = companySetting(env).toLowerCase();
    const c = list.find((c) => String(c.CompanyName ?? c.Name ?? "").trim().toLowerCase() === want);
    if (c) return (learnedCompanyId = c.ID ?? c.Id ?? c.CompanyID);
  } catch {}
  return null; // fall back to filtering every catalog page ourselves
}

async function countedQty(env, sku) {
  const data = await scGet(env, "/Inventory/Warehouses", { productID: sku });
  const rows = (Array.isArray(data) ? data : data ? [data] : []).map((w) => ({
    warehouseId: w.WarehouseID ?? null, warehouse: w.WarehouseName ?? null,
    available: num(w.AvailableQty), physical: num(w.PhysicalQty),
  }));
  const names = /^[\d,\s]+$/.test(countSetting(env)) ? {} : await warehouseInfo(env, rows.map((r) => r.warehouseId));
  let sum = 0;
  for (const r of rows) {
    r.warehouse = r.warehouse || names[r.warehouseId]?.name || null;
    if (counts(env, r)) sum += r.available;
  }
  return sum;
}

async function pool(items, size, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  });
  await Promise.all(workers);
}

const gql = (v) => JSON.stringify(v);
const nowStamp = () => { const d = new Date().toISOString(); return { date: d.slice(0, 10), time: d.slice(11, 19) }; };
const stampText = (t) => `${t.date} ${t.time}`;

const skuSlot = (sku) => { let h = 0; for (const c of String(sku).toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 48; };

// Refresh one product on the Sellercloud Products board now (the Hub's Refresh button): reads its catalog row and
// Skustack qty from Sellercloud (2-3 calls) and updates or adds its board row. Writes only to that board.
async function refreshOne(env, skuIn) {
  const boardId = syncBoardId(env);
  const sku = String(skuIn).trim();
  const data = await scGet(env, "/catalog", { SKU: [sku], pageNumber: 1, pageSize: 5 });
  const p = (data.Items || []).find((x) => String(x.ID ?? x.ProductID ?? "").toLowerCase() === sku.toLowerCase());
  if (!p) throw new HttpError(404, `Sellercloud has no product with SKU ${sku}.`);
  if (!companyMatches(env, p)) throw new HttpError(400, `${sku} isn't under the WAREHOUSE company in Sellercloud, so it isn't on the board.`);
  const realSku = String(p.ID ?? p.ProductID);
  const counted = await countedQty(env, realSku);
  const d = await mondayApi(env, `query($b:[ID!],$c:[String!]){ boards(ids:$b){ name groups{ id title }
    items_page(limit:25, query_params:{rules:[{column_id:"${COLS.sku}", compare_value:${gql([realSku])}, operator:contains_text}]}){ items{ id name group{id} } } } }`,
    { b: [boardId], c: [COLS.sku] });
  const b = d.boards?.[0];
  if (!b || b.name !== BOARD_NAME) throw new HttpError(500, `Sync board is not "${BOARD_NAME}". Refusing to write.`);
  const inStock = b.groups.find((g) => /^in stock$/i.test(g.title))?.id;
  const outStock = b.groups.find((g) => /^out of stock$/i.test(g.title))?.id;
  if (!inStock || !outStock) throw new HttpError(500, 'Sync board needs groups "In stock" and "Out of stock".');
  // contains_text can match longer SKUs too; keep the exact one (by name match on the SKU column below).
  const rows = b.items_page?.items || [];
  let row = null;
  if (rows.length) {
    const ids = rows.map((r) => r.id);
    const d2 = await mondayApi(env, `query($i:[ID!],$c:[String!]){ items(ids:$i){ id column_values(ids:$c){ id text } } }`, { i: ids, c: [COLS.sku] });
    const exact = new Set((d2.items || []).filter((it) => (it.column_values[0]?.text || "").trim().toLowerCase() === realSku.toLowerCase()).map((it) => it.id));
    row = rows.find((r) => exact.has(r.id)) || null;
  }
  const group = counted > 0 ? inStock : outStock;
  const name = (p.ProductName || realSku).slice(0, 255);
  const urlTemplate = env.SC_PRODUCT_URL || "https://lgd.delta.sellercloud.com/catalog/catalog-details.aspx?ID={sku}";
  const cols = {
    [COLS.total]: String(num(p.InventoryAvailableQty)), [COLS.physical]: String(num(p.PhysicalQty)), [COLS.sellable]: String(counted),
    [COLS.upc]: p.UPC ? String(p.UPC) : "", [COLS.changed]: nowStamp(),
    [COLS.link]: { url: urlTemplate.replace("{sku}", encodeURIComponent(realSku)), text: realSku },
  };
  if (p.ImageUrl) cols[COLS.photo] = { url: p.ImageUrl, text: "Photo" };
  if (!row) {
    cols[COLS.sku] = realSku;
    await mondayApi(env, `mutation($b:ID!,$g:String!,$n:String!,$v:JSON!){ create_item(board_id:$b, group_id:$g, item_name:$n, column_values:$v){ id } }`,
      { b: boardId, g: group, n: name, v: JSON.stringify(cols) });
  } else {
    cols.name = name;
    await mondayApi(env, `mutation($b:ID!,$i:ID!,$v:JSON!){ change_multiple_column_values(board_id:$b, item_id:$i, column_values:$v){ id } }`,
      { b: boardId, i: row.id, v: JSON.stringify(cols) });
    if (row.group?.id !== group) await mondayApi(env, `mutation($i:ID!,$g:String!){ move_item_to_group(item_id:$i, group_id:$g){ id } }`, { i: row.id, g: group });
  }
  return { done: true, sku: realSku, name, added: !row, physical: num(p.PhysicalQty), total: num(p.InventoryAvailableQty), available: counted,
    group: counted > 0 ? "In stock" : "Out of stock", at: new Date().toISOString(),
    message: `${realSku} ${row ? "updated" : "added"} on the Sellercloud Products board: ${counted} available in Skustack Warehouse.` };
}

// Progress is kept in the board description between runs, after this marker.
const STATE_RE = /\n?\[sync-state ([^\]]*)\]\s*$/;
function readState(description) {
  const m = description.match(STATE_RE);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

// One bounded batch of the copy. Each run continues where the last one stopped, so a large
// catalog is copied over several runs (the 30-minute trigger, or opening /sync again).
// Two runs at once (the timer and a manual /sync) could both create the same new product. A short lock stops that.
const SYNC_LOCK = new Request("https://sellercloud-link.internal/synclock");
// The scheduled sync runs at most once per SYNC_EVERY_MINUTES (default 30), whatever the Cloudflare timer says.
// Nov 19: the timer was still at every 2 minutes, and each run made a few hundred Sellercloud calls, so Sellercloud's
// "too many requests" limit was used up and the Kits pop-up's searches and checks were refused.
// It also skips a run while Sellercloud is refusing calls, and stops after SYNC_MAX_CALLS Sellercloud calls (default 300).
const SYNC_LAST = "sync-last-run-v1";
const syncEvery = (env) => Math.max(5, parseInt(env.SYNC_EVERY_MINUTES || "30", 10) || 30);
async function runSync(env, opts = {}) {
  let yieldSince = 0, dueSince = 0;
  if (opts.scheduled) {
    // The Cloudflare timer fires every few minutes; the sync itself runs every SYNC_EVERY_MINUTES (default 30).
    const rec = (await sharedGet(env, SYNC_LAST)) || {};
    const last = Number(rec.at) || 0;
    const pending = Number(rec.pendingSince) || 0;
    if (!pending && Date.now() - last < syncEvery(env) * 60_000 - 30_000)
      return { skipped: true, message: `Last sync run was ${Math.round((Date.now() - last) / 60000)} min ago; runs every ${syncEvery(env)} min.` };
    dueSince = pending || (last ? last + syncEvery(env) * 60_000 : Date.now());
    const keep = { at: last, pendingSince: dueSince };
    const overdue = Date.now() - dueSince > syncMaxDeferMs(env);
    // The Hub is in use (Kits pop-up, assembly, qty check): let its Sellercloud calls go first.
    if (!overdue && Date.now() - (await hubActiveAt(env)) < syncQuietMs(env)) {
      await sharedPut(env, SYNC_LAST, keep, 7200);
      return { skipped: true, message: "The Hub is using Sellercloud right now; the sync runs once it has been quiet for a few minutes." };
    }
    const blocked = Number((await sharedGet(env, BLOCK_KEY))?.until) || 0;
    if (blocked > Date.now() || busyUntil > Date.now()) {
      await sharedPut(env, SYNC_LAST, keep, 7200);
      return { skipped: true, message: "Sellercloud is limiting calls right now; the sync waits for the next run." };
    }
    await sharedPut(env, SYNC_LAST, { at: Date.now(), pendingSince: 0 }, syncEvery(env) * 60 + 3600);
    if (!overdue) yieldSince = Date.now(); // steps aside mid-run if the Hub starts calling
  }
  if (!opts.dry) {
    if (await caches.default.match(SYNC_LOCK).catch(() => null)) return { skipped: true, busySync: true, message: "Another sync is running. Try again in a minute." };
    await caches.default.put(SYNC_LOCK, new Response("1", { headers: { "cache-control": "max-age=180" } })).catch(() => {});
  }
  try {
    const out = await runSyncOnce(env, { ...opts, yieldSince });
    // Stopped for the Hub or a busy answer before the pass finished: the rest runs on the next timer tick.
    if (opts.scheduled && (out.thisRun?.stoppedForHub || out.thisRun?.stoppedBusy) && !out.pass?.finished)
      await sharedPut(env, SYNC_LAST, { at: Date.now(), pendingSince: dueSince || Date.now() }, 7200);
    return out;
  }
  finally { if (!opts.dry) await caches.default.delete(SYNC_LOCK).catch(() => {}); }
}
async function runSyncOnce(env, { dry = false, seconds = 20, yieldSince = 0, startNew = false } = {}) {
  subrequests = 0;
  const scAtStart = scCalls;
  const started = Date.now();
  // Cloudflare allows 1000 outgoing requests per run on Workers Paid (50 on the free plan:
  // set SUBREQUEST_LIMIT to 45 there).
  const budget = parseInt(env.SUBREQUEST_LIMIT || "900", 10);
  const timeBox = seconds * 1000;
  const boardId = syncBoardId(env);
  const board = await readBoard(env, boardId);
  const companyId = await warehouseCompanyIdForSync(env);

  let state = readState(board.description);
  let startedThisRun = false;
  if (!state || state.done || startNew) {
    // Start a new pass. Items not checked since passStart are out of stock at the end of the pass.
    state = { passStart: stampText(nowStamp()), page: 1, pageSize: budget >= 100 ? 50 : 20, checked: 0, total: null, done: false,
      passNo: ((state && state.passNo) || 0) + 1 };
    startedThisRun = true;
  }
  const passNo = state.passNo || 0;
  let recounted = 0, reused = 0, stoppedForHub = false;
  const pageSize = state.pageSize || 50;

  const products = [];
  let reachedEnd = false;
  let stoppedBusy = null;
  // Reserve room for: one write request per 20 products, the description update, and slack.
  const scMax = Math.max(20, parseInt(env.SYNC_MAX_CALLS || "300", 10) || 300);
  const room = () => Math.min(budget - subrequests - Math.ceil((products.length + 1) / 20) - 3, scMax - (scCalls - scAtStart));
  while (room() > 2 && Date.now() - started < timeBox) {
    if (yieldSince && (await hubActiveAt(env)) > yieldSince) { stoppedForHub = true; break; }
    const data = await scGet(env, "/catalog", {
      companyID: companyId ? [companyId] : undefined,
      physicalQtyFrom: 1,
      pageNumber: state.page,
      pageSize,
    });
    if (data.TotalResults != null) state.total = data.TotalResults;
    const list = (data.Items || []).filter((p) => companyMatches(env, p));
    // Look up the counted (Skustack) qty for each product on this page.
    // A product whose totals haven't changed since the board row keeps its Skustack qty (no extra call), except
    // for 1 in 48 products each pass, so every product is re-read about once a day at the 30-minute pace.
    const pageProducts = list.map((p) => {
      const sku = String(p.ID ?? "").trim();
      const ex = board.items.get(sku.toLowerCase());
      const same = ex && ex.sellable !== "" && num(ex.total) === num(p.InventoryAvailableQty) && num(ex.physical) === num(p.PhysicalQty)
        && skuSlot(sku) !== passNo % 48;
      return { p, counted: same ? num(ex.sellable) : null, need: !same };
    });
    const toLookUp = pageProducts.filter((x) => x.need);
    const canLookUp = Math.max(0, room() - 1);
    if (canLookUp < toLookUp.length) break; // not enough room for this page: next run takes it
    // Gentler on Sellercloud (4 at a time, was 8), and a busy answer ends this run: the page is taken again next run.
    let busyHit = null;
    reused += pageProducts.length - toLookUp.length;
    recounted += toLookUp.length;
    await pool(toLookUp, 4, async (x) => {
      if (busyHit) return;
      try { x.counted = await countedQty(env, String(x.p.ID)); } catch (e) { x.counted = null; if (e.busy) busyHit = e; }
    });
    if (busyHit) { stoppedBusy = busyHit.message; break; }
    products.push(...pageProducts);
    state.page++;
    if ((data.Items || []).length < pageSize) { reachedEnd = true; break; }
  }

  const urlTemplate = env.SC_PRODUCT_URL || "https://lgd.delta.sellercloud.com/catalog/catalog-details.aspx?ID={sku}";
  const url = (sku) => urlTemplate.replace("{sku}", encodeURIComponent(sku));
  const stamp = nowStamp();
  const muts = [];
  let created = 0, updated = 0, movedOut = 0;

  // The whole pass ran in this one run: rows with nothing new aren't rewritten (fewer monday calls); the end-of-pass
  // check below still knows they were seen. A pass over several runs stamps every row, as before.
  const compact = startedThisRun && reachedEnd;
  let unchanged = 0;
  for (const { p, counted } of products) {
    const sku = String(p.ID ?? "").trim();
    if (!sku) continue;
    const existing = board.items.get(sku.toLowerCase());
    const inStock = counted !== null ? counted > 0 : num(p.InventoryAvailableQty) > 0;
    const group = inStock ? board.inStock : board.outStock;
    const name = (p.ProductName || sku).slice(0, 255);
    const cols = {
      [COLS.total]: String(num(p.InventoryAvailableQty)),
      [COLS.physical]: String(num(p.PhysicalQty)),
      [COLS.sellable]: counted === null ? "" : String(counted),
      [COLS.upc]: p.UPC ? String(p.UPC) : "",
      [COLS.changed]: stamp, // "Last checked"
    };
    if (p.ImageUrl && (!existing || existing.photo !== p.ImageUrl)) cols[COLS.photo] = { url: p.ImageUrl, text: "Photo" };
    cols[COLS.link] = { url: url(sku), text: sku }; // set on every check, so existing rows get it too
    if (!existing) {
      cols[COLS.sku] = sku;
      muts.push(`create_item(board_id:${boardId}, group_id:${gql(group)}, item_name:${gql(name)}, column_values:${gql(JSON.stringify(cols))}){id}`);
      board.items.set(sku.toLowerCase(), { id: null, group });
      created++;
    } else {
      const same = existing.name === name && existing.group === group && existing.total === cols[COLS.total] && existing.physical === cols[COLS.physical]
        && existing.sellable === cols[COLS.sellable] && existing.upc === cols[COLS.upc] && !cols[COLS.photo];
      if (compact && same) { existing.checked = stampText(stamp); unchanged++; continue; }
      if (existing.name !== name) cols.name = name;
      muts.push(`change_multiple_column_values(board_id:${boardId}, item_id:${existing.id}, column_values:${gql(JSON.stringify(cols))}){id}`);
      if (existing.group !== group) muts.push(`move_item_to_group(item_id:${existing.id}, group_id:${gql(group)}){id}`);
      existing.checked = stampText(stamp);
      updated++;
    }
  }
  state.checked += products.length;
  // Remove duplicate rows (the stale copies; the kept row is the most recently synced).
  const dupesRemoved = board.dups.filter((d) => d.id).map((d) => ({ id: d.id, name: d.name, lastChecked: d.checked || null }));
  for (const d of dupesRemoved) muts.push(`delete_item(item_id:${d.id}){id}`);

  // End of a full pass: anything not checked during it is no longer in stock at the Warehouse company.
  if (reachedEnd) {
    for (const it of board.items.values()) {
      if (!it.id || it.group === board.outStock) continue;
      if (it.checked && it.checked >= state.passStart) continue;
      const cols = { [COLS.total]: "0", [COLS.physical]: "0", [COLS.sellable]: "0", [COLS.changed]: stamp };
      muts.push(`change_multiple_column_values(board_id:${boardId}, item_id:${it.id}, column_values:${gql(JSON.stringify(cols))}){id}`);
      muts.push(`move_item_to_group(item_id:${it.id}, group_id:${gql(board.outStock)}){id}`);
      movedOut++;
    }
    state.done = true;
  }

  const summary = {
    board: boardId,
    thisRun: { products: products.length, created, updated, unchanged, movedOut, recounted, reused, duplicatesRemoved: dupesRemoved, stoppedBusy, stoppedForHub,
      sellercloudCalls: scCalls - scAtStart },
    pass: { started: state.passStart + " UTC", checked: state.checked, total: state.total, finished: state.done },
    dry,
  };
  if (dry) return summary;

  for (let i = 0; i < muts.length; i += 20) {
    const chunk = muts.slice(i, i + 20).map((m, k) => `m${k}: ${m}`).join("\n");
    await mondayApi(env, `mutation {\n${chunk}\n}`);
  }
  const when = stampText(stamp).slice(0, 16) + " UTC";
  const progress = state.done
    ? `Last full sync finished ${when}: ${state.checked} products checked. ("Last checked" changes only when a row changes.)`
    : `Sync in progress: ${state.checked}${state.total ? " of " + state.total : ""} products checked so far (last run ${when}). It continues on the next run.`;
  await mondayApi(env, `mutation($b:ID!,$v:String!){ update_board(board_id:$b, board_attribute:description, new_value:$v) }`, {
    b: boardId,
    v: `Filled from Sellercloud (WAREHOUSE company). "Available (Skustack)" counts Skustack Warehouse only. Read-only copy: changes here are overwritten. ${progress}\n[sync-state ${JSON.stringify(state)}]`,
  });
  summary.subrequests = subrequests;
  summary.seconds = Math.round((Date.now() - started) / 100) / 10;
  return summary;
}

// ───────────────────────── Refresh now (the Hub's "Refresh Sellercloud" button) ─────────────────────────
// Dec 7: the full sync step rewrote every row it checked, so one press could run past the Hub's 50 s wait; the Hub
// then gave up, Cloudflare cut the run off before it saved where it was, and the next press started over. A press now
// runs its own quick pass in short steps (about 12 s each): it reads the catalog pages, adds new products and rewrites
// only rows whose numbers, name, UPC or photo changed. Out-of-stock moves stay with the timed sync (every 30 min), and
// the timed sync's own progress is never touched. Writes only to the Sellercloud Products board.
const MANUAL_KEY = "manual-refresh-v1";
async function runManualRefresh(env, { start = false, seconds = 12 } = {}) {
  if (await caches.default.match(SYNC_LOCK).catch(() => null)) return { skipped: true, message: "Another copy from Sellercloud is running. Waiting for it to finish…" };
  await caches.default.put(SYNC_LOCK, new Response("1", { headers: { "cache-control": "max-age=180" } })).catch(() => {});
  try { return await manualRefreshOnce(env, start, seconds); }
  finally { await caches.default.delete(SYNC_LOCK).catch(() => {}); }
}
async function manualRefreshOnce(env, start, seconds) {
  subrequests = 0;
  const scAtStart = scCalls;
  const started = Date.now();
  let st = start ? null : await sharedGet(env, MANUAL_KEY);
  if (st && st.done && !start) return { state: st };
  if (!st || st.done) st = { page: 1, pageSize: 50, checked: 0, total: null, created: 0, updated: 0, done: false, at: Date.now() };
  const budget = parseInt(env.SUBREQUEST_LIMIT || "900", 10);
  const scMax = Math.max(20, parseInt(env.SYNC_MAX_CALLS || "300", 10) || 300);
  const boardId = syncBoardId(env);
  const board = await readBoard(env, boardId);
  const companyId = await warehouseCompanyIdForSync(env);
  const products = [];
  let stoppedBusy = null;
  const room = () => Math.min(budget - subrequests - Math.ceil((products.length + 1) / 20) - 5, scMax - (scCalls - scAtStart));
  while (room() > 2 && Date.now() - started < seconds * 1000) {
    const data = await scGet(env, "/catalog", { companyID: companyId ? [companyId] : undefined, physicalQtyFrom: 1, pageNumber: st.page, pageSize: st.pageSize });
    if (data.TotalResults != null) st.total = data.TotalResults;
    const list = (data.Items || []).filter((p) => companyMatches(env, p));
    const pageProducts = list.map((p) => {
      const ex = board.items.get(String(p.ID ?? "").trim().toLowerCase());
      const same = ex && ex.sellable !== "" && num(ex.total) === num(p.InventoryAvailableQty) && num(ex.physical) === num(p.PhysicalQty);
      return { p, counted: same ? num(ex.sellable) : null, need: !same };
    });
    const toLookUp = pageProducts.filter((x) => x.need);
    if (Math.max(0, room() - 1) < toLookUp.length) break;
    let busyHit = null;
    await pool(toLookUp, 4, async (x) => {
      if (busyHit) return;
      try { x.counted = await countedQty(env, String(x.p.ID)); } catch (e) { x.counted = null; if (e.busy) busyHit = e; }
    });
    if (busyHit) { stoppedBusy = busyHit.message; break; }
    products.push(...pageProducts);
    st.page++;
    st.checked += pageProducts.length;
    if ((data.Items || []).length < st.pageSize) { st.done = true; break; }
  }
  const urlTemplate = env.SC_PRODUCT_URL || "https://lgd.delta.sellercloud.com/catalog/catalog-details.aspx?ID={sku}";
  const url = (sku) => urlTemplate.replace("{sku}", encodeURIComponent(sku));
  const stamp = nowStamp();
  const muts = [];
  for (const { p, counted } of products) {
    const sku = String(p.ID ?? "").trim();
    if (!sku) continue;
    const existing = board.items.get(sku.toLowerCase());
    const inStock = counted !== null ? counted > 0 : num(p.InventoryAvailableQty) > 0;
    const group = inStock ? board.inStock : board.outStock;
    const name = (p.ProductName || sku).slice(0, 255);
    const cols = {
      [COLS.total]: String(num(p.InventoryAvailableQty)),
      [COLS.physical]: String(num(p.PhysicalQty)),
      [COLS.sellable]: counted === null ? "" : String(counted),
      [COLS.upc]: p.UPC ? String(p.UPC) : "",
      [COLS.changed]: stamp,
    };
    if (p.ImageUrl && (!existing || existing.photo !== p.ImageUrl)) cols[COLS.photo] = { url: p.ImageUrl, text: "Photo" };
    cols[COLS.link] = { url: url(sku), text: sku };
    if (!existing) {
      cols[COLS.sku] = sku;
      muts.push(`create_item(board_id:${boardId}, group_id:${gql(group)}, item_name:${gql(name)}, column_values:${gql(JSON.stringify(cols))}){id}`);
      board.items.set(sku.toLowerCase(), { id: null, group });
      st.created++;
      continue;
    }
    const same = existing.name === name && existing.group === group && existing.total === cols[COLS.total] && existing.physical === cols[COLS.physical]
      && existing.sellable === cols[COLS.sellable] && existing.upc === cols[COLS.upc] && !cols[COLS.photo];
    if (same) continue;
    if (existing.name !== name) cols.name = name;
    muts.push(`change_multiple_column_values(board_id:${boardId}, item_id:${existing.id}, column_values:${gql(JSON.stringify(cols))}){id}`);
    if (existing.group !== group) muts.push(`move_item_to_group(item_id:${existing.id}, group_id:${gql(group)}){id}`);
    st.updated++;
  }
  for (let i = 0; i < muts.length; i += 20) {
    const chunk = muts.slice(i, i + 20).map((m, k) => `m${k}: ${m}`).join("\n");
    await mondayApi(env, `mutation {\n${chunk}\n}`);
  }
  await sharedPut(env, MANUAL_KEY, st, 3600);
  return { state: st, stoppedBusy, seconds: Math.round((Date.now() - started) / 100) / 10, sellercloudCalls: scCalls - scAtStart };
}

// ───────────────────────── Ask the crew for items (Google Chat) ─────────────────────────
//   CHAT_WEBHOOK (Secret) the Google Chat space's incoming webhook URL. The worker posts ONLY there.
const CHAT_PREFIX = "https://chat.googleapis.com/v1/spaces/";

async function postToChat(env, text) {
  const hook = (env.CHAT_WEBHOOK || "").trim();
  if (!hook) throw new HttpError(500, "CHAT_WEBHOOK is not set. Add it as a Secret.");
  if (!hook.startsWith(CHAT_PREFIX)) throw new HttpError(500, "CHAT_WEBHOOK must be a Google Chat webhook link.");
  const r = await fetch(hook, {
    method: "POST",
    headers: { "content-type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ text }),
  });
  if (!r.ok) throw new HttpError(502, `Google Chat refused the message (${r.status}).`);
}

// Stops the same SKU being posted twice within a minute (double clicks).
const guardKey = (sku) => new Request("https://pull-guard.invalid/" + encodeURIComponent(sku));
async function recentlyPosted(sku) {
  return !!(await caches.default.match(guardKey(sku)));
}
async function markPosted(sku) {
  await caches.default.put(guardKey(sku), new Response("1", { headers: { "cache-control": "max-age=60" } }));
}

// Bins for the crew message: the product's Skustack bins that hold stock (read-only).
async function skustackBins(env, sku) {
  try {
    const { bins } = await productBins(env, sku);
    const list = bins.filter((b) => b.qty > 0).slice(0, 5);
    return list.length ? list : null;
  } catch {
    return null; // bins are a bonus; the message still goes out without them
  }
}

async function pullRequest(env, { sku, qty, note }) {
  needCompany(env);
  const found = await scGet(env, "/catalog", { SKU: [sku], pageNumber: 1, pageSize: 5 });
  const product = (found.Items || []).find((p) => String(p.ID ?? p.ProductID) === sku) || (found.Items || [])[0];
  if (!product) throw new HttpError(404, "No product with this SKU in Sellercloud.");
  if (!companyMatches(env, product))
    throw new HttpError(409, `This SKU belongs to ${product.CompanyName || "another company"}, not WAREHOUSE.`);
  // Nov 23: the crew chat message is only the SKU, nothing else for now.
  // Stock and bin lookups are skipped here so a request uses fewer Sellercloud calls.
  if (await recentlyPosted(sku)) throw new HttpError(429, "This SKU was already posted in the last minute.");
  const lines = [sku];
  await markPosted(sku); // mark first so a fast double click doesn't post twice
  try {
    await postToChat(env, lines.join("\n"));
  } catch (e) {
    await caches.default.delete(guardKey(sku)).catch(() => {});
    throw e;
  }
  return { posted: true, sku, qty: qty || null, available: null, bins: [] };
}

// ---------------------------------------------------------------------------------------------
// Kit assembly (Sellercloud's SOAP web service, the same calls as Sellercloud's SellerHub app).
//
// SWITCHED OFF until ASSEMBLE_ENABLED is set to the Text value "yes". While it's off, the only
// SOAP calls the worker makes are reads (GetCurrentUser, ProductKit_GetKitDetails, the WSDL list).
// The one call that changes stock, ProductKit_Assemble_New_4, is only reachable through
// POST /assemble, which also needs ASSEMBLE_KEY, and is limited to:
//   - ASSEMBLE_WAREHOUSE (default 3232 = Skustack Warehouse), nothing else;
//   - kits under the WAREHOUSE company that have a recipe in Sellercloud;
//   - at most ASSEMBLE_MAX_QTY kits per press (default 1, for the first test);
//   - enough of every part in that warehouse (otherwise it's blocked with a message);
//   - one assembly per monday item (itemId), plus a one-minute double-click guard.
// After assembling it reads the stock again and only reports done when it really moved.
// ---------------------------------------------------------------------------------------------

const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const xmlUnesc = (s) => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const tagAll = (xml, name) => [...xml.matchAll(new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`, "g"))].map((m) => m[1]);
const tag1 = (xml, name) => { const a = tagAll(xml, name); return a.length ? xmlUnesc(a[0].trim()) : null; };

async function soapUrl(env) {
  if (env.SC_SOAP_URL) return env.SC_SOAP_URL.trim();
  const host = new URL(await getBase(env)).hostname; // e.g. lgd.api.sellercloud.com
  const code = host.split(".")[0];
  return `https://${code}.ws.sellercloud.com/scservice.asmx`;
}

// Read-only SOAP calls the worker may make. Nothing here adjusts, sets, transfers or adds stock.
const SOAP_READS = new Set(["GetCurrentUser", "ProductKit_GetKitDetails", "ProductKit_ListKitItems", "ProductWarehouseBin_ListAll_New", "WarehouseBin_ListAll",
  "ProductWarehouseBin_All_ByBinName"]);
const SOAP_ASSEMBLE = "ProductKit_Assemble_New_4";
const SOAP_DISASSEMBLE = "ProductKit_Disassemble_New3";
// Removes the small 0.1 leftover from the From bin after an assembly (found on Shragy's server via /soapops?q=bin).
const SOAP_ADJUST = "WarehouseBin_AdjustQtyByName_WithReason";
// Nov 23: a kit part's qty on a kit with stock. The Kits import and SOAP AddKitItem both re-add the part, and Sellercloud
// refuses that on a kit with stock ("Please remove inventory before you add new item in kit"). The web Kit tab edits the
// qty in place through a JSON call on the "delta" host (KitTool/Load and KitTool/Save); the worker signs in there with its
// own Sellercloud login (delta's /api/token, checked with /kittool on Nov 23). See editKitParts.

async function soapCall(env, op, bodyXml, opts = {}) {
  // binCreate: the one bin-making call createBins picked from the WSDL (Dec 22). Treated like a stock call: needs
  // ASSEMBLE_ENABLED, never cached, never repeated on its own.
  const binMake = !!opts.binCreate && opts.binCreate === op && (op === String(env.BIN_CREATE_OP || "").trim() || binCreateLooks(op));
  const stockOp = op === SOAP_ASSEMBLE || op === SOAP_DISASSEMBLE || op === SOAP_ADJUST || binMake;
  if (!SOAP_READS.has(op) && !stockOp) throw new HttpError(500, `SOAP call ${op} is not allowed.`);
  if (stockOp && !assembleOn(env)) throw new HttpError(403, "Kit assembly is switched off.");
  if (!env.SC_USERNAME || !env.SC_PASSWORD) throw new HttpError(500, "SC_USERNAME or SC_PASSWORD is not set.");
  const off = ["AlwaysRecalculateWeight", "CalculateWeightIgnoreZeroWeightProducts", "AllowAnyProductShippingMethods",
    "FetchUserDefinedColumnsForProducts", "FetchUserDefinedColumnsForOrder", "SkipBundleItemQtyUpdating", "DoNotGetClientUser",
    "SkipCWAShippingRules", "DontIncludePORMAImages", "IncludeClientUserAddressBook", "SaveOrderPackageDimensions",
    "IncludeClientUserDocuments", "IncludeOrderTargetInfo", "IncludeWalmartOrderSpecificData", "SkipProductMetadata",
    "IncludePODetails", "IncludeShippingSuggestions", "UseOptimizedProductLoading", "CreateNewProducts", "SplitItems",
    "PaymentNotNeeded", "DoNotDownloadImageData", "BulkWipeRelationships", "BulkDeleteShadows", "BulkResetOffsetQty",
    "UseCache", "DontNeedCompanyProfile"].map((k) => `<${k}>false</${k}>`).join("");
  const envelope = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
<soap:Header><AuthHeader xmlns="http://api.sellercloud.com/"><UserName>${xmlEsc(env.SC_USERNAME)}</UserName><Password>${xmlEsc(env.SC_PASSWORD)}</Password><ValidateDeviceID>false</ValidateDeviceID></AuthHeader><ServiceOptions xmlns="http://api.sellercloud.com/">${off}</ServiceOptions></soap:Header>
<soap:Body><${op} xmlns="http://api.sellercloud.com/">${bodyXml}</${op}></soap:Body>
</soap:Envelope>`;
  const send = async () => {
    // Reads wait and try again when Sellercloud says "too many requests"; stock calls never repeat on their own.
    for (let attempt = 0; ; attempt++) {
      if (!stockOp) await waitIfBusy();
      subrequests++; scCalls++;
      const r = await fetch(await soapUrl(env), {
        method: "POST",
        headers: { "content-type": "text/xml; charset=utf-8", SOAPAction: `"http://api.sellercloud.com/${op}"` },
        body: envelope,
      });
      if (r.status === 409 || r.status === 429) {
        const said = (tag1(await r.text().catch(() => ""), "faultstring") || "").slice(0, 200);
        noteRefusal(op, r.status, said, r);
        const ms = busyWait(r, attempt, said);
        noteBusy(ms);
        if (!stockOp && attempt < 6 && Date.now() + ms < deadline) { await sleep(ms); continue; }
        throw busyError(r.status, op, said, r);
      }
      const text = await r.text();
      const fault = tag1(text, "faultstring");
      if (fault) throw new HttpError(502, `Sellercloud said: ${fault.slice(0, 300)}`);
      if (!r.ok) throw new HttpError(502, `Sellercloud ${op} failed (${r.status}).`);
      return text;
    }
  };
  return stockOp ? send() : cachedRead("soap", op + "|" + bodyXml, readTtl("soap", op), send);
}

const assembleOn = (env) => (env.ASSEMBLE_ENABLED || "").trim().toLowerCase() === "yes";
const assembleWarehouse = (env) => Number((env.ASSEMBLE_WAREHOUSE || "3232").trim());
// Shragy, Nov 19: the break-down puts the 0.1 units into one 0.1 bin, and the assembly takes them from there.
const bridgeBinName = (env) => String(env.BRIDGE_BIN || "0.1oz_Bulk_Bin").trim();
const assembleMax = (env) => Math.max(1, parseInt(env.ASSEMBLE_MAX_QTY || "1", 10) || 1);

let cachedUserId = null;
async function scUserId(env) {
  if (cachedUserId != null) return cachedUserId;
  const xml = await soapCall(env, "GetCurrentUser", "");
  const id = parseInt(tag1(xml, "UserID") || "", 10);
  if (!Number.isFinite(id)) throw new HttpError(502, "Sellercloud didn't return the user's ID.");
  return (cachedUserId = id);
}

async function kitRecipe(env, sku) {
  const xml = await soapCall(env, "ProductKit_GetKitDetails", `<KitParentProductID>${xmlEsc(sku)}</KitParentProductID>`);
  return tagAll(xml, "KitItemDetail").map((d) => ({
    sku: tag1(d, "ChildProductId"),
    perKit: Number(tag1(d, "Qty")) || 0,
  })).filter((p) => p.sku && p.perKit > 0);
}

// Tiny XML reader: turns a SOAP reply into a tree of { name, kids, text }.
function xmlTree(xml) {
  const root = { name: "#root", kids: [], text: "" };
  const stack = [root];
  const re = /<(\/?)([\w.:-]+)[^>]*?(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[4] !== undefined) { top.text += m[4]; continue; }
    if (m[2].startsWith("?") || m[0].startsWith("<?") || m[0].startsWith("<!")) continue;
    const name = m[2].includes(":") ? m[2].split(":").pop() : m[2];
    if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
    const node = { name, kids: [], text: "" };
    top.kids.push(node);
    if (!m[3]) stack.push(node);
  }
  return root;
}
const kid = (n, ...names) => {
  for (const want of names) {
    const k = n.kids.find((c) => c.name.toLowerCase() === want.toLowerCase());
    if (k) return xmlUnesc(k.text.trim());
  }
  return null;
};

// Bins of one product in the assembly warehouse, with qty, read from Sellercloud's
// ProductWarehouseBin_ListAll_New (a read). Returns { bins: [{bin, qty, physical, sellable}], raw }.
async function productBins(env, sku) {
  const xml = await soapCall(env, "ProductWarehouseBin_ListAll_New",
    `<ProductIdentifier>${xmlEsc(sku)}</ProductIdentifier><WarehouseID>${assembleWarehouse(env)}</WarehouseID>`);
  const bins = [];
  const walk = (n) => {
    const name = kid(n, "BinName", "Name");
    const hasBin = n.kids.some((c) => /^binname$/i.test(c.name));
    if (hasBin && name) {
      // Sellercloud's reply (checked Nov 19) gives BinName, BinID and QtyAvailable per bin;
      // it has no physical qty or sellable flag per bin.
      const avail = kid(n, "QtyAvailable", "AvailableQty", "Qty", "Quantity", "BinQty");
      bins.push({ bin: name, binId: kid(n, "BinID"), qty: num(avail) });
      return;
    }
    n.kids.forEach(walk);
  };
  walk(xmlTree(xml));
  bins.sort((a, b) => b.qty - a.qty);
  return { bins, raw: xml };
}

// The SOAP service's own list of calls (WSDL), kept for the life of the worker instance.
let wsdlCache = null;
async function wsdlText(env) {
  if (wsdlCache) return wsdlCache;
  subrequests++;
  const r = await fetch((await soapUrl(env)) + "?WSDL");
  if (!r.ok) throw new HttpError(502, `Couldn't read the SOAP service list (${r.status}).`);
  return (wsdlCache = await r.text());
}
const wsdlOpNames = (wsdl) => [...new Set([...wsdl.matchAll(/<wsdl:operation name="([^"]+)"/g)].map((m) => m[1]))];
// One SOAP call's input fields from Sellercloud's own WSDL: name, type, minOccurs, nillable.
const opFieldsMemo = new Map();
async function opFields(env, op) {
  if (opFieldsMemo.has(op)) return opFieldsMemo.get(op);
  const wsdl = await wsdlText(env);
  // indexOf, not a regex over the whole WSDL: the WSDL is large and a regex per call ran out of CPU (Nov 19).
  const open = `<s:element name="${op}">`;
  const a = wsdl.indexOf(open);
  const b = a < 0 ? -1 : wsdl.indexOf("</s:element>", a);
  const inner = a < 0 || b < 0 ? "" : wsdl.slice(a + open.length, b);
  const out = [...inner.matchAll(/<s:element\b([^>]*)\/?>/g)].map((x) => {
    const at = x[1], g = (k) => (at.match(new RegExp(`\\b${k}="([^"]+)"`)) || [])[1] || null;
    return { name: g("name"), type: (g("type") || "").replace(/^\w+:/, ""), minOccurs: g("minOccurs"), nillable: g("nillable") };
  }).filter((x) => x.name);
  opFieldsMemo.set(op, out);
  return out;
}
// The expiry date sent with a stock change (disassemble, bin adjust). SellerHub sent "now", which stamps the
// new units as expiring at once, so by the assembly they're already expired (a suspect for the Nov 19 assemble
// failure). Now: EXPIRY_DATE (Text, optional) if set; else no date when Sellercloud's WSDL lets the field be left
// out or empty; else a far-future date.
async function expiryXml(env, op) {
  const fixed = String(env.EXPIRY_DATE || "").trim();
  if (fixed) return `<ExpiryDate>${xmlEsc(fixed)}</ExpiryDate>`;
  const f = (await opFields(env, op).catch(() => [])).find((x) => x.name === "ExpiryDate");
  if (f && f.minOccurs === "0") return "";
  if (f && f.nillable === "true") return `<ExpiryDate xsi:nil="true" />`;
  return `<ExpiryDate>2099-12-31T00:00:00</ExpiryDate>`;
}
// Builds a SOAP call's body in the exact order and with every field Sellercloud's own WSDL lists for it.
// Sellercloud's page fills fields our old body left out (Nov 19: its assembly carried a serial), and a left-out
// text field reaches Sellercloud as null, which fits its "Object reference not set". Known values come from
// `known` (matched by name, any case); fields we don't know get a safe default: a new serial for serial
// fields, `note` for note/comment/reason fields, empty text, 0, false, or the expiry rule for dates.
// Returns { xml, filled: [{name, value, how}] }. If the WSDL can't be read, sends `known` as given.
const newSerial = () => { const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", b = crypto.getRandomValues(new Uint8Array(10)); return [...b].map((x) => a[x % a.length]).join(""); };
async function wsdlBody(env, op, known, note) {
  const fields = await opFields(env, op).catch(() => []);
  const k = Object.fromEntries(Object.entries(known).map(([n, v]) => [n.toLowerCase(), v]));
  if (!fields.length) return { xml: Object.entries(known).map(([n, v]) => `<${n}>${v && typeof v === "object" && "raw" in v ? v.raw : xmlEsc(v)}</${n}>`).join(""), filled: [], fromWsdl: false };
  const filled = [];
  let xml = "";
  for (const f of fields) {
    const lc = f.name.toLowerCase(), t = (f.type || "").toLowerCase();
    if (lc in k) {
      const v = k[lc];
      if (v && typeof v === "object" && "raw" in v) { xml += `<${f.name}>${v.raw}</${f.name}>`; filled.push({ name: f.name, value: v.show || v.raw, how: "ours" }); }
      else { xml += `<${f.name}>${xmlEsc(v)}</${f.name}>`; filled.push({ name: f.name, value: String(v), how: "ours" }); }
      continue;
    }
    let v, how = "default";
    if (t === "datetime") {
      const fixed = String(env.EXPIRY_DATE || "").trim();
      if (!fixed && f.minOccurs === "0") { filled.push({ name: f.name, value: "(left out)", how }); continue; }
      if (!fixed && f.nillable === "true") { xml += `<${f.name} xsi:nil="true" />`; filled.push({ name: f.name, value: "(empty)", how }); continue; }
      v = fixed || "2099-12-31T00:00:00";
    } else if (/serial/.test(lc) && t === "string") { v = newSerial(); how = "new serial"; }
    else if (/note|comment|reason|memo/.test(lc) && t === "string") v = note || "";
    else if (t === "string") v = "";
    else if (t === "boolean") v = "false";
    else if (/^(int|long|short|decimal|double|float|unsignedint|unsignedlong)$/.test(t)) v = "0";
    else if (f.minOccurs === "0") { filled.push({ name: f.name, value: "(left out)", how: "unknown type " + f.type }); continue; }
    else throw new HttpError(500, `Sellercloud's ${op} needs ${f.name} (${f.type}), which I don't know how to fill. Nothing was sent.`);
    xml += `<${f.name}>${xmlEsc(v)}</${f.name}>`;
    filled.push({ name: f.name, value: v, how });
  }
  return { xml, filled, fromWsdl: true };
}
// Every field of every bin row in a ProductWarehouseBin_ListAll_New reply (lot, expiry and the rest), read-only.
function binRowsAll(xml) {
  const rows = [];
  const walk = (n) => {
    if (n.kids.some((c) => /^binname$/i.test(c.name))) {
      rows.push(Object.fromEntries(n.kids.filter((c) => !c.kids.length).map((c) => [c.name, xmlUnesc(c.text.trim())])));
      return;
    }
    n.kids.forEach(walk);
  };
  walk(xmlTree(xml));
  return rows;
}
// All bin names in the assembly warehouse, for typing a From or To bin with suggestions.
// Sellercloud's WarehouseBin_ListAll(WarehouseID) (a read; confirmed live Nov 19, 788 bins in 3232).
// Disabled bins are left out. Kept for 10 minutes.
let binListCache = null; // { at, names, raw }
async function warehouseBinNames(env) {
  if (binListCache && Date.now() - binListCache.at < 10 * 60 * 1000) return binListCache;
  const wh = assembleWarehouse(env);
  const xml = await soapCall(env, "WarehouseBin_ListAll", `<WarehouseID>${wh}</WarehouseID>`);
  const names = new Set();
  const walk = (n) => {
    const name = kid(n, "BinName");
    if (name) {
      const whId = kid(n, "WarehouseID");
      if ((whId == null || Number(whId) === wh) && !/^true$/i.test(kid(n, "IsDisabled") || "")) names.add(name);
      return;
    }
    n.kids.forEach(walk);
  };
  walk(xmlTree(xml));
  binListCache = { at: Date.now(), names: [...names].sort((a, b) => a.localeCompare(b)), raw: xml };
  return binListCache;
}

// ---- New bins (Dec 22, Shragy: "all prod bins are used out add 10 more"). POST /assemble/bins/create {names, template}
// (ASSEMBLE_KEY, only when ASSEMBLE_ENABLED = yes). Makes each missing bin in Skustack Warehouse, set up like the template
// bin (default PROD_01: same Sellable, BinType and other settings), one at a time, each read back before the next.
// Sellercloud's bin-making SOAP call wasn't known (PROD_01..25 were made on its web page), so the worker picks it from
// Sellercloud's own WSDL: a WarehouseBin call named add/create/insert/save whose inputs it can fill. BIN_CREATE_OP (Text,
// optional) names it outright. When there isn't exactly one such call, nothing is sent and the answer lists the calls.
// Never changes, moves or deletes an existing bin or any stock. Names that already exist (or exist disabled) are skipped.
const BIN_CREATE_MAX = 10;
const BIN_NAME_OK = /^[A-Za-z0-9_.-]{1,40}$/;
const BIN_LOCK = new Request("https://sellercloud-link.internal/binlock");
const binCreateLooks = (n) => /^WarehouseBins?_/i.test(n) && /(add|create|insert|save|new)/i.test(n)
  && !/(qty|quantity|product|adjust|transfer|move|serial|lot|picture|image|delete|remove|update|setqty|get|list|all|find|search|merge|disable|enable|rename|print|label|order|kit|exist|valid)/i.test(n);
// One bin's row (simple fields only) from a WarehouseBin_ListAll reply, disabled bins included. null = no such bin.
function binRowOf(raw, name) {
  let row = null;
  const walk = (n) => {
    if (row) return;
    const bn = n.kids.find((c) => /^binname$/i.test(c.name) && !c.kids.length);
    if (bn) {
      if (xmlUnesc(bn.text.trim()).toLowerCase() === name.toLowerCase())
        row = Object.fromEntries(n.kids.filter((c) => !c.kids.length).map((c) => [c.name, xmlUnesc(c.text.trim())]));
      return;
    }
    n.kids.forEach(walk);
  };
  walk(xmlTree(raw));
  return row;
}
const BIN_NUM_TYPES = /^(int|long|short|decimal|double|float|unsignedint|unsignedlong|unsignedshort|byte|unsignedbyte)$/;
// A WSDL type the worker can write as plain text: xsd basics, or a simpleType (an enum like BinType).
const binPlainType = (wsdl, t) => {
  const lc = String(t || "").toLowerCase();
  return lc === "string" || lc === "boolean" || lc === "datetime" || lc === "guid" || BIN_NUM_TYPES.test(lc)
    || wsdl.includes(`<s:simpleType name="${String(t).replace(/[^\w]/g, "")}">`);
};
// An enum's names from the WSDL (e.g. WarehouseBinTypeType: Normal, ...). [] when the type isn't an enum.
function wsdlEnumValues(wsdl, type) {
  const open = `<s:simpleType name="${String(type || "").replace(/[^\w]/g, "")}">`;
  const a = wsdl.indexOf(open);
  if (a < 0) return [];
  const b = wsdl.indexOf("</s:simpleType>", a);
  const inner = wsdl.slice(a, b < 0 ? undefined : b);
  return [...inner.matchAll(/<s:enumeration value="([^"]*)"/g)].map((m) => m[1]);
}
// Dec 22: Sellercloud's bin calls name some fields differently from WarehouseBin_ListAll's rows, so a field is filled
// from the template row by any of these names.
const BIN_TPL_ALIASES = {
  issellable: ["IsSellable", "Sellable"], sellable: ["Sellable", "IsSellable"],
  unitcapacity: ["UnitCapacity", "Capacity", "BinCapacity"], capacity: ["Capacity", "UnitCapacity"],
  locationtype: ["LocationType", "LocationTypeID", "BinLocationType", "WarehouseBinLocationType"],
  bintype: ["BinType", "BinTypeID", "WarehouseBinType"],
  isprimary: ["IsPrimary", "Primary", "IsPrimaryBin"],
  locationregion: ["LocationRegion", "LocationRegionID", "Region", "RegionID"],
};
function tplValue(tpl, fieldName) {
  if (!tpl) return null;
  const names = BIN_TPL_ALIASES[fieldName.toLowerCase()] || [fieldName];
  for (const n of names) {
    const k = Object.keys(tpl).find((x) => x.toLowerCase() === n.toLowerCase());
    if (k != null && String(tpl[k]).trim() !== "") return String(tpl[k]).trim();
  }
  return null;
}
const BIN_NEVER_INPUT = /product|sku|qty|quantity|grade|serial|lot|order|kit/i;
const BIN_ENUM_PREFER = /^(normal|regular|standard|default|none|bin|shelf|storage)$/i;
// One field's value: the new name, the warehouse, 0 for a new record's id, the template bin's value (by name or alias,
// in the form the WSDL wants), else a safe default. { skip } = leave out (optional). null = can't fill.
// note: set when the value is a fallback rather than the template's own (shown in the answer).
function binFieldValue(wsdl, f, name, wh, tpl) {
  const lc = f.name.toLowerCase(), t = String(f.type || "").toLowerCase(), optional = f.minOccurs === "0";
  if (lc === "binname" || lc === "name") return { v: name };
  if (lc === "warehouseid") return { v: String(wh) };
  if (lc === "id" || lc === "binid" || lc === "warehousebinid") return { v: "0" };
  if (t === "datetime") return optional ? { skip: true } : { v: new Date().toISOString().slice(0, 19) };
  const raw = tplValue(tpl, f.name);
  const enums = wsdlEnumValues(wsdl, f.type);
  if (enums.length) {
    if (raw != null) {
      const hit = enums.find((e) => e.toLowerCase() === raw.toLowerCase());
      if (hit) return { v: hit };
      if (/^\d+$/.test(raw) && Number(raw) < enums.length) return { v: enums[Number(raw)], note: `${f.name}: ${enums[Number(raw)]} (PROD_01 has ${raw})` };
    }
    if (optional) return { skip: true };
    const pick = enums.find((e) => BIN_ENUM_PREFER.test(e)) || enums[0];
    return { v: pick, note: `${f.name}: ${pick} (${raw == null ? "not on PROD_01" : `PROD_01 has ${raw}`}; choices ${enums.join("/")})` };
  }
  if (t === "boolean") {
    if (raw != null && /^(true|false|1|0|yes|no)$/i.test(raw)) return { v: /^(true|1|yes)$/i.test(raw) ? "true" : "false" };
    if (optional) return { skip: true };
    const v = /sellable/.test(lc) ? "true" : "false";
    return { v, note: `${f.name}: ${v} (not on PROD_01)` };
  }
  if (BIN_NUM_TYPES.test(t)) {
    if (raw != null && /^-?\d+(\.\d+)?$/.test(raw)) return { v: /^(int|long|short|byte|unsigned)/.test(t) ? String(Math.trunc(Number(raw))) : raw };
    if (optional) return { skip: true };
    return { v: "0" };
  }
  if (raw != null) return { v: raw };
  if (optional) return { skip: true };
  if (t === "string") return { v: "" };
  return null;
}
function binFieldsXml(wsdl, fields, name, wh, tpl) {
  let xml = "";
  const sent = [], notes = [];
  for (const f of fields) {
    const r = binFieldValue(wsdl, f, name, wh, tpl);
    if (!r) return null;
    if (r.skip) continue;
    xml += `<${f.name}>${xmlEsc(r.v)}</${f.name}>`;
    sent.push(`${f.name}=${r.v}`);
    if (r.note) notes.push(r.note);
  }
  return { xml, sent, notes };
}
// The body for one candidate call, or null when its inputs can't all be filled. Either plain inputs with the bin name
// and warehouse among them, or one input of a bin type whose fields include BinName and WarehouseID. A call that takes
// a product, qty or grade is never a bin-maker (WarehouseBin_CreateBin puts stock in; CreateGrades sets grades).
function binCreateBody(wsdl, inputs, name, wh, tpl) {
  if (!inputs.length || inputs.some((f) => BIN_NEVER_INPUT.test(f.name))) return null;
  if (inputs.every((f) => binPlainType(wsdl, f.type))) {
    const names = inputs.map((f) => f.name.toLowerCase());
    if (!names.some((n) => n === "binname" || n === "name") || !names.includes("warehouseid")) return null;
    return binFieldsXml(wsdl, inputs, name, wh, tpl);
  }
  if (inputs.length !== 1) return null;
  const inner = wsdlTypeFields(wsdl, inputs[0].type || "");
  const lc = inner.map((f) => f.name.toLowerCase());
  if (!lc.includes("binname") || !lc.includes("warehouseid") || inner.some((f) => BIN_NEVER_INPUT.test(f.name))) return null;
  if (inner.some((f) => !binPlainType(wsdl, f.type) && f.minOccurs !== "0")) return null;
  const b = binFieldsXml(wsdl, inner.filter((f) => binPlainType(wsdl, f.type)), name, wh, tpl);
  return b && { xml: `<${inputs[0].name}>${b.xml}</${inputs[0].name}>`, sent: b.sent, notes: b.notes };
}
// Dec 22: Shragy's Sellercloud offers 8 calls with "create" in the name. WarehouseBin_CreateNew is the one that sets
// everything a bin has (location type, primary, region, bin type, capacity, size, sellable), so it is used whenever it
// exists and can be filled; the request's op, then BIN_CREATE_OP, override it.
const BIN_CREATE_PREFERRED = "WarehouseBin_CreateNew";
async function binCreateOp(env, tpl, asked) {
  const wsdl = await wsdlText(env);
  const fixed = String(env.BIN_CREATE_OP || "").trim();
  const all = wsdlOpNames(wsdl);
  const named = fixed ? all.filter((n) => n === fixed) : all.filter(binCreateLooks);
  const candidates = [];
  for (const n of named) {
    const inputs = await opFields(env, n);
    const usable = !!binCreateBody(wsdl, inputs, "PROD_TEST", assembleWarehouse(env), tpl);
    candidates.push({ name: n, inputs: inputs.map((f) => `${f.name}:${f.type}${f.minOccurs === "0" ? "?" : ""}`), usable });
  }
  const want = asked || fixed || (candidates.some((c) => c.usable && c.name === BIN_CREATE_PREFERRED) ? BIN_CREATE_PREFERRED : "");
  // asked: the call named in the request (one of the candidates a first try listed, picked after a look at them).
  const usable = candidates.filter((c) => c.usable && (!want || c.name === want));
  return { op: usable.length === 1 ? usable[0].name : null, wsdl, candidates, fixed: fixed || null, asked: asked || null };
}
async function createBins(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Sellercloud writes are switched off.");
  const wh = assembleWarehouse(env);
  const names = [...new Set((Array.isArray(body?.names) ? body.names : []).map((n) => String(n || "").trim()).filter(Boolean))];
  if (!names.length) throw new HttpError(400, "Send names: the bins to make.");
  if (names.length > BIN_CREATE_MAX) throw new HttpError(400, `At most ${BIN_CREATE_MAX} bins at a time.`);
  const bad = names.filter((n) => !BIN_NAME_OK.test(n));
  if (bad.length) throw new HttpError(400, `These names can't be bins (letters, numbers, _ . - only, up to 40): ${bad.join(", ")}.`);
  const template = String(body?.template || "PROD_01").trim();
  if (await caches.default.match(BIN_LOCK).catch(() => null)) throw new HttpError(409, "Still making bins. Try again in a minute.");
  await caches.default.put(BIN_LOCK, new Response("1", { headers: { "cache-control": "max-age=120" } })).catch(() => {});
  try {
    binListCache = null;
    let list = await warehouseBinNames(env);
    const tpl = binRowOf(list.raw, template);
    if (!tpl) throw new HttpError(409, `${template} isn't a bin in Skustack Warehouse, so I can't copy its settings.`);
    const out = { ok: true, warehouse: wh, template, templateRow: tpl, already: [], disabled: [], created: [], failed: null, op: null };
    const todo = [];
    for (const n of names) {
      const row = binRowOf(list.raw, n);
      if (!row) todo.push(n);
      else if (/^true$/i.test(row.IsDisabled || "")) out.disabled.push(row.BinName || n);
      else out.already.push(row.BinName || n);
    }
    if (!todo.length) return out;
    const pick = await binCreateOp(env, tpl, String(body?.op || "").trim());
    out.candidates = pick.candidates;
    if (!pick.op) {
      out.ok = false;
      out.error = pick.candidates.length
        ? `Sellercloud has ${pick.candidates.length} call${pick.candidates.length === 1 ? "" : "s"} that might make a bin${pick.fixed ? ` (BIN_CREATE_OP ${pick.fixed})` : ""}${pick.asked ? `, and ${pick.asked} isn't one the worker can fill` : ", and I couldn't tell which one to use"}. Nothing was made.`
        : `I couldn't find a Sellercloud call that makes a bin${pick.fixed ? ` named ${pick.fixed}` : ""}. Nothing was made.`;
      return out;
    }
    out.op = pick.op;
    const inputs = await opFields(env, pick.op);
    for (const name of todo) {
      const b = binCreateBody(pick.wsdl, inputs, name, wh, tpl);
      let said = null;
      try { await soapCall(env, pick.op, b.xml, { binCreate: pick.op }); } catch (e) { said = e.message || String(e); }
      // Read back: the bin must now be in Skustack Warehouse's list.
      let row = null;
      for (let i = 0; i < 4 && !row; i++) {
        if (i) await sleep(1500);
        binListCache = null;
        list = await warehouseBinNames(env);
        row = binRowOf(list.raw, name);
      }
      if (!row) {
        out.ok = false;
        out.failed = { bin: name, sent: b.sent, error: said || "Sellercloud answered, but the bin isn't in Skustack Warehouse's list." };
        out.error = `Couldn't make bin ${name}${said ? ": " + said : "."} Stopped there; the bins after it weren't tried.`;
        break;
      }
      // The new bin must read back like the template (sellable, type, location, capacity, size). If not, stop here so
      // one wrong bin is the most there can be.
      const differs = Object.keys(tpl).filter((k) => /sellable|bintype|disabled|pickable|capacity|locationtype|locationregion|isprimary|^(width|length|height)$/i.test(k)
        && k in row && String(tpl[k]).trim().toLowerCase() !== String(row[k]).trim().toLowerCase());
      const made = { bin: row.BinName || name, id: row.ID || row.BinID || null, sent: b.sent, notes: b.notes, settings: row,
        differs: differs.map((k) => `${k}: ${row[k]} (${template} has ${tpl[k]})`) };
      out.created.push(made);
      if (differs.length) {
        out.ok = false;
        out.failed = { bin: made.bin, sent: b.sent, error: "settings differ" };
        out.error = `Made ${made.bin}, but it isn't set up like ${template} (${made.differs.join("; ")}). Stopped there; the bins after it weren't made.`;
        break;
      }
    }
    out.notes = out.created.length ? out.created[0].notes : [];
    return out;
  } finally {
    // The pickers' bin list (GET /assemble/bins keeps it 10 minutes) reads Sellercloud again next time.
    binListCache = null;
    await dropCachedRead("soap", "WarehouseBin_ListAll|" + `<WarehouseID>${wh}</WarehouseID>`);
    await caches.default.delete(BIN_LOCK).catch(() => {});
  }
}

// ---- Bin contents (Nov 25, for the Hub's "auto-assign a free production bin"). READ-ONLY: what is in each named bin of
// Skustack Warehouse, from WarehouseBin_ListAll (does the bin exist) and ProductWarehouseBin_All_ByBinName (its products,
// both reads). Each bin's answer is kept 60 s (the shortest KV keeps); nothing is written to Sellercloud.
const BIN_CONTENTS_MAX = 25;
const BIN_CONTENTS_SECS = 60;
async function binContentsOne(env, name, names, debug) {
  const hit = names.find((n) => n === name) || names.find((n) => n.toLowerCase() === name.toLowerCase());
  if (!hit) return { bin: name, exists: false, totalQty: 0, skus: [] };
  const ck = "bin-contents-v1:" + hit.toLowerCase();
  const kept = await sharedGet(env, ck);
  if (!debug && kept && Date.now() - (kept.at || 0) < BIN_CONTENTS_SECS * 1000) return kept.v;
  const wh = assembleWarehouse(env);
  const xml = await soapCall(env, "ProductWarehouseBin_All_ByBinName",
    `<BinName>${xmlEsc(hit)}</BinName><WarehouseID>${wh}</WarehouseID><IncludeQtySoldData>false</IncludeQtySoldData>`);
  const by = new Map();
  let rowFields = null, rows = 0;
  const walk = (n) => {
    const sku = kid(n, "ProductID", "ProductId", "ProductSKU", "SKU");
    if (sku && !n.kids.some((c) => /^product(id|sku)$/i.test(c.name) && c.kids.length)) {
      const whId = kid(n, "WarehouseID");
      if (whId != null && Number(whId) !== wh) return;
      const bn = kid(n, "BinName");
      if (bn && bn.toLowerCase() !== hit.toLowerCase()) return;
      const q = num(kid(n, "QtyAvailable", "AvailableQty", "PhysicalQty", "Qty", "Quantity", "BinQty"));
      by.set(sku, (by.get(sku) || 0) + q);
      rows++; if (!rowFields) rowFields = n.kids.map((c) => c.name);
      return;
    }
    n.kids.forEach(walk);
  };
  walk(xmlTree(xml));
  const skus = [...by].filter(([, q]) => q !== 0).map(([sku, qty]) => ({ sku, qty })).sort((a, b) => b.qty - a.qty || a.sku.localeCompare(b.sku));
  const v = { bin: hit, exists: true, totalQty: skus.reduce((t, x) => t + x.qty, 0), skus };
  if (debug) return { ...v, rows, rowFields };   // field names only, to check the reply's shape; never cached
  await sharedPut(env, ck, { at: Date.now(), v }, BIN_CONTENTS_SECS);
  return v;
}
async function binContents(env, body) {
  let list = body?.bins;
  if (typeof list === "string") list = list.split(",");
  if (!Array.isArray(list)) throw new HttpError(400, "Send { bins: [bin names] }.");
  const want = [...new Set(list.map((x) => String(x ?? "").trim()).filter(Boolean))];
  if (!want.length) throw new HttpError(400, "Send at least one bin name.");
  if (want.length > BIN_CONTENTS_MAX) throw new HttpError(400, `Up to ${BIN_CONTENTS_MAX} bins at a time, not ${want.length}.`);
  if (want.some((b) => b.length > 60 || /[<>&]/.test(b))) throw new HttpError(400, "A bin name doesn't look right.");
  const { names } = await warehouseBinNames(env);
  const bins = [];
  const debug = body.debug === true;
  for (const b of want) bins.push(await binContentsOne(env, b, names, debug));
  return { warehouseId: assembleWarehouse(env), bins };
}

// The bin's exact name in the assembly warehouse, or a clear 409 if it isn't there.
// Nov 19: an assemble into a To bin Sellercloud didn't know failed with a bare "Object reference not set".
async function realBin(env, name, role) {
  const list = await warehouseBinNames(env);
  const hit = list.names.find((n) => n === name) || list.names.find((n) => n.toLowerCase() === name.toLowerCase());
  if (!hit) throw new HttpError(409, `${role} bin ${name} isn't a bin in Skustack Warehouse. Create it in Sellercloud or pick another bin.`);
  return hit;
}

// Qty of one product in the assembly warehouse.
async function whQty(env, sku) {
  const wh = assembleWarehouse(env);
  const data = await scGet(env, "/Inventory/Warehouses", { productID: sku, warehouseID: wh });
  const row = (Array.isArray(data) ? data : data ? [data] : []).find((w) => Number(w.WarehouseID) === wh) || {};
  return { available: num(row.AvailableQty), physical: num(row.PhysicalQty) };
}

async function assemblePreview(env, sku, qty, fromBin = "") {
  needCompany(env);
  if (!sku) throw new HttpError(400, "Add ?sku=... (the kit's SKU).");
  if (!(qty > 0)) throw new HttpError(400, "Add ?qty=... (how many kits).");
  const found = await scGet(env, "/catalog", { SKU: [sku], pageNumber: 1, pageSize: 5 });
  const product = (found.Items || []).find((p) => String(p.ID ?? p.ProductID) === sku);
  if (!product) throw new HttpError(404, `No product with SKU ${sku} in Sellercloud.`);
  if (!finalCompanyOk(env, product)) throw new HttpError(409, notFinalCompany(sku, product));
  const recipe = await kitRecipe(env, sku);
  const problems = [];
  if (!recipe.length) problems.push(`${sku} has no kit recipe in Sellercloud, so it can't be assembled.`);
  // A final under a platform company still only takes WAREHOUSE parts.
  if (!companyMatches(env, product)) {
    await pool(recipe, 2, async (p) => {
      const part = await findProduct(env, p.sku);
      if (!part) problems.push(`Part ${p.sku} isn't a product in Sellercloud.`);
      else if (!companyMatches(env, part)) problems.push(`Part ${p.sku} belongs to ${part.CompanyName || "another company"}, not WAREHOUSE. Kit parts must be WAREHOUSE products.`);
    });
  }
  const parts = [];
  await pool(recipe, 2, async (p) => {
    const q = await whQty(env, p.sku);
    let bins = null;
    try { bins = (await productBins(env, p.sku)).bins; } catch (e) { if (e.busy) throw e; bins = null; }
    parts.push({ sku: p.sku, perKit: p.perKit, need: round3(p.perKit * qty), available: q.available, physical: q.physical, bins });
  });
  parts.sort((a, b) => a.sku.localeCompare(b.sku));
  const binsRead = parts.length > 0 && parts.every((p) => Array.isArray(p.bins));
  for (const p of parts) {
    if (fromBin && Array.isArray(p.bins)) {
      const b = p.bins.find((x) => x.bin.toLowerCase() === fromBin.toLowerCase());
      p.inFromBin = b ? b.qty : 0;
    }
    // The From bin is the signal when it can be read: Sellercloud shows the warehouse total late (Nov 19: the bin
    // showed 200 new 0.1 units while Skustack's total still said 0), so a full bin isn't blocked by a lagging total.
    const binOk = p.inFromBin != null && p.inFromBin >= p.need;
    p.enough = binOk || p.available >= p.need;
    if (p.inFromBin != null && !binOk) problems.push(`Not enough ${p.sku} in bin ${fromBin}: need ${p.need}, the bin has ${p.inFromBin}.`);
    else if (!p.enough) problems.push(`Not enough ${p.sku}: need ${p.need}, Skustack has ${p.available}.`);
  }
  // The kit's own bins (for picking the To bin), read-only.
  let kitBins = null;
  try { kitBins = (await productBins(env, sku)).bins.map((b) => ({ bin: b.bin, qty: b.qty })); } catch (e) { if (e.busy) throw e; kitBins = null; }
  // A bin that already holds enough of every part, if there is one.
  let suggestedFromBin = null;
  if (binsRead && parts.length) {
    const names = new Set(parts[0].bins.map((b) => b.bin));
    for (const name of names)
      if (parts.every((p) => (p.bins.find((b) => b.bin === name)?.qty || 0) >= p.need)) { suggestedFromBin = name; break; }
  }
  if (qty > assembleMax(env)) problems.push(`At most ${assembleMax(env)} kit${assembleMax(env) === 1 ? "" : "s"} per press for now.`);
  return {
    kit: sku, name: product.ProductName ?? null, qty, warehouseId: assembleWarehouse(env),
    parts, ok: problems.length === 0, problems,
    fromBin: fromBin || null, binsRead, suggestedFromBin, kitBins,
    binNote: binsRead ? null : "Couldn't read bin qty from Sellercloud, so only the warehouse total was checked.",
    assemblyOn: assembleOn(env), maxQty: assembleMax(env),
  };
}

const binName = (s) => {
  const v = String(s || "").trim();
  if (!v) throw new HttpError(400, "Both bins are needed: fromBin (where the parts are) and toBin (for the kits).");
  if (v.length > 60 || /[<>&]/.test(v)) throw new HttpError(400, "That bin name doesn't look right.");
  return v;
};
const doneKey = (itemId) => new Request("https://sellercloud-link.internal/assembled/" + encodeURIComponent(itemId));

// ---- Run records that must last (Nov 19: cookies and cream was assembled 3 × 500) ----
// Every record that says "this was already sent to Sellercloud" (assembly, disassemble, the saved split, emptied
// stock) lives in KV (the TOKEN_KV binding), never only in Cloudflare's cache: the cache is per location and can
// drop entries, so a later call that ran elsewhere saw no record and assembled again. Without KV, nothing that moves
// stock runs. Records never expire or delete themselves; only POST /assemble/clear (Shragy's press) clears an item.
// An old record still in the cache counts too.
let RUN_KV = null;
const needKv = () => new HttpError(503, "Kit runs are off until a KV namespace is bound to this worker as TOKEN_KV (Workers KV). It keeps each run's records so one press can never assemble twice. Nothing was sent.");
const durKey = (req) => "run:" + new URL(req.url).pathname;
const durable = {
  async match(req) {
    if (!RUN_KV) throw needKv();
    const v = await RUN_KV.get(durKey(req));
    if (v != null) return new Response(v);
    return (await caches.default.match(req).catch(() => null)) || undefined;
  },
  async put(req, resp, ttlSecs) { // ttlSecs only for short "a call is busy" locks; run records never expire
    if (!RUN_KV) throw needKv();
    await RUN_KV.put(durKey(req), typeof resp === "string" ? resp : await resp.text(), ttlSecs ? { expirationTtl: Math.max(60, ttlSecs) } : {});
  },
  async delete(req) {
    if (!RUN_KV) throw needKv();
    await RUN_KV.delete(durKey(req));
    await caches.default.delete(req).catch(() => {});
  },
};

// The assemble call's body: our values, plus Sellercloud's other fields filled the way wsdlBody says.
// Sellercloud's assemble call needs the kit's parts listed in kitItemsDetails (KitItemToAssembleDetail:
// KitItemProductId, AssembleFromWarehouseID, ReplacementSKU, KitQty, from Shragy's WSDL Nov 19). Our old body,
// like SellerHub's, left the list out, and Sellercloud failed with "Object reference not set" walking it.
async function assembleBody(env, { sku, qty, fromBin, toBin, userId, itemId, parts }) {
  const wh = assembleWarehouse(env);
  for (const p of parts) if (!Number.isInteger(Math.round(p.perKit * 1e6) / 1e6)) throw new HttpError(409, `${p.sku} is ${p.perKit} per kit in ${sku}'s kit, but Sellercloud's assembly takes whole units only. Nothing was sent.`);
  // KitQty is the part's TOTAL for the whole assembly, not per kit (Nov 19, cookies and cream: 500 kits sent with
  // KitQty 161 took 161 units in all). So it's always per kit × kits.
  const items = parts.map((p) => ({ sku: p.sku, kitQty: Math.round(p.perKit) * qty }));
  const raw = items.map((p) => `<KitItemToAssembleDetail><KitItemProductId>${xmlEsc(p.sku)}</KitItemProductId>` +
    `<AssembleFromWarehouseID>${wh}</AssembleFromWarehouseID><ReplacementSKU></ReplacementSKU><KitQty>${p.kitQty}</KitQty></KitItemToAssembleDetail>`).join("");
  return wsdlBody(env, SOAP_ASSEMBLE, {
    KitParentProductID: sku, QtyToAssemble: qty, AssembleIntoWarehouseID: wh,
    OriginalBinName: fromBin, DestinationBinName: toBin, AssemblyUserID: userId, FBAShipmentID: 0, WorkOrderID: 0,
    kitItemsDetails: { raw, show: items.map((p) => `${p.sku} × ${p.kitQty} from warehouse ${wh}`).join("; ") },
  }, itemId ? `Production (monday item ${itemId})` : "Production");
}

async function assembleKit(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Kit assembly is switched off. It turns on once ASSEMBLE_ENABLED is set to yes.");
  const sku = String(body.sku || "").trim();
  const qty = parseInt(body.qty, 10);
  const itemId = String(body.itemId || "").trim();
  if (!itemId) throw new HttpError(400, "itemId (the monday item) is needed so a production is only assembled once.");
  const fromBin = await realBin(env, binName(body.fromBin), "From"), toBin = await realBin(env, binName(body.toBin), "To");
  if (!RUN_KV) throw needKv();
  if (!itemId.includes("#")) await splitGuard(itemId);
  if (await durable.match(doneKey(itemId)))
    throw new HttpError(409, "This production was already sent for assembly. Check Sellercloud before trying again.");

  const pre = await assemblePreview(env, sku, qty, fromBin);
  // This run's units per kit (bin total ÷ kits), sent to Sellercloud as each part's KitQty instead of the recipe's.
  // Only for a one-part kit; the stock check below confirms Sellercloud took exactly that many.
  const each = body.eachPerKit != null ? Number(body.eachPerKit) : null;
  if (each != null) {
    if (!Number.isInteger(each) || each < 1) throw new HttpError(400, "eachPerKit must be a whole number, 1 or more.");
    if (pre.parts.length !== 1) throw new HttpError(409, `${sku}'s kit has ${pre.parts.length} parts; a per-run qty only works for a one-part kit.`);
    const p = pre.parts[0];
    p.recipePerKit = p.perKit; p.perKit = each; p.need = each * qty;
    pre.problems = pre.problems.filter((x) => !x.startsWith(`Not enough ${p.sku}`));
    if (p.inFromBin != null ? p.inFromBin < p.need : p.available < p.need)
      pre.problems.push(`Not enough ${p.sku} in bin ${fromBin}: need ${p.need}, the bin has ${p.inFromBin ?? p.available}.`);
    pre.ok = pre.problems.length === 0;
  }
  if (!pre.ok) throw new HttpError(409, pre.problems.join(" "));
  // If the Hub says which kit it set up (source part and qty per kit), the recipe must be exactly that.
  if (body.source || body.perKit != null) {
    const want = String(body.source || "").trim().toLowerCase(), per = Number(body.perKit);
    const r = pre.parts;
    if (!(r.length === 1 && r[0].sku.toLowerCase() === want && Math.abs((r[0].recipePerKit ?? r[0].perKit) - per) < 0.0005))
      throw new HttpError(409, `${sku}'s kit in Sellercloud isn't ${body.source} × ${body.perKit} per kit, so I didn't assemble. Set up the kit again first.`);
  }
  // A mix (several 0.1 products): the recipe must be exactly this run's lines.
  if (Array.isArray(body.expectParts)) {
    const r = pre.parts, w = body.expectParts;
    const same = r.length === w.length && w.every((x) => r.some((p) => p.sku.toLowerCase() === String(x.sku).toLowerCase() && Math.abs((p.recipePerKit ?? p.perKit) - Number(x.perKit)) < 0.0005));
    if (!same) throw new HttpError(409, `${sku}'s kit in Sellercloud isn't ${w.map((x) => `${x.perKit} ${x.sku}`).join(" + ")} per kit, so I didn't assemble. Run the setup again first.`);
  }
  // Lock this production before the call, so a double click can't assemble twice.
  // Parts are counted in the From bin when it can be read (the warehouse total can lag behind it), else by total.
  const partsBy = pre.parts.every((p) => p.inFromBin != null) ? "bin" : "total";
  const partQty = async (p) => partsBy === "bin" ? await binQtyOf(env, p.sku, fromBin) : (await whQty(env, p.sku)).physical;
  const before = { kit: await whQty(env, sku), parts: Object.fromEntries(pre.parts.map((p) => [p.sku, partsBy === "bin" ? p.inFromBin : p.physical])) };
  // The record keeps the "before" numbers, so a later call can still confirm an assembly Sellercloud showed late.
  const saveDone = (confirmed) => durable.put(doneKey(itemId), new Response(JSON.stringify({ sku, qty, kitBefore: before.kit.physical,
    parts: pre.parts.map((p) => ({ sku: p.sku, before: before.parts[p.sku], need: p.need })), partsBy, fromBin, at: Date.now(), confirmed }), { headers: { "cache-control": "max-age=2592000" } }));
  await saveDone(false);
  const userId = await scUserId(env);
  let reply = null, callError = null, sent = null;
  try {
    sent = await assembleBody(env, { sku, qty, fromBin, toBin, userId, itemId, parts: pre.parts });
    // Exactly one assemble call per record, never a second one in any path (Nov 19: an error reply can still
    // have assembled, and Sellercloud shows stock late, so "nothing moved" can't be trusted right after).
    const xml = await soapCall(env, SOAP_ASSEMBLE, sent.xml);
    reply = tag1(xml, SOAP_ASSEMBLE + "Result");
  } catch (e) {
    callError = e.message || String(e);
  }

  // Check whether stock really moved, whatever the reply said. Sellercloud can take a while to show it
  // (Nov 19: the 0.1 units showed only after a refresh), so read again for up to about a minute.
  let after, kitUp, partsOk, moved;
  for (let i = 0; i < 16; i++) {
    after = { kit: await whQty(env, sku), parts: {} };
    await pool(pre.parts, 6, async (p) => { after.parts[p.sku] = await partQty(p); });
    kitUp = after.kit.physical - before.kit.physical;
    partsOk = pre.parts.every((p) => Math.abs(before.parts[p.sku] - after.parts[p.sku] - p.need) < 0.0005);
    moved = kitUp === qty && partsOk;
    if (moved || (callError && i >= 1) || timeUp()) break;
    await sleep(4000);
  }
  const nothing = kitUp === 0 && pre.parts.every((p) => before.parts[p.sku] === after.parts[p.sku]);
  // Sellercloud made the kits but took its recipe's qty per kit, not this run's: it doesn't take a per-run qty.
  const p0 = pre.parts[0];
  const recipeUsed = each != null && !moved && kitUp === qty && p0.recipePerKit !== each
    && Math.abs(before.parts[p0.sku] - after.parts[p0.sku] - p0.recipePerKit * qty) < 0.0005;
  if (recipeUsed) {
    await durable.put(doneKey(itemId), new Response(JSON.stringify({ sku, qty, confirmed: true, recipeUsed: true, at: Date.now() }), { headers: { "cache-control": "max-age=2592000" } }));
    return { done: false, status: "recipe used", kit: sku, qty, fromBin, toBin,
      message: `Sellercloud assembled ${qty} × ${sku} but used its recipe of ${p0.recipePerKit} ${p0.sku} per kit, not the ${each} sent for this run, so it doesn't take a per-run qty. ${after.parts[p0.sku]} ${p0.sku} are still in bin ${fromBin}. I stopped there.`,
      parts: [{ sku: p0.sku, sent: each, used: p0.recipePerKit, before: before.parts[p0.sku], after: after.parts[p0.sku] }] };
  }
  // The record stays even when nothing seems to have moved: only Shragy's clear allows another try.
  if (moved) await saveDone(true);
  if (!moved && !callError && timeUp())
    return { done: false, continue: true, status: "assemble not confirmed", message: `Sent the assembly of ${qty} × ${sku}. Waiting for Sellercloud to show it.`,
      kit: sku, qty, fromBin, toBin, sent: sent?.filled, retriedWithTotals: sent?.retriedWithTotals || null, sellercloudReply: reply, error: null, kitBefore: before.kit.physical, kitAfter: after.kit.physical };
  return {
    done: moved,
    status: moved ? "assembled" : nothing ? (callError ? "failed" : "no stock change") : "partly changed",
    message: moved
      ? `Assembled ${qty} × ${sku} in Skustack, from bin ${fromBin} to bin ${toBin}.`
      : nothing && callError
        ? `Not assembled. ${callError}`
        : "Not confirmed. Stock didn't change the way it should. Check Sellercloud before trying again.",
    kit: sku, qty, fromBin, toBin, sent: sent?.filled, retriedWithTotals: sent?.retriedWithTotals || null, sellercloudReply: reply, error: callError,
    kitBefore: before.kit.physical, kitAfter: after.kit.physical,
    parts: pre.parts.map((p) => ({ sku: p.sku, need: p.need, before: before.parts[p.sku], after: after.parts[p.sku] })),
  };
}

const round3 = (x) => Math.round(x * 1000) / 1000;

async function findProduct(env, sku) {
  const found = await scGet(env, "/catalog", { SKU: [sku], pageNumber: 1, pageSize: 5 });
  return (found.Items || []).find((p) => String(p.ID ?? p.ProductID) === sku) || null;
}

// The fields of one SOAP data type and their types, from the service's own WSDL.
function wsdlTypeFields(wsdl, type) {
  const m = wsdl.match(new RegExp(`<s:complexType name="${type.replace(/[^\w]/g, "")}">([\\s\\S]*?)</s:complexType>`));
  if (!m) return [];
  return [...m[1].matchAll(/<s:element\b([^>]*)\/?>/g)].map((x) => ({
    name: (x[1].match(/\bname="([^"]+)"/) || [])[1] || null,
    type: ((x[1].match(/\btype="([^"]+)"/) || [])[1] || "").replace(/^\w+:/, "") || null,
    minOccurs: (x[1].match(/\bminOccurs="([^"]+)"/) || [])[1] || null,
  })).filter((x) => x.name);
}

// A kit's current parts, with names. Read-only.
// final: true only for a kit's final SKU, which may also be under a platform company. Everything else stays WAREHOUSE.
async function kitDefinition(env, sku, { final = false } = {}) {
  needCompany(env);
  if (!sku) throw new HttpError(400, "Add ?sku=... (the product's SKU).");
  const product = await findProduct(env, sku);
  if (!product) return { sku, exists: false, name: null, isKit: false, components: [] };
  if (final ? !finalCompanyOk(env, product) : !companyMatches(env, product))
    throw new HttpError(409, final ? notFinalCompany(sku, product) : `${sku} belongs to ${product.CompanyName || "another company"}, not WAREHOUSE.`);
  let recipe = [], kitError = null;
  // A busy answer is passed on (the Hub retries), so it never reads as "this product has no kit parts".
  try { recipe = await kitRecipe(env, sku); } catch (e) { if (e.busy) throw e; kitError = e.message || String(e); }
  const components = [];
  await pool(recipe, 2, async (c) => {
    let name = null;
    try { name = (await findProduct(env, c.sku))?.ProductName ?? null; } catch { name = null; }
    components.push({ sku: c.sku, name, perKit: c.perKit });
  });
  components.sort((a, b) => a.sku.localeCompare(b.sku));
  return { sku, exists: true, name: product.ProductName ?? null, productType: product.ProductTypeName ?? product.ProductType ?? null,
    company: product.CompanyName ?? null, companyId: product.CompanyID ?? null,
    isKit: components.length > 0, components, sellercloudSaid: kitError };
}

// The 0.1 oz "bridge" product for a source product, read-only. Looks at the source's own kit parts first
// (a source set up as a kit of its 0.1 product), then searches the catalog by the name without its size.
const isBridgeName = (n) => /\b0\.1\s*oz\b|\)?0\.1oz/i.test(String(n || ""));
const baseName = (n) => String(n || "")
  .replace(/\s*\b(bulk\s+by\s+(the\s+)?lbs?|bulk)\b.*$/i, "")
  .replace(/\s*\d+(\.\d+)?\s*(oz|lbs?|ct|pc|pcs|count)\b.*$/i, "")
  .trim();
async function bridgeFor(env, sku) {
  const source = await kitDefinition(env, sku);
  if (!source.exists) throw new HttpError(404, `No product with SKU ${sku} in Sellercloud.`);
  const fromKit = source.components.filter((c) => isBridgeName(c.sku) || isBridgeName(c.name));
  const base = baseName(source.name || sku);
  let candidates = [];
  if (base) {
    const companyId = warehouseCompanyId(env);
    const data = await scGet(env, "/catalog", { Keyword: base, companyID: companyId ? [companyId] : undefined, pageNumber: 1, pageSize: 50 });
    candidates = (data.Items || []).filter((p) => companyMatches(env, p))
      .map((p) => ({ sku: String(p.ID ?? p.ProductID), name: p.ProductName ?? null }))
      .filter((p) => isBridgeName(p.sku) || isBridgeName(p.name));
  }
  return {
    sku, name: source.name, isKit: source.isKit, components: source.components, sellercloudSaid: source.sellercloudSaid,
    bridgeInKit: fromKit, searchedFor: base, bridgeCandidates: candidates.slice(0, 10),
  };
}

// ---- Production plan for the 0.1 logic (READ-ONLY: it checks each step and changes nothing) ----
// 1 unit of a 0.1 product = 0.1 oz. 1 lb = 160 units, 10 oz = 100, 8 oz = 80.
const normName = (n) => String(n || "").toLowerCase().replace(/[^a-z0-9.]/g, "").replace(/\./g, "");
// One assembly per run (Shragy, Nov 19: "its 1 assemble and its ok if a few 0.1 stays left over"): every kit takes
// the whole number of 0.1 units the bin allows (bin total ÷ kits, rounded down). [{kits, perKit}], or null if under 1.
// The produce step still takes a list, so a later split stays possible.
function spreadUnits(total, n) {
  const base = Math.floor(Math.round(total) / n);
  return base < 1 ? null : [{ kits: n, perKit: base }];
}
// The Hub's "As is, 1 piece per kit" switch (Dec 3).
const isAsIs = (q) => [true, 1, "1", "yes", "true"].includes(typeof q?.asIs === "string" ? q.asIs.trim().toLowerCase() : q?.asIs);
// Pieces of the source per kit for As is (Dec 3: a 3 pack is 3 pieces). Default 1.
const asIsPer = (q) => { const v = q?.asIsPer ?? q?.piecesPerKit; const n = v == null || String(v).trim() === "" ? 1 : Number(v); return Number.isInteger(n) && n >= 1 ? n : null; };
const isByPound = (n) => /\bby\s+(the\s+)?lbs?\b/i.test(String(n || ""));
function sizeFromName(n) {
  const m = String(n || "").match(/(\d+(?:\.\d+)?)\s*(oz|lbs?)\b/i);
  if (!m) return null;
  const v = Number(m[1]), lb = /^lb/i.test(m[2]);
  const units = lb ? v * 160 : v * 10;
  return { text: m[0], oz: lb ? v * 16 : v, units: round3(units), whole: Math.abs(units - Math.round(units)) < 1e-9 };
}
// A size typed in the Hub: "16oz", "2 lb", or a plain number of ounces.
function sizeTyped(v) {
  const t = String(v ?? "").trim();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return sizeFromName(t + "oz");
  return sizeFromName(t);
}
// Is this catalog name the 0.1 product of a source with this base name? (spaces and dots ignored)
function bridgeMatch(base, cand) {
  const b = normName(base), c = normName(cand.sku), n = normName(cand.name);
  const forms = [b + "01oz", b + "01ozbulk", b + "bulk01oz"];
  return forms.some((f) => c === f || n === f || (cand.sku.length >= 50 && c.length >= 20 && f.startsWith(c)));
}

// A run that has started keeps its own per-kit number (saved with its groups), passed in as runPerKit.
const runPer = (q) => { const n = Number(q?.runPerKit); return Number.isInteger(n) && n > 0 ? n : null; };
// The final kit step: ready when Sellercloud's recipe already shows this run's qty per kit, "to change" when the
// final is already a kit of that part at another qty (the recipe is changed before the assembly), "to set" when it
// has no kit yet, "different" when it's a kit of something else. Dec 9 (Shragy: "it shpould do it when clicking
// assamble"): with swap on, a final that is a kit of something else is "to swap": on Assemble its FBA / WFS / FBA
// Interim stock is taken to 0 (they refill on their own), its recipe is replaced through the Kits import (overwrite),
// any old part left over is dropped through the Kit tab, and it is read back before anything is assembled.
const swapText = (list) => list.map((c) => `${c.perKit} ${c.sku}`).join(" + ");
function finalKitStep(cur, partSku, perKit, size, unit, swap = false) {
  const onPart = cur.length === 1 && cur[0].sku.toLowerCase() === String(partSku).toLowerCase();
  const want = perKit != null ? { sku: partSku, perKit } : null;
  const u = unit === "lb" ? " lb" : "";
  if (onPart && want && cur[0].perKit === perKit)
    return { step: "final kit", state: "ready", current: cur, want, size, summary: `Kit recipe already ${perKit}${u} of ${partSku} per kit.` };
  if (onPart && want)
    return { step: "final kit", state: "to change", current: cur, want, size, recipeFrom: cur[0].perKit, recipeTo: perKit,
      summary: `Set kit recipe ${cur[0].perKit} → ${perKit}${u} of ${partSku} per kit.` };
  if (swap && cur.length && want)
    return { step: "final kit", state: "to swap", current: cur, want, size, recipeFrom: cur.map((c) => ({ sku: c.sku, perKit: c.perKit })), recipeTo: [want],
      summary: `Swap kit recipe ${swapText(cur)} → ${perKit}${u} ${partSku} per kit.` };
  return { step: "final kit", state: cur.length ? "different" : "to set", current: cur, want, size,
    summary: !cur.length && want ? `Set the kit recipe to ${perKit}${u} of ${partSku} per kit.` : null };
}

async function productionPlan(env, q) {
  needCompany(env);
  const sourceSku = String(q.source || "").trim(), finalSku = String(q.final || "").trim();
  const fromBin = String(q.fromBin || "").trim();
  const produced = Number(q.produced);
  if (!sourceSku) throw new HttpError(400, "source (the production's Sellercloud SKU) is needed.");
  if (!finalSku) throw new HttpError(400, "final (the final listing's SKU) is needed.");
  if (sourceSku.toLowerCase() === finalSku.toLowerCase()) throw new HttpError(400, "The source and the final listing can't be the same SKU.");
  if (!Number.isInteger(produced) || produced < 1) throw new HttpError(400, "produced must be a whole number, 1 or more.");

  const problems = [], steps = [];
  const source = await kitDefinition(env, sourceSku);
  if (!source.exists) throw new HttpError(404, `No product with SKU ${sourceSku} in Sellercloud.`);
  const final = await kitDefinition(env, finalSku, { final: true });
  if (!final.exists) problems.push(`${finalSku} isn't a product in Sellercloud. Create it there first.`);
  // A kit read that failed must never look like "no kit yet" (that would set a new kit over an existing one).
  for (const d of [source, final])
    if (d.exists && d.sellercloudSaid && !/is not a kit/i.test(d.sellercloudSaid)) problems.push(`Couldn't read ${d.sku}'s kit parts from Sellercloud (${d.sellercloudSaid}). Try again in a minute.`);

  let binQty = null;
  if (fromBin) {
    const { bins } = await productBins(env, sourceSku);
    binQty = (bins.find((b) => b.bin.toLowerCase() === fromBin.toLowerCase()) || {}).qty || 0;
  } else problems.push("Pick the From bin.");

  // The final's size says what was made: the size typed in the Hub, else read from the final SKU, then its name.
  const finalSize = sizeTyped(q.finalSize) || sizeFromName(finalSku) || sizeFromName(final.name);
  const flags = { needFinalSize: false, needSourceSize: false };
  // By the pound: the source itself must be in the From bin. (Pre-sized checks this below.)
  const noSourceInBin = fromBin && !(binQty > 0);

  // A by-lb source goes through the 0.1 route like any other (1 lb = 160 units), so each kit can take
  // bin total ÷ qty produced (Shragy, Nov 19; cookies and cream 1 lb = 0.1oz × 160). That includes a final with
  // no kit yet: it's set as 160 × the source's 0.1 product. The whole-pound route (the final as a kit of the pound
  // product itself) is only for a final that's already set up that way in Sellercloud.
  // As is (Shragy, Dec 3: "this is a piece fro a piece we are sending the product as is"): the final is a kit of
  // 1 x the source itself. No 0.1 break-down, no size or weight check. Kits = qty produced, capped at what the
  // From bin holds (a warning says so); any pieces left stay in the bin. Final kit setup (zero-first) as usual.
  if (isAsIs(q)) {
    if (noSourceInBin) problems.push(`Bin ${fromBin} has no ${sourceSku}.`);
    const cur = final.components;
    const per = asIsPer(q) ?? 1;
    if (asIsPer(q) == null) problems.push("Pieces per kit must be a whole number, 1 or more.");
    const fit = binQty > 0 ? Math.floor(binQty / per) : null;
    const kits = fit != null ? Math.min(produced, fit) : null;
    const short = kits != null && kits < produced ? produced - kits : 0;
    const warnings = short ? [`Bin ${fromBin} has only ${binQty} of ${sourceSku}, enough for ${kits} kits of ${per}, so ${kits} kits are assembled, not ${produced}.`] : [];
    if (fit === 0) problems.push(`Bin ${fromBin} has ${binQty} of ${sourceSku}, not enough for one kit of ${per}.`);
    const groups = kits ? [{ kits, perKit: per }] : null;
    const left = kits != null ? binQty - kits * per : null;
    steps.push(finalKitStep(cur, sourceSku, per, per, "piece", true));
    steps.push({ step: "assemble", qty: kits ?? produced, uses: kits != null ? kits * per : null, from: sourceSku, perKitRecipe: per, perKitSize: per, perKitActual: per, groups,
      leftover: left, leftoverStays: true,
      summary: kits != null ? `${kits} kits × ${per} ${sourceSku} each (as is), from bin ${fromBin}` + (left ? `; ${left} ${sourceSku} stay in the bin.` : ".") : null });
    if ((kits ?? produced) > assembleMax(env)) problems.push(`At most ${assembleMax(env)} kit${assembleMax(env) === 1 ? "" : "s"} per press for now.`);
    for (const st of steps) st.action = actionFor(st);
    return { mode: "as is", asIs: true, needFinalSize: false, needSourceSize: false, source: { sku: sourceSku, name: source.name }, final: { sku: finalSku, name: final.name },
      perFinal: per, perSize: per, piecesPerKit: per, fromBin: fromBin || null, binQty, produced: kits ?? produced, requested: produced, short, warnings, steps, problems, ok: problems.length === 0,
      assemblyOn: assembleOn(env), maxQty: assembleMax(env) };
  }

  const finalBridge = final.components.length === 1 && (isBridgeName(final.components[0].sku) || isBridgeName(final.components[0].name))
    ? final.components[0] : null;
  const finalOnPound = final.components.length === 1 && final.components[0].sku.toLowerCase() === sourceSku.toLowerCase();
  if (isByPound(source.name || sourceSku) && finalOnPound) {
    if (noSourceInBin) problems.push(`Bin ${fromBin} has no ${sourceSku}.`);
    const lbs = finalSize && /lb/i.test(finalSize.text) ? finalSize.oz / 16 : null;
    const want = lbs && Number.isInteger(lbs) ? lbs : null;
    if (!want) { flags.needFinalSize = true; problems.push(`Size not clear for ${finalSku}. Enter the size in whole pounds.`); }
    const cur = final.components;
    // Same rule as the 0.1 route (Shragy, Nov 19, for every kit run): one assembly, each kit takes bin total ÷ qty
    // produced, rounded down to whole pounds; what's left stays in the bin. More than PRODUCE_MAX_DIFF_PCT
    // (default 10%) off the recipe blocks.
    const maxDiff = Math.max(1, Number(env.PRODUCE_MAX_DIFF_PCT || 10) || 10);
    if (cur.length && !(cur.length === 1 && cur[0].sku.toLowerCase() === sourceSku.toLowerCase()))
      problems.push(`${finalSku} is already a kit of ${cur.map((c) => `${c.sku} × ${c.perKit}`).join(", ")}, not of ${sourceSku}.`);
    const lbGroups = want && binQty > 0 ? spreadUnits(binQty, produced) : null;
    const per = lbGroups ? lbGroups[0].perKit : null;
    const need = per != null ? per * produced : null, left = need != null ? binQty - need : null;
    if (want && binQty > 0 && !lbGroups) problems.push(`${produced} kits need at least ${produced} lb of ${sourceSku}; bin ${fromBin} has ${binQty}.`);
    else if (per != null && Math.abs(per - want) / want * 100 > maxDiff)
      problems.push(`The numbers don't match: bin ${fromBin} has ${binQty} lb for ${produced} kits, ${per} lb each, ${Math.round(Math.abs(per - want) / want * 100)}% off the size of ${want} lb. More than ${maxDiff}% off blocks. Check the qty produced and the bin.`);
    // Whole pounds can round a lot away, so the pounds left over count too (the 0.1 route leaves under 1 unit a kit).
    else if (left != null && left / need * 100 > maxDiff)
      problems.push(`The numbers don't match: ${left} lb of the ${binQty} in bin ${fromBin} would be left over after ${produced} kits of ${per} lb, more than ${maxDiff}%. Check the qty produced and the bin.`);
    // Shragy, Nov 19: the kit's recipe in Sellercloud shows this run's real qty per kit, changed before each run.
    const lbPer = runPer(q) ?? per ?? want;
    steps.push(finalKitStep(cur, sourceSku, lbPer, want, "lb"));
    steps.push({ step: "assemble", qty: produced, uses: need, from: sourceSku, perKitRecipe: lbPer, perKitSize: want, perKitActual: per, groups: lbGroups,
      leftover: left, leftoverStays: true,
      summary: need != null ? `${produced} kits × ${per} lb each (size ${want} lb), ${need} of the ${binQty} lb in the bin` + (left ? `; ${left} lb of ${sourceSku} stay in bin ${fromBin}.` : ".") : null });
    if (produced > assembleMax(env)) problems.push(`At most ${assembleMax(env)} kit${assembleMax(env) === 1 ? "" : "s"} per press for now.`);
    for (const st of steps) st.action = actionFor(st);
    return { mode: "by pound", ...flags, source: { sku: sourceSku, name: source.name }, final: { sku: finalSku, name: final.name, size: finalSize },
      perFinal: lbPer, perSize: want, fromBin: fromBin || null, binQty, produced, steps, problems, ok: problems.length === 0,
      assemblyOn: assembleOn(env), maxQty: assembleMax(env) };
  }

  // Pre-sized: source -> 0.1 product -> final.
  // Step 1: the 0.1 product. The source's own kit part comes first, then a name match.
  const br = await bridgeFor(env, sourceSku);
  const kitBridge = br.bridgeInKit.length === 1 && source.components.length === 1 ? br.bridgeInKit[0] : null;
  const matches = br.bridgeCandidates.filter((c) => bridgeMatch(br.searchedFor, c));
  let bridge = null, bridgeState;
  if (kitBridge) { bridge = { sku: kitBridge.sku, name: kitBridge.name }; bridgeState = "found (source's kit part)"; }
  else if (finalBridge && !source.components.length) { bridge = { sku: finalBridge.sku, name: finalBridge.name }; bridgeState = "found (final's kit part)"; }
  else if (matches.length === 1) { bridge = matches[0]; bridgeState = "found (name match)"; }
  else if (matches.length > 1) { bridgeState = "unsure: more than one match"; problems.push(`More than one 0.1 product could be ${sourceSku}'s: ${matches.map((m) => m.sku).join(", ")}.`); }
  else {
    bridgeState = "to create";
    const newSku = newBridgeSku(br.searchedFor || sourceSku);
    if (!newSku) problems.push(`Couldn't make a 0.1 SKU from ${source.name || sourceSku}.`);
    else {
      const taken = await findProduct(env, newSku);
      if (taken) {
        const t = await takenBridge(env, sourceSku, br.searchedFor || sourceSku, newSku);
        bridgeState = t.state;
        if (t.bridge) bridge = t.bridge; else problems.push(t.problem);
      }
      else bridge = { sku: newSku, name: newSku, isNew: true };
    }
  }
  steps.push({ step: "0.1 product", state: bridgeState, sku: bridge?.sku ?? null, name: bridge?.name ?? null,
    searchedFor: br.searchedFor, otherNames: br.bridgeCandidates.filter((c) => !bridge || c.sku !== bridge.sku).slice(0, 5) });

  // Step 2: the source as a kit of N units of the 0.1 product. An existing kit's qty wins over the name.
  // The source's units come from its own kit (N × 0.1 product). Without one: the size typed in the Hub,
  // else the size in the source SKU or name (Shragy, Nov 19: fine for this step only; the final's size never comes from here).
  const srcSize = kitBridge ? null : sizeTyped(q.sourceSize) || sizeFromName(sourceSku) || sizeFromName(source.name)
    || (isByPound(source.name || sourceSku) ? sizeFromName("1 lb") : null); // "bulk by lb": 1 unit of it = 1 lb = 160 units of 0.1
  let units = kitBridge ? kitBridge.perKit : srcSize && srcSize.whole ? srcSize.units : null;
  if (!kitBridge && source.components.length)
    problems.push(`${sourceSku} is already a kit of ${source.components.map((c) => `${c.sku} × ${c.perKit}`).join(", ")}, not of a 0.1 product.`);
  else if (!kitBridge && !srcSize) { flags.needSourceSize = true; problems.push(`${sourceSku} isn't set up with its 0.1 product yet. Size not clear for ${sourceSku}. Enter its size (for example 10oz).`); }
  else if (srcSize && !srcSize.whole) problems.push(`${srcSize.text} isn't a whole number of 0.1 oz units (${srcSize.units}).`);
  // Sellercloud won't make a product that has stock into a kit (Shragy tried by hand, Nov 19). So when the source
  // kit is still to set and the source has stock, it's emptied to zero first and the exact qty put back after
  // (Shragy's way, Nov 19: every later move stays a real disassemble and assembly).
  const srcKitToSet = !kitBridge && !source.components.length;
  let srcStock = null;
  if (srcKitToSet) {
    srcStock = await sourceStock(env, sourceSku);
    if (srcStock.problem) problems.push(srcStock.problem);
    else { const [take] = sourceStockSteps(env, sourceSku, srcStock); if (take) steps.push(take); }
  }
  steps.push({ step: "source kit", state: kitBridge ? "ready" : source.components.length ? "different" : "to set",
    current: source.components, want: units != null && bridge ? { sku: bridge.sku, perKit: units } : null, sizeTyped: srcSize });
  if (srcStock && !srcStock.problem) { const [, back] = sourceStockSteps(env, sourceSku, srcStock); if (back) steps.push(back); }

  // Step 3: disassemble all of the source in the From bin into the 0.1 bin (BRIDGE_BIN, default 0.1oz_Bulk_Bin).
  // Shragy, Nov 19: a run uses only the 0.1 units its own break-down made, never other stock of that 0.1 product
  // already in the bin. Once a run has broken down, its saved record (q.runDis) gives its units.
  const bBin = bridgeBinName(env);
  const runDis = q.runDis && Number(q.runDis.units) > 0 ? q.runDis : null;
  if (fromBin && !runDis && !(binQty > 0)) problems.push(`Bin ${fromBin} has no ${sourceSku}.`);
  const fromSource = runDis ? Number(runDis.units) : binQty > 0 ? (units != null ? binQty * units : null) : 0;
  const unitsOut = runDis ? fromSource : binQty == null ? null : fromSource;
  steps.push(runDis
    ? { step: "disassemble", qty: runDis.qty, from: sourceSku, unitsOut: fromSource, into: bBin, done: true,
        summary: `Broke down ${runDis.qty} ${sourceSku} into ${fromSource} units of ${bridge?.sku || "0.1"} in bin ${bBin}.` }
    : { step: "disassemble", qty: binQty, from: sourceSku, unitsOut: fromSource, into: bBin,
        summary: binQty > 0 && fromSource != null ? `Break down ${binQty} ${sourceSku} from bin ${fromBin} into ${fromSource} units of ${bridge?.sku || "0.1"} in bin ${bBin}.` : null });

  // Step 4: the final as a kit of its size in 0.1 units. An existing kit's qty wins over the name.
  // The 10% check always compares with the final's size (typed, else in its SKU or name: 16 oz = 160), not with
  // its kit's recipe, which now changes every run (Shragy, Nov 19). Only a final with no size anywhere falls back
  // to its current recipe.
  const fc = final.components;
  const finalOnBridge = !!bridge && fc.length === 1 && fc[0].sku.toLowerCase() === bridge.sku.toLowerCase();
  const v = finalSize && finalSize.whole ? finalSize.units : finalOnBridge && !finalSize ? fc[0].perKit : null;
  if (fc.length && !finalOnBridge && !bridge) problems.push(`${finalSku} is already a kit of ${fc.map((c) => `${c.sku} × ${c.perKit}`).join(", ")}, not of the 0.1 product.`);
  if (v == null) {
    flags.needFinalSize = true;
    problems.push(finalSize && !finalSize.whole
      ? `Size not clear for ${finalSku}: ${finalSize.text} isn't a whole number of 0.1 oz units. Enter the size.`
      : `Size not clear for ${finalSku}. Enter the size.`);
  }

  // Step 5: assemble. Shragy, Nov 19: the bin goes into the kits produced ("take the total used and divide it
  // into how much was produced"), so each kit takes bin total ÷ qty produced, more or less than the recipe,
  // rounded down to whole units in one assembly; the few units left stay in the bin as the 0.1 product.
  // A wildly wrong number (more than PRODUCE_MAX_DIFF_PCT, default 10%, off the recipe) still blocks.
  let groups = null, each = null;
  const maxDiff = Math.max(1, Number(env.PRODUCE_MAX_DIFF_PCT || 10) || 10);
  if (v != null && unitsOut != null && unitsOut > 0) {
    each = Math.floor(unitsOut / produced);
    groups = spreadUnits(unitsOut, produced);
    const diff = Math.abs(each - v) / v * 100;
    if (!groups) problems.push(`The bin gives ${unitsOut} units of 0.1, not enough for ${produced} kits.`);
    else if (diff > maxDiff)
      problems.push(`The numbers don't match: the bin gives ${unitsOut} units of 0.1 for ${produced} kits, ${each} each, ${Math.round(diff)}% off the size (${v} per kit). More than ${maxDiff}% off blocks. Check the qty produced and the bin.`);
  }
  const per = groups ? groups[0].perKit : null;
  const left = groups ? unitsOut - groups.reduce((t, g) => t + g.kits * g.perKit, 0) : null;
  // Step 4: the final as a kit of the 0.1 product, at this run's real units per kit (Shragy, Nov 19: "its importent
  // fro me to see the trie numbers"). Set before the assembly; skipped when Sellercloud already shows that number.
  // Once a run has started, its saved per-kit number counts (the bin changes after the break-down and assembly).
  const kitPer = runPer(q) ?? per ?? v;
  if (bridge) steps.push(finalKitStep(fc, bridge.sku, kitPer, v, "0.1", true));
  else steps.push({ step: "final kit", state: "to set", current: fc, want: null, size: finalSize });
  // Shragy, Nov 19 ("yes i want that to happen"): the few 0.1 units left after the assembly are removed from the
  // From bin with one adjustment that names the run, once the assembly is confirmed.
  steps.push({ step: "assemble", qty: produced, uses: groups ? unitsOut - left : null, perKitRecipe: kitPer, perKitSize: v, perKitActual: per, groups,
    fromBin: bBin,
    summary: groups ? `${produced} kits × ${per} units of 0.1 each (size ${v}), ${unitsOut - left} of this run's ${unitsOut}, taken from bin ${bBin}` +
      (left ? `; then the ${left} left over are removed.` : ".") : null,
    leftover: left, leftoverStays: false });
  if (left > 0)
    steps.push({ step: "empty leftover", sku: bridge?.sku ?? null, bin: bBin, qty: left,
      summary: `Remove this run's ${left} leftover ${bridge?.sku || "0.1"} from bin ${bBin} after assembling (adjustment, reason names the run); other stock in the bin stays.` });

  if (produced > assembleMax(env)) problems.push(`At most ${assembleMax(env)} kit${assembleMax(env) === 1 ? "" : "s"} per press for now.`);
  for (const st of steps) st.action = actionFor(st);
  return { mode: "pre-sized", ...flags, source: { sku: sourceSku, name: source.name, productType: source.productType }, final: { sku: finalSku, name: final.name },
    bridge, units, perFinal: kitPer, perSize: v, fromBin: fromBin || null, bridgeBin: bBin, binQty, produced, steps, problems, ok: problems.length === 0,
    assemblyOn: assembleOn(env), maxQty: assembleMax(env) };
}

// The source's stock, for emptying it before it becomes a kit: every bin in the assembly warehouse with stock,
// and a problem when stock sits anywhere it can't be emptied and put back exactly (another warehouse, or stock
// in the warehouse that isn't in a bin, e.g. reserved for orders).
async function sourceStock(env, sku) {
  const wh = assembleWarehouse(env);
  const data = await scGet(env, "/Inventory/Warehouses", { productID: sku });
  const rows = (Array.isArray(data) ? data : data ? [data] : []).map((w) => ({
    id: Number(w.WarehouseID ?? 0), name: w.WarehouseName ?? null, physical: num(w.PhysicalQty), available: num(w.AvailableQty),
  }));
  let elsewhere = rows.filter((r) => r.id !== wh && (r.physical !== 0 || r.available !== 0));
  // Dec 10: FBA, FBA Interim and WFS counts don't block; they're taken to 0 (not put back) right before the
  // source's kit is set, same as a final's first recipe (Shragy, Dec 9: "Empty FBA Interim too").
  if (elsewhere.length) {
    const info = await warehouseInfo(env, elsewhere.map((r) => r.id)).catch(() => ({}));
    for (const r of elsewhere) if (!r.name) r.name = info[r.id]?.name || null;
    elsewhere = elsewhere.filter((r) => !isSwapZeroWh(env, r));
  }
  // Dec 30 (Shragy's Dec 17 rule "whatever is there remove and add back after"; Lilys 3.5oz at -20 in Default
  // Warehouse): a count in another warehouse is brought to 0 with one adjustment (REST AdjustPhysicalInventory,
  // AdjustmentType 1 = add for a count below 0, 0 = subtract above 0) and the same count put back once the kit
  // shows. Only available stock with no physical count can't be moved that way, so that one still stops.
  const stuck = elsewhere.filter((r) => r.physical === 0 && r.available > 0);
  if (stuck.length)
    return { bins: [], total: 0, others: [], problem: `${sku} shows available stock with no physical count in ${stuck.map((r) => `${r.name || "warehouse " + r.id} (available ${r.available})`).join(", ")}. An adjustment can't bring that to 0, and it must be at 0 everywhere to become a kit. Check it in Sellercloud first.` };
  const others = elsewhere.filter((r) => r.physical !== 0).map((r) => ({ id: r.id, name: r.name || "warehouse " + r.id, qty: r.physical }));
  const here = rows.find((r) => r.id === wh) || { physical: 0, available: 0 };
  // Dec 10: units reserved for orders (available below physical) don't block. The bins are emptied and put back
  // exactly; orders keep their reservation, and Sellercloud only refuses a kit while available is above 0.
  // Dec 21 (Shragy: "FIX THIS ONES AND FOR ALL"; his Dec 17 rule "whatever is there remove and add back after"):
  // every bin above 0 is taken out and put back; a bin below 0 is left as is, and bins that don't add up to physical
  // never stop the run here (if stock is still left after the take-out, the setup waits, then puts it all back).
  const bins = (await productBins(env, sku)).bins.filter((b) => b.qty > 0).map((b) => ({ bin: b.bin, qty: b.qty }));
  const total = bins.reduce((a, b) => a + b.qty, 0);
  void here;
  return { bins, total, others, problem: null };
}
// "Default Warehouse: -20 → 0 (add 20)" for the step list.
const othersText = (others, back) => others.map((o) => back
  ? `${o.name}: 0 → ${o.qty} (${o.qty < 0 ? "take out" : "add"} ${Math.abs(o.qty)})`
  : `${o.name}: ${o.qty} → 0 (${o.qty < 0 ? "add" : "take out"} ${Math.abs(o.qty)})`).join(", ");
// The empty-source and put-back steps for a source that becomes a kit (bins in Skustack, counts elsewhere).
function sourceStockSteps(env, sku, stock) {
  const others = stock.others || [];
  if (!stock.bins.length && !others.length) return [null, null];
  const where = stock.bins.length ? `${stock.total} out of ${stock.bins.map((e) => "bin " + e.bin).join(", ")}` : "";
  const take = { step: "empty source", sku, bins: stock.bins, total: stock.total, warehouse: assembleWarehouse(env), others,
    summary: `Bring ${sku} to 0 to set its kit: ${[where && "take " + where, others.length && othersText(others, false)].filter(Boolean).join("; ")}. Put back right after.` };
  const back = { step: "put back source", sku, bins: stock.bins, total: stock.total, warehouse: assembleWarehouse(env), others,
    summary: `Put ${sku} back: ${[stock.bins.length && `${stock.total} in ${stock.bins.map((e) => "bin " + e.bin).join(", ")}`, others.length && othersText(others, true)].filter(Boolean).join("; ")}.` };
  return [take, back];
}
// Physical and available qty of one product in every warehouse.
async function warehouseTotals(env, sku) {
  const data = await scGet(env, "/Inventory/Warehouses", { productID: sku });
  return (Array.isArray(data) ? data : data ? [data] : []).map((w) => ({
    id: Number(w.WarehouseID ?? 0), name: w.WarehouseName ?? null, physical: num(w.PhysicalQty), available: num(w.AvailableQty),
  }));
}
// Mark shipped (FBA Portal): take this card's kits of its final SKU out of FBA_manual_import. Once per card.
async function shipOut(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Sellercloud writes are switched off.");
  if (!RUN_KV) throw needKv();
  const itemId = String(body.itemId || "").trim(), sku = String(body.sku || "").trim();
  const qty = Number(body.qty), by = String(body.by || "").slice(0, 80) || null;
  if (!itemId) throw new HttpError(400, "itemId is needed.");
  if (!sku) throw new HttpError(400, "This card has no final SKU, so I can't tell what to take out of the FBA bin.");
  if (!Number.isInteger(qty) || qty < 1) throw new HttpError(400, "This card has no kit qty, so I can't tell how many to take out of the FBA bin.");
  const prior = await readRec("shipout", itemId);
  if (prior?.done) return { ok: true, already: true, ...prior };
  if (await isLocked("shipoutcall", itemId)) throw new HttpError(409, "Still taking this card's kits out of the FBA bin. Try again in a minute.");
  await lock("shipoutcall", itemId, 120);
  try {
    const bin = await realBin(env, String(env.FBA_BIN || "FBA_manual_import").trim(), "FBA");
    const before = prior?.sku === sku ? prior.taken || 0 : 0; // a try that stopped halfway: take only the rest
    const inBin = await binQtyOf(env, sku, bin);
    const take = Math.max(0, Math.min(qty - before, inBin));
    const rec = { sku, bin, qty, inBin, taken: before, at: Date.now(), by };
    if (take > 0) {
      const why = `Shipped (${String(body.channel || "FBA").slice(0, 20)}): monday item ${itemId.slice(0, 40)}${by ? ", " + by : ""}`;
      const a = await adjustBinBy(env, sku, bin, -take, why);
      if (!a.ok) {
        const got = Math.max(0, a.before - a.after);
        if (got > 0) await putRec("shipout", itemId, { ...rec, taken: before + got });
        throw new HttpError(502, `Couldn't take ${take} ${sku} out of bin ${bin}${a.error ? ": " + a.error : ""}. Sellercloud shows ${a.after} there now. The card stays as it was.`);
      }
      rec.taken = before + take;
    }
    rec.done = true;
    await putRec("shipout", itemId, rec);
    return { ok: true, ...rec, short: rec.taken < qty };
  } finally { await unlock("shipoutcall", itemId); }
}
// ---- A final that isn't a kit yet must be at 0 (Nov 30, Shragy: "the final sku needs to be at 0 in order to do a kit if
// the final sku is not a kit yet ... it has inventory in FBA you have to empty it out and then it comes back automatedly").
// Sellercloud refuses a recipe on a product with stock ("Please remove inventory before you add new item in kit").
// So before a final's first recipe, its stock in FBA and WFS warehouses (counts the marketplace refills on its own) is
// taken to 0 with one adjustment each, and NOT put back. Stock in any other warehouse blocks: that's real stock.
// Which warehouses refill on their own: by id first (MARKET_WAREHOUSES, comma-separated ids; 3176 = FBA Warehouse,
// seen Nov 30), then Sellercloud's own name for the warehouse, exactly "FBA Warehouse" or "WFS Warehouse" (the
// Interim ones hold real stock and never count). /Inventory/Warehouses gives no names, so they come from the list.
const marketIds = (env) => new Set(String(env.MARKET_WAREHOUSES || "3176").split(",").map((x) => x.trim()).filter(Boolean));
const MARKET_NAMES = new Set(["fba warehouse", "wfs warehouse"]);
const isMarketWh = (env, w) => marketIds(env).has(String(w.id)) || MARKET_NAMES.has(String(w.name || "").trim().toLowerCase());
const SC_PUT_ALLOWED = new Set(["/Inventory/AdjustPhysicalInventory"]);
async function scPut(env, path, body) {
  if (!SC_PUT_ALLOWED.has(path)) throw new HttpError(500, `PUT ${path} is not allowed.`);
  if (!assembleOn(env)) throw new HttpError(403, "Sellercloud writes are switched off.");
  const base = await getBase(env);
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(env, base);
    subrequests++; scCalls++;
    const r = await fetch(base + path, {
      method: "PUT",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (r.status === 401 && attempt === 0) { await dropToken(env); continue; }
    const text = await r.text();
    if (!r.ok) throw new HttpError(502, `Sellercloud ${path} failed (${r.status}). ${text.slice(0, 300)}`);
    return text;
  }
}
const whText = (list) => list.map((w) => `${w.name || "warehouse " + w.id}: physical ${w.physical}, available ${w.available}`).join("; ");
// Runs right before a final's FIRST recipe is sent. null = the final is at 0, go ahead; otherwise a reply to return.
// Swap (Dec 9, Shragy approved emptying: "yes when you empty it it comes back on its own later"): Sellercloud named
// FBA Interim Warehouse (3177) when refusing a new part, so a swap also takes FBA Interim to 0. Never put back.
// Dec 9, Shragy ("Empty FBA Interim too"): a final's first recipe also takes FBA Interim to 0, same as FBA and WFS.
const INTERIM_IDS = new Set(["3177"]);
const isSwapZeroWh = (env, w) => isMarketWh(env, w) || INTERIM_IDS.has(String(w.id)) || String(w.name || "").trim().toLowerCase() === "fba interim warehouse";
// Dec 16 (Shragy, after a swap stopped on "physical 296, available 8" in Skustack Warehouse: "as explained a few million
// times you need to take care of it"; his Dec 3 rule: "if it has inventory then empty if needed and then put back").
// A recipe swap on a final with stock ONLY in Skustack Warehouse (besides FBA, FBA Interim, WFS): its Skustack bins are
// saved in a record, taken to 0, the swap is sent, and exactly that stock goes back into the same bins as soon as the
// swap is done or stops (settleSwapOut, after every setup call; Produce refuses while it's out). Units never leave
// their bins for good. Stock in any other warehouse still stops the run, as before. null = nothing done here.
async function swapTakeOut(env, kit, other, body, state, reply, plan, tag, swap = true) {
  const doing = swap ? "swap its recipe" : "set its recipe";
  const sk = String(assembleWarehouse(env));
  if (!other.every((w) => String(w.id) === sk)) return null;
  const out = await recGet("swapsk", kit, body);
  if (out && Array.isArray(out.bins)) {
    // Already taken out: Sellercloud can show the warehouse total late.
    if (Date.now() - (out.at || 0) < ZERO_WAIT_MS)
      return reply({ saved: false, continue: true, message: `Took ${kit} out of ${out.bins.map((b) => "bin " + b.bin).join(", ")} to ${doing}. Waiting for Sellercloud to show it at 0.`, plan });
    return null; // settleSwapOut puts it back after this call's stop
  }
  // Dec 17 (Shragy, Cocoa Lite 13oz stopped on "bins add up to 36, not 36": "why does this keep on happening whatever
  // is there remove and add back after"). The old check also stopped when any bin was below 0 (a bin at -1 next to one
  // at 37 still adds up to 36). Now: every bin above 0 is taken out and put back, a bin below 0 is left as it is
  // (Sellercloud only refuses a recipe on stock above 0), and bins that don't add up to physical never stop the run;
  // the difference is only noted.
  const all = (await productBins(env, kit)).bins.filter((b) => b.qty !== 0).map((b) => ({ bin: b.bin, qty: b.qty }));
  const bins = all.filter((b) => b.qty > 0);
  const below = all.filter((b) => b.qty < 0);
  const phys = other.reduce((t, w) => t + (w.physical > 0 ? w.physical : 0), 0);
  const total = bins.reduce((t, b) => t + b.qty, 0);
  if (!bins.length)
    return reply({ saved: false, error: `${kit} has stock in ${whText(other)}, but none of it is in a Skustack bin${below.length ? ` (${below.map((b) => `bin ${b.bin} shows ${b.qty}`).join(", ")})` : ""}, so there was nothing to take out of a bin to ${doing}. Put it in a bin in Sellercloud, then press Assemble again. Nothing was broken down or assembled.`, plan });
  const notes = [
    below.length ? `Left ${below.map((b) => `bin ${b.bin} (${b.qty})`).join(", ")} as is, below 0.` : "",
    total + below.reduce((t, b) => t + b.qty, 0) !== phys ? `Its bins hold ${total} and Sellercloud shows physical ${phys} in Skustack Warehouse, so only the ${total} in bins were taken out.` : "",
  ].filter(Boolean).join(" ");
  await recSet("swapsk", kit, { bins, at: Date.now(), phase: "out", swap }, state);
  for (const b of bins) {
    const a = await adjustBinBy(env, kit, b.bin, -b.qty, `Taken out to ${swap ? "swap" : "set"} ${kit}'s recipe; put back right after (${tag})`);
    if (!a.ok) {
      const back = await putBackChecked(env, kit, bins, `Put back after a failed take-out of ${kit} (${tag})`);
      if (back.failed.length)
        return reply({ saved: false, critical: true, error: `IMPORTANT: taking ${kit} out of its bins to ${doing} failed part way and it isn't back in full. Put back by hand: ${back.failed.map((f) => `bin ${f.bin} should have ${f.qty}, shows ${f.now}`).join(", ")}.`, plan });
      await recDel("swapsk", kit, state);
      return reply({ saved: false, error: `Couldn't take ${kit} out of bin ${b.bin} to ${doing}${a.error ? ": " + a.error : ""}. Its stock is back. Nothing was broken down or assembled.`, plan });
    }
  }
  return reply({ saved: false, continue: true, message: `Took ${total} ${kit} out of ${bins.map((b) => `bin ${b.bin} (${b.qty})`).join(", ")} to ${doing}. They go back right after.${notes ? " " + notes : ""}`, plan });
}
// The swap import for a final that was taken out is on its way: its stock goes back once the import stops waiting.
async function swapOutSent(kit, body, state) {
  const out = await recGet("swapsk", kit, body);
  if (out && Array.isArray(out.bins)) await recSet("swapsk", kit, { ...out, phase: "sent" }, state);
}
// After every setup call: a final taken out for a swap goes back once its swap import is no longer waiting (done or
// stopped), or at once when the call stopped before the import was sent. Returns the call's result, with a line added.
// Dec 21: the same for a final's (or source's) FIRST recipe, so every SKU of the call is checked.
async function settleSwapOut(env, body, r, thrown) {
  const kits = [...new Set([body?.final, body?.source, ...listParam(body?.sources)].map((x) => String(x || "").trim()).filter(Boolean))];
  for (const kit of kits) {
    const before = r;
    r = await settleOneOut(env, body, kit, r, thrown);
    if (thrown && r !== before) thrown = null; // the error now sits in r; later lines add to it
  }
  return r;
}
async function settleOneOut(env, body, kit, r, thrown) {
  const out = await recGet("swapsk", kit, { state: r?.state || body?.state });
  if (!out || !Array.isArray(out.bins)) return r;
  const stopped = thrown || !(r?.continue || r?.saved || r?.pending);
  const waiting = await recGet("kitjob", kit, { state: r?.state || body?.state });
  if (!stopped && (out.phase !== "sent" || waiting)) return r;
  const state = {};
  const back = await putBackChecked(env, kit, out.bins, `Put back after swapping ${kit}'s recipe (monday item ${String(body?.itemId || "?").slice(0, 40)})`);
  const total = out.bins.reduce((t, b) => t + b.qty, 0);
  const where = out.bins.map((b) => "bin " + b.bin).join(", ");
  if (back.failed.length) {
    const msg = `IMPORTANT: ${kit} was taken out of ${where} to ${out.swap === false ? "set" : "swap"} its recipe and isn't back in full. Put back by hand: ${back.failed.map((f) => `bin ${f.bin} should have ${f.qty}, shows ${f.now}`).join(", ")}.`;
    return { ...(r || {}), saved: false, continue: false, critical: true, error: msg, state: mergeState(r?.state || body?.state, state) };
  }
  await recDel("swapsk", kit, state);
  const line = `Put the ${total} ${kit} back in ${where}.`;
  if (!r) return { saved: false, error: `${thrown || "Stopped."} ${line}`, state: mergeState(body?.state, state) };
  const merged = mergeState(r?.state || body?.state, state);
  if (thrown) return { saved: false, error: `${thrown} ${line}`, state: merged };
  if (r.error) return { ...r, error: `${r.error} ${line}`, state: merged };
  // Swap done: one more call goes on with the setup (or Produce) now that the stock is back.
  return { ...r, message: [r.message, line].filter(Boolean).join(" "), state: merged };
}
async function emptyFinalForKit(env, kit, body, state, reply, plan, tag, swap = false) {
  const zk = swap ? "swapzero" : "finalzero";
  const why = swap ? "before its recipe is swapped" : "before it can get its recipe";
  const isZeroWh = (w) => isSwapZeroWh(env, w);
  // Sellercloud's check is on stock above 0 ("has inventory available qty"); a reserved unit can leave available at -1
  // once physical is 0, and that's fine.
  const rows = (await warehouseTotals(env, kit)).filter((w) => w.physical > 0 || w.available > 0);
  if (rows.length) {
    const info = await warehouseInfo(env, rows.map((w) => w.id)).catch(() => ({}));
    for (const w of rows) if (!w.name) w.name = info[w.id]?.name || null;
  }
  // Dec 21: once its Skustack bins are taken out, units reserved for orders (physical left, available 0 or below)
  // don't hold the recipe up; Sellercloud's refusal is about available stock. If it refuses anyway, the import
  // fails and everything taken out goes back.
  const taken = await recGet("swapsk", kit, body);
  const skId = String(assembleWarehouse(env));
  const other = rows.filter((w) => !isZeroWh(w) && !(taken && String(w.id) === skId && !(w.available > 0)));
  const market = rows.filter((w) => isZeroWh(w));
  const rec = await recGet(zk, kit, body);
  // Dec 21 (Shragy: "WHY IS THIS STILL HAPPENING" / "FIX THIS ONES AND FOR ALL"): a final (or source) that isn't a kit
  // yet gets the same as a swap: Skustack bins taken out, recipe set, the same units put back in the same bins.
  if (other.length) { const o = await swapTakeOut(env, kit, other, body, state, reply, plan, tag, swap); if (o) return o; }
  if (other.length && taken)
    return reply({ saved: false, error: `I took ${kit} out of its Skustack bins, but after 2 minutes Sellercloud still shows ${whText(other)} (stock that isn't in a bin), so I didn't ${swap ? "swap" : "set"} its recipe. Nothing was broken down or assembled. Check where that stock sits in Sellercloud, then press Run again.`, plan });
  if (other.length)
    return reply({ saved: false, error: `${kit}${swap ? "" : " isn't a kit yet and"} has stock in ${whText(other)}. Sellercloud needs it at 0 ${why}. I only empty FBA, FBA Interim and WFS (they refill on their own), so move this stock first, then press Run again. Nothing was broken down or assembled.`, plan });
  if (!market.length) { if (rec) await recDel(zk, kit, state); return null; }
  if (rec) {
    if (Date.now() - (rec.at || 0) < ZERO_WAIT_MS)
      return reply({ saved: false, continue: true, message: `Emptied ${kit} in ${rec.warehouses.map((w) => w.name).join(", ")}. Waiting for Sellercloud to show it at 0.`, plan });
    await recDel(zk, kit, state);
    return reply({ saved: false, error: `I emptied ${kit} in ${rec.warehouses.map((w) => w.name).join(", ")}, but Sellercloud still shows ${whText(market)} after 2 minutes, so I didn't ${swap ? "swap" : "set"} its recipe. Nothing was broken down or assembled. Check it in Sellercloud, then press Run again.`, plan });
  }
  const bad = market.filter((w) => !(w.physical > 0));
  if (bad.length)
    return reply({ saved: false, error: `${kit} shows available stock with no physical stock in ${whText(bad)}, so an adjustment can't bring it to 0. Check it in Sellercloud, then press Run again. Nothing was broken down or assembled.`, plan });
  const done = [];
  for (const w of market) {
    try {
      await scPut(env, "/Inventory/AdjustPhysicalInventory", {
        WarehouseID: w.id, ProductID: kit, Qty: w.physical, AdjustmentType: 0,
        Reason: `Emptied to ${swap ? "swap" : "set"} ${kit}'s ${swap ? "" : "first "}kit recipe; ${w.name || "this warehouse"} refills on its own (${tag})`,
      });
      done.push({ id: w.id, name: w.name || "warehouse " + w.id, qty: w.physical });
    } catch (e) {
      if (done.length) await recSet(zk, kit, { at: Date.now(), warehouses: done }, state);
      return reply({ saved: false, error: `Couldn't empty ${kit} in ${w.name || "warehouse " + w.id}: ${e.message || e}${done.length ? ` Already emptied: ${done.map((d) => `${d.name} (${d.qty})`).join(", ")}.` : ""} Its recipe wasn't ${swap ? "swapped" : "set"}. Nothing was broken down or assembled.`, plan });
    }
  }
  await recSet(zk, kit, { at: Date.now(), warehouses: done }, state);
  return reply({ saved: false, continue: true, message: `Took ${kit} to 0 in ${done.map((d) => `${d.name} (${d.qty})`).join(", ")} ${swap ? "so its recipe can be swapped" : "so it can get its recipe"}. That count refills on its own; I don't put it back.`, plan });
}
async function binQtyOf(env, sku, bin) {
  return ((await productBins(env, sku)).bins.find((b) => b.bin.toLowerCase() === bin.toLowerCase()) || {}).qty || 0;
}
// One bin adjustment by +/- qty with a reason, then the bin read back. Returns { before, after, ok, error }.
async function adjustBinBy(env, sku, bin, qty, reason, waits = 10) {
  const before = await binQtyOf(env, sku, bin);
  let error = null;
  try {
    await soapCall(env, SOAP_ADJUST,
      `<ProductId>${xmlEsc(sku)}</ProductId><BinName>${xmlEsc(bin)}</BinName>` +
      `<WarehouseID>${assembleWarehouse(env)}</WarehouseID><Qty>${qty}</Qty>` +
      `<reason>${xmlEsc(reason)}</reason>` +
      `<SerialsList></SerialsList>${await expiryXml(env, SOAP_ADJUST)}<LotNumber></LotNumber>`);
  } catch (e) { error = e.message || String(e); }
  // Sellercloud can show bin changes late, so read again for up to ~40 s before deciding.
  let after = await binQtyOf(env, sku, bin);
  for (let i = 0; i < waits && after - before !== qty && !(error && i >= 1) && !timeUp(); i++) { await sleep(4000); after = await binQtyOf(env, sku, bin); }
  return { before, after, ok: after - before === qty, error };
}

// What a step will do: "skip" when it's already in place, otherwise what gets done.
function actionFor(st) {
  if (st.step === "0.1 product") return st.state.startsWith("found") ? "skip" : st.state === "to create" ? "create" : "stop";
  if (st.step === "source kit" || st.step === "final kit") return st.state === "ready" ? "skip" : st.state === "to set" || st.state === "to change" || st.state === "to swap" ? "set" : "stop";
  if (st.step === "empty leftover") return st.qty > 0 ? "adjust" : "skip";
  if (st.step === "empty source") return "zero";
  if (st.step === "put back source") return "restore";
  if (st.step === "disassemble") return st.done ? "skip" : st.qty > 0 ? "disassemble" : "skip";
  // Combine runs (45 / 60 count): a pack broken into single pieces, the warehouse listing's recipe swapped to
  // qty produced × the FBA SKU, and the listing broken down into them.
  if (st.step === "break pack") return st.done ? "skip" : st.qty > 0 ? "break" : "skip";
  if (st.step === "divide kit") return st.done ? "skip" : "swap";
  if (st.step === "divide") return st.done ? "skip" : "divide";
  return st.step; // disassemble / assemble
}
// New 0.1 SKU: the source name without its size + " 0.1oz", the style already in the catalog, at most 50 characters.
function newBridgeSku(base) {
  const b = String(base || "").replace(/\s+/g, " ").trim();
  if (!b) return null;
  return (b.slice(0, 50 - 6).trim() + " 0.1oz");
}
// A short tag made from the source's whole base name (same name -> same tag), for a 0.1 SKU of its own.
function bridgeTag(base) {
  let h = 2166136261;
  for (const ch of normName(base)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(36).slice(-4).padStart(4, "0");
}
// The 0.1 SKU for a source whose usual 0.1 SKU belongs to another product: the cut name + the tag + " 0.1oz" (<= 50).
function ownBridgeSku(base) {
  const b = String(base || "").replace(/\s+/g, " ").trim();
  if (!b) return null;
  return b.slice(0, 50 - 6 - 5).trim() + " " + bridgeTag(b) + " 0.1oz";
}
// Dec 24 (Valentines Kisses Mix 1lb stopped on "Hersheys V Kisses In Heart Box P R S Milk Ch 0.1oz already exists"):
// a source name longer than 44 characters gets a cut 0.1 SKU, and the name search never matched it again, so the
// run stopped on the 0.1 product it had just made. When the usual 0.1 SKU is already in Sellercloud it is used only
// when it can only be this source's: a plain product (no kit) named like that SKU, and no other product in the catalog
// whose name cuts to the same 0.1 SKU. Otherwise (another source shares the cut name, it's a kit, it's in another
// company) the source gets its own 0.1 SKU with a tag from its whole name. READ-ONLY.
// Returns { bridge, state } or { problem, state }.
async function takenBridge(env, sourceSku, base, newSku) {
  const lc = (x) => String(x || "").trim().toLowerCase();
  const plainBridge = async (sku, nameOk) => {
    let d;
    try { d = await kitDefinition(env, sku); } catch (e) { if (e.busy) throw e; return { mine: false }; } // another company
    if (!d.exists) return { mine: false, missing: true };
    if (d.sellercloudSaid && !/is not a kit/i.test(d.sellercloudSaid)) return { unread: `Couldn't read ${sku}'s kit parts from Sellercloud (${d.sellercloudSaid}). Try again in a minute.` };
    return { mine: !d.components.length && isBridgeName(sku) && nameOk(d.name || sku), d };
  };
  const cut = newSku.replace(/\s*0\.1oz$/i, "");
  const first = await plainBridge(newSku, (n) => normName(n).startsWith(normName(cut)));
  if (first.unread) return { state: "unsure", problem: first.unread };
  // Other products whose name gives the same 0.1 SKU (only these could have made it too).
  let siblings;
  try {
    const companyId = warehouseCompanyId(env);
    const data = await scGet(env, "/catalog", { Keyword: cut, companyID: companyId ? [companyId] : undefined, pageNumber: 1, pageSize: 50 });
    siblings = (data.Items || []).filter((p) => companyMatches(env, p))
      .map((p) => ({ sku: String(p.ID ?? p.ProductID), name: p.ProductName ?? null }))
      .filter((p) => lc(p.sku) !== lc(sourceSku) && !isBridgeName(p.sku) && !isBridgeName(p.name)
        && lc(newBridgeSku(baseName(p.name || p.sku))) === lc(newSku));
  } catch (e) {
    if (e.busy) throw e;
    return { state: "unsure", problem: `${newSku} is already in Sellercloud and I couldn't check which product it belongs to (${e.message || e}). Try again in a minute.` };
  }
  if (first.mine && !siblings.length) return { bridge: { sku: newSku, name: first.d.name || newSku }, state: "found (made earlier)" };
  const own = ownBridgeSku(base);
  if (!own || lc(own) === lc(newSku)) return { state: "unsure: SKU taken", problem: `${newSku} already exists in Sellercloud but doesn't look like ${sourceSku}'s 0.1 product. Check it.` };
  const second = await plainBridge(own, () => true);
  if (second.unread) return { state: "unsure", problem: second.unread };
  if (second.missing) return { bridge: { sku: own, name: own, isNew: true }, state: "to create", sharedWith: siblings.map((x) => x.sku) };
  if (second.mine) return { bridge: { sku: own, name: second.d.name || own }, state: "found (own 0.1 SKU)" };
  return { state: "unsure: SKU taken", problem: `${newSku} and ${own} are already in Sellercloud and neither looks like ${sourceSku}'s 0.1 product. Check them.` };
}

// ---- Writes for the 0.1 flow. Each runs only on a press in the Hub (POST, ASSEMBLE_KEY). ----
// The one REST write path besides sign-in: creating the 0.1 product and the Kits import (kit parts only, never stock).
const SC_POST_ALLOWED = new Set(["/Products", "/Catalog/Imports/Kits"]);
async function scPost(env, path, body) {
  if (!SC_POST_ALLOWED.has(path)) throw new HttpError(500, `POST ${path} is not allowed.`);
  const base = await getBase(env);
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(env, base);
    subrequests++; scCalls++;
    const r = await fetch(base + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (r.status === 401 && attempt === 0) { await dropToken(env); continue; }
    const text = await r.text();
    if (!r.ok) throw new HttpError(502, `Sellercloud ${path} failed (${r.status}). ${text.slice(0, 300)}`);
    try { return JSON.parse(text); } catch { return { raw: text }; }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (str) => { let bin = ""; for (const b of new TextEncoder().encode(str)) bin += String.fromCharCode(b); return btoa(bin); };
// Kits import rows, the columns Sellercloud's own SellerHub app sends. Independent: the kit keeps its own
// stock and is filled by assembling (Sellercloud only assembles and disassembles Independent kits).
function kitCsv(rows) {
  const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
  return [["ParentSKU", "ChildSKU", "QTY", "Sequence", "InventoryDependantOption"],
    ...rows.map((r) => [r.kit, r.part, String(r.perKit), "1", "Independent"])].map((r) => r.map(q).join(",")).join("\n");
}
// The Kits import answers with the queued job's id: a bare number, or an object holding it.
function importJobId(res) {
  if (typeof res === "number" && Number.isFinite(res)) return res;
  if (typeof res === "string" && /^\d+$/.test(res.trim())) return Number(res.trim());
  if (res && typeof res === "object") {
    const v = res.ID ?? res.Id ?? res.id ?? res.JobID ?? res.JobId ?? res.QueuedJobID ?? res.QueuedJobId ?? (typeof res.raw === "string" && /^\d+$/.test(res.raw.trim()) ? res.raw.trim() : null);
    if (v != null && /^\d+$/.test(String(v))) return Number(v);
  }
  return null;
}
// Sellercloud's QueuedJobStatus numbers (developer.sellercloud.com, queued-job-statuses).
const JOB_STATUS = { 0: "Submitted", 1: "Processing", 3: "Completed", 4: "Failed", 5: "PartialSuccess", 6: "OnHold", 7: "Cancelled",
  8: "Cancelled_Service_Restarted", 9: "Aborted_Too_Much_Time_Consumed", 10: "Cancelled_While_Running" };
// A queued job's own log lines (GET /QueuedJobs/{id}/Logs). A Kits import can finish as Completed with no ErrorMessage
// and still skip a row; the reason is only in this log. Errors first, then the rest. Read-only, 1-2 calls.
async function jobLogs(env, jobId) {
  if (!jobId) return [];
  const read = async (isError) => {
    const d = await scGet(env, `/QueuedJobs/${encodeURIComponent(jobId)}/Logs`, { pageNumber: 1, pageSize: 20, ...(isError ? { IsError: true } : {}) });
    return (d?.Items || d?.items || []).map((x) => ({ time: x.LogTime ?? null, error: !!x.IsError, message: String(x.Message ?? "").replace(/\s+/g, " ").trim() }))
      .filter((x) => x.message);
  };
  try {
    const errs = await read(true);
    return errs.length ? errs : await read(false);
  } catch (e) { return [{ error: true, message: `Couldn't read the job's log: ${String(e.message || e).slice(0, 150)}` }]; }
}
const logText = (logs) => logs.length ? " Sellercloud's job log: " + logs.slice(0, 5).map((x) => x.message.slice(0, 200)).join(" | ") + "." : "";
async function kitJob(env, jobId) {
  const data = await scGet(env, "/QueuedJobs", { jobID: jobId });
  const job = (data.Items || data.items || [])[0];
  if (!job) return { found: false, done: false, error: null, said: "" };
  // Whatever the job says about itself (status, messages), for the Hub to show when a kit didn't save.
  const said = Object.entries(job).filter(([k, v]) => /status|message|error|result|note/i.test(k) && v != null && v !== "" && typeof v !== "object")
    .map(([k, v]) => `${k}: ${String(v).replace(/\s+/g, " ").slice(0, 200)}${/status/i.test(k) && JOB_STATUS[v] != null ? ` (${JOB_STATUS[v]})` : ""}`).join("; ").slice(0, 400);
  return { found: true, done: !!job.CompletedOn, error: job.ErrorMessage || null, said };
}
const lockKey = (kind, id) => new Request(`https://sellercloud-link.internal/${kind}/` + encodeURIComponent(String(id).toLowerCase()));
const isLocked = async (kind, id) => !!(await durable.match(lockKey(kind, id)));
const lock = (kind, id, secs) => durable.put(lockKey(kind, id), "1", secs); // secs 0: until Shragy clears it
const unlock = (kind, id) => durable.delete(lockKey(kind, id)).catch(() => {});

// One Kits import for one kit, then the kit read back (the import is a queued job, so parts can show up late).
async function importKit(env, r, polls, reads = 11) {
  const res = await scPost(env, "/Catalog/Imports/Kits", {
    Format: 1, FileContents: b64(kitCsv([r])), FileExtension: ".csv", Metadata: { OverwriteExistingKits: false },
  });
  const jobId = importJobId(res);
  const reply = JSON.stringify(res ?? null).slice(0, 200);
  let job = { done: false, error: null, said: "" };
  if (jobId) for (let i = 0; i < polls && !job.done; i++) { await sleep(3000); job = await kitJob(env, jobId).catch(() => job); }
  if (job.error) return { ok: false, jobId, reply, jobError: String(job.error), jobSaid: job.said };
  const check = async () => {
    let got = [], readError = null;
    try { got = await kitRecipe(env, r.kit); } catch (e) { readError = e.message || String(e); }
    const ok = got.length === 1 && got[0].sku.toLowerCase() === r.part.toLowerCase() && got[0].perKit === r.perKit;
    return { ok, got, readError };
  };
  let c = await check();
  // Sellercloud can mark the job done and still show no parts for a while (Test2 16oz, job 2398462: saved, but read
  // back empty for ~20 s). So keep reading for up to ~45 s, and treat "still no parts" as not yet, never as failed.
  for (let i = 0; i < reads && !c.ok && !c.got.length; i++) { await sleep(4000); c = await check(); }
  return { ok: c.ok, jobId, reply, jobDone: job.done, jobSaid: job.said, got: c.got, readError: c.readError };
}
function kitFail(r, k) {
  if (k.jobError) return { saved: false, jobId: k.jobId, error: `Setting ${r.kit}: Sellercloud said: ${k.jobError.slice(0, 300)}` };
  if (!k.got.length)
    return { saved: false, pending: true, jobId: k.jobId, sellercloudReply: k.reply, message: `Sellercloud hasn't shown ${r.kit}'s kit yet. It can take a minute. Press Run again; finished steps are skipped.` };
  return { saved: false, jobId: k.jobId, sellercloudReply: k.reply,
    error: `${r.kit} reads back as ${k.got.map((x) => `${x.sku} × ${x.perKit}`).join(", ") || "no parts"}, not ${r.part} × ${r.perKit}.${k.readError ? " " + k.readError.slice(0, 200) : ""}${k.jobId ? ` (import job ${k.jobId})` : ""}` };
}
// Put back what was emptied out of each bin. Returns { done: [...], failed: [{bin, qty, now}] }.
async function putBack(env, sku, bins, reason) {
  const out = { done: [], failed: [] };
  for (const b of bins) {
    if (!(b.qty > 0)) continue;
    const a = await adjustBinBy(env, sku, b.bin, b.qty, reason);
    if (a.ok) out.done.push(b);
    else out.failed.push({ bin: b.bin, qty: b.qty, now: a.after, error: a.error });
  }
  return out;
}
// An earlier press that emptied the source and stopped before putting it back: put it back first.
async function recoverEmptied(env, sku) {
  const hit = await durable.match(lockKey("zeroed", sku));
  if (!hit) return null;
  let bins = [];
  try { bins = JSON.parse(await hit.text()); } catch { bins = []; }
  const todo = [];
  for (const b of bins) {
    const now = await binQtyOf(env, sku, b.bin);
    if (now === 0) todo.push(b);
    else if (now !== b.qty) return { failed: [{ bin: b.bin, qty: b.qty, now }], done: [], unclear: true };
  }
  const back = await putBack(env, sku, todo, `Put back after an earlier kit setup of ${sku} stopped`);
  if (!back.failed.length) await durable.delete(lockKey("zeroed", sku)).catch(() => {});
  return back;
}

// Press 1: create the 0.1 product and set the two kits, only where missing.
// Nov 19 (Test3): one long call was cut off between setting the source kit and putting its stock back. So setup now
// runs in short steps. Each call does what it can in about 20 s and answers { continue: true } while there's more;
// the Hub calls again a few seconds later. What's in progress is kept in two records, saved in the worker's cache
// AND echoed to the Hub as `state` (the Hub sends it back), so a later call always knows what to put back:
//   zeroed/<source>: { bins: [{bin, qty}], at }   the source's stock taken out to make it a kit
//   kitjob/<kit>:    { jobId, at, part, perKit }    a Kits import sent and waiting to show
// Every put-back is checked bin by bin: a bin at 0 gets its qty back, a bin already at its qty is left alone.
const KIT_WAIT_MS = 120000;   // how long a kit may take to show after its import
const ZERO_WAIT_MS = 120000;  // how long the source may take to show 0 everywhere after emptying
const recKey = (kind, id) => lockKey(kind, id);
async function recGet(kind, id, body) {
  const hit = await durable.match(recKey(kind, id)).catch(() => null);
  if (hit) { try { const v = JSON.parse(await hit.text()); return Array.isArray(v) ? { bins: v, at: 0 } : v; } catch { /* fall through */ } }
  const fromHub = body?.state?.[kind]?.[String(id).toLowerCase()];
  return fromHub && typeof fromHub === "object" ? fromHub : null;
}
async function recSet(kind, id, val, out) {
  await durable.put(recKey(kind, id), new Response(JSON.stringify(val), { headers: { "cache-control": "max-age=2592000" } })).catch(() => {});
  out[kind] = out[kind] || {}; out[kind][String(id).toLowerCase()] = val;
}
async function recDel(kind, id, out) {
  await durable.delete(recKey(kind, id)).catch(() => {});
  out[kind] = out[kind] || {}; out[kind][String(id).toLowerCase()] = null;
}
// Put back what was taken out, checking each bin first. { done, failed, unclear }
async function putBackChecked(env, sku, bins, reason) {
  const todo = [];
  for (const b of bins) {
    const now = await binQtyOf(env, sku, b.bin);
    if (now === 0) todo.push(b);
    else if (now !== b.qty) return { done: [], failed: [{ bin: b.bin, qty: b.qty, now }], unclear: true };
  }
  const back = await putBack(env, sku, todo, reason);
  return { ...back, unclear: false };
}

// Dec 30: a count in a warehouse other than Skustack (e.g. Default Warehouse at -20) brought to 0 or put back with
// one AdjustPhysicalInventory (AdjustmentType 1 = add, 0 = subtract). Reads the warehouse back for up to ~40 s.
async function whPhysical(env, sku, id) {
  return ((await warehouseTotals(env, sku)).find((w) => String(w.id) === String(id)) || { physical: 0 }).physical;
}
async function adjustWhTo(env, sku, o, target, reason) {
  const before = await whPhysical(env, sku, o.id);
  if (before === target) return { ok: true, before, after: before, already: true };
  const diff = target - before;
  let error = null;
  try {
    await scPut(env, "/Inventory/AdjustPhysicalInventory", { WarehouseID: o.id, ProductID: sku, Qty: Math.abs(diff), AdjustmentType: diff > 0 ? 1 : 0, Reason: reason });
  } catch (e) { error = e.message || String(e); }
  let after = await whPhysical(env, sku, o.id);
  for (let i = 0; i < 10 && after !== target && !(error && i >= 1) && !timeUp(); i++) { await sleep(4000); after = await whPhysical(env, sku, o.id); }
  return { ok: after === target, before, after, error };
}
// Puts the other warehouses back to their saved counts. Only a warehouse still at 0 is changed; one that shows
// its saved count already is left; anything else is reported for a fix by hand.
async function putBackOthers(env, sku, others, reason) {
  const out = { done: [], failed: [] };
  for (const o of others || []) {
    const now = await whPhysical(env, sku, o.id);
    if (now === o.qty) { out.done.push(o); continue; }
    if (now !== 0) { out.failed.push({ ...o, now }); continue; }
    const a = await adjustWhTo(env, sku, o, o.qty, reason);
    if (a.ok) out.done.push(o); else out.failed.push({ ...o, now: a.after, error: a.error });
  }
  return out;
}
const othersFailText = (f) => f.map((o) => `${o.name} should be ${o.qty}, shows ${o.now}`).join(", ");
// Brings a source to 0 before it becomes a kit: its Skustack bins, then its count in any other warehouse. The
// record is saved first, so a broken call still puts everything back on the next press. Returns a reply body.
async function emptySourceForKit(env, r, emptyStep, state, tag) {
  const others = emptyStep.others || [];
  await recSet("zeroed", r.kit, { bins: emptyStep.bins, others, at: Date.now() }, state);
  const undo = async (what) => {
    const back = await putBackChecked(env, r.kit, emptyStep.bins, `Put back after a failed empty of ${r.kit} (${tag})`);
    const bo = await putBackOthers(env, r.kit, others, `Put back after a failed empty of ${r.kit} (${tag})`);
    if (back.failed.length || bo.failed.length)
      return { saved: false, critical: true, error: `IMPORTANT: ${what} and ${r.kit} isn't back in full. Put back by hand: ${[back.failed.map((f) => `bin ${f.bin} should have ${f.qty}, shows ${f.now}`).join(", "), othersFailText(bo.failed)].filter(Boolean).join(", ")}.` };
    await recDel("zeroed", r.kit, state);
    return { saved: false, error: `${what}. Everything was put back; nothing was broken down or assembled.` };
  };
  for (const e of emptyStep.bins) {
    const a = await adjustBinBy(env, r.kit, e.bin, -e.qty, `Emptied to set ${r.kit} up as a kit of ${r.part}; put back right after (${tag})`, 1);
    if (a.error) return undo(`Couldn't empty ${r.kit} in bin ${e.bin}: ${a.error}`);
  }
  for (const o of others) {
    const a = await adjustWhTo(env, r.kit, o, 0, `Brought to 0 to set ${r.kit} up as a kit of ${r.part}; ${o.qty} put back right after (${tag})`);
    if (!a.ok) return undo(`Couldn't bring ${r.kit} to 0 in ${o.name} (it was ${o.qty}, now shows ${a.after})${a.error ? `: ${a.error}` : ""}`);
  }
  const parts = [emptyStep.bins.length && `took ${emptyStep.total} out of ${emptyStep.bins.map((e) => "bin " + e.bin).join(", ")}`, others.length && othersText(others, false)].filter(Boolean);
  return { saved: false, continue: true, message: `To set ${r.kit}'s kit I ${parts.join("; ")}. It goes back right after.` };
}

// A source emptied to make it a kit: carry that on until its stock is back. null when nothing is in progress.
// wantOf() gives the source's kit ({sku, perKit}) from the current plan.
async function continueZeroed(env, sourceSku, body, state, reply, tag, wantOf) {
  const zeroed = sourceSku ? await recGet("zeroed", sourceSku, body) : null;
  if (zeroed && Array.isArray(zeroed.bins)) {
    const job = await recGet("kitjob", sourceSku, body);
    const want = job ? { kit: sourceSku, part: job.part, perKit: job.perKit } : null;
    const others = Array.isArray(zeroed.others) ? zeroed.others : [];
    const finish = async (extra) => {
      const back = await putBackChecked(env, sourceSku, zeroed.bins, `Put back after setting ${sourceSku} up as a kit (${tag})`);
      const bo = await putBackOthers(env, sourceSku, others, `Put back after setting ${sourceSku} up as a kit (${tag})`);
      if (back.failed.length || bo.failed.length)
        return reply({ saved: false, critical: true, error: `IMPORTANT: ${sourceSku} isn't back in full. Put back by hand: ${[back.failed.map((f) => `bin ${f.bin} should have ${f.qty}, shows ${f.now}`).join(", "), othersFailText(bo.failed)].filter(Boolean).join(", ")}.`, putBack: back });
      await recDel("zeroed", sourceSku, state);
      await recDel("kitjob", sourceSku, state);
      return reply({ ...extra, putBack: back });
    };
    // Kit already showing: put the stock back and carry on with the rest.
    const got = await kitRecipe(env, sourceSku).catch(() => []);
    if (got.length) {
      const ok = want ? got.length === 1 && got[0].sku.toLowerCase() === want.part.toLowerCase() && got[0].perKit === want.perKit : true;
      return finish(ok
        ? { saved: false, continue: true, message: `${sourceSku} is now a kit. Put its stock back; carrying on.` }
        : { saved: false, error: `${sourceSku} reads back as ${got.map((x) => `${x.sku} × ${x.perKit}`).join(", ")}, not what was sent. Its stock was put back. Check its Kit tab.` });
    }
    if (!job) {
      // Wait for every warehouse to show 0, then send the kit.
      const totals = await warehouseTotals(env, sourceSku);
      if (totals.length) {
        const info = await warehouseInfo(env, totals.map((w) => w.id)).catch(() => ({}));
        for (const w of totals) if (!w.name) w.name = info[w.id]?.name || null;
      }
      // Dec 10 (Shragy: "you can empty fba and it comes back automatically"): FBA, FBA Interim and WFS don't hold
      // up the source's kit; once everything else is at 0 they're taken to 0 here (not put back).
      // Reserved units can leave available below 0. Dec 21: Skustack units still reserved for orders after the bins
      // were emptied (physical left, available 0 or below) don't hold up the kit either.
      const skW = String(assembleWarehouse(env));
      // Dec 30: a warehouse brought to 0 from another count (e.g. -20) waits until it reads 0, so it goes back exactly.
      const left = totals.filter((w) => !isSwapZeroWh(env, w) && (String(w.id) === skW ? w.available > 0
        : (w.physical > 0 || w.available > 0 || (others.some((o) => String(o.id) === String(w.id)) && w.physical !== 0))));
      if (!left.length) {
        const z = await emptyFinalForKit(env, sourceSku, body, state, reply, null, tag);
        if (z && !z.continue) return finish({ saved: false, error: `${z.error || "Couldn't empty " + sourceSku + " in FBA, FBA Interim or WFS."} Its Skustack stock was put back.` });
        if (z) return z;
      }
      if (left.length) {
        if (Date.now() - (zeroed.at || 0) > ZERO_WAIT_MS)
          return finish({ saved: false, error: `Sellercloud still showed ${sourceSku} with stock after emptying (${left.map((w) => `${w.name || "warehouse " + w.id}: physical ${w.physical}, available ${w.available}`).join("; ")}), so I didn't set the kit. Its stock was put back.` });
        return reply({ saved: false, continue: true, message: `Emptied ${sourceSku}. Waiting for Sellercloud to show it at 0.` });
      }
      const w = await wantOf();
      if (!w) return finish({ saved: false, error: `Couldn't tell what ${sourceSku}'s kit should be. Its stock was put back.` });
      const r = { kit: sourceSku, part: w.sku, perKit: w.perKit };
      const sent = await sendKit(env, r);
      if (sent.error) return finish({ saved: false, error: `Setting ${sourceSku}: ${sent.error} Its stock was put back.` });
      await recSet("kitjob", sourceSku, { jobId: sent.jobId, at: Date.now(), part: r.part, perKit: r.perKit }, state);
      return reply({ saved: false, continue: true, message: `Sent ${sourceSku}'s kit to Sellercloud. Waiting for it to show.` });
    }
    // Kit sent, not showing yet.
    const j = job.jobId ? await kitJob(env, job.jobId).catch(() => ({})) : {};
    if (j.error) return finish({ saved: false, error: `Sellercloud didn't set ${sourceSku} as a kit. Its stock was put back. Import job ${job.jobId} said: ${String(j.error).slice(0, 300)}` });
    if (Date.now() - (job.at || 0) < KIT_WAIT_MS) return reply({ saved: false, continue: true, message: `Waiting for Sellercloud to show ${sourceSku}'s kit.` });
    return finish({ saved: false, pending: true, message: `Sellercloud hadn't shown ${sourceSku}'s kit after 2 minutes, so its stock was put back.${j.said ? ` Import job ${job.jobId}: ${j.said.slice(0, 200)}.` : ""} Check its Kit tab in a minute, then press Run again; finished steps are skipped.` });
  }
  return null;
}

// A production that has started keeps the per-kit number it was planned with (saved with its groups), so the
// kit recipe isn't changed again from a bin that has already been broken down or assembled.
async function withRunPer(body) {
  const itemId = String(body?.itemId || "").trim();
  if (!itemId || !RUN_KV) return body;
  const out = { ...body };
  const dis = await durable.match(lockKey("disrec", itemId)).catch(() => null);
  if (dis) { try { const d = JSON.parse(await dis.text()); if (d && d.units > 0) out.runDis = d; } catch {} }
  const hit = await durable.match(lockKey("groups", itemId)).catch(() => null);
  if (hit) { try { const g = JSON.parse(await hit.text());
    if (Array.isArray(g) && g.length && g[0].perKit > 0 && (g.length === 1 || (g[0].key && g.every((x) => x.perKit === g[0].perKit)))) out.runPerKit = g[0].perKit; } catch {} }
  return out;
}
// ---- Split runs (Nov 24, Shragy: "Build it"): one production run, set amounts reserved for other channels, the rest
// to the main channel; one Kits card per channel. In Sellercloud: ONE break-down of the bin into the 0.1 bin, then one
// assembly per output (its final SKU, its qty, its To bin), every final at the same units per kit (run's 0.1 units ÷
// total produced, rounded down), each final's recipe set to that and checked before its assembly; the leftover is
// removed once at the end. One run, one set of records under the main card; every card of the run is locked to it.
// Only through the background run (POST /assemble/job); /assemble/plan shows it.
const SPLIT_MAX = 6;
const SPLIT_FEATURES = { splitOutputs: true, maxOutputs: SPLIT_MAX, asIs: true, asIsPer: true, asIsSplit: true, asIsMix: true, asIsMixSplit: true, combine: true, combineResume: true };
// The run's outputs, checked and in a fixed form, or null when the body has none.
function splitOutputs(env, body) {
  let raw = body?.outputs;
  if (raw == null || raw === "") return null;
  if (typeof raw === "string") { try { raw = JSON.parse(raw); } catch { throw new HttpError(400, "outputs must be a JSON list."); } }
  if (!Array.isArray(raw)) throw new HttpError(400, "outputs must be a list of { itemId, final, qty, toBin }.");
  // Dec 23 (Shragy, "whatever you may be right please fix"): a mix kit can be split when it's As is (piece for
  // piece). A 0.1 mix (each product broken down) still can't be split.
  if (isMix(body) && !isAsIs(body)) throw new HttpError(400, "Split runs with a 0.1 mix kit aren't built yet. Turn on As is (piece for piece), or assemble the mix as one card.");
  const mixSkus = isMix(body) ? new Set(listParam(body.sources).map((x) => x.toLowerCase())) : null;
  if (raw.length < 2 || raw.length > SPLIT_MAX) throw new HttpError(400, `A split run has 2 to ${SPLIT_MAX} parts, not ${raw.length}.`);
  const main = String(body.itemId || "").trim();
  if (!main) throw new HttpError(400, "itemId (the main card) is needed.");
  const fbaBin = String(env.FBA_BIN || "FBA_manual_import").trim();
  const problems = [], ids = new Set(), finals = new Set(), out = [];
  raw.forEach((o, i) => {
    const n = i + 1;
    if (!o || typeof o !== "object") { problems.push(`Part ${n} isn't an object.`); return; }
    const itemId = String(o.itemId ?? "").trim(), final = String(o.final ?? "").trim(), toBin = String(o.toBin ?? "").trim();
    const qty = Number(o.qty), fba = o.fba === true || o.fba === "yes";
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(itemId)) problems.push(`Part ${n}: itemId is needed.`);
    else if (ids.has(itemId.toLowerCase())) problems.push(`Part ${n}: card ${itemId} is listed twice.`);
    if (!final) problems.push(`Part ${n}: final (its final SKU) is needed.`);
    else if (finals.has(final.toLowerCase())) problems.push(`Part ${n}: ${final} is listed twice; each part needs its own final SKU.`);
    else if (String(body.source || "").trim().toLowerCase() === final.toLowerCase() || (mixSkus && mixSkus.has(final.toLowerCase()))) problems.push(`Part ${n}: the final can't be the source SKU.`);
    if (!Number.isInteger(qty) || qty < 1) problems.push(`Part ${n}: qty must be a whole number, 1 or more.`);
    if (!toBin) problems.push(`Part ${n}: toBin is needed.`);
    else if (toBin.length > 60 || /[<>&]/.test(toBin)) problems.push(`Part ${n}: that To bin name doesn't look right.`);
    else if (fba && toBin.toLowerCase() !== fbaBin.toLowerCase()) problems.push(`Part ${n}: FBA parts always assemble into bin ${fbaBin}, not ${toBin}.`);
    ids.add(itemId.toLowerCase()); finals.add(final.toLowerCase());
    out.push({ itemId, final, qty, toBin, fba, main: itemId.toLowerCase() === main.toLowerCase(), key: `${main}#o${n}`,
      ...(o.finalSize ? { finalSize: String(o.finalSize).trim().slice(0, 20) } : {}),
      ...(o.asIsPer != null && String(o.asIsPer).trim() !== "" ? { asIsPer: String(o.asIsPer).trim().slice(0, 6) } : {}) });
  });
  if (!problems.length && !out.some((o) => o.main)) problems.push(`The main card ${main} must be one of the parts.`);
  if (problems.length) throw new HttpError(400, problems.join(" "));
  return out;
}
// Which split run a card belongs to (the main card's id), or null. Only non-main cards carry the mark.
async function splitOf(itemId) {
  const id = String(itemId || "").trim();
  if (!id || !RUN_KV) return null;
  const h = await durable.match(lockKey("splitof", id)).catch(() => null);
  if (!h) return null;
  const m = (await h.text()).trim();
  return m && m.toLowerCase() !== id.toLowerCase() ? m : null;
}
async function splitGuard(itemId) {
  const m = await splitOf(itemId);
  if (m) throw new HttpError(409, `This card is part of the split run on card ${m}. It assembles with that run, not on its own.`);
}
// The plan of a split run (READ-ONLY): the usual plan for the first part at the run's total, plus each other final.
async function splitPlan(env, body, outs) {
  if (isMix(body)) return splitMixAsIsPlan(env, body, outs);
  const total = outs.reduce((t, o) => t + o.qty, 0);
  const base = await productionPlan(env, { ...body, final: outs[0].final, produced: total, finalSize: outs[0].finalSize || body.finalSize,
    ...(isAsIs(body) ? { asIsPer: outs[0].asIsPer ?? body.asIsPer } : {}) });
  if (base.mode === "as is") return splitAsIsPlan(env, body, outs, base, total);
  const problems = [...base.problems];
  if (base.mode !== "pre-sized") problems.push("Split runs work for the 0.1 route only, not for a final that's a kit of the pound product itself.");
  const bridge = base.bridge || null;
  const per = base.perFinal ?? null;
  const fk0 = base.steps.find((x) => x.step === "final kit");
  const asm0 = base.steps.find((x) => x.step === "assemble") || {};
  const each = asm0.groups && asm0.groups.length === 1 ? asm0.groups[0].perKit : null;
  const fks = [{ ...fk0, sku: outs[0].final, outKey: outs[0].key }];
  for (const o of outs.slice(1)) {
    let fin;
    try { fin = await kitDefinition(env, o.final, { final: true }); }
    catch (e) { if (e.busy) throw e; problems.push(e.message || String(e)); fks.push({ step: "final kit", state: "different", current: [], want: null, sku: o.final, outKey: o.key, action: "stop" }); continue; }
    if (!fin.exists) { problems.push(`${o.final} isn't a product in Sellercloud. Create it there first.`); fks.push({ step: "final kit", state: "different", current: [], want: null, sku: o.final, outKey: o.key, action: "stop" }); continue; }
    if (fin.sellercloudSaid && !/is not a kit/i.test(fin.sellercloudSaid)) problems.push(`Couldn't read ${o.final}'s kit parts from Sellercloud (${fin.sellercloudSaid}). Try again in a minute.`);
    const fc = fin.components;
    const size = sizeTyped(o.finalSize) || sizeFromName(o.final) || sizeFromName(fin.name);
    const onBridge = !!bridge && fc.length === 1 && fc[0].sku.toLowerCase() === bridge.sku.toLowerCase();
    const v = size && size.whole ? size.units : onBridge && !size ? fc[0].perKit : null;
    if (fc.length && !onBridge) problems.push(`${o.final} is already a kit of ${fc.map((c) => `${c.sku} × ${c.perKit}`).join(", ")}, not of the 0.1 product.`);
    if (v == null) problems.push(`Size not clear for ${o.final}. Enter the size.`);
    else if (base.perSize != null && v !== base.perSize)
      problems.push(`${o.final} is ${round3(v / 10)} oz but ${outs[0].final} is ${round3(base.perSize / 10)} oz. Every part of a split run must be the same size.`);
    const st = bridge ? finalKitStep(fc, bridge.sku, per ?? v, v, "0.1") : { step: "final kit", state: "to set", current: fc, want: null, size };
    st.action = actionFor(st);
    fks.push({ ...st, sku: o.final, outKey: o.key });
  }
  const asms = outs.map((o, i) => ({ step: "assemble", sku: o.final, qty: o.qty, toBin: o.toBin, itemId: o.itemId, outKey: o.key, part: i + 1,
    fromBin: asm0.fromBin, perKitRecipe: per, perKitSize: base.perSize, perKitActual: each, uses: each != null ? each * o.qty : null,
    groups: each != null ? [{ kits: o.qty, perKit: each }] : null, action: "assemble",
    summary: each != null ? `${o.qty} × ${o.final} at ${each} units of ${bridge?.sku || "0.1"} each, into bin ${o.toBin}.` : null }));
  const steps = [];
  for (const st of base.steps) {
    if (st.step === "final kit") steps.push(...fks);
    else if (st.step === "assemble") steps.push(...asms);
    else steps.push(st);
  }
  const splitGroups = each != null ? outs.map((o) => ({ kits: o.qty, perKit: each, sku: o.final, toBin: o.toBin, itemId: o.itemId, key: o.key })) : null;
  return { ...base, split: true, produced: total, final: { sku: outs[0].final, name: base.final?.name ?? null },
    outputs: outs.map((o, i) => ({ itemId: o.itemId, final: o.final, qty: o.qty, toBin: o.toBin, fba: o.fba, main: o.main, step: asms[i].summary })),
    splitGroups, steps, problems, ok: problems.length === 0, features: SPLIT_FEATURES };
}
// A split run As is (Shragy, Dec 3: "in a split there is no piece fro a piece please add"): every part is a kit of
// N x the source itself (N = that part's pieces per kit, else the run's, else 1), taken straight from the From bin.
// No 0.1 break-down, no size or weight check. All parts together must fit in the bin (no capping between parts);
// pieces left over stay in the bin. READ-ONLY, like splitPlan.
// Parts of a split run already assembled: a confirmed assembly record, or a card the Hub shows as "Assembled in
// Sellercloud" (body.assembledParts, item ids). They're skipped, never sent again, and don't count against the bin.
async function finishedParts(body, outs) {
  const said = new Set(listParam(body?.assembledParts).map((x) => x.toLowerCase()));
  const out = new Set();
  for (const o of outs) {
    if (said.has(String(o.itemId).toLowerCase())) { out.add(o.key); continue; }
    const h = await durable.match(doneKey(o.key)).catch(() => null);
    let rec = null; try { rec = h ? JSON.parse(await h.text()) : null; } catch { rec = null; }
    if (rec && rec.confirmed !== false && !rec.recipeUsed) out.add(o.key);
  }
  return out;
}
async function splitAsIsPlan(env, body, outs, base, total) {
  const finished = RUN_KV ? await finishedParts(body, outs) : new Set();
  const src = base.source.sku, fromBin = base.fromBin, binQty = base.binQty;
  const problems = base.problems.filter((p) => !/not enough for one kit of|^At most \d+ kit|^Pieces per kit must/.test(p));
  const fk0 = base.steps.find((x) => x.step === "final kit");
  const fks = [], asms = [], groups = [];
  let need = 0;
  for (let i = 0; i < outs.length; i++) {
    const o = outs[i];
    const isDone = finished.has(o.key);
    const per = asIsPer({ asIsPer: o.asIsPer ?? body.asIsPer });
    if (per == null) problems.push(`Part ${i + 1} (${o.final}): pieces per kit must be a whole number, 1 or more.`);
    const p = per ?? 1;
    let st;
    if (i === 0) st = { ...fk0 };
    else if (isDone) st = { step: "final kit", state: "ok", current: [], want: null };
    else {
      let fin;
      try { fin = await kitDefinition(env, o.final, { final: true }); }
      catch (e) { if (e.busy) throw e; problems.push(e.message || String(e)); fin = null; }
      if (fin && !fin.exists) { problems.push(`${o.final} isn't a product in Sellercloud. Create it there first.`); fin = null; }
      if (!fin) { fks.push({ step: "final kit", state: "different", current: [], want: null, sku: o.final, outKey: o.key, action: "stop" }); }
      else {
        if (fin.sellercloudSaid && !/is not a kit/i.test(fin.sellercloudSaid)) problems.push(`Couldn't read ${o.final}'s kit parts from Sellercloud (${fin.sellercloudSaid}). Try again in a minute.`);
        const fc = fin.components;
        if (fc.length && !(fc.length === 1 && fc[0].sku.toLowerCase() === src.toLowerCase()))
          problems.push(`${o.final} is already a kit of ${fc.map((c) => `${c.sku} × ${c.perKit}`).join(", ")}, not of ${src}.`);
        st = finalKitStep(fc, src, p, p, "piece");
      }
    }
    if (st) { st.action = isDone ? "skip" : actionFor(st); fks.push({ ...st, sku: o.final, outKey: o.key, ...(isDone ? { alreadyAssembled: true } : {}) }); }
    if (!isDone && o.qty > assembleMax(env)) problems.push(`Part ${i + 1}: at most ${assembleMax(env)} kit${assembleMax(env) === 1 ? "" : "s"} per press for now.`);
    if (!isDone) need += o.qty * p;
    groups.push({ kits: o.qty, perKit: p, sku: o.final, toBin: o.toBin, itemId: o.itemId, key: o.key });
    asms.push({ step: "assemble", sku: o.final, qty: o.qty, toBin: o.toBin, itemId: o.itemId, outKey: o.key, part: i + 1, from: src,
      fromBin, perKitRecipe: p, perKitSize: p, perKitActual: p, uses: o.qty * p, groups: [{ kits: o.qty, perKit: p }], action: isDone ? "skip" : "assemble",
      ...(isDone ? { alreadyAssembled: true } : {}),
      summary: isDone ? `${o.qty} × ${o.final}: already assembled, skipped.` : `${o.qty} × ${o.final} at ${p} ${src} each (as is), into bin ${o.toBin}.` });
  }
  if (binQty != null && binQty > 0 && need > binQty)
    problems.push(`Bin ${fromBin} has ${binQty} of ${src}, but the parts still to assemble need ${need} (${groups.filter((g) => !finished.has(g.key)).map((g) => `${g.kits} × ${g.perKit}`).join(" + ")}). Lower a part's qty or check the bin.`);
  const left = binQty != null && need <= binQty ? binQty - need : null;
  if (asms.length && left) Object.assign(asms[0], { leftover: left, leftoverStays: true });
  const steps = [];
  for (const st of base.steps) {
    if (st.step === "final kit") steps.push(...fks);
    else if (st.step === "assemble") steps.push(...asms);
    else steps.push(st);
  }
  return { ...base, split: true, produced: total, requested: total, short: 0, warnings: [], uses: need,
    final: { sku: outs[0].final, name: base.final?.name ?? null },
    outputs: outs.map((o, i) => ({ itemId: o.itemId, final: o.final, qty: o.qty, toBin: o.toBin, fba: o.fba, main: o.main, piecesPerKit: groups[i].perKit, step: asms[i].summary,
      ...(finished.has(o.key) ? { alreadyAssembled: true } : {}) })),
    alreadyAssembled: outs.filter((o) => finished.has(o.key)).map((o) => o.itemId), toAssemble: outs.filter((o) => !finished.has(o.key)).reduce((t, o) => t + o.qty, 0),
    splitGroups: groups, steps, problems, ok: problems.length === 0, features: SPLIT_FEATURES };
}
// A split run of an As is mix (Dec 23, Shragy: "whatever you may be right please fix"; the Dubai kit: 1 each of 4
// products per box, 1,000 FBA + 3,609 Warehouse). Every part is a kit of per × each source, taken straight from the
// From bin; no 0.1 break-down, no weight check, pieces left stay in the bin (as a one-card As is mix). The bin must
// hold enough of every source for all parts still to assemble (no capping). Parts already assembled are skipped and
// don't count against the bin. Once the run has started, the saved parts (groups record) decide what is assembled.
// READ-ONLY, like splitPlan.
async function splitMixAsIsPlan(env, body, outs) {
  needCompany(env);
  const skus = listParam(body.sources), fromBin = String(body.fromBin || "").trim();
  if (new Set(skus.map((x) => x.toLowerCase())).size !== skus.length) throw new HttpError(400, "A SKU is listed twice in sources.");
  const total = outs.reduce((t, o) => t + o.qty, 0);
  const itemId = String(body.itemId || "").trim();
  const finished = RUN_KV ? await finishedParts(body, outs) : new Set();
  let saved = null;
  if (RUN_KV && itemId) { const g = await readRec("groups", itemId); if (Array.isArray(g) && g.length && g[0].key && Array.isArray(g[0].parts)) saved = g; }
  const problems = [], sources = [];
  if (!fromBin) problems.push("Pick the From bin.");
  for (const sku of skus) {
    const src = await kitDefinition(env, sku);
    if (!src.exists) { problems.push(`No product with SKU ${sku} in Sellercloud.`); sources.push({ sku, exists: false, binQty: null }); continue; }
    let binQty = null;
    if (fromBin) binQty = ((await productBins(env, sku)).bins.find((x) => x.bin.toLowerCase() === fromBin.toLowerCase()) || {}).qty || 0;
    sources.push({ sku, name: src.name, exists: true, binQty });
  }
  const recipeText = (list) => list.map((w) => `${w.perKit} ${w.sku}`).join(" + ");
  const fks = [], asms = [], groups = [], need = {};
  for (let i = 0; i < outs.length; i++) {
    const o = outs[i], isDone = finished.has(o.key);
    const sg = saved ? saved.find((g) => g.key === o.key) : null;
    const per = sg ? sg.perKit : asIsPer({ asIsPer: o.asIsPer ?? body.asIsPer });
    if (per == null) problems.push(`Part ${i + 1} (${o.final}): pieces per kit must be a whole number, 1 or more.`);
    const p = per ?? 1;
    const want = sg ? sg.parts : skus.map((sku) => ({ sku, perKit: p }));
    let st;
    if (isDone) st = { step: "final kit", state: "ready", current: [], want: { parts: want } };
    else {
      let fin = null;
      try { fin = await kitDefinition(env, o.final, { final: true }); }
      catch (e) { if (e.busy) throw e; problems.push(e.message || String(e)); fin = null; }
      if (fin && !fin.exists) { problems.push(`${o.final} isn't a product in Sellercloud. Create it there first.`); fin = null; }
      if (!fin) st = { step: "final kit", state: "different", current: [], want: null };
      else {
        if (fin.sellercloudSaid && !/is not a kit/i.test(fin.sellercloudSaid)) problems.push(`Couldn't read ${o.final}'s kit parts from Sellercloud (${fin.sellercloudSaid}). Try again in a minute.`);
        const fc = fin.components || [];
        const sameSet = fc.length === want.length && want.every((w) => fc.some((c) => c.sku.toLowerCase() === w.sku.toLowerCase()));
        const fState = sameSet ? (want.every((w) => fc.find((c) => c.sku.toLowerCase() === w.sku.toLowerCase()).perKit === w.perKit) ? "ready" : "to change")
          : fc.length ? "to swap" : "to set";
        const moves = fState === "to change" || fState === "to swap";
        st = { step: "final kit", state: fState, current: fc, want: { parts: want }, size: p,
          recipeFrom: moves ? fc.map((c) => ({ sku: c.sku, perKit: c.perKit })) : null, recipeTo: moves ? want : null,
          summary: fState === "ready" ? `${o.final}: kit recipe already ${recipeText(want)} per kit.` : fState === "to change" ? `Set ${o.final}'s kit recipe ${recipeText(fc)} → ${recipeText(want)} per kit.`
            : fState === "to swap" ? `Swap ${o.final}'s kit recipe ${recipeText(fc)} → ${recipeText(want)} per kit.` : `Set ${o.final}'s kit recipe to ${recipeText(want)} per kit.` };
      }
    }
    st.action = isDone ? "skip" : actionFor(st);
    fks.push({ ...st, sku: o.final, outKey: o.key, ...(isDone ? { alreadyAssembled: true } : {}) });
    if (!isDone && o.qty > assembleMax(env)) problems.push(`Part ${i + 1}: at most ${assembleMax(env)} kit${assembleMax(env) === 1 ? "" : "s"} per press for now.`);
    if (!isDone) for (const w of want) need[w.sku.toLowerCase()] = (need[w.sku.toLowerCase()] || 0) + o.qty * w.perKit;
    groups.push({ kits: o.qty, perKit: p, sku: o.final, toBin: o.toBin, itemId: o.itemId, key: o.key, parts: want });
    asms.push({ step: "assemble", sku: o.final, qty: o.qty, toBin: o.toBin, itemId: o.itemId, outKey: o.key, part: i + 1, fromBin: fromBin || null,
      perKitRecipe: p, perKitSize: p, perKitActual: p, parts: want.map((w) => ({ sku: w.sku, perKit: w.perKit, units: o.qty * w.perKit })),
      groups: [{ kits: o.qty, perKit: p }], action: isDone ? "skip" : "assemble", ...(isDone ? { alreadyAssembled: true } : {}),
      summary: isDone ? `${o.qty} × ${o.final}: already assembled, skipped.` : `${o.qty} × ${o.final} at ${recipeText(want)} each (as is), into bin ${o.toBin}.` });
  }
  // Before the first press the bin must hold every source for every part still to do; after that the run's own
  // assembly records decide (the bin has changed by then).
  const shortOf = [];
  if (!saved) for (const src of sources) {
    const n = need[src.sku.toLowerCase()] || 0;
    if (src.binQty != null && n > src.binQty) shortOf.push(`${src.binQty} of ${src.sku} (needs ${n})`);
  }
  if (shortOf.length) problems.push(`Bin ${fromBin} doesn't have enough for the parts still to assemble: it has ${shortOf.join(", ")}. Lower a part's qty or check the bin.`);
  const leftover = !saved ? sources.filter((src) => src.binQty != null && src.binQty > (need[src.sku.toLowerCase()] || 0))
    .map((src) => ({ sku: src.sku, qty: src.binQty - (need[src.sku.toLowerCase()] || 0) })) : [];
  if (asms.length && leftover.length) Object.assign(asms[asms.length - 1], { leftoverStays: true, leftoverParts: leftover });
  const toDo = outs.filter((o) => !finished.has(o.key));
  return { mode: "as is", asIs: true, mix: true, split: true, needFinalSize: false, needSourceSize: false,
    source: { sku: skus[0], name: sources[0]?.name || skus[0] }, sources, final: { sku: outs[0].final, name: null },
    recipe: groups[0]?.parts || [], unknownTypes: [], perFinal: groups[0]?.perKit ?? 1, perSize: groups[0]?.perKit ?? 1, piecesPerKit: groups[0]?.perKit ?? 1,
    fromBin: fromBin || null, binQty: sources[0]?.binQty ?? null, produced: total, requested: total, short: 0, warnings: [],
    uses: Object.values(need).reduce((t, n) => t + n, 0), leftInBin: leftover,
    outputs: outs.map((o, i) => ({ itemId: o.itemId, final: o.final, qty: o.qty, toBin: o.toBin, fba: o.fba, main: o.main, piecesPerKit: groups[i].perKit, step: asms[i].summary,
      ...(finished.has(o.key) ? { alreadyAssembled: true } : {}) })),
    alreadyAssembled: outs.filter((o) => finished.has(o.key)).map((o) => o.itemId), toAssemble: toDo.reduce((t, o) => t + o.qty, 0),
    splitGroups: groups, steps: [...fks, ...asms], problems, ok: problems.length === 0, assemblyOn: assembleOn(env), maxQty: assembleMax(env), features: SPLIT_FEATURES };
}
// Produce for a split As is mix: one assembly per part (its final, its qty, its To bin, its recipe checked), each with
// its own once-only record (main card #oN). The parts are saved on the first press; a later press after a stop
// assembles only the parts that aren't assembled yet. Pieces left stay in the From bin. Nothing is broken down.
async function splitMixAsIsProduce(env, body, outs) {
  const skus = listParam(body.sources);
  for (const sku of skus) if (await durable.match(lockKey("zeroed", sku)))
    return { done: false, status: "failed", message: `${sku} was emptied for its kit setup and not put back yet. Press Run on the setup again first.` };
  for (const k of [...new Set([...skus, ...outs.map((o) => o.final)].map((x) => String(x || "").trim()).filter(Boolean))])
    if (await durable.match(lockKey("swapsk", k)))
      return { done: false, status: "failed", message: `${k} was taken out of its bins to set its recipe and isn't back yet. Press Assemble again first.` };
  const itemId = String(body.itemId || "").trim();
  if (!itemId) throw new HttpError(400, "itemId (the monday item) is needed so a production only runs once.");
  const fromBin = await realBin(env, binName(body.fromBin), "From");
  const plan = await splitMixAsIsPlan(env, { ...splitBody(body, outs), fromBin }, outs);
  const notReady = plan.steps.filter((s) => ["create", "set", "stop"].includes(s.action));
  if (notReady.length) {
    const ch = notReady.find((s) => s.step === "final kit" && (s.state === "to change" || s.state === "to swap"));
    throw new HttpError(409, ch ? `${ch.sku}'s kit recipe isn't this run's numbers yet (${ch.summary}), so nothing was assembled. Run the setup again first; it changes the recipe.`
      : "Set up the final kits first.");
  }
  let groups = await readRec("groups", itemId);
  const savedOk = Array.isArray(groups) && groups.length && groups[0].key && Array.isArray(groups[0].parts);
  if (groups && !savedOk) return { done: false, status: "single run", message: "This production already started as another kind of run, so it can't run as a split As is mix. Check Sellercloud, then clear it first." };
  if (savedOk && (groups.length !== outs.length || groups.some((g, i) => g.key !== outs[i].key || g.sku.toLowerCase() !== outs[i].final.toLowerCase() || g.kits !== outs[i].qty)))
    return { done: false, status: "split changed", message: "This split run started with other parts. Check Sellercloud, then clear it from the main card first." };
  let started = !!savedOk;
  if (savedOk) for (const g of groups) {
    const c = await confirmAsm(env, g.key);
    if (c.state === "pending") return { done: false, continue: true, status: "assemble not confirmed", message: c.message, groups };
    if (c.state === "bad") return { done: false, status: "partly changed", message: c.message, groups };
  }
  if (!started) {
    if (!plan.ok) throw new HttpError(409, plan.problems.join(" "));
    groups = plan.splitGroups;
    await putRec("groups", itemId, groups);
  }
  const skipDone = await finishedParts(body, outs);
  const asms = [], indNotes = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (await durable.match(doneKey(g.key))) continue; // this part is done
    if (skipDone.has(g.key)) continue; // assembled before (the Hub shows that card as assembled)
    const gTo = await realBin(env, binName(g.toBin), "To");
    const ind = await ensureIndependent(env, g.sku, `monday item ${g.key}`);
    if (!ind.ok) return { done: false, status: ind.critical ? "kit not put back" : "kit not independent",
      message: `Part ${i + 1} of ${groups.length} (${g.kits} × ${g.sku}): ${ind.error}`, groups };
    if (ind.changed) indNotes.push(ind.changed);
    const asm = await assembleKit(env, { sku: g.sku, qty: g.kits, itemId: g.key, fromBin, toBin: gTo,
      expectParts: g.parts.map((pt) => ({ sku: pt.sku, perKit: pt.perKit })) });
    asms.push({ kits: g.kits, perKit: g.perKit, ...asm });
    if (!asm.done) return { done: false, continue: !!asm.continue, status: asm.status,
      message: `Part ${i + 1} of ${groups.length} (${g.kits} × ${g.sku}): ${asm.message}`, assemble: asm, groups };
    if (i < groups.length - 1)
      return { done: false, continue: true, status: "assembling",
        message: `${ind.changed ? ind.changed + " " : ""}Assembled ${g.kits} × ${g.sku} into bin ${gTo}. Carrying on with ${groups[i + 1].kits} × ${groups[i + 1].sku}.`, assemble: asm, groups };
  }
  const rt = (list) => list.map((pt) => `${pt.perKit} ${pt.sku}`).join(" + ");
  const restored = await restoreAll(env, groups.map((g) => g.sku), `monday item ${itemId}`);
  return { done: true, status: "assembled",
    message: `Assembled ${groups.map((g) => `${g.kits} × ${g.sku} (${rt(g.parts)} each) into bin ${g.toBin}`).join(", ")} in Skustack, as is from bin ${fromBin}. Pieces left stay in bin ${fromBin}.` +
      (indNotes.length ? " " + indNotes.join(" ") : "") + restored,
    assembles: asms, groups, parts: groups[0]?.parts || null,
    outputs: groups.map((g) => ({ itemId: g.itemId, final: g.sku, qty: g.kits, toBin: g.toBin, perKit: g.perKit, state: "assembled" })) };
}
// The run's body with its outputs in their checked form, for the job and the produce step.
function splitBody(body, outs) {
  const total = outs.reduce((t, o) => t + o.qty, 0);
  return { ...body, outputs: outs, produced: total, final: outs[0].final, toBin: outs[0].toBin };
}
// ---- Mix kits (Shragy, Nov 19): one final kit made from several source products. -------------------------------
// Same rules as a single kit, per product: each source breaks down into its own 0.1 product in the 0.1 bin; per kit
// for that 0.1 product = this run's units of it ÷ qty produced, rounded down; the final's recipe gets one line per
// 0.1 product, set to those real numbers before the run; ONE assembly (sent as the run total) into the To bin; each
// 0.1 product's leftover is removed afterwards with one adjustment naming the run. Only this run's 0.1 units count.
// Weight check before Run (his words: "if we use 10 pounds to create 400 1 pounders that is obviusly not making
// sense"): weight in = each source's bin qty × its weight (bulk by lb: 1 unit = 1 lb; others: the oz in the SKU or
// name), weight out = the final's size × qty produced; more than maxDiffPct (default 10) apart blocks, no override.
// A source whose type isn't clear blocks until the Hub sends it (types), picked by the person assembling.
// Mix mode only when `sources` holds 2 or more SKUs; single kits are untouched.
function listParam(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  const t = String(v ?? "").trim();
  if (!t) return [];
  if (t.startsWith("[")) { try { return listParam(JSON.parse(t)); } catch { /* fall through */ } }
  return t.split(",").map((x) => x.trim()).filter(Boolean);
}
// types: {"SKU": "lb"|"oz"|"10oz"} or "SKU1:lb,SKU2:oz" (split at each entry's last colon). Keys compared lower-case.
function typesParam(v) {
  let obj = {};
  if (v && typeof v === "object" && !Array.isArray(v)) obj = v;
  else {
    const t = String(v ?? "").trim();
    if (t.startsWith("{")) { try { obj = JSON.parse(t) || {}; } catch { obj = {}; } }
    else for (const e of t.split(",")) { const i = e.lastIndexOf(":"); if (i > 0) obj[e.slice(0, i).trim()] = e.slice(i + 1).trim(); }
  }
  const out = {};
  for (const [k, val] of Object.entries(obj)) if (k && val != null && String(val).trim()) out[k.toLowerCase()] = String(val).trim();
  return out;
}
const isMix = (q) => listParam(q?.sources).length >= 2;
// Dec 31 (Shragy, 60 count card: "take everything and assemble it to a warhouse listing that will have everyhting and
// then take that one and make a kit devided by qty produced" / "it has to be broken down to the smallest possible" /
// "yes build it but that is only fro 60 count and 45 count"). The Hub sends combine=1 only for 45 and 60 count cards.
// Break down (weighed to 0.1, packs to single pieces, the rest whole), combine everything into ONE of the final
// (the warehouse listing), then divide that one into qty produced of the FBA SKU. Every other mix runs as before.
const isCombine = (q) => isMix(q) && !isAsIs(q) && /^(1|yes|true)$/i.test(String(q?.combine ?? "").trim());
// Combine runs only: a product with no type picked. null = weighed the usual way (already a kit of its 0.1 product,
// bulk / by the pound, or a whole size of 8 oz or more in its name); "pack" = a kit of other products (broken into
// them); else "piece" (used whole, like a bag of chips).
function combineDefault(sku, src) {
  const comps = src.components || [];
  if (comps.length === 1 && (isBridgeName(comps[0].sku) || isBridgeName(comps[0].name))) return null;
  if (comps.length) return "pack";
  const k = sourceKind(sku, src.name);
  if (k.type === "lb") return null;
  if (k.type === "oz" && k.ozPer >= 8) return null;
  return "piece";
}
// What one unit of a source weighs: { type: "lb"|"oz"|"unknown", from, unitsPer (0.1 units in one), ozPer, size }.
// Dec 31: "Assorted 0.6oz 50pk" is 50 pieces of 0.6oz = 30oz. True when the size times a pack count in the name is the kit's own total.
// The pack count in a name ("20.3oz 12ct" -> 12, "50pk" -> 50), else 0.
const packCount = (text) => { const m = [...String(text || "").matchAll(/\b(\d{1,4})\s*-?\s*(?:pk|packs?|ct|count|pcs?|pieces)\b/gi)].map((x) => Number(x[1])); return m.length ? Math.max(...m) : 0; };
const packTotalAgrees = (text, unitsEach, perKit) => [...String(text || "").matchAll(/\b(\d{1,4})\s*-?\s*(?:pk|packs?|ct|count|pcs?|pieces)\b/gi)]
  .some((m) => Number(m[1]) > 1 && Math.abs(unitsEach * Number(m[1]) - perKit) < 0.001);
function sourceKind(sku, name, given) {
  const t = `${sku} ${name || ""}`;
  const named = sizeFromName(sku) || sizeFromName(name);
  if (given) {
    // Dec 30 (Shragy: "1 product here is piece"): used as whole units, never weighed or broken down.
    if (/^(piece|pieces|pc|pcs)$/i.test(given)) return { type: "piece", from: "picked", unitsPer: 1, ozPer: null, size: null };
    if (/^lbs?$/i.test(given)) return { type: "lb", from: "picked", unitsPer: 160, ozPer: 16, size: "1 lb" };
    if (/^oz$/i.test(given)) return named && named.whole
      ? { type: "oz", from: "picked", unitsPer: named.units, ozPer: named.oz, size: named.text }
      : { type: "oz", from: "picked", unitsPer: null, ozPer: null, size: null, needSize: true };
    const z = sizeTyped(given);
    if (z && z.whole) return { type: "oz", from: "picked", unitsPer: z.units, ozPer: z.oz, size: z.text };
  }
  if (isByPound(t)) return { type: "lb", from: "name", unitsPer: 160, ozPer: 16, size: "1 lb" };
  const bulk = /\bbulk\b/i.test(t), lbWord = /(^|[^\d.\s])\s*\blbs?\b/i.test(t) && !named;
  if (!named && (bulk || lbWord)) return { type: "lb", from: "name", unitsPer: 160, ozPer: 16, size: "1 lb" };
  if (named && !bulk) return named.whole
    ? { type: "oz", from: "name", unitsPer: named.units, ozPer: named.oz, size: named.text }
    : { type: "unknown", from: null, unitsPer: null, ozPer: null, size: named.text };
  return { type: "unknown", from: null, unitsPer: null, ozPer: null, size: named ? named.text : null };
}
// The 0.1 product of one source: its own kit part first, then a name match, else a new one to create.
async function mixBridge(env, sourceSku, source) {
  const br = await bridgeFor(env, sourceSku);
  const kitBridge = br.bridgeInKit.length === 1 && source.components.length === 1 ? br.bridgeInKit[0] : null;
  if (kitBridge) return { bridge: { sku: kitBridge.sku, name: kitBridge.name }, state: "found (source's kit part)", kitBridge, br };
  const matches = br.bridgeCandidates.filter((c) => bridgeMatch(br.searchedFor, c));
  if (matches.length === 1) return { bridge: matches[0], state: "found (name match)", kitBridge: null, br };
  if (matches.length > 1) return { bridge: null, state: "unsure: more than one match", problem: `More than one 0.1 product could be ${sourceSku}'s: ${matches.map((m) => m.sku).join(", ")}.`, br };
  const newSku = newBridgeSku(br.searchedFor || sourceSku);
  if (!newSku) return { bridge: null, state: "unsure", problem: `Couldn't make a 0.1 SKU from ${source.name || sourceSku}.`, br };
  if (await findProduct(env, newSku)) {
    const t = await takenBridge(env, sourceSku, br.searchedFor || sourceSku, newSku);
    return t.bridge ? { bridge: t.bridge, state: t.state, kitBridge: null, br } : { bridge: null, state: t.state, problem: t.problem, br };
  }
  return { bridge: { sku: newSku, name: newSku, isNew: true }, state: "to create", kitBridge: null, br };
}
const mixKey = (itemId, x) => `${itemId}|${String(x).toLowerCase()}`;
async function readRec(kind, id) {
  const h = await durable.match(lockKey(kind, id)).catch(() => null);
  if (!h) return null;
  try { return JSON.parse(await h.text()); } catch { return null; }
}
const putRec = (kind, id, val) => durable.put(lockKey(kind, id), new Response(JSON.stringify(val), { headers: { "cache-control": "max-age=2592000" } }));
// A started mix run: its saved parts (per-kit numbers) and each source's break-down record.
async function withMixRun(q) {
  const itemId = String(q?.itemId || "").trim();
  if (!itemId || !RUN_KV) return q;
  const run = await readRec("mixrun", itemId);
  if (!run) {
    // Dec 31: a 45/60 count run cleared before Clear kept its records. The pack break-downs' own records are still
    // there (Clear never deleted them), so the next plan carries on from them instead of breaking anything again.
    if (!isCombine(q)) return q;
    const pack = {}, dis = {};
    for (const sku of listParam(q.sources)) {
      const p = await readRec("disrec", mixKey(itemId, "pack:" + sku)); if (p) pack[sku.toLowerCase()] = p;
      const d = await readRec("disrec", mixKey(itemId, sku)); if (d) dis[sku.toLowerCase()] = d;
    }
    if (!Object.keys(pack).length && !Object.keys(dis).length) return q;
    return { ...q, mixPack: pack, mixDis: dis, mixRecover: true };
  }
  const dis = {};
  for (const s of run.sources || []) { const d = await readRec("disrec", mixKey(itemId, s.sku)); if (d) dis[s.sku.toLowerCase()] = d; }
  if (!run.combine) return { ...q, mixRun: run, mixDis: dis };
  // Combine runs: each pack's break-down, whether the warehouse listing was put together, and the divide.
  const pack = {};
  for (const p of run.packs || []) { const d = await readRec("disrec", mixKey(itemId, "pack:" + p.sku)); if (d) pack[p.sku.toLowerCase()] = d; }
  const innerDone = {};
  for (const p of run.inner || []) { const d = await readRec("disrec", mixKey(itemId, "inner:" + p.sku)); if (d) innerDone[p.sku.toLowerCase()] = d; }
  const asm = await durable.match(doneKey(itemId)).catch(() => null);
  let asmRec = null; try { asmRec = asm ? JSON.parse(await asm.text()) : null; } catch { asmRec = null; }
  return { ...q, mixRun: run, mixDis: dis, mixPack: pack, mixInner: innerDone, mixAsm: !!(asmRec && asmRec.confirmed !== false && !asmRec.recipeUsed),
    mixDiv: { kit: !!(await readRec("divkit", itemId)), done: !!(await readRec("disrec", mixKey(itemId, "divide"))) } };
}

// As is for a multi-product kit (Shragy, Dec 7: "Yes, build it", one of each product per kit). The final is a kit of
// per × each source itself: no 0.1 products, no break-down, no weight check, no leftover removed. Kits = qty
// produced, capped at what the From bin holds of the scarcest source (a warning says so); pieces left stay in the
// bin. Once a run has started, its saved kits and parts are used (the bin changes after the assembly).
async function mixAsIsPlan(env, q, skus, finalSku, fromBin, produced) {
  const run = q.mixRun?.asIs ? q.mixRun : null;
  const per = run ? run.per : asIsPer(q) ?? 1;
  const problems = [], steps = [], warnings = [], sources = [];
  if (!run && asIsPer(q) == null) problems.push("Pieces per kit must be a whole number, 1 or more.");
  if (!fromBin) problems.push("Pick the From bin.");
  const final = await kitDefinition(env, finalSku, { final: true });
  if (!final.exists) problems.push(`${finalSku} isn't a product in Sellercloud. Create it there first.`);
  else if (final.sellercloudSaid && !/is not a kit/i.test(final.sellercloudSaid)) problems.push(`Couldn't read ${finalSku}'s kit parts from Sellercloud (${final.sellercloudSaid}). Try again in a minute.`);
  for (const sku of skus) {
    const src = await kitDefinition(env, sku);
    if (!src.exists) { problems.push(`No product with SKU ${sku} in Sellercloud.`); sources.push({ sku, exists: false, binQty: null }); continue; }
    let binQty = null;
    if (fromBin) binQty = ((await productBins(env, sku)).bins.find((x) => x.bin.toLowerCase() === fromBin.toLowerCase()) || {}).qty || 0;
    if (!run && fromBin && !(binQty > 0)) problems.push(`Bin ${fromBin} has no ${sku}.`);
    sources.push({ sku, name: src.name, exists: true, binQty });
  }
  let kits = run ? run.produced : null;
  if (!run && fromBin && sources.every((x) => x.binQty != null)) {
    const fit = Math.min(...sources.map((x) => Math.floor(x.binQty / per)));
    kits = Math.min(produced, fit);
    if (fit === 0) problems.push(`Bin ${fromBin} doesn't have enough for one kit of ${skus.map((x) => `${per} ${x}`).join(" + ")} (it has ${sources.map((x) => `${x.binQty} ${x.sku}`).join(", ")}).`);
    else if (kits < produced) {
      const low = sources.filter((x) => Math.floor(x.binQty / per) === fit).map((x) => `${x.binQty} of ${x.sku}`).join(" and ");
      warnings.push(`Bin ${fromBin} has only ${low}, enough for ${kits} kits, so ${kits} kits are assembled, not ${produced}.`);
    }
  }
  const short = kits != null && kits < produced ? produced - kits : 0;
  const want = skus.map((sku) => ({ sku, perKit: per }));
  const fc = final.components || [];
  const sameSet = fc.length === want.length && want.every((w) => fc.some((c) => c.sku.toLowerCase() === w.sku.toLowerCase()));
  const fState = sameSet ? (want.every((w) => fc.find((c) => c.sku.toLowerCase() === w.sku.toLowerCase()).perKit === w.perKit) ? "ready" : "to change")
    : fc.length ? "to swap" : "to set";
  const recipeText = (list) => list.map((w) => `${w.perKit} ${w.sku}`).join(" + ");
  const moves = fState === "to change" || fState === "to swap";
  steps.push({ step: "final kit", sku: finalSku, state: fState, current: fc, want: { parts: want }, size: per,
    recipeFrom: moves ? fc.map((c) => ({ sku: c.sku, perKit: c.perKit })) : null, recipeTo: moves ? want : null,
    summary: fState === "ready" ? `Kit recipe already ${recipeText(want)} per kit.` : fState === "to change" ? `Set kit recipe ${recipeText(fc)} → ${recipeText(want)} per kit.`
      : fState === "to swap" ? `Swap kit recipe ${recipeText(fc)} → ${recipeText(want)} per kit.`
      : fState === "to set" ? `Set the kit recipe to ${recipeText(want)} per kit.` : null });
  const parts = want.map((w) => {
    const src = sources.find((x) => x.sku.toLowerCase() === w.sku.toLowerCase());
    const left = !run && kits != null && src?.binQty != null ? src.binQty - kits * per : null;
    return { sku: w.sku, sources: [w.sku], units: kits != null ? kits * per : null, perKit: per, leftover: left };
  });
  const leftText = parts.filter((pt) => pt.leftover > 0).map((pt) => `${pt.leftover} ${pt.sku}`).join(", ");
  steps.push({ step: "assemble", sku: finalSku, qty: kits ?? produced, fromBin: fromBin || null, parts, leftoverStays: true,
    summary: kits != null ? `${kits} kits × (${recipeText(want)}) each (as is), one assembly from bin ${fromBin}` + (leftText ? `; ${leftText} stay in the bin.` : ".") : null });
  if ((kits ?? produced) > assembleMax(env)) problems.push(`At most ${assembleMax(env)} kit${assembleMax(env) === 1 ? "" : "s"} per press for now.`);
  for (const st of steps) st.action = actionFor(st);
  return { mode: "as is", asIs: true, mix: true, needFinalSize: false, needSourceSize: false, source: { sku: skus[0], name: sources[0]?.name || skus[0] },
    sources, final: { sku: finalSku, name: final.name }, parts, recipe: want, unknownTypes: [], perFinal: per, perSize: per, piecesPerKit: per,
    fromBin: fromBin || null, binQty: sources[0]?.binQty ?? null, produced: kits ?? produced, requested: run ? run.requested ?? run.produced : produced, short, warnings,
    steps, problems, ok: problems.length === 0, assemblyOn: assembleOn(env), maxQty: assembleMax(env) };
}

// As is mix produce: ONE assembly of the final from the From bin (its recipe must be per × each source), the kit
// switched to Independent first as for any as is run. Same once-only assembly record as every kit.
async function mixAsIsProduce(env, body, itemId, fromBin, toBin) {
  let run = await readRec("mixrun", itemId);
  if (run && !run.asIs) return { done: false, status: "numbers off", message: "This card has a started mix run that wasn't As is. Clear it first, then press Run again." };
  const plan = await mixPlan(env, run ? { ...body, fromBin, mixRun: run } : { ...body, fromBin });
  const notReady = plan.steps.filter((s) => ["create", "set", "stop"].includes(s.action));
  if (notReady.length) {
    const ch = notReady.find((s) => s.step === "final kit" && s.state === "to change");
    throw new HttpError(409, ch && notReady.length === 1
      ? `${plan.final.sku}'s kit recipe isn't this run's numbers yet (${ch.summary}), so nothing was assembled. Run the setup again first; it changes the recipe.`
      : "Set up the kit first.");
  }
  const asmState = await confirmAsm(env, itemId);
  if (asmState.state === "pending") return { done: false, continue: true, status: "assemble not confirmed", message: asmState.message };
  if (asmState.state === "bad") return { done: false, status: "partly changed", message: asmState.message };
  const assembled = asmState.state === "confirmed";
  if (!run) {
    if (assembled) return { done: false, status: "no run record", message: `${plan.final.sku} was assembled for this item, but there's no record of the As is run. Check Sellercloud, then clear and run again.` };
    if (!plan.ok) throw new HttpError(409, plan.problems.join(" "));
    run = { asIs: true, per: plan.perFinal, produced: plan.produced, requested: plan.requested, final: plan.final.sku, at: Date.now(),
      sources: [], parts: plan.recipe.map((w) => ({ sku: w.sku, perKit: w.perKit, units: w.perKit * plan.produced, leftover: 0, sources: [w.sku] })) };
    await putRec("mixrun", itemId, run);
  }
  let indNote = null;
  if (!assembled) {
    const ind = await ensureIndependent(env, plan.final.sku, `monday item ${itemId}`);
    if (!ind.ok) return { done: false, status: ind.critical ? "kit not put back" : "kit not independent", message: ind.error };
    indNote = ind.changed || null;
    const asm = await assembleKit(env, { sku: plan.final.sku, qty: run.produced, itemId, fromBin, toBin,
      expectParts: run.parts.map((pt) => ({ sku: pt.sku, perKit: pt.perKit })) });
    if (!asm.done) return { done: false, continue: !!asm.continue, status: asm.status, message: asm.message, assemble: asm };
  }
  const recipe = run.parts.map((pt) => `${pt.perKit} ${pt.sku}`).join(" + ");
  const restored = await restoreAll(env, [plan.final.sku], `monday item ${itemId}`);
  return { done: true, status: "assembled", parts: run.parts,
    message: `${indNote ? indNote + " " : ""}Assembled ${run.produced} × ${plan.final.sku} from bin ${fromBin} to bin ${toBin}: ${recipe} per kit (as is). Pieces left stay in bin ${fromBin}.${restored}` };
}

async function mixPlan(env, q) {
  needCompany(env);
  const skus = listParam(q.sources), finalSku = String(q.final || "").trim(), fromBin = String(q.fromBin || "").trim();
  const produced = Number(q.produced), types = typesParam(q.types);
  if (skus.length < 2) throw new HttpError(400, "sources needs 2 or more SKUs for a mix.");
  if (new Set(skus.map((x) => x.toLowerCase())).size !== skus.length) throw new HttpError(400, "A SKU is listed twice in sources.");
  if (!finalSku) throw new HttpError(400, "final (the final listing's SKU) is needed.");
  if (skus.some((x) => x.toLowerCase() === finalSku.toLowerCase())) throw new HttpError(400, "The final listing can't also be a source.");
  if (!Number.isInteger(produced) || produced < 1) throw new HttpError(400, "produced must be a whole number, 1 or more.");
  if (isAsIs(q)) return mixAsIsPlan(env, q, skus, finalSku, fromBin, produced);
  const maxPct = Math.max(1, Number(q.maxDiffPct) || Number(env.PRODUCE_MAX_DIFF_PCT || 10) || 10);
  const run = q.mixRun || null, dis = q.mixDis || {};
  const combine = isCombine(q), fba = String(q.divideInto || "").trim(), packDis = q.mixPack || {}, defaulted = new Set();
  // Carrying on after a cleared run (no run record, break-down records found): what the done packs put in the bin is
  // taken off each product's live bin count, so nothing is counted twice; weighed products already broken down are
  // read from their 0.1 product in the bin.
  const recovering = combine && !run && !!q.mixRecover;
  const fromPacks = new Map();
  if (recovering) for (const [pk, pd] of Object.entries(packDis)) for (const c of pd.parts || []) {
    const k = c.sku.toLowerCase(), e = fromPacks.get(k) || { units: 0, from: [] };
    e.units += (pd.qty || 0) * (c.perKit || 0); e.from.push(pd.sku || pk); fromPacks.set(k, e);
  }
  const packOut = (sku) => fromPacks.get(sku.toLowerCase())?.units || 0;
  // A box that comes out of a pack (Shragy, Dec 31: displays "needs to be disassembled and then those boxes need to be
  // disassembled") is broken down too, level by level, down to single pieces. keepWhole: boxes the card keeps whole.
  const keepWhole = new Set(listParam(q.keepWhole).map((x) => x.toLowerCase()));
  const recovered = { packs: [], weighed: [], pieces: [] };
  // A piece product stays in the From bin, so with one in the mix the weighed products break down into the From bin
  // too and the one assembly runs from there (an assembly takes all its parts from one bin).
  const isPiece = (sku) => /^(piece|pieces|pc|pcs)$/i.test(types[sku.toLowerCase()] || "");
  const isPack = (sku) => combine && /^packs?$/i.test(types[sku.toLowerCase()] || "");
  const hasPiece = skus.some(isPiece);
  // A combine run always breaks down and combines inside the From bin.
  const bBin = run?.bridgeBin || ((combine || hasPiece) && fromBin ? fromBin : bridgeBinName(env));
  // Combine runs (often 40-60 products): every product's kit and bins are read up front, a few at a time.
  const pre = new Map();
  if (combine) await pool(skus, 4, async (sku) => {
    const def = await kitDefinition(env, sku);
    pre.set(sku.toLowerCase(), { def, bins: def.exists && fromBin ? await productBins(env, sku) : null });
  });
  const defOf = async (sku) => pre.get(sku.toLowerCase())?.def || kitDefinition(env, sku);
  const binsOf = async (sku) => pre.get(sku.toLowerCase())?.bins || productBins(env, sku);
  const savedPer = new Map((run?.parts || []).map((p) => [p.sku.toLowerCase(), p]));
  const problems = [], steps = [], sources = [], unknownTypes = [];
  if (!fromBin) problems.push("Pick the From bin.");

  const final = await kitDefinition(env, finalSku, { final: true });
  if (!final.exists) problems.push(`${finalSku} isn't a product in Sellercloud. Create it there first.`);
  else if (final.sellercloudSaid && !/is not a kit/i.test(final.sellercloudSaid)) problems.push(`Couldn't read ${finalSku}'s kit parts from Sellercloud (${final.sellercloudSaid}). Try again in a minute.`);
  const finalSize = sizeTyped(q.finalSize) || sizeFromName(finalSku) || sizeFromName(final.name);
  const allPiece = skus.every(isPiece);
  let fbaDef = null;
  if (combine) {
    if (!fba) problems.push("Pick the FBA final SKU to divide into.");
    else if (fba.toLowerCase() === finalSku.toLowerCase() || skus.some((x) => x.toLowerCase() === fba.toLowerCase()))
      problems.push(`${fba} can't be the warehouse listing or one of the products.`);
    else {
      try { fbaDef = await kitDefinition(env, fba, { final: true }); } catch (e) { if (e.busy) throw e; problems.push(e.message || String(e)); }
      if (fbaDef && !fbaDef.exists) problems.push(`${fba} isn't a product in Sellercloud.`);
    }
  }
  if (!combine && !finalSize && !allPiece) problems.push(`Size not clear for ${finalSku}. Enter the size${hasPiece ? " (only what the weighed products add per kit)" : ""}.`);

  for (const sku of skus) {
    const src = await defOf(sku);
    if (!src.exists) { problems.push(`No product with SKU ${sku} in Sellercloud.`); sources.push({ sku, exists: false, type: isPiece(sku) ? "piece" : "unknown" }); continue; }
    if (src.sellercloudSaid && !/is not a kit/i.test(src.sellercloudSaid)) problems.push(`Couldn't read ${sku}'s kit parts from Sellercloud (${src.sellercloudSaid}). Try again in a minute.`);
    if (combine && !types[sku.toLowerCase()]) { const dt = combineDefault(sku, src); if (dt) { types[sku.toLowerCase()] = dt; defaulted.add(sku.toLowerCase()); } }
    if (isPack(sku)) {
      // Combine only: a pack (a kit of other products, like Nutri Grain 8ct of 8 single bars) is broken into its
      // products inside the From bin, and those single pieces go into the warehouse listing.
      const comps = src.components || [];
      if (!comps.length) problems.push(`${sku} isn't a kit in Sellercloud, so it can't be broken into single pieces. Pick piece, lb or oz for it.`);
      else if (comps.some((c) => isBridgeName(c.sku) || isBridgeName(c.name))) problems.push(`${sku} is a kit of its 0.1 product. Pick lb or oz to weigh it instead.`);
      const pd = packDis[sku.toLowerCase()], rq = run?.packs?.find((x) => x.sku.toLowerCase() === sku.toLowerCase());
      let binQty = pd ? pd.qty : rq ? rq.qty : null, live = null;
      if (binQty == null && fromBin) { live = ((await binsOf(sku)).bins.find((x) => x.bin.toLowerCase() === fromBin.toLowerCase()) || {}).qty || 0; binQty = Math.max(0, live - packOut(sku)); }
      if (fromBin && !pd && !rq && !(binQty > 0) && !(recovering && live > 0)) problems.push(`Bin ${fromBin} has no ${sku}.`);
      if (recovering && !pd && live != null && live < packOut(sku)) problems.push(`Bin ${fromBin} shows ${live} ${sku}, fewer than the ${packOut(sku)} the packs already broken down put in. Check Sellercloud.`);
      // A pack already broken down keeps the parts it was broken into (its own record).
      const pparts = pd?.parts?.length ? pd.parts.map((c) => ({ sku: c.sku, name: comps.find((x) => x.sku.toLowerCase() === c.sku.toLowerCase())?.name || null, perKit: c.perKit })) : comps;
      const parts = pparts.map((c) => ({ sku: c.sku, name: c.name, perKit: c.perKit, units: binQty != null ? binQty * c.perKit : null }));
      if (recovering && pd) recovered.packs.push({ sku, qty: pd.qty, parts: parts.map((c) => ({ sku: c.sku, units: c.units })) });
      sources.push({ sku, name: src.name, exists: true, type: "pack", typeFrom: defaulted.has(sku.toLowerCase()) ? "default" : "picked", size: null, unitsPer: null,
        bridge: null, bridgeState: "not needed (pack)", binQty, units: binQty, weightOz: null, brokenDown: !!pd, pack: true, components: parts });
      steps.push({ step: "break pack", sku, qty: binQty, from: sku, into: fromBin || null, parts, done: !!pd,
        summary: binQty > 0 && parts.length ? `${pd ? "Broke" : "Break"} down ${binQty} ${sku} in bin ${fromBin} into ${parts.map((c) => `${c.units} ${c.sku}`).join(" + ")}.` : null });
      continue;
    }
    if (isPiece(sku)) {
      // Piece: goes into the kit as itself, whole units from the From bin. No 0.1 product, no break-down, not weighed.
      const sp = combine ? null : savedPer.get(sku.toLowerCase());
      const pq = combine ? run?.pieceQty?.[sku.toLowerCase()] : null;
      let binQty = null;
      if (sp) binQty = sp.units;
      else if (pq != null) binQty = pq;
      else if (fromBin) binQty = ((await binsOf(sku)).bins.find((x) => x.bin.toLowerCase() === fromBin.toLowerCase()) || {}).qty || 0;
      if (recovering && pq == null && packOut(sku) > 0 && binQty != null) {
        // Loose pieces only: what the done packs put in comes in through those packs.
        if (binQty < packOut(sku)) problems.push(`Bin ${fromBin} shows ${binQty} ${sku}, fewer than the ${packOut(sku)} the packs already broken down put in. Check Sellercloud.`);
        recovered.pieces.push({ sku, inBin: binQty, fromPacks: packOut(sku), loose: Math.max(0, binQty - packOut(sku)) });
        binQty = Math.max(0, binQty - packOut(sku));
      } else if (fromBin && !sp && pq == null && !(binQty > 0)) problems.push(`Bin ${fromBin} has no ${sku}.`);
      sources.push({ sku, name: src.name, exists: true, type: "piece", typeFrom: defaulted.has(sku.toLowerCase()) ? "default" : "picked", size: null, unitsPer: 1, bridge: null,
        bridgeState: "not needed (piece)", binQty, units: binQty, weightOz: null, brokenDown: false, piece: true });
      continue;
    }
    const b = await mixBridge(env, sku, src);
    if (b.problem) problems.push(b.problem);
    const kind = sourceKind(sku, src.name, types[sku.toLowerCase()]);
    // An existing kit of its 0.1 product says how many units one holds; a type picked or read from the name must agree.
    let unitsPer = kind.unitsPer, type = kind.type;
    if (b.kitBridge) {
      if (unitsPer != null && unitsPer !== b.kitBridge.perKit && !(combine && packTotalAgrees(`${sku} ${src.name || ""}`, unitsPer, b.kitBridge.perKit)))
        problems.push(`${sku} is a kit of ${b.kitBridge.perKit} × ${b.kitBridge.sku} in Sellercloud (${b.kitBridge.perKit / 10} oz), but its ${kind.from === "picked" ? "picked type" : "name"} says ${kind.size} (${unitsPer} units). Check which is right.`);
      unitsPer = b.kitBridge.perKit;
      if (type === "unknown") type = "kit";
    } else if (src.components.length) problems.push(`${sku} is already a kit of ${src.components.map((c) => `${c.sku} × ${c.perKit}`).join(", ")}, not of a 0.1 product.`);
    if (type === "unknown" || unitsPer == null) {
      unknownTypes.push(sku);
      problems.push(kind.needSize ? `Size not clear for ${sku}. Enter its size in oz.` : `Type not clear for ${sku}: pick bulk by lb or oz.`);
    }
    // This run's units: its saved break-down once it has run, else what's in the From bin now.
    let d = dis[sku.toLowerCase()];
    let binQty = null;
    if (fromBin) binQty = ((await binsOf(sku)).bins.find((x) => x.bin.toLowerCase() === fromBin.toLowerCase()) || {}).qty || 0;
    if (recovering && !d && binQty != null) binQty = Math.max(0, binQty - packOut(sku));
    if (recovering && !d && !(binQty > 0) && b.bridge && unitsPer > 0) {
      // Broken down by the cleared run (its record went with the clear): its 0.1 units are in the bin now. Read
      // them there; a 0.1 product two products share is counted once.
      const claimed = recovered.weighed.filter((x) => x.bridge.toLowerCase() === b.bridge.sku.toLowerCase()).reduce((t, x) => t + x.units, 0);
      const inBin = Math.max(0, (await binQtyOf(env, b.bridge.sku, bBin)) - claimed);
      if (inBin > 0) {
        d = { qty: round3(inBin / unitsPer), units: inBin, bridge: b.bridge.sku, recovered: true };
        recovered.weighed.push({ sku, bridge: b.bridge.sku, units: inBin, qty: d.qty, bin: bBin });
      }
    }
    if (fromBin && !d && !(binQty > 0)) problems.push(`Bin ${fromBin} has no ${sku}.`);
    const qty = d ? d.qty : binQty;
    const units = d ? d.units : qty != null && unitsPer != null ? qty * unitsPer : null;
    sources.push({ sku, name: src.name, exists: true, type, typeFrom: b.kitBridge && kind.type === "unknown" ? "kit" : kind.from, size: kind.size,
      unitsPer, bridge: b.bridge, bridgeState: b.state, binQty: qty, units, weightOz: units != null ? round3(units / 10) : null, brokenDown: !!d, ...(d?.recovered ? { recovered: true } : {}) });

    steps.push({ step: "0.1 product", sku, state: b.state, bridgeSku: b.bridge?.sku ?? null, name: b.bridge?.name ?? null,
      summary: b.bridge ? (b.state === "to create" ? `Create ${b.bridge.sku}.` : `${sku}'s 0.1 product is ${b.bridge.sku}.`) : null });
    const kitToSet = !b.kitBridge && !src.components.length;
    let stock = null;
    if (kitToSet && !d) {
      stock = await sourceStock(env, sku);
      if (stock.problem) problems.push(stock.problem);
      else { const [take] = sourceStockSteps(env, sku, stock); if (take) steps.push(take); }
    }
    steps.push({ step: "source kit", sku, state: b.kitBridge ? "ready" : src.components.length ? "different" : "to set", current: src.components,
      want: unitsPer != null && b.bridge ? { sku: b.bridge.sku, perKit: unitsPer } : null,
      summary: b.kitBridge ? `${sku} is a kit of ${b.kitBridge.perKit} × ${b.kitBridge.sku}.` : unitsPer != null && b.bridge ? `Set ${sku} as a kit of ${unitsPer} × ${b.bridge.sku}.` : null });
    if (stock && !stock.problem) { const [, back] = sourceStockSteps(env, sku, stock); if (back) steps.push(back); }
    steps.push(d
      ? { step: "disassemble", sku, qty: d.qty, from: sku, unitsOut: d.units, into: bBin, done: true, summary: d.recovered ? `Already broken down: ${d.units} units of ${d.bridge} in bin ${bBin}.` : `Broke down ${d.qty} ${sku} into ${d.units} units of ${d.bridge} in bin ${bBin}.` }
      : { step: "disassemble", sku, qty: binQty, from: sku, unitsOut: units, into: bBin,
          summary: binQty > 0 && units != null && b.bridge ? `Break down ${binQty} ${sku} from bin ${fromBin} into ${units} units of ${b.bridge.sku} in bin ${bBin}.` : null });
  }

  // Weight check: in = this run's weighed sources (piece products left out), out = final size × qty produced.
  const weighed = sources.filter((x) => !x.piece && !x.pack);
  const known = weighed.every((x) => x.weightOz != null) && sources.every((x) => !x.piece || x.units != null);
  const inOz = known && weighed.length ? round3(weighed.reduce((t, x) => t + x.weightOz, 0)) : null;
  const outOz = finalSize && weighed.length ? round3(finalSize.oz * produced) : null;
  const diffPct = inOz != null && outOz ? Math.round(Math.abs(inOz - outOz) / outOz * 1000) / 10 : null;
  const weight = { inOz, outOz, inLb: inOz != null ? round3(inOz / 16) : null, outLb: outOz != null ? round3(outOz / 16) : null, diffPct, maxPct, ok: (diffPct != null && diffPct <= maxPct) || (known && !weighed.length) };
  if (!combine && diffPct != null && diffPct > maxPct)
    problems.push(`The weight doesn't add up: ${weight.inLb} lb goes in (${weighed.map((x) => `${x.sku} ${round3(x.weightOz / 16)} lb`).join(", ")}), but ${produced} × ${finalSize.text} is ${weight.outLb} lb, ${diffPct}% off.${hasPiece ? " Piece products aren't weighed, so the size is only what the weighed products add per kit." : ""} More than ${maxPct}% off blocks. Check the qty produced and the bins.`);

  // One recipe line per 0.1 product (two sources with the same 0.1 product share a line).
  const byBridge = new Map();
  for (const x of sources) if (x.bridge && x.units != null) {
    const k = x.bridge.sku.toLowerCase();
    const e = byBridge.get(k) || { sku: x.bridge.sku, units: 0, sources: [] };
    e.units += x.units; e.sources.push(x.sku); byBridge.set(k, e);
  }
  const innerPacks = [], notKitBoxes = [];
  const parts = combine ? [] : [...byBridge.values()].map((e) => {
    const sp = savedPer.get(e.sku.toLowerCase());
    const perKit = sp ? sp.perKit : Math.floor(e.units / produced);
    const leftover = sp ? sp.leftover : e.units - perKit * produced;
    return { sku: e.sku, sources: e.sources, units: sp ? sp.units : e.units, perKit, leftover };
  });
  // Piece products: one recipe line each, per kit = bin qty ÷ qty produced rounded down; what's left stays in the bin.
  if (!combine) for (const x of sources) if (x.piece && x.units != null) {
    const sp = savedPer.get(x.sku.toLowerCase());
    const perKit = sp ? sp.perKit : Math.floor(x.units / produced);
    parts.push({ sku: x.sku, sources: [x.sku], units: sp ? sp.units : x.units, perKit, leftover: sp ? sp.leftover : x.units - perKit * produced, piece: true });
  }
  if (combine) {
    // The warehouse listing is ONE kit of everything: every 0.1 product, piece and pack piece at its whole count.
    const pm = new Map();
    const add = (sku, units, from, piece) => {
      const k = sku.toLowerCase(), e = pm.get(k) || { sku, units: 0, sources: [], piece };
      e.units += units; if (!e.sources.includes(from)) e.sources.push(from); pm.set(k, e);
    };
    const kitCache = new Map();
    const kitOf = async (sku) => { const k = sku.toLowerCase(); if (!kitCache.has(k)) kitCache.set(k, await defOf(sku).catch(() => null)); return kitCache.get(k); };
    const notKit = new Set(), bagSet = new Set(), bagSteps = [];
    // Dec 31 (Shragy: the Airheads bags from the displays, "Break them down too"): a bag that comes out of a pack follows
    // the same default as a card product. Weighed (bulk, or 8 oz or more): its 0.1 product, the bag set up as a kit of it
    // (stock out and back as usual), broken down in the From bin like a box, its 0.1 units into the listing.
    const weighedBag = async (sku, units, from, level, def) => {
      const k = sku.toLowerCase(), b = await mixBridge(env, sku, def), kind = sourceKind(sku, def.name);
      let unitsPer = kind.unitsPer;
      if (b.kitBridge) {
        if (unitsPer != null && unitsPer !== b.kitBridge.perKit && !packTotalAgrees(`${sku} ${def.name || ""}`, unitsPer, b.kitBridge.perKit))
          problems.push(`${sku} (out of ${from}) is a kit of ${b.kitBridge.perKit} × ${b.kitBridge.sku} in Sellercloud (${b.kitBridge.perKit / 10} oz), but its name says ${kind.size} (${unitsPer} units). Check which is right.`);
        unitsPer = b.kitBridge.perKit;
      }
      if (b.problem || !b.bridge || !(unitsPer > 0)) {
        problems.push(`${units.toLocaleString("en-US")} ${sku} come out of ${from} and are weighed, but ${b.problem || "its size isn't clear from its name"} Keep them whole, or fix it in Sellercloud.`);
        add(sku, units, from, true); return;
      }
      innerPacks.push({ sku, units, from, level, rebreak: true, weighed: true, bridge: b.bridge.sku, parts: [{ sku: b.bridge.sku, perKit: unitsPer, units: units * unitsPer }] });
      add(b.bridge.sku, units * unitsPer, sku, false);
      if (bagSet.has(k)) return;
      bagSet.add(k);
      bagSteps.push({ step: "0.1 product", sku, state: b.state, bridgeSku: b.bridge.sku, name: b.bridge.name ?? null,
        summary: b.state === "to create" ? `Create ${b.bridge.sku}.` : `${sku}'s 0.1 product is ${b.bridge.sku}.` });
      let stock = null;
      if (!b.kitBridge) {
        stock = await sourceStock(env, sku);
        if (stock.problem) problems.push(stock.problem);
        else { const [take] = sourceStockSteps(env, sku, stock); if (take) bagSteps.push(take); }
      }
      bagSteps.push({ step: "source kit", sku, state: b.kitBridge ? "ready" : "to set", current: def.components || [], want: { sku: b.bridge.sku, perKit: unitsPer },
        summary: b.kitBridge ? `${sku} is a kit of ${b.kitBridge.perKit} × ${b.kitBridge.sku}.` : `Set ${sku} as a kit of ${unitsPer} × ${b.bridge.sku}.` });
      if (stock && !stock.problem) { const [, back] = sourceStockSteps(env, sku, stock); if (back) bagSteps.push(back); }
    };
    // One unit of a pack's part: a box (a kit of other products) is broken down too, then its parts, up to 4 levels.
    const expand = async (sku, units, from, level) => {
      const k = sku.toLowerCase(), def = await kitOf(sku), comps = (def?.exists && def.components) || [];
      // A weighed bag (no piece count in its name) goes to 0.1 like the card's own bags. A "12ct" box that isn't a kit is a box of pieces, not a bag.
      if (def?.exists && !keepWhole.has(k) && combineDefault(sku, def) === null && (comps.length || packCount(`${sku} ${def.name || ""}`) <= 1)) return weighedBag(sku, units, from, level, def);
      const box = comps.length > 0 && !comps.some((c) => isBridgeName(c.sku) || isBridgeName(c.name));
      if (box && level <= 4) {
        const brk = !keepWhole.has(k);
        innerPacks.push({ sku, units, from, level, rebreak: brk, parts: comps.map((c) => ({ sku: c.sku, perKit: c.perKit, units: units * c.perKit })) });
        if (brk) { for (const c of comps) await expand(c.sku, units * c.perKit, sku, level + 1); return; }
      } else if (!comps.length && !keepWhole.has(k) && !notKit.has(k) && packCount(`${sku} ${def?.name || ""}`) > 1) {
        notKit.add(k); notKitBoxes.push({ sku, units, from, count: packCount(`${sku} ${def?.name || ""}`) });
        problems.push(`${units.toLocaleString("en-US")} ${sku} come out of ${from}, and the name says it's a box of ${packCount(`${sku} ${def?.name || ""}`)}, but it isn't a kit in Sellercloud, so it can't be broken into single pieces. Set it up as a kit in Sellercloud, or keep it whole.`);
      }
      add(sku, units, from, true);
    };
    for (const x of sources) {
      if (x.bridge && x.units != null) add(x.bridge.sku, x.units, x.sku, false);
      else if (x.piece && x.units != null) add(x.sku, x.units, x.sku, true);
      else if (x.pack && x.units != null) for (const c of x.components) if (c.units > 0) await expand(c.sku, c.units, x.sku, 1);
    }
    // Card packs broken down again where they came out of another pack (only when the card asks for it).
    const innerMap = new Map();
    for (const ip of innerPacks) if (ip.rebreak) {
      const e = innerMap.get(ip.sku.toLowerCase()) || { ...ip, units: 0, from: [] };
      e.units += ip.units; if (!e.from.includes(ip.from)) e.from.push(ip.from); e.level = Math.max(e.level, ip.level); innerMap.set(ip.sku.toLowerCase(), e);
    }
    // Shown right after the card's own packs, where the run does them (before the weighed products).
    let at = steps.reduce((i, st, n) => (st.step === "break pack" ? n + 1 : i), -1);
    if (at < 0) at = steps.findIndex((st) => st.step === "disassemble" || st.step === "final kit"); if (at < 0) at = steps.length;
    for (const st of bagSteps) steps.splice(at++, 0, st);
    for (const e of [...innerMap.values()].sort((a, b) => a.level - b.level)) steps.splice(at++, 0, { step: "break pack", inner: true, sku: e.sku, qty: e.units, from: e.from.join(", "), into: fromBin || null,
      parts: e.parts.map((c) => ({ sku: c.sku, perKit: c.perKit, units: e.units * c.perKit })), done: !!(run && q.mixInner?.[e.sku.toLowerCase()]), ...(e.weighed ? { weighed: true } : {}),
      summary: `${q.mixInner?.[e.sku.toLowerCase()] ? "Broke" : "Break"} down the ${e.units.toLocaleString("en-US")} ${e.sku} that come out of ${e.from.join(", ")} into ${e.parts.map((c) => `${(e.units * c.perKit).toLocaleString("en-US")} ${c.sku}`).join(" + ")}.` });
    for (const e of pm.values()) {
      const sp = savedPer.get(e.sku.toLowerCase()), units = sp ? sp.units : e.units;
      parts.push({ sku: e.sku, sources: e.sources, units, perKit: units, leftover: 0, ...(e.piece ? { piece: true } : {}) });
    }
  } else for (const pt of parts) if (!(pt.perKit >= 1)) problems.push(`${pt.units} ${pt.piece ? "" : "units of "}${pt.sku} aren't enough for ${produced} kits.`);
  const allParts = known && weighed.every((x) => x.bridge) && sources.every((x) => !x.pack || x.units != null) && parts.length > 0;

  // The final's recipe: one line per 0.1 product at this run's real per kit.
  const fc = final.components || [];
  const want = allParts ? parts.map((pt) => ({ sku: pt.sku, perKit: pt.perKit })) : null;
  const sameSet = want && fc.length === want.length && want.every((w) => fc.some((c) => c.sku.toLowerCase() === w.sku.toLowerCase()));
  const fState = combine && q.mixAsm ? "ready" : !want ? (fc.length ? "different" : "to set") : sameSet
    ? (want.every((w) => fc.find((c) => c.sku.toLowerCase() === w.sku.toLowerCase()).perKit === w.perKit) ? "ready" : "to change")
    : fc.length ? "to swap" : "to set";
  const recipeText = (list) => list.map((w) => `${w.perKit} ${w.sku}`).join(" + ");
  const moves = fState === "to change" || fState === "to swap";
  steps.push({ step: "final kit", sku: finalSku, state: fState, current: fc, want: want ? { parts: want } : null, size: finalSize,
    recipeFrom: moves ? fc.map((c) => ({ sku: c.sku, perKit: c.perKit })) : null, recipeTo: moves ? want : null,
    summary: combine && q.mixAsm ? `${finalSku} was put together with everything.` : !want ? null : fState === "ready" ? `Kit recipe already ${recipeText(want)} per kit.`
      : fState === "to change" ? `Set kit recipe ${recipeText(fc)} → ${recipeText(want)} per kit.`
      : fState === "to swap" ? `Swap kit recipe ${recipeText(fc)} → ${recipeText(want)} per kit.`
      : fState === "to set" ? `Set the kit recipe to ${recipeText(want)} per kit.` : null });
  if (combine) {
    const toBin = String(q.toBin || "").trim();
    const total = parts.reduce((t, pt) => t + (pt.units || 0), 0);
    steps.push({ step: "assemble", sku: finalSku, qty: 1, fromBin: bBin, toBin: bBin, parts: allParts ? parts : null, done: !!q.mixAsm,
      summary: allParts ? `Put everything together into 1 × ${finalSku} in bin ${bBin}: all ${total.toLocaleString("en-US")} units of the ${parts.length} parts, nothing left over.` : null });
    const div = q.mixDiv || {};
    steps.push({ step: "divide kit", sku: finalSku, state: div.kit ? "ready" : "to swap", done: !!div.kit,
      recipeFrom: allParts ? want : null, recipeTo: fba ? [{ sku: fba, perKit: produced }] : null,
      summary: fba ? `${div.kit ? "Changed" : "Change"} ${finalSku}'s recipe to ${produced} × ${fba} (the 1 ${finalSku} is taken out of its bin and put back).` : null });
    steps.push({ step: "divide", sku: finalSku, qty: 1, into: fba || null, unitsOut: produced, toBin: toBin || null, done: !!div.done,
      summary: fba ? `${div.done ? "Broke" : "Break"} down the 1 ${finalSku} into ${produced} × ${fba}${toBin ? ` in bin ${toBin}` : ""}.` : null });
  } else steps.push({ step: "assemble", sku: finalSku, qty: produced, fromBin: bBin, parts: allParts ? parts : null,
    summary: allParts ? `${produced} kits × (${recipeText(parts)}), one assembly from bin ${bBin}.` : null });
  if (!combine) for (const pt of parts) if (pt.leftover > 0 && !pt.piece)
    steps.push({ step: "empty leftover", sku: pt.sku, bin: bBin, qty: pt.leftover,
      summary: `Remove this run's ${pt.leftover} leftover ${pt.sku} from bin ${bBin} after assembling (adjustment, reason names the run); other stock in the bin stays.` });

  if (!combine && produced > assembleMax(env)) problems.push(`At most ${assembleMax(env)} kit${assembleMax(env) === 1 ? "" : "s"} per press for now.`);
  for (const st of steps) st.action = actionFor(st);
  return { mode: "mix", source: null, sources, final: { sku: finalSku, name: final.name, size: finalSize }, parts, recipe: want,
    weight, unknownTypes, perFinal: null, fromBin: fromBin || null, bridgeBin: bBin, hasPiece, produced, steps, problems,
    ok: problems.length === 0 && unknownTypes.length === 0, assemblyOn: assembleOn(env), maxQty: assembleMax(env),
    ...(combine ? { innerPacks, notKitBoxes, ...(recovering ? { recovered } : {}) } : {}),
    ...(combine ? { combine: true, fba: fbaDef?.exists ? { sku: fba, name: fbaDef.name, isKit: !!fbaDef.isKit } : fba ? { sku: fba, name: null, isKit: false } : null, boxes: produced } : {}) };
}

// Several kit lines in one Kits import (the final's recipe). { jobId } or { error }.
async function sendKitRows(env, rows, overwrite) {
  const res = await scPost(env, "/Catalog/Imports/Kits", {
    Format: 1, FileContents: b64(kitCsv(rows)), FileExtension: ".csv", Metadata: { OverwriteExistingKits: !!overwrite },
  });
  const jobId = importJobId(res);
  if (!jobId) return { jobId: null };
  await sleep(2000);
  const j = await kitJob(env, jobId).catch(() => ({}));
  if (j.error) return { jobId, error: `Sellercloud said: ${String(j.error).slice(0, 300)}` };
  return { jobId };
}

// Setup for a mix: one write per call, in order: each 0.1 product, each source kit (emptied and put back if it has
// stock), then the final's recipe. Same records and waits as a single kit.
async function mixSetupStep(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Sellercloud writes are switched off. They turn on once ASSEMBLE_ENABLED is set to yes.");
  const state = {};
  const tag = `monday item ${String(body.itemId || "").slice(0, 40) || "?"}`;
  const reply = (r) => ({ ...r, state: mergeState(body.state, state) });
  const skus = listParam(body.sources);
  // A source emptied for its kit: finish that first.
  for (const sku of skus) {
    const cz = await continueZeroed(env, sku, body, state, reply, tag, async () => {
      const plan = await mixPlan(env, body);
      return plan.steps.find((x) => x.step === "source kit" && x.sku.toLowerCase() === sku.toLowerCase())?.want || null;
    });
    if (cz) return cz;
  }
  let plan = await mixPlan(env, body);
  // Bags that come out of packs (combine runs): one emptied for its kit is finished first too.
  for (const ip of plan.innerPacks || []) if (ip.weighed && !skus.some((x) => x.toLowerCase() === ip.sku.toLowerCase())) {
    const cz = await continueZeroed(env, ip.sku, body, state, reply, tag, async () => {
      const p2 = await mixPlan(env, body);
      return p2.steps.find((x) => x.step === "source kit" && x.sku.toLowerCase() === ip.sku.toLowerCase())?.want || null;
    });
    if (cz) return cz;
  }
  const blocking = plan.problems.filter((p) => !/^Bin .* has no |^Pick the From bin|aren't enough for|^At most \d+ kit/.test(p));
  if (blocking.length) return reply({ saved: false, error: blocking.join(" "), plan });
  if (plan.unknownTypes.length) return reply({ saved: false, error: `Pick bulk by lb or oz for ${plan.unknownTypes.join(", ")} first.`, plan });
  const kitOf = (x) => x.step === "final kit" ? plan.final.sku : x.sku;
  // Kits already sent: wait for them to show.
  for (const x of plan.steps.filter((y) => (y.step === "source kit" || y.step === "final kit") && y.action === "set")) {
    const kit = kitOf(x);
    const job = await recGet("kitjob", kit, body);
    if (!job) continue;
    const j = job.jobId ? await kitJob(env, job.jobId).catch(() => ({})) : {};
    if (j.error) { await recDel("kitjob", kit, state); return reply({ saved: false, error: `Setting ${kit}: Sellercloud said: ${String(j.error).slice(0, 300)}`, plan }); }
    if (Date.now() - (job.at || 0) < KIT_WAIT_MS) return reply({ saved: false, continue: true, message: `Waiting for Sellercloud to show ${kit}'s kit.`, plan });
    if (x.step === "final kit" && x.state === "to change" && job.overwrite && !job.retried && x.want) {
      const rows = x.want.parts.map((w) => ({ kit, part: w.sku, perKit: w.perKit }));
      const sent2 = await sendKitRows(env, rows, false);
      if (sent2.error) { await recDel("kitjob", kit, state); return reply({ saved: false, error: `Changing ${kit}'s recipe: ${sent2.error}`, plan }); }
      await recSet("kitjob", kit, { jobId: sent2.jobId, at: Date.now(), parts: x.want.parts, overwrite: false, retried: true }, state);
      return reply({ saved: false, continue: true, message: `Sellercloud hadn't shown ${kit}'s new recipe yet, so I sent it once more. Waiting for it to show.`, plan });
    }
    if (x.step === "final kit" && x.state === "to swap" && job.swap && x.want) {
      const sw = await swapFinish(env, kit, x.want.parts.map((w) => ({ sku: w.sku, perKit: w.perKit })), job, state, tag);
      if (sw) return reply({ ...sw, plan });
    }
    await recDel("kitjob", kit, state);
    const logs = await jobLogs(env, job.jobId);
    if (x.step === "final kit" && x.state === "to swap")
      return reply({ saved: false, error: `Sellercloud shows ${kit}'s recipe as ${swapText(x.current || [])}, not ${x.want ? swapText(x.want.parts) : "the new recipe"} per kit, after the swap. Nothing was broken down or assembled.${j.said ? ` Import job ${job.jobId}: ${j.said.slice(0, 200)}.` : ""}${logText(logs)} Check its Kit tab, then press Assemble again.`, jobLog: logs, plan });
    if (x.step === "final kit" && x.state === "to change")
      return reply({ saved: false, error: `Sellercloud still doesn't show ${kit}'s new recipe after sending it twice. Nothing was broken down or assembled.${j.said ? ` Import job ${job.jobId}: ${j.said.slice(0, 200)}.` : ""}${logText(logs)} You can change it in its Kit tab, then press Run again.`, jobLog: logs, plan });
    return reply({ saved: false, pending: true, message: `Sellercloud hadn't shown ${kit}'s kit after 2 minutes.${j.said ? ` Import job ${job.jobId}: ${j.said.slice(0, 200)}.` : ""}${logText(logs)} Check its Kit tab in a minute, then press Run again.`, jobLog: logs, plan });
  }
  for (const x of plan.steps.filter((y) => (y.step === "source kit" || y.step === "final kit") && y.action === "skip"))
    if (await recGet("kitjob", kitOf(x), body)) await recDel("kitjob", kitOf(x), state);
  const todo = plan.steps.filter((x) => ["create", "set"].includes(x.action));
  if (!todo.length) return reply({ saved: true, unchanged: true, message: "Everything is set up in Sellercloud.", plan });

  // 1. A missing 0.1 product.
  const b = plan.steps.find((x) => x.step === "0.1 product" && x.action === "create");
  if (b) {
    const type = (await kitDefinition(env, b.sku)).productType || null;
    if (!type) return reply({ saved: false, error: `Couldn't tell ${b.sku}'s product type, so I didn't create its 0.1 product.`, plan });
    if (!(await findProduct(env, b.bridgeSku))) {
      if (await isLocked("creating", b.bridgeSku)) return reply({ saved: false, continue: true, message: `Waiting for Sellercloud to show ${b.bridgeSku}.`, plan });
      await lock("creating", b.bridgeSku, 120);
      await scPost(env, "/Products", { CompanyId: warehouseCompanyId(env) || 317, ProductSKU: b.bridgeSku, ProductName: b.bridgeSku, ProductTypeName: type });
    }
    return reply({ saved: false, continue: true, message: `Created ${b.bridgeSku}.`, plan });
  }
  // 2. A source kit (emptied first when it has stock; Sellercloud won't make a stocked product a kit).
  const sk = plan.steps.find((x) => x.step === "source kit" && x.action === "set");
  if (sk) {
    if (!sk.want || !Number.isInteger(sk.want.perKit) || sk.want.perKit < 1) return reply({ saved: false, error: `Couldn't tell what ${sk.sku}'s kit should be.`, plan });
    const r = { kit: sk.sku, part: sk.want.sku, perKit: sk.want.perKit };
    const emptyStep = plan.steps.find((x) => x.step === "empty source" && x.sku === sk.sku);
    if (emptyStep) return reply({ ...(await emptySourceForKit(env, r, emptyStep, state, tag)), plan });
    { const z = await emptyFinalForKit(env, r.kit, body, state, reply, plan, tag); if (z) return z; } // FBA, FBA Interim, WFS to 0
    const sent = await sendKit(env, r, false);
    if (sent.error) return reply({ saved: false, error: `Setting ${r.kit}: ${sent.error}`, plan });
    await swapOutSent(r.kit, body, state); // Dec 21: stock taken out for this goes back once the kit shows
    await recSet("kitjob", r.kit, { jobId: sent.jobId, at: Date.now(), part: r.part, perKit: r.perKit }, state);
    return reply({ saved: false, continue: true, message: `Sent ${r.kit}'s kit to Sellercloud. Waiting for it to show.`, plan });
  }
  // 3. The final's recipe, one line per 0.1 product.
  const fk = plan.steps.find((x) => x.step === "final kit" && x.action === "set");
  if (fk) {
    if (!fk.want || fk.want.parts.some((w) => !Number.isInteger(w.perKit) || w.perKit < 1)) return reply({ saved: false, error: "A kit qty isn't a whole number.", plan });
    const kit = plan.final.sku, change = fk.state === "to change";
    if (fk.state === "to swap") {
      const z = await emptyFinalForKit(env, kit, body, state, reply, plan, tag, true); if (z) return z;
      const sentS = await sendKitRows(env, fk.want.parts.map((w) => ({ kit, part: w.sku, perKit: w.perKit })), true);
      if (sentS.error) return reply({ saved: false, error: `Swapping ${kit}'s recipe: ${sentS.error} Nothing was broken down or assembled.`, plan });
      await swapOutSent(kit, body, state);
      await recSet("kitjob", kit, { jobId: sentS.jobId, at: Date.now(), parts: fk.want.parts, overwrite: true, swap: true }, state);
      return reply({ saved: false, continue: true, message: `Sent ${kit}'s new recipe to Sellercloud (${fk.summary.replace(/^Swap kit recipe /, "").replace(/\.$/, "")}). Waiting for it to show.`, plan });
    }
    if (change) {
      const e = await editKitParts(env, kit, fk.want.parts.map((w) => ({ sku: w.sku, perKit: w.perKit })), "Recipe for this mix run");
      if (e.ok) return reply({ saved: false, continue: true, message: `Changed ${kit}'s recipe in Sellercloud (${fk.summary.replace(/^Set (the )?kit recipe (to )?/, "").replace(/\.$/, "")}).`, plan });
      if (e.error) return reply({ saved: false, critical: !!e.critical, error: `Changing ${kit}'s recipe: ${e.error} Nothing was broken down or assembled.`, plan });
    }
    if (!change) { const z = await emptyFinalForKit(env, kit, body, state, reply, plan, tag); if (z) return z; }
    const sent = await sendKitRows(env, fk.want.parts.map((w) => ({ kit, part: w.sku, perKit: w.perKit })), change);
    if (sent.error) return reply({ saved: false, error: `${change ? "Changing" : "Setting"} ${kit}'s recipe: ${sent.error}`, plan });
    await swapOutSent(kit, body, state); // Dec 21: stock taken out for this goes back once the recipe shows
    await recSet("kitjob", kit, { jobId: sent.jobId, at: Date.now(), parts: fk.want.parts, overwrite: change }, state);
    return reply({ saved: false, continue: true, message: `Sent ${kit}'s ${change ? "new " : ""}recipe to Sellercloud (${fk.summary.replace(/^Set (the )?kit recipe (to )?/, "").replace(/\.$/, "")}). Waiting for it to show.`, plan });
  }
  return reply({ saved: false, error: "Nothing left I can set up; check the plan.", plan });
}

// Produce for a mix: break down each source into the 0.1 bin (one record each), then ONE assembly of the final with
// the recipe's per-kit numbers (sent as run totals), then each 0.1 product's leftover removed. Records as single kits.
async function mixProduce(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Kit assembly is switched off. It turns on once ASSEMBLE_ENABLED is set to yes.");
  if (!RUN_KV) throw needKv();
  if (isCombine(body)) return combineProduce(env, body);
  const skus = listParam(body.sources);
  for (const sku of skus) if (await durable.match(lockKey("zeroed", sku)))
    return { done: false, status: "failed", message: `${sku} was emptied for its kit setup and not put back yet. Press Run on the setup again first.` };
  for (const k of [...new Set([body.final, body.source, ...listParam(body.sources), ...(Array.isArray(body.outputs) ? body.outputs.map((o) => o && o.final) : [])].map((x) => String(x || "").trim()).filter(Boolean))])
    if (await durable.match(lockKey("swapsk", k)))
      return { done: false, status: "failed", message: `${k} was taken out of its bins to set its recipe and isn't back yet. Press Assemble again first.` };
  const itemId = String(body.itemId || "").trim();
  if (!itemId) throw new HttpError(400, "itemId (the monday item) is needed so a production only runs once.");
  const fromBin = await realBin(env, binName(body.fromBin), "From"), toBin = await realBin(env, binName(body.toBin), "To");
  if (isAsIs(body)) return mixAsIsProduce(env, body, itemId, fromBin, toBin);
  const plan = await mixPlan(env, await withMixRun({ ...body, fromBin }));
  const bBin = await realBin(env, plan.bridgeBin, "0.1");
  const notReady = plan.steps.filter((s) => ["create", "set", "stop"].includes(s.action));
  if (notReady.length) {
    const ch = notReady.find((s) => s.step === "final kit" && s.state === "to change");
    throw new HttpError(409, ch && notReady.length === 1
      ? `${plan.final.sku}'s kit recipe isn't this run's numbers yet (${ch.summary}), so nothing was assembled. Run the setup again first; it changes the recipe.`
      : "Set up the 0.1 products and kits first.");
  }
  let run = await readRec("mixrun", itemId);
  const asmState = await confirmAsm(env, itemId);
  if (asmState.state === "pending") return { done: false, continue: true, status: "assemble not confirmed", message: asmState.message };
  if (asmState.state === "bad") return { done: false, status: "partly changed", message: asmState.message };
  const assembled = asmState.state === "confirmed";
  if (!run) {
    if (assembled) return { done: false, status: "no break-down record", message: `${plan.final.sku} was assembled for this item, but there's no record of the mix run. Check Sellercloud, then clear and run again.` };
    if (!plan.ok) throw new HttpError(409, [...plan.problems, ...(plan.unknownTypes.length ? [`Pick bulk by lb or oz for ${plan.unknownTypes.join(", ")}.`] : [])].join(" "));
    run = { produced: plan.produced, final: plan.final.sku, at: Date.now(), bridgeBin: plan.bridgeBin,
      sources: plan.sources.filter((x) => !x.piece).map((x) => ({ sku: x.sku, bridge: x.bridge.sku, qty: x.binQty, unitsPer: x.unitsPer, units: x.units })),
      parts: plan.parts.map((pt) => ({ sku: pt.sku, units: pt.units, perKit: pt.perKit, leftover: pt.leftover, sources: pt.sources, ...(pt.piece ? { piece: true } : {}) })) };
    await putRec("mixrun", itemId, run);
  }
  const breakdowns = [];
  if (!assembled) {
    // 1. Break down each source once, into the 0.1 bin. Each 0.1 product's bin qty is saved before its first break-down.
    for (const s of run.sources) {
      const dKey = mixKey(itemId, s.sku);
      const rec = await readRec("disrec", dKey);
      if (rec) {
        const srcNow = await binQtyOf(env, s.sku, fromBin);
        if (!(rec.srcBefore - srcNow >= rec.qty))
          return { done: false, continue: true, status: "waiting", message: `Sellercloud still shows ${srcNow} of ${s.sku} in bin ${fromBin} after the break-down of ${rec.qty}. Wait a minute, then press Run again.` };
        continue;
      }
      if (await isLocked("disassembled", dKey))
        return { done: false, status: "no break-down record", message: `${s.sku} was sent for break-down without a record of its 0.1 units, so I stopped. Check Sellercloud, then clear and run again.` };
      if (timeUp()) return { done: false, continue: true, status: "breaking down", message: `Broke down ${breakdowns.length} so far. Carrying on.`, breakdowns };
      const base = mixKey(itemId, "base:" + s.bridge);
      if (!(await readRec("brbase", base))) await putRec("brbase", base, { qty: await binQtyOf(env, s.bridge, bBin), at: Date.now() });
      const before = { src: await binQtyOf(env, s.sku, fromBin), br: await binQtyOf(env, s.bridge, bBin) };
      if (before.src < s.qty) return { done: false, status: "numbers off", message: `Bin ${fromBin} now has ${before.src} of ${s.sku}, not the ${s.qty} this run was planned with. Nothing more was broken down. Check Sellercloud, then clear and run again.` };
      await putRec("disrec", dKey, { qty: s.qty, units: s.qty * s.unitsPer, bridge: s.bridge, bin: bBin, fromBin, srcBefore: before.src, bridgeBefore: before.br, at: Date.now() });
      await lock("disassembled", dKey, 0);
      await lock("disassembled", itemId, 0); // the item-level flag the Hub reads (disassembleSent)
      let err = null;
      try {
        await soapCall(env, SOAP_DISASSEMBLE,
          `<KitParentProductID>${xmlEsc(s.sku)}</KitParentProductID>` +
          `<QtyToDisAssemble>${s.qty}</QtyToDisAssemble>` +
          `<DisAssembleIntoWarehouseID>${assembleWarehouse(env)}</DisAssembleIntoWarehouseID>` +
          `<DestinationBinName>${xmlEsc(bBin)}</DestinationBinName>` +
          `<OriginalBinName>${xmlEsc(fromBin)}</OriginalBinName>` +
          (await expiryXml(env, SOAP_DISASSEMBLE)));
      } catch (e) { err = e.message || String(e); }
      let after, moved = false, nothing = true;
      for (let i = 0; i < 16; i++) {
        after = { src: await binQtyOf(env, s.sku, fromBin), br: await binQtyOf(env, s.bridge, bBin) };
        moved = before.src - after.src === s.qty && after.br - before.br === s.qty * s.unitsPer;
        nothing = before.src === after.src && before.br === after.br;
        if (moved || (err && i >= 1) || timeUp()) break;
        await sleep(4000);
      }
      breakdowns.push({ sku: s.sku, qty: s.qty, units: s.qty * s.unitsPer, srcBefore: before.src, srcAfter: after.src, bridgeBefore: before.br, bridgeAfter: after.br, error: err });
      if (!moved) return { done: false, continue: !(nothing && err), status: nothing && err ? "disassemble failed" : "disassemble not confirmed",
        message: nothing && err ? `${s.sku} not broken down. ${err}` : `Sellercloud hasn't shown the break-down of ${s.sku} in bin ${bBin} yet. Wait a minute, then press Run again; it carries on from this run's records.`, breakdowns };
    }
    // 2. Wait for this run's units of each 0.1 product in the 0.1 bin (over what it held before), then ONE assembly.
    for (const pt of run.parts) {
      if (pt.piece) {
        // A piece product isn't broken down: the From bin (= this run's assembly bin) has to hold the run's pieces.
        const needP = pt.perKit * run.produced, have = await binQtyOf(env, pt.sku, bBin);
        if (have < needP) return { done: false, status: "numbers off", message: `Bin ${bBin} now has ${have} of ${pt.sku}, fewer than the ${needP} this run needs (${pt.perKit} per kit). Nothing was assembled. Check Sellercloud.`, breakdowns };
        continue;
      }
      const base = await readRec("brbase", mixKey(itemId, "base:" + pt.sku));
      if (!base) return { done: false, status: "no break-down record", message: `There's no record of what bin ${bBin} held of ${pt.sku} before this run, so I didn't assemble (it would mix in other stock). Check Sellercloud, then clear and run again.` };
      const need = pt.perKit * run.produced;
      let inBin = await binQtyOf(env, pt.sku, bBin);
      for (let j = 0; j < 15 && inBin - base.qty < need && !timeUp(); j++) { await sleep(3000); inBin = await binQtyOf(env, pt.sku, bBin); }
      if (inBin - base.qty < need)
        return { done: false, continue: true, status: "waiting for parts", message: `Waiting for Sellercloud to show this run's ${pt.sku} units in bin ${bBin} (shows ${Math.max(0, inBin - base.qty)} of ${need}).`, breakdowns };
    }
    const ind = await ensureIndependent(env, plan.final.sku, `monday item ${itemId}`);
    if (!ind.ok) return { done: false, status: ind.critical ? "kit not put back" : "kit not independent", message: ind.error, breakdowns };
    const asm = await assembleKit(env, { sku: plan.final.sku, qty: run.produced, itemId, fromBin: bBin, toBin,
      expectParts: run.parts.map((pt) => ({ sku: pt.sku, perKit: pt.perKit })) });
    if (!asm.done) return { done: false, continue: !!asm.continue, status: asm.status, message: (ind.changed ? ind.changed + " " : "") + asm.message, assemble: asm, breakdowns };
  }
  // 3. Each 0.1 product's leftover: only this run's, out of the 0.1 bin.
  const removed = [];
  for (const pt of run.parts) {
    if (!(pt.leftover > 0) || pt.piece) continue; // a piece product's extra stays in the bin
    const eKey = mixKey(itemId, pt.sku);
    if (await isLocked("emptied", eKey)) continue;
    if (!(pt.leftover < run.produced)) return { done: false, status: "leftover too big", message: `Assembled, but ${pt.leftover} units of ${pt.sku} are left, more than one per kit, so I didn't remove them. Check the counts.` };
    const base = await readRec("brbase", mixKey(itemId, "base:" + pt.sku));
    if (!base) return { done: false, status: "leftover not removed", message: `Assembled, but there's no record of what bin ${bBin} held of ${pt.sku} before this run, so I didn't remove its ${pt.leftover} leftover. Check Sellercloud.` };
    const expect = base.qty + pt.leftover;
    let before = await binQtyOf(env, pt.sku, bBin);
    for (let i = 0; i < 15 && before !== expect && !timeUp(); i++) { await sleep(4000); before = await binQtyOf(env, pt.sku, bBin); }
    if (before !== expect) return { done: false, continue: true, status: "leftover not found", message: `Assembled. Bin ${bBin} shows ${before} of ${pt.sku}, not the ${expect} expected (${base.qty} from before this run plus this run's ${pt.leftover} left over), so I didn't remove it yet. Wait a minute, then press Run again.`, removed };
    await lock("emptied", eKey, 0);
    await lock("emptied", itemId, 0); // the item-level flag the Hub reads (leftoverRemoved)
    let err = null;
    try {
      await soapCall(env, SOAP_ADJUST,
        `<ProductId>${xmlEsc(pt.sku)}</ProductId><BinName>${xmlEsc(bBin)}</BinName>` +
        `<WarehouseID>${assembleWarehouse(env)}</WarehouseID><Qty>${-pt.leftover}</Qty>` +
        `<reason>${xmlEsc(`Production leftover 0.1 after assembling ${run.produced} x ${plan.final.sku} (monday item ${itemId})`)}</reason>` +
        `<SerialsList></SerialsList>${await expiryXml(env, SOAP_ADJUST)}<LotNumber></LotNumber>`);
    } catch (e) { err = e.message || String(e); }
    let after = await binQtyOf(env, pt.sku, bBin);
    for (let i = 0; i < 15 && before - after !== pt.leftover && !err; i++) { await sleep(4000); after = await binQtyOf(env, pt.sku, bBin); }
    const ok = before - after === pt.leftover;
    removed.push({ sku: pt.sku, bin: bBin, qty: pt.leftover, binBefore: before, binAfter: after, ok, error: err });
    if (!ok) return { done: false, status: before === after ? "leftover not removed" : "leftover not confirmed",
      message: before === after ? `Assembled, but the ${pt.leftover} leftover ${pt.sku} weren't removed. ${err || ""}`.trim()
        : `Assembled, but bin ${bBin} went from ${before} to ${after} for ${pt.sku} instead of down by ${pt.leftover}. Check Sellercloud.`, removed };
  }
  const restored = await restoreAll(env, [plan.final.sku], `monday item ${itemId}`);
  return { done: true, status: "assembled",
    message: `Assembled ${run.produced} × ${plan.final.sku} from bin ${bBin} to bin ${toBin}: ${run.parts.map((pt) => `${pt.perKit} ${pt.sku}`).join(" + ")} per kit.` +
      (removed.length ? ` Removed this run's leftover ${removed.map((r) => `${r.qty} ${r.sku}`).join(", ")} from bin ${bBin}.` : "") + restored,
    breakdowns, removed, parts: run.parts };
}

// ---- Combine run (Dec 31, 45 and 60 count cards only; see isCombine). Produce, one call at a time, each step once:
// 1. each pack broken into its single pieces inside the From bin, 2. each weighed product broken into 0.1 units in the
// From bin, 3. ONE assembly of 1 × the warehouse listing (the final) in the From bin with everything on the card,
// 4. the listing's recipe swapped to qty produced × the FBA SKU (its 1 unit taken out of the bin and put back, as for
// any recipe swap), 5. the 1 listing broken down into qty produced × the FBA SKU in the To bin. Every step keeps a
// record first, so a stop part way carries on from where it was and never does a step twice. Once the run record
// exists, the plan isn't read again (a 60-product plan is many Sellercloud calls).
async function combineProduce(env, body) {
  const itemId = String(body.itemId || "").trim();
  if (!itemId) throw new HttpError(400, "itemId (the monday item) is needed so a production only runs once.");
  const fromBin = await realBin(env, binName(body.fromBin), "From"), toBin = await realBin(env, binName(body.toBin), "To");
  const tag = `monday item ${itemId}`;
  let run = await readRec("mixrun", itemId);
  const asmState = await confirmAsm(env, itemId);
  if (asmState.state === "pending") return { done: false, continue: true, status: "assemble not confirmed", message: asmState.message };
  if (asmState.state === "bad") return { done: false, status: "partly changed", message: asmState.message };
  const assembled = asmState.state === "confirmed";
  const W = run?.final || String(body.final || "").trim();
  // Stock taken out for a setup that isn't back yet stops the run (the listing's own divide swap is handled below).
  for (const sku of listParam(body.sources)) if (await durable.match(lockKey("zeroed", sku)))
    return { done: false, status: "failed", message: `${sku} was emptied for its kit setup and not put back yet. Press Run on the setup again first.` };
  for (const k of [...new Set([W, run?.fba || body.divideInto, ...listParam(body.sources)].map((x) => String(x || "").trim()).filter(Boolean))])
    if (!(assembled && k.toLowerCase() === W.toLowerCase()) && (await durable.match(lockKey("swapsk", k))))
      return { done: false, status: "failed", message: `${k} was taken out of its bins to set its recipe and isn't back yet. Press Assemble again first.` };
  if (!run) {
    if (assembled) return { done: false, status: "no break-down record", message: `${W} was put together for this item, but there's no record of the run. Check Sellercloud, then clear and run again.` };
    const plan = await mixPlan(env, await withMixRun({ ...body, fromBin, toBin }));
    const notReady = plan.steps.filter((s) => ["create", "set", "stop"].includes(s.action));
    if (notReady.length) throw new HttpError(409, "Set up the 0.1 products and kits first.");
    if (!plan.ok) throw new HttpError(409, [...plan.problems, ...(plan.unknownTypes.length ? [`Pick bulk by lb or oz for ${plan.unknownTypes.join(", ")}.`] : [])].join(" "));
    if (!plan.fba?.sku) throw new HttpError(409, "Pick the FBA final SKU to divide into.");
    // A bag that came out of a pack and was emptied for its kit must be back first.
    for (const ip of plan.innerPacks || []) if (ip.weighed && await durable.match(lockKey("zeroed", ip.sku)))
      return { done: false, status: "failed", message: `${ip.sku} was emptied for its kit setup and not put back yet. Press Run on the setup again first.` };
    // Packs that hold another card pack break down first (outer before inner).
    const packSrc = plan.sources.filter((x) => x.pack), packSet = new Set(packSrc.map((x) => x.sku.toLowerCase()));
    const outer = (x) => x.components.some((c) => packSet.has(c.sku.toLowerCase())) ? 0 : 1;
    const inner = new Map();
    for (const ip of plan.innerPacks || []) if (ip.rebreak) {
      const e = inner.get(ip.sku.toLowerCase()) || { sku: ip.sku, qty: 0, level: ip.level, parts: ip.parts.map((c) => ({ sku: c.sku, perKit: c.perKit })), from: [], ...(ip.weighed ? { weighed: true } : {}) };
      e.qty += ip.units; e.level = Math.max(e.level, ip.level); if (!e.from.includes(ip.from)) e.from.push(ip.from); inner.set(ip.sku.toLowerCase(), e);
    }
    run = { combine: true, produced: 1, boxes: plan.produced, fba: plan.fba.sku, fbaKit: !!plan.fba.isKit, final: plan.final.sku, at: Date.now(), bridgeBin: plan.bridgeBin,
      ...(plan.recovered ? { recoveredAt: Date.now() } : {}),
      sources: plan.sources.filter((x) => x.bridge && !x.piece && !x.pack).map((x) => ({ sku: x.sku, bridge: x.bridge.sku, qty: x.binQty, unitsPer: x.unitsPer, units: x.units, ...(x.recovered ? { recovered: true } : {}) })),
      packs: [...packSrc].sort((a, b) => outer(a) - outer(b)).map((x) => ({ sku: x.sku, qty: x.binQty, parts: x.components.map((c) => ({ sku: c.sku, perKit: c.perKit })) })),
      inner: [...inner.values()].sort((a, b) => a.level - b.level),
      pieceQty: Object.fromEntries(plan.sources.filter((x) => x.piece).map((x) => [x.sku.toLowerCase(), x.binQty])),
      parts: plan.parts.map((pt) => ({ sku: pt.sku, units: pt.units, perKit: pt.perKit, leftover: 0, sources: pt.sources, ...(pt.piece ? { piece: true } : {}) })) };
    // Weighed products the cleared run already broke down: their record again, from the 0.1 units in the bin.
    for (const x of run.sources) if (x.recovered) {
      const k = mixKey(itemId, x.sku);
      if (!(await readRec("disrec", k))) await putRec("disrec", k, { qty: x.qty, units: x.units, bridge: x.bridge, bin: run.bridgeBin, fromBin, recovered: true, confirmed: true, at: Date.now() });
      await lock("disassembled", k, 0);
      const base = mixKey(itemId, "base:" + x.bridge);
      if (!(await readRec("brbase", base))) await putRec("brbase", base, { qty: 0, recovered: true, at: Date.now() });
    }
    // Bags out of packs broken to 0.1: what the bin held of each 0.1 product before this run (read before any of them).
    for (const x of run.inner) if (x.weighed) for (const c of x.parts) {
      const base = mixKey(itemId, "base:" + c.sku);
      if (!(await readRec("brbase", base))) await putRec("brbase", base, { qty: await binQtyOf(env, c.sku, fromBin), at: Date.now() });
    }
    await putRec("mixrun", itemId, run);
  }
  const bBin = await realBin(env, run.bridgeBin || fromBin, "0.1");
  const breakdowns = [];
  // Dec 31: a break-down is proven once (record marked confirmed). Never again from the bin count alone, because a
  // later break-down can put more of the same product in the bin (a pack inside another pack).
  const allRecs = async () => {
    const keys = [...(run.packs || []).map((p) => "pack:" + p.sku), ...(run.inner || []).map((p) => "inner:" + p.sku), ...run.sources.map((x) => x.sku)];
    const out = [];
    for (const k of keys) { const r = await readRec("disrec", mixKey(itemId, k)); if (r) out.push(r); }
    return out;
  };
  const proven = async (dKey, rec, srcNow, partsNow) => {
    if (rec.confirmed) return true;
    let why = null;
    if (rec.srcBefore != null && rec.srcBefore - srcNow >= rec.qty) why = "bin";
    else if (partsNow && rec.partsBefore && (rec.parts || []).length && rec.parts.every((c) => partsNow[c.sku] - (rec.partsBefore[c.sku] || 0) >= rec.qty * c.perKit)) why = "parts";
    // A later break-down of this run was sent, and the run only moves on after this one showed.
    else if ((await allRecs()).some((r) => r !== rec && (r.at || 0) > (rec.at || 0) && !r.failed)) why = "later";
    if (!why) return false;
    await putRec("disrec", dKey, { ...rec, confirmed: true, confirmedBy: why, confirmedAt: Date.now() });
    return true;
  };
  if (!assembled) {
    // 1. Packs into single pieces, inside the From bin.
    for (const p of [...(run.packs || []), ...(run.inner || []).map((x) => ({ ...x, inner: true }))]) {
      if (!(p.qty > 0)) continue;
      const dKey = mixKey(itemId, (p.inner ? "inner:" : "pack:") + p.sku);
      const rec = await readRec("disrec", dKey);
      if (rec) {
        if (rec.confirmed) continue;
        const srcNow = await binQtyOf(env, p.sku, fromBin), partsNow = {};
        for (const c of rec.parts || []) partsNow[c.sku] = await binQtyOf(env, c.sku, fromBin);
        if (!(await proven(dKey, rec, srcNow, partsNow)))
          return { done: false, continue: true, status: "waiting", message: `Sellercloud still shows ${srcNow} of ${p.sku} in bin ${fromBin} after breaking down ${rec.qty}. Waiting for it.`, breakdowns };
        continue;
      }
      if (await isLocked("disassembled", dKey))
        return { done: false, status: "no break-down record", message: `${p.sku} was sent to be broken down without a record, so I stopped. Check Sellercloud, then clear and run again.` };
      if (timeUp()) return { done: false, continue: true, status: "breaking down", message: `Broke down ${breakdowns.length} so far. Carrying on.`, breakdowns };
      const before = { src: await binQtyOf(env, p.sku, fromBin), parts: {} };
      for (const c of p.parts) before.parts[c.sku] = await binQtyOf(env, c.sku, fromBin);
      if (before.src < p.qty) return { done: false, status: "numbers off", message: `Bin ${fromBin} now has ${before.src} of ${p.sku}, not the ${p.qty} this run was planned with. Nothing more was broken down. Check Sellercloud, then clear and run again.`, breakdowns };
      await putRec("disrec", dKey, { qty: p.qty, parts: p.parts, fromBin, srcBefore: before.src, partsBefore: before.parts, at: Date.now() });
      await lock("disassembled", dKey, 0);
      await lock("disassembled", itemId, 0);
      let err = null;
      try {
        await soapCall(env, SOAP_DISASSEMBLE,
          `<KitParentProductID>${xmlEsc(p.sku)}</KitParentProductID>` +
          `<QtyToDisAssemble>${p.qty}</QtyToDisAssemble>` +
          `<DisAssembleIntoWarehouseID>${assembleWarehouse(env)}</DisAssembleIntoWarehouseID>` +
          `<DestinationBinName>${xmlEsc(fromBin)}</DestinationBinName>` +
          `<OriginalBinName>${xmlEsc(fromBin)}</OriginalBinName>` +
          (await expiryXml(env, SOAP_DISASSEMBLE)));
      } catch (e) { err = e.message || String(e); }
      let after, moved = false, nothing = true;
      for (let i = 0; i < 16; i++) {
        after = { src: await binQtyOf(env, p.sku, fromBin), parts: {} };
        for (const c of p.parts) after.parts[c.sku] = await binQtyOf(env, c.sku, fromBin);
        moved = before.src - after.src === p.qty && p.parts.every((c) => after.parts[c.sku] - before.parts[c.sku] === p.qty * c.perKit);
        nothing = before.src === after.src && p.parts.every((c) => after.parts[c.sku] === before.parts[c.sku]);
        if (moved || (err && i >= 1) || timeUp()) break;
        await sleep(4000);
      }
      breakdowns.push({ sku: p.sku, qty: p.qty, pack: true, srcBefore: before.src, srcAfter: after.src, error: err });
      if (moved) await putRec("disrec", dKey, { qty: p.qty, parts: p.parts, fromBin, srcBefore: before.src, partsBefore: before.parts, at: (await readRec("disrec", dKey))?.at || Date.now(), confirmed: true, confirmedBy: "seen", srcAfter: after.src });
      else if (nothing && err) await putRec("disrec", dKey, { ...(await readRec("disrec", dKey)), failed: true, error: String(err).slice(0, 300) });
      if (!moved) return { done: false, continue: !(nothing && err), status: nothing && err ? "pack break-down failed" : "pack break-down not confirmed",
        message: nothing && err ? `${p.sku} not broken down. ${err}` : `Sellercloud hasn't shown ${p.sku} broken into single pieces in bin ${fromBin} yet. Carrying on from this run's records once it does.`, breakdowns };
    }
    // 2. Weighed products into 0.1 units, inside the From bin (same as any mix).
    for (const s of run.sources) {
      const dKey = mixKey(itemId, s.sku);
      const rec = await readRec("disrec", dKey);
      if (rec) {
        if (rec.confirmed) continue;
        const srcNow = await binQtyOf(env, s.sku, fromBin);
        if (!(await proven(dKey, rec, srcNow, null)))
          return { done: false, continue: true, status: "waiting", message: `Sellercloud still shows ${srcNow} of ${s.sku} in bin ${fromBin} after the break-down of ${rec.qty}. Waiting for it.`, breakdowns };
        continue;
      }
      if (await isLocked("disassembled", dKey))
        return { done: false, status: "no break-down record", message: `${s.sku} was sent for break-down without a record of its 0.1 units, so I stopped. Check Sellercloud, then clear and run again.` };
      if (timeUp()) return { done: false, continue: true, status: "breaking down", message: `Broke down ${breakdowns.length} so far. Carrying on.`, breakdowns };
      const base = mixKey(itemId, "base:" + s.bridge);
      if (!(await readRec("brbase", base))) await putRec("brbase", base, { qty: await binQtyOf(env, s.bridge, bBin), at: Date.now() });
      const before = { src: await binQtyOf(env, s.sku, fromBin), br: await binQtyOf(env, s.bridge, bBin) };
      if (before.src < s.qty) return { done: false, status: "numbers off", message: `Bin ${fromBin} now has ${before.src} of ${s.sku}, not the ${s.qty} this run was planned with. Nothing more was broken down. Check Sellercloud, then clear and run again.`, breakdowns };
      await putRec("disrec", dKey, { qty: s.qty, units: s.qty * s.unitsPer, bridge: s.bridge, bin: bBin, fromBin, srcBefore: before.src, bridgeBefore: before.br, at: Date.now() });
      await lock("disassembled", dKey, 0);
      await lock("disassembled", itemId, 0);
      let err = null;
      try {
        await soapCall(env, SOAP_DISASSEMBLE,
          `<KitParentProductID>${xmlEsc(s.sku)}</KitParentProductID>` +
          `<QtyToDisAssemble>${s.qty}</QtyToDisAssemble>` +
          `<DisAssembleIntoWarehouseID>${assembleWarehouse(env)}</DisAssembleIntoWarehouseID>` +
          `<DestinationBinName>${xmlEsc(bBin)}</DestinationBinName>` +
          `<OriginalBinName>${xmlEsc(fromBin)}</OriginalBinName>` +
          (await expiryXml(env, SOAP_DISASSEMBLE)));
      } catch (e) { err = e.message || String(e); }
      let after, moved = false, nothing = true;
      for (let i = 0; i < 16; i++) {
        after = { src: await binQtyOf(env, s.sku, fromBin), br: await binQtyOf(env, s.bridge, bBin) };
        moved = before.src - after.src === s.qty && after.br - before.br === s.qty * s.unitsPer;
        nothing = before.src === after.src && before.br === after.br;
        if (moved || (err && i >= 1) || timeUp()) break;
        await sleep(4000);
      }
      breakdowns.push({ sku: s.sku, qty: s.qty, units: s.qty * s.unitsPer, srcBefore: before.src, srcAfter: after.src, bridgeBefore: before.br, bridgeAfter: after.br, error: err });
      if (run.combine) {
        const cur = await readRec("disrec", dKey);
        if (moved) await putRec("disrec", dKey, { ...cur, confirmed: true, confirmedBy: "seen", srcAfter: after.src });
        else if (nothing && err) await putRec("disrec", dKey, { ...cur, failed: true, error: String(err).slice(0, 300) });
      }
      if (!moved) return { done: false, continue: !(nothing && err), status: nothing && err ? "disassemble failed" : "disassemble not confirmed",
        message: nothing && err ? `${s.sku} not broken down. ${err}` : `Sellercloud hasn't shown the break-down of ${s.sku} in bin ${bBin} yet. Carrying on from this run's records once it does.`, breakdowns };
    }
    // 3. Every part of this run in the bin, then ONE assembly of 1 × the warehouse listing, staying in the From bin.
    for (const pt of run.parts) {
      let base = 0;
      if (!pt.piece) {
        const b = await readRec("brbase", mixKey(itemId, "base:" + pt.sku));
        if (!b) return { done: false, status: "no break-down record", message: `There's no record of what bin ${bBin} held of ${pt.sku} before this run, so I didn't put the listing together. Check Sellercloud, then clear and run again.`, breakdowns };
        base = b.qty;
      }
      let inBin = await binQtyOf(env, pt.sku, bBin);
      for (let j = 0; j < 10 && inBin - base < pt.units && !timeUp(); j++) { await sleep(3000); inBin = await binQtyOf(env, pt.sku, bBin); }
      if (inBin - base < pt.units)
        return { done: false, continue: true, status: "waiting for parts", message: `Waiting for Sellercloud to show ${pt.units} ${pt.sku} in bin ${bBin} for this run (shows ${Math.max(0, inBin - base)}).`, breakdowns };
    }
    const ind = await ensureIndependent(env, W, tag);
    if (!ind.ok) return { done: false, status: ind.critical ? "kit not put back" : "kit not independent", message: ind.error, breakdowns };
    const asm = await assembleKit(env, { sku: W, qty: 1, itemId, fromBin: bBin, toBin: bBin,
      expectParts: run.parts.map((pt) => ({ sku: pt.sku, perKit: pt.perKit })) });
    if (!asm.done) return { done: false, continue: !!asm.continue, status: asm.status, message: (ind.changed ? ind.changed + " " : "") + asm.message, assemble: asm, breakdowns };
  }
  // 4. The listing's recipe: qty produced × the FBA SKU.
  if (!(await readRec("divkit", itemId))) {
    const r = await combineDivideKit(env, run, itemId, tag);
    if (r) return r;
  }
  // 5. The 1 listing broken down into qty produced × the FBA SKU, into the To bin.
  const fba = run.fba, N = run.boxes;
  const dKey = mixKey(itemId, "divide");
  const rec = await readRec("disrec", dKey);
  if (rec) {
    const wNow = await binQtyOf(env, W, bBin), fNow = await binQtyOf(env, fba, toBin);
    if (!(rec.wBefore - wNow >= 1 && fNow - rec.fBefore >= N))
      return { done: false, continue: true, status: "waiting", message: `Waiting for Sellercloud to show ${W} broken down into ${N} × ${fba} in bin ${toBin} (shows ${wNow} ${W} in bin ${bBin}, ${fNow} ${fba} in bin ${toBin}).` };
  } else {
    if (await isLocked("disassembled", dKey))
      return { done: false, status: "no break-down record", message: `${W} was sent to be divided without a record, so I stopped. Check Sellercloud, then clear and run again.` };
    if (run.fbaKit) {
      const indF = await ensureIndependent(env, fba, tag);
      if (!indF.ok) return { done: false, status: indF.critical ? "kit not put back" : "kit not independent", message: indF.error };
    }
    const before = { w: await binQtyOf(env, W, bBin), f: await binQtyOf(env, fba, toBin) };
    if (before.w < 1) return { done: false, continue: true, status: "waiting", message: `Waiting for Sellercloud to show the 1 ${W} back in bin ${bBin} before dividing it.` };
    await putRec("disrec", dKey, { qty: 1, into: fba, units: N, fromBin: bBin, toBin, wBefore: before.w, fBefore: before.f, at: Date.now() });
    await lock("disassembled", dKey, 0);
    await lock("disassembled", itemId, 0);
    let err = null;
    try {
      await soapCall(env, SOAP_DISASSEMBLE,
        `<KitParentProductID>${xmlEsc(W)}</KitParentProductID>` +
        `<QtyToDisAssemble>1</QtyToDisAssemble>` +
        `<DisAssembleIntoWarehouseID>${assembleWarehouse(env)}</DisAssembleIntoWarehouseID>` +
        `<DestinationBinName>${xmlEsc(toBin)}</DestinationBinName>` +
        `<OriginalBinName>${xmlEsc(bBin)}</OriginalBinName>` +
        (await expiryXml(env, SOAP_DISASSEMBLE)));
    } catch (e) { err = e.message || String(e); }
    let after, moved = false, nothing = true;
    for (let i = 0; i < 16; i++) {
      after = { w: await binQtyOf(env, W, bBin), f: await binQtyOf(env, fba, toBin) };
      moved = before.w - after.w === 1 && after.f - before.f === N;
      nothing = before.w === after.w && before.f === after.f;
      if (moved || (err && i >= 1) || timeUp()) break;
      await sleep(4000);
    }
    if (!moved) return { done: false, continue: !(nothing && err), status: nothing && err ? "divide failed" : "divide not confirmed",
      message: nothing && err ? `${W} wasn't divided into ${fba}. ${err}` : `Sellercloud hasn't shown ${W} divided into ${N} × ${fba} in bin ${toBin} yet. Carrying on from this run's records once it does.` };
  }
  const restored = await restoreAll(env, [W, fba], tag);
  const total = run.parts.reduce((t, pt) => t + (pt.units || 0), 0);
  return { done: true, status: "assembled", parts: run.parts, breakdowns,
    message: `Put ${run.parts.length} parts (${total.toLocaleString("en-US")} units, everything on the card) together into 1 × ${W} in bin ${bBin}, then divided it into ${N} × ${fba} in bin ${toBin}.${restored}` };
}
// Step 4 of a combine run: the warehouse listing's recipe swapped to qty produced × the FBA SKU, the same way as any
// recipe swap (its stock taken out of its Skustack bins, the import sent with overwrite, the same stock put back).
// null once done (record "divkit"), else the produce reply for this call.
async function combineDivideKit(env, run, itemId, tag) {
  const W = run.final, want = [{ sku: run.fba, perKit: run.boxes }];
  const state = {}, body = { itemId, final: W };
  const exact = (got) => got.length === 1 && got[0].sku.toLowerCase() === run.fba.toLowerCase() && got[0].perKit === run.boxes;
  const cur = await kitRecipe(env, W);
  const job = await recGet("kitjob", W, body);
  let r;
  if (exact(cur)) { if (job) await recDel("kitjob", W, state); r = { saved: true }; }
  else if (job) {
    const j = job.jobId ? await kitJob(env, job.jobId).catch(() => ({})) : {};
    if (j.error) { await recDel("kitjob", W, state); r = { saved: false, error: `Changing ${W}'s recipe to ${run.boxes} × ${run.fba}: Sellercloud said: ${String(j.error).slice(0, 300)}` }; }
    else if (Date.now() - (job.at || 0) < KIT_WAIT_MS) r = { saved: false, continue: true, message: `Waiting for Sellercloud to show ${W}'s new recipe (${run.boxes} × ${run.fba}).` };
    else {
      const sw = job.swap ? await swapFinish(env, W, want, job, state, tag) : null;
      if (sw) r = sw;
      else { await recDel("kitjob", W, state); r = { saved: false, error: `Sellercloud shows ${W}'s recipe as ${swapText(cur) || "no parts"}, not ${run.boxes} ${run.fba}, after the swap. ${W} wasn't divided. Check its Kit tab, then press Run again.` }; }
    }
  } else {
    const z = await emptyFinalForKit(env, W, body, state, (x) => x, null, tag, true);
    if (z) r = z;
    else {
      const sent = await sendKitRows(env, [{ kit: W, part: run.fba, perKit: run.boxes }], true);
      if (sent.error) r = { saved: false, error: `Changing ${W}'s recipe to ${run.boxes} × ${run.fba}: ${sent.error} ${W} wasn't divided.` };
      else {
        await swapOutSent(W, body, state);
        await recSet("kitjob", W, { jobId: sent.jobId, at: Date.now(), parts: want, overwrite: true, swap: true }, state);
        r = { saved: false, continue: true, message: `Sent ${W}'s new recipe (${run.boxes} × ${run.fba}) to Sellercloud. Waiting for it to show.` };
      }
    }
  }
  // Whatever was taken out goes back once the import is no longer waiting (or at once when this call stopped).
  r = await settleOneOut(env, body, W, r, null);
  if (r.saved && !r.error && !(await recGet("swapsk", W, body))) { await putRec("divkit", itemId, { at: Date.now(), recipe: want }); return null; }
  if (r.error) return { done: false, status: r.critical ? "kit not put back" : "divide recipe failed", message: r.error };
  return { done: false, continue: true, status: "dividing", message: r.message || `Changing ${W}'s recipe.` };
}

// ---- Background kit runs (Shragy, Nov 19: "i want to be able to close a kit while its assembling and move on to the
// next ... it shold show exectly whats happening"). The Hub hands a kit to the worker once (POST /assemble/job) and
// can close the pop-up; a Durable Object (JobQueue, binding JOBS) keeps every job and drives it with its alarm, one
// step at a time: the same setup and produce code the Hub's own loop calls, with the same once-only records, so a
// job can never assemble or break down twice. Several kits run at once, a step of each in turn. A kit that shares a
// source product or its final with an earlier kit still running (or stopped and waiting to be cleared) waits for it.
// The Hub reads each job's steps and writes the board itself once a job is done, then acks it.
const JOB_STEP_MS = 25_000;            // one step's time box (the same as a Hub call)
const JOB_STUCK_MS = 20 * 60_000;       // no step finished for this long: stop with the last message
const JOB_KEEP_MS = 3 * 86400_000;      // finished jobs the Hub has acked are kept this long
const JOB_ACTIVE = new Set(["queued", "waiting", "running"]);
const jobKeyOf = (id) => "job:" + id;
const jobItemKey = (itemId) => "item:" + String(itemId).toLowerCase();
function callInit(env, ms) {
  reqEnv = env; RUN_KV = env.TOKEN_KV || null; callStart = Date.now(); deadline = callStart + ms; readCacheOn = false; quickBusy = false;
}
// What the Hub reads back for an item (assembleSent, assembleConfirmed, disassembleSent, leftoverRemoved).
async function itemSentFlags(iid) {
  if (!iid || !RUN_KV) return { assembleSent: null, disassembleSent: null };
  const asm = [iid, iid + "#g1", iid + "#g2", iid + "#g3", ...Array.from({ length: SPLIT_MAX }, (_, i) => `${iid}#o${i + 1}`)];
  let a = false, conf = null;
  for (const k of asm) {
    const hit = await durable.match(doneKey(k));
    if (!hit) continue;
    a = true;
    let rec = null; try { rec = JSON.parse(await hit.text()); } catch {}
    const ok = !!rec && rec.confirmed !== false && !rec.recipeUsed;
    conf = conf === null ? ok : conf && ok;
  }
  return { assembleSent: a, assembleConfirmed: a ? !!conf : false, disassembleSent: !!(await durable.match(lockKey("disassembled", iid))),
    leftoverRemoved: !!(await durable.match(lockKey("emptied", iid))) };
}
// Has this item already started (any run record)? Then the job carries on from its records instead of re-planning.
async function itemStarted(itemId) {
  if (!RUN_KV) return false;
  for (const k of [doneKey(itemId), lockKey("disrec", itemId), lockKey("disassembled", itemId), lockKey("mixrun", itemId), lockKey("groups", itemId)])
    if (await durable.match(k)) return true;
  return false;
}
const SETUP_STEPS = new Set(["0.1 product", "empty source", "source kit", "put back source", "final kit"]);
// Each plan step is keyed by its kind and the product it's about (a single kit's lines often carry no SKU).
function planStepSku(s, plan) {
  const src = plan.source?.sku || s.from || "";
  switch (s.step) {
    case "0.1 product": return plan.mode === "mix" ? s.sku : src;
    case "empty source": case "put back source": case "source kit": case "disassemble": return s.sku || src;
    case "final kit": case "assemble": return s.sku || plan.final?.sku || "";
    case "break pack": return s.inner ? `${s.sku} (inner)` : s.sku || "";
    default: return s.sku || "";
  }
}
const jobStepKey = (step, sku) => `${step}|${String(sku || "").toLowerCase()}`;
function jobLabel(s, plan) {
  const src = planStepSku(s, plan), fin = s.sku || plan.final?.sku || "";
  switch (s.step) {
    case "0.1 product": return `Creating 0.1 product ${s.bridgeSku || s.sku}`;
    case "empty source": return `Emptying ${src} to set its kit`;
    case "source kit": return `Setting ${src} as a kit`;
    case "put back source": return `Putting ${src} back`;
    case "final kit": return s.state === "to change" ? `Changing ${fin}'s recipe` : s.state === "to swap" ? `Swapping ${fin}'s recipe` : `Setting ${fin}'s recipe`;
    case "disassemble": return `Breaking down ${src}`;
    case "assemble": return plan.combine ? `Putting everything together into 1 × ${fin}` : plan.split ? `Assembling ${s.qty} × ${fin} into bin ${s.toBin}` : `Assembling ${plan.produced} × ${fin}`;
    case "empty leftover": return `Removing leftover ${s.sku || "0.1"}`;
    case "break pack": return s.inner ? (s.weighed ? `Breaking the ${s.sku} from ${s.from} into 0.1 oz` : `Breaking the ${s.sku} from ${s.from} into single pieces`) : `Breaking ${s.sku} into single pieces`;
    case "divide kit": return `Setting ${fin}'s recipe to ${plan.produced} × ${plan.fba?.sku || "the FBA SKU"}`;
    case "divide": return `Dividing ${fin} into ${plan.produced} × ${plan.fba?.sku || "the FBA SKU"}`;
    default: return s.step;
  }
}
// The job's step list from the plan: every step still to do (steps already in place are left out).
function jobStepsFrom(plan) {
  const out = [];
  for (const s of plan.steps) {
    if (["0.1 product", "source kit", "final kit", "disassemble", "break pack", "divide kit", "divide"].includes(s.step) && s.action === "skip") continue;
    if (s.step === "empty leftover" && !(s.qty > 0)) continue;
    const keySku = planStepSku(s, plan);
    out.push({ key: jobStepKey(s.step, keySku), keySku, step: s.step, phase: SETUP_STEPS.has(s.step) ? "setup" : "produce",
      label: jobLabel(s, plan), sku: s.step === "0.1 product" ? (s.bridgeSku || s.sku) : keySku || null, status: "pending",
      ...(s.outKey ? { outKey: s.outKey } : {}) });
  }
  // In the order they run: all setup (the final's recipe included) before any break-down.
  const produce = out.filter((x) => x.phase === "produce");
  // A combine run breaks every pack down before the weighed products (the order it runs in).
  if (plan.combine) produce.sort((a, b) => (a.step === "break pack" ? 0 : 1) - (b.step === "break pack" ? 0 : 1));
  return [...out.filter((x) => x.phase === "setup"), ...produce];
}
// Setup steps that a fresh plan shows in place (or gone) are done. Emptying and putting back are done once the kit
// is (a plan only comes back when no source is still emptied).
function jobMarkFromPlan(job, plan) {
  const byKey = new Map(plan.steps.map((s) => [jobStepKey(s.step, planStepSku(s, plan)), s]));
  for (const st of job.steps) {
    if (st.phase !== "setup" || st.status === "done") continue;
    const p = byKey.get(st.step === "put back source" || st.step === "empty source" ? jobStepKey("source kit", st.keySku) : st.key);
    if (!p || p.action === "skip") st.status = "done";
  }
}
// Produce steps from the item's records (no Sellercloud calls).
async function jobMarkFromRecords(job) {
  const itemId = job.itemId;
  for (const st of job.steps) {
    if (st.phase !== "produce" || st.status === "done") continue;
    if (st.step === "disassemble") {
      const rec = job.mode === "mix" ? await readRec("disrec", mixKey(itemId, st.keySku)) : await readRec("disrec", itemId);
      if (rec && !rec.failed) st.status = "done";
    } else if (st.step === "break pack") {
      const inner = / \(inner\)$/.test(st.keySku || "");
      const r = await readRec("disrec", mixKey(itemId, inner ? "inner:" + st.keySku.replace(/ \(inner\)$/, "") : "pack:" + st.keySku));
      if (r && !r.failed) st.status = "done";
    } else if (st.step === "divide kit") {
      if (await readRec("divkit", itemId)) st.status = "done";
    } else if (st.step === "divide") {
      if (await readRec("disrec", mixKey(itemId, "divide"))) st.status = "done";
    } else if (st.step === "assemble") {
      const hit = await durable.match(doneKey(st.outKey || itemId));
      if (hit) { let rec = null; try { rec = JSON.parse(await hit.text()); } catch {} if (rec && rec.confirmed !== false && !rec.recipeUsed) st.status = "done"; }
    }
  }
}
function jobCurrent(job) {
  const i = job.steps.findIndex((s) => s.status !== "done");
  return i < 0 ? null : i;
}
function jobView(job) {
  const i = jobCurrent(job);
  const total = job.steps.length;
  return {
    jobId: job.id, itemId: job.itemId, state: job.state, phase: job.phase, mode: job.mode, final: job.final, produced: job.produced,
    sources: job.sources, fromBin: job.fromBin, toBin: job.toBin, waitingFor: job.waitingFor || null,
    step: i == null ? total : i + 1, total,
    current: job.state === "done" ? "Done" : job.state === "waiting" ? `Waiting for ${job.waitingForLabel || "another kit"} to finish`
      : i == null ? (job.state === "running" || job.state === "queued" ? "Finishing" : null) : job.steps[i].label,
    detail: job.detail || null,
    steps: job.steps.map((s) => ({ label: s.label, sku: s.sku, phase: s.phase, status: s.status, error: s.error || null })),
    result: job.result || null, error: job.error || null, failedStep: job.failedStep || null, critical: !!job.critical,
    needsClear: job.state === "needs-clear", sentFlags: job.sentFlags || null,
    startedAt: new Date(job.createdAt).toISOString(), updatedAt: new Date(job.updatedAt).toISOString(),
    finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : null, startedBy: job.startedBy || null, boardWritten: !!job.ackedAt,
    ...(job.outputs ? { split: true, outputs: jobOutputs(job) } : {}),
  };
}
// Each part of a split run: pending, assembling, assembled or failed (from its assemble step).
function jobOutputs(job) {
  const cur = jobCurrent(job);
  return job.outputs.map((o) => {
    const i = job.steps.findIndex((s) => s.step === "assemble" && s.outKey === o.key);
    const st = i >= 0 ? job.steps[i] : null;
    const state = job.state === "done" || st?.status === "done" ? "assembled" : st?.status === "failed" ? "failed"
      : i >= 0 && i === cur && job.state === "running" ? "assembling" : "pending";
    return { itemId: o.itemId, final: o.final, qty: o.qty, toBin: o.toBin, fba: !!o.fba, main: !!o.main, state };
  });
}
function jobStop(job, state, error, extra = {}) {
  const i = jobCurrent(job);
  if (i != null) { job.steps[i].status = "failed"; job.steps[i].error = error; job.failedStep = job.steps[i].label; }
  job.state = state; job.error = error; job.finishedAt = Date.now(); Object.assign(job, extra);
}
// One step of one job. Changes job in place; returns ms until its next step.
async function jobAdvance(env, job) {
  const now = Date.now();
  const before = job.steps.filter((s) => s.status === "done").length + "|" + job.phase;
  const body = { ...job.body, itemId: job.itemId };
  const busyWait = (e) => {
    const at = e.retryAt ? Date.parse(e.retryAt) : NaN;
    job.detail = `Sellercloud is busy${e.call ? ` (${e.call})` : ""}; trying again${Number.isFinite(at) ? " at " + timeET(at) : " in a minute"}.`;
    return Number.isFinite(at) && at > now ? Math.min(at - now + 1000, 15 * 60_000) : 60_000;
  };
  let wait = 1500;
  job.state = "running";
  if (job.phase === "setup") {
    let r;
    const outs = job.outputs || null;
    let idx = job.setupIdx || 0;
    if (outs) {
      // Parts already assembled (kept after a Clear, or shown as assembled on their card) need no setup.
      const fin = await finishedParts(body, outs);
      while (idx < outs.length && fin.has(outs[idx].key)) idx++;
      if (idx >= outs.length) {
        for (const s of job.steps) if (s.phase === "setup") s.status = "done";
        job.phase = "produce"; job.pendingTries = 0;
        return 1500;
      }
      job.setupIdx = idx;
    }
    let sb = body;
    if (outs) { sb = { ...body, final: outs[idx].final, toBin: outs[idx].toBin, produced: job.produced, finalSize: outs[idx].finalSize,
      ...(outs[idx].asIsPer != null ? { asIsPer: outs[idx].asIsPer } : {}) }; delete sb.outputs; }
    try { r = await setupProduction(env, { ...sb, state: job.setupState || {} }); }
    catch (e) {
      if (e.busy) return busyWait(e);
      jobStop(job, "failed", e.message || String(e));
      return 0;
    }
    if (r.state) job.setupState = r.state;
    if (r.plan) jobMarkFromPlan(job, r.plan);
    job.detail = r.message || r.error || null;
    if (r.saved && outs && idx < outs.length - 1) {
      // A split run: the next final's recipe.
      job.setupIdx = idx + 1; job.pendingTries = 0;
    } else if (r.saved) {
      for (const s of job.steps) if (s.phase === "setup") s.status = "done";
      job.phase = "produce"; job.pendingTries = 0;
    } else if (r.continue) {
      wait = /Still working on the last step|Waiting for/.test(r.message || "") ? 4000 : 1500;
    } else if (r.pending) {
      job.pendingTries = (job.pendingTries || 0) + 1;
      if (job.pendingTries > 2) jobStop(job, "failed", r.message || "Sellercloud didn't show the kit.");
      else { job.detail = `${r.message} Trying again in a minute.`; wait = 60_000; }
    } else {
      jobStop(job, "failed", r.error || r.message || "Setup stopped.", { critical: !!r.critical });
      return 0;
    }
  } else {
    let r = null, err = null;
    try { r = await produceProduction(env, body); }
    catch (e) {
      if (e.busy) return busyWait(e);
      err = e.message || String(e);
    }
    const flags = await itemSentFlags(job.itemId).catch(() => null);
    job.sentFlags = flags;
    const prevDone = new Set(job.steps.filter((s) => s.status === "done").map((s) => s.key));
    await jobMarkFromRecords(job).catch(() => {});
    if (r?.done) {
      for (const s of job.steps) s.status = "done";
      job.state = "done"; job.finishedAt = Date.now(); job.detail = r.message;
      job.result = { qty: job.produced, final: job.final, destination: job.toBin, message: r.message,
        parts: r.parts || (r.assemble?.parts ?? null), removed: r.removed || null, ...(r.outputs ? { outputs: r.outputs } : {}) };
      return 0;
    }
    if (r?.removed) for (const x of r.removed) if (x.ok) { const st = job.steps.find((s) => s.step === "empty leftover" && s.keySku.toLowerCase() === String(x.sku).toLowerCase()); if (st) st.status = "done"; }
    if (r && r.continue) { job.detail = r.message || null; wait = /^Broke down \d+ so far|Carrying on/.test(r.message || "") ? 1500 : 4000; }
    else {
      const msg = err || r?.message || r?.error || "Stopped.";
      const sent = !!(flags && (flags.disassembleSent || flags.assembleSent)) || ["no break-down record", "partly changed"].includes(r?.status);
      // A break-down's record is saved before it's sent, so one that failed shows as the failed step, not as done.
      if (/disassembl|break-down|breaking down|numbers off/i.test(r?.status || ""))
        for (const st of job.steps) if (st.step === "disassemble" && !prevDone.has(st.key)) st.status = "pending";
      jobStop(job, sent ? "needs-clear" : "failed", msg, { status: r?.status || null });
      return 0;
    }
  }
  const after = job.steps.filter((s) => s.status === "done").length + "|" + job.phase;
  if (after !== before || !job.progressAt) job.progressAt = Date.now();
  else if (Date.now() - job.progressAt > JOB_STUCK_MS) {
    const last = job.detail || "no news from Sellercloud";
    const sent = !!(job.sentFlags && (job.sentFlags.disassembleSent || job.sentFlags.assembleSent));
    jobStop(job, sent ? "needs-clear" : "failed", `Stopped after ${Math.round(JOB_STUCK_MS / 60000)} minutes without a step finishing. Last: ${last}`);
    return 0;
  }
  return wait;
}
// Kits that can't run side by side: same source product (setup empties all its bins) or same final (its recipe).
const jobLocks = (job) => [...(job.sources || []).map((x) => "src:" + x.toLowerCase()),
  ...(job.finals && job.finals.length ? job.finals : [job.final]).map((f) => "fin:" + String(f || "").toLowerCase())];

export class JobQueue {
  constructor(state, env) { this.state = state; this.env = env; this.storage = state.storage; }
  async all() { return [...(await this.storage.list({ prefix: "job:" })).values()]; }
  async save(job) { job.updatedAt = Date.now(); await this.storage.put(jobKeyOf(job.id), job); }
  async latestFor(itemId) { const id = await this.storage.get(jobItemKey(itemId)); return id ? await this.storage.get(jobKeyOf(id)) : null; }
  // Waiting jobs: free to run once nothing earlier that shares a source or final is running or waiting to be cleared.
  async refreshWaiting(jobs) {
    const blocking = (j) => JOB_ACTIVE.has(j.state) || j.state === "needs-clear";
    for (const j of jobs.filter((x) => x.state === "queued" || x.state === "waiting").sort((a, b) => a.createdAt - b.createdAt)) {
      const mine = new Set(jobLocks(j));
      const blocker = jobs.find((o) => o.id !== j.id && o.createdAt < j.createdAt && blocking(o) && jobLocks(o).some((l) => mine.has(l)));
      const next = blocker ? "waiting" : "queued";
      if (j.state !== next || (j.waitingFor || null) !== (blocker?.itemId || null)) {
        j.state = next; j.waitingFor = blocker?.itemId || null;
        j.waitingForLabel = blocker ? `${blocker.final}${blocker.state === "needs-clear" ? " (stopped; clear it first)" : ""}` : null;
        if (!blocker) j.nextAt = Date.now();
        await this.save(j);
      }
    }
  }
  async schedule() {
    const jobs = await this.all();
    const runnable = jobs.filter((j) => j.state === "queued" || j.state === "running");
    if (!runnable.length) { await this.storage.deleteAlarm(); return; }
    const at = Math.max(Date.now() + 250, Math.min(...runnable.map((j) => j.nextAt || 0)));
    const cur = await this.storage.getAlarm();
    if (cur == null || cur > at || cur < Date.now() - 60_000) await this.storage.setAlarm(at);
  }
  async fetch(request) {
    const url = new URL(request.url);
    let body = {};
    if (request.method === "POST") { try { body = (await request.json()) || {}; } catch {} }
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
    switch (url.pathname) {
      case "/add": {
        const itemId = String(body.itemId || "").trim();
        const ids = [...new Set([itemId, ...(Array.isArray(body.itemIds) ? body.itemIds.map((x) => String(x).trim()) : [])].filter(Boolean))];
        for (const id of ids) {
          const prev = await this.latestFor(id);
          const card = id.toLowerCase() === itemId.toLowerCase() ? "" : ` (card ${id})`;
          if (prev && JOB_ACTIVE.has(prev.state)) {
            if (String(prev.itemId).toLowerCase() === itemId.toLowerCase()) return out({ job: jobView(prev), existing: true });
            return out({ error: `Card ${id} is already in another kit run that hasn't finished.`, job: jobView(prev) }, 409);
          }
          if (prev && prev.state === "needs-clear") return out({ error: `This kit stopped part way${card} (${prev.error}). Check Sellercloud, then Clear and allow retry before running it again.`, job: jobView(prev) }, 409);
          if (prev && prev.state === "done" && !body.again) return out({ error: `This kit was already assembled by a background run${card}.`, job: jobView(prev) }, 409);
        }
        const now = Date.now();
        const job = { id: "j" + now.toString(36) + Math.random().toString(36).slice(2, 7), itemId, body: body.body, mode: body.mode, final: body.final,
          sources: body.sources, fromBin: body.fromBin, toBin: body.toBin, produced: body.produced, startedBy: body.startedBy || null,
          steps: body.steps, phase: body.steps.some((s) => s.phase === "setup") ? "setup" : "produce", state: "queued", createdAt: now, updatedAt: now, nextAt: now,
          ...(body.outputs ? { outputs: body.outputs, itemIds: ids, finals: body.finals } : Array.isArray(body.finals) ? { finals: body.finals } : {}) };
        await this.save(job);
        for (const id of ids) await this.storage.put(jobItemKey(id), job.id);
        await this.refreshWaiting(await this.all());
        await this.schedule();
        return out({ job: jobView(await this.storage.get(jobKeyOf(job.id))) });
      }
      case "/get": {
        const ids = (body.jobIds || []).map(String), items = (body.itemIds || []).map(String);
        const jobs = [];
        for (const id of ids) { const j = await this.storage.get(jobKeyOf(id)); if (j) jobs.push(jobView(j)); }
        for (const it of items) { const j = await this.latestFor(it); if (j) jobs.push(jobView(j)); }
        return out({ jobs });
      }
      case "/list": {
        const jobs = (await this.all()).sort((a, b) => a.createdAt - b.createdAt);
        const pick = body.active ? jobs.filter((j) => JOB_ACTIVE.has(j.state) || !j.ackedAt) : jobs;
        return out({ jobs: pick.map(jobView) });
      }
      case "/cancel": {
        const j = body.jobId ? await this.storage.get(jobKeyOf(body.jobId)) : await this.latestFor(body.itemId || "");
        if (!j) return out({ error: "No background run for this kit." }, 404);
        if (j.state === "running") return out({ error: "This kit is already running; it can't be stopped part way. It stops by itself if a step fails.", job: jobView(j) }, 409);
        if (j.state !== "queued" && j.state !== "waiting") return out({ error: `This run is ${j.state}, not waiting.`, job: jobView(j) }, 409);
        j.state = "cancelled"; j.finishedAt = Date.now(); j.detail = "Cancelled before it started."; j.ackedAt = Date.now();
        await this.save(j);
        await this.refreshWaiting(await this.all());
        await this.schedule();
        return out({ job: jobView(j) });
      }
      case "/ack": {
        const done = [];
        for (const id of (body.jobIds || []).map(String)) {
          const j = await this.storage.get(jobKeyOf(id));
          if (j && !JOB_ACTIVE.has(j.state) && !j.ackedAt) { j.ackedAt = Date.now(); await this.save(j); done.push(id); }
        }
        return out({ acked: done });
      }
      case "/active": {
        const j = await this.latestFor(body.itemId || "");
        return out({ active: !!(j && JOB_ACTIVE.has(j.state)), job: j ? jobView(j) : null });
      }
      case "/forget": {
        // After Clear and allow retry: the item's stopped job goes, so the kit can run again and kits waiting on it go ahead.
        const j = await this.latestFor(body.itemId || "");
        if (j && JOB_ACTIVE.has(j.state)) return out({ error: "This kit is still running in the background.", job: jobView(j) }, 409);
        if (j) {
          await this.storage.delete(jobKeyOf(j.id));
          for (const id of j.itemIds || [j.itemId]) if ((await this.storage.get(jobItemKey(id))) === j.id) await this.storage.delete(jobItemKey(id));
        }
        await this.refreshWaiting(await this.all());
        await this.schedule();
        return out({ forgot: !!j });
      }
      case "/kick": { await this.refreshWaiting(await this.all()); await this.schedule(); return out({ ok: true }); }
    }
    return out({ error: "Unknown job call." }, 404);
  }
  async alarm() {
    const env = this.env;
    callInit(env, JOB_STEP_MS);
    try {
      let jobs = await this.all();
      await this.refreshWaiting(jobs);
      jobs = await this.all();
      const now = Date.now();
      const due = jobs.filter((j) => (j.state === "queued" || j.state === "running") && (j.nextAt || 0) <= now)
        .sort((a, b) => (a.lastRunAt || 0) - (b.lastRunAt || 0))[0];
      if (due) {
        await markHubActive(env).catch(() => {});
        let wait = 0;
        try { wait = await jobAdvance(env, due); }
        catch (e) { jobStop(due, "failed", e.message || String(e)); }
        due.lastRunAt = Date.now();
        due.nextAt = Date.now() + (wait || 0);
        await this.save(due);
        if (!JOB_ACTIVE.has(due.state)) await this.refreshWaiting(await this.all());
      }
      // Finished jobs the Hub has acked go after a few days.
      for (const j of await this.all())
        if (!JOB_ACTIVE.has(j.state) && j.ackedAt && Date.now() - (j.finishedAt || j.updatedAt) > JOB_KEEP_MS) {
          await this.storage.delete(jobKeyOf(j.id));
          for (const id of j.itemIds || [j.itemId]) if ((await this.storage.get(jobItemKey(id))) === j.id) await this.storage.delete(jobItemKey(id));
        }
    } finally {
      await tallyCalls(env).catch(() => {});
      await this.schedule();
    }
  }
}
const jobStub = (env) => env.JOBS.get(env.JOBS.idFromName("queue"));
async function jobCall(env, path, body) {
  if (!env.JOBS) throw new HttpError(501, "Background runs aren't set up on this worker yet (no JOBS Durable Object binding).");
  const r = await jobStub(env).fetch(new Request("https://jobs" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }));
  const o = await r.json();
  return { status: r.status, ...o };
}
// POST /assemble/job: checks the kit the way setup and produce would (read-only), then hands it to the queue.
async function startJob(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Kit assembly is switched off. It turns on once ASSEMBLE_ENABLED is set to yes.");
  if (!RUN_KV) throw needKv();
  if (!env.JOBS) throw new HttpError(501, "Background runs aren't set up on this worker yet (no JOBS Durable Object binding).");
  const itemId = String(body.itemId || "").trim();
  if (!itemId) throw new HttpError(400, "itemId (the monday item) is needed.");
  const outs = splitOutputs(env, body);
  if (outs) return startSplitJob(env, body, outs);
  await splitGuard(itemId);
  const fromBin = String(body.fromBin || "").trim(), toBin = String(body.toBin || "").trim();
  if (!fromBin || !toBin) throw new HttpError(400, "fromBin and toBin are needed.");
  if (body.fba === true || body.fba === "yes") {
    const fbaBin = String(env.FBA_BIN || "FBA_manual_import").trim();
    if (toBin.toLowerCase() !== fbaBin.toLowerCase()) throw new HttpError(409, `FBA productions always assemble into bin ${fbaBin}, not ${toBin}.`);
  }
  const active = await jobCall(env, "/active", { itemId });
  if (active.active) return { job: active.job, existing: true };
  const mix = isMix(body);
  const clean = { ...body }; delete clean.state;
  await realBin(env, binName(fromBin), "From"); await realBin(env, binName(toBin), "To");
  const plan = mix ? await mixPlan(env, await withMixRun(clean)) : await productionPlan(env, await withRunPer(clean));
  const started = await itemStarted(itemId);
  if (!started) {
    const problems = [...plan.problems, ...(plan.unknownTypes?.length ? [`Pick bulk by lb or oz for ${plan.unknownTypes.join(", ")}.`] : [])];
    if (problems.length) throw Object.assign(new HttpError(409, problems.join(" ")), { plan });
  }
  const steps = jobStepsFrom(plan);
  const r = await jobCall(env, "/add", {
    itemId, body: clean, mode: mix ? "mix" : "single", final: plan.final?.sku || String(body.final || ""),
    sources: mix ? listParam(body.sources) : [String(body.source || "").trim()], fromBin, toBin, produced: plan.produced,
    startedBy: body.userId || body.startedBy || null, steps,
    // A combine run also changes the FBA SKU, so another kit run on it waits.
    ...(plan.combine && plan.fba?.sku ? { finals: [plan.final.sku, plan.fba.sku] } : {}),
  });
  if (r.status !== 200) throw Object.assign(new HttpError(r.status, r.error || "Couldn't start the run."), { job: r.job });
  return { job: r.job, existing: !!r.existing };
}

// A stopped (needs-clear) split job no longer blocks the next Run once every part is settled: each part's record
// is either gone (cleared) or confirmed assembled (kept, skipped by the next run), no break-down or leftover record
// is open, and no final kit has stock waiting to be put back after a switch to Independent. Anything else stays
// stopped until Shragy's Clear.
async function forgetSettledSplitStop(env, itemId, outs) {
  if (!env.JOBS) return false;
  const g = await jobCall(env, "/get", { itemIds: [itemId] }).catch(() => null);
  const j = g?.jobs?.[0];
  if (!j || !j.needsClear || String(j.itemId).toLowerCase() !== itemId.toLowerCase()) return false;
  if (!(await durable.match(lockKey("groups", itemId)))) return false;
  if (await durable.match(doneKey(itemId))) return false;
  for (let i = 1; i <= SPLIT_MAX; i++) {
    const hit = await durable.match(doneKey(`${itemId}#o${i}`));
    if (!hit) continue;
    let rec = null; try { rec = JSON.parse(await hit.text()); } catch { rec = null; }
    if (!rec || rec.confirmed === false || rec.recipeUsed) return false;
  }
  for (const k of ["disassembled", "disrec", "emptied", "leftover"]) if (await durable.match(lockKey(k, itemId))) return false;
  for (const o of outs) if (o.final && (await readRec("indzero", String(o.final).trim()))) return false;
  const r = await jobCall(env, "/forget", { itemId }).catch(() => null);
  return !!r?.forgot;
}

// ---- Disassemble (Dec 4, Shragy: "we need to add a option to only disassemble ... take a 2 pack and make it to a 1 pack
// or we have a display of a few items and devide into separate items"). A kit in Sellercloud is broken into its parts:
// the packs come out of the From bin and the parts go into the To bin (Sellercloud puts all parts in one bin).
// One press = one runId = at most one disassemble call, ever. Only products that are already kits can be broken down.
// ---- Kit setup for one product (Dec 29, Shragy, Hersheys Full Size Bars Variety Pack 45oz 30ct: "you can set it up" /
// "its a 30 ct it says in the sku" / "ignore the kinds this time"). POST /assemble/kit-setup makes a product that isn't
// a kit yet a kit of ONE part × perKit, so Disassemble can break it down. Same rule as the assemble setup (his Dec 3 and
// Dec 17 rules): a product with stock gets its Skustack bins taken out (saved in a record first), FBA, FBA Interim and
// WFS taken to 0 (Dec 10, not put back), the kit sent, and exactly the same units put back in the same bins once the kit
// shows or the call stops. Short steps: { continue: true } while there's more; the Hub calls again with `state`.
// preview: true only reads. Never changes a product that already is a kit.
async function kitSetupRead(env, kit, part, perKit) {
  const problems = [];
  const k = await kitDefinition(env, kit, { final: true });
  let p = null;
  if (!k.exists) problems.push(`No product with SKU ${kit} in Sellercloud.`);
  if (part) {
    try { p = await kitDefinition(env, part); }
    catch (e) { if (e.busy) throw e; problems.push(e.message || String(e)); }
    if (p && !p.exists) problems.push(`No product with SKU ${part} in Sellercloud. Create it first.`);
    if (p?.exists && p.components.some((c) => c.sku.toLowerCase() === kit.toLowerCase())) problems.push(`${part} is a kit made of ${kit}, so ${kit} can't be made of ${part}.`);
  } else problems.push("Pick the part.");
  if (part && part.toLowerCase() === kit.toLowerCase()) problems.push("The part can't be the product itself.");
  if (!Number.isInteger(perKit) || perKit < 1 || perKit > 100000) problems.push("Enter how many parts are in one (a whole number).");
  const same = k.isKit && k.components.length === 1 && !!part && k.components[0].sku.toLowerCase() === part.toLowerCase() && k.components[0].perKit === perKit;
  if (k.isKit && !same) problems.push(`${kit} is already a kit (${k.components.map((c) => `${c.perKit} × ${c.sku}`).join(", ")}). Nothing is changed here.`);
  const bins = k.exists ? (await productBins(env, kit)).bins.filter((b) => b.qty !== 0).map((b) => ({ bin: b.bin, qty: b.qty })) : [];
  const totals = k.exists ? (await warehouseTotals(env, kit)).filter((w) => w.physical !== 0 || w.available !== 0) : [];
  if (totals.length) {
    const info = await warehouseInfo(env, totals.map((w) => w.id)).catch(() => ({}));
    for (const w of totals) if (!w.name) w.name = info[w.id]?.name || null;
  }
  return { kit: { sku: kit, exists: k.exists, name: k.name, company: k.company ?? null, isKit: k.isKit, components: k.components },
    part: p ? { sku: part, exists: p.exists, name: p.name, company: p.company ?? null, isKit: p.isKit } : null,
    perKit, done: same, bins, warehouses: totals, problems, ok: problems.length === 0 && !same, assemblyOn: assembleOn(env) };
}
async function kitSetup(env, body) {
  if (!RUN_KV) throw needKv();
  const kit = String(body?.kit || "").trim(), part = String(body?.part || "").trim(), perKit = Number(body?.perKit);
  if (!kit) throw new HttpError(400, "kit is needed (the product to make a kit).");
  if (body?.preview) return { preview: true, ...(await kitSetupRead(env, kit, part, perKit)) };
  if (!assembleOn(env)) throw new HttpError(403, "Sellercloud writes are switched off. They turn on once ASSEMBLE_ENABLED is set to yes.");
  if (await isLocked("setupcall", kit)) return { saved: false, continue: true, message: "Still working on the last step.", state: body.state || {} };
  await lock("setupcall", kit, 60);
  const sb = { ...body, final: kit };
  let r;
  try {
    try { r = await kitSetupStep(env, sb, kit, part, perKit); }
    catch (e) {
      const s2 = await settleSwapOut(env, sb, null, e.message || String(e)).catch(() => null);
      if (s2 && s2.error) { const e2 = new HttpError(e.status || 502, s2.error); if (e.busy) e2.busy = e.busy; throw e2; }
      throw e;
    }
    r = await settleSwapOut(env, sb, r, null);
  } finally { await unlock("setupcall", kit); }
  // What Sellercloud shows now, for the Hub to show (reads only).
  try {
    r.recipe = await kitRecipe(env, kit);
    r.binsNow = (await productBins(env, kit)).bins.filter((b) => b.qty !== 0).map((b) => ({ bin: b.bin, qty: b.qty }));
  } catch { /* the answer stands without them */ }
  return r;
}
async function kitSetupStep(env, body, kit, part, perKit) {
  const state = {};
  const tag = `kit setup, monday item ${String(body.itemId || "").slice(0, 40) || "?"}`;
  const reply = (r) => ({ ...r, state: mergeState(body.state, state) });
  const job = await recGet("kitjob", kit, body);
  const out = await recGet("swapsk", kit, body);
  const k = await kitDefinition(env, kit, { final: true });
  if (!k.exists) return reply({ saved: false, error: `No product with SKU ${kit} in Sellercloud.` });
  if (k.isKit) {
    const same = k.components.length === 1 && k.components[0].sku.toLowerCase() === part.toLowerCase() && k.components[0].perKit === perKit;
    if (job) await recDel("kitjob", kit, state);
    if (same) return reply({ saved: true, message: `${kit} is now a kit of ${perKit} × ${part} in Sellercloud.` });
    const shows = k.components.map((c) => `${c.perKit} × ${c.sku}`).join(", ");
    if (!job && !out) return reply({ saved: false, error: `${kit} is already a kit (${shows}). Nothing was changed.` });
    return reply({ saved: false, error: `${kit} reads back as ${shows}, not ${perKit} × ${part}. Check its Kit tab in Sellercloud.` });
  }
  if (job) {
    const j = job.jobId ? await kitJob(env, job.jobId).catch(() => ({})) : {};
    if (j.error) { await recDel("kitjob", kit, state); return reply({ saved: false, error: `Setting ${kit}: Sellercloud said: ${String(j.error).slice(0, 300)}` }); }
    if (Date.now() - (job.at || 0) < KIT_WAIT_MS) return reply({ saved: false, continue: true, message: `Waiting for Sellercloud to show ${kit}'s kit.` });
    await recDel("kitjob", kit, state);
    return reply({ saved: false, pending: true, message: `Sellercloud hadn't shown ${kit}'s kit after 2 minutes.${j.said ? ` Import job ${job.jobId}: ${j.said.slice(0, 200)}.` : ""} Check its Kit tab in a minute, then press Set up again.` });
  }
  const read = await kitSetupRead(env, kit, part, perKit);
  if (!read.ok) return reply({ saved: false, error: read.problems.join(" ") || "Nothing to set up." });
  // Skustack bins out (saved first), FBA / FBA Interim / WFS to 0; each answers continue while it waits.
  const z = await emptyFinalForKit(env, kit, body, state, reply, null, tag, false);
  if (z) return z;
  const sent = await sendKit(env, { kit, part, perKit }, false);
  if (sent.error) return reply({ saved: false, error: `Setting ${kit}: ${sent.error}` });
  await swapOutSent(kit, body, state);
  await recSet("kitjob", kit, { jobId: sent.jobId, at: Date.now(), part, perKit }, state);
  return reply({ saved: false, continue: true, message: `Sent ${kit}'s kit (${perKit} × ${part}) to Sellercloud. Waiting for it to show.` });
}

async function disassemblePlan(env, body) {
  const sku = String(body.sku || "").trim(), qty = Number(body.qty), fromBin = String(body.fromBin || "").trim();
  const toBinIn = String(body.toBin || "").trim() || fromBin;
  if (!sku) throw new HttpError(400, "sku is needed.");
  const def = await kitDefinition(env, sku, { final: true });
  if (!def.exists) return { ok: false, problems: [`No product with SKU ${sku} in Sellercloud.`], sku };
  const out = { sku, name: def.name, isKit: def.isKit, components: def.components, fromBin, toBin: toBinIn, qty: qty > 0 ? qty : null,
    assemblyOn: assembleOn(env), problems: [], inFromBin: null, independent: null, dependency: null };
  if (!def.isKit) out.problems.push(`${sku} isn't a kit in Sellercloud, so there's nothing to break it into. Set up its kit parts in Sellercloud first.`);
  if (fromBin) {
    try { out.fromBin = await realBin(env, fromBin, "Takes from"); } catch (e) { out.problems.push(e.message); }
  } else out.problems.push("Pick the bin the packs come from.");
  if (toBinIn) { try { out.toBin = await realBin(env, toBinIn, "Puts into"); } catch (e) { out.problems.push(e.message); } }
  if (fromBin && !out.problems.length) out.inFromBin = await binQtyOf(env, sku, out.fromBin);
  if (!(qty > 0) || !Number.isInteger(qty)) out.problems.push("Enter how many to break down (a whole number).");
  else if (out.inFromBin != null && out.inFromBin < qty) out.problems.push(`Bin ${out.fromBin} has ${out.inFromBin} of ${sku}, fewer than ${qty}.`);
  if (def.isKit) {
    try { const dto = await kitToolLoad(env, sku); const o = Number(dto?.General?.InventoryDependentOption);
      out.independent = o === KIT_INDEPENDENT; out.dependency = o === KIT_INDEPENDENT ? "Independent" : DEP_NAMES[o] || null; } catch { out.independent = null; }
  }
  out.parts = def.components.map((c) => ({ ...c, total: qty > 0 ? c.perKit * qty : null }));
  out.ok = out.problems.length === 0 && out.assemblyOn;
  if (!out.assemblyOn) out.problems.push("Sellercloud writes are switched off (ASSEMBLE_ENABLED).");
  return out;
}

async function disassembleLog(entry) {
  const list = (await readRec("dislog", "all")) || [];
  list.unshift(entry);
  await putRec("dislog", "all", list.slice(0, 200));
}

// Reads the bins again for a sent disassemble and settles its record (never sends anything).
async function disassembleCheck(env, runId, waitMs = 0) {
  const rec = await readRec("disrun", runId);
  if (!rec) return { found: false };
  if (rec.state === "done" || rec.state === "failed") return { found: true, ...rec };
  const read = async () => {
    const kit = await binQtyOf(env, rec.sku, rec.fromBin);
    const parts = {};
    await pool(rec.parts, 3, async (p) => { parts[p.sku] = await binQtyOf(env, p.sku, rec.toBin); });
    return { kit, parts };
  };
  const until = Date.now() + waitMs;
  let after = await read();
  const movedOf = (a) => rec.before.kit - a.kit === rec.qty && rec.parts.every((p) => a.parts[p.sku] - rec.before.parts[p.sku] === p.perKit * rec.qty);
  const nothingOf = (a) => a.kit === rec.before.kit && rec.parts.every((p) => a.parts[p.sku] === rec.before.parts[p.sku]);
  while (!movedOf(after) && Date.now() < until && !timeUp()) { await sleep(4000); after = await read(); }
  rec.after = after; rec.checkedAt = Date.now();
  if (movedOf(after)) {
    rec.state = "done"; rec.message = `Broke down ${rec.qty} × ${rec.sku} from bin ${rec.fromBin} into ${rec.parts.map((p) => `${p.perKit * rec.qty} × ${p.sku}`).join(", ")} in bin ${rec.toBin}.` +
      (await restoreAll(env, [rec.sku], `disassemble ${runId}`));
  } else if (rec.error && nothingOf(after) && Date.now() - rec.sentAt > 60_000) {
    rec.state = "failed"; rec.message = `Sellercloud didn't break down ${rec.sku}. It said: ${rec.error}`;
  } else {
    rec.state = "checking";
    rec.message = `Sellercloud hasn't shown the break-down in the bins yet (bin ${rec.fromBin}: ${after.kit} of ${rec.sku}, was ${rec.before.kit}). Nothing will be sent again.`;
  }
  await putRec("disrun", runId, rec);
  if (rec.state !== "checking" && !rec.logged) {
    rec.logged = true; await putRec("disrun", runId, rec);
    await disassembleLog({ runId, at: rec.sentAt, by: rec.by, sku: rec.sku, name: rec.name, qty: rec.qty, fromBin: rec.fromBin, toBin: rec.toBin,
      parts: rec.parts.map((p) => ({ sku: p.sku, qty: p.perKit * rec.qty })), itemId: rec.itemId, state: rec.state, message: rec.message }).catch(() => {});
  }
  return { found: true, ...rec };
}

async function disassembleRun(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Sellercloud writes are switched off. They turn on once ASSEMBLE_ENABLED is set to yes.");
  if (!RUN_KV) throw needKv();
  const runId = String(body.runId || "").trim();
  if (!/^[\w-]{8,64}$/.test(runId)) throw new HttpError(400, "runId is needed.");
  // The same press again (double click, retry after no answer): never a second call, only a fresh read.
  if (await readRec("disrun", runId)) return await disassembleCheck(env, runId, 8000);
  const plan = await disassemblePlan(env, body);
  if (!plan.ok) throw Object.assign(new HttpError(409, plan.problems.join(" ") || "This break-down can't run."), { plan });
  const sku = plan.sku;
  if (await isLocked("disasm-sku", sku)) throw new HttpError(409, `${sku} is already being broken down. Wait a minute.`);
  await lock("disasm-sku", sku, 120);
  try {
    // Sellercloud only breaks down Independent kits: switch it first (empties and puts back its bins if needed).
    const ind = await ensureIndependent(env, sku, `disassemble ${runId}`);
    if (!ind.ok) throw new HttpError(409, ind.error || `${sku} couldn't be changed to an Independent kit.`);
    const before = { kit: await binQtyOf(env, sku, plan.fromBin), parts: {} };
    if (before.kit < plan.qty) throw new HttpError(409, `Bin ${plan.fromBin} now has ${before.kit} of ${sku}, fewer than ${plan.qty}. Nothing was broken down.`);
    await pool(plan.components, 3, async (c) => { before.parts[c.sku] = await binQtyOf(env, c.sku, plan.toBin); });
    const rec = { runId, sku, name: plan.name, qty: plan.qty, fromBin: plan.fromBin, toBin: plan.toBin, parts: plan.components.map((c) => ({ sku: c.sku, name: c.name, perKit: c.perKit })),
      before, by: body.userName || body.userId || null, itemId: body.itemId || null, sentAt: Date.now(), state: "sending", error: null, switched: ind.changed || null };
    await putRec("disrun", runId, rec);
    try {
      await soapCall(env, SOAP_DISASSEMBLE,
        `<KitParentProductID>${xmlEsc(sku)}</KitParentProductID>` +
        `<QtyToDisAssemble>${plan.qty}</QtyToDisAssemble>` +
        `<DisAssembleIntoWarehouseID>${assembleWarehouse(env)}</DisAssembleIntoWarehouseID>` +
        `<DestinationBinName>${xmlEsc(plan.toBin)}</DestinationBinName>` +
        `<OriginalBinName>${xmlEsc(plan.fromBin)}</OriginalBinName>` +
        (await expiryXml(env, SOAP_DISASSEMBLE)));
    } catch (e) { rec.error = e.message || String(e); }
    rec.state = "checking";
    await putRec("disrun", runId, rec);
    return await disassembleCheck(env, runId, rec.error ? 8000 : 40000);
  } finally { await unlock("disasm-sku", sku); }
}

// A split run in the background queue: every card of the run checked, marked and registered under the one job.
async function startSplitJob(env, body, outs) {
  const itemId = String(body.itemId).trim();
  const fromBin = String(body.fromBin || "").trim();
  if (!fromBin) throw new HttpError(400, "fromBin is needed.");
  for (const o of outs) {
    const a = await jobCall(env, "/active", { itemId: o.itemId });
    if (a.active) {
      const runMain = String(a.job?.itemId || "").toLowerCase();
      if (runMain && outs.some((x) => x.itemId.toLowerCase() === runMain)) return { job: a.job, existing: true };
      throw Object.assign(new HttpError(409, `Card ${o.itemId} is already in another kit run that hasn't finished.`), { job: a.job });
    }
  }
  // Dec 4: a split run that stopped part way and was cleared before Clear also forgot the stopped job kept
  // refusing every new Run with the old stop. A stop only blocks while one of its parts isn't settled.
  await forgetSettledSplitStop(env, itemId, outs);
  for (const o of outs) {
    const m = await splitOf(o.itemId);
    if (o.main) { if (m) throw new HttpError(409, `Card ${o.itemId} is part of the split run on card ${m}.`); continue; }
    if (m && m.toLowerCase() !== itemId.toLowerCase()) throw new HttpError(409, `Card ${o.itemId} is part of the split run on card ${m}.`);
    if (!m && (await itemStarted(o.itemId))) throw new HttpError(409, `Card ${o.itemId} already has run records of its own. Check Sellercloud and clear that card first.`);
  }
  await realBin(env, binName(fromBin), "From");
  for (const b of new Set(outs.map((o) => o.toBin.toLowerCase()))) await realBin(env, binName(outs.find((o) => o.toBin.toLowerCase() === b).toBin), "To");
  const clean = splitBody({ ...body }, outs); delete clean.state;
  const plan = await splitPlan(env, await withRunPer(clean), outs);
  if (!(await itemStarted(itemId)) && plan.problems.length) throw Object.assign(new HttpError(409, plan.problems.join(" ")), { plan });
  // Every other card of the run points at the main card from here on, until the main card is cleared.
  for (const o of outs) if (!o.main) await durable.put(lockKey("splitof", o.itemId), itemId);
  const r = await jobCall(env, "/add", {
    itemId, itemIds: outs.map((o) => o.itemId), body: clean, mode: "single", final: outs[0].final, finals: outs.map((o) => o.final),
    outputs: outs, sources: isMix(body) ? listParam(body.sources) : [String(body.source || "").trim()], fromBin, toBin: outs[0].toBin, produced: plan.produced,
    startedBy: body.userId || body.startedBy || null, steps: jobStepsFrom(plan),
  });
  if (r.status !== 200) throw Object.assign(new HttpError(r.status, r.error || "Couldn't start the run."), { job: r.job });
  return { job: r.job, existing: !!r.existing };
}

async function setupProduction(env, body) {
  if (!RUN_KV) throw needKv();
  if (body?.outputs != null) throw new HttpError(400, "Split runs go through the background run (POST /assemble/job).");
  await splitGuard(body?.itemId);
  // One setup call at a time per final kit, so two quick presses can't both empty the source.
  const key = String(body.final || body.source || "").trim();
  if (key && (await isLocked("setupcall", key))) return { saved: false, continue: true, message: "Still working on the last step.", state: body.state || {} };
  if (key) await lock("setupcall", key, 60);
  try {
    let r;
    try { r = isMix(body) ? await mixSetupStep(env, await withMixRun(body)) : await setupStep(env, await withRunPer(body)); }
    catch (e) {
      // A swap's stock that was taken out goes back even when the call broke; then the error goes on as before.
      const s2 = await settleSwapOut(env, body, null, e.message || String(e)).catch(() => null);
      if (s2 && s2.error) { const e2 = new HttpError(e.status || 502, s2.error); if (e.busy) e2.busy = e.busy; throw e2; }
      throw e;
    }
    return await settleSwapOut(env, body, r, null);
  } finally { if (key) await unlock("setupcall", key); }
}
async function setupStep(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Sellercloud writes are switched off. They turn on once ASSEMBLE_ENABLED is set to yes.");
  const state = {};   // records changed in this call, echoed to the Hub
  const sourceSku = String(body.source || "").trim();
  const tag = `monday item ${String(body.itemId || "").slice(0, 40) || "?"}`;
  const reply = (r) => ({ ...r, state: mergeState(body.state, state) });

  // 1. The source was emptied to make it a kit: carry that on until its stock is back.
  const cz = await continueZeroed(env, sourceSku, body, state, reply, tag, async () => {
    const plan = await productionPlan(env, body);
    return plan.steps.find((x) => x.step === "source kit")?.want || null;
  });
  if (cz) return cz;

  // 2. Nothing in progress for the source: work from the plan.
  const plan = await productionPlan(env, body);
  const blocking = plan.problems.filter((p) => !/^Bin .* has no |^Pick the From bin|kits need .* bin|kits need .* units|At most \d+ kit|^The numbers don't match|^The bin gives/.test(p));
  if (blocking.length) return reply({ saved: false, error: blocking.join(" "), plan });
  const todo = plan.steps.filter((x) => ["create", "set"].includes(x.action));

  // A kit (without stock) already sent: wait for it to show.
  for (const x of plan.steps.filter((y) => (y.step === "source kit" || y.step === "final kit") && y.action === "set")) {
    const kit = x.step === "source kit" ? plan.source.sku : plan.final.sku;
    const job = await recGet("kitjob", kit, body);
    if (!job) continue;
    const j = job.jobId ? await kitJob(env, job.jobId).catch(() => ({})) : {};
    if (j.error) { await recDel("kitjob", kit, state); return reply({ saved: false, error: `Setting ${kit}: Sellercloud said: ${String(j.error).slice(0, 300)}`, plan }); }
    if (Date.now() - (job.at || 0) < KIT_WAIT_MS) return reply({ saved: false, continue: true, message: `Waiting for Sellercloud to show ${kit}'s kit.`, plan });
    // A changed recipe sent with "overwrite existing kits" that didn't show: send it once more the other way
    // (Sellercloud's help says its import revises an existing part's qty either way).
    if (x.state === "to change" && job.overwrite && !job.retried && x.want) {
      const r2 = { kit, part: x.want.sku, perKit: x.want.perKit };
      const sent2 = await sendKit(env, r2, false);
      if (sent2.error) { await recDel("kitjob", kit, state); return reply({ saved: false, error: `Changing ${kit}'s recipe: ${sent2.error}`, plan }); }
      await recSet("kitjob", kit, { jobId: sent2.jobId, at: Date.now(), part: r2.part, perKit: r2.perKit, overwrite: false, retried: true }, state);
      return reply({ saved: false, continue: true, message: `Sellercloud hadn't shown ${kit}'s new recipe yet, so I sent it once more. Waiting for it to show.`, plan });
    }
    if (x.state === "to swap" && job.swap && x.want) {
      const sw = await swapFinish(env, kit, [{ sku: x.want.sku, perKit: x.want.perKit }], job, state, tag);
      if (sw) return reply({ ...sw, plan });
    }
    await recDel("kitjob", kit, state);
    const logs = await jobLogs(env, job.jobId);
    if (x.state === "to swap")
      return reply({ saved: false, error: `Sellercloud shows ${kit}'s recipe as ${swapText(x.current || [])}, not ${x.want ? `${x.want.perKit} ${x.want.sku}` : "the new recipe"} per kit, after the swap. Nothing was broken down or assembled.${j.said ? ` Import job ${job.jobId}: ${j.said.slice(0, 200)}.` : ""}${logText(logs)} Check its Kit tab, then press Assemble again.`, jobLog: logs, plan });
    if (x.state === "to change")
      return reply({ saved: false, error: `Sellercloud still shows ${kit}'s recipe as ${x.recipeFrom}, not ${x.recipeTo} ${x.want?.sku || ""} per kit, after sending the change twice. Nothing was broken down or assembled.${j.said ? ` Import job ${job.jobId}: ${j.said.slice(0, 200)}.` : ""}${logText(logs)} You can change it in its Kit tab, then press Run again.`, jobLog: logs, plan });
    return reply({ saved: false, pending: true, message: `Sellercloud hadn't shown ${kit}'s kit after 2 minutes.${j.said ? ` Import job ${job.jobId}: ${j.said.slice(0, 200)}.` : ""}${logText(logs)} Check its Kit tab in a minute, then press Run again.`, jobLog: logs, plan });
  }
  // Kits that showed up: clear their records.
  for (const x of plan.steps.filter((y) => (y.step === "source kit" || y.step === "final kit") && y.action === "skip")) {
    const kit = x.step === "source kit" ? plan.source.sku : plan.final.sku;
    if (await recGet("kitjob", kit, body)) await recDel("kitjob", kit, state);
  }
  if (!todo.length) return reply({ saved: true, unchanged: true, message: "Everything is set up in Sellercloud.", plan });

  // One write per call, in order: the 0.1 product, the source kit, the final kit.
  const b = plan.steps.find((x) => x.step === "0.1 product");
  if (b && b.action === "create") {
    const type = plan.source.productType;
    if (!type) return reply({ saved: false, error: "Couldn't tell the source's product type, so I didn't create the 0.1 product.", plan });
    if (!(await findProduct(env, b.sku))) {
      if (await isLocked("creating", b.sku)) return reply({ saved: false, continue: true, message: `Waiting for Sellercloud to show ${b.sku}.`, plan });
      await lock("creating", b.sku, 120);
      await scPost(env, "/Products", { CompanyId: warehouseCompanyId(env) || 317, ProductSKU: b.sku, ProductName: b.sku, ProductTypeName: type });
    }
    return reply({ saved: false, continue: true, message: `Created ${b.sku}.`, plan });
  }
  const rows = plan.steps.filter((x) => (x.step === "source kit" || x.step === "final kit") && x.action === "set")
    .map((x) => ({ kit: x.step === "source kit" ? plan.source.sku : plan.final.sku, part: x.want.sku, perKit: x.want.perKit,
      change: x.state === "to change" ? { from: x.recipeFrom, to: x.recipeTo } : null, swap: x.state === "to swap" ? { from: x.recipeFrom } : null }));
  if (rows.some((r) => !Number.isInteger(r.perKit) || r.perKit < 1)) return reply({ saved: false, error: "A kit qty isn't a whole number.", plan });
  rows.sort((p, q) => (p.kit === plan.source.sku ? 0 : 1) - (q.kit === plan.source.sku ? 0 : 1));
  const r = rows[0];
  const emptyStep = plan.steps.find((x) => x.step === "empty source");
  if (r.kit === plan.source.sku && emptyStep) {
    // Sellercloud won't make a product with stock a kit: save what comes out first, then bring it to 0.
    return reply({ ...(await emptySourceForKit(env, r, emptyStep, state, tag)), plan });
  }
  if (r.change) {
    const e = await editKitParts(env, r.kit, [{ sku: r.part, perKit: r.perKit }], `Recipe for this run (${tag})`);
    if (e.ok) return reply({ saved: false, continue: true, message: `Changed ${r.kit}'s recipe in Sellercloud: ${r.change.from} → ${r.change.to} ${r.part} per kit.`, plan });
    if (e.error) return reply({ saved: false, critical: !!e.critical, error: `Changing ${r.kit}'s recipe: ${e.error} Nothing was broken down or assembled.`, plan });
  }
  if (r.swap) {
    const z = await emptyFinalForKit(env, r.kit, body, state, reply, plan, tag, true); if (z) return z;
    const sentS = await sendKit(env, { kit: r.kit, part: r.part, perKit: r.perKit }, true);
    if (sentS.error) return reply({ saved: false, error: `Swapping ${r.kit}'s recipe: ${sentS.error} Nothing was broken down or assembled.`, plan });
    await swapOutSent(r.kit, body, state);
    await recSet("kitjob", r.kit, { jobId: sentS.jobId, at: Date.now(), part: r.part, perKit: r.perKit, overwrite: true, swap: true }, state);
    return reply({ saved: false, continue: true, message: `Sent ${r.kit}'s new recipe to Sellercloud (${swapText(r.swap.from)} → ${r.perKit} ${r.part} per kit). Waiting for it to show.`, plan });
  }
  // The final's first recipe and the source's kit both need FBA, FBA Interim and WFS at 0 first (Dec 10: source too).
  if (!r.change) { const z = await emptyFinalForKit(env, r.kit, body, state, reply, plan, tag); if (z) return z; }
  const sent = await sendKit(env, { kit: r.kit, part: r.part, perKit: r.perKit }, !!r.change);
  if (sent.error) return reply({ saved: false, error: `${r.change ? "Changing" : "Setting"} ${r.kit}${r.change ? "'s recipe" : ""}: ${sent.error}`, plan });
  await swapOutSent(r.kit, body, state); // Dec 21: stock taken out for this goes back once the kit shows
  await recSet("kitjob", r.kit, { jobId: sent.jobId, at: Date.now(), part: r.part, perKit: r.perKit, overwrite: !!r.change }, state);
  return reply({ saved: false, continue: true, message: r.change
    ? `Sent ${r.kit}'s new recipe to Sellercloud (${r.change.from} → ${r.change.to} ${r.part} per kit). Waiting for it to show.`
    : `Sent ${r.kit}'s kit to Sellercloud. Waiting for it to show.`, plan });
}
function mergeState(prev, now) {
  const out = {};
  for (const kind of new Set([...Object.keys(prev || {}), ...Object.keys(now || {})])) {
    out[kind] = { ...((prev || {})[kind] || {}), ...((now || {})[kind] || {}) };
    for (const k of Object.keys(out[kind])) if (out[kind][k] == null) delete out[kind][k];
  }
  return out;
}
// One Kits import, sent and its job checked once (no waiting). { jobId } or { error }.
// overwrite: true to change an existing kit's qty (Shragy, Nov 19: Sellercloud lets him change a stocked kit's recipe).
async function sendKit(env, r, overwrite = false) {
  const res = await scPost(env, "/Catalog/Imports/Kits", {
    Format: 1, FileContents: b64(kitCsv([r])), FileExtension: ".csv", Metadata: { OverwriteExistingKits: !!overwrite },
  });
  const jobId = importJobId(res);
  if (!jobId) return { jobId: null };
  await sleep(2000);
  const j = await kitJob(env, jobId).catch(() => ({}));
  if (j.error) return { jobId, error: `Sellercloud said: ${String(j.error).slice(0, 300)}` };
  return { jobId };
}

// ── The web Kit tab's own calls on the delta host (Nov 23) ──
// Sign-in: POST {delta}/api/token with the worker's Sellercloud login (same body as the REST sign-in); the token is kept
// like the REST one (KV, until shortly before it expires) and is never shown or logged.
const DELTA_TOKEN_KEY = "sc-delta-token-v1";
let deltaToken = null;
async function deltaBase(env) {
  const code = new URL(await getBase(env)).hostname.split(".")[0];   // e.g. lgd
  return (env.SC_DELTA_URL || `https://${code}.delta.sellercloud.com`).trim().replace(/\/+$/, "");
}
async function deltaGetToken(env) {
  if (deltaToken && deltaToken.expiresAt > Date.now() + 60_000) return deltaToken.value;
  const kept = await sharedGet(env, DELTA_TOKEN_KEY);
  if (kept?.value && kept.expiresAt > Date.now() + 60_000) return (deltaToken = kept).value;
  if (!env.SC_USERNAME || !env.SC_PASSWORD) throw new HttpError(500, "SC_USERNAME or SC_PASSWORD is not set.");
  subrequests++; scCalls++;
  const r = await fetch((await deltaBase(env)) + "/api/token", {
    method: "POST", redirect: "manual", headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ Username: env.SC_USERNAME, Password: env.SC_PASSWORD }),
  });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  if (!r.ok || !j?.access_token) throw new HttpError(502, `Sellercloud's Kit tab sign-in failed (${r.status}).${j?.error_description || j?.Message ? " Sellercloud said: " + String(j.error_description || j.Message).slice(0, 200) : ""}`);
  const secs = Number(j.expires_in) > 0 ? Number(j.expires_in) : 1500;
  deltaToken = { value: j.access_token, expiresAt: Date.now() + secs * 1000 };
  await sharedPut(env, DELTA_TOKEN_KEY, deltaToken, secs - 120);
  return deltaToken.value;
}
// Only these Kit tab calls; Save is a write and needs ASSEMBLE_ENABLED = yes.
const KITTOOL_READS = new Set(["Load", "GetKitAssemblies"]);
async function kitTool(env, action, body) {
  const write = action === "Save";
  if (!write && !KITTOOL_READS.has(action)) throw new HttpError(500, `KitTool/${action} is not allowed.`);
  if (write && !assembleOn(env)) throw new HttpError(403, "Kit assembly is switched off.");
  const url = (await deltaBase(env)) + "/api/Toolbox/Product/KitTool/" + action;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await deltaGetToken(env);
    subrequests++; scCalls++;
    const r = await fetch(url, {
      method: "POST", redirect: "manual",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
      body: JSON.stringify(body),
    });
    // A refused token: sign in again once (reads and Save alike; a 401 means nothing was done).
    if (r.status === 401 && attempt === 0) { deltaToken = null; await sharedDel(env, DELTA_TOKEN_KEY); continue; }
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    if (!r.ok) throw new HttpError(502, `Sellercloud's Kit tab ${action} failed (${r.status}). ${(j ? kitToolSaid(j) : text.replace(/\s+/g, " ")).slice(0, 300)}`);
    if (!j) throw new HttpError(502, `Sellercloud's Kit tab ${action} didn't answer with data.`);
    return j;
  }
}
const kitToolSaid = (j) => [j?.Notification?.Title, j?.Notification?.Message, j?.Message, j?.ExceptionMessage].filter(Boolean).join(": ");
async function kitToolLoad(env, kit) {
  const j = await kitTool(env, "Load", { Id: kit });
  const dto = j?.Data?.DTO || j?.Data?.Dto || null;
  if (!dto || !Array.isArray(dto.Items)) throw new HttpError(502, `Sellercloud's Kit tab didn't load ${kit}.${kitToolSaid(j) ? " " + kitToolSaid(j) : ""}`);
  return dto;
}
const kitToolParts = (dto) => (dto.Items || []).map((i) => ({ sku: String(i.ChildProductID || ""), perKit: Number(i.Qty) || 0 })).filter((x) => x.sku);

// Changes the qty of parts a kit already has, the way the web Kit tab does: Load the kit, change only those parts' Qty
// (and the item count), leave every other field as loaded, Save, then Load again. Goes on only when the kit reads back
// with exactly the same parts and the new qtys. Never adds or drops a part: a recipe with a new or missing part goes
// through the import. { unsupported } when the parts differ; { ok, got } or { error, got } otherwise.
async function editKitParts(env, kit, want, note, opts = {}) {
  const lc = (x) => String(x).toLowerCase();
  const same = (a, b) => a.length === b.length && b.every((w) => a.some((c) => lc(c.sku) === lc(w.sku)));
  const exact = (got) => same(got, want) && want.every((w) => got.find((x) => lc(x.sku) === lc(w.sku)).perKit === w.perKit);
  const show = (got) => got.map((x) => `${x.perKit} ${x.sku}`).join(" + ") || "no parts";
  const dto = await kitToolLoad(env, kit);
  const cur = kitToolParts(dto);
  // opts.drop: every new part is already there; the extra (old) parts are left out of the Save.
  const dropping = !!opts.drop && want.every((w) => cur.some((c) => lc(c.sku) === lc(w.sku))) && cur.length > want.length;
  if (!same(cur, want) && !dropping) return { unsupported: true, reason: "parts differ" };
  if (dropping) dto.Items = dto.Items.filter((it) => want.some((w) => lc(w.sku) === lc(it.ChildProductID)));
  if (exact(cur)) return { ok: true, got: cur };
  if (new Set(cur.map((x) => lc(x.sku))).size !== cur.length) return { error: `${kit} has a part listed twice in its Kit tab; fix it there first.`, got: cur };

  // The Kit tab sends its kit assemblies list with Save; read it the same way when Load doesn't carry it.
  if (!("KitAssemblies" in dto)) {
    try {
      const a = await kitTool(env, "GetKitAssemblies", { Id: kit });
      const list = Array.isArray(a?.Data) ? a.Data : Array.isArray(a?.Data?.DTO) ? a.Data.DTO : Array.isArray(a?.Data?.Items) ? a.Data.Items : null;
      if (list) dto.KitAssemblies = list;
    } catch {}
  }
  for (const it of dto.Items) {
    const w = want.find((x) => lc(x.sku) === lc(it.ChildProductID));
    if (!w || (Number(it.Qty) || 0) === w.perKit) continue;
    it.Qty = String(w.perKit);               // the Kit tab sends an edited qty as text
    if (it.RowStatus == null) it.RowStatus = 0;
  }
  if (dto.General && typeof dto.General === "object")
    dto.General.ItemCount = dto.Items.reduce((n, it) => n + (Number(it.Qty) || 0), 0);

  let saved;
  try { saved = await kitTool(env, "Save", { ToolParameters: { Id: kit }, Dto: dto }); }
  catch (e) { return { error: `Sellercloud refused the new recipe: ${e.message}`, got: cur }; }
  if (saved?.Success === false) return { error: `Sellercloud refused the new recipe: ${kitToolSaid(saved) || "no reason given"}.`, got: cur };

  let got = [];
  for (let i = 0; i < 5; i++) {
    if (i) await sleep(2000);
    got = kitToolParts(await kitToolLoad(env, kit));
    if (exact(got)) return { ok: true, got };
  }
  return { error: `${kit} reads back as ${show(got)} after the save${kitToolSaid(saved) ? ` (Sellercloud said: ${kitToolSaid(saved)})` : ""}.`, got };
}

// After a swap import has had its wait: when Sellercloud added the new part(s) but kept an old one, drop the old one
// through the Kit tab (Load, Save without it, Load again; exact read-back or stop). null = nothing to do here (the
// caller reports what Sellercloud shows); otherwise a reply body. Never assembles anything.
async function swapFinish(env, kit, want, job, state, tag) {
  if (job.dropped) return null;
  let e;
  try { e = await editKitParts(env, kit, want, `Recipe swap (${tag})`, { drop: true }); }
  catch (err) { return { saved: false, error: `Swapping ${kit}'s recipe: ${err.message || err} Nothing was broken down or assembled.` }; }
  if (e.unsupported) return null;
  await recSet("kitjob", kit, { ...job, dropped: true }, state);
  if (e.ok) return { saved: false, continue: true, message: `Swapped ${kit}'s recipe in Sellercloud: now ${swapText(e.got)} per kit.` };
  return { saved: false, critical: !!e.critical, error: `Swapping ${kit}'s recipe: ${e.error} Nothing was broken down or assembled.` };
}

// Dec 3 (Shragy: "when a kit is a all component it should change it and finish it if it has inventory then empty if
// needed and then put back"). Sellercloud only assembles Independent kits (ERROR 4001 "... is not independent kit").
// Right before an assembly, a final kit set to All Components or Main Component is switched to Independent with the
// web Kit tab's own Save (General.InventoryDependentOption: 0 Independent, 1 Main Component, 2 All Components;
// developer.sellercloud.com "Inventory Dependant Option Type"). Every other field is sent back as loaded. If it won't
// switch while it has stock in Skustack bins: the bins are saved in a record first, emptied, the kit is switched, and
// exactly that stock is put back (an interrupted try is put back on the next call).
// Dec 16 (Shragy: "whenever you cant make a kit because its a all component change it to independent and after the kit
// change it back to all component"): the option it had is saved ("depback") before the switch, and once the run is
// done restoreDependency() switches it back the same way. If Sellercloud won't take the stock back while it's All
// Components, it's switched to Independent again and the stock put back, so nothing is ever lost.
const KIT_INDEPENDENT = 0;
const DEP_NAMES = { 0: "Independent", 1: "Main Component", 2: "All Components" };
async function setKitDependency(env, kit, target, tag, before) {
  const toName = DEP_NAMES[target] || `dependency option ${target}`;
  const toInd = target === KIT_INDEPENDENT;
  const stopped = toInd ? "so I didn't assemble it" : `so it stays Independent`;
  const putBackRec = async () => {
    const rec = await readRec("indzero", kit);
    if (!rec || !Array.isArray(rec.bins)) return null;
    const back = await putBackChecked(env, kit, rec.bins, `Put back after changing ${kit}'s inventory dependency (${tag})`);
    if (!back.failed.length) await durable.delete(lockKey("indzero", kit)).catch(() => {});
    return back;
  };
  const show = (f) => f.map((x) => `bin ${x.bin} should have ${x.qty}, shows ${x.now}`).join(", ");
  const earlier = await putBackRec();
  if (earlier?.failed.length) return { critical: true, error: `IMPORTANT: ${kit} was emptied by an earlier try to change its inventory dependency and isn't back in full. Put back by hand: ${show(earlier.failed)}.` };
  const load = async () => { const dto = await kitToolLoad(env, kit); return { dto, opt: Number(dto?.General?.InventoryDependentOption) }; };
  const first = await load();
  if (first.opt === target) return { ok: true };
  if (!Number.isFinite(first.opt) || !first.dto.General) return { error: `Couldn't read ${kit}'s inventory dependency from its Kit tab, ${stopped}.` };
  if (first.dto.IsPinCodeRequiredForChangeInventoryDependencyOption)
    return { error: `Sellercloud asks for a PIN to change ${kit} to ${toName}. Change "Inventory Dependency On" to ${toName} in its Kit tab${toInd ? ", then try again" : ""}.` };
  const was = DEP_NAMES[first.opt] || `dependency option ${first.opt}`;
  if (before) await before(first.opt);
  const trySave = async (want) => {
    const { dto } = await load();
    if (!("KitAssemblies" in dto)) {
      try {
        const a = await kitTool(env, "GetKitAssemblies", { Id: kit });
        const list = Array.isArray(a?.Data) ? a.Data : Array.isArray(a?.Data?.DTO) ? a.Data.DTO : Array.isArray(a?.Data?.Items) ? a.Data.Items : null;
        if (list) dto.KitAssemblies = list;
      } catch {}
    }
    dto.General.InventoryDependentOption = want;
    let saved = null, said = null;
    try { saved = await kitTool(env, "Save", { ToolParameters: { Id: kit }, Dto: dto }); } catch (e) { said = e.message || String(e); }
    if (saved?.Success === false) said = kitToolSaid(saved) || "no reason given";
    for (let i = 0; i < 5; i++) {
      if (i) await sleep(2000);
      if ((await load()).opt === want) return { ok: true };
      if (said) break;
    }
    return { said: said || kitToolSaid(saved) || "it still reads the same after saving" };
  };
  const why = toInd ? " so it can be assembled" : " now that the kit is done";
  let r = await trySave(target);
  if (r.ok) return { ok: true, from: first.opt, changed: `Changed ${kit} from ${was} to ${toName}${why}.` };
  // It has stock: empty its Skustack bins, switch it, put exactly that back.
  const bins = (await productBins(env, kit)).bins.filter((b) => b.qty !== 0).map((b) => ({ bin: b.bin, qty: b.qty }));
  if (!bins.length || bins.some((b) => b.qty < 0))
    return { error: `Sellercloud didn't change ${kit} from ${was} to ${toName} (${String(r.said).slice(0, 200)}), ${stopped}.${bins.length ? "" : " It has no stock in Skustack bins to take out first."}${toInd ? " Change it in its Kit tab, then try again." : ""}` };
  await putRec("indzero", kit, { bins, at: Date.now() });
  for (const b of bins) {
    const a = await adjustBinBy(env, kit, b.bin, -b.qty, `Emptied to change ${kit} to ${toName}; put back right after (${tag})`);
    if (!a.ok) {
      const back = await putBackRec();
      if (back?.failed.length) return { critical: true, error: `IMPORTANT: emptying ${kit} failed part way and it isn't back in full. Put back by hand: ${show(back.failed)}.` };
      return { error: `Couldn't take ${kit} out of bin ${b.bin} to change it to ${toName}${a.error ? ": " + a.error : ""}. Its stock is back, ${stopped}.` };
    }
  }
  r = await trySave(target);
  let back = await putBackRec();
  const total = bins.reduce((t, b) => t + b.qty, 0);
  if (back?.failed.length && r.ok && !toInd) {
    // Sellercloud wouldn't take the stock back while it's All Components: make it Independent again and put it back.
    const again = await trySave(KIT_INDEPENDENT);
    back = await putBackRec();
    if (!back?.failed.length && again.ok)
      return { error: `Sellercloud wouldn't take ${kit}'s ${total} back while it's ${toName}, so I left it Independent with its ${total} back in its bins.` };
  }
  if (back?.failed.length) return { critical: true, error: `IMPORTANT: ${kit} was emptied to change it to ${toName} and isn't back in full. Put back by hand: ${show(back.failed)}.` };
  if (!r.ok) return { error: `Sellercloud didn't change ${kit} from ${was} to ${toName} even with its stock out (${String(r.said).slice(0, 200)}). Its ${total} are back, ${stopped}.${toInd ? " Change it in its Kit tab, then try again." : ""}` };
  return { ok: true, from: first.opt, changed: `Changed ${kit} from ${was} to ${toName}${why} (its ${total} in stock were taken out and put back).` };
}
// { ok, changed? } or { error, critical? }. Saves the option it had, for restoreDependency after the run.
async function ensureIndependent(env, kit, tag) {
  return setKitDependency(env, kit, KIT_INDEPENDENT, tag, async (opt) => {
    if (opt !== KIT_INDEPENDENT && !(await readRec("depback", kit))) await putRec("depback", kit, { opt, at: Date.now(), tag });
  });
}
// After a run is done: back to the option it had before ensureIndependent switched it. A note for the message, or null.
async function restoreDependency(env, kit, tag) {
  if (!kit) return null;
  const rec = await readRec("depback", kit).catch(() => null);
  const opt = Number(rec?.opt);
  if (!rec || !Number.isFinite(opt) || opt === KIT_INDEPENDENT) return null;
  let r;
  try { r = await setKitDependency(env, kit, opt, tag); } catch (e) { r = { error: `Couldn't change ${kit} back to ${DEP_NAMES[opt] || opt}: ${e.message || e}` }; }
  if (!r.critical) await durable.delete(lockKey("depback", kit)).catch(() => {});
  return r.ok ? r.changed || null : r.error;
}
async function restoreAll(env, kits, tag) {
  const notes = [];
  for (const k of [...new Set(kits.filter(Boolean).map((x) => String(x).trim()))]) {
    const n = await restoreDependency(env, k, tag);
    if (n) notes.push(n);
  }
  return notes.length ? " " + notes.join(" ") : "";
}

// An assembly record for one group: none, confirmed, pending (sent, Sellercloud not showing it yet) or bad.
// A pending one is confirmed here once the stock shows it.
async function confirmAsm(env, key) {
  const hit = await durable.match(doneKey(key));
  if (!hit) return { state: "none" };
  let rec = null;
  try { rec = JSON.parse(await hit.text()); } catch { rec = null; }
  if (rec?.recipeUsed) return { state: "bad", rec, message: `Sellercloud assembled ${rec.qty} × ${rec.sku} with its recipe qty, not this run's qty per kit, so the rest wasn't assembled. Check the bin before going on.` };
  if (!rec || rec.confirmed !== false) return { state: "confirmed", rec };
  const kitNow = (await whQty(env, rec.sku)).physical;
  let partsOk = true;
  for (const p of rec.parts || []) {
    const now = rec.partsBy === "bin" && rec.fromBin ? await binQtyOf(env, p.sku, rec.fromBin) : (await whQty(env, p.sku)).physical;
    partsOk = partsOk && Math.abs(p.before - now - p.need) < 0.0005;
  }
  if (kitNow - rec.kitBefore === rec.qty && partsOk) {
    await durable.put(doneKey(key), new Response(JSON.stringify({ ...rec, confirmed: true }), { headers: { "cache-control": "max-age=2592000" } }));
    return { state: "confirmed", rec };
  }
  if (Date.now() - (rec.at || 0) < 180000) return { state: "pending", rec, message: `Waiting for Sellercloud to show the assembly of ${rec.qty} × ${rec.sku}.` };
  return { state: "bad", rec, message: `Sellercloud still doesn't show the assembly of ${rec.qty} × ${rec.sku} as expected (kit ${rec.kitBefore} → ${kitNow}). Check Sellercloud before trying again.` };
}

// Press 2 (only when ASSEMBLE_ENABLED = yes): disassemble the source in the From bin into 0.1 units (same bin),
// then assemble the finals from that bin into the To bin. Stock is checked after each step.
async function produceProduction(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Kit assembly is switched off. It turns on once ASSEMBLE_ENABLED is set to yes.");
  if (!RUN_KV) throw needKv();
  const outs = body.outputs != null ? splitOutputs(env, body) : null;
  if (isMix(body)) return outs ? splitMixAsIsProduce(env, body, outs) : mixProduce(env, body);
  if (!outs) await splitGuard(body.itemId);
  if (body.source && (await durable.match(lockKey("zeroed", String(body.source).trim()))))
    return { done: false, status: "failed", message: `${String(body.source).trim()} was emptied for its kit setup and not put back yet. Press Run on the setup again first.` };
  for (const k of [...new Set([body.final, body.source, ...listParam(body.sources), ...(Array.isArray(body.outputs) ? body.outputs.map((o) => o && o.final) : [])].map((x) => String(x || "").trim()).filter(Boolean))])
    if (await durable.match(lockKey("swapsk", k)))
      return { done: false, status: "failed", message: `${k} was taken out of its bins to set its recipe and isn't back yet. Press Assemble again first.` };
  const itemId = String(body.itemId || "").trim();
  if (!itemId) throw new HttpError(400, "itemId (the monday item) is needed so a production only runs once.");
  // Both bins must exist before anything moves (checked again inside the assemble).
  const fromBin = await realBin(env, binName(body.fromBin), "From"), toBin = await realBin(env, binName(outs ? outs[0].toBin : body.toBin), "To");
  const plan = outs ? await splitPlan(env, await withRunPer({ ...splitBody(body, outs), fromBin }), outs) : await productionPlan(env, await withRunPer({ ...body, fromBin }));
  // The 0.1 bin (pre-sized only): the break-down goes in, the assembly takes from it.
  const bBin = plan.mode === "pre-sized" ? await realBin(env, plan.bridgeBin, "0.1") : null;
  const notReady = plan.steps.filter((s) => ["create", "set", "stop"].includes(s.action));
  if (notReady.length) {
    const ch = notReady.find((s) => s.step === "final kit" && s.state === "to change");
    throw new HttpError(409, ch && notReady.length === 1
      ? `${ch.sku || plan.final.sku}'s kit recipe is ${ch.recipeFrom}, not this run's ${ch.recipeTo} per kit, so nothing was assembled. Run the setup again first; it changes the recipe.`
      : "Set up the 0.1 product and kits first.");
  }
  // The kits are assembled in at most two groups (some at N units of 0.1 each, the rest at N + 1, so the whole bin
  // is used). The split is saved on the first press, so later presses assemble the same groups even though the bin
  // has changed by then. Each group has its own once-only record (item id, or item id #g1 / #g2).
  const gSaved = await durable.match(lockKey("groups", itemId));
  let groups = null;
  if (gSaved) { try { groups = JSON.parse(await gSaved.text()); } catch { groups = null; } }
  const savedSplit = !!(groups && groups.length && groups[0].key);
  if (savedSplit && !outs) return { done: false, status: "split run", message: "This production is a split run. It runs from Kits with all its parts." };
  if (groups && outs && !savedSplit) return { done: false, status: "single run", message: "This production already started as a single run, so it can't be split now. Check Sellercloud, then clear it first." };
  if (savedSplit && outs && (groups.length !== outs.length || groups.some((g, i) => g.key !== outs[i].key || g.sku.toLowerCase() !== outs[i].final.toLowerCase() || g.kits !== outs[i].qty)))
    return { done: false, status: "split changed", message: "This split run started with other parts. Check Sellercloud, then clear it from the main card first." };
  const legacyDone = !groups && !!(await durable.match(doneKey(itemId))); // assembled before groups existed
  const asmStep = plan.steps.find((s) => s.step === "assemble");
  const fresh = !groups && !legacyDone;
  if (fresh) groups = outs ? plan.splitGroups : asmStep?.groups || null; // one assembly at bin total ÷ qty produced, either route
  const gKey = (i) => groups[i].key || (groups.length === 1 ? itemId : `${itemId}#g${i + 1}`);
  let started = legacyDone || !fresh;
  if (groups) for (let i = 0; i < groups.length; i++) {
    const c = await confirmAsm(env, gKey(i));
    if (c.state === "pending") return { done: false, continue: true, status: "assemble not confirmed", message: c.message, groups };
    if (c.state === "bad") return { done: false, status: "partly changed", message: c.message, groups };
    if (c.state !== "none") started = true;
  }
  if (!started && !plan.ok) throw new HttpError(409, plan.problems.join(" "));
  if (!groups && !legacyDone) throw new HttpError(409, "Couldn't work out how many units go into each kit. Check the qty produced and the bin.");
  if (fresh) await durable.put(lockKey("groups", itemId), new Response(JSON.stringify(groups), { headers: { "cache-control": "max-age=2592000" } }));
  const alreadyAsm = legacyDone || (groups && (await Promise.all(groups.map((_, i) => durable.match(doneKey(gKey(i)))))).every(Boolean));
  const anyAsm = legacyDone || (groups && (await Promise.all(groups.map((_, i) => durable.match(doneKey(gKey(i)))))).some(Boolean));

  // Break down once per production. After that, the run carries on from its own break-down record only.
  let dis = null;
  const disRec = plan.mode === "pre-sized" ? await (async () => { const h = await durable.match(lockKey("disrec", itemId)); try { return h ? JSON.parse(await h.text()) : null; } catch { return null; } })() : null;
  if (plan.mode === "pre-sized" && !anyAsm && disRec) {
    // Sent earlier: go on once the From bin shows the source taken out (before/after, so other stock doesn't matter).
    const srcNow = await binQtyOf(env, plan.source.sku, fromBin);
    if (!(disRec.srcBefore - srcNow >= disRec.qty))
      return { done: false, continue: true, status: "waiting", message: `Sellercloud still shows ${srcNow} of ${plan.source.sku} in bin ${fromBin} after the break-down of ${disRec.qty}. Wait a minute, then press Run again.`, plan };
  } else if (plan.mode === "pre-sized" && !anyAsm && plan.binQty > 0) {
    if (await isLocked("disassembled", itemId))
      return { done: false, status: "waiting", message: `This production was broken down by an earlier version without a record of its 0.1 units, so I stopped. Check Sellercloud, then clear and run again.`, plan };
    const k = plan.binQty, bridge = plan.bridge.sku, units = plan.units;
    const before = { src: await binQtyOf(env, plan.source.sku, fromBin), br: await binQtyOf(env, bridge, bBin) };
    // This run's break-down, saved before the call: later steps count only these units in the 0.1 bin
    // (Shragy, Nov 19: never mix in other stock of the 0.1 product already there).
    await durable.put(lockKey("disrec", itemId), new Response(JSON.stringify({ qty: k, units: k * units, bridge, bin: bBin, fromBin, srcBefore: before.src, bridgeBefore: before.br, at: Date.now() }), { headers: { "cache-control": "max-age=2592000" } }));
    await lock("disassembled", itemId, 0); // until Shragy clears it: a second break-down is never sent by itself
    let err = null;
    try {
      await soapCall(env, SOAP_DISASSEMBLE,
        `<KitParentProductID>${xmlEsc(plan.source.sku)}</KitParentProductID>` +
        `<QtyToDisAssemble>${k}</QtyToDisAssemble>` +
        `<DisAssembleIntoWarehouseID>${assembleWarehouse(env)}</DisAssembleIntoWarehouseID>` +
        `<DestinationBinName>${xmlEsc(bBin)}</DestinationBinName>` +
        `<OriginalBinName>${xmlEsc(fromBin)}</OriginalBinName>` +
        (await expiryXml(env, SOAP_DISASSEMBLE)));
    } catch (e) { err = e.message || String(e); }
    // Wait until the 0.1 units show in the bin (Sellercloud can take a while), up to about a minute.
    let after, moved = false, nothing = true;
    for (let i = 0; i < 16; i++) {
      after = { src: await binQtyOf(env, plan.source.sku, fromBin), br: await binQtyOf(env, bridge, bBin) };
      moved = before.src - after.src === k && after.br - before.br === k * units;
      nothing = before.src === after.src && before.br === after.br;
      if (moved || (err && i >= 1) || timeUp()) break;
      await sleep(4000);
    }
    dis = { qty: k, units: k * units, srcBefore: before.src, srcAfter: after.src, bridgeBefore: before.br, bridgeAfter: after.br, error: err };
    if (!moved) {
      // The lock stays even when nothing seems to have moved (Sellercloud shows stock late); Shragy's clear allows a retry.
      return { done: false, continue: !(nothing && err), status: nothing && err ? "disassemble failed" : "disassemble not confirmed",
        message: nothing && err ? `Not disassembled. ${err}`
          : `Sellercloud hasn't shown the break-down in bin ${bBin} yet (${bridge}: ${after.br}, expected ${before.br + k * units}). Wait a minute, then press Run again; it carries on from this run's break-down.`,
        disassemble: dis, plan };
    }
  }
  // The 0.1 units left after the assembly (bin total − kits × per kit). Saved on the first press, so later presses
  // remove exactly that qty even though the bin has changed by then.
  const leftStep = plan.steps.find((s) => s.step === "empty leftover");
  let leftover = leftStep?.qty ?? null;
  if (plan.mode === "pre-sized") {
    const saved = await durable.match(lockKey("leftover", itemId));
    if (saved && started) leftover = Number(await saved.text());
    else if (!started) await durable.put(lockKey("leftover", itemId), new Response(String(leftover ?? 0), { headers: { "cache-control": "max-age=2592000" } }));
  }
  let asm = null;
  const asms = [], indNotes = [];
  const skipDone = outs && plan.mode === "as is" ? await finishedParts(body, outs) : new Set();
  if (!alreadyAsm && groups) {
    const part = plan.mode === "pre-sized" ? plan.bridge.sku : plan.source.sku;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i], key = gKey(i);
      if (await durable.match(doneKey(key))) continue; // this group is done
      if (g.key && skipDone.has(g.key)) continue; // assembled before (the Hub shows that card as assembled)
      // Wait for Sellercloud to show the parts for the groups still to do in the From bin (Nov 19: right after
      // the break-down the stock check still saw 0 of the 0.1 product). Short reads; moves on once they're there.
      const need = groups.slice(i).reduce((t, x) => t + x.kits * x.perKit, 0);
      // Pre-sized: only this run's break-down counts; the 0.1 bin must show at least what it held before plus
      // this run's units still to use. Other stock of the 0.1 product in that bin is never counted.
      const pBin = plan.mode === "pre-sized" ? bBin : fromBin;
      let base = 0;
      if (plan.mode === "pre-sized") {
        const dr = await durable.match(lockKey("disrec", itemId));
        let d = null; try { d = dr ? JSON.parse(await dr.text()) : null; } catch { d = null; }
        if (!d) return { done: false, status: "no break-down record", message: `There's no record of this run's break-down into bin ${bBin}, so I didn't assemble (it would mix in other ${part}). Check Sellercloud, then clear and run again.`, groups, leftover };
        if (need > d.units) return { done: false, status: "numbers off", message: `This run broke down ${d.units} units of ${part}, fewer than the ${need} the kits need. Nothing was assembled.`, groups, leftover };
        base = d.bridgeBefore;
      }
      let inBin = await binQtyOf(env, part, pBin);
      for (let j = 0; j < 15 && inBin - base < need && !timeUp(); j++) { await sleep(3000); inBin = await binQtyOf(env, part, pBin); }
      if (inBin - base < need)
        return { done: false, continue: true, status: "waiting for parts", message: `Waiting for Sellercloud to show this run's ${part} units in bin ${pBin} (shows ${Math.max(0, inBin - base)} of ${need}).`, disassemble: dis, groups, leftover };
      const gSku = g.sku || plan.final.sku, gTo = g.toBin ? await realBin(env, binName(g.toBin), "To") : toBin;
      const ind = await ensureIndependent(env, gSku, `monday item ${key}`);
      if (!ind.ok) return { done: false, status: ind.critical ? "kit not put back" : "kit not independent",
        message: (g.key ? `Part ${i + 1} of ${groups.length} (${g.kits} × ${gSku}): ` : "") + ind.error, disassemble: dis, groups, leftover };
      if (ind.changed) indNotes.push(ind.changed);
      asm = await assembleKit(env, {
        sku: gSku, qty: g.kits, itemId: key, fromBin: pBin, toBin: gTo, source: part, perKit: plan.mode === "as is" ? g.perKit : plan.perFinal,
        eachPerKit: g.perKit,
      });
      asms.push({ kits: g.kits, perKit: g.perKit, ...asm });
      if (!asm.done) return { done: false, continue: !!asm.continue, status: asm.status,
        message: (g.key ? `Part ${i + 1} of ${groups.length} (${g.kits} × ${gSku}): ` : groups.length > 1 ? `Group ${i + 1} of ${groups.length} (${g.kits} kits × ${g.perKit}): ` : "") + asm.message,
        disassemble: dis, assemble: asm, groups, leftover };
      if (i < groups.length - 1)
        return { done: false, continue: true, status: "assembling", message: g.key
            ? `${ind.changed ? ind.changed + " " : ""}Assembled ${g.kits} × ${gSku} into bin ${gTo}. Carrying on with ${groups[i + 1].kits} × ${groups[i + 1].sku}.`
            : `Assembled ${g.kits} × ${plan.final.sku} (${g.perKit} units each). Carrying on with the other ${groups[i + 1].kits}.`,
          disassemble: dis, assemble: asm, groups, leftover };
    }
  }
  // Empty the small 0.1 leftover out of the From bin (pre-sized only). Only that product, that bin, that qty.
  let empty = null;
  if (plan.mode === "pre-sized" && leftover > 0 && !(await isLocked("emptied", itemId))) {
    // Rounding down leaves fewer units than kits; anything more means the counts are off, so nothing is removed.
    if (!(leftover < plan.produced)) return { done: false, status: "leftover too big", message: `Assembled, but ${leftover} units of 0.1 are left, more than one per kit, so I didn't remove them. Check the counts.`, assemble: asm, leftover };
    const bridge = plan.bridge.sku;
    const dr = await durable.match(lockKey("disrec", itemId));
    let d = null; try { d = dr ? JSON.parse(await dr.text()) : null; } catch { d = null; }
    if (!d) return { done: false, status: "leftover not removed", message: `Assembled, but there's no record of this run's break-down into bin ${bBin}, so I didn't remove the ${leftover} leftover (it could take other stock). Check Sellercloud.`, assemble: asm, leftover };
    const binNow = async () => ((await productBins(env, bridge)).bins.find((b) => b.bin.toLowerCase() === bBin.toLowerCase()) || {}).qty || 0;
    // After assembling, the 0.1 bin should hold what it held before this run plus this run's leftover.
    // Sellercloud can take a while to show it.
    const expect = d.bridgeBefore + leftover;
    let before = await binNow();
    for (let i = 0; i < 15 && before !== expect && !timeUp(); i++) { await sleep(4000); before = await binNow(); }
    if (before !== expect) return { done: false, continue: true, status: "leftover not found", message: `Assembled. Bin ${bBin} shows ${before} of ${bridge}, not the ${expect} expected (${d.bridgeBefore} from before this run plus this run's ${leftover} left over), so I didn't remove anything yet. Wait a minute, then press Run again.`, assemble: asm, leftover };
    await lock("emptied", itemId, 0);
    let err = null;
    try {
      await soapCall(env, SOAP_ADJUST,
        `<ProductId>${xmlEsc(bridge)}</ProductId><BinName>${xmlEsc(bBin)}</BinName>` +
        `<WarehouseID>${assembleWarehouse(env)}</WarehouseID><Qty>${-leftover}</Qty>` +
        `<reason>${xmlEsc(outs ? `Production leftover 0.1 after the split run of ${plan.produced} (${groups.map((g) => `${g.kits} x ${g.sku}`).join(", ")}) (monday item ${itemId})`.slice(0, 480)
          : `Production leftover 0.1 after assembling ${plan.produced} x ${plan.final.sku} (monday item ${itemId})`)}</reason>` +
        `<SerialsList></SerialsList>${await expiryXml(env, SOAP_ADJUST)}<LotNumber></LotNumber>`);
    } catch (e) { err = e.message || String(e); }
    let after = await binNow();
    for (let i = 0; i < 15 && before - after !== leftover && !err; i++) { await sleep(4000); after = await binNow(); }
    const ok = before - after === leftover;
    // The lock stays; Shragy's clear allows a retry.
    empty = { sku: bridge, bin: bBin, qty: leftover, binBefore: before, binAfter: after, ok, error: err };
    if (!ok) return { done: false, status: before === after ? "leftover not removed" : "leftover not confirmed",
      message: before === after ? `Assembled, but the ${leftover} leftover units weren't removed. ${err || ""}`.trim()
        : `Assembled, but bin ${bBin} went from ${before} to ${after} instead of down by ${leftover}. Check Sellercloud.`,
      assemble: asm, emptyLeftover: empty, leftover };
  }
  const total = groups ? groups.reduce((t, g) => t + g.kits * g.perKit, 0) : null;
  const msg = outs && groups && plan.mode === "as is"
    ? `Assembled ${groups.map((g) => `${g.kits} × ${g.sku} (${g.perKit} ${plan.source.sku} each) into bin ${g.toBin}`).join(", ")} in Skustack, as is from bin ${fromBin} (${total} in all).`
    : outs && groups
    ? `Assembled ${groups.map((g) => `${g.kits} × ${g.sku} into bin ${g.toBin}`).join(", ")} in Skustack, ${groups[0].perKit} units of ${plan.bridge.sku} each from bin ${bBin} (${total} in all).`
    : groups && groups.length > 1 && plan.mode === "pre-sized"
    ? `Assembled ${plan.produced} × ${plan.final.sku} in Skustack, from bin ${bBin || fromBin} to bin ${toBin}: ${groups.map((g) => `${g.kits} with ${g.perKit}`).join(" and ")} units of ${plan.bridge.sku} (${total} in all).`
    : asm?.message || `${plan.final.sku} was already assembled.`;
  const stays = plan.steps.find((s) => s.step === "assemble" && s.leftoverStays)?.leftover || 0;
  const restored = await restoreAll(env, [plan.final?.sku, ...(groups || []).map((g) => g.sku)], `monday item ${itemId}`);
  return { done: true, status: "assembled", message: msg + (indNotes.length ? " " + indNotes.join(" ") : "") + restored + (empty ? ` Removed this run's ${leftover} leftover ${plan.bridge.sku} from bin ${bBin}.` : "") +
      (stays ? ` ${stays}${plan.mode === "pre-sized" ? ` ${plan.bridge.sku}` : plan.mode === "as is" ? ` ${plan.source.sku}` : ` lb of ${plan.source.sku}`} stay in bin ${fromBin}.` : "") +
      (plan.mode === "as is" && plan.short ? ` Bin ${fromBin} had only ${plan.binQty}, so ${plan.produced} kits were assembled, not ${plan.requested}.` : ""),
    disassemble: dis, disassembledEarlier: !dis && plan.mode === "pre-sized" && !(plan.binQty > 0), assemble: asm, assembles: asms, groups, emptyLeftover: empty, leftover, leftInBin: stays,
    ...(outs && groups ? { outputs: groups.map((g) => ({ itemId: g.itemId, final: g.sku, qty: g.kits, toBin: g.toBin, perKit: g.perKit, state: "assembled" })) } : {}) };
}

// Lists the SOAP service's operations (from its own WSDL) whose name matches q, with their inputs.
// Read-only: it only downloads the service description.
// Read-only: the kit as the web Kit tab loads it (delta host, the worker's own sign-in). Never saves.
async function kitToolLoadTest(env, sku) {
  const dto = await kitToolLoad(env, sku);
  return { sku, works: true, items: (dto.Items || []).map((i) => ({ part: i.ChildProductID, qty: i.Qty, isMain: i.IsMainItem })),
    itemCount: dto.General?.ItemCount ?? null, inventoryQty: dto.General?.InventoryQty ?? null, availableQuantity: dto.AvailableQuantity ?? null,
    hasKitAssemblies: "KitAssemblies" in dto, hasRelatedKits: "RelatedKits" in dto, fields: Object.keys(dto) };
}

async function soapOps(env, q, type) {
  const wsdl = await wsdlText(env);
  if (type) return { type, fields: wsdlTypeFields(wsdl, type) };
  const re = new RegExp(q || "bin", "i");
  const names = [...new Set([...wsdl.matchAll(/<wsdl:operation name="([^"]+)"/g)].map((m) => m[1]))];
  const hits = names.filter((n) => re.test(n)).sort();
  const inputs = (n) => {
    const m = wsdl.match(new RegExp(`<s:element name="${n}">([\\s\\S]*?)</s:element>\\s*<s:element`, ""));
    return m ? [...m[1].matchAll(/<s:element[^>]*name="([^"]+)"/g)].map((x) => x[1]) : [];
  };
  return { totalOperations: names.length, matches: hits.length, operations: hits.slice(0, 80).map((n) => ({ name: n, inputs: inputs(n) })) };
}

// Read-only check that the worker's saved-step memory (Cloudflare's cache) works where it's deployed.
// The double-run guards depend on it. Writes and reads back one test entry inside Cloudflare; nothing in Sellercloud.
async function cacheWorks() {
  try {
    const k = new Request("https://sellercloud-link.internal/cachecheck");
    const v = String(Date.now()) + Math.random();
    await caches.default.put(k, new Response(v, { headers: { "cache-control": "max-age=60" } }));
    const got = await caches.default.match(k);
    return !!got && (await got.text()) === v;
  } catch { return false; }
}

async function handle(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  const url = new URL(request.url);
  const p0 = url.pathname.replace(/\/+$/, "");
  // Labels: the label-buying AI uploads with its own key (LABELS_KEY); the Hub reads with its key (ASSEMBLE_KEY or APP_KEY).
  if (p0 === "/labels/upload") {
    if (request.method !== "POST") return json({ error: "Use POST for /labels/upload." }, 405);
    return labelsUpload(request, env);
  }
  if (p0 === "/mirror/status") {
    if (request.method !== "GET") return json({ error: "Only GET is allowed here." }, 405);
    const k = (url.searchParams.get("key") || request.headers.get("X-App-Key") || "").trim();
    const ok = !!k && ((env.ASSEMBLE_KEY && safeEqual(k, env.ASSEMBLE_KEY.trim())) || (env.APP_KEY && safeEqual(k, env.APP_KEY.trim())));
    if (!ok) return json({ error: "Missing or wrong key." }, 401);
    return json(await mirrorStatus(env));
  }
  if (p0 === "/nineyard/shipments" || p0 === "/nineyard/refresh" || p0 === "/nineyard/shipment") {
    const want = p0 === "/nineyard/refresh" ? "POST" : "GET";
    if (request.method !== want) return json({ error: want === "POST" ? `Use POST for ${p0}.` : "Only GET is allowed here." }, 405);
    const k = (url.searchParams.get("key") || request.headers.get("X-App-Key") || "").trim();
    const ok = !!k && ((env.APP_KEY && safeEqual(k, env.APP_KEY.trim())) || (env.ASSEMBLE_KEY && safeEqual(k, env.ASSEMBLE_KEY.trim())));
    if (!ok) return json({ error: "Missing or wrong key." }, 401);
    if (p0 === "/nineyard/refresh") return json(await nyRefresh(env, { force: true }));
    if (p0 === "/nineyard/shipment") return json(await nyShipmentItems(env, url.searchParams.get("id")));
    return json(await nyRead(env));
  }
  if (p0 === "/bins/contents") {
    if (request.method !== "POST") return json({ error: "Use POST for /bins/contents." }, 405);
    const k = (url.searchParams.get("key") || request.headers.get("X-App-Key") || "").trim();
    const ok = !!k && ((env.APP_KEY && safeEqual(k, env.APP_KEY.trim())) || (env.ASSEMBLE_KEY && safeEqual(k, env.ASSEMBLE_KEY.trim())));
    if (!ok) return json({ error: "Missing or wrong key." }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ error: "Send the details as JSON." }, 400); }
    try { return json(await binContents(env, body)); }
    catch (e) {
      const st = e instanceof HttpError ? e.status : 500;
      return json({ error: e.message || String(e), ...(e.busy ? { busy: true, retryAt: e.retryAt || null } : {}) }, st);
    }
  }
  if (p0 === "/temu-backlog") return temuBacklogRoute(env, url);
  if (p0 === "/labels-autoship") return autoshipRoute(env, url);
  if (p0 === "/labels/dl") {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Only GET is allowed here.", { status: 405 });
    return labelsDirect(request, env, url);
  }
  // The scan station lives in the Production Hub's FBM printing tab (Nov 25, Shragy: "i need it in the hub only").
  if (p0 === "/scan") return new Response("The scan station is in the Production Hub, tab FBM printing.", { status: 410, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  if (p0.startsWith("/labels/")) {
    const wantPost = p0 === "/labels/downloaded" || p0 === "/labels/file-link" || p0 === "/labels/printed" || p0 === "/labels/unprinted" || p0 === "/labels/link" || p0 === "/labels/check" || p0 === "/labels/aside" || p0 === "/labels/sku-link" || p0 === "/labels/delete";
    if (request.method !== (wantPost ? "POST" : "GET")) return json({ error: wantPost ? `Use POST for ${p0}.` : "Only GET is allowed here." }, 405);
    const k = (url.searchParams.get("key") || request.headers.get("X-App-Key") || "").trim();
    const ok = !!k && ((env.ASSEMBLE_KEY && safeEqual(k, env.ASSEMBLE_KEY.trim())) || (env.APP_KEY && safeEqual(k, env.APP_KEY.trim())));
    if (!ok) return json({ error: "Missing or wrong key." }, 401);
    const scan = await scanRoute(request, env, p0, url);
    if (scan) return scan;
    return labelsRoute(request, env, p0, url);
  }
  const isAssemble = p0 === "/assemble";
  const isPost = isAssemble || p0 === "/assemble/setup" || p0 === "/assemble/produce" || p0 === "/assemble/refresh" || p0 === "/assemble/clear"
    || p0 === "/assemble/job/cancel" || p0 === "/assemble/job/ack" || p0 === "/assemble/create-product" || p0 === "/assemble/bins/create" || p0 === "/assemble/ship-out"
    || p0 === "/assemble/disassemble" || p0 === "/assemble/disassemble/plan" || p0 === "/assemble/disassemble/check" || p0 === "/assemble/kit-setup";
  const okMethod = p0 === "/assemble/job" || p0 === "/assemble/plan" || p0 === "/assemble/disassemble/log" ? ["GET", "POST"].includes(request.method) : isPost ? request.method === "POST" : request.method === "GET";
  if (!okMethod)
    return json({ error: isPost ? `Use POST for ${p0}.` : "Only GET is allowed here." }, 405);

  if (!env.APP_KEY)
    return json({ error: "APP_KEY is not set. Add it as a Secret in the worker's Variables and Secrets." }, 401);
  const key = url.searchParams.get("key") || request.headers.get("X-App-Key") || "";
  const path = url.pathname.replace(/\/+$/, "");
  // PULL_KEY (Secret, optional) is a second key that only works for /pull, so the Production Hub
  // button can carry it without giving out the main key.
  const pullOk = path === "/pull" && env.PULL_KEY && env.PULL_KEY.trim() && safeEqual(key.trim(), env.PULL_KEY.trim());
  // ASSEMBLE_KEY (Secret) is the only key that works for /assemble/... routes; the main key can't assemble or set up kits.
  if (path === "/assemble" || path.startsWith("/assemble/")) {
    if (!env.ASSEMBLE_KEY || !safeEqual(key, env.ASSEMBLE_KEY)) return json({ error: "Missing or wrong assemble key." }, 401);
  } else if (!pullOk && !safeEqual(key, env.APP_KEY)) return json({ error: "Missing or wrong key." }, 401);

  switch (url.pathname.replace(/\/+$/, "") || "/") {
    case "/":
    case "/health": {
      const base = await getBase(env);
      let signInError = null;
      try { await getToken(env, base); } catch (e) { signInError = e.message; }
      const lr = await latestRefusal();
      return json({ ok: !signInError, server: new URL(base).host, signedIn: !signInError, signInError, lastRefusal: lr, lastRefusalResets: resetFrom(lr?.said) ? timeET(resetFrom(lr.said)) : null, sellercloudCalls: await callCounts(env),
        runRecords: env.TOKEN_KV ? "KV (TOKEN_KV)" : "missing: kit runs are off until TOKEN_KV is bound",
        lastSync: await sharedGet(env, SYNC_LAST), hubLastActive: (await hubActiveAt(env)) ? new Date(await hubActiveAt(env)).toISOString() : null });
    }

    case "/products": {
      needCompany(env);
      const q = url.searchParams.get("q") || undefined;
      const inStock = url.searchParams.get("inStock") === "1";
      const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
      const pageSize = Math.min(50, Math.max(1, parseInt(url.searchParams.get("pageSize") || "50", 10)));
      const companyId = warehouseCompanyId(env);
      const data = await scGet(env, "/catalog", {
        Keyword: q,
        companyID: companyId ? [companyId] : undefined,
        physicalQtyFrom: inStock ? 1 : undefined,
        pageNumber: page,
        pageSize,
      });
      let raw = (data.Items || []).filter((p) => companyMatches(env, p));
      let items = raw.map(slimProduct);
      if (inStock) items = items.filter((p) => p.available > 0);
      return json({
        page,
        pageSize,
        totalResults: companyId ? data.TotalResults ?? null : null,
        company: companySetting(env),
        items,
      });
    }

    case "/qty": {
      const sku = url.searchParams.get("sku");
      if (!sku) return json({ error: "Add ?sku=..." }, 400);
      const warehouse = url.searchParams.get("warehouse") || undefined;
      const showEmpty = url.searchParams.get("all") === "1";
      needCompany(env);
      const found = await scGet(env, "/catalog", { SKU: [sku], pageNumber: 1, pageSize: 5 });
      const product = (found.Items || []).find((p) => String(p.ID ?? p.ProductID) === sku) || (found.Items || [])[0];
      if (!product) return json({ sku, found: false, error: "No product with this SKU in Sellercloud." }, 404);
      if (!companyMatches(env, product))
        return json({
          sku,
          found: true,
          inWarehouseCompany: false,
          company: product.CompanyName ?? product.CompanyID ?? null,
          error: `This SKU belongs to ${product.CompanyName || "another company"}, not the warehouse company, so its stock isn't counted.`,
        }, 409);
      const data = await scGet(env, "/Inventory/Warehouses", { productID: sku, warehouseID: warehouse });
      let rows = (Array.isArray(data) ? data : data ? [data] : []).map((w) => ({
        warehouseId: w.WarehouseID ?? null,
        warehouse: w.WarehouseName ?? null,
        sellable: null,
        counted: false,
        available: num(w.AvailableQty),
        physical: num(w.PhysicalQty),
      }));
      const info = await warehouseInfo(env, rows.map((w) => w.warehouseId));
      for (const w of rows) {
        const i = info[w.warehouseId] || {};
        if (!w.warehouse) w.warehouse = i.name ?? null;
        w.sellable = i.sellable ?? null;
        w.counted = counts(env, w);
      }
      const sum = (list, f) => list.reduce((s, w) => s + w[f], 0);
      const counted = rows.filter((w) => w.counted);
      const sellableKnown = !!countSetting(env) || rows.some((w) => w.sellable !== null);
      const result = {
        sku,
        name: product.ProductName ?? null,
        company: product.CompanyName ?? null,
        inWarehouseCompany: true,
        // The number the production qty check should use:
        countedAvailable: sellableKnown ? sum(counted, "available") : null,
        countedPhysical: sellableKnown ? sum(counted, "physical") : null,
        countedBy: countSetting(env) ? "COUNT_WAREHOUSES: " + countSetting(env) : sellableKnown ? "Sellable warehouses" : "unknown",
        allAvailable: sum(rows, "available"),
        allPhysical: sum(rows, "physical"),
        warehouses: showEmpty ? rows : rows.filter((w) => w.available !== 0 || w.physical !== 0),
      };
      if (!sellableKnown)
        result.note = "Sellercloud didn't say which warehouses are sellable. Set COUNT_WAREHOUSES to list the ones that count.";
      if (url.searchParams.get("raw") === "1") {
        // Shows the counted warehouses' rows exactly as Sellercloud sends them, to see whether bins are included.
        const raw = Array.isArray(data) ? data : data ? [data] : [];
        result.rawCountedRows = raw.filter((w) => counts(env, { warehouseId: w.WarehouseID, warehouse: w.WarehouseName }));
        result.bins = await skustackBins(env, sku);
      }
      return json(result);
    }

    case "/assemble/companies":
    case "/companies": {
      let list = [];
      try {
        const data = await scGet(env, "/Companies", { pageNumber: 1, pageSize: 500 });
        list = (Array.isArray(data) ? data : data?.Items || data?.Companies || []).map((c) => ({
          companyId: c.ID ?? c.Id ?? c.CompanyID ?? null,
          company: c.CompanyName ?? c.Name ?? null,
        }));
      } catch {
        // fall back to the companies seen on the first catalog pages
        const seen = new Map();
        for (let page = 1; page <= 5; page++) {
          const data = await scGet(env, "/catalog", { pageNumber: page, pageSize: 50 });
          for (const p of data.Items || []) if (p.CompanyID != null) seen.set(p.CompanyID, p.CompanyName ?? null);
          if ((data.Items || []).length < 50) break;
        }
        list = [...seen].map(([companyId, company]) => ({ companyId, company }));
      }
      return json({
        warehouseCompanySetting: companySetting(env),
        companies: list.map((c) => ({ ...c, isWarehouseCompany: companyMatches(env, { CompanyID: c.companyId, CompanyName: c.company }) })),
      });
    }

    case "/pull": {
      const sku = (url.searchParams.get("sku") || "").trim();
      if (!sku) return json({ error: "Add ?sku=..." }, 400);
      const qty = parseInt(url.searchParams.get("qty") || "", 10);
      const note = (url.searchParams.get("note") || "").slice(0, 200);
      return json(await pullRequest(env, { sku, qty: qty > 0 ? qty : null, note }));
    }

    case "/assemble/preview": {
      const qty = parseInt(url.searchParams.get("qty") || "", 10);
      return json(await assemblePreview(env, (url.searchParams.get("sku") || "").trim(), qty, (url.searchParams.get("fromBin") || "").trim()));
    }

    case "/assemble/bins": {
      // Bin names in Skustack Warehouse for autocomplete: ?q= filters (contains, any case), up to 50.
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const list = await warehouseBinNames(env);
      const hits = q ? list.names.filter((n) => n.toLowerCase().includes(q)) : list.names;
      // ?all=1 sends every name once, so the Hub can filter as you type without asking again.
      const cap = url.searchParams.get("all") === "1" ? 5000 : 50;
      const out = { warehouseId: assembleWarehouse(env), total: list.names.length, matches: hits.length, bins: hits.slice(0, cap) };
      if (url.searchParams.get("raw") === "1") out.rawReply = list.raw.slice(0, 3000);
      return json(out);
    }

    case "/assemble/platforms":
      // Read-only: the platforms for "Create final SKU", with the SKU prefix and the Sellercloud company of each.
      return json({ platforms: platformList(env) });

    case "/assemble/bins/create": {
      let body = {};
      try { body = (await request.json()) || {}; } catch {}
      return json(await createBins(env, body));
    }
    case "/assemble/create-product": {
      // Shragy's press in the Hub only: create ONE final product in a platform company. Never retried, never twice.
      let body = {};
      try { body = (await request.json()) || {}; } catch {}
      const { status, ...out } = await createFinalProduct(env, body);
      return json(out, status || 200);
    }

    case "/assemble/catalog": {
      // Read-only: products in ANY company (for the platform final-SKU feature).
      // ?company= id or name (contains, any case), &q= keyword, &sku= exact SKU, &page=, &raw=1 adds the field names.
      return json(await catalogLook(env, {
        company: (url.searchParams.get("company") || "").trim(),
        q: (url.searchParams.get("q") || "").trim(),
        sku: (url.searchParams.get("sku") || "").trim(),
        page: Math.max(1, parseInt(url.searchParams.get("page") || "1", 10)),
        raw: url.searchParams.get("raw") === "1",
      }));
    }

    case "/assemble/find": {
      // Final-SKU search for the assembly pop-up. Reads Sellercloud directly, so new SKUs with 0 stock
      // (which the board sync skips) can still be picked. Read-only.
      needCompany(env);
      const q = (url.searchParams.get("q") || "").trim();
      if (q.length < 2) return json({ error: "Type at least 2 characters." }, 400);
      const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
      // Nov 23: WAREHOUSE plus the platform companies (a final SKU may be under either).
      const searched = await finalCompanies(env);
      const companyId = warehouseCompanyId(env);
      const ids = [...new Set([companyId, ...searched.ids].filter((x) => x != null && x !== "").map(String))];
      let data;
      try {
        data = await scGet(env, "/catalog", { Keyword: q, companyID: ids.length ? ids : undefined, pageNumber: page, pageSize: 25 });
      } catch (e) {
        // Sellercloud busy or not answering: search the Sellercloud Products board instead, so the picker still
        // works. The board only holds products that had stock, so a brand-new 0-stock SKU may be missing there.
        if (page !== 1 || !env.MONDAY_TOKEN) throw e;
        const items = await boardSearch(env, q).catch(() => null);
        if (!items) throw e;
        // What Sellercloud actually answered, shown in the pop-up (Nov 19: "Sellercloud didn't answer" hid it).
        const retryAt = e.retryAt || resetFrom(e.said || lastRefusal?.said || "");
        const sellercloud = { status: e.status ?? null, call: e.call || "/catalog", busy: !!e.busy, said: e.said || null, retryAt, error: e.message };
        const why = e.busy
          ? `Sellercloud is limiting calls right now (too many requests)${retryAt ? `; it takes calls again at ${timeET(retryAt)}` : ""}.`
          : `Sellercloud's search failed: ${String(e.message || "").slice(0, 200)}`;
        if (!items.length) {
          return json({ error: `Sellercloud refused the search (${e.message.replace(/ Try again in a moment\.$/, "")}), and nothing matching "${q}" is on the Sellercloud Products board (it only lists products with stock). Try fewer words, or try again in a minute.`,
            busy: true, said: e.said || null, retryAt, sellercloud, q, page, items: [], source: "board" }, 503);
        }
        return json({ q, page, pageSize: 25, totalResults: null, items, source: "board", busy: !!e.busy, retryAt, sellercloud,
          note: `${why} These are from the Sellercloud Products board; a new product with no stock may not be listed yet.` });
      }
      let raw = (data.Items || []).filter((p) => finalCompanyOk(env, p));
      // An exact SKU the keyword search missed (page 1 only).
      if (page === 1 && !raw.some((p) => String(p.ID ?? p.ProductID ?? "").toLowerCase() === q.toLowerCase())) {
        try {
          const exact = await scGet(env, "/catalog", { SKU: [q], pageNumber: 1, pageSize: 5 });
          const hit = (exact.Items || []).find((p) => String(p.ID ?? p.ProductID ?? "").toLowerCase() === q.toLowerCase() && finalCompanyOk(env, p));
          if (hit) raw = [hit, ...raw];
        } catch {}
      }
      const urlTemplate = env.SC_PRODUCT_URL || "https://lgd.delta.sellercloud.com/catalog/catalog-details.aspx?ID={sku}";
      const items = raw.map((p) => {
        const x = slimProduct(p);
        return { ...x, warehouseCompany: companyMatches(env, p), link: x.sku ? urlTemplate.replace("{sku}", encodeURIComponent(x.sku)) : null };
      });
      return json({ q, page, pageSize: 25, totalResults: ids.length ? data.TotalResults ?? null : null, items,
        companies: searched.names, ...(searched.note ? { note: searched.note } : {}) });
    }

    case "/assemble/kit": {
      return json(await kitDefinition(env, (url.searchParams.get("sku") || "").trim(), { final: url.searchParams.get("final") === "1" }));
    }

    case "/assemble/plan": {
      let pb = null;
      if (request.method === "POST") { try { pb = (await request.json()) || {}; } catch { return json({ error: "Send the details as JSON." }, 400); } }
      const g = (k) => pb ? String(pb[k] ?? "").trim() : (url.searchParams.get(k) || "").trim();
      const outsRaw = pb ? pb.outputs : url.searchParams.get("outputs");
      if (outsRaw != null && outsRaw !== "") {
        const q = { source: g("source"), fromBin: g("fromBin"), itemId: g("itemId"), sourceSize: g("sourceSize"), finalSize: g("finalSize"), outputs: outsRaw,
          asIs: g("asIs"), asIsPer: g("asIsPer"), assembledParts: pb ? pb.assembledParts : url.searchParams.get("assembledParts"),
          sources: pb ? pb.sources : url.searchParams.getAll("sources") };
        const outs = splitOutputs(env, q);
        const plan = await splitPlan(env, await withRunPer(splitBody(q, outs)), outs);
        plan.savedStepsWork = await cacheWorks();
        return json(plan);
      }
      const srcs = pb ? listParam(pb.sources) : url.searchParams.getAll("sources");
      const mixQ = { sources: srcs.length > 1 ? srcs : srcs[0] || "", types: g("types"), maxDiffPct: g("maxDiffPct") };
      if (isMix(mixQ)) {
        const plan = await mixPlan(env, await withMixRun({ ...mixQ, final: g("final"), fromBin: g("fromBin"), produced: g("produced"),
          finalSize: g("finalSize"), itemId: g("itemId"), asIs: g("asIs"), asIsPer: g("asIsPer"), combine: g("combine"), divideInto: g("divideInto"), keepWhole: g("keepWhole"), toBin: g("toBin") }));
        plan.savedStepsWork = await cacheWorks();
        plan.features = SPLIT_FEATURES;
        return json(plan);
      }
      const plan = await productionPlan(env, await withRunPer({ source: g("source"), final: g("final"), fromBin: g("fromBin"), produced: g("produced"),
        finalSize: g("finalSize"), sourceSize: g("sourceSize"), itemId: g("itemId"), asIs: g("asIs"), asIsPer: g("asIsPer") }));
      // Whether the worker can remember finished steps here (the double-run guards rely on it).
      plan.savedStepsWork = await cacheWorks();
      plan.features = SPLIT_FEATURES;
      return json(plan);
    }

    case "/assemble/ship-out": {
      // Nov 30, Shragy: "when ever a kit goes to amazon and its marked shipped in the system then empty out the
      // inventory in the warehouse which would be the FBA manual kit". The Hub calls this on Mark shipped in the FBA
      // Portal (Amazon and WFS kits): that card's kit qty of its final SKU comes out of FBA_manual_import, once per
      // card, capped at what the bin holds. Moving the card back puts nothing back (his "no").
      if (request.method !== "POST") return json({ error: "Use POST." }, 405);
      let body = {};
      try { body = (await request.json()) || {}; } catch {}
      return json(await shipOut(env, body));
    }

    case "/assemble/disassemble/plan":
    case "/assemble/disassemble":
    case "/assemble/disassemble/check": {
      let body;
      try { body = (await request.json()) || {}; } catch { return json({ error: "Send the details as JSON." }, 400); }
      if (p0 === "/assemble/disassemble/plan") return json(await disassemblePlan(env, body));
      deadline = callStart + 58_000;
      if (p0 === "/assemble/disassemble/check") {
        const runId = String(body.runId || "").trim();
        if (!runId) return json({ error: "runId is needed." }, 400);
        return json(await disassembleCheck(env, runId, 20000));
      }
      try { return json(await disassembleRun(env, body)); }
      catch (e) { return json({ error: e.message || String(e), ...(e.plan ? { plan: e.plan } : {}), ...(e.busy ? { busy: true } : {}) }, e instanceof HttpError ? e.status : 500); }
    }
    case "/assemble/disassemble/log": {
      return json({ entries: (await readRec("dislog", "all")) || [] });
    }

    case "/assemble/clear": {
      // Shragy's press only: forget one production's run records so it can be tried again. Changes nothing in
      // Sellercloud. Every "already sent" record of that item goes: assembly (and its groups), break-down, leftover.
      let body = {};
      try { body = (await request.json()) || {}; } catch {}
      const itemId = String(body.itemId || "").trim();
      if (!itemId) return json({ error: "itemId is needed." }, 400);
      if (!RUN_KV) throw needKv();
      const partOf = await splitOf(itemId);
      if (partOf) return json({ error: `This card is part of the split run on card ${partOf}. Clear that card; it clears the whole run.` }, 409);
      if (env.JOBS) {
        const a = await jobCall(env, "/active", { itemId });
        if (a.active) return json({ error: "This kit is still running in the background. Wait until it finishes or stops.", job: a.job }, 409);
      }
      // Dec 31 (60 count card): a 45/60 count run never forgets what it already broke down, put together or divided.
      // Clear lets the next press carry on from those records; only a break-down Sellercloud refused outright (nothing
      // moved) is cleared, so it can be sent again.
      const cr = await readRec("mixrun", itemId);
      if (cr?.combine) {
        const dropped = [];
        for (const k of [...(cr.packs || []).map((x) => "pack:" + x.sku), ...(cr.inner || []).map((x) => "inner:" + x.sku), ...(cr.sources || []).map((x) => x.sku), "divide"]) {
          const r = await readRec("disrec", mixKey(itemId, k));
          if (r?.failed) { await durable.delete(lockKey("disrec", mixKey(itemId, k))); await durable.delete(lockKey("disassembled", mixKey(itemId, k))); dropped.push(k.replace(/^(pack|inner):/, "")); }
        }
        if (env.JOBS) await jobCall(env, "/forget", { itemId }).catch(() => null);
        return json({ cleared: true, itemId, combineKept: true,
          message: `Kept everything this run already did in Sellercloud, so the next press carries on from there and nothing is broken down twice.${dropped.length ? ` Cleared ${dropped.join(", ")}, which Sellercloud refused, so it's sent again.` : ""}` });
      }
      const keys = [doneKey(itemId), doneKey(itemId + "#g1"), doneKey(itemId + "#g2"), doneKey(itemId + "#g3"),
        ...Array.from({ length: SPLIT_MAX }, (_, i) => doneKey(`${itemId}#o${i + 1}`)),
        ...["groups", "disassembled", "disrec", "emptied", "leftover", "mixrun"].map((k) => lockKey(k, itemId))];
      // A split run: the other cards' marks go too (from the saved parts, and the running job's cards).
      const gr = await readRec("groups", itemId);
      const partIds = new Set((Array.isArray(gr) ? gr : []).filter((x) => x && x.key && x.itemId).map((x) => String(x.itemId)));
      if (env.JOBS) { const lj = await jobCall(env, "/get", { itemIds: [itemId] }).catch(() => null); for (const o of lj?.jobs?.[0]?.outputs || []) partIds.add(String(o.itemId)); }
      for (const id of partIds) if (id.toLowerCase() !== itemId.toLowerCase()) keys.push(lockKey("splitof", id));
      // A mix run's records per source and per 0.1 product.
      const mr = await readRec("mixrun", itemId);
      for (const x of mr?.sources || []) keys.push(lockKey("disrec", mixKey(itemId, x.sku)), lockKey("disassembled", mixKey(itemId, x.sku)), lockKey("brbase", mixKey(itemId, "base:" + x.bridge)));
      for (const x of mr?.parts || []) keys.push(lockKey("emptied", mixKey(itemId, x.sku)));
      // Dec 3: a split run that stopped part way keeps the parts Sellercloud confirmed assembled (and the run's saved
      // parts), so the next Run does only the rest. Clearing those too would let a finished part be sent again.
      const kept = [];
      if (Array.isArray(gr) && gr.some((x) => x && x.key)) {
        const okKeys = [];
        for (let i = 0; i < gr.length; i++) {
          const h = await durable.match(doneKey(gr[i].key));
          let rec = null; try { rec = h ? JSON.parse(await h.text()) : null; } catch { rec = null; }
          if (rec && rec.confirmed !== false && !rec.recipeUsed) okKeys.push(gr[i]);
        }
        if (okKeys.length && okKeys.length < gr.length) {
          const keep = new Set([...okKeys.map((x) => doneKey(x.key).url), lockKey("groups", itemId).url]);
          for (let i = keys.length - 1; i >= 0; i--) if (keep.has(keys[i].url)) keys.splice(i, 1);
          kept.push(...okKeys.map((x) => `${x.kits} × ${x.sku}`));
        }
      }
      const had = [];
      for (const k of keys) { if (await durable.match(k)) had.push(new URL(k.url).pathname.split("/")[1]); await durable.delete(k); }
      // Dec 4: the stopped job goes too (its finished parts stay in the kept records), so the Hub opens on the plan again.
      if (kept.length && env.JOBS) await jobCall(env, "/forget", { itemId }).catch(() => null);
      if (kept.length) return json({ cleared: true, itemId, had: [...new Set(had)], kept,
        message: `Cleared the parts that didn't finish. Kept ${kept.join(", ")} as assembled, so the next Run does only the rest. Check Sellercloud first.` });
      if (env.JOBS) await jobCall(env, "/forget", { itemId }).catch(() => null);
      return json({ cleared: true, itemId, had: [...new Set(had)],
        message: had.length ? `Cleared this production's run records (${[...new Set(had)].join(", ")}). Check Sellercloud first: the next Run sends again.` : "This production had no run records." });
    }

    case "/assemble/job": {
      if (request.method === "GET") {
        const ids = (url.searchParams.get("jobIds") || "").split(",").map((x) => x.trim()).filter(Boolean);
        const items = [...url.searchParams.getAll("itemId"), ...(url.searchParams.get("itemIds") || "").split(",")].map((x) => x.trim()).filter(Boolean);
        if (!ids.length && !items.length) return json({ error: "Add ?itemId= or ?jobIds=." }, 400);
        const r = await jobCall(env, "/get", { jobIds: ids, itemIds: items });
        return json({ jobs: r.jobs || [] });
      }
      let body;
      try { body = await request.json(); } catch { return json({ error: "Send the details as JSON." }, 400); }
      try { return json(await startJob(env, body || {})); }
      catch (e) {
        const st = e instanceof HttpError ? e.status : 500;
        return json({ error: e.message || String(e), ...(e.busy ? { busy: true, call: e.call, said: e.said, retryAt: e.retryAt || null } : {}),
          ...(e.plan ? { plan: e.plan } : {}), ...(e.job ? { job: e.job } : {}) }, st);
      }
    }
    case "/assemble/jobs": {
      const r = await jobCall(env, "/list", { active: url.searchParams.get("active") === "1" });
      return json({ jobs: r.jobs || [] });
    }
    case "/assemble/job/cancel":
    case "/assemble/job/ack": {
      let body = {};
      try { body = (await request.json()) || {}; } catch {}
      const r = await jobCall(env, p0 === "/assemble/job/ack" ? "/ack" : "/cancel", body);
      const { status, ...rest } = r;
      return json(rest, status);
    }

    case "/assemble/kit-setup": {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Send the details as JSON." }, 400); }
      const r = await kitSetup(env, body || {});
      return json(r, r.preview || r.saved || r.pending || r.continue ? 200 : 409);
    }
    case "/assemble/setup":
    case "/assemble/produce": {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Send the details as JSON." }, 400); }
      if (body?.outputs != null) return json({ error: "Split runs go through the background run (POST /assemble/job)." }, 400);
      if (p0 === "/assemble/setup") { const r = await setupProduction(env, body || {}); return json(r, r.saved || r.pending || r.continue ? 200 : 409); }
      // assembleSent / disassembleSent (for the Hub, Nov 19): true once that item's assembly or break-down has been
      // sent to Sellercloud, confirmed or not. The Hub stops calling by itself once assembleSent is true and not done.
      const iid = String(body?.itemId || "").trim();
      const sentFlags = () => itemSentFlags(iid);
      let r;
      try { r = await produceProduction(env, body || {}); }
      catch (e) {
        const st = e instanceof HttpError ? e.status : 500;
        return json({ error: e.message || String(e), ...(e.busy ? { busy: true, call: e.call, said: e.said, retryAt: e.retryAt || null } : {}),
          ...(await sentFlags().catch(() => ({}))) }, st);
      }
      return json({ ...r, ...(await sentFlags()) }, r.done ? 200 : 409);
    }

    case "/assemble/refresh": {
      // The Hub's "Refresh from Sellercloud" button. {sku} refreshes one product now (2-3 Sellercloud calls).
      // Without a sku it runs the full copy in short steps: send {start:true} on the first press, then keep
      // calling while the answer has continue:true. Writes only to the Sellercloud Products board.
      let body = {};
      try { body = (await request.json()) || {}; } catch {}
      const sku = String(body.sku || url.searchParams.get("sku") || "").trim();
      if (sku) return json(await refreshOne(env, sku));
      // Its own quick pass in short steps (runManualRefresh): new and changed products only, each step well
      // inside the Hub's wait. pass.{checked,total} keep the shape the Hub's progress bar reads.
      const out = await runManualRefresh(env, { start: body.start === true || url.searchParams.get("start") === "1" });
      if (out.skipped) return json({ continue: true, waiting: true, message: out.message });
      const s = out.state, finished = !!s.done;
      const pass = { checked: s.checked, total: s.total, finished, created: s.created, updated: s.updated };
      return json({ pass, seconds: out.seconds, continue: !finished && !out.stoppedBusy, finished,
        message: finished ? `Refresh finished: ${s.checked} products checked, ${s.created} added, ${s.updated} updated.`
          : out.stoppedBusy ? "Sellercloud is busy; press Refresh again in a minute." : `Refreshing… ${s.checked}${s.total ? " of " + s.total : ""} products checked.` });
    }

    case "/assemble/bridge": {
      const sku = (url.searchParams.get("sku") || "").trim();
      if (!sku) return json({ error: "Add ?sku=... (the source product's SKU)." }, 400);
      return json(await bridgeFor(env, sku));
    }

    case "/assemble": {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Send the details as JSON." }, 400); }
      const result = await assembleKit(env, body || {});
      return json(result, result.done ? 200 : 409);
    }

    case "/bins": {
      const sku = (url.searchParams.get("sku") || "").trim();
      if (!sku) return json({ error: "Add ?sku=..." }, 400);
      const { bins, raw } = await productBins(env, sku);
      const out = { sku, warehouseId: assembleWarehouse(env), bins };
      if (url.searchParams.get("raw") === "1") out.rawReply = raw.slice(0, 4000);
      return json(out);
    }

    case "/cachecheck": {
      const works = await cacheWorks();
      return json({ works, host: url.hostname, note: works ? "Saved steps are remembered." : "Cloudflare didn't keep the test entry, so the worker can't remember finished steps on this address." });
    }

    case "/assemblediag": {
      // Read-only, in light parts so each stays inside Cloudflare's limits:
      //   (default) every assemble/disassemble/serial/work-order SOAP call with its fields
      //   part=send   the user, bins, the kit's parts, and exactly what an assembly of 1 would send (needs sku)
      //   part=stock  the kit's and parts' totals and every bin-row field (needs sku)
      //   part=rest   the Kits import columns and REST kit/assemble endpoints
      const part = (url.searchParams.get("part") || "calls").trim().toLowerCase();
      const sku = (url.searchParams.get("sku") || "").trim();
      const out = { part, nextParts: ["calls", "send", "stock", "rest"].filter((x) => x !== part) };
      const kitPartsOf = async () => {
        const xml = await soapCall(env, "ProductKit_GetKitDetails", `<KitParentProductID>${xmlEsc(sku)}</KitParentProductID>`);
        return tagAll(xml, "KitItemDetail").map((d) => Object.fromEntries([...d.matchAll(/<(?:\w+:)?(\w+)>([^<]*)<\/(?:\w+:)?\1>/g)].map((m) => [m[1], xmlUnesc(m[2])])));
      };
      if (part === "calls") {
        const wsdl = await wsdlText(env);
        const names = wsdlOpNames(wsdl);
        const pick = names.filter((n) => /assembl|serial|workorder/i.test(n)).sort().slice(0, 40);
        out.calls = [];
        for (const n of pick) out.calls.push({ name: n, fields: await opFields(env, n) });
        out.kitCalls = names.filter((n) => /kit/i.test(n) && !/assembl/i.test(n)).sort().slice(0, 60);
      } else if (part === "send") {
        try {
          const ux = await soapCall(env, "GetCurrentUser", "");
          out.apiUser = { assemblyUserIdSent: await scUserId(env), ids: Object.fromEntries([...ux.matchAll(/<(?:\w+:)?(\w*ID)>([^<]*)</gi)].slice(0, 20).map((m) => [m[1], m[2]])) };
        } catch (e) { out.apiUser = { error: e.message }; }
        for (const [k, role] of [["fromBin", "From"], ["toBin", "To"]]) {
          const v = (url.searchParams.get(k) || "").trim();
          if (v) { try { out[k] = { typed: v, sellercloudName: await realBin(env, v, role) }; } catch (e) { out[k] = { typed: v, error: e.message }; } }
        }
        if (sku) {
          try { out.kitParts = await kitPartsOf(); } catch (e) { out.kitParts = { error: e.message }; }
          try {
            const parts = Array.isArray(out.kitParts) ? out.kitParts.map((p) => ({ sku: p.ChildProductId || p.ChildProductID, perKit: Number(p.Qty) })).filter((p) => p.sku && p.perKit > 0) : [];
            const b = await assembleBody(env, { sku, qty: 1, fromBin: out.fromBin?.sellercloudName || "(From bin)", toBin: out.toBin?.sellercloudName || "(To bin)", userId: await scUserId(env), itemId: "", parts });
            out.assembleWouldSend = { fromWsdl: b.fromWsdl, fields: b.filled };
          } catch (e) { out.assembleWouldSend = { error: e.message }; }
        } else out.note = "Add &sku=FINAL to see what an assembly would send.";
      } else if (part === "stock") {
        if (!sku) return json({ error: "Add &sku=FINAL." }, 400);
        let parts = [];
        try { parts = (await kitPartsOf()).map((p) => p.ChildProductId || p.ChildProductID).filter(Boolean); } catch {}
        out.stock = [];
        for (const x of [sku, ...parts].slice(0, 4)) {
          const row = { sku: x };
          // Spaced out: Sellercloud answered 409 (too many requests) when these ran back to back (Nov 19).
          if (out.stock.length) await sleep(2000);
          try { row.warehouses = await warehouseTotals(env, x); } catch (e) { row.warehouses = { error: e.message }; }
          await sleep(1000);
          try { row.binRows = binRowsAll((await productBins(env, x)).raw).slice(0, 20); } catch (e) { row.binRows = { error: e.message }; }
          out.stock.push(row);
        }
      } else if (part === "rest") {
        try { out.kitImportTemplate = await scGet(env, "/Catalog/Imports/Kits/Template"); } catch (e) { out.kitImportTemplate = { error: e.message }; }
        out.restKitEndpoints = "Open /apidocs?q=kit|assembl for these.";
      } else return json({ error: "part must be calls, send, stock or rest." }, 400);
      return json(out);
    }

    case "/soapops": {
      return json(await soapOps(env, url.searchParams.get("q") || "bin", (url.searchParams.get("type") || "").trim()));
    }

    case "/kittool": {
      // Read-only test (Nov 23): does the web Kit tab's own JSON call (KitTool/Load) accept the worker's REST token?
      // Sends one Load per host, no Save. Answers each host's status and reply (long text trimmed).
      const sku = (url.searchParams.get("sku") || "").trim();
      if (!sku) return json({ error: "Add ?sku=KIT SKU." }, 400);
      return json(await kitToolLoadTest(env, sku));
    }

    case "/kitimport": {
      // Read-only troubleshooting for the Kits import: the template columns, recent jobs, and one job's status.
      const out = {};
      const short = (v) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (typeof x === "string" && x.length > 2000 ? x.slice(0, 2000) + "…" : x)));
      try { out.template = short(await scGet(env, "/Catalog/Imports/Kits/Template")); } catch (e) { out.template = { error: e.message }; }
      try { const d = await scGet(env, "/QueuedJobs", { pageNumber: 1, pageSize: 10 }); out.recentJobs = short((d?.Items || d?.items || d || []).slice?.(0, 10) ?? d); }
      catch (e) { out.recentJobs = { error: e.message }; }
      const job = url.searchParams.get("job");
      if (job) {
        try { out.job = short(await scGet(env, "/QueuedJobs", { jobID: job })); } catch (e) { out.job = { error: e.message }; }
        try { out.jobDetail = short(await scGet(env, `/QueuedJobs/${encodeURIComponent(job)}`)); } catch (e) { out.jobDetail = { error: e.message }; }
        try { out.jobLog = short(await scGet(env, `/QueuedJobs/${encodeURIComponent(job)}/Logs`, { pageNumber: 1, pageSize: 50 })); } catch (e) { out.jobLog = { error: e.message }; }
        out.statusNames = JOB_STATUS;
      }
      return json(out);
    }

    case "/apidocs": {
      // Lists Sellercloud API paths matching a word (default: bins), from your server's own API docs.
      const base = await getBase(env);
      const q = new RegExp(url.searchParams.get("q") || "bin|location|skustack|wms", "i");
      let doc = null;
      for (const path of ["/swagger/docs/v1", "/swagger/v1/swagger.json"]) {
        const r = await fetch(base.replace(/\/api$/i, "") + path);
        if (r.ok) { doc = await r.json().catch(() => null); if (doc) break; }
      }
      if (!doc?.paths) return json({ error: "Couldn't read the API docs from your Sellercloud server." }, 502);
      const hits = [];
      for (const [path, ops] of Object.entries(doc.paths))
        for (const [method, op] of Object.entries(ops))
          if (q.test(path) || q.test(op.summary || "") || q.test((op.tags || []).join(" ")))
            hits.push({ method: method.toUpperCase(), path, summary: op.summary || "", params: (op.parameters || []).map((p) => p.name) });
      return json({ matches: hits.length, endpoints: hits.slice(0, 60) });
    }

    case "/sync": {
      try {
        const summary = await runSync(env, { dry: url.searchParams.get("dry") === "1", seconds: 20 });
        return json(summary);
      } catch (e) {
        if (/too many subrequests/i.test(e.message || ""))
          return json({ error: "Cloudflare's request limit for this plan was reached. Add SUBREQUEST_LIMIT as Text = 45 and try again." }, 500);
        throw e;
      }
    }

    case "/warehouses": {
      const info = await warehouseInfo(env, []);
      return json({
        warehouses: Object.entries(info).map(([id, i]) => ({
          warehouseId: Number(id),
          warehouse: i.name,
          sellable: i.sellable,
          counted: counts(env, { warehouseId: Number(id), warehouse: i.name, sellable: i.sellable }),
        })),
      });
    }

    case "/images": {
      const sku = url.searchParams.get("sku");
      if (!sku) return json({ error: "Add ?sku=..." }, 400);
      const data = await scGet(env, "/ProductImage", { productID: sku });
      const list = Array.isArray(data) ? data : data?.Images || data?.Items || [];
      return json({
        sku,
        images: list.map((i) => ({ url: i.Url ?? null, isDefault: !!i.IsDefault })),
      });
    }

    default:
      return json({ error: "Unknown path. Try /health, /products, /qty, /companies, /warehouses, /images or /sync." }, 404);
  }
}

// ---- Platform catalog look-ups (read-only GETs). Nov 19: Shragy wants the Hub to make a production's final SKU in a
// platform company (Temu, LG DEALS LLC, EAST AND WEST SALES, Walmart company, WOOT); these read how those SKUs look.
async function companyList(env) {
  const data = await scGet(env, "/Companies", { pageNumber: 1, pageSize: 500 });
  return (Array.isArray(data) ? data : data?.Items || data?.Companies || []).map((c) => ({
    companyId: c.ID ?? c.Id ?? c.CompanyID ?? null,
    company: c.CompanyName ?? c.Name ?? null,
  }));
}
const normCo = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// The platform companies' ids for the final-SKU search (/assemble/find), from Sellercloud's company list
// (1 call, kept 6 hours). If the list can't be read, the search falls back to WAREHOUSE only and says so.
let finalCoCache = null;
async function finalCompanies(env) {
  const want = [...new Set(platformList(env).map((x) => x.company).filter(Boolean))];
  const key = want.map(normCo).join("|");
  if (finalCoCache && finalCoCache.key === key && Date.now() - finalCoCache.at < 6 * 3600e3) return finalCoCache.v;
  let list;
  try { list = await companyList(env); } catch {
    return { ids: [], names: ["WAREHOUSE"], note: "Couldn't read Sellercloud's company list, so only WAREHOUSE was searched." };
  }
  const found = want.map((w) => (/^\d+$/.test(w) ? list.find((c) => String(c.companyId) === w) : list.find((c) => normCo(c.company) === normCo(w)))).filter(Boolean);
  const missing = want.filter((w) => !found.some((c) => String(c.companyId) === w || normCo(c.company) === normCo(w)));
  const v = { ids: found.map((c) => c.companyId), names: ["WAREHOUSE", ...found.map((c) => c.company)],
    note: missing.length ? `No Sellercloud company named ${missing.join(", ")}, so it wasn't searched.` : null };
  finalCoCache = { key, at: Date.now(), v };
  return v;
}
function pickCompany(list, want) {
  if (/^\d+$/.test(want)) return list.find((c) => String(c.companyId) === want) || { companyId: want, company: null };
  const w = normCo(want);
  return list.find((c) => normCo(c.company) === w) || list.find((c) => normCo(c.company).includes(w)) || null;
}
function catalogRow(p) {
  return {
    sku: p.ID ?? p.ProductID ?? null,
    name: p.ProductName ?? null,
    companyId: p.CompanyID ?? null,
    company: p.CompanyName ?? null,
    type: p.ProductType ?? p.ProductTypeName ?? null,
    kit: p.IsKit ?? p.Kit ?? null,
    created: p.CreatedOn ?? p.DateCreated ?? null,
    available: num(p.InventoryAvailableQty),
  };
}
async function catalogLook(env, { company, q, sku, page = 1, raw = false }) {
  let co = null;
  if (company) {
    co = pickCompany(await companyList(env), company);
    if (!co) throw new HttpError(404, `No Sellercloud company matches "${company}".`);
  }
  const params = { pageNumber: page, pageSize: 50, companyID: co ? [co.companyId] : undefined };
  if (q) params.Keyword = q;
  if (sku) params.SKU = [sku];
  const data = await scGet(env, "/catalog", params);
  const items = (data.Items || []).filter((p) => !co || String(p.CompanyID) === String(co.companyId));
  const out = { company: co, q: q || null, sku: sku || null, page, totalResults: data.TotalResults ?? null, items: items.map(catalogRow) };
  if (raw && items[0]) out.fieldsOfFirst = Object.keys(items[0]);
  return out;
}

// ---- Create final SKU (Nov 19, Shragy): a production from a WAREHOUSE listing gets a final SKU made in the platform's
// company. His rules: the platform's prefix goes at the start of the SKU, then the same SKU, short and simple.
// "you write FBA OR FBM IN THE SKU"; East and West is "EAW"; "wfs is wfs"; e.g. Woot: WOOT cookies and cream 1LB.
// The company is separate from the prefix. Each company can be changed with a Text variable (PLATFORM_COMPANY_<KEY>),
// e.g. PLATFORM_COMPANY_WFS (assumed "Walmart company" until he says otherwise).
const PLATFORMS = [
  { key: "TEMU", label: "Temu", prefix: "Temu", company: "Temu" },
  { key: "BB_FBA", label: "Amazon Betty Bet FBA", prefix: "FBA", company: "LG DEALS LLC" },
  { key: "BB_FBM", label: "Amazon Betty Bet FBM", prefix: "FBM", company: "LG DEALS LLC" },
  { key: "EAW_FBA", label: "Amazon East and West FBA", prefix: "EAW FBA", company: "EAST AND WEST SALES" },
  { key: "EAW_FBM", label: "Amazon East and West FBM", prefix: "EAW FBM", company: "EAST AND WEST SALES" },
  { key: "WALMART", label: "Walmart", prefix: "Walmart", company: "Walmart company" },
  { key: "WFS", label: "WFS", prefix: "WFS", company: "Walmart company" },
  { key: "WOOT", label: "Woot", prefix: "WOOT", company: "WOOT" },
];
function platformList(env) {
  return PLATFORMS.map((x) => {
    const c = String(env["PLATFORM_COMPANY_" + x.key] || "").trim();
    return { ...x, company: c || x.company, companySetting: "PLATFORM_COMPANY_" + x.key };
  });
}
const findPlatform = (env, v) => {
  const w = normCo(v);
  return w ? platformList(env).find((x) => normCo(x.key) === w || normCo(x.label) === w) || null : null;
};
const CREATED_KIND = "created-product";
async function createFinalProduct(env, body) {
  if (!assembleOn(env)) throw new HttpError(403, "Sellercloud writes are switched off. They turn on once ASSEMBLE_ENABLED is set to yes.");
  if (!RUN_KV) throw needKv();
  const sku = String(body.sku || "").trim().replace(/\s+/g, " ");
  const name = String(body.name || "").trim().replace(/\s+/g, " ") || sku;
  const sourceSku = String(body.sourceSku || "").trim();
  if (!sku) return { status: 400, created: false, error: "sku is needed." };
  if (sku.length > 100) return { status: 400, created: false, error: "That SKU is too long (over 100 characters)." };
  if (name.length > 255) return { status: 400, created: false, error: "That name is too long (over 255 characters)." };
  const platform = body.platform ? findPlatform(env, body.platform) : null;
  if (body.platform && !platform) return { status: 400, created: false, error: `Unknown platform "${body.platform}".` };
  const want = String(body.companyId || body.companyName || body.company || platform?.company || "").trim();
  if (!want) return { status: 400, created: false, error: "Pick a platform or a company." };
  const key = sku.toLowerCase();

  // Created before by this route: answer the same again, nothing is sent.
  const rec = await durable.match(lockKey(CREATED_KIND, key));
  if (rec) {
    let r = {}; try { r = JSON.parse(await rec.text()); } catch {}
    if (r && r.sku) return { created: true, already: true, ...r, message: `${r.sku} was already created in ${r.company || "Sellercloud"}. Nothing was sent again.` };
  }
  // Another press is creating it right now.
  if (await isLocked("creating-product", key))
    return { status: 409, created: false, busy: true, error: `${sku} is being created right now. Wait a minute, then look again.` };

  // Already in Sellercloud, in any company: refuse and show it.
  const found = await scGet(env, "/catalog", { SKU: [sku], pageNumber: 1, pageSize: 5 });
  const hit = (found.Items || []).find((p) => String(p.ID ?? p.ProductID ?? "").toLowerCase() === key);
  if (hit) return { status: 409, created: false, exists: true, existing: catalogRow(hit),
    error: `${hit.ID ?? sku} already exists in Sellercloud (company ${hit.CompanyName || hit.CompanyID || "?"}). Nothing was created.` };

  const companies = await companyList(env);
  const co = /^\d+$/.test(want) ? companies.find((c) => String(c.companyId) === want) : (companies.find((c) => normCo(c.company) === normCo(want)) || null);
  if (!co) return { status: 400, created: false, error: `No Sellercloud company named "${want}". Nothing was created.`, companies: companies.map((c) => c.company) };
  // Dec 15 (Shragy: "you cannot create any new final sku under LG deals only the others").
  if (/lg\s*deals/i.test(String(co.company || ""))) return { status: 403, created: false, error: "New final SKUs can't be created under LG Deals. Nothing was created." };

  // Product type: copied from the source product (as for the 0.1 products); or given.
  let type = String(body.productType || "").trim();
  let source = null;
  if (sourceSku) {
    source = await findProduct(env, sourceSku);
    if (!source) return { status: 400, created: false, error: `Source ${sourceSku} isn't in Sellercloud. Nothing was created.` };
    type = type || String(source.ProductTypeName ?? source.ProductType ?? "").trim();
  }
  if (!type) return { status: 400, created: false, error: "Couldn't tell the product type (give sourceSku or productType). Nothing was created." };

  const warnings = [];
  if (platform && !sku.toLowerCase().startsWith(platform.prefix.toLowerCase()))
    warnings.push(`The SKU doesn't start with ${platform.prefix}, the ${platform.label} prefix.`);

  // One create per SKU: the lock holds for 2 minutes; a clear refusal from Sellercloud releases it so he can retry,
  // an unclear end keeps it, and the next press finds the product (if it was made) before sending anything.
  await lock("creating-product", key, 120);
  const payload = { CompanyId: Number(co.companyId), ProductSKU: sku, ProductName: name, ProductTypeName: type };
  try {
    await scPost(env, "/Products", payload);
  } catch (e) {
    if (e instanceof HttpError) await durable.delete(lockKey("creating-product", key)).catch(() => {});
    return { status: e.status || 502, created: false, error: `Sellercloud didn't create ${sku}: ${e.message}` };
  }
  const made = { sku, name, companyId: co.companyId, company: co.company, productType: type, sourceSku: sourceSku || null,
    platform: platform ? platform.key : null, at: new Date().toISOString(), itemId: body.itemId ? String(body.itemId).slice(0, 40) : null };
  await durable.put(lockKey(CREATED_KIND, key), JSON.stringify(made));
  let shows = null;
  try { shows = !!(await findProduct(env, sku)); } catch {}
  return { created: true, ...made, showsInCatalog: shows, warnings,
    message: `Created ${sku} in ${co.company}.${shows === false ? " Sellercloud may take a moment to show it." : ""}` };
}

// ---- Labels (Nov 24, Shragy: "i have a different AI that buys the labels and i want that ai to upload it here in the
// system for the right employee to download and ship / i also want in this tab a label dashboard which basicly shows
// how much was spent fro labels and how many we shipped of each product"). Nothing here calls Sellercloud.
// The PDF of each batch is kept in KV (TOKEN_KV, key labels:file:<batchId>, up to 25 MB); the batch and its lines are
// kept in a SQLite Durable Object (LabelStore, binding LABELS), so the dashboard can add them up.
const LABELS_MAX_BYTES = 25 * 1024 * 1024;
const LABELS_MAX_DAYS = 92;
const labelFileKey = (id) => "labels:file:" + id;
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + "T00:00:00Z"));
const dayShift = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
function labelsRange(url) {
  const today = new Date().toISOString().slice(0, 10);
  const to = url.searchParams.get("to") || today;
  const from = url.searchParams.get("from") || dayShift(to, -29);
  if (!isDay(from) || !isDay(to)) throw new HttpError(400, "from and to must be dates like 2026-11-24.");
  if (from > to) throw new HttpError(400, "from is after to.");
  if ((Date.parse(to) - Date.parse(from)) / 86400000 + 1 > LABELS_MAX_DAYS) throw new HttpError(400, `Pick at most ${LABELS_MAX_DAYS} days.`);
  return { from, to };
}
async function labelsCall(env, path, body) {
  if (!env.LABELS) throw new HttpError(501, "Labels aren't switched on yet (the LABELS store isn't deployed).");
  const stub = env.LABELS.get(env.LABELS.idFromName("labels"));
  const r = await stub.fetch("https://labels.internal" + path, { method: "POST", body: JSON.stringify(body || {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status, data.error || "Labels store error.");
  return data;
}
// Checks the uploaded data; returns { batch, lines, problems }.
function labelsCheck(d) {
  const problems = [];
  const str = (v, max) => (v == null ? "" : String(v)).trim().slice(0, max);
  if (!d || typeof d !== "object" || Array.isArray(d)) return { problems: ["data must be a JSON object."] };
  const batchId = str(d.batchId, 200);
  if (!batchId) problems.push("batchId is required.");
  else if (!/^[A-Za-z0-9._-]{1,80}$/.test(batchId)) problems.push("batchId may use only letters, digits, dot, dash and underscore, up to 80 characters.");
  const date = str(d.date, 20);
  if (!isDay(date)) problems.push("date is required as YYYY-MM-DD.");
  const list = Array.isArray(d.labels) ? d.labels : null;
  if (!list || !list.length) problems.push("labels must list at least one label.");
  else if (list.length > 5000) problems.push("labels holds more than 5000 entries; split it into batches.");
  const lines = (list || []).slice(0, 5000).map((l, i) => {
    const n = i + 1;
    if (!l || typeof l !== "object") { problems.push(`labels[${n}] is not an object.`); return null; }
    const sku = str(l.sku, 100);
    if (!sku) problems.push(`labels[${n}]: sku is required.`);
    const qty = Number(l.qty);
    if (!Number.isInteger(qty) || qty < 1) problems.push(`labels[${n}]: qty must be a whole number of 1 or more.`);
    const cost = Number(l.cost);
    if (l.cost == null || l.cost === "" || !Number.isFinite(cost) || cost < 0) problems.push(`labels[${n}]: cost must be a number of 0 or more.`);
    const page = l.page == null || l.page === "" ? null : Number(l.page);
    if (page !== null && (!Number.isInteger(page) || page < 1)) problems.push(`labels[${n}]: page must be a whole number of 1 or more.`);
    return { sku, productName: str(l.productName, 255), qty, carrier: str(l.carrier, 60), service: str(l.service, 100),
      tracking: str(l.tracking, 100), cost: Math.round(cost * 100) / 100, orderId: str(l.orderId, 100), page,
      // Dec 28 (Shragy: Woot labels in the Hub's Woot tab, matched by WIN): optional Woot item number, e.g. "WT1002190A".
      win: str(l.win, 40) };
  });
  const batch = { batchId, date, platform: str(d.platform, 60), employee: str(d.employee, 100), note: str(d.note, 500), carrier: str(d.carrier, 60) };
  return { batch, lines: lines.filter(Boolean), problems };
}
// Carriers (Nov 24, Shragy: "it should always have carrier labels"). Names are matched case-insensitively to the
// known ones; anything else is kept as sent (trimmed); empty = "Unknown".
const CARRIERS = ["GOFO", "UPS", "USPS", "FedEx", "DHL", "OnTrac", "Amazon Shipping", "Veho", "LaserShip"];
const CARRIER_KEY = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const CARRIER_BY_KEY = new Map(CARRIERS.map((c) => [CARRIER_KEY(c), c]));
function normCarrier(v) {
  const t = String(v == null ? "" : v).trim();
  if (!t) return "";
  return CARRIER_BY_KEY.get(CARRIER_KEY(t)) || t;
}
// Batch carrier and per-carrier breakdown, from the batch-level carrier (if sent) and the lines' carriers.
// A package (same tracking, or a no-tracking line with a cost) takes its first line's carrier.
function carrierInfo(batchCarrier, lines) {
  const own = normCarrier(batchCarrier);
  const seen = [...new Set(lines.map((l) => normCarrier(l.carrier)).filter(Boolean))];
  const carrier = own || (seen.length === 1 ? seen[0] : seen.length > 1 ? "Mixed" : "Unknown");
  const fallback = carrier === "Mixed" ? "Unknown" : carrier;
  const per = new Map();
  const get = (c) => per.get(c) || (per.set(c, { carrier: c, labels: 0, units: 0, cost: 0 }), per.get(c));
  const pkg = new Map();
  const eff = [];
  for (const l of lines) {
    let c = normCarrier(l.carrier) || fallback;
    if (l.tracking) { if (pkg.has(l.tracking)) c = pkg.get(l.tracking); else { pkg.set(l.tracking, c); get(c).labels++; } }
    else if (l.cost > 0) get(c).labels++;
    const g = get(c);
    g.units += l.qty || 0; g.cost += l.cost || 0;
    eff.push(c);
  }
  const carriers = [...per.values()].map((x) => ({ ...x, cost: Math.round(x.cost * 100) / 100 })).sort((a, b) => b.cost - a.cost || b.labels - a.labels);
  return { carrier, carriers, lineCarriers: eff };
}
function labelsCarrierParam(url) {
  const raw = url.searchParams.get("carrier");
  if (raw == null || !raw.trim()) return "";
  const k = CARRIER_KEY(raw);
  return k === "unknown" ? "Unknown" : k === "mixed" ? "Mixed" : normCarrier(raw);
}
// Labels in a batch: one per package. Lines with the same tracking number are one package; a line without tracking
// counts as a package when it carries a cost (the guide puts a package's cost on its first line, 0 on the rest).
function labelsCount(lines) {
  const seen = new Set();
  let n = 0;
  for (const l of lines) {
    if (l.tracking) { if (!seen.has(l.tracking)) { seen.add(l.tracking); n++; } }
    else if (l.cost > 0) n++;
  }
  return n;
}
async function labelsUpload(request, env) {
  const want = String(env.LABELS_KEY || "").trim();
  if (!want) return json({ error: "Label uploads are not switched on." }, 501);
  const key = String(request.headers.get("X-Labels-Key") || "").trim();
  if (!key || !safeEqual(key, want)) return json({ error: "Missing or wrong labels key." }, 401);
  if (!env.TOKEN_KV || !env.LABELS) return json({ error: "Label uploads are not switched on." }, 501);
  let form;
  try { form = await request.formData(); } catch { return json({ error: "Send multipart/form-data with a file part and a data part." }, 400); }
  const file = form.get("file");
  const raw = form.get("data");
  const problems = [];
  if (!file || typeof file === "string") problems.push("file (the labels PDF) is required.");
  let data = null;
  if (raw == null) problems.push("data (the JSON text) is required.");
  else { try { data = JSON.parse(typeof raw === "string" ? raw : await raw.text()); } catch { problems.push("data is not valid JSON."); } }
  let bytes = null;
  if (file && typeof file !== "string") {
    if (file.size > LABELS_MAX_BYTES) problems.push("file is over 25 MB; split it into batches.");
    else {
      bytes = await file.arrayBuffer();
      const head = new TextDecoder().decode(new Uint8Array(bytes.slice(0, 5)));
      if (head !== "%PDF-") problems.push("file is not a PDF.");
    }
  }
  const checked = data ? labelsCheck(data) : { problems: [] };
  problems.push(...(checked.problems || []));
  if (problems.length) return json({ error: problems.join(" "), problems }, 400);
  const { batch, lines } = checked;
  batch.labels = labelsCount(lines);
  batch.units = lines.reduce((s, l) => s + l.qty, 0);
  batch.totalCost = Math.round(lines.reduce((s, l) => s + l.cost, 0) * 100) / 100;
  batch.fileSize = bytes.byteLength;
  batch.uploadedAt = new Date().toISOString();
  await env.TOKEN_KV.put(labelFileKey(batch.batchId), bytes, { metadata: { size: bytes.byteLength, at: batch.uploadedAt } });
  const saved = await labelsCall(env, "/put", { batch, lines });
  return json({ ok: true, batchId: batch.batchId, carrier: carrierInfo(batch.carrier, lines).carrier, labels: batch.labels, units: batch.units, totalCost: batch.totalCost, replaced: !!saved.replaced });
}
// PDF downloads. /labels/file (Hub key) honours Range: bytes=a-b for chunked downloads; /labels/dl serves a signed,
// 15-minute link (POST /labels/file-link) so the browser downloads straight from the worker, with no key in the link.
const labelsFilename = (batch) => `labels-${batch.date}-${batch.batchId}.pdf`;
const labelsLinkSecret = (env) => String(env.ASSEMBLE_KEY || env.APP_KEY || "").trim();
async function labelsSign(secret, batchId, exp) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode("labels-dl:" + secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${batchId}|${exp}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function labelsPdf(env, request, batchId, filename, cors) {
  const base = { "content-type": "application/pdf", "content-disposition": `attachment; filename="${filename}"`, "accept-ranges": "bytes",
    "cache-control": "private, no-store", ...(cors === "any" ? { "access-control-allow-origin": "*", "access-control-expose-headers": "Content-Disposition, Content-Range, Content-Length, Accept-Ranges" } : cors ? { ...corsHeaders(), "access-control-expose-headers": "Content-Disposition, Content-Range, Content-Length, Accept-Ranges" } : {}) };
  const range = (request.headers.get("Range") || "").trim();
  const m = range.match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    const buf = await env.TOKEN_KV.get(labelFileKey(batchId), "arrayBuffer");
    if (!buf) return null;
    const total = buf.byteLength;
    let a, b;
    if (m[1]) { a = Number(m[1]); b = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1; }
    else { a = Math.max(0, total - Number(m[2])); b = total - 1; }
    if (a >= total || a > b) return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${total}` } });
    const part = buf.slice(a, b + 1);
    return new Response(request.method === "HEAD" ? null : part, { status: 206, headers: { ...base, "content-range": `bytes ${a}-${b}/${total}`, "content-length": String(part.byteLength) } });
  }
  const got = await env.TOKEN_KV.getWithMetadata(labelFileKey(batchId), "stream");
  if (!got || !got.value) return null;
  const size = got.metadata && got.metadata.size;
  const headers = { ...base, ...(size ? { "content-length": String(size) } : {}) };
  if (request.method === "HEAD") { try { await got.value.cancel(); } catch {} return new Response(null, { headers }); }
  return new Response(got.value, { headers });
}
async function labelsDirect(request, env, url) {
  const gone = () => new Response("This download link has expired. Open it again from the Hub.", { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  const batchId = (url.searchParams.get("batchId") || "").trim();
  const exp = (url.searchParams.get("exp") || "").trim();
  const sig = (url.searchParams.get("sig") || "").trim().toLowerCase();
  const secret = labelsLinkSecret(env);
  if (!secret || !env.TOKEN_KV || !/^[A-Za-z0-9._-]{1,80}$/.test(batchId) || !/^\d{1,12}$/.test(exp) || !/^[0-9a-f]{64}$/.test(sig)) return gone();
  if (Number(exp) < Math.floor(Date.now() / 1000)) return gone();
  if (!safeEqual(sig, await labelsSign(secret, batchId, Number(exp)))) return gone();
  let batch;
  try { ({ batch } = await labelsCall(env, "/get", { batchId })); } catch { return new Response("That batch isn't there any more.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }); }
  // CORS (Nov 25): the FBM printing tab reads the PDF it was given a link to. The signed, 15-minute link is itself the
  // permission, so any origin may read it (the Hub's frame origin isn't always a monday.com / monday.app host).
  const res = await labelsPdf(env, request, batchId, labelsFilename(batch), "any");
  return res || new Response("That batch's PDF isn't there.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" } });
}
async function labelsRoute(request, env, path, url) {
  switch (path) {
    case "/labels/batches": {
      const { from, to } = labelsRange(url);
      return json(await labelsCall(env, "/list", { from, to, carrier: labelsCarrierParam(url) }));
    }
    case "/labels/batch": {
      const batchId = (url.searchParams.get("batchId") || "").trim();
      if (!batchId) return json({ error: "Add ?batchId=..." }, 400);
      return json(await labelsCall(env, "/get", { batchId }));
    }
    case "/labels/file": {
      const batchId = (url.searchParams.get("batchId") || "").trim();
      if (!/^[A-Za-z0-9._-]{1,80}$/.test(batchId)) return json({ error: "Add ?batchId=..." }, 400);
      if (!env.TOKEN_KV) return json({ error: "Labels aren't switched on yet." }, 501);
      const { batch } = await labelsCall(env, "/get", { batchId });
      const res = await labelsPdf(env, request, batchId, labelsFilename(batch), true);
      return res || json({ error: "That batch's PDF isn't there." }, 404);
    }
    case "/labels/file-link": {
      let body = {};
      try { body = (await request.json()) || {}; } catch {}
      const batchId = String(body.batchId || "").trim();
      if (!/^[A-Za-z0-9._-]{1,80}$/.test(batchId)) return json({ error: "batchId is needed." }, 400);
      const secret = labelsLinkSecret(env);
      if (!secret) return json({ error: "Download links aren't switched on." }, 501);
      const { batch } = await labelsCall(env, "/get", { batchId });
      const exp = Math.floor(Date.now() / 1000) + 15 * 60;
      const sig = await labelsSign(secret, batchId, exp);
      const link = new URL("/labels/dl", url.origin);
      link.searchParams.set("batchId", batchId); link.searchParams.set("exp", String(exp)); link.searchParams.set("sig", sig);
      return json({ url: link.toString(), expiresAt: new Date(exp * 1000).toISOString(), size: batch.fileSize || null, filename: labelsFilename(batch) });
    }
    case "/labels/delete": {
      // Dec 4 (Shragy: "any label uploaded we should havew the option to delete"): removes one uploaded batch, its
      // lines, its printed marks and its PDF. The Hub asks to confirm and checks Labels Edit first. A short record
      // of what was deleted (and by whom) is kept in deleted_batches.
      let body = {};
      try { body = (await request.json()) || {}; } catch {}
      const batchId = String(body.batchId || "").trim();
      if (!/^[A-Za-z0-9._-]{1,80}$/.test(batchId)) return json({ error: "batchId is needed." }, 400);
      const r = await labelsCall(env, "/delete", { batchId, by: String(body.by || "").trim().slice(0, 100) || "Someone" });
      if (env.TOKEN_KV) { try { await env.TOKEN_KV.delete(labelFileKey(batchId)); } catch {} }
      return json({ ok: true, batchId, deleted: r.deleted || null });
    }
    case "/labels/downloaded": {
      let body = {};
      try { body = (await request.json()) || {}; } catch {}
      const batchId = String(body.batchId || "").trim();
      if (!batchId) return json({ error: "batchId is needed." }, 400);
      await labelsCall(env, "/downloaded", { batchId, by: String(body.by || "").trim().slice(0, 100) || "Someone" });
      return json({ ok: true });
    }
    case "/labels/product-days": {
      // Dec 13 (Shragy: "a breakdown by product, how much we sold of each product by day"; look B). Read-only:
      // units, labels and spend per product per day. ?platform= keeps one platform (trimmed, case-insensitive,
      // exact); ?otherThan=a,b,c keeps batches whose platform is none of those (empty included); ?carrier= as /stats.
      const { from, to } = labelsRange(url);
      const platform = (url.searchParams.get("platform") || "").trim().slice(0, 60);
      const otherThan = (url.searchParams.get("otherThan") || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20);
      return json(await labelsCall(env, "/product-days", { from, to, platform, otherThan, carrier: labelsCarrierParam(url) }));
    }
    case "/labels/stats": {
      const { from, to } = labelsRange(url);
      const groupBy = (url.searchParams.get("groupBy") || "day").toLowerCase();
      if (!["day", "week", "month"].includes(groupBy)) return json({ error: "groupBy is day, week or month." }, 400);
      return json(await labelsCall(env, "/stats", { from, to, groupBy, carrier: labelsCarrierParam(url),
        ...(url.searchParams.get("raw") === "1" ? {} : { skuMap: await labelsTitleMap(env) }) }));
    }
  }
  return json({ error: "Not found." }, 404);
}

// ---- Scan station (Nov 25, Shragy: "the system should work with a scan lets say you scan the first product it prints out
// all labels fro that product devided by qty and you move on to the next product", "lets start just with temu",
// "they are going to scan a UPC", "i need it in the hub only"). The Hub's FBM printing tab is the station. It reads the day's uploaded label batches, finds a scanned UPC's SKUs in Sellercloud (read-only), and
// prints that product's labels grouped by units per package, a header sheet before each group. Nothing here buys,
// changes or uploads labels, and nothing writes to Sellercloud. The only things it saves are in the labels store:
// which packages were printed (so they aren't printed twice) and UPC -> label SKU links picked on the station.
const SCAN_UPC_TTL = 7 * 24 * 60 * 60; // seconds a UPC's Sellercloud SKUs are kept in KV
const upcDigits = (v) => String(v == null ? "" : v).replace(/\D/g, "");
const upcKey = (v) => upcDigits(v).replace(/^0+/, "");
// The SKU without a platform prefix ("Temu - X", "FBM X", "EAW FBM X", "Walmart X", "WOOT X"), letters and digits only,
// so a label's "Temu X" and Sellercloud's "X" match.
function scanSkuKey(s) {
  let t = String(s == null ? "" : s).toLowerCase().trim();
  for (let i = 0; i < 2; i++) t = t.replace(/^(temu|eaw\s*fbm|eaw\s*fba|eaw|fbm|fba|walmart|wfs|woot)(?=[\s\-_:.]|$)[\s\-_:.]*/, "");
  return t.replace(/[^a-z0-9]/g, "");
}
// Sellercloud products whose UPC is the scanned one. Tries the catalog's UPC filter, then a keyword search, then the
// Sellercloud Products board (read-only); keeps only products whose UPC really matches. Found answers are kept 7 days.
async function scanUpcProducts(env, raw) {
  const key = upcKey(raw);
  if (key.length < 6) throw new HttpError(400, "That doesn't look like a UPC.");
  const ck = "labels:upc:" + key;
  if (env.TOKEN_KV) {
    const hit = await env.TOKEN_KV.get(ck, "json").catch(() => null);
    if (hit && Array.isArray(hit.products) && hit.products.length) return { ...hit, cached: true };
  }
  const digits = upcDigits(raw);
  const same = (p) => upcKey(p.UPC ?? p.upc) === key;
  const out = new Map();
  const add = (p, from) => {
    const x = p.sku ? p : slimProduct(p);
    if (!x.sku || out.has(String(x.sku).toLowerCase())) return;
    out.set(String(x.sku).toLowerCase(), { sku: String(x.sku), name: x.name || "", company: x.company || "", imageUrl: x.imageUrl || null, from });
  };
  let scError = null;
  const tries = [{ UPC: digits }, { Keyword: digits }];
  if (digits.length === 12) tries.push({ Keyword: "0" + digits });
  for (const params of tries) {
    try {
      const d = await scGet(env, "/catalog", { ...params, pageNumber: 1, pageSize: 50 });
      (d.Items || []).filter(same).forEach((p) => add(p, "sellercloud"));
    } catch (e) { scError = e; if (e.busy) break; }
    if (out.size) break;
  }
  if (!out.size && env.MONDAY_TOKEN && env.SYNC_BOARD_ID) {
    try {
      const boardId = syncBoardId(env);
      const vals = [...new Set([digits, key, key.padStart(12, "0"), key.padStart(13, "0")])];
      const d = await mondayApi(env, `query($b:[ID!],$c:[String!]){ boards(ids:$b){ items_page(limit:25, query_params:{rules:[{column_id:"${COLS.upc}", compare_value:${gql(vals)}, operator:any_of}]}){
        items{ id name column_values(ids:$c){ id text value } } } } }`, { b: [boardId], c: [COLS.sku, COLS.upc, COLS.photo] });
      for (const it of d.boards?.[0]?.items_page?.items || []) {
        const cv = Object.fromEntries(it.column_values.map((c) => [c.id, c]));
        let photo = null;
        try { photo = JSON.parse(cv[COLS.photo]?.value || "null")?.url || null; } catch {}
        if (upcKey(cv[COLS.upc]?.text) === key) add({ sku: (cv[COLS.sku]?.text || "").trim(), name: it.name, company: "WAREHOUSE", imageUrl: photo }, "board");
      }
    } catch {}
  }
  const products = [...out.values()];
  if (!products.length && scError) throw scError;
  const res = { upc: digits, products };
  if (products.length && env.TOKEN_KV) await env.TOKEN_KV.put(ck, JSON.stringify(res), { expirationTtl: SCAN_UPC_TTL }).catch(() => {});
  return res;
}
// A channel SKU without its platform name: "TEMU - M&Ms Peanut butter" -> "M&Ms Peanut butter".
function labelsBaseSku(sku) {
  return String(sku || "").replace(/^\s*(temu|eaw\s*fbm|eaw\s*fba|eaw|fbm|fba|walmart|wfs|woot)\s*[-_:.]\s*/i, "").trim();
}
const LABELS_TITLE_KEY = "labels:titlesku:v1";
async function labelsTitleMap(env) {
  try { return JSON.parse((env.TOKEN_KV && (await env.TOKEN_KV.get(LABELS_TITLE_KEY))) || "{}") || {}; } catch { return {}; }
}
const labelsTitle = (t) => String(t || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 200);
// Read-only. Learns product title -> Sellercloud SKU from one Sellercloud order per title (kept in KV, so only new titles
// cost a lookup), then sets line.scSku on every line of the day. A title that can't be resolved is retried the next day.
async function labelsAddScSkus(env, day, date) {
  const all = [];
  for (const b of day.batches || []) for (const l of b.lines || []) all.push(l);
  if (!all.length) return;
  let map = {};
  try { map = JSON.parse((env.TOKEN_KV && (await env.TOKEN_KV.get(LABELS_TITLE_KEY))) || "{}") || {}; } catch { map = {}; }
  const known = (t) => typeof map[t] === "string" && map[t] && !map[t].startsWith("?");
  const byOrder = new Map();
  for (const l of all) {
    const oid = String(l.orderId || "").trim();
    if (!oid) continue;
    if (!byOrder.has(oid)) byOrder.set(oid, new Set());
    byOrder.get(oid).add(labelsTitle(l.sku));
  }
  const need = [...new Set(all.map((l) => labelsTitle(l.sku)))].filter((t) => t && !known(t) && map[t] !== "?" + date);
  if (need.length) {
    const picks = new Set();
    for (const t of need) {
      let singles = 0, any = null;
      for (const [oid, ts] of byOrder) {
        if (!ts.has(t)) continue;
        if (!any) any = oid;
        if (ts.size === 1) { picks.add(oid); if (++singles >= 5) break; }
      }
      if (!singles && any) picks.add(any);
    }
    const ids = [...picks].slice(0, 300);
    const orders = [];
    const stopAt = Date.now() + 12_000;
    for (let i = 0; i < ids.length && Date.now() < stopAt; i += 25) {
      const data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderSourceOrderIDList: ids.slice(i, i + 25) });
      orders.push(...(data?.Items || []));
    }
    // Dec 14: Walmart labels can carry the Sellercloud order ID itself, so plain numbers not found above are read by it.
    const got = new Set(orders.map((o) => String(o.OrderSourceOrderID || "").trim()));
    const byId = ids.filter((x) => !got.has(x) && /^\d{6,10}$/.test(x));
    for (let i = 0; i < byId.length && Date.now() < stopAt; i += 25) {
      let data = null;
      try { data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderIDs: byId.slice(i, i + 25) }); } catch { break; }
      orders.push(...(data?.Items || []));
    }
    const seen = new Map();
    // Two passes: single-product orders first, then mixed orders by elimination or matching name.
    for (let pass = 0; pass < 2; pass++) {
      for (const o of orders) {
        const titles = [...(byOrder.get(String(o.OrderSourceOrderID || "").trim()) || byOrder.get(String(o.ID ?? "").trim()) || [])];
        const items = (o.Items || []).filter((i) => i?.ProductID);
        const pids = [...new Set(items.map((i) => String(i.ProductID)))];
        if (!titles.length || !pids.length) continue;
        if (titles.length === 1 && pids.length === 1) {
          // Nov 27: only learn a real SKU, and only when every single-product sample of the title agrees.
          const t0 = titles[0];
          if (lRealSku(pids[0]) && (!known(t0) || seen.has(t0))) {
            const prev = seen.get(t0);
            if (prev === undefined) { seen.set(t0, pids[0]); map[t0] = pids[0]; }
            else if (prev !== "!" && prev !== pids[0]) { seen.set(t0, "!"); delete map[t0]; }
          }
          continue;
        }
        for (const t of titles) {
          if (known(t) || seen.get(t) === "!") continue;
          const byName = items.filter((i) => labelsTitle(i.DisplayName) === t || labelsTitle(i.ProductName) === t);
          if (byName.length === 1) { map[t] = String(byName[0].ProductID); continue; }
          const used = new Set(titles.filter(known).map((x) => map[x]));
          const left = pids.filter((p) => !used.has(p));
          const open = titles.filter((x) => !known(x));
          if (pass === 1 && open.length === 1 && left.length === 1) map[t] = left[0];
        }
      }
    }
    for (const t of need) if (!known(t) && ids.length && Date.now() < stopAt) map[t] = "?" + date;
    if (env.TOKEN_KV) await env.TOKEN_KV.put(LABELS_TITLE_KEY, JSON.stringify(map)).catch(() => {});
  }
  for (const l of all) {
    const v = map[labelsTitle(l.sku)];
    l.scSku = v && !v.startsWith("?") && lRealSku(v) ? v : null;
  }
}
// Dec 9 (Shragy: a Temu label file mixed HERSHEY'S KISSES Butterbeer 18 oz and 9 oz; "i want to know what caused it and
// make sure it does not happen going foward"). A label line carries only the Temu listing title, and the variants of one
// listing (9 oz and 18 oz, 1 and 2 pack) share that title, so the title can't say which product a label is for. The
// title-learned SKU above either picked one variant for all of them or (samples disagreeing) none, and the Hub then put
// every variant of the title in one print group. Now each line takes its product from its own Temu order in Sellercloud:
// the Temu SKU ID (ProductIDOriginal) and the Sellercloud SKU of that order's item. Read only in Sellercloud; each order
// is read once and kept per day in KV (labels:ordsku:v1:<date>), filled by the 2-minute timer, the day load and Check.
// A line whose order isn't read yet, or can't be tied to one product, is marked pend and the Hub doesn't print it.
const LORD_KEY = (date) => "labels:ordsku:v1:" + date;
const LVAR_KEY = "labels:titlevars:v1";
const lNormTitle = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, ""); // "HERSHEY'S" and "HERSHEY S" alike
async function labelsOrdMap(env, date) {
  try { return (env.TOKEN_KV && (await env.TOKEN_KV.get(LORD_KEY(date), "json"))) || {}; } catch { return {}; }
}
// One Sellercloud order (or the parts of a split order) -> [[temuSkuId, scSku, qty, title]].
function labelsOrdEntry(orders) {
  const items = [];
  for (const o of orders) for (const i of o.Items || o.OrderItems || []) {
    if (!i) continue;
    const s = String(i.ProductID || i.SKU || "").trim(), t = String(i.ProductIDOriginal || "").trim();
    if (!s && !t) continue;
    items.push([t, s, Number(i.Qty ?? i.Quantity) || 0, lNormTitle(i.DisplayName || i.ProductName).slice(0, 140)]);
  }
  return { i: items, n: orders.length, c: orders.every((o) => Number(o.CompanyID) === TEMUSHIP_COMPANY) ? 1 : 0, at: Date.now() };
}
// Orders from Sellercloud into the map: ones never read, and "not in Sellercloud" ones after 15 minutes.
function labelsOrdNeed(ids, map) {
  const now = Date.now();
  return ids.filter((x) => { const e = map[x]; return !e || (!Array.isArray(e.i) && now - (e.x || 0) > 15 * 60_000); });
}
function labelsOrdPut(map, asked, orders) {
  const by = new Map();
  for (const o of orders || []) { const k = String(o.OrderSourceOrderID || "").trim(); if (!k) continue; if (!by.has(k)) by.set(k, []); by.get(k).push(o); }
  let n = 0;
  for (const x of asked) {
    const os = by.get(x);
    map[x] = os && os.length ? labelsOrdEntry(os) : { x: Date.now() };
    n++;
  }
  return n;
}
async function labelsOrdSave(env, date, add) {
  if (!env.TOKEN_KV || !add || !Object.keys(add).length) return;
  const cur = await labelsOrdMap(env, date); // merge with what another run saved meanwhile
  for (const [k, v] of Object.entries(add)) { const c = cur[k]; if (!c || !Array.isArray(c.i) || Array.isArray(v.i)) cur[k] = v; }
  await env.TOKEN_KV.put(LORD_KEY(date), JSON.stringify(cur), { expirationTtl: 60 * 86400 }).catch(() => {});
}
// The day's order ids, those in packages not printed yet first (they are the ones still to print).
function labelsDayOrderIds(day, openOnly = false) {
  const printed = new Set((day.printed || []).map((x) => x.batchId + "|" + x.pkg));
  const open = [], done = [];
  for (const b of day.batches || []) for (const [k, ls] of labelsPackages(b)) {
    const to = printed.has(b.batchId + "|" + k) ? done : open;
    for (const l of ls) { const o = String(l?.orderId || "").trim(); if (o) to.push(o); }
  }
  return [...new Set(openOnly ? open : [...open, ...done])];
}
// Reads the day's orders Sellercloud hasn't given yet (unprinted labels first), until stopAt. Returns { map, read, left }.
async function labelsOrdFill(env, day, date, stopAt, openOnly = false) {
  const map = await labelsOrdMap(env, date);
  const need = labelsOrdNeed(labelsDayOrderIds(day, openOnly), map);
  const add = {};
  let read = 0;
  for (let i = 0; i < need.length && Date.now() < stopAt; i += 25) {
    const part = need.slice(i, i + 25);
    let data;
    try { data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderSourceOrderIDList: part }); }
    catch (e) { console.log("labels orders read stopped: " + String(e?.message || e).slice(0, 200)); break; } // keep what was read
    labelsOrdPut(add, part, data?.Items || []);
    read += part.length;
  }
  if (read) { Object.assign(map, add); await labelsOrdSave(env, date, add); }
  return { map, read, left: need.length - read };
}
// Sets on every line: temuSku (Temu SKU ID), scSku (that order's Sellercloud SKU), skuBy ("order" | "title") and pend
// ("" = ready; "unread" = order not read yet; "nosc" = Sellercloud doesn't have the order and the title is shared by
// variants; "unclear" = the order has several products and this line's title matches none or more than one of them).
// tSku keeps the title-learned SKU (labelsAddScSkus) for the check's comparison.
function labelsApplyOrders(day, map, vars = {}) {
  const st = { lines: 0, order: 0, title: 0, unread: 0, nosc: 0, unclear: 0 };
  const seen = {};
  for (const b of day.batches || []) for (const l of b.lines || []) {
    if (!l || typeof l !== "object") continue;
    st.lines++;
    l.tSku = l.scSku || null;
    const oid = String(l.orderId || "").trim();
    const t = labelsTitle(l.sku), nt = lNormTitle(l.sku || l.productName);
    const e = oid ? map[oid] : null;
    let it = null, pend = "";
    if (e && Array.isArray(e.i) && e.i.length) {
      const distinct = new Map(e.i.map((x) => [x[0] + "|" + x[1], x]));
      if (distinct.size === 1) it = e.i[0];
      else {
        const hit = [...distinct.values()].filter((x) => x[3] && nt && (x[3] === nt || x[3].startsWith(nt.slice(0, 70)) || nt.startsWith(x[3].slice(0, 70))));
        if (hit.length === 1) it = hit[0];
        else {
          // Dec 16 (Shragy: "just match it to the sku"): the order's names didn't match the label title. The one item of
          // the order whose Temu SKU ID or Sellercloud SKU is already known for this title is the label's product.
          const v = { ...(vars[t] || {}), ...(seen[t] || {}) };
          const kSku = new Set(Object.values(v).filter(lRealSku));
          const byKnown = [...distinct.values()].filter((x) => (x[0] && x[0] in v) || kSku.has(x[1]));
          const one = new Set(byKnown.map((x) => x[1]));
          if (byKnown.length && one.size === 1) it = byKnown[0]; else pend = "unclear";
        }
      }
    } else if (e && Array.isArray(e.i)) pend = "unclear";
    else if (e && e.x) pend = "nosc";
    else pend = "unread";
    if (it && (it[0] || lRealSku(it[1]))) {
      l.temuSku = it[0] || ""; l.scSku = lRealSku(it[1]) ? it[1] : null; l.skuBy = "order"; l.pend = "";
      st.order++;
      if (it[0] && t) { const v = (seen[t] = seen[t] || {}); v[it[0]] = it[1]; }
      continue;
    }
    if (it) pend = "unclear";
    if (pend === "nosc" || pend === "unread") {
      // Nov 26 (Shragy): an order Sellercloud doesn't have prints normally. Its product is the title's only known variant;
      // a title known to have more than one variant can't be told apart, so it waits.
      // Dec 16 (Shragy: "everything has a sku so whats the issue" / "just match it to the sku"): a title whose known
      // variants (Temu SKU IDs seen on earlier orders) all go to ONE Sellercloud SKU is that SKU, also while the order
      // isn't read yet. Only a title seen with two or more different Sellercloud SKUs (like 9 oz and 18 oz) still waits.
      const v = { ...(vars[t] || {}), ...(seen[t] || {}) };
      const ks = Object.keys(v);
      const skus = [...new Set(Object.values(v).filter(lRealSku))];
      const allReal = ks.every((k) => lRealSku(v[k]));
      if (pend === "nosc" && ks.length <= 1) { l.temuSku = ks[0] || ""; l.scSku = ks.length && lRealSku(v[ks[0]]) ? v[ks[0]] : l.tSku; l.skuBy = "title"; l.pend = ""; st.title++; continue; }
      if (ks.length && allReal && skus.length === 1) { l.temuSku = ks.length === 1 ? ks[0] : ""; l.scSku = skus[0]; l.skuBy = "title"; l.pend = ""; st.title++; continue; }
    }
    l.temuSku = ""; l.scSku = null; l.skuBy = ""; l.pend = pend; st[pend]++;
  }
  // Every line that waits (order not read yet, or not tied to one product) is flagged "wait", so the Hub shows it on its
  // own clearly named row per title, never with a product: a title can hide a size nobody has seen yet. The timer reads
  // the orders minutes after an upload, and Check reads a row's orders at once.
  for (const b of day.batches || []) for (const l of b.lines || []) if (l && typeof l === "object" && l.pend) l.wait = 1;
  return { st, seen };
}
async function labelsVars(env) { try { return (env.TOKEN_KV && (await env.TOKEN_KV.get(LVAR_KEY, "json"))) || {}; } catch { return {}; } }
async function labelsVarsSave(env, vars, seen) {
  let changed = false;
  for (const [t, v] of Object.entries(seen || {})) for (const [k, s] of Object.entries(v)) { vars[t] = vars[t] || {}; if (vars[t][k] !== s) { vars[t][k] = s; changed = true; } }
  if (changed && env.TOKEN_KV) await env.TOKEN_KV.put(LVAR_KEY, JSON.stringify(vars)).catch(() => {});
}
// The day load, Check and the read-only apis: title SKUs, then each line's own order (reading up to budgetMs).
async function labelsResolveDay(env, day, date, budgetMs = 0) {
  try { await labelsAddScSkus(env, day, date); } catch {}
  let map, read = 0, left = 0;
  if (budgetMs > 0) { const r = await labelsOrdFill(env, day, date, Date.now() + budgetMs); map = r.map; read = r.read; left = r.left; }
  else map = await labelsOrdMap(env, date);
  const vars = await labelsVars(env);
  const { st, seen } = labelsApplyOrders(day, map, vars);
  await labelsVarsSave(env, vars, seen).catch(() => {});
  return { ...st, read, left };
}
// The 2-minute timer: reads the orders of label days from today on (Eastern time), so labels are ready before printing.
async function labelsOrdTick(env) {
  if (!env.TOKEN_KV) return;
  const stopAt = Date.now() + 30_000;
  const days = [];
  for (let d = 0; d <= 3 && Date.now() < stopAt; d++) {
    const date = new Date(Date.now() + d * 86400_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const day = await labelsCall(env, "/day", { date }).catch(() => null);
    if (day && (day.batches || []).length) days.push([date, day]);
  }
  // Labels still to print on every day first, then the printed ones (for the records).
  for (const openOnly of [true, false]) for (const [date, day] of days) {
    if (Date.now() >= stopAt) return;
    const r = await labelsOrdFill(env, day, date, stopAt, openOnly);
    if (r.read) console.log(`labels orders ${date}${openOnly ? " (to print)" : ""}: read ${r.read}, left ${r.left}`);
  }
}
// A product's photo link: the catalog image (as the Hub's product search shows it), else Sellercloud's product images;
// the channel SKU first, then the same SKU without the platform name. Kept 7 days in KV (none: 1 hour).
// A Sellercloud image URL that is a real photo (Sellercloud shows NoImageAvailable.gif for products with none).
function labelsRealPhoto(u) {
  const s = String(u || "").trim();
  return /^https?:\/\//i.test(s) && !/NoImageAvailable|no[-_ ]?image/i.test(s) ? s : null;
}
async function labelsPhoto(env, sku, fresh = false) {
  const ck = `labels:photo3:${sku.toLowerCase()}`;
  const hit = env.TOKEN_KV && !fresh ? await env.TOKEN_KV.get(ck) : null;
  if (hit !== null) return { sku, url: hit || null, cached: true };
  let photo = null;
  const tried = [];
  try {
    // The SKU, then the SKU without its platform name, then (for kits) the first product inside the kit.
    const queue = [...new Set([sku, labelsBaseSku(sku)])].filter(Boolean);
    for (let n = 0; n < queue.length && n < 4 && !photo; n++) {
      const id = queue[n];
      const data = await scGet(env, "/catalog", { SKU: [id], pageNumber: 1, pageSize: 5 });
      const p = (data.Items || []).find((x) => String(x.ID ?? x.ProductID ?? "").toLowerCase() === id.toLowerCase());
      tried.push(id + (p ? "" : " (no product)"));
      if (!p) continue;
      photo = labelsRealPhoto(p.ImageUrl);
      if (photo) break;
      const img = await scGet(env, "/ProductImage", { productID: id }).catch(() => null);
      const list = Array.isArray(img) ? img : img?.Images || img?.Items || [];
      const pick = list.find((i) => i?.IsDefault && labelsRealPhoto(i?.Url)) || list.find((i) => labelsRealPhoto(i?.Url));
      photo = pick ? labelsRealPhoto(pick.Url) : null;
      if (!photo && p.IsKit && p.FirstKitChild && !queue.includes(p.FirstKitChild)) queue.push(String(p.FirstKitChild));
    }
  } catch (e) {
    return { sku, url: null, error: String(e?.message || e).slice(0, 200), tried };
  }
  if (photo) photo = photo.replace(/^http:\/\//i, "https://");
  if (env.TOKEN_KV) await env.TOKEN_KV.put(ck, photo || "", { expirationTtl: photo ? 7 * 86400 : 3600 });
  return { sku, url: photo, tried };
}
// Nov 29: a busy day's checks made the Hub's day load too big to arrive (the page went blank mid-print).
// The day load only sends what the FBM tab reads: batchId, pkg, tracking and labelSku aren't read from a check
// (the key and the package carry them), and a plain good single-item check's title and item name are never shown
// or printed (slips print only for aside, fixed and mixed packages). Stored checks are unchanged.
function labelsSlimChecks(checks) {
  if (!checks || typeof checks !== "object") return checks;
  const out = {};
  for (const [k, c] of Object.entries(checks)) {
    if (!c || typeof c !== "object") { out[k] = c; continue; }
    const { batchId, pkg, tracking, labelSku, ...rest } = c;
    const plain = rest.kind === "good" && rest.good === true && !rest.aside && !rest.fixed && !rest.listed && !Array.isArray(rest.pos) && Array.isArray(rest.items) && rest.items.length === 1;
    if (plain) { rest.title = ""; rest.items = rest.items.map((i) => ({ sku: i.sku, name: "", qty: i.qty })); }
    // Nov 30: the title is shown only on set-aside and fixed rows; false flags and empty reasons are the Hub's defaults.
    if (!rest.aside && !rest.fixed) rest.title = "";
    for (const f of ["aside", "listed", "fixed", "shipped", "good"]) if (rest[f] === false) delete rest[f];
    if (Array.isArray(rest.reasons) && !rest.reasons.length) delete rest.reasons;
    out[k] = rest;
  }
  return out;
}
// Nov 30: the day load grew past what loaded fine on Nov 29. A line's sku (a cut copy of its product name) is read
// only when the line has no scSku or no product name, and service is never read by the FBM tab. Stored lines are unchanged.
function labelsSlimDay(day) {
  for (const b of (day && day.batches) || []) {
    if (!Array.isArray(b.lines)) continue;
    b.lines = b.lines.map((l) => {
      if (!l || typeof l !== "object") return l;
      const { service, tSku, skuBy, wait, ...rest } = l;
      if (!rest.pend) delete rest.pend;
      if (!rest.temuSku) delete rest.temuSku;
      // Dec 9: a label that can't be tied to one product yet gets its own row per title, named so nobody prints it
      // with a product; Check reads its order and it moves to its exact product's row.
      if (wait) {
        const name = rest.productName || rest.sku || "";
        rest.scSku = "WAIT " + lNormTitle(name).slice(0, 60);
        // Dec 16: the row says why it waits.
        const why = rest.pend === "unread" ? "order not read from Sellercloud yet" : rest.pend === "nosc" ? "order not in Sellercloud, and this title has more than one size" : rest.pend === "unclear" ? "order has several products and none matches this title" : "exact size not known";
        rest.productName = `Waiting (${why}), press Check first: ` + name;
      } else if (!rest.scSku && rest.temuSku) {
        // The order's product has no Sellercloud SKU: its own row per Temu SKU ID, never the title's.
        rest.scSku = "TEMU ID " + rest.temuSku;
        rest.productName = `Not linked to a Sellercloud SKU (Temu SKU ID ${rest.temuSku}): ` + (rest.productName || rest.sku || "");
      }
      if (rest.scSku && rest.productName) rest.sku = "";
      return rest;
    });
  }
  return day;
}
// Nov 30: a day's list went blank twice when it got too big. If the day load is over LABELS_DAY_SAFE bytes, it sheds
// text the FBM tab can do without, in steps, until it fits: (1) the item name on good, not set-aside, not fixed checks
// of single-product packages (mixed packages keep theirs, for their packing slips); (2) only past 2.9 MB, product names
// over 160 characters are cut to 160. Stored labels and checks are never changed.
const LABELS_DAY_SAFE = 2_600_000;
const LABELS_DAY_NAMES_EXTRA = 300_000;
function labelsSkuKey(s) {
  const P = /^(temu|eaw\s*fbm|eaw\s*fba|eaw|fbm|fba|walmart|wfs|woot)(?=[\s\-_:.]|$)[\s\-_:.]*/;
  let v = String(s || "").toLowerCase().trim();
  v = v.replace(P, ""); v = v.replace(P, "");
  return v.replace(/[^a-z0-9]/g, "");
}
// Same packages as the Hub builds: a line with tracking starts (or joins) "t:TRACKING"; a line without tracking joins
// the line before it unless that one had tracking, there is none, or it has a cost, then it starts "i:IDX".
function labelsMixedKeys(day) {
  const mixed = new Set();
  for (const b of (day && day.batches) || []) {
    const lines = (b.lines || []).map((l, i) => ({ l, idx: typeof l?.idx === "number" ? l.idx : i })).sort((a, b2) => a.idx - b2.idx);
    const keys = new Map();
    let cur = null, curT = false;
    for (const { l, idx } of lines) {
      const t = String(l?.tracking || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      let k;
      if (t) { k = `t:${t}`; curT = true; }
      else if (!cur || curT || (Number(l?.cost) || 0) > 0) { k = `i:${idx}`; curT = false; }
      else k = cur;
      cur = k;
      if (!keys.has(k)) keys.set(k, new Set());
      keys.get(k).add(labelsSkuKey(l?.scSku || l?.sku));
    }
    for (const [k, set] of keys) if (set.size > 1) mixed.add(`${b.batchId}|${k}`);
  }
  return mixed;
}
// Nov 30 (Shragy, on Ship > Labels "Shipped per product" showing 533 products: "we dont sell 533 products?"). The
// label file's "sku" is the Temu listing title, so one product with several titles became several rows. Each line now
// counts under its Sellercloud SKU: the SKU Check found on that package's order when it holds one product, else the
// SKU learned for the title (labelsAddScSkus), else the title as before. Units, labels and spend stay each line's own.
function labelsStatsProducts(batches, linesBy, checks, skuMap, keep) {
  const prods = new Map();
  for (const b of batches) {
    const ls = linesBy.get(b.batch_id) || [];
    let cur = null, curT = false;
    ls.forEach((l, i) => {
      const t = String(l?.tracking || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      let k;
      if (t) { k = `t:${t}`; curT = true; }
      else if (!cur || curT || (Number(l?.cost) || 0) > 0) { k = `i:${i}`; curT = false; }
      else k = cur;
      cur = k;
      if (keep && !keep(b, i)) return;
      const c = checks.get(`${b.date}|${b.batch_id}|${k}`);
      const it = c && Array.isArray(c.items) && c.items.length === 1 ? c.items[0] : null;
      let sku = it && lRealSku(it.sku) ? String(it.sku).trim() : "";
      if (!sku) { const v = skuMap[labelsTitle(l.sku)]; sku = typeof v === "string" && v && !v.startsWith("?") && lRealSku(v) ? v.trim() : ""; }
      const matched = !!sku;
      if (!sku) sku = String(l.sku || "").trim();
      const key = sku.toLowerCase();
      const q = prods.get(key) || { sku, productName: "", units: 0, labels: 0, spend: 0, matched, names: new Map() };
      const name = String(l.productName || it?.name || "").trim();
      if (name) q.names.set(name, (q.names.get(name) || 0) + (l.qty || 0) + 1);
      q.units += l.qty || 0; q.labels++; q.spend += l.cost || 0;
      prods.set(key, q);
    });
  }
  return [...prods.values()].map((q) => {
    let best = "", n = -1;
    for (const [name, c] of q.names) if (c > n || (c === n && name < best)) { best = name; n = c; }
    return { sku: q.sku, productName: best, units: q.units, labels: q.labels, spend: q.spend };
  }).sort((a, b) => b.units - a.units || (a.sku < b.sku ? -1 : 1));
}
function labelsFitDay(day, safe = LABELS_DAY_SAFE) {
  let size = JSON.stringify(day).length;
  const shed = [];
  if (size > safe && day.checks && typeof day.checks === "object") {
    const mixed = labelsMixedKeys(day);
    for (const [k, c] of Object.entries(day.checks)) {
      if (!c || typeof c !== "object" || c.good !== true || c.aside || c.fixed || c.listed || mixed.has(k)) continue;
      if (Array.isArray(c.items) && c.items.length === 1 && c.items[0] && c.items[0].name) c.items = [{ ...c.items[0], name: "" }];
    }
    size = JSON.stringify(day).length; shed.push("checkNames");
  }
  // Cutting names shows on screen, so it waits until the load is past what has loaded fine (3.1 MB on Nov 29).
  if (size > safe + LABELS_DAY_NAMES_EXTRA) {
    for (const b of day.batches || []) for (const l of b.lines || []) if (l && typeof l.productName === "string" && l.productName.length > 160) l.productName = l.productName.slice(0, 160);
    size = JSON.stringify(day).length; shed.push("names120");
  }
  return { size, shed };
}
async function scanRoute(request, env, path, url) {
  const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
  switch (path) {
    case "/labels/day": {
      const date = (url.searchParams.get("date") || "").trim();
      if (!isDay(date)) return json({ error: "Add ?date=YYYY-MM-DD." }, 400);
      const day = await labelsCall(env, "/day", { date });
      // Each line gets scSku, the Sellercloud SKU of its product (uploads carry the product title as sku). Dec 9: from the
      // line's own Temu order (temuSku, pend), reading up to 6 s of orders not read yet.
      try { day.resolve = await labelsResolveDay(env, day, date, 6000); } catch (e) { day.scSkuError = String(e?.message || e).slice(0, 200); }
      // Labels check results (Check button), by "batchId|pkg".
      day.checks = labelsSlimChecks(await labelsChecks(env, date));
      labelsSlimDay(day);
      try { labelsFitDay(day); } catch {}
      return json(day);
    }
    case "/labels/check": {
      // Read only in Sellercloud: checks the given label packages (or all of the day's) and keeps the results.
      const date = String(body.date || "").trim();
      if (!isDay(date)) return json({ error: "Add date as YYYY-MM-DD." }, 400);
      const items = Array.isArray(body.items) ? body.items.slice(0, 600).map((x) => ({ batchId: String(x?.batchId || "").trim(), pkg: String(x?.pkg || "").trim().slice(0, 120) })).filter((x) => x.batchId && x.pkg) : null;
      deadline = Date.now() + 25_000;
      const r = await labelsCheckRun(env, date, { want: items });
      return json({ date, results: r.results.map(({ scId, carrier, service, ...x }) => x), partial: r.partial, unchecked: r.unchecked });
    }
    case "/labels/aside": {
      // Sets aside (aside: true) or brings back not-good labels; good labels are never set aside.
      const date = String(body.date || "").trim();
      if (!isDay(date)) return json({ error: "Add date as YYYY-MM-DD." }, 400);
      const items = Array.isArray(body.items) ? body.items.slice(0, 2000).map((x) => ({ batchId: String(x?.batchId || "").trim(), pkg: String(x?.pkg || "").trim().slice(0, 120) })).filter((x) => x.batchId && x.pkg) : [];
      // { listed: true|false } instead of aside moves set-aside labels into (or out of) Today's products as a fixed line.
      const changed = typeof body.fixed === "boolean"
        ? await labelsAside(env, date, items, body.fixed, "fixed")
        : typeof body.listed === "boolean"
        ? await labelsAside(env, date, items, body.listed, "listed")
        : await labelsAside(env, date, items, body.aside !== false);
      return json({ ok: true, changed, checks: await labelsChecks(env, date) });
    }
    case "/labels/upc": {
      const upc = (url.searchParams.get("upc") || "").trim();
      const found = await scanUpcProducts(env, upc);
      const { links } = await labelsCall(env, "/links", { upc: upcKey(upc) });
      return json({ ...found, links, skuKeys: [...new Set([...found.products.map((p) => scanSkuKey(p.sku)), ...links.map(scanSkuKey)].filter(Boolean))] });
    }
    case "/labels/photo": {
      // Read-only: a product's photo for the Hub's FBM printing list.
      const sku = (url.searchParams.get("sku") || "").trim().slice(0, 100);
      if (!sku) return json({ error: "Add ?sku=..." }, 400);
      return json(await labelsPhoto(env, sku));
    }
    case "/labels/printed": {
      const items = Array.isArray(body.items) ? body.items.slice(0, 2000) : [];
      const clean = items.map((x) => ({ batchId: String(x?.batchId || "").trim(), pkg: String(x?.pkg || "").trim().slice(0, 120) }))
        .filter((x) => /^[A-Za-z0-9._-]{1,80}$/.test(x.batchId) && x.pkg);
      if (!clean.length) return json({ error: "items (batchId and pkg each) are needed." }, 400);
      const done = await labelsCall(env, "/printed", { items: clean, by: String(body.by || "").trim().slice(0, 100) || "Scan station" });
      // Auto mark shipped (switched off unless turned on): queue the printed packages for the timer.
      try { await autoshipEnqueue(env, clean, String(body.by || "").trim().slice(0, 100)); } catch (e) { console.log("autoship queue failed: " + e.message); }
      return json(done);
    }
    case "/labels/unprinted": {
      // Nov 27 (Shragy: "we pressed print mixed orders ... nothing came out and it went down to zero"):
      // the Hub's "Nothing came out" button puts the labels of its last print back on the list.
      // Only the labels store's printed marks change, and the packages leave the auto ship queue until printed again.
      const items = Array.isArray(body.items) ? body.items.slice(0, 2000) : [];
      const clean = items.map((x) => ({ batchId: String(x?.batchId || "").trim(), pkg: String(x?.pkg || "").trim().slice(0, 120) }))
        .filter((x) => /^[A-Za-z0-9._-]{1,80}$/.test(x.batchId) && x.pkg);
      if (!clean.length) return json({ error: "items (batchId and pkg each) are needed." }, 400);
      const done = await labelsCall(env, "/unprinted", { items: clean });
      try {
        if (env.TOKEN_KV) {
          const ids = new Set(clean.map((x) => x.batchId + "|" + x.pkg));
          const q = (await env.TOKEN_KV.get(AUTOSHIP_QUEUE, "json")) || [];
          const left = q.filter((x) => !ids.has(x.batchId + "|" + x.pkg));
          if (left.length !== q.length) await env.TOKEN_KV.put(AUTOSHIP_QUEUE, JSON.stringify(left));
        }
      } catch (e) { console.log("autoship unqueue failed: " + e.message); }
      return json(done);
    }
    case "/labels/sku-link": {
      // Nov 27 (Shragy): links a line (a listing title) to its Sellercloud SKU, for lines the worker couldn't link itself.
      // Only a SKU Sellercloud shows for that line's own orders that day can be chosen. Remembered for the title.
      const date = String(body.date || "").trim();
      const title = labelsTitle(body.title);
      const sku = String(body.sku || "").trim().slice(0, 100);
      if (!isDay(date) || !title || !sku) return json({ error: "date, title and sku are needed." }, 400);
      const stored = await labelsChecks(env, date);
      const mine = Object.values(stored).filter((x) => labelsTitle(x.title) === title.slice(0, 200));
      const offered = new Set(mine.filter((x) => !x.pos && x.items && x.items.length === 1 && lRealSku(x.items[0].sku)).map((x) => x.items[0].sku));
      if (!offered.has(sku)) return json({ error: "Sellercloud doesn't show that SKU for this line's orders." }, 400);
      let map = {};
      try { map = JSON.parse((env.TOKEN_KV && (await env.TOKEN_KV.get(LABELS_TITLE_KEY))) || "{}") || {}; } catch { map = {}; }
      map[title] = sku;
      if (env.TOKEN_KV) await env.TOKEN_KV.put(LABELS_TITLE_KEY, JSON.stringify(map));
      // Re-judge this line's stored results against the new line SKU (no new Sellercloud call needed).
      const upd = [];
      for (const x of mine) {
        if (x.notInSc || !x.items || x.items.length !== 1) continue;
        // Only labels whose one problem was the line link: everything else Check found still stands.
        const lineOnly = x.kind === "unconfirmed" || (x.kind === "wrong" && (x.reasons || []).length === 1 && /^wrong line/.test(x.reasons[0]));
        if (!lineOnly && !x.good) continue;
        const it = x.items[0];
        if (!lRealSku(it.sku)) continue;
        const v = { ...x, labelSku: sku };
        if (it.sku === sku) Object.assign(v, { good: true, kind: x.kind === "shipped" ? "shipped" : "good", reasons: [] });
        else Object.assign(v, { good: false, kind: "wrong", reasons: [`wrong line: this line is ${sku} but Sellercloud has ${it.sku} for this order`] });
        upd.push(v);
      }
      if (upd.length) await labelsCall(env, "/checks-put", { date, items: upd });
      return json({ ok: true, sku, changed: upd.length, checks: await labelsChecks(env, date) });
    }
    case "/labels/link": {
      const upc = upcKey(body.upc);
      const sku = String(body.sku || "").trim().slice(0, 100);
      if (upc.length < 6 || !sku) return json({ error: "upc and sku are needed." }, 400);
      return json(await labelsCall(env, body.remove ? "/unlink" : "/link", { upc, sku, by: String(body.by || "").trim().slice(0, 100) }));
    }
  }
  return null;
}


// The labels store: one SQLite Durable Object holding every batch and its lines.
// ---------------------------------------------------------------------------------------------------------------------
// Nine Yards FBA dashboard (Dec 2). Shragy: "Yes, build it", "my login", "will set that up after". READ ONLY: the only
// Nine Yards calls here are POST /api/OAuth/UsernameToken (sign in) and GET /api/Shipping (list shipments). Nothing is
// ever written to Nine Yards. Login comes from secrets he types into Cloudflare himself: NINEYARD_EMAIL,
// NINEYARD_PASSWORD, NINEYARD_COMPANY_ID. Until they are set, /nineyard/shipments answers { connected: false }.
// Refreshed by the */5 cron when the copy is older than 15 minutes, and on the Hub's Refresh button (/nineyard/refresh,
// at most once every 30 seconds). The Hub reads /nineyard/shipments (APP_KEY or ASSEMBLE_KEY).
const NY_BASE = "https://backyard.nineyard.com";
const NY_TOKEN = "ny:token";
const NY_DATA = "ny:shipments";
const NY_LOCK = "ny:lock";
const NY_EVERY_MS = 15 * 60_000;
const NY_OPEN = ["WORKING", "READY_TO_SHIP", "SHIPPED", "IN_TRANSIT", "DELIVERED", "CHECKED_IN", "RECEIVING"];
const nyConfigured = (env) => !!(env.NINEYARD_EMAIL && env.NINEYARD_PASSWORD && env.NINEYARD_COMPANY_ID && env.TOKEN_KV);

async function nyFetch(env, path, init = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    countFetch();
    const r = await fetch(NY_BASE + path, init);
    if (r.status === 429) {
      const wait = Math.min(30, parseInt(r.headers.get("Retry-After") || "5", 10) || 5);
      if (attempt < 2) { await sleep(wait * 1000); continue; }
    }
    return r;
  }
}
async function nyToken(env, fresh = false) {
  if (!fresh) {
    const t = await env.TOKEN_KV.get(NY_TOKEN, "json");
    if (t?.token && t.exp > Date.now() + 60_000) return t.token;
  }
  const r = await nyFetch(env, "/api/OAuth/UsernameToken", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: String(env.NINEYARD_EMAIL).trim(), password: String(env.NINEYARD_PASSWORD), companyId: Number(String(env.NINEYARD_COMPANY_ID).trim()) }),
  });
  if (r.status === 204) throw new Error("Nine Yards didn't accept the email, password or company ID.");
  if (r.status === 403) throw new Error("Nine Yards blocked this address for now (too many calls).");
  if (!r.ok) throw new Error(`Nine Yards sign-in failed (${r.status}).`);
  const d = await r.json().catch(() => ({}));
  const token = d.accessToken || d.access_token || d.token;
  if (!token) throw new Error("Nine Yards sign-in gave no token.");
  // Valid 12 hours per Nine Yards; keep it 11.
  await env.TOKEN_KV.put(NY_TOKEN, JSON.stringify({ token, exp: Date.now() + 11 * 3600_000 }), { expirationTtl: 11 * 3600 });
  return token;
}
async function nyGet(env, path) {
  let token = await nyToken(env);
  let r = await nyFetch(env, path, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (r.status === 401) { token = await nyToken(env, true); r = await nyFetch(env, path, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } }); }
  if (r.status === 403) throw new Error("Nine Yards blocked this address for now (too many calls).");
  if (!r.ok) throw new Error(`Nine Yards answered ${r.status} for shipments.`);
  return r.json();
}
const nyPick = (o, ...keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return null; };
function nyRow(x) {
  const dest = nyPick(x, "destinationWarehouse", "DestinationWarehouse") || {};
  return {
    id: nyPick(x, "shipmentHeaderId", "ShipmentHeaderId"),
    shipmentId: nyPick(x, "amazonShipmentId", "AmazonShipmentId") || "",
    name: nyPick(x, "shipmentName", "ShipmentName") || "",
    account: nyPick(x, "account", "Account") || "",
    to: nyPick(dest, "code", "Code") || "",
    status: String(nyPick(x, "status", "Status") || "").toUpperCase(),
    units: Number(nyPick(x, "totalQty", "TotalQty") || 0),
    received: Number(nyPick(x, "receivedQty", "ReceivedQty") || 0),
    boxes: Number(nyPick(x, "boxCount", "BoxCount") || 0),
    allBoxed: !!nyPick(x, "allBoxed", "AllBoxed"),
    skus: Number(nyPick(x, "totalSkus", "TotalSkus") || 0),
    created: nyPick(x, "createdOn", "CreatedOn") || "",
    starred: !!nyPick(x, "isStarred", "IsStarred"),
    completed: !!nyPick(x, "isCompleted", "IsCompleted"),
    type: String(nyPick(x, "shipmentType", "ShipmentType", "channel", "Channel", "marketplace", "Marketplace", "platform", "Platform") ?? ""),
    channel: nyChannel(x),
  };
}
// FBA or WFS (Dec 3, Shragy: "you need to add WFS too"). Nine Yards' shipment type, account or destination naming
// Walmart / WFS means WFS; everything else is Amazon FBA.
function nyChannel(x) {
  const dest = nyPick(x, "destinationWarehouse", "DestinationWarehouse") || {};
  const text = [nyPick(x, "shipmentType", "ShipmentType", "channel", "Channel", "marketplace", "Marketplace", "platform", "Platform"),
    nyPick(x, "account", "Account"), nyPick(x, "marketplaceName", "MarketplaceName"), nyPick(dest, "name", "Name")]
    .map((v) => (v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v))).join(" ");
  if (/walmart|\bwfs\b/i.test(text)) return "WFS";
  // Walmart fulfillment centers have number codes (Amazon's are letters + digit, like ABE8).
  const code = String(nyPick(dest, "code", "Code") || "").trim();
  return /^\d{3,}$/.test(code) ? "WFS" : "FBA";
}
async function nyList(env, query, max) {
  const rows = [];
  for (let start = 0; start < max; start += 100) {
    const d = await nyGet(env, `/api/Shipping?${query}${query ? "&" : ""}StartRow=${start}&EndRow=${start + 100}`);
    const page = Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : Array.isArray(d?.data) ? d.data : [];
    rows.push(...page);
    if (page.length < 100) break;
  }
  return rows;
}
async function nyRefresh(env, { force = false } = {}) {
  if (!nyConfigured(env)) return { connected: false, message: "Nine Yards login isn't set up yet." };
  const old = await env.TOKEN_KV.get(NY_DATA, "json");
  const age = old?.at ? Date.now() - Date.parse(old.at) : Infinity;
  if (!force && age < NY_EVERY_MS - 30_000) return { connected: true, ...old };
  if (force && age < 30_000) return { connected: true, ...old };
  const held = await env.TOKEN_KV.get(NY_LOCK);
  if (held && Number(held) > Date.now()) return { connected: true, ...(old || {}), busy: true };
  await env.TOKEN_KV.put(NY_LOCK, String(Date.now() + 90_000), { expirationTtl: 120 });
  try {
    // Newest 300 of any status (for "shipped this week"), plus every open one (older open shipments too).
    const recent = await nyList(env, "", 300);
    const open = await nyList(env, NY_OPEN.map((st) => `Statuses=${st}`).join("&"), 500);
    // WFS shipments, in case the plain list holds Amazon only. Read only; an unknown type value just adds nothing.
    const wfs = [];
    for (const t of ["WFS", "Walmart"]) {
      try { wfs.push(...(await nyList(env, `ShipmentType=${t}`, 300))); } catch (_) { /* this type value isn't known to Nine Yards */ }
    }
    const byId = new Map();
    for (const x of [...recent, ...open, ...wfs]) { const r = nyRow(x); if (r.id != null) byId.set(String(r.id), r); }
    const out = { at: new Date().toISOString(), shipments: [...byId.values()].sort((a, b) => String(b.created).localeCompare(String(a.created))), error: null };
    await env.TOKEN_KV.put(NY_DATA, JSON.stringify(out));
    return { connected: true, ...out };
  } catch (e) {
    const out = { ...(old || { shipments: [] }), error: e.message, errorAt: new Date().toISOString() };
    await env.TOKEN_KV.put(NY_DATA, JSON.stringify(out)).catch(() => {});
    return { connected: true, ...out };
  } finally {
    await env.TOKEN_KV.delete(NY_LOCK).catch(() => {});
  }
}
// One shipment's products (Dec 3, Shragy: "you cant see what is in a shipment which products?"). READ ONLY:
// GET /api/Shipping/GetShippingDetails. Kept 10 minutes per shipment in KV. Nine Yards' field names aren't documented,
// so each line is read from the usual spellings; `fields` lists the names seen on the first line, for checking.
const NY_ITEMS_MS = 10 * 60_000;
function nyFindLines(d, depth = 0) {
  if (depth > 4 || d == null) return [];
  if (Array.isArray(d)) {
    if (d.length && d.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
      const looksLikeLines = d.some((x) => Object.keys(x).some((k) => /sku|asin|qty|quantity/i.test(k)));
      if (looksLikeLines) return d;
    }
    for (const x of d) { const r = nyFindLines(x, depth + 1); if (r.length) return r; }
    return [];
  }
  if (typeof d === "object") {
    for (const key of ["items", "Items", "skus", "Skus", "shipmentItems", "ShipmentItems", "shipmentDetails", "ShipmentDetails", "details", "Details", "lines", "Lines", "data", "Data"]) {
      const r = nyFindLines(d[key], depth + 1); if (r.length) return r;
    }
    for (const v of Object.values(d)) { const r = nyFindLines(v, depth + 1); if (r.length) return r; }
  }
  return [];
}
function nyLine(x) {
  const n = (...k) => { const v = nyPick(x, ...k); const num = Number(v); return v == null || v === "" || !Number.isFinite(num) ? null : num; };
  return {
    sku: String(nyPick(x, "sku", "Sku", "SKU", "msku", "MSKU", "sellerSku", "SellerSku", "merchantSku", "MerchantSku", "accountSku", "AccountSku") ?? ""),
    fnsku: String(nyPick(x, "fnsku", "Fnsku", "FNSKU", "fnSku", "FnSku") ?? ""),
    asin: String(nyPick(x, "asin", "Asin", "ASIN") ?? ""),
    name: String(nyPick(x, "title", "Title", "productName", "ProductName", "itemName", "ItemName", "name", "Name", "description", "Description") ?? ""),
    image: String(nyPick(x, "imageUrl", "ImageUrl", "imageURL", "image", "Image", "smallImage", "SmallImage", "picture", "Picture") ?? ""),
    sent: n("quantityShipped", "QuantityShipped", "shippedQty", "ShippedQty", "qty", "Qty", "quantity", "Quantity", "totalQty", "TotalQty", "qtyShipped", "QtyShipped"),
    received: n("quantityReceived", "QuantityReceived", "receivedQty", "ReceivedQty", "qtyReceived", "QtyReceived"),
    boxed: n("boxedQty", "BoxedQty", "qtyInBoxes", "QtyInBoxes", "packedQty", "PackedQty"),
  };
}
async function nyShipmentItems(env, id) {
  if (!nyConfigured(env)) return { connected: false, message: "Nine Yards login isn't set up yet." };
  const sid = String(id || "").trim();
  if (!/^\d{1,12}$/.test(sid)) return { connected: true, error: "Missing shipment.", items: [] };
  const cacheKey = `ny:ship:${sid}`;
  const old = await env.TOKEN_KV.get(cacheKey, "json");
  if (old?.at && Date.now() - Date.parse(old.at) < NY_ITEMS_MS) return { connected: true, ...old };
  try {
    const d = await nyGet(env, `/api/Shipping/GetShippingDetails?ShipmentHeaderID=${sid}`);
    const raw = nyFindLines(d);
    const items = raw.map(nyLine).filter((l) => l.sku || l.fnsku || l.asin || l.name);
    const out = { at: new Date().toISOString(), id: sid, items, fields: raw[0] ? Object.keys(raw[0]).slice(0, 40) : [], error: null };
    await env.TOKEN_KV.put(cacheKey, JSON.stringify(out), { expirationTtl: 3600 });
    return { connected: true, ...out };
  } catch (e) {
    if (old) return { connected: true, ...old, error: e.message };
    return { connected: true, id: sid, items: [], fields: [], error: e.message };
  }
}
async function nyRead(env) {
  if (!nyConfigured(env)) return { connected: false, message: "Nine Yards login isn't set up yet." };
  const d = await env.TOKEN_KV.get(NY_DATA, "json");
  if (!d) return nyRefresh(env, { force: true });
  return { connected: true, ...d };
}

const LFIX_WM_1215 = "hide-dup-walmart-2026-12-15";
export class LabelStore {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS batches (batch_id TEXT PRIMARY KEY, date TEXT NOT NULL, platform TEXT, employee TEXT, note TEXT,
      uploaded_at TEXT, labels INTEGER, units INTEGER, total_cost REAL, file_size INTEGER, downloads TEXT DEFAULT '[]')`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS lines (batch_id TEXT NOT NULL, idx INTEGER NOT NULL, sku TEXT, product_name TEXT, qty INTEGER,
      carrier TEXT, service TEXT, tracking TEXT, cost REAL, order_id TEXT, page INTEGER, PRIMARY KEY (batch_id, idx))`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS batches_date ON batches(date)");
    const cols = this.sql.exec("PRAGMA table_info(batches)").toArray().map((c) => c.name);
    if (!cols.includes("carrier")) this.sql.exec("ALTER TABLE batches ADD COLUMN carrier TEXT DEFAULT ''");
    // Dec 28: optional Woot WIN per label line (older lines have none).
    const lcols = this.sql.exec("PRAGMA table_info(lines)").toArray().map((c) => c.name);
    if (!lcols.includes("win")) this.sql.exec("ALTER TABLE lines ADD COLUMN win TEXT DEFAULT ''");
    // Scan station (Nov 25): printed packages (pkg = "t:" + tracking, or "i:" + the package's first line index) and
    // UPC -> label SKU links picked on the station.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS printed (batch_id TEXT NOT NULL, pkg TEXT NOT NULL, printed_at TEXT, by TEXT, times INTEGER DEFAULT 1,
      PRIMARY KEY (batch_id, pkg))`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS upc_links (upc TEXT NOT NULL, sku TEXT NOT NULL, by TEXT, at TEXT, PRIMARY KEY (upc, sku))");
    // Label checks (Nov 26): one row per checked package, so several Checks running at once never overwrite each other.
    this.sql.exec("CREATE TABLE IF NOT EXISTS checks (date TEXT NOT NULL, id TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (date, id))");
    // Deleted batches (Dec 4): what was removed, when and by whom.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS deleted_batches (batch_id TEXT NOT NULL, date TEXT, platform TEXT, labels INTEGER, units INTEGER,
      total_cost REAL, deleted_at TEXT NOT NULL, by TEXT)`);
    // Moved batches (Dec 14): a batch taken off a day without deleting it keeps its own date here, so it can be put back.
    this.sql.exec("CREATE TABLE IF NOT EXISTS moved_batches (batch_id TEXT NOT NULL, from_date TEXT, to_date TEXT, reason TEXT, at TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS fixes (name TEXT PRIMARY KEY, at TEXT, note TEXT)");
    if (!this.sql.exec("SELECT name FROM fixes WHERE name = ?", LFIX_WM_1215).toArray().length) {
      let note = "";
      try { note = this.hideDupWalmart1215(); } catch (e) { note = "stopped: " + String(e?.message || e).slice(0, 200); }
      this.sql.exec("INSERT OR REPLACE INTO fixes (name, at, note) VALUES (?, ?, ?)", LFIX_WM_1215, new Date().toISOString(), note);
    }
  }
  // Dec 14 (Shragy: "tomorrows date has todays Walmart orders please remove" / "only for tomorrow not today"): once,
  // each Dec 15 Walmart batch whose every label (by tracking number, or order number when there is none) is also on a
  // Dec 14 Walmart batch is moved off Dec 15 to the date "hidden-2026-12-15", which no day or range shows. Nothing is
  // deleted, Dec 14 is untouched, and a Dec 15 batch with any label not on Dec 14 stays where it is.
  hideDupWalmart1215() {
    const isWm = (b) => String(b.platform || "").trim().toLowerCase() === "walmart";
    const keyOf = (l) => { const t = String(l.tracking || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); if (t) return "t:" + t; const o = String(l.order_id || "").trim(); return o ? "o:" + o : ""; };
    const today = this.sql.exec("SELECT * FROM batches WHERE date = ?", "2026-12-14").toArray().filter(isWm);
    const have = new Set();
    for (const b of today) for (const l of this.sql.exec("SELECT tracking, order_id FROM lines WHERE batch_id = ?", b.batch_id).toArray()) { const k = keyOf(l); if (k) have.add(k); }
    const tmr = this.sql.exec("SELECT * FROM batches WHERE date = ?", "2026-12-15").toArray().filter(isWm);
    const moved = [], kept = [];
    const at = new Date().toISOString();
    for (const b of tmr) {
      const keys = this.sql.exec("SELECT tracking, order_id FROM lines WHERE batch_id = ?", b.batch_id).toArray().map(keyOf);
      if (!keys.length || keys.some((k) => !k || !have.has(k))) { kept.push(b.batch_id + " (" + keys.filter((k) => !k || !have.has(k)).length + " of " + keys.length + " labels not on Dec 14)"); continue; }
      this.sql.exec("INSERT INTO moved_batches (batch_id, from_date, to_date, reason, at) VALUES (?, ?, ?, ?, ?)", b.batch_id, b.date, "hidden-2026-12-15", "Dec 14 Walmart labels also uploaded on Dec 15", at);
      this.sql.exec("UPDATE batches SET date = ? WHERE batch_id = ?", "hidden-2026-12-15", b.batch_id);
      moved.push(b.batch_id + " (" + keys.length + " labels)");
    }
    return "Dec 14 Walmart batches " + today.length + "; moved off Dec 15: " + (moved.join(", ") || "none") + "; kept on Dec 15: " + (kept.join(", ") || "none");
  }
  lineRow(l) {
    return { sku: l.sku, productName: l.product_name, qty: l.qty, carrier: l.carrier, service: l.service, tracking: l.tracking, cost: l.cost, orderId: l.order_id, page: l.page,
      ...(l.win ? { win: l.win } : {}) };
  }
  linesFor(ids) {
    const by = new Map(ids.map((id) => [id, []]));
    for (let i = 0; i < ids.length; i += 50) {
      const part = ids.slice(i, i + 50);
      const rows = this.sql.exec(`SELECT * FROM lines WHERE batch_id IN (${part.map(() => "?").join(",")}) ORDER BY batch_id, idx`, ...part).toArray();
      for (const l of rows) by.get(l.batch_id).push(this.lineRow(l));
    }
    return by;
  }
  withCarrier(b, lines) {
    const { carrier, carriers } = carrierInfo(b.carrier, lines);
    return { ...this.row(b), carrier, carriers };
  }
  row(b) {
    let downloads = [];
    try { downloads = JSON.parse(b.downloads || "[]"); } catch {}
    return { batchId: b.batch_id, date: b.date, platform: b.platform || "", employee: b.employee || "", note: b.note || "", uploadedAt: b.uploaded_at,
      labels: b.labels, units: b.units, totalCost: b.total_cost, fileSize: b.file_size, downloads };
  }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const body = await request.json().catch(() => ({}));
    const out = (x, s = 200) => new Response(JSON.stringify(x), { status: s, headers: { "content-type": "application/json" } });
    if (path === "/put") {
      const { batch: b, lines } = body;
      const had = this.sql.exec("SELECT batch_id FROM batches WHERE batch_id = ?", b.batchId).toArray().length > 0;
      this.sql.exec("DELETE FROM lines WHERE batch_id = ?", b.batchId);
      this.sql.exec(`INSERT INTO batches (batch_id, date, platform, employee, note, uploaded_at, labels, units, total_cost, file_size, downloads)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]') ON CONFLICT(batch_id) DO UPDATE SET date = excluded.date, platform = excluded.platform,
        employee = excluded.employee, note = excluded.note, uploaded_at = excluded.uploaded_at, labels = excluded.labels, units = excluded.units,
        total_cost = excluded.total_cost, file_size = excluded.file_size`,
        b.batchId, b.date, b.platform, b.employee, b.note, b.uploadedAt, b.labels, b.units, b.totalCost, b.fileSize);
      this.sql.exec("UPDATE batches SET carrier = ? WHERE batch_id = ?", b.carrier || "", b.batchId);
      lines.forEach((l, i) => this.sql.exec(`INSERT INTO lines (batch_id, idx, sku, product_name, qty, carrier, service, tracking, cost, order_id, page, win)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, b.batchId, i, l.sku, l.productName, l.qty, l.carrier, l.service, l.tracking, l.cost, l.orderId, l.page, l.win || ""));
      return out({ ok: true, replaced: had });
    }
    if (path === "/list") {
      const rows = this.sql.exec("SELECT * FROM batches WHERE date >= ? AND date <= ? ORDER BY date DESC, uploaded_at DESC", body.from, body.to).toArray();
      const lines = this.linesFor(rows.map((r) => r.batch_id));
      let batches = rows.map((r) => this.withCarrier(r, lines.get(r.batch_id)));
      if (body.carrier) batches = batches.filter((b) => b.carrier === body.carrier || b.carriers.some((c) => c.carrier === body.carrier));
      return out({ batches });
    }
    if (path === "/get") {
      const b = this.sql.exec("SELECT * FROM batches WHERE batch_id = ?", body.batchId).toArray()[0];
      if (!b) return out({ error: "No batch with that batchId." }, 404);
      const lines = this.sql.exec("SELECT * FROM lines WHERE batch_id = ? ORDER BY idx", body.batchId).toArray().map((l) => this.lineRow(l));
      return out({ batch: { ...this.withCarrier(b, lines), lines } });
    }
    if (path === "/delete") {
      const b = this.sql.exec("SELECT * FROM batches WHERE batch_id = ?", body.batchId).toArray()[0];
      if (!b) return out({ error: "That label batch isn't there any more." }, 404);
      const at = new Date().toISOString();
      this.sql.exec("INSERT INTO deleted_batches (batch_id, date, platform, labels, units, total_cost, deleted_at, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        b.batch_id, b.date, b.platform || "", b.labels, b.units, b.total_cost, at, body.by || "");
      this.sql.exec("DELETE FROM lines WHERE batch_id = ?", body.batchId);
      this.sql.exec("DELETE FROM printed WHERE batch_id = ?", body.batchId);
      this.sql.exec("DELETE FROM batches WHERE batch_id = ?", body.batchId);
      return out({ ok: true, deleted: { batchId: b.batch_id, date: b.date, labels: b.labels, units: b.units, totalCost: b.total_cost, deletedAt: at } });
    }
    if (path === "/downloaded") {
      const b = this.sql.exec("SELECT downloads FROM batches WHERE batch_id = ?", body.batchId).toArray()[0];
      if (!b) return out({ error: "No batch with that batchId." }, 404);
      let d = [];
      try { d = JSON.parse(b.downloads || "[]"); } catch {}
      d.push({ by: body.by, at: new Date().toISOString() });
      this.sql.exec("UPDATE batches SET downloads = ? WHERE batch_id = ?", JSON.stringify(d.slice(-200)), body.batchId);
      return out({ ok: true });
    }
    // Scan station (Nov 25): the day's batches with every line, which packages were printed, and UPC links.
    if (path === "/day") {
      const rows = this.sql.exec("SELECT * FROM batches WHERE date = ? ORDER BY uploaded_at", body.date).toArray();
      const ids = rows.map((r) => r.batch_id);
      const batches = rows.map((r) => {
        const lines = this.sql.exec("SELECT * FROM lines WHERE batch_id = ? ORDER BY idx", r.batch_id).toArray()
          .map((l) => ({ idx: l.idx, ...this.lineRow(l) }));
        return { ...this.withCarrier(r, lines), lines };
      });
      const printed = [];
      for (let i = 0; i < ids.length; i += 50) {
        const part = ids.slice(i, i + 50);
        printed.push(...this.sql.exec(`SELECT batch_id, pkg, printed_at, by, times FROM printed WHERE batch_id IN (${part.map(() => "?").join(",")})`, ...part)
          .toArray().map((x) => ({ batchId: x.batch_id, pkg: x.pkg, at: x.printed_at, by: x.by, times: x.times })));
      }
      const links = this.sql.exec("SELECT upc, sku FROM upc_links").toArray();
      return out({ date: body.date, batches, printed, links });
    }
    if (path === "/checks-get") {
      const checks = {};
      for (const r of this.sql.exec("SELECT id, v FROM checks WHERE date = ?", String(body.date || "")).toArray()) {
        try { checks[r.id] = JSON.parse(r.v); } catch {}
      }
      return out({ checks });
    }
    if (path === "/checks-put") {
      // raw: write as given. Otherwise keep a stored "aside" while the new result is still not good.
      const date = String(body.date || "");
      for (const c of body.items || []) {
        if (!c || !c.id) continue;
        let v = c;
        if (!body.raw) {
          const prev = this.sql.exec("SELECT v FROM checks WHERE date = ? AND id = ?", date, c.id).toArray()[0];
          let pv = {};
          try { pv = prev ? JSON.parse(prev.v) : {}; } catch {}
          v = { ...c, aside: !!pv.aside && !c.good, listed: !!pv.aside && !!pv.listed && !c.good,
            fixed: !!pv.fixed && !c.good && ((c.kind === "wrong" && (c.items || []).length === 1) || (c.kind === "mixed" && (c.items || []).length > 1)) };
          // Dec 1: keep when a label was set aside / fixed across a new check, so it can be traced later.
          for (const f of ["aside", "listed", "fixed"]) if (v[f] && pv[f + "At"]) v[f + "At"] = pv[f + "At"];
        }
        this.sql.exec("INSERT INTO checks (date, id, v) VALUES (?, ?, ?) ON CONFLICT(date, id) DO UPDATE SET v = excluded.v", date, c.id, JSON.stringify(v));
      }
      const old = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
      this.sql.exec("DELETE FROM checks WHERE date < ?", old);
      return out({ ok: true });
    }
    if (path === "/checks-aside") {
      const date = String(body.date || ""); const at = new Date().toISOString();
      let changed = 0;
      for (const id of body.ids || []) {
        const row = this.sql.exec("SELECT v FROM checks WHERE date = ? AND id = ?", date, id).toArray()[0];
        if (!row) continue;
        let c; try { c = JSON.parse(row.v); } catch { continue; }
        // field "listed" (Nov 26): a set-aside label moved back into Today's products as its own fixed line.
        // field "fixed" (Nov 26): a wrong-product / wrong-qty label moved onto the line of what Sellercloud says the order
        // holds, or a mixed order moved to the mixed orders print. Fixing takes it out of Needs fixing.
        const f = body.field === "listed" ? "listed" : body.field === "fixed" ? "fixed" : "aside";
        if (c.good || !!c[f] === !!body.aside || (f === "listed" && !c.aside)) continue;
        if (f === "fixed" && body.aside && !((c.kind === "wrong" && (c.items || []).length === 1) || (c.kind === "mixed" && (c.items || []).length > 1))) continue;
        c[f] = !!body.aside; c[f + "At"] = at;
        if (f === "aside" && !c.aside) c.listed = false;
        if (f === "aside" && c.aside) c.fixed = false;
        if (f === "fixed" && c.fixed) { c.aside = false; c.listed = false; }
        changed++;
        this.sql.exec("UPDATE checks SET v = ? WHERE date = ? AND id = ?", JSON.stringify(c), date, id);
      }
      return out({ changed });
    }
    if (path === "/printed") {
      const at = new Date().toISOString();
      for (const x of body.items || []) {
        this.sql.exec(`INSERT INTO printed (batch_id, pkg, printed_at, by, times) VALUES (?, ?, ?, ?, 1)
          ON CONFLICT(batch_id, pkg) DO UPDATE SET printed_at = excluded.printed_at, by = excluded.by, times = printed.times + 1`, x.batchId, x.pkg, at, body.by || "");
      }
      return out({ ok: true, printed: (body.items || []).length, at });
    }
    if (path === "/unprinted") {
      // Nov 27: takes back "printed" marks (only the items sent).
      let n = 0;
      for (const x of body.items || []) { this.sql.exec("DELETE FROM printed WHERE batch_id = ? AND pkg = ?", x.batchId, x.pkg); n++; }
      return out({ ok: true, unprinted: n });
    }
    if (path === "/links") {
      const rows = this.sql.exec("SELECT sku FROM upc_links WHERE upc = ?", body.upc).toArray();
      return out({ links: rows.map((r) => r.sku) });
    }
    if (path === "/link") {
      this.sql.exec(`INSERT INTO upc_links (upc, sku, by, at) VALUES (?, ?, ?, ?) ON CONFLICT(upc, sku) DO NOTHING`, body.upc, body.sku, body.by || "", new Date().toISOString());
      return out({ ok: true });
    }
    if (path === "/unlink") {
      this.sql.exec("DELETE FROM upc_links WHERE upc = ? AND sku = ?", body.upc, body.sku);
      return out({ ok: true });
    }
    if (path === "/product-days") {
      const { from, to, carrier: only } = body;
      const want = String(body.platform || "").trim().toLowerCase();
      const not = new Set((Array.isArray(body.otherThan) ? body.otherThan : []).map((x) => String(x).trim().toLowerCase()));
      const keep = (p) => { const v = String(p || "").trim().toLowerCase(); return want ? v === want : not.size ? !not.has(v) : true; };
      const brows = this.sql.exec("SELECT * FROM batches WHERE date >= ? AND date <= ? ORDER BY date", from, to).toArray().filter((b) => keep(b.platform));
      const blines = this.linesFor(brows.map((b) => b.batch_id));
      const r2 = (x) => Math.round((x || 0) * 100) / 100;
      const prods = new Map();
      const days = new Map();
      for (const b of brows) {
        const ls = blines.get(b.batch_id) || [];
        const lc = only ? carrierInfo(b.carrier, ls).lineCarriers : null;
        ls.forEach((l, i) => {
          if (lc && lc[i] !== only) return;
          const sku = String(l.sku || "").trim() || "(no SKU)";
          const p = prods.get(sku) || { sku, productName: "", units: 0, labels: 0, spend: 0, days: {} };
          if (l.productName && l.productName > p.productName) p.productName = l.productName;
          const d = p.days[b.date] || { units: 0, labels: 0, spend: 0 };
          d.units += l.qty || 0; d.labels++; d.spend += l.cost || 0; p.days[b.date] = d;
          p.units += l.qty || 0; p.labels++; p.spend += l.cost || 0;
          prods.set(sku, p);
          const t = days.get(b.date) || { date: b.date, units: 0, labels: 0, spend: 0 };
          t.units += l.qty || 0; t.labels++; t.spend += l.cost || 0; days.set(b.date, t);
        });
      }
      const products = [...prods.values()].sort((a, b) => b.units - a.units || (a.sku < b.sku ? -1 : 1)).map((p) => ({
        sku: p.sku, productName: p.productName, units: p.units, labels: p.labels, spend: r2(p.spend),
        days: Object.fromEntries(Object.entries(p.days).map(([k, v]) => [k, { units: v.units, labels: v.labels, spend: r2(v.spend) }])) }));
      return out({ from, to, products, days: [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).map((d) => ({ ...d, spend: r2(d.spend) })), batches: brows.length });
    }
    if (path === "/stats") {
      const { from, to, groupBy, carrier: only } = body;
      const days = this.sql.exec(`SELECT date, SUM(labels) AS labels, SUM(units) AS units, SUM(total_cost) AS spend, COUNT(*) AS batches
        FROM batches WHERE date >= ? AND date <= ? GROUP BY date ORDER BY date`, from, to).toArray();
      const periodOf = (d) => {
        if (groupBy === "month") return d.slice(0, 7);
        if (groupBy === "week") { const wd = (new Date(d + "T00:00:00Z").getUTCDay() + 6) % 7; return dayShift(d, -wd); }
        return d;
      };
      const r2 = (x) => Math.round((x || 0) * 100) / 100;
      const per = new Map();
      const totals = { spend: 0, labels: 0, units: 0, batches: 0 };
      for (const d of days) {
        const k = periodOf(d.date);
        const p = per.get(k) || { period: k, spend: 0, labels: 0, units: 0 };
        p.spend += d.spend || 0; p.labels += d.labels || 0; p.units += d.units || 0;
        per.set(k, p);
        totals.spend += d.spend || 0; totals.labels += d.labels || 0; totals.units += d.units || 0; totals.batches += d.batches || 0;
      }
      let products = this.sql.exec(`SELECT l.sku AS sku, MAX(l.product_name) AS productName, SUM(l.qty) AS units, COUNT(*) AS labels, SUM(l.cost) AS spend
        FROM lines l JOIN batches b ON b.batch_id = l.batch_id WHERE b.date >= ? AND b.date <= ? GROUP BY l.sku ORDER BY units DESC, sku`, from, to).toArray();
      // Per carrier, from each batch's lines (old batches included).
      const brows = this.sql.exec("SELECT * FROM batches WHERE date >= ? AND date <= ?", from, to).toArray();
      const blines = this.linesFor(brows.map((b) => b.batch_id));
      const cs = new Map();
      const fil = { per: new Map(), totals: { spend: 0, labels: 0, units: 0, batches: 0 }, products: new Map() };
      for (const b of brows) {
        const ls = blines.get(b.batch_id);
        const info = carrierInfo(b.carrier, ls);
        for (const c of info.carriers) {
          const t = cs.get(c.carrier) || { carrier: c.carrier, spend: 0, labels: 0, units: 0, batches: 0 };
          t.spend += c.cost; t.labels += c.labels; t.units += c.units; t.batches++;
          cs.set(c.carrier, t);
        }
        if (!only) continue;
        const mine = info.carriers.find((c) => c.carrier === only);
        if (!mine) continue;
        const k = periodOf(b.date);
        const p = fil.per.get(k) || { period: k, spend: 0, labels: 0, units: 0 };
        p.spend += mine.cost; p.labels += mine.labels; p.units += mine.units; fil.per.set(k, p);
        fil.totals.spend += mine.cost; fil.totals.labels += mine.labels; fil.totals.units += mine.units; fil.totals.batches++;
        ls.forEach((l, i) => {
          if (info.lineCarriers[i] !== only) return;
          const q = fil.products.get(l.sku) || { sku: l.sku, productName: "", units: 0, labels: 0, spend: 0 };
          if (l.productName && l.productName > q.productName) q.productName = l.productName;
          q.units += l.qty || 0; q.labels++; q.spend += l.cost || 0; fil.products.set(l.sku, q);
        });
      }
      const carriers = [...cs.values()].map((c) => ({ ...c, spend: r2(c.spend) })).sort((a, b) => b.spend - a.spend || b.labels - a.labels);
      if (only) {
        totals.spend = fil.totals.spend; totals.labels = fil.totals.labels; totals.units = fil.totals.units; totals.batches = fil.totals.batches;
        per.clear(); for (const [k, v] of [...fil.per.entries()].sort()) per.set(k, v);
        products = [...fil.products.values()].sort((a, b) => b.units - a.units || (a.sku < b.sku ? -1 : 1));
      }
      if (body.skuMap && typeof body.skuMap === "object") {
        const checks = new Map();
        for (const r of this.sql.exec("SELECT date, id, v FROM checks WHERE date >= ? AND date <= ?", from, to).toArray()) {
          try { checks.set(`${r.date}|${r.id}`, JSON.parse(r.v)); } catch {}
        }
        const lineCarriers = new Map();
        if (only) for (const b of brows) lineCarriers.set(b.batch_id, carrierInfo(b.carrier, blines.get(b.batch_id)).lineCarriers);
        products = labelsStatsProducts(brows, blines, checks, body.skuMap, only ? (b, i) => (lineCarriers.get(b.batch_id) || [])[i] === only : null);
      }
      totals.spend = r2(totals.spend);
      return out({ totals, periods: [...per.values()].map((p) => ({ ...p, spend: r2(p.spend) })),
        products: products.map((p) => ({ sku: p.sku, productName: p.productName || "", units: p.units, labels: p.labels, spend: r2(p.spend) })),
        carriers, ...(only ? { carrier: only } : {}) });
    }
    return out({ error: "Not found." }, 404);
  }
}

// ---- Live-board copy (Nov 24, Shragy: "can we do something for now that all the products in production schedule also go
// onto this production hub untill we make the full switch over ?", "only productions that are not started or in progress
// not anyhting done already", and he picked "Just the 43"). One way only: the live Production Schedule is READ, the Hub
// board gets the copies. Every write goes through mirrorMutate, which only writes to the Hub board and its items.
const MIRROR_LIVE = "18410399966"; // READ ONLY
const MIRROR_HUB = "18439411777";
const MIRROR_CRON = "*/5 * * * *";
const MIRROR_MAP = "mirror:map";
const MIRROR_LOCK = "mirror:lock";
const MIRROR_LAST = "mirror:lastrun";
const MC = {
  status: "color_mm2tx0ce", liveRef: "text_mm9dhzy5", qtyProduced: "numeric_mm2tdq3c",
  shipmentId: "long_text_mm33g5nb", fbaLocation: "text_mm3590jg",
};
const MIRROR_GROUP = { live: "topics", hubCopy: "topics", hubNew: "group_mm97fda1", hubCompleted: "group_mm98anpr" };
// Synced live -> Hub when the LIVE value changes. type decides how the value is written.
const MIRROR_COLS = [
  ["text_mm2tm45r", "text"], ["numeric_mm2tqrq1", "numbers"], ["color_mm2tsp4x", "status"], ["color_mm2twbx1", "status"],
  ["color_mm2t69jg", "status"], ["date_mm2t81sa", "date"], ["numeric_mm3a7yka", "numbers"], ["color_mm2vam8n", "status"],
  ["date_mm2tdw74", "date"], ["color_mm2tyghr", "status"], ["numeric_mm2tdq3c", "numbers"], ["text_mm2t9k42", "text"],
  ["date_mm2t70kb", "date"], ["numeric_mm3bpfja", "numbers"], ["text_mm3bt14h", "text"], ["numeric_mm3b1zth", "numbers"],
];
const MIRROR_ONCE = [[MC.shipmentId, "long_text"], [MC.fbaLocation, "text"]];
const MIRROR_FILES = ["file_mm2tnx4a", "file_mm2tgk84", "file_mm2t70h5"];
const MIRROR_EARLY = new Set(["Unassigned", "Assigned", "Queued", "Next Up Manual", "Next Up Machine"]);
// Nov 26: Shragy asked to stop the copy. Dec 2 he asked: "from now on every production added needs to come in at assign
// crews from the production board we uise currrently" and "ignore what there currently". So the copy is back on, in the
// code (not the dashboard variable), and only for live items created at or after MIRROR_NEW_FROM. Older live items are
// never copied; copies made before Nov 26 that were removed stay removed. To stop it again: set MIRROR_STOPPED to true.
const MIRROR_STOPPED = false;
const MIRROR_NEW_FROM = Date.parse("2026-12-02T18:52:00Z");
const mirrorOn = (env) => !MIRROR_STOPPED;
const mirrorIsNew = (it) => { const t = Date.parse(it?.created_at || ""); return Number.isFinite(t) && t >= MIRROR_NEW_FROM; };
const mirrorSkip = (env) => new Set(String(env.MIRROR_SKIP ?? "13598232255").split(",").map((x) => x.trim()).filter(Boolean));

// Live board: reads only. Refuses anything that isn't a query.
async function liveRead(env, query, variables) {
  if (/\bmutation\b/i.test(query)) throw new Error("Refused: the live board is read only.");
  return mondayApi(env, query, variables);
}
// Hub board: the only way the copy writes. kind: create | change | move | file.
async function mirrorMutate(env, ctx, kind, a) {
  if (ctx.calls >= ctx.maxCalls) throw Object.assign(new Error("call budget used"), { budget: true });
  const okItem = (id) => /^\d+$/.test(String(id)) && ctx.hubIds.has(String(id)) && !ctx.liveIds.has(String(id));
  let q, v;
  if (kind === "create") {
    q = `mutation($b:ID!,$g:String!,$n:String!,$c:JSON!){ create_item(board_id:$b, group_id:$g, item_name:$n, column_values:$c, create_labels_if_missing:false){ id } }`;
    v = { b: MIRROR_HUB, g: a.group, n: a.name, c: JSON.stringify(a.cols) };
  } else if (kind === "change") {
    if (!okItem(a.itemId)) throw new Error(`Refused: ${a.itemId} isn't a Hub board item.`);
    q = `mutation($b:ID!,$i:ID!,$c:JSON!){ change_multiple_column_values(board_id:$b, item_id:$i, column_values:$c, create_labels_if_missing:false){ id } }`;
    v = { b: MIRROR_HUB, i: String(a.itemId), c: JSON.stringify(a.cols) };
  } else if (kind === "move") {
    if (!okItem(a.itemId)) throw new Error(`Refused: ${a.itemId} isn't a Hub board item.`);
    q = `mutation($i:ID!,$g:String!){ move_item_to_group(item_id:$i, group_id:$g){ id board{ id } } }`;
    v = { i: String(a.itemId), g: a.group };
  } else if (kind === "file") {
    if (!okItem(a.itemId) || !MIRROR_FILES.includes(a.column)) throw new Error(`Refused: ${a.itemId} isn't a Hub board item.`);
    ctx.calls++; countFetch();
    const fd = new FormData();
    fd.append("query", `mutation ($file: File!) { add_file_to_column (item_id: ${String(a.itemId)}, column_id: "${a.column}", file: $file) { id } }`);
    fd.append("variables[file]", a.blob, a.name);
    const r = await fetch("https://api.monday.com/v2/file", { method: "POST", headers: { Authorization: env.MONDAY_TOKEN }, body: fd });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.errors || d.error_message) throw new Error("monday file upload: " + JSON.stringify(d.errors || d.error_message || r.status).slice(0, 200));
    return d.data;
  } else throw new Error("Refused: unknown write.");
  if (JSON.stringify(v).includes(MIRROR_LIVE)) throw new Error("Refused: that write names the live board.");
  ctx.calls++;
  const d = await mondayApi(env, q, v);
  if (kind === "create") ctx.hubIds.add(String(d.create_item.id));
  await sleep(250);
  return d;
}

// A live column as stored in `last` (compared each run) and as written to the Hub.
function mirrorVal(cv, type) {
  if (!cv) return "";
  if (type === "date") { try { const j = JSON.parse(cv.value || "null"); return j?.date ? (j.time ? `${j.date} ${j.time}` : j.date) : ""; } catch { return ""; } }
  return (cv.text || "").trim();
}
function mirrorWriteVal(type, val) {
  if (val === "" || val == null) return "";
  // "Amazon Betty Bet" on the live board is the Hub's "FBA - Betty Bet" (his call, Dec 3).
  if (type === "status") return { label: val === "Amazon Betty Bet" ? "FBA - Betty Bet" : val };
  if (type === "date") { const [date, time] = val.split(" "); return time ? { date, time } : { date }; }
  if (type === "long_text") return { text: val };
  return val; // text, numbers
}
const mirrorAssets = (cv) => { try { return (JSON.parse(cv?.value || "null")?.files || []).map((f) => String(f.assetId)).filter((x) => x && x !== "undefined"); } catch { return []; } };

async function mirrorHubLabels(env) {
  const d = await mondayApi(env, `query($b:[ID!]){ boards(ids:$b){ columns{ id type settings_str } } }`, { b: [MIRROR_HUB] });
  const out = {};
  for (const c of d.boards?.[0]?.columns || []) {
    if (c.type !== "status") continue;
    try { out[c.id] = new Set(Object.values(JSON.parse(c.settings_str || "{}").labels || {}).filter(Boolean)); } catch { out[c.id] = new Set(); }
  }
  return out;
}
const LIVE_COL_IDS = [MC.status, ...MIRROR_COLS.map((c) => c[0]), ...MIRROR_ONCE.map((c) => c[0]), ...MIRROR_FILES];
async function mirrorLiveScope(env) {
  const items = [];
  let cursor = null, first = true;
  while (first || cursor) {
    const d = first
      ? await liveRead(env, `query($b:[ID!],$g:[String],$c:[String!]){ boards(ids:$b){ groups(ids:$g){ items_page(limit:100){ cursor items{ id name state created_at group{ id } column_values(ids:$c){ id text value } } } } } }`,
        { b: [MIRROR_LIVE], g: [MIRROR_GROUP.live], c: LIVE_COL_IDS })
      : await liveRead(env, `query($cur:String!,$c:[String!]){ next_items_page(limit:100, cursor:$cur){ cursor items{ id name state created_at group{ id } column_values(ids:$c){ id text value } } } }`,
        { cur: cursor, c: LIVE_COL_IDS });
    const page = first ? d.boards?.[0]?.groups?.[0]?.items_page : d.next_items_page;
    if (!page) break;
    items.push(...page.items);
    cursor = page.cursor; first = false;
  }
  return items;
}
async function mirrorLiveByIds(env, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const d = await liveRead(env, `query($i:[ID!],$c:[String!]){ items(ids:$i, limit:100){ id name state board{ id } group{ id } column_values(ids:$c){ id text value } } }`,
      { i: ids.slice(i, i + 100), c: LIVE_COL_IDS });
    out.push(...(d.items || []).filter((x) => String(x.board?.id) === MIRROR_LIVE));
  }
  return out;
}
// Every Hub item (all groups) with its live-item tag, status and group.
async function mirrorHubItems(env) {
  const items = [];
  let cursor = null, first = true;
  const c = [MC.liveRef, MC.status];
  while (first || cursor) {
    const d = first
      ? await mondayApi(env, `query($b:[ID!],$c:[String!]){ boards(ids:$b){ items_page(limit:500){ cursor items{ id state group{ id } column_values(ids:$c){ id text } } } } }`, { b: [MIRROR_HUB], c })
      : await mondayApi(env, `query($cur:String!,$c:[String!]){ next_items_page(limit:500, cursor:$cur){ cursor items{ id state group{ id } column_values(ids:$c){ id text } } } }`, { cur: cursor, c });
    const page = first ? d.boards?.[0]?.items_page : d.next_items_page;
    if (!page) break;
    items.push(...page.items);
    cursor = page.cursor; first = false;
  }
  return items.map((it) => {
    const cv = Object.fromEntries(it.column_values.map((x) => [x.id, x.text || ""]));
    return { id: String(it.id), group: it.group?.id || "", status: cv[MC.status] || "", liveRef: (cv[MC.liveRef] || "").trim() };
  });
}
// Items that items_page didn't return: really gone, or only archived/deleted?
async function mirrorHubStates(env, ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 100) {
    const d = await mondayApi(env, `query($i:[ID!]){ items(ids:$i, limit:100){ id state board{ id } } }`, { i: ids.slice(i, i + 100) });
    for (const x of d.items || []) if (String(x.board?.id) === MIRROR_HUB) out[String(x.id)] = x.state;
  }
  return out;
}

async function mirrorCopyFiles(env, ctx, rec, hubId, cvs, log) {
  rec.files = rec.files || {};
  for (const col of MIRROR_FILES) {
    const want = mirrorAssets(cvs[col]);
    const done = new Set(rec.files[col] || []);
    const todo = want.filter((x) => !done.has(x));
    if (!todo.length) continue;
    const d = await liveRead(env, `query($i:[ID!]!){ assets(ids:$i){ id name public_url file_size } }`, { i: todo });
    for (const a of d.assets || []) {
      if (ctx.calls + 3 > ctx.maxCalls || Date.now() > ctx.until) return false;
      if (Number(a.file_size) > 25 * 1024 * 1024) { log.push(`skipped ${a.name} (over 25 MB) on live ${rec.liveId}`); done.add(String(a.id)); continue; }
      ctx.calls++; countFetch();
      const r = await fetch(a.public_url);
      if (!r.ok) { log.push(`couldn't download ${a.name} for live ${rec.liveId} (${r.status})`); continue; }
      const blob = await r.blob();
      await mirrorMutate(env, ctx, "file", { itemId: hubId, column: col, blob, name: a.name || "file" });
      done.add(String(a.id));
      ctx.counts.files++;
    }
    rec.files[col] = [...done];
  }
  return true;
}

// ---- Copy details (Dec 2, Shragy: "productions are coming in but with missing info qty is not accurate some photos
// missing"). The live board keeps a production's real details in its update (comment) text and often a placeholder qty,
// and it has no Sellercloud SKU or photo. For each active copy this fills, on the HUB item only and only where the Hub
// field is still empty: Sellercloud SKU + photo (the "Pull from" product, else the product named in the description,
// found on the Sellercloud Products board or in Sellercloud's catalog, exact name or SKU only), Special Instructions
// (the live item's update text, mentions removed), Fnsku + Production name for items named by their FNSKU, and the qty
// when the live qty is a placeholder and the update gives the real one. Reads of the live board and the products board
// are queries only; nothing is written to either.
const MIRROR_ENRICH_V = 1;
const MIRROR_ENRICH_COLS = { sku: "link9kliim31", photo: "link_mm97jyka", instr: "long_text_mm97dxja", fnsku: "text_mm2t9k42",
  pname: "text_mm9f5e2k", qty: "numeric_mm2tqrq1", desc: "text_mm2tm45r" };
const MIRROR_ENRICH_MAX = 8;          // copies looked at per run
const MIRROR_ENRICH_RETRY_MS = 10 * 60_000;
const MIRROR_ENRICH_FOR_MS = 6 * 3600_000;  // keeps looking for late updates this long after the copy was made
const isFnsku = (s) => /^X0[0-9A-Z]{8}$/i.test(String(s || "").trim());
const mirrorNorm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
const isPlaceholderQty = (q) => q == null || !Number.isFinite(q) || q <= 0 || q >= 1_000_000;

function mirrorCleanUpdate(t) {
  return String(t || "").replace(/(^|\s)@[A-Z][\w.'-]*(?:\s+[A-Z][\w.'-]*)?/g, "$1").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
// Product names to look up, best first.
function mirrorSourceNames(liveName, desc, updatesText) {
  const out = [];
  const add = (s) => { const v = String(s || "").replace(/^[\s:–-]+|[\s.,;:–-]+$/g, "").trim(); if (v.length >= 4 && !out.some((x) => mirrorNorm(x) === mirrorNorm(v))) out.push(v); };
  for (const src of [updatesText, desc]) {
    for (const m of String(src || "").matchAll(/pull(?:\s+inventory)?\s+from\s*:?\s*([^\n]+)/gi)) { add(m[1]); add(m[1].split(/\s+-\s+/)[0]); }
  }
  for (const src of [updatesText, desc]) {
    for (const m of String(src || "").matchAll(/entire\s+(?:quantity|qty)\s+of\s+(.+?)\s+into\b/gi)) add(m[1]);
  }
  if (desc && desc.length <= 140 && !/\b(pack|pull|produce|assemble|label)\b/i.test(desc)) add(desc);
  if (!isFnsku(liveName)) add(liveName);
  return out.slice(0, 5);
}
function mirrorParseQty(desc, updatesText) {
  const all = `${updatesText || ""}\n${desc || ""}`;
  const pick = (m) => { const n = m ? Number(String(m[1]).replace(/,/g, "")) : NaN; return Number.isFinite(n) && n > 0 && n < 1_000_000 ? n : null; };
  return pick(all.match(/\bqty(?:\s+to\s+produce)?\s*:\s*([\d,]+)/i))
    ?? pick(all.match(/\bproduce\s+([\d,]+)\s*x\b/i))
    ?? pick(String(desc || "").match(/^\s*([\d,]+)\s+[^.\n]*?\b(?:kits?|bags?|units?|boxes?|cases?|packs?|pcs|pieces)\b/i));
}
// Exact match only (name or SKU, case and punctuation ignored): products board first, then Sellercloud's catalog.
async function mirrorFindProduct(env, names, log) {
  const urlTemplate = env.SC_PRODUCT_URL || "https://lgd.delta.sellercloud.com/catalog/catalog-details.aspx?ID={sku}";
  for (const n of names) {
    const key = mirrorNorm(n);
    let hits = [];
    try { hits = await boardSearch(env, n); } catch (e) { log.push(`products board search failed: ${e.message}`.slice(0, 160)); }
    const hit = hits.find((h) => mirrorNorm(h.sku) === key || mirrorNorm(h.name) === key);
    if (hit) return { sku: hit.sku, name: hit.name, link: hit.link, photo: hit.imageUrl, from: "products board" };
  }
  for (const n of names.slice(0, 2)) {
    const key = mirrorNorm(n);
    try {
      const co = warehouseCompanyId(env);
      const data = await scGet(env, "/catalog", { Keyword: n, companyID: co ? [co] : undefined, pageNumber: 1, pageSize: 25 });
      const p = (data.Items || []).find((x) => mirrorNorm(x.ID ?? x.ProductID) === key || mirrorNorm(x.ProductName) === key);
      if (p) {
        const sku = String(p.ID ?? p.ProductID).trim();
        return { sku, name: p.ProductName || sku, link: urlTemplate.replace("{sku}", encodeURIComponent(sku)), photo: p.ImageUrl || null, from: "Sellercloud" };
      }
    } catch (e) { log.push(`Sellercloud search failed: ${e.message}`.slice(0, 160)); break; }
  }
  return null;
}
async function mirrorEnrich(env, ctx, map, inScope, log) {
  const now = Date.now();
  const due = Object.values(map).filter((r) => r.state === "active" && r.testId && inScope.has(r.liveId) && (
    !r.enrich || r.enrich.v < MIRROR_ENRICH_V ||
    (!r.enrich.done && now - (r.enrich.at || 0) >= MIRROR_ENRICH_RETRY_MS && now - Date.parse(r.createdAt || 0) < MIRROR_ENRICH_FOR_MS)
  )).slice(0, MIRROR_ENRICH_MAX);
  if (!due.length) return;
  const ids = due.map((r) => r.testId);
  const live = await liveRead(env, `query($i:[ID!]){ items(ids:$i, limit:50){ id updates(limit:10){ text_body created_at } } }`, { i: due.map((r) => r.liveId) });
  const updatesOf = new Map((live.items || []).map((x) => [String(x.id), (x.updates || []).slice().reverse().map((u) => mirrorCleanUpdate(u.text_body)).filter(Boolean)]));
  const C = MIRROR_ENRICH_COLS;
  const hubD = await mondayApi(env, `query($i:[ID!],$c:[String!]){ items(ids:$i, limit:50){ id board{ id } column_values(ids:$c){ id text value } } }`,
    { i: ids, c: Object.values(C) });
  const hubCv = new Map((hubD.items || []).filter((x) => String(x.board?.id) === MIRROR_HUB).map((x) => [String(x.id), Object.fromEntries(x.column_values.map((c) => [c.id, c]))]));
  for (const r of due) {
    if (Date.now() > ctx.until || ctx.calls >= ctx.maxCalls) break;
    const hub = hubCv.get(r.testId);
    if (!hub) continue;
    const { it, cvs } = inScope.get(r.liveId);
    const desc = (cvs[C.desc]?.text || "").trim();
    const ups = updatesOf.get(r.liveId) || [];
    const updatesText = ups.join("\n\n");
    const empty = (id) => !String(hub[id]?.text || "").trim();
    const cols = {};
    const found = empty(C.sku) || empty(C.photo) ? await mirrorFindProduct(env, mirrorSourceNames(it.name, desc, updatesText), log) : null;
    if (found && empty(C.sku)) cols[C.sku] = { url: found.link, text: found.sku };
    if (found?.photo && !/NoImageAvailable/i.test(found.photo) && empty(C.photo)) cols[C.photo] = { url: found.photo, text: "Photo" };
    if (updatesText && empty(C.instr)) cols[C.instr] = { text: updatesText.slice(0, 2000) };
    if (isFnsku(it.name)) {
      if (empty(C.fnsku)) cols[C.fnsku] = it.name.trim();
      const pname = (desc && desc.length <= 140 ? desc : found?.name) || "";
      if (pname && empty(C.pname)) cols[C.pname] = pname;
    }
    const liveQty = num(cvs[C.qty]?.text);
    const hubQty = String(hub[C.qty]?.text || "").trim();
    const saysPlaceholder = /placeholder/i.test(updatesText);
    if ((isPlaceholderQty(liveQty) || saysPlaceholder) && hubQty === String(cvs[C.qty]?.text || "").trim()) {
      const q = mirrorParseQty(desc, updatesText);
      // The Hub board requires QTY To Produce, so a placeholder can't be emptied; the Hub shows it as "Not set".
      if (q != null && q !== liveQty) cols[C.qty] = String(q);
    }
    try {
      if (Object.keys(cols).length) { await mirrorMutate(env, ctx, "change", { itemId: r.testId, cols }); ctx.counts.enriched = (ctx.counts.enriched || 0) + 1; }
      const skuNow = !empty(C.sku) || !!cols[C.sku];
      r.enrich = { v: MIRROR_ENRICH_V, at: Date.now(), done: skuNow && ups.length > 0, from: found?.from || null };
      if (!skuNow) log.push(`${it.name}: no exact Sellercloud product found yet`);
    } catch (e) { if (e.budget) break; ctx.counts.errors++; log.push(`details for live ${r.liveId}: ${e.message}`.slice(0, 200)); }
  }
}

async function runMirror(env) {
  if (!mirrorOn(env) || !env.TOKEN_KV || !env.MONDAY_TOKEN) return { skipped: "off" };
  const held = await env.TOKEN_KV.get(MIRROR_LOCK);
  if (held && Number(held) > Date.now()) return { skipped: "another run is going" };
  await env.TOKEN_KV.put(MIRROR_LOCK, String(Date.now() + 5 * 60_000), { expirationTtl: 360 });
  const started = Date.now();
  const ctx = { calls: 0, maxCalls: parseInt(env.MIRROR_MAX_CALLS || "350", 10) || 350, until: started + 200_000,
    hubIds: new Set(), liveIds: new Set(), counts: { created: 0, updated: 0, done: 0, left: 0, deleted: 0, adopted: 0, files: 0, errors: 0 } };
  const log = [];
  let map = {};
  try {
    map = (await env.TOKEN_KV.get(MIRROR_MAP, "json")) || {};
    const skip = mirrorSkip(env);
    const labels = await mirrorHubLabels(env);
    const hub = await mirrorHubItems(env);
    for (const h of hub) ctx.hubIds.add(h.id);
    const hubById = new Map(hub.map((h) => [h.id, h]));
    const hubByLive = new Map(hub.filter((h) => h.liveRef).map((h) => [h.liveRef, h]));
    const scope = await mirrorLiveScope(env);
    for (const it of scope) ctx.liveIds.add(String(it.id));
    const inScope = new Map();
    for (const it of scope) {
      const cvs = Object.fromEntries(it.column_values.map((x) => [x.id, x]));
      if (it.state && it.state !== "active") continue;
      if (skip.has(String(it.id))) continue;
      if (mirrorVal(cvs[MC.status], "status") === "Done") continue;
      // Only productions added from MIRROR_NEW_FROM on (or ones that already have a copy record).
      if (!map[String(it.id)] && !mirrorIsNew(it)) continue;
      inScope.set(String(it.id), { it, cvs });
    }
    // Active copies whose live item isn't in scope now: Done, moved, or gone.
    const missing = Object.values(map).filter((r) => r.state === "active" && !inScope.has(r.liveId)).map((r) => r.liveId);
    const elsewhere = new Map((await mirrorLiveByIds(env, missing)).map((x) => { ctx.liveIds.add(String(x.id)); return [String(x.id), x]; }));
    // Copies missing from the Hub board: deleted or archived there (never recreated).
    const gone = Object.values(map).filter((r) => ["active", "left", "done"].includes(r.state) && r.testId && !hubById.has(r.testId)).map((r) => r.testId);
    const hubStates = gone.length ? await mirrorHubStates(env, gone) : {};

    const setCols = (cvs, list, last, onlyChanged) => {
      const cols = {};
      for (const [id, type] of list) {
        const val = mirrorVal(cvs[id], type);
        if (onlyChanged && last && last[id] === val) continue;
        if (type === "status" && val && labels[id] && !labels[id].has(val)) { log.push(`label "${val}" isn't on the Hub's ${id}; left empty`); continue; }
        cols[id] = mirrorWriteVal(type, val);
      }
      return cols;
    };
    const lastOf = (it, cvs) => {
      const l = { name: it.name, [MC.status]: mirrorVal(cvs[MC.status], "status") };
      for (const [id, type] of MIRROR_COLS) l[id] = mirrorVal(cvs[id], type);
      return l;
    };

    // 1. Copies that left the Hub board.
    for (const r of Object.values(map)) {
      if (r.testId && !hubById.has(r.testId) && ["active", "left", "done"].includes(r.state)) {
        const s = hubStates[r.testId];
        if (s === "active") continue; // still there (another page), leave it
        r.state = "deleted"; r.updatedAt = new Date().toISOString(); ctx.counts.deleted++;
      }
    }
    // 2. Active copies whose live item is out of scope.
    for (const r of Object.values(map).filter((x) => x.state === "active" && !inScope.has(x.liveId))) {
      const x = elsewhere.get(r.liveId);
      const cvs = x ? Object.fromEntries(x.column_values.map((c) => [c.id, c])) : {};
      const liveStatus = x ? mirrorVal(cvs[MC.status], "status") : "";
      try {
        if (x && x.state === "active" && liveStatus === "Done") {
          const h = hubById.get(r.testId);
          if (h && (h.group === MIRROR_GROUP.hubCopy || h.group === MIRROR_GROUP.hubNew) && h.status !== "Done") {
            const cols = { [MC.status]: { label: "Done" } };
            const qp = mirrorVal(cvs[MC.qtyProduced], "numbers");
            if (qp) cols[MC.qtyProduced] = qp;
            await mirrorMutate(env, ctx, "change", { itemId: r.testId, cols });
            await mirrorMutate(env, ctx, "move", { itemId: r.testId, group: MIRROR_GROUP.hubCompleted });
          }
          r.state = "done"; ctx.counts.done++;
        } else { r.state = "left"; ctx.counts.left++; }
        r.updatedAt = new Date().toISOString();
      } catch (e) { if (e.budget) break; ctx.counts.errors++; log.push(`live ${r.liveId}: ${e.message}`); }
    }
    // 3. Items in scope: update copies, create new ones.
    for (const [liveId, { it, cvs }] of inScope) {
      if (Date.now() > ctx.until || ctx.calls >= ctx.maxCalls) { log.push("stopped early (time or call budget); the next run carries on"); break; }
      let r = map[liveId];
      if (r && (r.state === "deleted" || r.state === "left" || r.state === "done")) continue;
      try {
        if (!r) {
          const adopt = hubByLive.get(liveId);
          if (adopt) {
            r = map[liveId] = { liveId, testId: adopt.id, state: "active", last: lastOf(it, cvs), files: {}, createdAt: new Date().toISOString(), adopted: true };
            ctx.counts.adopted++;
          } else {
            const liveStatus = mirrorVal(cvs[MC.status], "status");
            const cols = { ...setCols(cvs, MIRROR_COLS, null, false), ...setCols(cvs, MIRROR_ONCE, null, false), [MC.liveRef]: liveId,
              [MC.status]: { label: liveStatus === "In Progress" ? "Started" : "Unassigned" } };
            for (const k of Object.keys(cols)) if (cols[k] === "") delete cols[k];
            const d = await mirrorMutate(env, ctx, "create", { group: MIRROR_GROUP.hubCopy, name: it.name, cols });
            const testId = String(d.create_item.id);
            r = map[liveId] = { liveId, testId, name: it.name, state: "active", last: lastOf(it, cvs), files: {}, createdAt: new Date().toISOString() };
            hubById.set(testId, { id: testId, group: MIRROR_GROUP.hubCopy, status: cols[MC.status].label, liveRef: liveId });
            ctx.counts.created++;
          }
        } else {
          const cols = setCols(cvs, MIRROR_COLS, r.last, true);
          if (r.last.name !== it.name) cols.name = it.name;
          const liveStatus = mirrorVal(cvs[MC.status], "status");
          const h = hubById.get(r.testId);
          if (liveStatus === "In Progress" && r.last[MC.status] !== "In Progress" && h && MIRROR_EARLY.has(h.status)) cols[MC.status] = { label: "Started" };
          if (Object.keys(cols).length) { await mirrorMutate(env, ctx, "change", { itemId: r.testId, cols }); ctx.counts.updated++; }
          r.last = lastOf(it, cvs);
        }
        r.name = it.name;
        await mirrorCopyFiles(env, ctx, r, r.testId, cvs, log);
        r.updatedAt = new Date().toISOString();
      } catch (e) {
        if (e.budget) { log.push("call budget used; the next run carries on"); break; }
        ctx.counts.errors++; log.push(`live ${liveId}: ${e.message}`);
      }
    }
    // 4. Fill in details the live board keeps outside its columns (Hub fields that are still empty only).
    try { await mirrorEnrich(env, ctx, map, inScope, log); } catch (e) { ctx.counts.errors++; log.push(`details: ${e.message}`.slice(0, 200)); }
    await env.TOKEN_KV.put(MIRROR_MAP, JSON.stringify(map));
    const out = { at: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), inScope: inScope.size, ...ctx.counts, calls: ctx.calls, log: log.slice(0, 50), error: null };
    await env.TOKEN_KV.put(MIRROR_LAST, JSON.stringify(out));
    return out;
  } catch (e) {
    try { await env.TOKEN_KV.put(MIRROR_MAP, JSON.stringify(map)); } catch {}
    const out = { at: new Date().toISOString(), ...ctx.counts, calls: ctx.calls, log: log.slice(0, 50), error: e.message };
    await env.TOKEN_KV.put(MIRROR_LAST, JSON.stringify(out)).catch(() => {});
    return out;
  } finally {
    await env.TOKEN_KV.delete(MIRROR_LOCK).catch(() => {});
  }
}
async function mirrorStatus(env) {
  const map = (env.TOKEN_KV && (await env.TOKEN_KV.get(MIRROR_MAP, "json"))) || {};
  const last = env.TOKEN_KV ? await env.TOKEN_KV.get(MIRROR_LAST, "json") : null;
  const counts = { active: 0, done: 0, left: 0, deleted: 0, skipped: mirrorSkip(env).size };
  const items = Object.values(map).map((r) => { counts[r.state] = (counts[r.state] || 0) + 1; return { liveId: r.liveId, testId: r.testId, name: r.name || "", state: r.state, updatedAt: r.updatedAt || r.createdAt || null }; });
  return { enabled: mirrorOn(env), lastRun: last, lastError: last?.error || null, counts, items };
}

// ── Labels check (Nov 25, Shragy: a Check button per product line in the Hub's Today's products). READ ONLY in Sellercloud.
// For each label package: the Temu order exists in Sellercloud, it is a Temu order, the product and qty on the label match
// what Sellercloud says the order holds, it is one product (not mixed), it is Unshipped and Processing (or already shipped
// with this same label's tracking), and it has no other tracking number and no second label today. Results are kept per
// day in KV (labels:check:<date>) and come back with /labels/day as "checks". A not-good label can be set aside
// (/labels/aside): the Hub then lists it under "Needs fixing" with a packing slip built from Sellercloud.
// Product match, in order: the order's product name in Sellercloud (Temu's title) starts with the same first six words as
// the label's product; else the products whose Sellercloud names match the label's title; else the label's mapped SKU;
// else most words shared; else the SKU most of this title's single-product orders have.
const LCHK_KEY = (d) => "labels:check:" + d;
const LNAMES_KEY = "labels:names:v1";
const LSTOP = new Set(["s", "m", "the", "and", "of", "for", "with", "a", "pack", "count", "oz", "bulk", "bag"]);
const lToks = (t) => String(t || "").toLowerCase().replace(/’/g, "'").replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w.length > 1 && !LSTOP.has(w));
function lSame(a, b, n = 6) {
  const x = lToks(a), y = lToks(b);
  const k = Math.min(n, x.length, y.length);
  if (!k) return false;
  for (let i = 0; i < k; i++) if (x[i] !== y[i]) return false;
  return true;
}
function lOverlap(a, b) {
  const x = new Set(lToks(a)), y = new Set(lToks(b));
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / Math.max(1, Math.min(x.size, y.size));
}
const LSPANISH = ["de", "en", "para", "con", "del", "la", "los", "las"];
const lSpanish = (t) => { const s = new Set(lToks(t)); return LSPANISH.filter((w) => s.has(w)).length >= 2; };
const lShort = (t, n = 7) => String(t || "").trim().split(/\s+/).slice(0, n).join(" ");
// Packages of one batch, grouped exactly as the Hub's packagesOfBatch: key -> lines.
function labelsPackages(batch) {
  const by = new Map(); let cur = null, ct = false;
  for (const l of [...(batch?.lines || [])].sort((a, c) => a.idx - c.idx)) {
    const t = autoshipNorm(l.tracking);
    if (t) { const k = "t:" + t; if (!by.has(k)) by.set(k, []); by.get(k).push(l); cur = k; ct = true; continue; }
    if (!cur || ct || (l.cost || 0) > 0) { const k = "i:" + l.idx; by.set(k, [l]); cur = k; ct = false; }
    else by.get(cur).push(l);
  }
  return by;
}
// Nov 26: checks live in the LABELS store (one row each). Checks from before that sat in one KV blob; they are moved over
// the first time their day is read.
async function labelsChecks(env, date) {
  try {
    const { checks } = await labelsCall(env, "/checks-get", { date });
    if (checks && Object.keys(checks).length) return checks;
    const old = (env.TOKEN_KV && (await env.TOKEN_KV.get(LCHK_KEY(date), "json"))) || {};
    const items = Object.values(old).filter((c) => c && c.id);
    if (items.length) {
      await labelsCall(env, "/checks-put", { date, raw: true, items });
      await env.TOKEN_KV.delete(LCHK_KEY(date)).catch(() => {});
    }
    return old;
  } catch { return {}; }
}
// opts: { want: [{batchId,pkg}] | null (all), batchId, onlyNew }. Returns { results, partial, unchecked (ids), found (ids) }.
// Nov 27 (Shragy: "i need a 100% fix"). A label is good only when Sellercloud confirms its line's product.
// - Sellercloud lists the order's product as UNKNOWN: can't be confirmed, not good.
// - The line has no known SKU (UNKNOWN or not learned): the line is its title, so every label of that title must be one
//   Sellercloud product. When the title holds more than one, only the clear majority product passes; the rest (or all,
//   on a tie) are on the wrong line. Orders Sellercloud doesn't have stay as Shragy set on Nov 26.
const lRealSku = (x) => !!x && String(x).trim().toUpperCase() !== "UNKNOWN";
function labelsLineRules(list, ctx, out = {}) {
  // Nov 27 (Shragy): "dont say good when you dont really know". Good needs Sellercloud to confirm the line's own SKU.
  // Nov 27 (Shragy): "if seller cloud does not have a order at all just mark it as good" — not-found orders stay good.
  const changed = [];
  const unsure = (x, why) => { Object.assign(x, { good: false, kind: "unconfirmed", reasons: [why] }); changed.push(x); };
  // Nov 27 (Shragy): "if it matches with the temu sku and the main packing slip then its good". A line with no
  // linked SKU takes its SKU from Sellercloud: the SKU its orders in that batch have. All agree -> that SKU; a clear
  // majority (more than half) -> that SKU, and the rest are on the wrong line; no majority -> can't confirm.
  out.links = out.links || {};
  const lineKey = (x) => String(x.batchId || "") + "|" + labelsTitle(x.title);
  const byLine = new Map(), names = new Map(), skuName = new Map();
  for (const x of ctx || []) {
    if (!x || lRealSku(x.labelSku) || x.notInSc || x.pos || !x.items || x.items.length !== 1 || !lRealSku(x.items[0].sku)) continue;
    const k = lineKey(x);
    if (!byLine.has(k)) byLine.set(k, new Map());
    const m = byLine.get(k);
    m.set(x.items[0].sku, (m.get(x.items[0].sku) || 0) + 1);
    names.set(k, labelsTitle(x.title));
    skuName.set(x.items[0].sku, String(x.items[0].name || ""));
  }
  const lineSku = new Map();
  for (const [k, m] of byLine) {
    const tot = [...m.values()].reduce((a, b) => a + b, 0);
    const [top, n] = [...m].sort((a, b) => b[1] - a[1])[0];
    // The packing slip shows the listing title, so the SKU must also be that product: it has to share a real word
    // with the title (a Glade line whose only order is Cookie Caramel Rush in Sellercloud is not confirmed).
    const tw = new Set(lToks(names.get(k)).filter((w) => w.length >= 3 && w !== "temu"));
    // The SKU itself, not the order's item name (that's Temu's listing title echoed back, e.g. "Glade ..." on a
    // TEMU - Cookie Caramel Rush order).
    const sw = lToks(top).filter((w) => w.length >= 3 && w !== "temu");
    if (n * 2 > tot && sw.some((w) => tw.has(w))) lineSku.set(k, top);
  }
  for (const x of list) {
    if (!x || !x.good) continue;
    if (x.notInSc || x.pos) continue;
    if (!x.items || x.items.length !== 1) continue;
    const sku = x.items[0].sku;
    if (!lRealSku(sku)) {
      // Nov 27 (Shragy): with no Sellercloud SKU, the product name decides: same product as the line -> good
      // ("1 pack vs 2 pack is 99% percent of the time accurate"); another product -> not good (wrong packing slip).
      const nm = x.items[0].name || "";
      if (nm && (lSame(x.title, nm) || lOverlap(x.title, nm) >= 0.8)) continue;
      unsure(x, `not this line's product: Sellercloud has no SKU, and its product is "${lShort(nm || "unknown")}"`);
      continue;
    }
    if (!lRealSku(x.labelSku) && lineSku.has(lineKey(x))) x.labelSku = lineSku.get(lineKey(x));
    if (!lRealSku(x.labelSku)) { unsure(x, `can't confirm: this line's orders don't share one Sellercloud SKU (this order has ${sku})`); continue; }
    if (x.labelSku !== sku) {
      Object.assign(x, { good: false, kind: "wrong", reasons: [`wrong line: this line is ${x.labelSku} but Sellercloud has ${sku} for this order`] });
      changed.push(x);
    }
  }
  return changed;
}
// Saves auto-links from labelsLineRules into the title map, never over a SKU already there.
async function labelsSaveLinks(env, links) {
  const keys = Object.keys(links || {});
  if (!keys.length || !env.TOKEN_KV) return 0;
  let map = {};
  try { map = JSON.parse((await env.TOKEN_KV.get(LABELS_TITLE_KEY)) || "{}") || {}; } catch { map = {}; }
  let n = 0;
  for (const t of keys) { const v = map[t]; if (!(typeof v === "string" && v && !v.startsWith("?") && lRealSku(v))) { map[t] = links[t]; n++; } }
  if (n) await env.TOKEN_KV.put(LABELS_TITLE_KEY, JSON.stringify(map));
  return n;
}
// A Sellercloud order's products, one line per product with its qty. Dec 1 (Shragy: a slip read "UNKNOWN 4 x" the
// 2 lb Reese's mix): Sellercloud gives every product it can't map the SKU UNKNOWN, so lines were merged by SKU into one
// UNKNOWN line with the first name and the summed qty. An UNKNOWN line is now kept apart by its own name.
// Dec 1: Temu's own lines of a package (from the label file), one per product title, qty summed.
function labelsTemuLines(lines) {
  const tm = new Map();
  for (const l of lines || []) {
    const k = labelsTitle(l.sku || l.productName || "");
    const prev = tm.get(k);
    if (prev) prev.qty += Number(l.qty) || 0;
    else tm.set(k, { name: String(l.productName || l.sku || "").slice(0, 200), qty: Number(l.qty) || 0, sku: lRealSku(l.scSku) ? String(l.scSku) : "" });
  }
  return [...tm.values()];
}
// Dec 1: why a mixed slip (items, Sellercloud's lines) must be held against Temu's lines; [] when it matches exactly.
// Dec 1: a listing title as one exact key: lower case, every run of non-letters/digits as one space (Sellercloud stores
// Temu's title with ' , – & dropped: "REESE'S ... Trees – About 32" -> "REESE S ... Trees About 32").
const labelsNameKey = (t) => String(t || "").toLowerCase().replace(/[’']/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
function labelsSlipHold(temu, items) {
  const hold = [];
  const sum = (a) => a.reduce((t, x) => t + (Number(x.qty) || 0), 0);
  if (!items.length) { hold.push("Sellercloud has no products for this order"); return hold; }
  if (temu.length !== items.length) hold.push(`Temu lists ${temu.length} products, Sellercloud has ${items.length}`);
  if (sum(temu) !== sum(items)) hold.push(`Temu has ${sum(temu)} units, Sellercloud has ${sum(items)}`);
  const qs = (a) => a.map((x) => Number(x.qty) || 0).sort((x, y) => x - y).join(",");
  if (temu.length === items.length && qs(temu) !== qs(items)) hold.push("the quantities on Temu and Sellercloud differ");
  // Dec 1 (Shragy: "its just lying"). The label carries only Temu's listing title; t.sku is the SKU we learned for that
  // title, and one title can be sold in several pack sizes (Reese's Trees: 1 bag = "Trees", 2 bags = "Trees2"). So a
  // Temu line is first paired with Sellercloud's lines by the listing title Sellercloud stores on the line (its item
  // name is Temu's title), word for word: then Sellercloud's SKU on that line is the pack Temu sold, and only the qty is
  // compared. A different product (another title, e.g. Trees 65 or Candy Mix 2 LB vs 1 LB) never pairs. Only when no
  // Sellercloud line carries the title does the learned SKU decide, as before.
  const byName = new Map();
  for (const i of items) {
    const k = labelsNameKey(i.name);
    if (!k) continue;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(i);
  }
  const nameHit = (nm) => {
    const k = labelsNameKey(nm);
    if (!k) return null;
    if (byName.has(k)) return byName.get(k);
    // Sellercloud may cut a long title short: accept only a long exact start (15+ words), never a loose match.
    const kw = k.split(" ");
    let hit = null;
    for (const [n, arr] of byName) {
      const nw = n.split(" ");
      const short = nw.length < kw.length ? nw : kw, long = nw.length < kw.length ? kw : nw;
      if (short.length >= 15 && short.every((w, j) => w === long[j])) { if (hit) return null; hit = arr; }
    }
    return hit;
  };
  for (const t of temu) {
    const named = nameHit(t.name);
    if (named) {
      const q = sum(named);
      if (q !== t.qty) hold.push(`${lShort(t.name)}: Temu ${t.qty}, Sellercloud ${q}`);
      continue;
    }
    if (!t.sku) continue;
    const it = items.find((i) => i.sku === t.sku);
    if (!it) hold.push(`Temu has ${t.qty} x "${lShort(t.name)}", Sellercloud has no line with that title or SKU ${t.sku}`);
    else if (it.qty !== t.qty) hold.push(`${t.sku}: Temu ${t.qty}, Sellercloud ${it.qty}`);
  }
  const unk = items.filter((i) => !lRealSku(i.sku)).length;
  if (unk) hold.push(`Sellercloud doesn't know ${unk} ${unk === 1 ? "product" : "products"} (UNKNOWN): check by name`);
  return hold;
}
const labelsItemKey = (it) => (lRealSku(it.sku) ? it.sku : "UNKNOWN|" + labelsTitle(it.name || ""));
function labelsOrderItems(o) {
  const m = new Map();
  for (const i of o.Items || o.OrderItems || []) {
    const sku = String(i.ProductID || i.SKU || "").trim();
    if (!sku) continue;
    const q = Number(i.Qty ?? i.Quantity) || 0;
    const it = { sku, name: String(i.DisplayName || i.ProductName || "").trim().slice(0, 200), qty: q };
    const k = labelsItemKey(it);
    const prev = m.get(k);
    if (prev) prev.qty += q; else m.set(k, it);
  }
  return [...m.values()];
}
// Dec 14 (Shragy: "Walmart does come in, so it should verify it in Sellercloud"; Woot orders don't come into
// Sellercloud). Which check a batch gets, from its platform: "walmart" = the same Sellercloud check against the Walmart
// company; "none" = Woot (either store), no Sellercloud check at all; "temu" = everything else, exactly as before.
const labelsCheckPlat = (p) => { const n = String(p || "").trim().toLowerCase(); return /woot/.test(n) ? "none" : n === "walmart" ? "walmart" : "temu"; };
let lWalmartCo = null;
async function labelsWalmartCo(env) {
  if (lWalmartCo && Date.now() - lWalmartCo.at < 6 * 3600e3) return lWalmartCo.id;
  const want = (platformList(env).find((x) => x.key === "WALMART") || {}).company || "Walmart company";
  const c = pickCompany(await companyList(env), want);
  const id = c && c.companyId != null ? Number(c.companyId) : null;
  if (id != null) lWalmartCo = { at: Date.now(), id };
  return id;
}
// Dec 14 (Shragy: "all walmart orders are in sellercloud"): Walmart has two numbers for one order (the purchase order and
// the customer order), and the label can carry a different one than Sellercloud's Order Source Order ID. So a Walmart
// number Sellercloud doesn't know as Order Source Order ID is looked up in an index of the Walmart company's orders of the
// last 7 days, built from every order-number value on each order and its items (kept in KV, rebuilt after 20 minutes).
// Read only in Sellercloud.
const LWMIDX_KEY = "labels:wmidx";
const lIdNorm = (x) => String(x ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const lIdDigits = (x) => String(x ?? "").replace(/\D/g, "");
const lIdKeys = (x) => { const n = lIdNorm(x), d = lIdDigits(x); return [...new Set([n, d.length >= 8 ? "#" + d : ""].filter((k) => k && k.length >= 6))]; };
function lOrderIdVals(o) {
  const out = new Set();
  const skip = /sku|upc|product|asin|track|zip|phone|qty|price|weight|amount|total|cost|date|time|status|warehouse|company|user|item.?id$|^id$/i;
  const add = (k, v) => { if ((typeof v !== "string" && typeof v !== "number") || skip.test(k)) return; for (const x of lIdKeys(v)) if (x.replace("#", "").length <= 40 && /\d/.test(x)) out.add(x); };
  for (const [k, v] of Object.entries(o || {})) add(k, v);
  for (const it of o?.Items || []) for (const [k, v] of Object.entries(it || {})) add(k, v);
  return out;
}
async function labelsWmIndex(env, coId, date, stopAt) {
  let ix = null;
  try { ix = env.TOKEN_KV ? await env.TOKEN_KV.get(LWMIDX_KEY, "json") : null; } catch { ix = null; }
  const from = new Date(Date.parse(date + "T00:00:00Z") - 7 * 86400e3).toISOString().slice(0, 10);
  if (!ix || ix.co !== coId || ix.from > from || Date.now() - (ix.at || 0) > 20 * 60e3) ix = { co: coId, from, at: Date.now(), page: 0, done: false, m: {} };
  let changed = false;
  while (!ix.done && Date.now() < stopAt && ix.page < 150) {
    let data;
    try { data = await scGet(env, "/Orders", { pageNumber: ix.page + 1, pageSize: 50, companyID: [coId], createdOnFrom: ix.from + "T00:00:00", OrderBy: "OrderID", IsAscending: true }); }
    catch (e) { ix.err = String(e?.message || e).slice(0, 160); break; }
    const items = data?.Items || [];
    for (const o of items) { const k = String(o.OrderSourceOrderID || "").trim(); if (!k) continue; for (const v of lOrderIdVals(o)) ix.m[v] = k; }
    ix.page++; changed = true;
    if (items.length < 50) ix.done = true;
  }
  if (ix.page >= 150) ix.done = true;
  if (changed && env.TOKEN_KV) await env.TOKEN_KV.put(LWMIDX_KEY, JSON.stringify(ix), { expirationTtl: 86400 }).catch(() => {});
  return ix;
}
const lWmFind = (ix, id) => { for (const k of lIdKeys(id)) if (ix?.m?.[k]) return ix.m[k]; return ""; };
// The Walmart numbers in ids that Sellercloud didn't give by Order Source Order ID: finds each one's real order (index,
// then Sellercloud's own keyword search for the few left) and puts it in sc under the label's number. Returns
// { left: numbers not looked up yet (out of time), missed: numbers looked up and not found }.
async function labelsWmResolve(env, coId, date, ids, sc, stopAt) {
  const want = ids.filter((x) => !sc.has(x));
  if (!want.length || coId == null) return { left: [], missed: want };
  const ix = await labelsWmIndex(env, coId, date, stopAt);
  const real = new Map();
  for (const x of want) { const r = lWmFind(ix, x); if (r && r !== x) real.set(x, r); }
  const reals = [...new Set(real.values())];
  const got = new Map();
  for (let i = 0; i < reals.length && Date.now() < stopAt; i += 25) {
    const data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderSourceOrderIDList: reals.slice(i, i + 25) });
    for (const o of data.Items || []) got.set(String(o.OrderSourceOrderID || "").trim(), o);
  }
  const left = [], missed = [];
  for (const x of want) {
    const o = real.has(x) ? got.get(real.get(x)) : null;
    if (o) { sc.set(x, o); continue; }
    if (real.has(x) || (!ix.done && !ix.err)) { left.push(x); continue; }
    missed.push(x);
  }
  // The index is complete and these still weren't in it: Sellercloud's keyword search, one number at a time, while time lasts.
  const still = [];
  for (const x of missed) {
    if (Date.now() > stopAt) { left.push(x); continue; }
    let data = null;
    try { data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 10, keyword: x, companyID: [coId] }); } catch { data = null; }
    const keys = new Set(lIdKeys(x));
    const hit = (data?.Items || []).filter((o) => [...lOrderIdVals(o), ...lIdKeys(o.OrderSourceOrderID)].some((v) => keys.has(v)));
    if (hit.length === 1) sc.set(x, hit[0]); else still.push(x);
  }
  return { left, missed: still, indexError: ix.err || "" };
}
async function labelsCheckRun(env, date, opts = {}) {
  const day = await labelsCall(env, "/day", { date });
  try { await labelsAddScSkus(env, day, date); } catch {}
  const all = [];
  const perOrder = new Map();
  for (const b of day.batches || []) {
    for (const [pkg, lines] of labelsPackages(b)) {
      all.push({ batchId: b.batchId, pkg, lines, carrier: b.carrier || "", plat: labelsCheckPlat(b.platform) });
      for (const o of new Set(lines.map((l) => String(l.orderId || "").trim()).filter(Boolean))) perOrder.set(o, (perOrder.get(o) || 0) + 1);
    }
  }
  const stored = await labelsChecks(env, date);
  const wantSet = opts.want ? new Set(opts.want.map((x) => x.batchId + "|" + x.pkg)) : null;
  let todo = all.filter((p) => (!wantSet || wantSet.has(p.batchId + "|" + p.pkg)) && (!opts.batchId || p.batchId === opts.batchId));
  if (opts.onlyNew) todo = todo.filter((p) => !stored[p.batchId + "|" + p.pkg]);
  if (opts.multi) todo = todo.filter((p) => p.lines.length > 1 || ((stored[p.batchId + "|" + p.pkg] || {}).items || []).length > 1);
  if (opts.title) todo = todo.filter((p) => !p.lines.some((l) => labelsTitle(l.sku) !== labelsTitle(p.lines[0]?.sku)) && String(p.lines[0]?.productName || p.lines[0]?.sku || "").toLowerCase().includes(opts.title.toLowerCase()));
  todo = todo.filter((p) => p.plat !== "none"); // Woot: not in Sellercloud, so never checked there
  let wmCo = null;
  if (todo.some((p) => p.plat === "walmart")) { try { wmCo = await labelsWalmartCo(env); } catch { wmCo = null; } }
  const ids = [...new Set(todo.flatMap((p) => p.lines.map((l) => String(l.orderId || "").trim())).filter(Boolean))];
  const sc = new Map(); const asked = new Set(); let partial = false;
  const ordAdd = {};
  for (let i = 0; i < ids.length; i += 25) {
    if (Date.now() > deadline - 5000) { partial = true; break; }
    const part = ids.slice(i, i + 25);
    const data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderSourceOrderIDList: part });
    for (const o of data.Items || []) sc.set(String(o.OrderSourceOrderID || "").trim(), o);
    for (const x of part) asked.add(x);
    labelsOrdPut(ordAdd, part, data.Items || []);
  }
  // Dec 14: Walmart numbers Sellercloud didn't give by Order Source Order ID (the label can carry the other Walmart number).
  const wmLeft = new Set();
  if (wmCo != null) {
    const wmIds = [...new Set(todo.filter((p) => p.plat === "walmart").flatMap((p) => p.lines.map((l) => String(l.orderId || "").trim())).filter((x) => x && asked.has(x) && !sc.has(x)))];
    // Dec 14 (Shragy's screenshot: label 11073936 is Sellercloud's own order #11073936): a Walmart label can carry the
    // Sellercloud order ID itself, so plain numbers are read straight by Sellercloud order ID first (orderIDs).
    const scIds = wmIds.filter((x) => /^\d{6,10}$/.test(x));
    for (let i = 0; i < scIds.length; i += 25) {
      if (Date.now() > deadline - 5000) break;
      const part = scIds.slice(i, i + 25);
      let data = null;
      try { data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderIDs: part }); }
      catch (e) { console.log("walmart order id lookup stopped: " + String(e?.message || e).slice(0, 200)); break; }
      for (const o of data?.Items || []) { const k = String(o.ID ?? "").trim(); if (part.includes(k)) sc.set(k, o); }
    }
    if (wmIds.some((x) => !sc.has(x))) {
      try {
        const wr = await labelsWmResolve(env, wmCo, date, wmIds, sc, deadline - 4000);
        for (const x of wr.left) { wmLeft.add(x); asked.delete(x); }
      } catch (e) { console.log("walmart order lookup stopped: " + String(e?.message || e).slice(0, 200)); }
      if (wmLeft.size) partial = true;
    }
    for (const x of wmIds) if (sc.has(x)) ordAdd[x] = labelsOrdEntry([sc.get(x)]);
  }
  // Dec 9: the orders just read also give each line its own product (Temu SKU ID and Sellercloud SKU).
  try {
    await labelsOrdSave(env, date, ordAdd);
    const vars = await labelsVars(env);
    const { seen } = labelsApplyOrders(day, { ...(await labelsOrdMap(env, date)), ...ordAdd }, vars);
    await labelsVarsSave(env, vars, seen);
  } catch {}
  const itemsOf = (o) => labelsOrderItems(o);
  // Names Sellercloud gives each SKU (kept across checks, so a short product line can still be compared).
  let names = {};
  try { names = (env.TOKEN_KV && (await env.TOKEN_KV.get(LNAMES_KEY, "json"))) || {}; } catch { names = {}; }
  let namesChanged = false;
  for (const o of sc.values()) for (const it of itemsOf(o)) {
    if (!it.name) continue;
    const ns = names[it.sku] || [];
    if (!ns.includes(it.name) && ns.length < 8) { names[it.sku] = [...ns, it.name]; namesChanged = true; }
  }
  const titleSkus = new Map();
  const skusForTitle = (t) => {
    if (titleSkus.has(t)) return titleSkus.get(t);
    const s = new Set();
    for (const [sku, ns] of Object.entries(names)) if (ns.some((n) => lSame(t, n))) s.add(sku);
    titleSkus.set(t, s);
    return s;
  };
  const titleOf = (p) => String(p.lines[0]?.productName || p.lines[0]?.sku || "");
  const majority = new Map();
  const majKey = (p, t) => (p.plat === "walmart" ? "walmart|" + t : t);
  for (const p of todo) {
    const o = sc.get(String(p.lines[0]?.orderId || "").trim());
    if (!o) continue;
    const it = itemsOf(o);
    if (it.length !== 1) continue;
    const t = majKey(p, labelsTitle(titleOf(p)));
    const m = majority.get(t) || new Map();
    m.set(it[0].sku, (m.get(it[0].sku) || 0) + 1);
    majority.set(t, m);
  }
  const at = new Date().toISOString();
  const results = []; const unchecked = [];
  for (const p of todo) {
    const id = p.batchId + "|" + p.pkg;
    const orders = [...new Set(p.lines.map((l) => String(l.orderId || "").trim()).filter(Boolean))];
    const tracks = [...new Set(p.lines.map((l) => autoshipNorm(l.tracking)).filter(Boolean))];
    const labelQty = p.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    const title = titleOf(p);
    const labelSkus = [...new Set(p.lines.map((l) => l.scSku || labelsTitle(l.sku)))];
    const r = { id, batchId: p.batchId, pkg: p.pkg, po: orders[0] || "", title: title.slice(0, 200), labelSku: p.lines[0]?.scSku || "",
      labelQty, tracking: String(p.lines.find((l) => autoshipNorm(l.tracking))?.tracking || "").trim(), carrier: autoshipCarrier(p.lines[0]?.carrier || p.carrier), service: String(p.lines[0]?.service || "").slice(0, 60),
      good: false, kind: "", shipped: false, reasons: [], items: [], scId: null, at };
    const other = (t) => { r.reasons.push(t); r.kind = "other"; };
    const wm = p.plat === "walmart";
    if (wm) r.checkAs = "walmart";
    const PL = wm ? "Walmart" : "Temu";
    // Dec 1 (Shragy: "it should run every single order before finishing"): a package whose orders weren't all asked
    // before time ran out is handed back as unchecked (one label for several orders included), never judged half read.
    if (orders.length && orders.some((x) => !asked.has(x))) { unchecked.push(id); continue; }
    if (!orders.length) other("no " + PL + " order number on this label");
    else if (orders.length > 1) other("one label for " + orders.length + " orders");
    const o = orders.length === 1 ? sc.get(orders[0]) : null;
    // Nov 26 (Shragy): an order Sellercloud doesn't have yet is not a bad label; it prints normally and auto mark
    // shipped skips it (nothing to mark). r.notInSc tells the two apart.
    if (orders.length === 1 && !o) r.notInSc = true;
    // Dec 14: Walmart orders do come into Sellercloud, so a Walmart label whose order isn't there is not good.
    if (wm && orders.length === 1 && !o) other("order " + orders[0] + " not found in Sellercloud (looked up as Sellercloud order ID, as Order Source Order ID, in the Walmart company's orders of the last 7 days, and by Sellercloud search)");
    // Nov 27 (Shragy: mixed slips): one label for several orders still needs a packing slip that lists what goes in
    // that box, so the slip gets every order number and the items of each order Sellercloud has. Judging is unchanged.
    if (orders.length > 1) {
      r.pos = orders.slice(0, 10);
      const m = new Map();
      for (const oid of orders) { const x = sc.get(oid); if (!x) continue; for (const it of itemsOf(x)) { const k = labelsItemKey(it); const prev = m.get(k); if (prev) prev.qty += it.qty; else m.set(k, { ...it }); } }
      r.items = [...m.values()];
    }
    if (o) {
      r.scId = o.ID;
      r.items = itemsOf(o);
      if (wm) {
        // Dec 14: Sellercloud is linked to Walmart, so an order Sellercloud shows shipped, or holding another tracking
        // number, already has a label: printing this one would ship it twice.
        if (wmCo == null) other("couldn't read the Walmart company from Sellercloud, try Check again");
        else if (Number(o.CompanyID) !== wmCo) other("not a Walmart order in Sellercloud");
        // Dec 14: an order shipped with this very label's tracking (a label bought through Walmart marks the order shipped)
        // is good, shown as shipped; shipped with no tracking or another one is not good.
        const lt = autoshipNorm(r.tracking);
        const st = [o.TrackingNumber, ...(o.AllTrackingNumbers || [])].map(autoshipNorm).filter(Boolean);
        const same = !!lt && st.includes(lt);
        if (st.some((x) => x !== lt)) other("Sellercloud already has a different tracking number for this order");
        else if (!temuUnshipped(o.ShippingStatus)) { if (same) r.shipped = true; else other("already shipped in Sellercloud"); }
      } else if (Number(o.CompanyID) !== TEMUSHIP_COMPANY) other("not a Temu order in Sellercloud");
      // Nov 26 (Shragy): whether Sellercloud already shows the order shipped doesn't matter here, because Sellercloud
      // isn't connected to Temu. The check is about the box holding the right product and qty. An order already
      // shipped in Sellercloud is still good when its product and qty match; auto mark shipped just leaves it alone.
      if (!wm && !temuUnshipped(o.ShippingStatus)) r.shipped = true;
      if (o.StatusCode === -1 || /cancel/i.test(String(o.StatusCode))) other("the order is cancelled in Sellercloud");
      if ((perOrder.get(orders[0]) || 0) > 1) other("this order has " + perOrder.get(orders[0]) + " labels today");
      if (r.items.length > 1) {
        r.reasons.push("mixed order: " + r.items.length + " different products in one box, pack by hand");
        if (r.kind !== "other") r.kind = "mixed";
      } else if (r.items.length === 1) {
        const it = r.items[0];
        if (labelSkus.length > 1) {
          r.reasons.push("the label lists " + labelSkus.length + " products but Sellercloud has only " + it.sku);
          if (!r.kind) r.kind = "wrong";
        } else {
          // Nov 27 (Shragy): the label must also sit under the right packing slip. A label carries only the listing
          // title, and Temu variants (1 vs 2 bars, 3 vs 6 pack, 16 vs 32 oz) share one title, so the line (and its slip)
          // is the SKU learned for that title. When Sellercloud's SKU is a different one, the label is on the wrong line.
          // Dec 9: a line that took its product from this very order (skuBy "order") is on that product's line by
          // construction, so only its qty is judged below; the title-learned SKU is no longer its line.
          const byOrder = p.lines.every((l) => l.skuBy === "order");
          const rowSku = !byOrder && r.labelSku && r.labelSku !== "UNKNOWN" ? r.labelSku : "";
          let ok = byOrder || (rowSku ? rowSku === it.sku : lSame(title, it.name));
          if (rowSku && !ok) {
            r.reasons.push(`wrong line: this line is ${rowSku} but Sellercloud has ${it.sku} for this order`);
            if (!r.kind) r.kind = "wrong";
            ok = true; // reason already given
          }
          if (!ok) {
            const s = skusForTitle(labelsTitle(title));
            if (s.size) ok = s.has(it.sku);
            else if (r.labelSku) ok = r.labelSku === it.sku;
            else if (lOverlap(title, it.name) >= 0.7) ok = true;
            else {
              const m = [...(majority.get(majKey(p, labelsTitle(title))) || new Map())].sort((a, b) => b[1] - a[1])[0];
              ok = !!m && m[0] === it.sku && m[1] >= 2;
            }
          }
          if (!ok) {
            r.reasons.push(lSpanish(it.name)
              ? `check product: the label is for "${lShort(title)}" but Sellercloud has ${it.sku} (Temu gave the order name in Spanish, so it could not be compared)`
              : `wrong product: the label is for "${lShort(title)}" but the ${PL} order is for "${lShort(it.name)}" (${it.sku})`);
            if (!r.kind) r.kind = "wrong";
          }
          if (it.qty !== labelQty) {
            r.reasons.push("qty: the label is for " + labelQty + ", Sellercloud has " + it.qty);
            if (!r.kind) r.kind = "wrong";
          }
        }
      } else other("Sellercloud shows no products on this order");
    }
    // Dec 1 (Shragy: "This has to be 100 percent accurate, I am relying on this"). A box with more than one product is
    // packed from its slip, so the slip (Sellercloud's lines) must agree with Temu's own lines on the label file: the
    // same number of products, the same qty for each, the same total units, and every product known to Sellercloud.
    // Anything else puts the order on hold (r.hold): the Hub doesn't print it with the other mixed orders and shows it
    // as "Check this order" until someone looks at it. Judging good/not good is unchanged.
    if (r.items.length > 1 || p.lines.length > 1 || orders.length > 1) {
      const temu = labelsTemuLines(p.lines);
      r.temu = temu.slice(0, 30);
      const hold = labelsSlipHold(temu, r.items);
      if (hold.length) r.hold = hold.slice(0, 8);
    }
    r.good = r.reasons.length === 0;
    if (r.good) r.kind = r.shipped ? "shipped" : "good";
    results.push(r);
  }
  if (results.length) {
    const byId = new Map(Object.values(stored).map((x) => [x.id, x]));
    for (const x of results) byId.set(x.id, x);
    const lr = {};
    labelsLineRules(results, [...byId.values()], lr);
    await labelsSaveLinks(env, lr.links).catch(() => {});
    await labelsChecks(env, date); // moves an older KV blob over first, so its "aside" marks are kept
    await labelsCall(env, "/checks-put", { date, items: results.map(({ scId, carrier, service, ...keep }) => keep) }).catch(() => {});
  }
  if (env.TOKEN_KV) {
    if (namesChanged) {
      const keys = Object.keys(names);
      if (keys.length > 4000) for (const k of keys.slice(0, keys.length - 4000)) delete names[k];
      await env.TOKEN_KV.put(LNAMES_KEY, JSON.stringify(names)).catch(() => {});
    }
  }
  return { results, partial, unchecked, found: new Set(all.map((p) => p.batchId + "|" + p.pkg)) };
}
// Sets aside (or brings back) checked labels that are not good. Returns how many changed.
async function labelsAside(env, date, items, aside, field = "aside") {
  await labelsChecks(env, date);
  const { changed } = await labelsCall(env, "/checks-aside", { date, aside: !!aside, field, ids: items.map((x) => x.batchId + "|" + x.pkg) });
  return Number(changed) || 0;
}

// ── Labels auto mark shipped (Nov 25, Shragy's ask): when the Hub marks a Temu label printed, mark that order shipped in
// Sellercloud with the label's carrier, service and tracking. SWITCHED OFF until turned on (KV labels:autoship, on:false).
// Uses the shared scMarkShipped helper (see Temu backlog). Only orders that are ALL of: Temu company (372), Unshipped,
// Processing, and with no other tracking number in Sellercloud. The print call only queues; the 2-minute timer ships.
// Control: GET /labels-autoship?t=<token>&api=status|preview|ship1|on|off  (preview/ship1 take &po=<Temu order>&date=YYYY-MM-DD).
// ship1 marks exactly one order and works while switched off: it is the one-order test.
const AUTOSHIP_HASH = "5f6bb20f1d2334550c1c37fd9019b2332978a137f1122ed259aac0b404c1927c";
const AUTOSHIP_STATE = "labels:autoship";
const AUTOSHIP_QUEUE = "labels:autoship:queue";
const AUTOSHIP_TICK_MAX = 60;
const autoshipNorm = (t) => String(t || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
async function autoshipState(env) { return (env.TOKEN_KV && (await env.TOKEN_KV.get(AUTOSHIP_STATE, "json"))) || { on: false, shipped: 0, skipped: [], failed: [], log: [] }; }
async function autoshipSave(env, st) { if (env.TOKEN_KV) await env.TOKEN_KV.put(AUTOSHIP_STATE, JSON.stringify(st)); }
// Dec 16, Shragy: "please stop it for now". Auto mark shipped is OFF in code, whatever the KV switch says: printing queues
// nothing, the timer ships nothing and empties anything already queued (count kept in labels:autoship:dropped).
const AUTOSHIP_STOPPED = true;
async function autoshipEnqueue(env, items, by) {
  if (AUTOSHIP_STOPPED) return;
  const st = await autoshipState(env);
  if (!st.on || !env.TOKEN_KV) return;
  const q = (await env.TOKEN_KV.get(AUTOSHIP_QUEUE, "json")) || [];
  const at = new Date().toISOString();
  for (const x of items) q.push({ batchId: x.batchId, pkg: x.pkg, at, by: by || "" });
  await env.TOKEN_KV.put(AUTOSHIP_QUEUE, JSON.stringify(q.slice(-5000)));
}
const autoshipCarrier = (c) => (/^ups$/i.test(c) ? "UPS" : /^usps$/i.test(c) ? "USPS" : /^fedex$/i.test(c) ? "FedEx" : "Other");
const autoshipLines = (batch, pkg) => labelsPackages(batch).get(pkg) || [];
// Plan for a list of {batchId,pkg}: the labels check decides; only good, not yet shipped labels get shipped.
async function autoshipPlan(env, pkgs) {
  const out = [];
  const byDate = new Map();
  for (const p of pkgs) {
    const date = String(p.batchId || "").slice(0, 10);
    if (!isDay(date)) { out.push({ ...p, skip: "batch has no date" }); continue; }
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(p);
  }
  for (const [date, list] of byDate) {
    const { results, unchecked, found } = await labelsCheckRun(env, date, { want: list });
    const got = new Map(results.map((r) => [r.id, r]));
    const stored = await labelsChecks(env, date);
    const later = new Set(unchecked);
    for (const p of list) {
      const id = p.batchId + "|" + p.pkg;
      const r = got.get(id);
      if (!r) { out.push(later.has(id) ? { ...p, skip: "not checked yet", retry: true } : { ...p, skip: found.has(id) ? "not checked" : "label not found in the day's file" }); continue; }
      // Dec 14: auto mark shipped stays Temu only; a Walmart label's check never ships anything in Sellercloud.
      if (r.checkAs === "walmart") { out.push({ ...p, po: r.po, skip: "Walmart label: the Hub doesn't mark Walmart orders shipped" }); continue; }
      if (r.shipped) { out.push({ ...p, po: r.po, skip: "already shipped in Sellercloud" }); continue; }
      if (r.good && !r.scId) { out.push({ ...p, po: r.po, skip: "order not in Sellercloud" }); continue; }
      // A wrong-product or mixed label that was set aside is printed from Needs fixing with a packing slip built from
      // Sellercloud, so the box holds what the order holds: that one may ship. Anything else not good does not.
      const fixed = (r.kind === "wrong" || r.kind === "mixed") && (!!stored[id]?.aside || !!stored[id]?.fixed);
      if (!r.good && !fixed) { out.push({ ...p, po: r.po, skip: "check: " + r.reasons.join("; ") }); continue; }
      out.push({ ...p, po: r.po, tracking: r.tracking, carrier: r.carrier, service: r.service, scId: r.scId, items: r.items.map((i) => i.sku + " x" + i.qty).join(" + ") });
    }
  }
  return out;
}
async function autoshipShip(env, x) {
  const r = await scMarkShipped(env, x.scId, { carrier: x.carrier, service: x.service, tracking: x.tracking });
  let after = null;
  try {
    const data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 5, orderSourceOrderIDList: [x.po] });
    const o = (data.Items || [])[0];
    if (o) after = { shippingStatus: o.ShippingStatus, tracking: o.TrackingNumber || "", carrier: o.ShippingCarrier ?? o.CarrierName ?? null, service: o.ShippingService ?? o.ShippingMethod ?? null };
  } catch {}
  return { ...x, ok: !!r.ok && !!after && !temuUnshipped(after.shippingStatus), status: r.status, said: r.said, after };
}
async function autoshipTick(env) {
  if (AUTOSHIP_STOPPED) {
    if (!env.TOKEN_KV) return;
    const q = (await env.TOKEN_KV.get(AUTOSHIP_QUEUE, "json")) || [];
    if (q.length) {
      const prev = (await env.TOKEN_KV.get(AUTOSHIP_QUEUE + ":dropped", "json")) || [];
      await env.TOKEN_KV.put(AUTOSHIP_QUEUE + ":dropped", JSON.stringify([...prev, ...q].slice(-5000)));
      await env.TOKEN_KV.delete(AUTOSHIP_QUEUE);
    }
    return;
  }
  const st = await autoshipState(env);
  if (!st.on || !env.TOKEN_KV) return;
  const q = (await env.TOKEN_KV.get(AUTOSHIP_QUEUE, "json")) || [];
  if (!q.length) return;
  const take = q.slice(0, AUTOSHIP_TICK_MAX);
  await env.TOKEN_KV.put(AUTOSHIP_QUEUE, JSON.stringify(q.slice(take.length)));
  const plan = await autoshipPlan(env, take);
  const again = plan.filter((x) => x.retry).map(({ batchId, pkg, at, by }) => ({ batchId, pkg, at, by }));
  if (again.length) { const q2 = (await env.TOKEN_KV.get(AUTOSHIP_QUEUE, "json")) || []; await env.TOKEN_KV.put(AUTOSHIP_QUEUE, JSON.stringify([...q2, ...again].slice(-5000))); }
  for (const x of plan) {
    if (x.retry) continue;
    if (x.skip) { st.skipped = [...(st.skipped || []), { po: x.po || null, pkg: x.pkg, why: x.skip, at: new Date().toISOString() }].slice(-500); continue; }
    const r = await autoshipShip(env, x).catch((e) => ({ ...x, ok: false, said: String(e.message || e).slice(0, 200) }));
    if (r.ok) st.shipped = (st.shipped || 0) + 1;
    else st.failed = [...(st.failed || []), { po: x.po, tracking: x.tracking, status: r.status || null, said: (r.said || "").slice(0, 200), after: r.after || null }].slice(-300);
    st.log = [...(st.log || []), { po: x.po, tracking: x.tracking, ok: !!r.ok, at: new Date().toISOString() }].slice(-300);
  }
  const fresh = await autoshipState(env);
  await autoshipSave(env, { ...st, on: fresh.on });
}
async function autoshipRoute(env, url) {
  const t = (url.searchParams.get("t") || "").trim();
  const h = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (!t || !safeEqual(h, AUTOSHIP_HASH)) return new Response("Not found.", { status: 404 });
  deadline = Date.now() + 25_000;
  const api = url.searchParams.get("api") || "status";
  if (api === "status") {
    const st = await autoshipState(env);
    const q = (env.TOKEN_KV && (await env.TOKEN_KV.get(AUTOSHIP_QUEUE, "json"))) || [];
    const dropped = (env.TOKEN_KV && (await env.TOKEN_KV.get(AUTOSHIP_QUEUE + ":dropped", "json"))) || [];
    return Response.json({ ...st, queued: q.length, stoppedInCode: AUTOSHIP_STOPPED, dropped: dropped.length });
  }
  if (api === "on" || api === "off") { const st = await autoshipState(env); st.on = api === "on" && !AUTOSHIP_STOPPED; await autoshipSave(env, st); return Response.json({ ...st, stoppedInCode: AUTOSHIP_STOPPED }); }
  if (api === "preview" || api === "ship1") {
    const po = (url.searchParams.get("po") || "").trim();
    const date = (url.searchParams.get("date") || "").trim();
    if (!po || !isDay(date)) return Response.json({ error: "add &po=<Temu order>&date=YYYY-MM-DD" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    const pk = [];
    for (const b of day.batches || []) for (const l of b.lines || []) if (String(l.orderId || "").trim() === po) {
      const k = autoshipNorm(l.tracking) ? "t:" + autoshipNorm(l.tracking) : (() => { for (const c of b.lines) { const kk = "i:" + c.idx; if (autoshipLines(b, kk).includes(l)) return kk; } return "i:" + l.idx; })();
      if (!pk.some((p) => p.batchId === b.batchId && p.pkg === k)) pk.push({ batchId: b.batchId, pkg: k });
    }
    if (pk.length !== 1) return Response.json({ error: pk.length ? "this order has " + pk.length + " labels; ship1 only takes one" : "no label for this order on " + date }, { status: 400 });
    const [x] = await autoshipPlan(env, pk);
    if (api === "preview" || x.skip) return Response.json({ plan: x });
    const r = await autoshipShip(env, x);
    const st = await autoshipState(env);
    st.log = [...(st.log || []), { po: x.po, tracking: x.tracking, ok: !!r.ok, test: true, at: new Date().toISOString() }].slice(-300);
    if (r.ok) st.shipped = (st.shipped || 0) + 1;
    await autoshipSave(env, st);
    return Response.json({ result: r });
  }
  if (api === "reline") {
    // Writes only to the labels check store (never Sellercloud): applies the Nov 27 wrong-line rule to stored checks.
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const vals = Object.values(await labelsChecks(env, date));
    // Labels marked "can't confirm" are judged again from scratch (they were good before the line rules).
    const was = new Set(vals.filter((x) => x.kind === "unconfirmed").map((x) => x.id));
    const base = vals.filter((x) => x.good || was.has(x.id)).map((x) => (was.has(x.id) ? { ...x, good: true, kind: "good", reasons: [] } : { ...x }));
    const lr = {};
    const ch = new Set(labelsLineRules(base, vals, lr).map((x) => x.id));
    const hit = base.filter((x) => ch.has(x.id) || (was.has(x.id) && x.good));
    if (url.searchParams.get("go") === "1") await labelsSaveLinks(env, lr.links);
    for (const x of vals) {
      if (hit.some((h) => h.id === x.id)) continue;
      const rowSku = x.labelSku && x.labelSku !== "UNKNOWN" ? x.labelSku : "";
      if (!x.good || !rowSku || !x.items || x.items.length !== 1 || x.items[0].sku === rowSku) continue;
      const v = { ...x, good: false, kind: "wrong", reasons: [`wrong line: this line is ${rowSku} but Sellercloud has ${x.items[0].sku} for this order`] };
      hit.push(v);
    }
    if (url.searchParams.get("go") === "1" && hit.length) await labelsCall(env, "/checks-put", { date, items: hit });
    return Response.json({ wrote: url.searchParams.get("go") === "1", n: hit.length, links: lr.links, nowGood: hit.filter((x) => x.good).length, list: hit.map((x) => [x.po, x.labelSku || String(x.title || "").slice(0, 40), (x.items && x.items[0] ? x.items[0].sku + " x" + x.items[0].qty : "-"), x.kind]) });
  }
  if (api === "unlinked") {
    // Read only: the day's listing titles with no Sellercloud SKU (the Hub shows them red).
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    try { await labelsAddScSkus(env, day, date); } catch {}
    const m = new Map();
    for (const b of day.batches || []) for (const l of b.lines || []) if (!l.scSku) { const t = String(l.productName || l.sku || "").slice(0, 70); m.set(t, (m.get(t) || 0) + 1); }
    return Response.json({ titles: m.size, lines: [...m].sort((a, b) => b[1] - a[1]) });
  }
  if (api === "rows") {
    // Read only: stored checks grouped by the label's product; lists groups holding more than one Sellercloud product.
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const vals = Object.values(await labelsChecks(env, date));
    const g = new Map();
    for (const x of vals) {
      const k = (x.labelSku || "") + " | " + String(x.title || "").slice(0, 50);
      const e = g.get(k) || { n: 0, sc: {} };
      e.n++;
      const sk = !x.items || !x.items.length ? "(not in Sellercloud)" : x.items.map((i) => i.sku + " x" + i.qty).join(" + ");
      (e.sc[sk] = e.sc[sk] || []).push([x.po, x.good, x.kind]);
      g.set(k, e);
    }
    const q = (url.searchParams.get("q") || "").toLowerCase();
    if (q) return Response.json({ recs: vals.filter((x) => String(x.title || "").toLowerCase().includes(q) || String(x.labelSku || "").toLowerCase() === q).map((x) => [x.po, x.labelSku, x.good, x.kind, x.labelQty, (x.items || []).map((i) => i.sku + " x" + i.qty + " " + String(i.name || "").slice(0, 50)).join(" + ")]) });
    const out = [...g].filter(([, e]) => Object.keys(e.sc).length > 1).map(([k, e]) => ({ row: k, n: e.n, sc: Object.fromEntries(Object.entries(e.sc).map(([a, b]) => [a, b.length > 6 ? b.length : b])) }));
    return Response.json({ groups: g.size, mixedRows: out.length, rows: out });
  }
  if (api === "pdfraw" || api === "pdfscan") {
    // Read only. pdfraw: the batch PDF itself. pdfscan: a page that reads it with pdf.js and lists each page's text length.
    const batchId = (url.searchParams.get("batchId") || "").trim();
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(batchId)) return Response.json({ error: "add &batchId=" }, { status: 400 });
    if (api === "pdfraw") {
      const buf = await env.TOKEN_KV.get(labelFileKey(batchId), "arrayBuffer");
      if (!buf) return Response.json({ error: "no file" }, { status: 404 });
      return new Response(buf, { headers: { "content-type": "application/pdf", "cache-control": "no-store" } });
    }
    const raw = new URL(url); raw.searchParams.set("api", "pdfraw");
    const pages = JSON.stringify((url.searchParams.get("pages") || "").split(",").map(Number).filter((n) => n > 0));
    const mapUrl = (() => { if (url.searchParams.get("map") !== "1") return ""; const u = new URL(url); u.searchParams.set("api", "day"); u.searchParams.set("lines", "1"); u.searchParams.set("date", batchId.slice(0, 10)); return u.toString(); })();
    const html = `<!doctype html><meta charset="utf-8"><body><pre id="out">loading…</pre><div id="imgs"></div>
<script src="https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js"></script>
<script>
(async () => {
  const out = document.getElementById('out');
  try {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
    const bytes = await (await fetch(${JSON.stringify(raw.toString())})).arrayBuffer();
    const doc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
    const show = ${pages};
    const rows = [];
    let over = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      const pg = await doc.getPage(i);
      const tc = await pg.getTextContent();
      const t = tc.items.map((x) => x.str || '').join('').replace(/\\s+/g, '');
      if (t.length > 20) over++;
      if (show.includes(i) || (show.length === 0 && t.length > 20)) rows.push(i + ': ' + t.length + ' ' + t.slice(0, 160));
    }
    out.textContent = 'pages ' + doc.numPages + ', pages with text over 20: ' + over + '\\n' + rows.slice(0, 300).join('\\n');
    const mapUrl = ${JSON.stringify(mapUrl)};
    if (mapUrl) {
      const all = await (await fetch(mapUrl)).json();
      const norm = (x) => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const lines = all.filter((l) => l[0] === ${JSON.stringify(batchId.slice(-4))});
      const pk = new Map();
      for (const l of lines) { const k = 't:' + norm(l[2]); if (!pk.has(k)) pk.set(k, { key: k, page: l[4], po: l[3], sku: l[5] }); }
      const texts = [];
      for (let i = 1; i <= doc.numPages; i++) { const tc = await (await doc.getPage(i)).getTextContent(); texts.push(norm(tc.items.map((x) => x.str || '').join(''))); }
      const isLabel = (n) => n >= 1 && n <= doc.numPages && texts[n - 1].length <= 20;
      const used = new Set(); const bad = [];
      for (const p of pk.values()) { if (p.page != null && isLabel(p.page) && !used.has(p.page)) used.add(p.page); else bad.push(p.po + ' p' + p.page + ' len' + (texts[p.page - 1] || '').length + ' ' + p.sku); }
      out.textContent += '\\nMAP packages ' + pk.size + ' unmapped ' + bad.length + '\\n' + bad.slice(0, 100).join('\\n');
    }
    for (const n of show.slice(0, 3)) {
      const pg = await doc.getPage(n);
      const vp = pg.getViewport({ scale: 1 });
      const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height; c.style.border = '1px solid #999';
      await pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      document.getElementById('imgs').appendChild(c);
    }
  } catch (e) { out.textContent = 'error ' + e; }
})();
</script>`;
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (api === "hubday") {
    // Read only: runs what the Hub's /labels/day runs and reports time, size and errors.
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const t0 = Date.now(), out = { date, steps: [] };
    try {
      const day = await labelsCall(env, "/day", { date }); out.steps.push(["day", Date.now() - t0]);
      try { await labelsAddScSkus(env, day, date); } catch (e) { out.scSkuError = String(e?.message || e).slice(0, 300); }
      out.steps.push(["scSkus", Date.now() - t0]);
      try { day.checks = labelsSlimChecks(await labelsChecks(env, date)); } catch (e) { out.checksError = String(e?.message || e).slice(0, 300); }
      out.steps.push(["checks", Date.now() - t0]);
      labelsSlimDay(day);
      out.bytesBeforeFit = JSON.stringify(day).length;
      if (url.searchParams.get("fit") !== "0") out.fit = labelsFitDay(day, Number(url.searchParams.get("safe")) || LABELS_DAY_SAFE);
      out.bytes = JSON.stringify(day).length;
      out.mixedPkgs = labelsMixedKeys(day).size;
      out.parts = Object.fromEntries(Object.keys(day).map((k) => [k, JSON.stringify(day[k] ?? null).length]));
      out.lineBytes = (day.batches || [])[0] && (day.batches[0].lines || [])[0] ? JSON.stringify(day.batches[0].lines[0]) : null;
      if (day.checks) { const by = {}; for (const c of Object.values(day.checks)) { const h = String(c.at || "").slice(0, 15); by[h] = (by[h] || 0) + 1; } out.checksByTenMin = by; out.checkNameBytes = Object.values(day.checks).reduce((n, c) => n + String(c.title || "").length + (c.items || []).reduce((m, i) => m + String(i.name || "").length, 0), 0); }
      out.checkSample = day.checks ? JSON.stringify(Object.entries(day.checks)[0]) : null;
      out.lines = (day.batches || []).reduce((n, b) => n + (b.lines || []).length, 0);
      out.printed = (day.printed || []).length;
      out.perBatch = (day.batches || []).map((b) => ({ batchId: b.batchId, labels: b.labels, printed: (day.printed || []).filter((x) => x.batchId === b.batchId).length, lastPrint: (day.printed || []).filter((x) => x.batchId === b.batchId).map((x) => x.at).sort().pop() || null }));
      out.checks = day.checks ? Object.keys(day.checks).length : null;
      out.scSkuErrorInDay = day.scSkuError || null;
    } catch (e) { out.error = String(e?.message || e).slice(0, 300); }
    out.ms = Date.now() - t0;
    return Response.json(out);
  }
  if (api === "list") {
    // Read only: batches uploaded between &from= and &to= (YYYY-MM-DD), without lines.
    const from = (url.searchParams.get("from") || "").trim(), to = (url.searchParams.get("to") || "").trim();
    if (!isDay(from) || !isDay(to)) return Response.json({ error: "add &from=YYYY-MM-DD&to=YYYY-MM-DD" }, { status: 400 });
    const got = await labelsCall(env, "/list", { from, to });
    const arr = Array.isArray(got) ? got : (got.batches || got.items || []);
    return Response.json({ keys: Object.keys(got || {}), n: arr.length, batches: arr.map((b) => ({ batchId: b.batchId, date: b.date, carrier: b.carrier, labels: b.labels, uploadedAt: b.uploadedAt, fileSize: b.fileSize })) });
  }
  if (api === "day") {
    // Read only: the day's batches (no file bytes) and, with &po=a,b, the lines of those orders.
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    const pos = new Set((url.searchParams.get("po") || "").split(",").map((x) => x.trim()).filter(Boolean));
    const batches = (day.batches || []).map((b) => {
      const { lines, ...rest } = b;
      const meta = {};
      for (const [k, v] of Object.entries(rest)) meta[k] = typeof v === "string" && v.length > 200 ? v.slice(0, 60) + "…(" + v.length + ")" : v;
      const ls = lines || [];
      return { ...meta, lineCount: ls.length, withPage: ls.filter((l) => l.page != null).length, maxPage: ls.reduce((m, l) => Math.max(m, Number(l.page) || 0), 0), sample: ls.slice(0, 2), hits: pos.size ? ls.filter((l) => pos.has(String(l.orderId || ""))) : undefined };
    });
    if (url.searchParams.get("lines") === "1") return Response.json((day.batches || []).flatMap((b) => (b.lines || []).map((l) => [b.batchId.slice(-4), l.idx, l.tracking || "", l.orderId || "", l.page ?? null, String(l.sku || "").slice(0, 24), l.qty, l.cost ?? null])));
    return Response.json({ date, keys: Object.keys(day), printedN: (day.printed || []).length, batches });
  }
  if (api === "printed" || api === "unprint") {
    // printed: read only, the day's printed marks made since &since= (ISO), with each package's lines and check.
    // unprint (&go=1 to write): removes those marks (only in the labels store), &only=mixed keeps it to mixed packages.
    const date = (url.searchParams.get("date") || "").trim();
    const since = (url.searchParams.get("since") || "").trim();
    if (!isDay(date) || !since) return Response.json({ error: "add &date=YYYY-MM-DD&since=ISO" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    const checks = await labelsChecks(env, date);
    const rows = [];
    for (const pr of day.printed || []) {
      if (String(pr.at || "") < since) continue;
      const b = (day.batches || []).find((x) => x.batchId === pr.batchId);
      const c = checks[pr.batchId + "|" + pr.pkg] || null;
      const tr = pr.pkg.startsWith("t:") ? pr.pkg.slice(2) : null;
      const idx = pr.pkg.startsWith("i:") ? Number(pr.pkg.slice(2)) : null;
      const ls = (b?.lines || []).filter((l) => (tr ? String(l.tracking || "").trim().toUpperCase().replace(/\s+/g, "") === tr.toUpperCase().replace(/\s+/g, "") || String(l.tracking || "").trim() === tr : l.idx === idx));
      const skus = new Set(ls.map((l) => l.scSku || l.sku));
      rows.push({ batchId: pr.batchId, pkg: pr.pkg, at: pr.at, by: pr.by, times: pr.times, lines: ls.length, skus: skus.size, mixed: skus.size > 1 || c?.kind === "mixed", kind: c?.kind || null, po: c?.po || ls[0]?.orderId || "" });
    }
    const only = url.searchParams.get("only");
    const pick = rows.filter((r) => only !== "mixed" || r.mixed);
    if (api === "unprint" && url.searchParams.get("go") === "1" && pick.length) await labelsCall(env, "/unprinted", { items: pick.map((r) => ({ batchId: r.batchId, pkg: r.pkg })) });
    return Response.json({ wrote: api === "unprint" && url.searchParams.get("go") === "1", n: pick.length, mixed: rows.filter((r) => r.mixed).length, rows: pick.slice(0, 400) });
  }
  if (api === "stats") {
    // Read only: the Ship > Labels per-product table, grouped by Sellercloud SKU (&raw=1: by the label file's title, as before).
    const from = (url.searchParams.get("from") || "2000-01-01").trim(), to = (url.searchParams.get("to") || "2099-12-31").trim();
    const raw = url.searchParams.get("raw") === "1";
    const r = await labelsCall(env, "/stats", { from, to, groupBy: "month", ...(raw ? {} : { skuMap: await labelsTitleMap(env) }) });
    const ps = r.products || [];
    const top = Number(url.searchParams.get("top") || 40);
    return Response.json({ from, to, raw, totals: r.totals, products: ps.length, sumUnits: ps.reduce((a, p) => a + p.units, 0),
      sumLabels: ps.reduce((a, p) => a + p.labels, 0), sumSpend: Math.round(ps.reduce((a, p) => a + p.spend, 0) * 100) / 100,
      rows: ps.slice(0, top).map((p) => [p.sku, p.units, p.labels, p.spend, String(p.productName).slice(0, 60)]),
      tail: ps.slice(top).map((p) => [p.sku, p.units, String(p.productName).slice(0, 50)]) });
  }
  if (api === "resolve") {
    // Read only in Sellercloud (Dec 9): how many of the day's label lines have their exact product from their own order,
    // reading up to &ms= (default 20000) of orders not read yet. &q= lists matching packages with their Temu SKU IDs.
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    const st = await labelsResolveDay(env, day, date, Math.min(22000, Number(url.searchParams.get("ms") || 20000)));
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const printed = new Set((day.printed || []).map((x) => x.batchId + "|" + x.pkg));
    const rows = [], pend = [];
    for (const b of day.batches || []) for (const [k, ls] of labelsPackages(b)) {
      const id = b.batchId + "|" + k;
      if (ls.some((l) => l.pend)) pend.push([id, ls[0]?.orderId || "", ls.map((l) => l.pend).filter(Boolean)[0], String(ls[0]?.productName || ls[0]?.sku || "").slice(0, 50)]);
      if (q && ls.some((l) => String(l.productName + " " + l.sku + " " + l.scSku).toLowerCase().includes(q)))
        rows.push([id, ls[0]?.page ?? null, ls[0]?.orderId || "", ls.map((l) => [l.temuSku || "", l.scSku || "", l.qty, l.skuBy || l.pend]), printed.has(id)]);
    }
    return Response.json({ date, ...st, pendPkgs: pend.length, pend: pend.slice(0, 60), n: rows.length, rows: rows.slice(0, 300) });
  }
  if (api === "hubgroups") {
    // Read only (Dec 9): the day exactly as the Hub gets it (/labels/day: orders, checks, slim), grouped exactly as the
    // Hub's Today's products rows (product key) and print groups (qty) do. Reports any print group whose labels are of
    // more than one Temu SKU ID, and the rows that wait for their exact product. Reads orders up to &ms= (default 0).
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    const st = await labelsResolveDay(env, day, date, Math.min(22000, Number(url.searchParams.get("ms") || 0)));
    const checks = labelsSlimChecks(await labelsChecks(env, date));
    labelsSlimDay(day);
    const printed = new Set((day.printed || []).map((x) => x.batchId + "|" + x.pkg));
    const rows = new Map();
    let pkgs = 0, mixedPkgs = 0, asidePkgs = 0;
    for (const b of day.batches || []) for (const [k, ls] of labelsPackages(b)) {
      pkgs++;
      const id = b.batchId + "|" + k, c = checks[id];
      const fixed = c && c.fixed === true && c.good === false, aside = !fixed && c && c.aside === true && c.good === false;
      const one = fixed && c.kind === "wrong" && (c.items || []).length === 1 ? c.items[0] : null;
      const keys = new Set(ls.map((l) => labelsSkuKey(l.scSku || l.sku)));
      const mixed = one ? false : (fixed && c.kind === "mixed") || keys.size > 1;
      if (mixed) { mixedPkgs++; continue; }
      if (aside) { asidePkgs++; continue; }
      const sku = one ? one.sku : (ls[0].scSku || ls[0].sku);
      const qty = one ? one.qty : ls.reduce((a, l) => a + (Number(l.qty) || 0), 0);
      const rk = labelsSkuKey(sku);
      const r = rows.get(rk) || { sku, name: String(ls[0].productName || "").slice(0, 90), groups: new Map() };
      const g = r.groups.get(qty) || { labels: 0, printed: 0, temu: new Set(), pend: 0, pos: [] };
      g.labels++; if (printed.has(id)) g.printed++;
      for (const l of ls) { if (l.temuSku) g.temu.add(l.temuSku); if (l.pend) g.pend++; }
      if (g.pos.length < 2) g.pos.push(ls[0].orderId || "");
      r.groups.set(qty, g); rows.set(rk, r);
    }
    const all = [];
    for (const r of rows.values()) for (const [qty, g] of r.groups) all.push({ sku: r.sku, name: r.name, qty, labels: g.labels, printed: g.printed, temuSkus: [...g.temu], pend: g.pend, pos: g.pos });
    const multi = all.filter((g) => g.temuSkus.length > 1);
    const wait = all.filter((g) => /^WAIT /.test(g.sku));
    const notLinked = all.filter((g) => /^TEMU ID /.test(g.sku));
    const noTemu = all.filter((g) => !g.temuSkus.length && !/^WAIT /.test(g.sku));
    return Response.json({ date, resolve: st, pkgs, mixedPkgs, asidePkgs, rows: rows.size, groups: all.length,
      groupsWithMoreThanOneTemuSku: multi.length, multi: multi.slice(0, 40), waitRows: wait.map((g) => ({ name: g.name, qty: g.qty, labels: g.labels, pend: g.pend, pos: g.pos })),
      notLinkedRows: notLinked.map((g) => ({ sku: g.sku, qty: g.qty, labels: g.labels })), noTemuSkuGroups: noTemu.length,
      noTemuSample: noTemu.slice(0, 15).map((g) => ({ sku: g.sku, qty: g.qty, labels: g.labels, pend: g.pend })),
      sample: all.filter((g) => /butterbeer/i.test(g.name) || /butterbeer/i.test(g.sku)) });
  }
  if (api === "variantmix") {
    // Read only (Dec 9): label files where packages of one listing title (and one label qty) were in one print group
    // although their orders hold different products (Temu SKU IDs), as the Hub grouped them before Dec 9. Per date:
    // each such group with its products, labels and how many were printed. Reads orders not read yet (up to &ms=).
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    const st = await labelsResolveDay(env, day, date, Math.min(22000, Number(url.searchParams.get("ms") || 0)));
    const checks = await labelsChecks(env, date);
    const printed = new Map((day.printed || []).map((x) => [x.batchId + "|" + x.pkg, x.at]));
    const groups = new Map();
    for (const b of day.batches || []) for (const [k, ls] of labelsPackages(b)) {
      const id = b.batchId + "|" + k, c = checks[id];
      if (c && (c.aside || c.fixed)) continue; // printed from Needs fixing or its own fixed line, not the title's row
      const titles = new Set(ls.map((l) => labelsTitle(l.sku)));
      if (titles.size !== 1) continue; // mixed package (several titles): printed with its slip
      const qty = ls.reduce((a, l) => a + (Number(l.qty) || 0), 0);
      const gk = [...titles][0] + "|" + qty;
      const g = groups.get(gk) || { title: String(ls[0]?.productName || ls[0]?.sku || "").slice(0, 80), qty, batches: new Set(), by: new Map() };
      g.batches.add(b.carrier || b.batchId);
      // The product: each line's own order, else the order's one product as Check read it, else unknown (?why).
      const ci = c && Array.isArray(c.items) && c.items.length === 1 ? c.items[0].sku : "";
      const key = !ls.some((l) => l.pend) ? [...new Set(ls.map((l) => l.scSku || "temu " + l.temuSku))].join(" + ") : ci ? ci : "?" + ls.find((l) => l.pend).pend;
      const v = g.by.get(key) || { labels: 0, printed: 0, firstPrinted: null, pos: [] };
      v.labels++; if (printed.has(id)) { v.printed++; const at = printed.get(id); if (!v.firstPrinted || at < v.firstPrinted) v.firstPrinted = at; }
      if (v.pos.length < 4) v.pos.push(ls[0]?.orderId || "");
      g.by.set(key, v); groups.set(gk, g);
    }
    const mixed = [...groups.values()].filter((g) => [...g.by.keys()].filter((x) => !x.startsWith("?")).length > 1)
      .map((g) => ({ title: g.title, qty: g.qty, files: [...g.batches], products: [...g.by].map(([k, v]) => ({ product: k, ...v })) }));
    return Response.json({ date, resolve: st, groups: groups.size, mixedGroups: mixed.length, mixed });
  }
  if (api === "pkgs") {
    // Read only: the day's packages (built as the Hub builds them) whose line names, SKUs or check items have &q=,
    // with printed marks and checks. &left=1 keeps only unprinted ones.
    const date = (url.searchParams.get("date") || "").trim();
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    if (!isDay(date) || !q) return Response.json({ error: "add &date=YYYY-MM-DD&q=" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    try { await labelsAddScSkus(env, day, date); } catch {}
    const checks = await labelsChecks(env, date);
    const printed = new Map((day.printed || []).map((x) => [x.batchId + "|" + x.pkg, x]));
    const rows = [];
    for (const b of day.batches || []) {
      const lines = (b.lines || []).map((l, i) => ({ ...l, idx: typeof l?.idx === "number" ? l.idx : i })).sort((a, c) => a.idx - c.idx);
      const byKey = new Map(); let cur = null, curT = false;
      for (const l of lines) {
        const t = String(l.tracking || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        let k;
        if (t) { k = `t:${t}`; curT = true; } else if (!cur || curT || (Number(l.cost) || 0) > 0) { k = `i:${l.idx}`; curT = false; } else k = cur;
        cur = k; if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(l);
      }
      for (const [k, ls] of byKey) {
        const id = b.batchId + "|" + k, c = checks[id] || null;
        const hay = [...ls.map((l) => `${l.productName} ${l.sku} ${l.scSku}`), ...((c && c.items) || []).map((i) => `${i.sku} ${i.name}`)].join(" ").toLowerCase();
        if (!hay.includes(q)) continue;
        const pr = printed.get(id);
        if (url.searchParams.get("left") === "1" && pr) continue;
        rows.push({ id, page: ls.find((l) => l.page)?.page ?? null, po: ls.find((l) => l.orderId)?.orderId || "", lines: ls.map((l) => [String(l.scSku || l.sku).slice(0, 40), l.qty]), printed: pr ? pr.at : null,
          check: c ? { kind: c.kind, good: c.good, fixed: !!c.fixed, aside: !!c.aside, listed: !!c.listed, shipped: !!c.shipped, at: c.at, items: (c.items || []).map((i) => i.sku + " x" + i.qty).join(" + "), reasons: c.reasons } : null });
      }
    }
    return Response.json({ date, n: rows.length, left: rows.filter((r) => !r.printed).length, rows: rows.filter((r) => !r.printed || r.check?.fixed || url.searchParams.get("all") === "1").slice(0, 300) });
  }
  if (api === "holdaudit") {
    // Read only (Dec 1): every stored mixed check of the day, its hold as stored and as the title-pairing check gives it now.
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    try { await labelsAddScSkus(env, day, date); } catch {}
    const checks = await labelsChecks(env, date);
    const rows = [];
    let held = 0, heldNow = 0, cleared = 0, added = 0;
    for (const b of day.batches || []) {
      for (const [k, ls] of labelsPackages(b)) {
        const c = checks[b.batchId + "|" + k];
        if (!c || !(c.items || []).length) continue;
        if (!((c.items || []).length > 1 || ls.length > 1 || (c.pos || []).length > 1)) continue;
        const temu = labelsTemuLines(ls);
        const items = (c.items || []).map((i) => ({ sku: i.sku, name: i.name, qty: Number(i.qty) || 0 }));
        const was = c.hold || [], now = labelsSlipHold(temu, items);
        if (was.length) held++;
        if (now.length) heldNow++;
        if (was.length && !now.length) cleared++;
        if (!was.length && now.length) added++;
        if (was.length || now.length) rows.push({ po: c.po, printed: !!c.printed, was, now, temu: temu.map((t) => [t.qty, t.sku || "-", t.name.slice(0, 70)]), sc: items.map((i) => [i.qty, i.sku, String(i.name || "").slice(0, 70)]) });
      }
    }
    return Response.json({ date, held, heldNow, cleared, added, rows });
  }
  if (api === "slipproof") {
    // Read only (Dec 1, Shragy: "how could it be that it didn't catch the real issues"): for &pos= (comma list), each
    // package's Temu lines, the slip lines now and their hold, and the slip as it was built before the Dec 1 fix (every
    // UNKNOWN product merged into one line) with the hold the new check gives it.
    const date = (url.searchParams.get("date") || "").trim();
    const want = (url.searchParams.get("pos") || "").split(",").map((x) => x.trim().replace(/^PO-211-/, "")).filter(Boolean);
    if (!isDay(date) || !want.length) return Response.json({ error: "add &date=YYYY-MM-DD&pos=" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    const checks = await labelsChecks(env, date);
    const rows = [];
    for (const b of day.batches || []) {
      for (const [k, ls] of labelsPackages(b)) {
        const c = checks[b.batchId + "|" + k];
        const pos = [...new Set([c?.po, ...(c?.pos || []), ...ls.map((l) => l.orderId)].filter(Boolean).map(String))];
        const hit = want.find((w) => pos.some((p) => p.endsWith(w)));
        if (!hit) continue;
        const temu = labelsTemuLines(ls);
        const now = (c?.items || []).map((i) => ({ sku: i.sku, name: i.name, qty: Number(i.qty) || 0 }));
        const om = new Map();
        for (const i of now) { const p = om.get(i.sku); if (p) p.qty += i.qty; else om.set(i.sku, { ...i }); }
        const before = [...om.values()];
        rows.push({ po: hit, id: b.batchId + "|" + k, temu: temu.map((t) => [t.qty, t.sku || "-", t.name.slice(0, 60)]),
          now: now.map((i) => [i.qty, i.sku, String(i.name || "").slice(0, 60)]), holdNow: c?.hold || [], holdNowRecalc: labelsSlipHold(temu, now),
          before: before.map((i) => [i.qty, i.sku, String(i.name || "").slice(0, 60)]), holdBefore: labelsSlipHold(temu, before), beforeLines: before.length, oldLayoutCut: before.length >= 4 });
      }
    }
    return Response.json({ date, asked: want.length, found: rows.length, rows });
  }
  if (api === "slipaudit") {
    // Read only: the day's packages whose stored check has 2+ products or several orders, compared with Sellercloud
    // now: merged (stored slip has fewer lines than Sellercloud), long (4+ lines), with printed marks.
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const day = await labelsCall(env, "/day", { date });
    const checks = await labelsChecks(env, date);
    const printed = new Map((day.printed || []).map((x) => [x.batchId + "|" + x.pkg, x.at]));
    const multi = Object.values(checks).filter((c) => c && ((c.items || []).length > 1 || (c.pos || []).length > 1 || /UNKNOWN/i.test((c.items || []).map((i) => i.sku).join(" "))));
    const pos = [...new Set(multi.flatMap((c) => (c.pos && c.pos.length ? c.pos : [c.po])).filter(Boolean))];
    const sc = new Map();
    for (let i = 0; i < pos.length; i += 25) {
      const data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderSourceOrderIDList: pos.slice(i, i + 25) });
      for (const o of data.Items || []) sc.set(String(o.OrderSourceOrderID || "").trim(), o);
    }
    const rows = multi.map((c) => {
      const ps = c.pos && c.pos.length ? c.pos : [c.po];
      const now = []; for (const p of ps) { const o = sc.get(p); if (o) now.push(...labelsOrderItems(o)); }
      const stored = c.items || [];
      return { id: c.id, po: ps.join(","), printed: printed.get(c.id) || null, kind: c.kind, aside: !!c.aside, listed: !!c.listed,
        storedN: stored.length, nowN: now.length, merged: now.length > stored.length, long: Math.max(now.length, stored.length) >= 4,
        unknown: now.filter((i) => !lRealSku(i.sku)).length,
        stored: stored.map((i) => i.sku + " x" + i.qty).join(" + "), now: now.map((i) => (lRealSku(i.sku) ? i.sku : "UNKNOWN:" + String(i.name).slice(0, 40)) + " x" + i.qty).join(" + ") };
    });
    const pick = rows.filter((r) => r.merged || r.long || url.searchParams.get("all") === "1");
    return Response.json({ date, multi: rows.length, merged: rows.filter((r) => r.merged).length, long: rows.filter((r) => r.long).length, printedBad: pick.filter((r) => r.printed).length, rows: pick.slice(0, 300) });
  }
  if (api === "product") {
    // Read only: Sellercloud catalog products whose SKU or name has &q= (up to 50), with their short fields.
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) return Response.json({ error: "add &q=" }, { status: 400 });
    const data = await scGet(env, "/catalog", { Keyword: q, pageNumber: 1, pageSize: 50 });
    const items = (data?.Items || []).map((x) => Object.fromEntries(Object.entries(x).filter(([k, v]) => v !== null && v !== "" && v !== 0 && v !== false && (typeof v !== "object" || (Array.isArray(v) && v.length)) && String(JSON.stringify(v)).length < 300 && /id$|sku|name|title|kit|qty|quantity|pack|upc|weight|size|desc|alias|child|parent|component/i.test(k))));
    return Response.json({ n: items.length, items });
  }
  if (api === "scitems") {
    // Read only: every field Sellercloud gives on the items of some Temu orders (&pos=PO-1,PO-2, up to 10).
    const pos = (url.searchParams.get("pos") || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 10);
    const data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 10, orderSourceOrderIDList: pos });
    return Response.json({ orders: (data.Items || []).map((o) => ({ po: o.OrderSourceOrderID, id: o.ID, items: (o.Items || o.OrderItems || []).map((i) => Object.fromEntries(Object.entries(i).filter(([, v]) => v !== null && v !== "" && v !== false && !(Array.isArray(v) && !v.length)))) })) });
  }
  if (api === "lookup") {
    // Read only: what Sellercloud holds now for some Temu orders (&pos=PO-1,PO-2, up to 25).
    const pos = (url.searchParams.get("pos") || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 25);
    const data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderSourceOrderIDList: pos });
    const found = new Map((data.Items || []).map((o) => [String(o.OrderSourceOrderID || "").trim(), o]));
    return Response.json({ orders: pos.map((po) => { const o = found.get(po); return o ? [po, o.ID, o.ShippingStatus, (o.Items || o.OrderItems || []).map((i) => String(i.ProductID || i.SKU) + " x" + (i.Qty ?? i.Quantity)).join(" + ")] : [po, null]; }) });
  }
  if (api === "notgood") {
    // Read only: each of the day's labels whose check is not good (&kind= to keep one kind), with what the label
    // says, what Sellercloud has, and whether it was printed.
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const kind = (url.searchParams.get("kind") || "").trim();
    const day = await labelsCall(env, "/day", { date });
    const checks = await labelsChecks(env, date);
    const printed = new Map((day.printed || []).map((pr) => [pr.batchId + "|" + pr.pkg, pr]));
    const lineOf = new Map();
    for (const b of day.batches || []) for (const [pkg, lines] of labelsPackages(b)) lineOf.set(b.batchId + "|" + pkg, lines);
    const rows = Object.values(checks).filter((c) => !c.good && (!kind || c.kind === kind)).map((c) => {
      const pr = printed.get(c.id);
      return { id: c.id, po: c.po, kind: c.kind, reasons: c.reasons, shipped: !!c.shipped, aside: !!c.aside, fixed: !!c.fixed, fixedAt: c.fixedAt || null, asideAt: c.asideAt || null, checkedAt: c.at || null, hold: c.hold || null,
        label: (lineOf.get(c.id) || []).map((l) => [String(l.productName || l.sku || "").slice(0, 90), l.scSku || "", l.qty]),
        sc: (c.items || []).map((i) => i.sku + " x" + i.qty), printed: pr ? [pr.at, pr.by, pr.times] : null };
    });
    return Response.json({ n: rows.length, rows });
  }
  if (api === "checkslice") {
    // Read only in Sellercloud (writes stored checks, as the Hub's Check all does): checks the day's packages
    // from position "from", "size" of them, the same way one Hub Check all call does, to test it reaches them all.
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const from = Math.max(0, Number(url.searchParams.get("from")) || 0);
    const size = Math.min(600, Math.max(1, Number(url.searchParams.get("size")) || 200));
    const day = await labelsCall(env, "/day", { date });
    const ids = [];
    for (const b of day.batches || []) for (const [pkg] of labelsPackages(b)) ids.push({ batchId: b.batchId, pkg });
    const want = ids.slice(from, from + size);
    if (!want.length) return Response.json({ total: ids.length, from, asked: 0 });
    deadline = Date.now() + 25_000;
    const t0 = Date.now();
    const r = await labelsCheckRun(env, date, { want });
    const got = new Set(r.results.map((x) => x.id));
    const missing = want.map((x) => x.batchId + "|" + x.pkg).filter((id) => !got.has(id) && !r.unchecked.includes(id));
    return Response.json({ total: ids.length, from, asked: want.length, checked: r.results.length, good: r.results.filter((x) => x.good).length,
      unchecked: r.unchecked.length, missing: missing.length, missingIds: missing.slice(0, 20), partial: r.partial, ms: Date.now() - t0 });
  }
  if (api === "check") {
    // Read only: run the labels check for a day (optionally one batch, optionally only labels not checked yet).
    const date = (url.searchParams.get("date") || "").trim();
    if (!isDay(date)) return Response.json({ error: "add &date=YYYY-MM-DD" }, { status: 400 });
    const r = url.searchParams.get("dry") === "1" ? { results: [], partial: false, unchecked: [] } : await labelsCheckRun(env, date, { batchId: url.searchParams.get("batch") || "", onlyNew: url.searchParams.get("new") === "1", multi: url.searchParams.get("multi") === "1", title: (url.searchParams.get("title") || "").trim().slice(0, 80) });
    const stored = await labelsChecks(env, date);
    const vals = Object.values(stored);
    const count = (f) => vals.filter(f).length;
    const ranGood = r.results.filter((x) => x.good);
    return Response.json({ ran: r.results.length, ranGood: ranGood.length, ranShipped: r.results.filter((x) => x.shipped).length, partial: r.partial, unchecked: r.unchecked.length,
      ranBad: url.searchParams.get("title") ? r.results.filter((x) => !x.good).map((x) => [x.po, x.kind, x.reasons.join(" / ").slice(0, 160)]) : undefined,
      stored: { total: vals.length, good: count((x) => x.good), notGood: count((x) => !x.good), wrong: count((x) => x.kind === "wrong"), mixed: count((x) => x.kind === "mixed"), other: count((x) => x.kind === "other"), shipped: count((x) => x.shipped) },
      held: vals.filter((x) => x.hold && x.hold.length).length,
      heldList: url.searchParams.get("held") === "1" ? vals.filter((x) => x.hold && x.hold.length).map((x) => [x.po, x.kind, x.hold.join(" / ").slice(0, 200)]) : undefined,
      notInSc: url.searchParams.get("list") === "1" ? vals.filter((x) => x.notInSc).map((x) => [x.id, x.po, x.good, x.kind, String(x.title || "").slice(0, 60), x.labelQty]) : undefined,
      bad: url.searchParams.get("list") === "1" ? vals.filter((x) => !x.good).map((x) => [x.id, x.po, x.kind, x.reasons.join(" / ").slice(0, 160), x.items.map((i) => i.sku + " x" + i.qty).join(" + ")]) : undefined });
  }
  return Response.json({ error: "api must be status, preview, ship1, check, on or off" }, { status: 400 });
}

// ── Temu backlog: mark old unshipped Temu orders shipped in Sellercloud (Nov 25, Shragy's ask) ──
// Sellercloud isn't linked back to Temu, so this only changes Sellercloud's own record. Carrier Other, method Freight,
// no tracking (none is held for these orders). Only orders that are ALL of: company Temu (372), Unshipped, Processing,
// and ordered before the cutoff day (New York time). One REST call per order (PUT Orders/ShippingStatus/SinglePackage);
// Sellercloud has no bulk ship call. Runs on the 2-minute timer while switched on (KV temuship:state), a few hundred
// orders a tick so the Hub and the sync keep room under Sellercloud's 10,800 calls an hour.
// Control: GET /temu-backlog?t=<token>&api=status|keys|dry|ship|start|stop (token: only its SHA-256 is here).
// mark-shipped helper is shared: scMarkShipped(env, orderId, { carrier, service, tracking, shipDate }).
const TEMUSHIP_HASH = "b347c84d14d86fea749ba28fb67a0b6743b5b76238da1cbb21ce5de11a49bd4b";
const TEMUSHIP_STATE = "temuship:state";
const TEMUSHIP_COMPANY = 372;
const TEMUSHIP_TICK_MAX = 180;
async function scMarkShipped(env, orderId, o = {}) {
  const base = await getBase(env);
  const path = "/Orders/ShippingStatus/SinglePackage";
  const body = {
    OrderID: Number(orderId),
    ShipDate: o.shipDate || new Date(Date.now() - 60_000).toISOString(),
    ShippingCarrier: o.carrier || "Other", CarrierName: o.carrier || "Other",
    ShippingService: o.service || "Freight", ShippingMethod: o.service || "Freight",
    TrackingNumber: o.tracking || "",
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    await waitIfBusy();
    const token = await getToken(env, base);
    subrequests++; scCalls++;
    const r = await fetch(base + path, {
      method: "PUT",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (r.status === 401 && attempt === 0) { await dropToken(env); continue; }
    const text = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    if (r.status === 409 || r.status === 429) {
      noteRefusal(path, r.status, text, r);
      const ms = busyWait(r, attempt, text); noteBusy(ms);
      if (Date.now() + ms < deadline) { await sleep(ms); continue; }
      return { ok: false, status: r.status, said: text, busy: true };
    }
    return { ok: r.ok, status: r.status, said: text };
  }
  return { ok: false, status: 409, said: "too many requests", busy: true };
}
// Sellercloud's REST times come without an offset and are already New York time (checked Nov 25 against the web
// grid, which shows the same clock time with -04:00/-05:00), so the day is the first 10 characters.
const temuNyDay = (t) => { const s = String(t || ""); if (!/(Z|[+-]\d\d:?\d\d)$/.test(s)) return s.slice(0, 10); try { return new Date(s).toLocaleDateString("en-CA", { timeZone: "America/New_York" }); } catch { return ""; } };
const temuUnshipped = (v) => v === 1 || /^unshipped$/i.test(String(v));
const temuProcessing = (v) => v === 2 || /^(processing|inprocess)$/i.test(String(v));
function temuEligible(o, cutoff) {
  return Number(o.CompanyID) === TEMUSHIP_COMPANY && temuUnshipped(o.ShippingStatus) && temuProcessing(o.StatusCode)
    && /^PO-211-/.test(String(o.OrderSourceOrderID || "")) && temuNyDay(o.TimeOfOrder || o.CreatedOn) < cutoff;
}
// One page of unshipped Temu orders created before the cutoff (midnight New York of the cutoff day, +1 day slack;
// the TimeOfOrder check above decides).
let temuExtra = {};
// The exact list Shragy approved: Sellercloud's own "TEMU Shipping" view (Company Temu, Unshipped, Processing,
// Fully Picked), read through the web app's grid call with the worker's own login (delta token, as the Kit tab does),
// oldest first. The REST order list can't filter on Fully Picked, so it isn't used to pick orders.
const TEMUSHIP_FILTERS = [
  { FilterSelectedValues: [String(TEMUSHIP_COMPANY)], HasValue: true, FilterId: "lstCompanies", FilterPropertyName: "CompanyID", IsDefaultFilter: true, DependencyFilterIDs: [] },
  { FilterSelectedValues: ["1"], HasValue: true, FilterId: "ddlShipStatus", FilterPropertyName: "ShippingStatus", IsDefaultFilter: true, DependencyFilterIDs: [] },
  { FilterSelectedValues: ["2"], HasValue: true, FilterId: "ddlOrderStatus", FilterPropertyName: "OrderStatus", IsDefaultFilter: true, DependencyFilterIDs: [] },
  { FilterSelectedValues: ["2"], HasValue: true, FilterId: "lstPicked", FilterPropertyName: "Picked", IsDefaultFilter: false, DependencyFilterIDs: [] },
];
// Shragy's yes (Nov 26): the unshipped Temu orders outside the view that are Processing but not fully picked.
// Company and Unshipped filters only (temuEligible checks Processing); temuWant keeps only
// not picked (0) and partly picked (1), so the fully picked ones outside the view stay open.
const TEMUSHIP_OUTSIDE_FILTERS = TEMUSHIP_FILTERS.slice(0, 2); // with the Processing filter but no Picked one the grid returned only recent orders
function temuFilters(st) { return st && st.scope === "outside" ? TEMUSHIP_OUTSIDE_FILTERS : TEMUSHIP_FILTERS; }
function temuWant(o, st) { return temuEligible(o, st.cutoff) && (st.scope !== "outside" || [0, 1].includes(Number(o.Picked))); }
async function temuListPage(env, cutoff, page, pageSize = 50, desc = false, filters = TEMUSHIP_FILTERS) {
  const url = (await deltaBase(env)) + "/api/Manage/ManageEntity/GetGridData";
  const body = { GlobalSearchKeyWord: null, IncludeTotals: true, Key: null, Kind: 1, PageNumber: page, ResultsPerPage: pageSize,
    SelectedFilters: filters, SortColumn: "ID", SortDirection: !desc, ExcludeGridData: false, ...temuExtra };
  for (let attempt = 0; attempt < 5; attempt++) {
    await waitIfBusy();
    const token = await deltaGetToken(env);
    subrequests++; scCalls++;
    const r = await fetch(url, { method: "POST", redirect: "manual",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
      body: JSON.stringify(body) });
    if (r.status === 401 && attempt === 0) { deltaToken = null; await sharedDel(env, DELTA_TOKEN_KEY); continue; }
    const text = await r.text();
    if (r.status === 409 || r.status === 429) { const ms = busyWait(r, attempt, text); noteBusy(ms); if (Date.now() + ms < deadline) { await sleep(ms); continue; } }
    let j = null; try { j = JSON.parse(text); } catch {}
    if (!r.ok || !j) throw new HttpError(502, `Sellercloud's order grid failed (${r.status}). ${text.replace(/\s+/g, " ").slice(0, 200)}`);
    const d = j.Data || j.data || {};
    const items = (d.Grid || []).map((o) => ({ ...o, ID: o.ID ?? o.OrderID ?? o.Id }));
    const total = d.TotalResults ?? d.Total ?? d.TotalCount ?? d.Totals?.TotalResults ?? null;
    return { total, items, dataKeys: Object.keys(d) };
  }
  throw new HttpError(503, "Sellercloud's order grid is busy.");
}
async function temuFresh(env, poIds) {
  const data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderSourceOrderIDList: poIds });
  const m = {}; for (const o of data.Items || []) m[o.ID] = o; return m;
}
// Ships up to max eligible orders now; checks each one's status again right after.
// Temu order IDs that have a label (with tracking) in the LABELS store in the last 30 days, New York days.
// The backlog run leaves those open, so the label flow can mark them shipped with their real tracking.
async function temuLabelPos(env) {
  const ck = "temuship:labelpos";
  const hit = env.TOKEN_KV ? await env.TOKEN_KV.get(ck, "json").catch(() => null) : null;
  if (hit && Date.now() - hit.at < 10 * 60_000) return new Set(hit.pos);
  const pos = new Set();
  for (let d = 0; d < 30; d++) {
    const date = new Date(Date.now() - d * 86400_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const day = await labelsCall(env, "/day", { date }); // throws if the store is missing: then nothing ships
    for (const b of day.batches || []) for (const l of b.lines || []) { const po = String(l.orderId || "").trim(); if (po) pos.add(po); }
  }
  if (env.TOKEN_KV) await env.TOKEN_KV.put(ck, JSON.stringify({ at: Date.now(), pos: [...pos] }), { expirationTtl: 3600 }).catch(() => {});
  return pos;
}
// Temu order -> its label's tracking, from the same 30 days of label files. Only an order with exactly one
// tracking number across its labels gets one; anything else is left alone ("bad").
async function temuLabelMap(env) {
  const ck = "temuship:labelmap:v2";
  const hit = env.TOKEN_KV ? await env.TOKEN_KV.get(ck, "json").catch(() => null) : null;
  if (hit && Date.now() - hit.at < 10 * 60_000) return new Map(Object.entries(hit.map));
  const acc = new Map();
  for (let d = 0; d < 30; d++) {
    const date = new Date(Date.now() - d * 86400_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const day = await labelsCall(env, "/day", { date });
    for (const b of day.batches || []) for (const l of b.lines || []) {
      const po = String(l.orderId || "").trim(); if (!po) continue;
      const a = acc.get(po) || { tr: new Set(), carrier: "", service: "" };
      const t = String(l.tracking || "").trim();
      if (t) { a.tr.add(t); a.carrier = a.carrier || autoshipCarrier(l.carrier || b.carrier); a.service = a.service || String(l.service || "").slice(0, 60); }
      acc.set(po, a);
    }
  }
  // Labels the FBM check set aside (wrong product, mixed box, or another problem) keep their order open here.
  const flagged = new Map();
  for (let d = 0; d < 30; d++) {
    const date = new Date(Date.now() - d * 86400_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const chk = await labelsChecks(env, date);
    for (const r of Object.values(chk || {})) if (r && r.po && ["wrong", "mixed", "other"].includes(r.kind)) flagged.set(String(r.po).trim(), r.kind);
  }
  const map = {};
  for (const [po, a] of acc) map[po] = flagged.has(po) ? { bad: "label check: " + flagged.get(po) } : a.tr.size === 1 ? { tracking: [...a.tr][0], carrier: a.carrier || "Other", service: a.service || a.carrier || "Other" } : { bad: a.tr.size ? "several tracking numbers" : "no tracking on the label" };
  if (env.TOKEN_KV) await env.TOKEN_KV.put(ck, JSON.stringify({ at: Date.now(), map }), { expirationTtl: 3600 }).catch(() => {});
  return new Map(Object.entries(map));
}
async function temuShipSome(env, st, max, stopAt) {
  const res = { shipped: 0, failed: [], skipped: 0, seen: 0, left: null, hasLabel: 0 };
  const labelMode = st.mode === "label";
  const labelPos = await temuLabelPos(env);
  const labelMap = labelMode ? await temuLabelMap(env) : null;
  const poOf = (o) => String(o.OrderSourceOrderID || "").trim();
  // The label pass starts a page before where the old orders began last time (the newest orders sit on top).
  let page = labelMode ? Math.max(1, (st.labelStart || 1) - 1) : 1;
  while (res.shipped + res.failed.length < max && Date.now() < stopAt) {
    // The label pass reads newest first in big pages: labelled orders are recent, the oldest are Freight ones.
    const { total, items } = await temuListPage(env, st.cutoff, page, labelMode || st.scope === "outside" ? 250 : 50, labelMode, temuFilters(st));
    if (res.left === null) res.left = total;
    if (!items.length) { res.reachedEnd = true; break; }
    if (labelMode && !res.firstOldPage && items.some((o) => temuWant(o, st))) res.firstOldPage = page;
    const want = labelMode
      ? items.filter((o) => temuWant(o, st) && !(st.failedIds || []).includes(o.ID) && labelMap.get(poOf(o))?.tracking)
      : items.filter((o) => temuWant(o, st) && !(st.failedIds || []).includes(o.ID) && !labelPos.has(poOf(o)));
    res.hasLabel += items.filter((o) => temuWant(o, st) && labelPos.has(poOf(o))).length;
    if (labelMode) res.labelBad = (res.labelBad || 0) + items.filter((o) => temuWant(o, st) && labelMap.get(poOf(o))?.bad).length;
    res.skipped += items.length - want.length; res.seen += items.length;
    if (!want.length) { page++; if (page > (labelMode ? 90 : 60)) { res.reachedEnd = true; break; } continue; }
    for (let i = 0; i < want.length && res.shipped + res.failed.length < max && Date.now() < stopAt; i += 25) {
      const part = want.slice(i, Math.min(i + 25, i + (max - res.shipped - res.failed.length)));
      const out = [];
      for (let j = 0; j < part.length; j += 3) {
        out.push(...await Promise.all(part.slice(j, j + 3).map(async (o) => ({ o, r: await scMarkShipped(env, o.ID, labelMode ? labelMap.get(poOf(o)) : undefined).catch((e) => ({ ok: false, said: e.message })) }))));
        if (Date.now() > stopAt) break;
      }
      const fresh = await temuFresh(env, out.map((x) => x.o.OrderSourceOrderID)).catch(() => ({}));
      for (const { o, r } of out) {
        const f = fresh[o.ID];
        if (r.ok && f && !temuUnshipped(f.ShippingStatus)) { res.shipped++; if (labelMode) res.withTracking = (res.withTracking || 0) + 1; }
        else if (r.busy) { /* not tried; next tick picks it up */ }
        else res.failed.push({ id: o.ID, po: o.OrderSourceOrderID, status: r.status || null, said: (r.said || "").slice(0, 160), after: f ? f.ShippingStatus : null });
      }
      if (out.some((x) => x.r.busy)) return res;
    }
    // shipped orders drop out of the Unshipped list, so page 1 again (unless the whole page was skipped)
  }
  return res;
}
async function temuState(env) { return (env.TOKEN_KV && (await env.TOKEN_KV.get(TEMUSHIP_STATE, "json"))) || null; }
async function temuSave(env, st) { if (env.TOKEN_KV) await env.TOKEN_KV.put(TEMUSHIP_STATE, JSON.stringify(st)); }
function temuMerge(st, res) {
  st.shipped = (st.shipped || 0) + res.shipped;
  st.failed = [...(st.failed || []), ...res.failed].slice(-300);
  st.failedIds = [...new Set([...(st.failedIds || []), ...res.failed.map((f) => f.id)])].slice(-2000);
  st.lastTick = new Date().toISOString(); st.lastLeft = res.left; st.lastSeen = res.seen; st.lastHasLabel = res.hasLabel || 0;
  if (st.limit && st.shipped >= st.limit) { st.on = false; st.stopped = "limit reached"; }
  if (res.left === 0 || (res.seen > 0 && res.shipped === 0 && res.failed.length === 0 && res.skipped === res.seen && (st.mode !== "label" || res.reachedEnd))) { st.on = false; st.stopped = st.stopped || "no more orders before the cutoff"; }
  if (st.mode === "label" && res.firstOldPage) st.labelStart = res.firstOldPage;
  if (st.mode === "label") { st.labelShipped = (st.labelShipped || 0) + res.shipped; st.lastLabelBad = res.labelBad || 0; }
  // A queued run (start with &after=1) begins once this one's label pass is through.
  if (!st.on && st.mode === "label" && st.next && st.stopped === "no more orders before the cutoff") {
    st.runs = [...(st.runs || []), { scope: st.scope || "view", cutoff: st.cutoff, shipped: st.shipped, labelShipped: st.labelShipped || 0, freightDone: st.freightDone || null, at: new Date().toISOString() }].slice(-10);
    const n = st.next; st.next = null;
    st.scope = n.scope; st.cutoff = n.cutoff; st.then = "label"; st.mode = null; st.labelStart = 1;
    st.limit = 0; st.on = true; st.stopped = null; st.failedIds = []; st.nextBase = { shipped: st.shipped, labelShipped: st.labelShipped || 0, at: new Date().toISOString() };
    return st;
  }
  // Freight pass done: go on to the orders with a label, with their own tracking (when started with &then=label).
  if (!st.on && st.mode !== "label" && st.then === "label" && st.stopped === "no more orders before the cutoff") {
    st.freightDone = { shipped: st.shipped, at: new Date().toISOString() };
    st.mode = "label"; st.then = null; st.limit = 0; st.on = true; st.stopped = null; st.failedIds = [];
  }
  return st;
}
async function temuBacklogTick(env) {
  const st = await temuState(env);
  if (!st || !st.on) return;
  if (st.busyTick && Date.now() - Date.parse(st.busyTick) < 170_000) return; // last tick still running
  st.busyTick = new Date().toISOString(); await temuSave(env, st);
  let res;
  try { res = await temuShipSome(env, st, Math.min(TEMUSHIP_TICK_MAX, st.limit ? st.limit - (st.shipped || 0) : TEMUSHIP_TICK_MAX), Date.now() + 100_000); }
  catch (e) { const s2 = (await temuState(env)) || st; s2.lastError = String(e.message || e).slice(0, 300); s2.busyTick = null; await temuSave(env, s2); return; }
  const s2 = (await temuState(env)) || st;
  if (!s2.on) { s2.busyTick = null; temuMerge(s2, res); s2.on = false; await temuSave(env, s2); return; }
  temuMerge(s2, res); s2.busyTick = null; s2.lastError = null; await temuSave(env, s2);
}
async function temuBacklogRoute(env, url) {
  const t = (url.searchParams.get("t") || "").trim();
  const h = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (!t || !safeEqual(h, TEMUSHIP_HASH)) return new Response("Not found.", { status: 404 });
  deadline = Date.now() + 25_000;
  const api = url.searchParams.get("api") || "status";
  temuExtra = {};
  if (api === "keys" || api === "dry") for (const [k, v] of url.searchParams) if (k.startsWith("p_")) temuExtra[k.slice(2)] = v;
  const cutoff = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("cutoff") || "") ? url.searchParams.get("cutoff") : "2026-11-23";
  if (api === "status") return Response.json(await temuState(env));
  if (api === "newtoken") { await dropToken(env); return Response.json({ ok: true, note: "Sellercloud sign-in dropped; next call signs in fresh" }); }
  if (api === "overlap") {
    // Orders with a label in the last 30 days: how they stand in Sellercloud now.
    const pos = [...(await temuLabelPos(env))];
    const out = { labelOrders: pos.length, unshipped: 0, shippedWithTracking: 0, shippedNoTracking: [], notFound: 0, other: 0 };
    const from = Math.max(0, parseInt(url.searchParams.get("from") || "0", 10) || 0); out.from = from;
    for (let i = from; i < pos.length && Date.now() < deadline - 3000; i += 25) {
      const data = await scGet(env, "/Orders", { pageNumber: 1, pageSize: 25, orderSourceOrderIDList: pos.slice(i, i + 25) });
      const got = new Map((data.Items || []).map((o) => [String(o.OrderSourceOrderID), o]));
      for (const po of pos.slice(i, i + 25)) {
        const o = got.get(po);
        if (!o) { out.notFound++; continue; }
        if (Number(o.CompanyID) !== TEMUSHIP_COMPANY) { out.other++; continue; }
        if (temuUnshipped(o.ShippingStatus)) { out.unshipped++; continue; }
        const tr = [o.TrackingNumber, ...(o.AllTrackingNumbers || [])].filter((x) => String(x || "").trim());
        if (tr.length) out.shippedWithTracking++; else out.shippedNoTracking.push({ id: o.ID, po, time: o.TimeOfOrder });
      }
      out.checked = Math.min(pos.length, i + 25);
    }
    return Response.json(out);
  }
  if (api === "outside") {
    // Read only: every unshipped Temu order (company and Unshipped filters only), tallied by order status,
    // picked state and New York month, so the orders outside the TEMU Shipping view can be counted.
    const page = parseInt(url.searchParams.get("page") || "1", 10) || 1;
    const size = Math.min(500, parseInt(url.searchParams.get("size") || "500", 10) || 500);
    const { total, items } = await temuListPage(env, cutoff, page, size, false, TEMUSHIP_FILTERS.slice(0, 2));
    const tally = {};
    for (const o of items) {
      const k = ["status" + o.StatusCode, "picked" + o.Picked, temuNyDay(o.TimeOfOrder || o.CreatedOn).slice(0, 7), /^PO-211-/.test(String(o.OrderSourceOrderID || "")) ? "po" : "nopo"].join("/");
      tally[k] = (tally[k] || 0) + 1;
    }
    return Response.json({ total, page, size, rows: items.length, tally });
  }
  if (api === "outsidepage") {
    return new Response(`<!doctype html><title>outside</title><pre id=o>working</pre><script>
(async()=>{const T=${JSON.stringify(t)};let p=1,seen=0,tot=0;const all={};
for(;;){let j;try{j=await (await fetch('?t='+T+'&api=outside&size=500&page='+p)).json();}catch(e){await new Promise(r=>setTimeout(r,3000));continue;}
if(j.error){document.getElementById('o').textContent='ERROR '+JSON.stringify(j);return;}
tot=j.total;seen+=j.rows;for(const k in j.tally)all[k]=(all[k]||0)+j.tally[k];
document.getElementById('o').textContent=(j.rows<500||seen>=tot?'DONE ':'')+'seen '+seen+' of '+tot+'\n'+Object.entries(all).sort().map(e=>e[0]+' '+e[1]).join('\n');
if(j.rows<500||seen>=tot)break;p++;}})();
</script>`, { headers: { "content-type": "text/html" } });
  }
  if (api === "whoami") return Response.json({ sellercloudUser: env.SC_USERNAME || null });
  if (api === "reset") { const st = (await temuState(env)) || {}; if (st.on) return Response.json({ error: "stop the run first" }, { status: 409 }); st.failed = []; st.failedIds = []; await temuSave(env, st); return Response.json(st); }
  if (api === "keys") {
    const { total, items, dataKeys } = await temuListPage(env, cutoff, 1, 3);
    const o = items[0] || {};
    return Response.json({ total, dataKeys, keys: Object.keys(o), itemKeys: Object.keys((o.Items || [])[0] || {}), item0: (o.Items || [])[0] || null, sample: items.map((x) => ({ ID: x.ID, CompanyID: x.CompanyID, OrderSource: x.OrderSource, ShippingStatus: x.ShippingStatus, StatusCode: x.StatusCode, TimeOfOrder: x.TimeOfOrder, CreatedOn: x.CreatedOn, Picked: x.Picked ?? x.PickedStatus ?? x.IsPicked ?? null, po: x.OrderSourceOrderID })) });
  }
  if (api === "dry") {
    const page = parseInt(url.searchParams.get("page") || "1", 10) || 1;
    const size = Math.min(500, parseInt(url.searchParams.get("size") || "500", 10) || 500);
    const dst = { cutoff, scope: url.searchParams.get("scope") === "outside" ? "outside" : null };
    const { total, items } = await temuListPage(env, cutoff, page, size, false, temuFilters(dst));
    const days = {}; let elig = 0; const why = {};
    for (const o of items) {
      if (temuWant(o, dst)) { elig++; const d = temuNyDay(o.TimeOfOrder).slice(0, 7); days[d] = (days[d] || 0) + 1; }
      else { const k = [o.CompanyID, o.ShippingStatus, o.StatusCode, "picked" + o.Picked, temuNyDay(o.TimeOfOrder) < cutoff ? "old" : "new"].join("/"); why[k] = (why[k] || 0) + 1; }
    }
    return Response.json({ total, page, size, rows: items.length, eligible: elig, byMonth: days, notEligible: why });
  }
  if (api === "overlappage") {
    return new Response(`<!doctype html><title>overlap</title><pre id=o>starting</pre><script>
(async()=>{const T=${JSON.stringify(t)};let from=0,tot={unshipped:0,shippedWithTracking:0,notFound:0,other:0,noTr:[]},n=0;
for(;;){let j;try{j=await (await fetch('?t='+T+'&api=overlap&from='+from)).json();}catch(e){await new Promise(r=>setTimeout(r,3000));continue;}
tot.unshipped+=j.unshipped;tot.shippedWithTracking+=j.shippedWithTracking;tot.notFound+=j.notFound;tot.other+=j.other;tot.noTr.push(...j.shippedNoTracking);n=j.labelOrders;
document.getElementById('o').textContent=(j.checked>=n?'DONE ':'')+'checked '+j.checked+' of '+n+' '+JSON.stringify({unshipped:tot.unshipped,withTracking:tot.shippedWithTracking,notFound:tot.notFound,other:tot.other,shippedNoTracking:tot.noTr.length,sample:tot.noTr.slice(0,10)});
if(!j.checked||j.checked>=n)break;from=j.checked;}})();
</script>`, { headers: { "content-type": "text/html" } });
  }
  if (api === "drypage") {
    const html = `<!doctype html><meta charset="utf-8"><title>dry</title><pre id="o">working…</pre><script>
const q=new URLSearchParams(location.search);const o=document.getElementById('o');const T=q.get('t');const C=q.get('cutoff')||'2026-11-23';
(async()=>{let el=0,rows=0,tot=null;const m={},nw={};for(let p=1;p<=200;p++){let j=null;for(let i=0;i<4&&!j;i++){const r=await fetch('/temu-backlog?api=dry&size=250&page='+p+'&cutoff='+C+'&t='+encodeURIComponent(T));j=r.ok?await r.json():null;if(!j)await new Promise(z=>setTimeout(z,4000));}
if(!j){o.textContent='FAILED at page '+p;return;}tot=j.total;rows+=j.rows;el+=j.eligible;for(const[k,v]of Object.entries(j.byMonth))m[k]=(m[k]||0)+v;for(const[k,v]of Object.entries(j.notEligible))nw[k]=(nw[k]||0)+v;
o.textContent='DRY page '+p+' rows '+rows+' of '+tot+' eligible '+el+'\\nby month '+JSON.stringify(m)+'\\nnot eligible '+JSON.stringify(nw);if(j.rows<250)break;}o.textContent='DONE '+o.textContent;})();
<\/script>`;
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (api === "ship") { // a few now, for the test
    const n = Math.min(10, Math.max(1, parseInt(url.searchParams.get("n") || "1", 10) || 1));
    const st = (await temuState(env)) || { cutoff, shipped: 0, failed: [], failedIds: [] };
    if (st.on) return Response.json({ error: "The background run is on; stop it first." }, { status: 409 });
    st.cutoff = cutoff;
    const keep = st.mode || null, keepScope = st.scope || null;
    if (url.searchParams.has("scope")) st.scope = url.searchParams.get("scope") === "outside" ? "outside" : null;
    if (url.searchParams.get("mode") === "freight") st.mode = null;
    if (url.searchParams.get("mode") === "label") { st.mode = "label"; if (url.searchParams.get("page")) st.labelStart = parseInt(url.searchParams.get("page"), 10) || st.labelStart; }
    const res = await temuShipSome(env, st, n, Date.now() + 20_000);
    temuMerge(st, res); st.on = false; st.mode = keep; st.scope = keepScope; await temuSave(env, st);
    return Response.json({ res, state: st });
  }
  if (api === "start") {
    const st = (await temuState(env)) || { shipped: 0, failed: [], failedIds: [] };
    const scope = url.searchParams.get("scope") === "outside" ? "outside" : null;
    if (url.searchParams.get("after") === "1" && st.on) { // queue it behind the run that is going now
      st.next = { scope, cutoff }; await temuSave(env, st); return Response.json(st);
    }
    if (url.searchParams.has("scope")) st.scope = scope;
    st.cutoff = cutoff; st.on = true; st.stopped = null; st.startedAt = st.startedAt || new Date().toISOString();
    st.limit = parseInt(url.searchParams.get("limit") || "0", 10) || 0;
    if (url.searchParams.has("then")) st.then = url.searchParams.get("then") === "label" ? "label" : null;
    if (url.searchParams.has("mode")) { st.mode = url.searchParams.get("mode") === "label" ? "label" : null; st.labelStart = 1; }
    await temuSave(env, st);
    return Response.json(st);
  }
  if (api === "stop") { const st = (await temuState(env)) || {}; st.on = false; st.stopped = "stopped by hand"; await temuSave(env, st); return Response.json(st); }
  return new Response("Not found.", { status: 404 });
}

export default {
  async scheduled(event, env, ctx) {
    // The live-board copy has its own 5-minute timer and does nothing else.
    if (event && event.cron === MIRROR_CRON) {
      ctx.waitUntil(runMirror(env).then((r) => console.log("mirror: " + JSON.stringify(r).slice(0, 500))).catch((e) => console.log("mirror failed: " + e.message)));
      // Nine Yards FBA dashboard: refreshes itself when its copy is 15 minutes old (read only).
      ctx.waitUntil(nyRefresh(env).then((r) => console.log("nineyard: " + (r.error || (r.shipments ? r.shipments.length + " shipments" : r.message || "")))).catch((e) => console.log("nineyard failed: " + e.message)));
      return;
    }
    callStart = Date.now();
    deadline = callStart + 150_000; // the sync's own time box is 120 s
    readCacheOn = false;
    quickBusy = false;
    ctx.waitUntil(runSync(env, { seconds: 120, scheduled: true }).catch((e) => console.log("sync failed: " + e.message))
      .finally(() => tallyCalls(env)));
    // Temu backlog (Nov 25): ships a few hundred old Temu orders a tick while switched on.
    ctx.waitUntil(temuBacklogTick(env).catch((e) => console.log("temu backlog failed: " + e.message)));
    // Labels auto mark shipped (Nov 25): ships orders whose labels were printed, only while switched on.
    ctx.waitUntil(autoshipTick(env).catch((e) => console.log("labels autoship failed: " + e.message)));
    // Labels (Dec 9): reads label orders from Sellercloud ahead of printing, so each label has its exact product (read only).
    ctx.waitUntil(labelsOrdTick(env).catch((e) => console.log("labels orders failed: " + e.message)));
    // Background kit runs: a nudge so the queue's alarm is never lost.
    if (env.JOBS) ctx.waitUntil(jobCall(env, "/kick", {}).catch(() => {}));
  },
  async fetch(request, env, ctx) {
    reqOrigin = request.headers.get("Origin") || "";
    reqEnv = env;
    RUN_KV = env.TOKEN_KV || null;
    callStart = Date.now();
    deadline = callStart + (parseInt(env.CALL_SECONDS || "20", 10) || 20) * 1000;
    try {
      const u = new URL(request.url);
      readCacheOn = request.method === "GET" && READ_ROUTES.test(u.pathname.replace(/\/+$/, "")) && u.searchParams.get("fresh") !== "1";
      quickBusy = u.pathname.replace(/\/+$/, "") === "/assemble/find";
    } catch { readCacheOn = false; quickBusy = false; }
    try {
      const pth = new URL(request.url).pathname.replace(/\/+$/, "");
      // The Hub's own calls go first: the scheduled sync waits while these are coming in.
      if (/^\/(assemble(\/(?!refresh$).*)?|qty|pull|products)$/.test(pth) && request.method !== "OPTIONS") ctx?.waitUntil?.(markHubActive(env));
    } catch {}
    try {
      return await handle(request, env);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      return json({ error: e.message || "Something went wrong.", ...(e.busy ? { busy: true, call: e.call, said: e.said, retryAt: e.retryAt || null } : {}) }, status);
    } finally {
      try { ctx?.waitUntil?.(tallyCalls(env)); } catch {}
    }
  },
};
