// linquiz API worker — Gemini 出題代理
// 2026-11-03：帳號規則（16 字、僅英數符號、不分大小寫）、冷卻改後續批次額度、學生識別碼驗證；
// CI 因 runner 磁碟滿失敗過一次，修好 detect 後由這個改動重新觸發部署
// - BYOK：使用者可在前端填自己的 Key（X-Gemini-Api-Key），用他自己的 Key 呼叫，不受冷卻限制
// - 沒填 Key 時用伺服器內建的 Key 池，支援多組 Gemini API Key 輪換：
//   env.GEMINI_API_KEYS 用逗號分隔多組 Key（單組時退回用 env.GEMINI_API_KEY），
//   失敗自動換下一組 Key，全部 Key 都試完再換下一個模型
// - 走內建 Key 池時，以「瀏覽器裝置 ID」(X-Client-Id，前端 localStorage 產生的隨機值) 為單位，
//   透過 KV 限制每次「開始出題」動作 30 秒冷卻；沒帶裝置ID的舊前端才退回用來源IP判斷，
//   避免同一所學校/同一個網路出口的多位老師互相卡到彼此的冷卻
// - 同一次出題的多個批次 (X-Batch-Index > 0) 不重複計算冷卻，避免大題數被自己卡住
// - 帶入正確的管理者密碼 (X-Admin-Pass) 可略過冷卻限制
// - 模型比照 lunslip 專案做雙模型容錯：gemini-3.5-flash 失敗（額度滿/模型暫時異常）
//   就自動 fallback 到 gemini-3.1-flash-lite，不會整批直接失敗

import { handleBank, retryPendingBank } from "./bank.js";
import { handleOcr } from "./ocr.js";
import { handleGradeAnswer } from "./grade.js";
import { newClassCode, findClassByCodeOrName, ensureClassCode, insertClass, handleSetClassCode, validateCustomCode, codeIsFree, resolveTeacherClassId, listTeacherClasses } from "./classcode.js";
import { handleClasses } from "./classes.js";
import { buildStats } from "./livestats.js";
import { buildScoreTable } from "./livescores.js";
import { nextKeyStart, peekKeyCounter } from "./keypool.js";
export { KeyCounter } from "./keypool.js";
import { publicShare, gradeShareAnswers } from "./sharegrade.js";

const COOLDOWN_MS = 30000;
// 一次出題（第 0 批通過冷卻後）最多還能打幾次後續批次／重試；用完要重新走冷卻。
// 以前是「前端說自己是第幾批就信」，任何人把 X-Batch-Index 寫成 1 就能無限繞過冷卻
const GENERATE_RUN_ALLOWANCE = 15;
const GENERATE_RUN_TTL_SECONDS = 10 * 60;
// 同一個 IP 每小時最多開幾次新的出題（防換裝置 ID 洗額度；60 夠一間學校共用網路）
const GENERATE_IP_HOURLY_LIMIT = 60;
// 訪客（沒登入、沒自帶 Key）每個裝置／IP 每天最多開幾次新的出題；題數上限 20 仍在前端，
// 伺服器端限的是次數（出題內容是提示詞文字，後端無法可靠數題數）。登入的老師不受此限
const GUEST_DAILY_GENERATE_LIMIT = 6;
const GENERATE_MAX_BYTES = 20 * 1024 * 1024;
const GENERATE_MAX_PARTS = 40;
// 學生識別碼：裝置 ID（UUID 或 數字-隨機字串）或 u<帳號編號>，只准這些字元，不能夾 ' " / 之類
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// 原卷的「裝置 ID」來自請求標頭，是請求方自己填的。帳號學生的 ID 是 "u" 加流水號（u5），
// 若允許標頭填 u5，就能冒充帳號 5 的學生蓋掉作答、讀走作答與手寫（2026-11-28 對抗審查）。
// 真的裝置 ID 是隨機 UUID，所以長得像帳號代號的一律不當裝置 ID。
function deviceClientId(request) {
  const c = (request.headers.get("X-Client-Id") || "").trim();
  return /^u\d+$/.test(c) ? "" : c;
}

// 不用登入的寫入端點(分享、結果)的每 IP 每小時上限,擋灌爆 KV 儲存。IP 來自 Cloudflare 標頭,偽造不了。
// 學校常共用同一個對外 IP,所以上限抓寬鬆:正常用法離上限很遠。回傳 false 就是已超過。
async function ipWriteAllowed(request, env, name, limit) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = "wl:" + name + ":" + ip + ":" + Math.floor(Date.now() / 3600000);
  const used = parseInt((await env.COOLDOWN_KV.get(key)) || "0", 10);
  if (used >= limit) return false;
  await env.COOLDOWN_KV.put(key, String(used + 1), { expirationTtl: 3700 });
  return true;
}
// 管理者密碼只從 secret 讀，原始碼裡不留預設值——這個 repo 是 public，
// 寫死的預設密碼等於公開，任何人都能拿去略過冷卻、查 Key 池狀態。
// 沒設 ADMIN_PASSWORD secret 時，管理者密碼一律視為不成立（功能停用，不是放行）。
function adminPassMatches(request, env) {
  const expected = String(env.ADMIN_PASSWORD || "");
  if (expected === "") return false;
  const got = request.headers.get("X-Admin-Pass") || "";
  return got !== "" && got === expected;
}
const GEMINI_MODELS = ["gemini-3.5-flash", "gemini-3.1-flash-lite"];
const SHARE_TTL_SECONDS = 60 * 60 * 24 * 30; // 分享連結30天後過期
// 單份分享內容上限。/api/share 不需登入(訪客也能分享)，所以這是唯一擋濫用的關卡。
// 50 題的題目 JSON 實測約 30KB，120KB 已經很寬鬆；原本設 500KB 是沒必要的攻擊面
// （KV 免費方案每日只有 1000 次寫入，被灌大包資料很快就把全站額度吃光）
const SHARE_MAX_BYTES = 120 * 1024;
// 登入的老師可以分享帶附圖的題目（紙本卷拍照裁下的圖形，每張約 60KB 內），上限放寬；未登入維持 120KB
const SHARE_MAX_BYTES_TEACHER = 700 * 1024;
const RESULT_TTL_SECONDS = 60 * 60 * 24 * 30; // 作答結果連結30天後過期
const RESULT_MAX_BYTES = 300 * 1024; // 單份結果內容上限300KB
const LIVE_PROGRESS_TTL_SECONDS = 60 * 60 * 8; // 即時進度8小時後自動過期(教室情境用不到這麼久)
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 登入session 30天後需要重新登入
const HISTORY_MAX_PER_CLASS = 50; // 每個班級最多存50份出題歷史,超過自動刪最舊的

// 原卷直上：保留一學年，單卷 10 頁／5MB（Steve 2026-08-05 定案）
const PAPER_TTL_SECONDS = 60 * 60 * 24 * 365;
const PAPER_MAX_PAGES = 10;
const PAPER_MAX_BYTES = 5 * 1024 * 1024;
// 學生手寫作答的截圖：單一作答區 400KB、整份 3MB。手寫是線條，PNG 壓完通常只有幾十 KB，
// 這個上限是擋「有人把整張高解析照片塞進來」，不是給正常使用者踩的
const HAND_MAX_BYTES = 400 * 1024;
const SUBMIT_MAX_BYTES = 3 * 1024 * 1024;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Pass, X-Batch-Index, X-Gemini-Api-Key, X-Client-Id, X-Session-Token, X-Dash-Key",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 題庫（收題＋驗證，邏輯在 bank.js；共用工具以 deps 傳入，避免循環 import）
    if (url.pathname.startsWith("/api/bank/")) {
      return handleBank(request, env, ctx, { json, CORS_HEADERS, getApiKeys, GEMINI_MODELS, adminPassMatches });
    }

    // 紙本考卷拍照 OCR（邏輯在 ocr.js；不保存圖片）
    if (url.pathname === "/api/ocr-paper") {
      return handleOcr(request, env, ctx, { json, CORS_HEADERS, getApiKeys, GEMINI_MODELS, adminPassMatches, verifySession });
    }

    // 填空、簡答依參考答案 AI 批改（邏輯在 grade.js；題目與答案由伺服器從分享讀）
    if (url.pathname === "/api/grade-answer") {
      return handleGradeAnswer(request, env, ctx, { json, CORS_HEADERS, getApiKeys, GEMINI_MODELS, adminPassMatches, verifySession });
    }

    if (url.pathname === "/api/generate") {
      return handleGenerate(request, env);
    }
    if (url.pathname === "/api/visit") {
      return handleVisit(request, env);
    }
    if (url.pathname === "/api/keys-check") {
      return handleKeysCheck(request, env);
    }
    if (url.pathname === "/api/papers-purge") {
      return handlePapersPurge(request, env);
    }
    if (url.pathname === "/api/share" && request.method !== "GET") {
      return handleShareCreate(request, env);
    }
    if (url.pathname === "/api/share-grade") {
      return handleShareGrade(request, env);
    }
    if (url.pathname.startsWith("/api/share/")) {
      return handleShareGet(request, env, url.pathname.slice("/api/share/".length));
    }
    if (url.pathname === "/api/result" && request.method !== "GET") {
      return handleResultCreate(request, env);
    }
    if (url.pathname.startsWith("/api/result/")) {
      return handleResultGet(request, env, url.pathname.slice("/api/result/".length));
    }
    if (url.pathname === "/api/code" && request.method === "POST") {
      return handleCodeCreate(request, env);
    }
    if (url.pathname.startsWith("/api/code/")) {
      return handleCodeLookup(request, env, url.pathname.slice("/api/code/".length));
    }
    if (url.pathname === "/api/live-revoke") {
      return handleLiveRevoke(request, env);
    }
    if (url.pathname === "/api/live-progress" && request.method !== "GET") {
      return handleLiveProgressPost(request, env);
    }
    if (url.pathname.startsWith("/api/live-progress/")) {
      const rest = url.pathname.slice("/api/live-progress/".length).split("/").filter(Boolean);
      if (rest.length === 1) return handleLiveProgressList(request, env, rest[0]);
      return handleLiveProgressGet(request, env, rest[0], rest[1]);
    }
    if (url.pathname === "/api/auth/register") {
      return handleAuthRegister(request, env);
    }
    if (url.pathname === "/api/auth/login") {
      return handleAuthLogin(request, env);
    }
    if (url.pathname === "/api/auth/me") {
      return handleAuthMe(request, env);
    }
    // 遊戲雲端存檔（9x9game 等，帳號沿用這裡的 users／session）
    if (url.pathname === "/api/game/save") {
      return handleGameSave(request, env);
    }
    if (url.pathname === "/api/game/slots") {
      return handleGameSlots(request, env);
    }
    if (url.pathname === "/api/auth/join-class") {
      return handleAuthJoinClass(request, env);
    }
    if (url.pathname.startsWith("/api/live-scores/")) {
      return handleLiveScores(request, env, decodeURIComponent(url.pathname.slice("/api/live-scores/".length)));
    }
    if (url.pathname.startsWith("/api/live-stats/")) {
      return handleLiveStats(request, env, decodeURIComponent(url.pathname.slice("/api/live-stats/".length)));
    }
    if (url.pathname === "/api/class/code") {
      return handleSetClassCode(request, env, { json, CORS_HEADERS, verifySession });
    }
    if (url.pathname === "/api/classes" || url.pathname.startsWith("/api/classes/")) {
      return handleClasses(request, env, { json, CORS_HEADERS, verifySession }, url.pathname.slice("/api/classes".length));
    }
    if (url.pathname === "/api/history" && request.method === "GET") {
      return handleHistoryList(request, env, url);
      return handleHistoryList(request, env);
    }
    if (url.pathname === "/api/history") {
      return handleHistoryCreate(request, env);
    }
    if (url.pathname.startsWith("/api/history/")) {
      return handleHistoryDelete(request, env, url.pathname.slice("/api/history/".length));
    }
    if (url.pathname === "/api/student/bind-code") {
      return handleStudentBindCode(request, env);
    }
    if (url.pathname === "/api/parent/link-child") {
      return handleParentLinkChild(request, env);
    }
    if (url.pathname === "/api/parent/children") {
      return handleParentChildren(request, env);
    }
    if (url.pathname.startsWith("/api/parent/child-live/")) {
      return handleParentChildLive(request, env, decodeURIComponent(url.pathname.slice("/api/parent/child-live/".length)));
    }
    if (url.pathname === "/api/admin/users" && request.method === "GET") {
      return handleAdminUsersList(request, env);
    }
    if (url.pathname === "/api/admin/users" && request.method === "POST") {
      return handleAdminUsersCreate(request, env);
    }
    if (url.pathname.startsWith("/api/admin/users/")) {
      const idStr = url.pathname.slice("/api/admin/users/".length);
      if (request.method === "PATCH") return handleAdminUsersUpdate(request, env, idStr);
      if (request.method === "DELETE") return handleAdminUsersDelete(request, env, idStr);
      if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
    }
    // 原卷直上（/api/paper/...）
    if (url.pathname === "/api/paper" && request.method === "POST") {
      return handlePaperCreate(request, env);
    }
    if (url.pathname.startsWith("/api/paper/")) {
      const seg = url.pathname.slice("/api/paper/".length).split("/").filter(Boolean).map(decodeURIComponent);
      if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
      const id = seg[0] || "";
      if (seg.length === 1) {
        if (request.method === "GET") return handlePaperGet(request, env, id);
        if (request.method === "PATCH") return handlePaperUpdate(request, env, id);
        if (request.method === "DELETE") return handlePaperDelete(request, env, id);
      }
      if (seg.length === 3 && seg[1] === "page") {
        if (request.method === "PUT") return handlePaperPageUpload(request, env, id, seg[2]);
        if (request.method === "GET") return handlePaperPageGet(request, env, id, seg[2]);
      }
      if (seg.length === 2 && seg[1] === "detect" && request.method === "POST") {
        return handlePaperDetect(request, env, id);
      }
      if (seg.length === 2 && seg[1] === "submit" && request.method === "POST") {
        return handlePaperSubmit(request, env, id);
      }
      if (seg.length === 2 && seg[1] === "submissions" && request.method === "GET") {
        return handlePaperSubmissionList(request, env, id);
      }
      if (seg.length === 3 && seg[1] === "submission") {
        if (request.method === "GET") return handlePaperSubmissionGet(request, env, id, seg[2]);
        if (request.method === "PATCH") return handlePaperSubmissionGrade(request, env, id, seg[2]);
      }
      if (seg.length === 4 && seg[1] === "submission" && seg[3] === "ai-grade" && request.method === "POST") {
        return handlePaperAiGrade(request, env, id, seg[2]);
      }
      if (seg.length === 4 && seg[1] === "hand" && request.method === "GET") {
        // /api/paper/:id/hand/:studentId/:regionId — 學生手寫作答的截圖
        return handlePaperHandGet(request, env, id, seg[2], seg[3]);
      }
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    return new Response("linquiz API worker is running.", { status: 200 });
  },

  // 每天清一次過期卷子＋孤兒檔案(排程在 wrangler.toml 的 [triggers])。
  // 一定要接 catch：cron 沒有人在看,丟出去的錯誤只會變成 unhandled rejection,
  // 之後查「為什麼空間沒被回收」會完全沒有線索。
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          const expired = await purgeExpiredPapers(env);
          console.log("purgeExpiredPapers", JSON.stringify(expired));
          const orphans = await purgeOrphanObjects(env);
          console.log("purgeOrphanObjects", JSON.stringify(orphans));
          // 題庫：上次 AI 驗證失敗而留在 pending 的題，每天重驗一次
          const bank = await retryPendingBank(env, { json, CORS_HEADERS, getApiKeys, GEMINI_MODELS, adminPassMatches });
          console.log("retryPendingBank", JSON.stringify(bank));
        } catch (err) {
          console.error("purge cron 失敗：", err && err.stack ? err.stack : String(err));
        }
      })()
    );
  },
};

// 分享功能：老師出完題後把題目存進KV,產生短ID,分享給學生(線上作答)或家長(答案卷)。
// 存在既有的 COOLDOWN_KV(key 前綴 share:),30天後自動過期(expirationTtl)。
async function handleShareCreate(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: { message: "Method Not Allowed" } }), {
      status: 405,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  try {
    if (!(await ipWriteAllowed(request, env, "share", 120))) {
      return new Response(JSON.stringify({ error: { message: "分享次數太多，請稍後再試" } }), {
        status: 429,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
    const body = await request.json();
    const items = body.items;
    const title = String(body.title || "測驗").slice(0, 200);

    if (!Array.isArray(items) || items.length === 0) {
      return new Response(JSON.stringify({ error: { message: "沒有題目內容可以分享" } }), {
        status: 400,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    // 分數欄位會被前端串進畫面,任何人都能打這個端點,所以存進去前一律轉成數字
    // (2026-11-08 對抗式審查:q.s 放 HTML 字串可在老師開連結時執行腳本)
    for (const it of items) {
      if (!it || typeof it !== "object" || Array.isArray(it)) {
        return new Response(JSON.stringify({ error: { message: "題目格式不正確" } }), {
          status: 400,
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
        });
      }
      if ("s" in it) it.s = Number(it.s) || 0;
    }

    // 學生作答方式由老師／家長決定（instant＝每題即時反饋，batch＝全部寫完再送出）；沒帶的舊分享一律當 batch
    const mode = body.mode === "instant" ? "instant" : "batch";
    // 家長設的獎勵（2026-11-16）：達到幾分有什麼獎勵。任何人都能打這個端點、字串會顯示在孩子的畫面，
    // 所以最多 5 條、門檻轉成 0～100 的整數、文字去頭尾空白並限長，其餘一律丟掉
    const rewards = (Array.isArray(body.rewards) ? body.rewards : []).slice(0, 5).map((r) => ({
      min: Math.max(0, Math.min(100, Math.round(Number(r && r.min)))),
      text: String((r && r.text) || "").trim().slice(0, 30),
    })).filter((r) => Number.isFinite(r.min) && r.text);
    const payload = JSON.stringify({ items, title, mode, rewards, createdAt: Date.now() });
    const shareSession = payload.length > SHARE_MAX_BYTES ? await verifySession(request, env) : null;
    const shareLimit = shareSession && (shareSession.role === "teacher" || shareSession.role === "superadmin") ? SHARE_MAX_BYTES_TEACHER : SHARE_MAX_BYTES;
    if (payload.length > shareLimit) {
      return new Response(JSON.stringify({ error: { message: "題目內容太大，無法分享（請減少題數）" } }), {
        status: 400,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await env.COOLDOWN_KV.put("share:" + id, payload, { expirationTtl: SHARE_TTL_SECONDS });

    // 儀表板金鑰：老師不登入也要能看全班進度，但不能只憑shareId——shareId跟學生作答連結是同一組，
    // 學生自己改網址就會看到全班。所以另外發一把只有出題者拿得到的key，存成獨立KV(不放進share:的payload，
    // 免得/api/share/:id這個公開端點把它一起吐給學生)
    const dashKey = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    await env.COOLDOWN_KV.put("dashkey:" + id, dashKey, { expirationTtl: SHARE_TTL_SECONDS });

    // 答案金鑰：沒有它拿到的是「不含答案」的學生版題目（見 handleShareGet）；家長答案連結才帶這把
    const ansKey = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    await env.COOLDOWN_KV.put("anskey:" + id, ansKey, { expirationTtl: SHARE_TTL_SECONDS });

    return new Response(JSON.stringify({ id, dashKey, ansKey }), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: { message: err.message } }), {
      status: 500,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
}

async function handleShareGet(request, env, id) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (!id) {
    return new Response(JSON.stringify({ error: { message: "缺少分享ID" } }), {
      status: 400,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  const raw = await env.COOLDOWN_KV.get("share:" + id);
  if (!raw) {
    return new Response(JSON.stringify({ error: { message: "找不到這份分享內容，可能已過期(30天)或連結錯誤" } }), {
      status: 404,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  // 2026-11-11：學生版不含答案與解析，答案要在作答（送到 /api/share-grade 判分）之後才公布。
  // 有答案金鑰（家長答案連結）、儀表板金鑰（老師）、管理者密碼才給完整內容。
  // 沒有 anskey 的是這個改版之前發出去的舊分享，維持原樣（最多 30 天自然過期）。
  const ansKeyStored = await env.COOLDOWN_KV.get("anskey:" + id);
  if (ansKeyStored) {
    const url = new URL(request.url);
    const given = request.headers.get("X-Ans-Key") || url.searchParams.get("ak") || "";
    const full = (given && given === ansKeyStored) || (await hasValidDashKey(request, env, id)) || adminPassMatches(request, env);
    if (!full) {
      let share;
      try { share = JSON.parse(raw); } catch (e) { share = null; }
      if (share) {
        return new Response(JSON.stringify(publicShare(share)), {
          status: 200,
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
        });
      }
    }
  }

  return new Response(raw, {
    status: 200,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// 學生作答後送來判分：只回「這次送來的題目」的對錯、正確答案與解析，所以學生在交卷或按「檢查這題」之前拿不到答案。
// 舊分享（沒有 anskey）前端仍在本機判分，這裡一樣可以用。
async function handleShareGrade(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "POST") return json({ error: { message: "Method Not Allowed" } }, 405);
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: { message: "格式不正確" } }, 400); }
  const shareId = String((body && body.shareId) || "").trim();
  if (!shareId || !ID_RE.test(shareId)) return json({ error: { message: "缺少或不正確的shareId" } }, 400);
  const answers = Array.isArray(body.answers) ? body.answers.slice(0, 200) : [];
  if (answers.length === 0) return json({ error: { message: "沒有要判分的答案" } }, 400);
  const raw = await env.COOLDOWN_KV.get("share:" + shareId);
  if (!raw) return json({ error: { message: "找不到這份分享內容，可能已過期" } }, 404);
  let share;
  try { share = JSON.parse(raw); } catch (e) { return json({ error: { message: "分享內容損毀" } }, 500); }
  return json({ results: gradeShareAnswers(share.items || [], answers) });
}

// 學生線上作答完成後，把評分結果(含選填的學生資料)存進KV,產生短ID,
// 讓學生可以複製連結分享給家長/老師查看(唯讀,不可重測)。存在既有的 COOLDOWN_KV(key前綴 result:),30天後過期。
// 跟 /api/share 一樣沒有身分驗證，僅限存放「已作答完的結果摘要」，不接受任意大小內容(300KB上限)。
async function handleResultCreate(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: { message: "Method Not Allowed" } }), {
      status: 405,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  try {
    if (!(await ipWriteAllowed(request, env, "result", 300))) {
      return new Response(JSON.stringify({ error: { message: "分享次數太多，請稍後再試" } }), {
        status: 429,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
    const body = await request.json();
    const details = body.details;
    if (!Array.isArray(details) || details.length === 0) {
      return new Response(JSON.stringify({ error: { message: "沒有作答結果可以分享" } }), {
        status: 400,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const payload = JSON.stringify({
      title: String(body.title || "測驗").slice(0, 200),
      studentInfo: {
        grade: String((body.studentInfo && body.studentInfo.grade) || "").slice(0, 50),
        className: String((body.studentInfo && body.studentInfo.className) || "").slice(0, 50),
        seat: String((body.studentInfo && body.studentInfo.seat) || "").slice(0, 20),
        name: String((body.studentInfo && body.studentInfo.name) || "").slice(0, 50),
      },
      totalScore: Number(body.totalScore) || 0,
      maxScore: Number(body.maxScore) || 0,
      pct: Number(body.pct) || 0,
      details,
      createdAt: Date.now(),
    });

    if (payload.length > RESULT_MAX_BYTES) {
      return new Response(JSON.stringify({ error: { message: "作答結果內容太大，無法分享" } }), {
        status: 400,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await env.COOLDOWN_KV.put("result:" + id, payload, { expirationTtl: RESULT_TTL_SECONDS });

    return new Response(JSON.stringify({ id }), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: { message: err.message } }), {
      status: 500,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
}

async function handleResultGet(request, env, id) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (!id) {
    return new Response(JSON.stringify({ error: { message: "缺少結果ID" } }), {
      status: 400,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  const raw = await env.COOLDOWN_KV.get("result:" + id);
  if (!raw) {
    return new Response(JSON.stringify({ error: { message: "找不到這份作答結果，可能已過期(30天)或連結錯誤" } }), {
      status: 404,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  return new Response(raw, {
    status: 200,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// 即時進度：學生線上作答時把進度推上來，老師可以開儀表板看全班、家長可以看自己小孩。
// 存在 D1 的 live_progress 表（primary key = share_id + student_id，UPSERT 覆蓋）。
//
// 2026-07-29 從 KV 搬過來：KV 免費方案每日只有 1000 次寫入，而舊版一次上報要寫 2~3 個 key
// （進度本身、每日預算計數器、student-active 指標），舊的 400 次「請求數」上限實際等於
// 800~1200 次寫入，早就超過額度，保護形同虛設；而且計數器是 read-modify-write，
// 多人同時作答還會互相覆蓋。D1 免費每日 10 萬列寫入，一個班考一次試只用掉 0.6%。
// D1 沒有 TTL，改成寫入時順手刪掉逾期的列。
async function handleLiveProgressPost(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: { message: "Method Not Allowed" } }), {
      status: 405,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  try {
    const body = await request.json();
    const shareId = String(body.shareId || "").trim();
    const studentId = String(body.studentId || "").trim();
    if (!shareId || !studentId) {
      return new Response(JSON.stringify({ error: { message: "缺少shareId或studentId" } }), {
        status: 400,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
    // 學生識別碼會被顯示在老師畫面、拼進網址與 R2 路徑，只准安全字元、有長度上限
    if (!ID_RE.test(shareId) || !ID_RE.test(studentId)) {
      return new Response(JSON.stringify({ error: { message: "識別碼格式不正確" } }), {
        status: 400,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    // 只收真的存在的分享(30 天內)的進度,不能對亂編的 shareId 灌資料
    if (!(await env.COOLDOWN_KV.get("share:" + shareId))) {
      return new Response(JSON.stringify({ error: { message: "找不到這份分享，可能已過期" } }), {
        status: 404,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const studentInfo = {
      grade: String((body.studentInfo && body.studentInfo.grade) || "").slice(0, 50),
      className: String((body.studentInfo && body.studentInfo.className) || "").slice(0, 50),
      seat: String((body.studentInfo && body.studentInfo.seat) || "").slice(0, 20),
      name: String((body.studentInfo && body.studentInfo.name) || "").slice(0, 50),
    };
    const answered = Number(body.answered) || 0;
    const total = Number(body.total) || 0;
    const updatedAt = Date.now();
    // 監考式即時監看用：每題目前實際選的選項/填的文字(不只是「是否已答」的數字)
    const answers = Array.isArray(body.answers)
      ? body.answers.slice(0, 200).map((a) => ({
          i: Number(a && a.i) || 0,
          selected: String((a && a.selected) || "").slice(0, 500),
        }))
      : [];

    // 學生若剛好有登入帳號(非強制)就記下來，讓已連結的家長能用孩子帳號反查
    // 「現在正在寫哪一份」，不必另外拿到分享連結
    const studentUsername = normalizeUsername(body.studentUsername).slice(0, 100);

    await env.DB.prepare(
      `INSERT INTO live_progress
         (share_id, student_id, student_username, grade, class_name, seat, name, answered, total, answers, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(share_id, student_id) DO UPDATE SET
         student_username = excluded.student_username,
         grade = excluded.grade, class_name = excluded.class_name,
         seat = excluded.seat, name = excluded.name,
         answered = excluded.answered, total = excluded.total,
         answers = excluded.answers, updated_at = excluded.updated_at`
    )
      .bind(
        shareId, studentId, studentUsername,
        studentInfo.grade, studentInfo.className, studentInfo.seat, studentInfo.name,
        answered, total, JSON.stringify(answers), updatedAt
      )
      .run();

    // D1 沒有 TTL，順手清掉逾期的列。只在剛開始作答時做(answered <= 1)，
    // 避免每次上報都多跑一次 DELETE
    if (answered <= 1 || Math.random() < 0.05) {   // 另外每 20 筆上報抽一次清，才符合隱私聲明的 8 小時
      await env.DB.prepare("DELETE FROM live_progress WHERE updated_at < ?")
        .bind(updatedAt - LIVE_PROGRESS_TTL_SECONDS * 1000)
        .run();
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: { message: err.message } }), {
      status: 500,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
}

// 老師儀表板用：列出這個shareId底下所有學生目前進度。會洩漏全班姓名+分數，
// 敏感度比單人分享連結高，需要管理者密碼(比照handleKeysCheck的驗證寫法)。
// 測驗代碼：課堂上報一組6位數字比貼網址快得多(學生手機打6個數字就進得去)。
// 代碼只是shareId的短別名，存活時間跟分享題目一樣(30天)。
// 產生代碼需要登入(跟分享連結同一個門檻)，查詢不需要——學生本來就是要靠它進來。
async function handleCodeCreate(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  const session = await verifySession(request, env);
  if (!session) return json({ error: { message: "產生測驗代碼需要登入" } }, 401);

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: { message: "格式錯誤" } }, 400);
  }
  const shareId = String(body.shareId || "").trim();
  if (!shareId) return json({ error: { message: "缺少shareId" } }, 400);

  const exists = await env.COOLDOWN_KV.get("share:" + shareId);
  if (!exists) return json({ error: { message: "找不到這份測驗，請重新分享一次" } }, 404);

  // 同一份測驗重複產生就沿用原本的代碼，老師才不會每按一次就換一組、報錯數字
  const cached = await env.COOLDOWN_KV.get("share-code:" + shareId);
  if (cached) return json({ code: cached });

  // 六位數字，開頭不為0(避免使用者漏打前面的0)。碰撞就重抽，最多5次
  let code = "";
  for (let i = 0; i < 5; i++) {
    const candidate = String(Math.floor(100000 + Math.random() * 900000));
    const taken = await env.COOLDOWN_KV.get("code:" + candidate);
    if (!taken) { code = candidate; break; }
  }
  if (!code) return json({ error: { message: "代碼產生失敗，請再試一次" } }, 500);

  await env.COOLDOWN_KV.put("code:" + code, shareId, { expirationTtl: SHARE_TTL_SECONDS });
  await env.COOLDOWN_KV.put("share-code:" + shareId, code, { expirationTtl: SHARE_TTL_SECONDS });
  return json({ code });
}

async function handleCodeLookup(request, env, code) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  const clean = String(code || "").replace(/\D/g, "");
  if (clean.length !== 6) return json({ error: { message: "測驗代碼是6位數字" } }, 400);

  // 6 位數只有 90 萬種,擋住程式化列舉:每個 IP 每小時最多猜錯 30 次(只有猜錯才寫 KV)
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const failKey = "codefail:" + ip + ":" + Math.floor(Date.now() / 3600000);
  const fails = parseInt((await env.COOLDOWN_KV.get(failKey)) || "0", 10);
  if (fails >= 30) return json({ error: { message: "輸入錯誤次數太多，請一小時後再試" } }, 429);

  const shareId = await env.COOLDOWN_KV.get("code:" + clean);
  if (!shareId) {
    await env.COOLDOWN_KV.put(failKey, String(fails + 1), { expirationTtl: 3600 });
    return json({ error: { message: "查無此測驗代碼，可能打錯或已過期(30天)" } }, 404);
  }
  return json({ shareId });
}

// 儀表板金鑰驗證：接受 ?k=xxx 或 X-Dash-Key header(前端輪詢時用header，複製給人的連結用查詢字串)
async function hasValidDashKey(request, env, shareId) {
  const url = new URL(request.url);
  const given = request.headers.get("X-Dash-Key") || url.searchParams.get("k") || "";
  if (!given || !shareId) return false;
  const expected = await env.COOLDOWN_KV.get("dashkey:" + shareId);
  return !!expected && given === expected;
}

// 停止/恢復監看：只有老師、家長、超級管理員可以，學生不行——被監考的人不該有權關掉監考。
// 學生手上雖然握有自己的shareId+studentId，但那組ID不構成撤銷權，這裡一律要求下列憑證之一：
// - 儀表板金鑰(老師，免登入)
// - 超級管理員的session token
// - 家長的session token，且該studentId確實屬於自己已連結的孩子
async function handleLiveRevoke(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "POST") return json({ error: { message: "Method Not Allowed" } }, 405);

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: { message: "格式錯誤" } }, 400);
  }
  const shareId = String(body.shareId || "").trim();
  const studentId = String(body.studentId || "").trim();
  const revoked = body.revoked !== false;
  if (!shareId) return json({ error: { message: "缺少shareId" } }, 400);

  const hasKey = await hasValidDashKey(request, env, shareId);
  const session = hasKey ? null : await verifySession(request, env);
  const isTeacher = !!session && (session.role === "teacher" || session.role === "superadmin");

  if (studentId) {
    let allowed = hasKey || isTeacher;
    if (!allowed && session && session.role === "parent") {
      allowed = await parentOwnsLiveStudent(env, session.uid, shareId, studentId);
    }
    if (!allowed) {
      return json({ error: { message: "只有老師、已連結的家長或管理員可以停止監看" } }, 403);
    }
    const key = "revoke:live:" + shareId + ":" + studentId;
    if (revoked) await env.COOLDOWN_KV.put(key, "1", { expirationTtl: LIVE_PROGRESS_TTL_SECONDS });
    else await env.COOLDOWN_KV.delete(key);
    return json({ ok: true, revoked });
  }

  if (!hasKey && !isTeacher) {
    return json({ error: { message: "需要儀表板連結或老師帳號才能停止全班監看" } }, 403);
  }
  const key = "revoke:dash:" + shareId;
  if (revoked) await env.COOLDOWN_KV.put(key, "1", { expirationTtl: SHARE_TTL_SECONDS });
  else await env.COOLDOWN_KV.delete(key);
  return json({ ok: true, revoked });
}

// 這位家長是不是這筆即時進度的家長？即時進度的studentId是作答分頁的隨機ID、不是帳號，
// 所以靠學生上報時一起寫下的 student_username 反查：只要那筆進度的帳號確實是
// 這位家長已連結的孩子，就算數。（原本要逐一 KV get，現在一條 JOIN 就問完）
async function parentOwnsLiveStudent(env, parentId, shareId, studentId) {
  const row = await env.DB.prepare(
    `SELECT 1 FROM live_progress p
       JOIN users u ON lower(u.username) = lower(p.student_username)
       JOIN parent_child_links l ON l.student_id = u.id
      WHERE l.parent_id = ? AND p.share_id = ? AND p.student_id = ?
      LIMIT 1`
  ).bind(parentId, shareId, studentId).first();
  return !!row;
}

// 看全班進度與答題分析的資格；通過回 null，不通過回要送出的 Response。
// 三種身分都可以看全班進度：
// (1) 儀表板金鑰(免登入，出題當下拿到的那條連結) (2) 登入的老師/超級管理員 (3) 管理者密碼(舊有用法)
async function liveViewerDenied(request, env, shareId) {
  const hasKey = await hasValidDashKey(request, env, shareId);
  const isAdminPass = adminPassMatches(request, env);
  let isTeacher = false;
  if (!hasKey && !isAdminPass) {
    const session = await verifySession(request, env);
    isTeacher = !!session && (session.role === "teacher" || session.role === "superadmin");
  }
  if (!hasKey && !isAdminPass && !isTeacher) {
    return new Response(JSON.stringify({ error: { message: "需要儀表板連結、老師帳號登入或管理者密碼" } }), {
      status: 401,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
  // 老師按過「停止監看」就讓這條金鑰連結失效(帳號/密碼身分不受影響，因為那是自己的帳號)
  if (hasKey && !isAdminPass && !isTeacher) {
    const revoked = await env.COOLDOWN_KV.get("revoke:dash:" + shareId);
    if (revoked) {
      return new Response(JSON.stringify({ error: { message: "這份測驗的監看已被停止" } }), {
        status: 403,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
  }
  return null;
}

// 全班答題分析：每題答對率、各選項人數、最需要檢討的題目（計算在 livestats.js）
async function handleLiveStats(request, env, shareId) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "GET") return json({ error: { message: "Method Not Allowed" } }, 405);
  if (!shareId || !ID_RE.test(shareId)) return json({ error: { message: "缺少或不正確的shareId" } }, 400);
  const denied = await liveViewerDenied(request, env, shareId);
  if (denied) return denied;

  const raw = await env.COOLDOWN_KV.get("share:" + shareId);
  if (!raw) return json({ error: { message: "找不到這份分享內容，可能已過期" } }, 404);
  let items = [];
  try { items = JSON.parse(raw).items || []; } catch (e) { items = []; }

  const rows = await env.DB.prepare(
    "SELECT answers FROM live_progress WHERE share_id = ? AND updated_at >= ?"
  ).bind(shareId, Date.now() - LIVE_PROGRESS_TTL_SECONDS * 1000).all();
  const parsed = (rows.results || []).map((r) => {
    try { return { answers: JSON.parse(r.answers || "[]") }; } catch (e) { return { answers: [] }; }
  });
  return json(buildStats(items, parsed));
}

// 全班成績總表（livescores.js）：權限跟 live-stats 一樣（儀表板金鑰、老師帳號、管理者密碼），學生拿不到
async function handleLiveScores(request, env, shareId) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "GET") return json({ error: { message: "Method Not Allowed" } }, 405);
  if (!shareId || !ID_RE.test(shareId)) return json({ error: { message: "缺少或不正確的shareId" } }, 400);
  const denied = await liveViewerDenied(request, env, shareId);
  if (denied) return denied;

  const raw = await env.COOLDOWN_KV.get("share:" + shareId);
  if (!raw) return json({ error: { message: "找不到這份分享內容，可能已過期" } }, 404);
  let items = [];
  try { items = JSON.parse(raw).items || []; } catch (e) { items = []; }

  const rows = await env.DB.prepare(
    "SELECT student_id, grade, class_name, seat, name, answered, total, answers, updated_at FROM live_progress WHERE share_id = ? AND updated_at >= ?"
  ).bind(shareId, Date.now() - LIVE_PROGRESS_TTL_SECONDS * 1000).all();
  const parsed = (rows.results || []).map((r) => {
    let answers = [];
    try { answers = JSON.parse(r.answers || "[]"); } catch (e) { answers = []; }
    return { studentId: r.student_id, grade: r.grade, className: r.class_name, seat: r.seat, name: r.name, answered: r.answered, total: r.total, answers, updatedAt: r.updated_at };
  });
  return json(buildScoreTable(items, parsed));
}

async function handleLiveProgressList(request, env, shareId) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }

  if (!shareId) {
    return new Response(JSON.stringify({ error: { message: "缺少shareId" } }), {
      status: 400,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  const denied = await liveViewerDenied(request, env, shareId);
  if (denied) return denied;

  // 總覽只取輕量欄位，不撈 answers（那是單人詳情視窗才要的）
  const rows = await env.DB.prepare(
    `SELECT student_id, grade, class_name, seat, name, answered, total, updated_at
       FROM live_progress WHERE share_id = ? AND updated_at >= ?
      ORDER BY updated_at DESC`
  )
    .bind(shareId, Date.now() - LIVE_PROGRESS_TTL_SECONDS * 1000)
    .all();
  const students = (rows.results || []).map((r) => ({
    studentId: r.student_id,
    grade: r.grade,
    className: r.class_name,
    seat: r.seat,
    name: r.name,
    answered: r.answered,
    total: r.total,
    updatedAt: r.updated_at,
  }));

  return new Response(JSON.stringify({ students }), {
    status: 200,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// 讀一筆即時進度，並組回前端原本就在吃的那個 JSON 形狀（studentInfo 巢狀、answers 陣列）。
// 逾期(8小時)的列視同不存在，等下一次寫入時的 DELETE 順手清掉。
async function getLiveProgressRow(env, shareId, studentId) {
  const r = await env.DB.prepare(
    `SELECT * FROM live_progress WHERE share_id = ? AND student_id = ? AND updated_at >= ?`
  )
    .bind(shareId, studentId, Date.now() - LIVE_PROGRESS_TTL_SECONDS * 1000)
    .first();
  if (!r) return null;
  let answers = [];
  try {
    answers = JSON.parse(r.answers || "[]");
  } catch (e) {
    answers = [];
  }
  return {
    shareId: r.share_id,
    studentId: r.student_id,
    studentInfo: { grade: r.grade, className: r.class_name, seat: r.seat, name: r.name },
    answered: r.answered,
    total: r.total,
    answers,
    updatedAt: r.updated_at,
  };
}

// 家長單人視角：跟/api/share、/api/result一樣是capability-URL哲學,知道shareId+studentId
// 這組組合ID才看得到,不需要額外密碼驗證。
async function handleLiveProgressGet(request, env, shareId, studentId) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (!shareId || !studentId) {
    return new Response(JSON.stringify({ error: { message: "缺少shareId或studentId" } }), {
      status: 400,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  // 學生按過「停止監看」就讓發出去的家長連結失效；老師持儀表板金鑰仍看得到(監考需求不受學生控制)
  const revoked = await env.COOLDOWN_KV.get("revoke:live:" + shareId + ":" + studentId);
  if (revoked && !(await hasValidDashKey(request, env, shareId))) {
    return new Response(JSON.stringify({ error: { message: "學生已停止分享即時監看" } }), {
      status: 403,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  const live = await getLiveProgressRow(env, shareId, studentId);
  if (!live) {
    return new Response(JSON.stringify({ error: { message: "找不到這位學生的即時進度，可能還沒開始作答或已過期(8小時)" } }), {
      status: 404,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  return new Response(JSON.stringify(live), {
    status: 200,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// 真實瀏覽人次計數：以「來源IP + 當天日期」去重，同一人同一天重整頁面不會重複累加，
// 隔天再訪問才會再算一次。計數存在既有的 COOLDOWN_KV（key 前綴 visit:）。
async function handleVisit(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const today = new Date().toISOString().slice(0, 10);
  const dedupeKey = `visited:${ip}:${today}`;
  const countKey = "visit_count";

  const alreadyVisited = await env.COOLDOWN_KV.get(dedupeKey);
  let count = parseInt((await env.COOLDOWN_KV.get(countKey)) || "0", 10);

  if (!alreadyVisited) {
    count += 1;
    await env.COOLDOWN_KV.put(countKey, String(count));
    await env.COOLDOWN_KV.put(dedupeKey, "1", { expirationTtl: 86400 });
  }

  return new Response(JSON.stringify({ count }), {
    status: 200,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// 管理者診斷用：逐一測試 GEMINI_API_KEYS 池裡每組 Key 是否有效（呼叫輕量的 models list，不耗生成額度）。
// 需帶正確的 X-Admin-Pass，回應只顯示 Key 末4碼，不洩漏完整金鑰。
async function handleKeysCheck(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }

  if (!adminPassMatches(request, env)) {
    return new Response(JSON.stringify({ error: { message: "需要管理者密碼" } }), {
      status: 401,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  const apiKeys = getApiKeys(env);
  const results = [];

  for (let i = 0; i < apiKeys.length; i++) {
    const apiKey = apiKeys[i];
    const last4 = apiKey.slice(-4);
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`
      );
      const data = await res.json();
      if (data.error) {
        results.push({ index: i, last4, ok: false, error: data.error.message });
      } else {
        results.push({ index: i, last4, ok: true });
      }
    } catch (err) {
      results.push({ index: i, last4, ok: false, error: err.message });
    }
  }

  // rotationCounter：全域輪流計數（Durable Object）；null 代表目前是退回「執行個體內輪流」
  return new Response(JSON.stringify({ total: apiKeys.length, rotationCounter: await peekKeyCounter(env), results }), {
    status: 200,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// 主池 GEMINI_API_KEYS（單組時退回 GEMINI_API_KEY）＋額外池 GEMINI_API_KEYS_EXTRA（2026-11-16，新增 key 不必讀出舊池就能加），合併後去重
function getApiKeys(env) {
  const raw = [env.GEMINI_API_KEYS || env.GEMINI_API_KEY || "", env.GEMINI_API_KEYS_EXTRA || ""].join(",");
  return [...new Set(raw.split(",").map((k) => k.trim()).filter(Boolean))];
}

async function handleGenerate(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
  }

  try {
    // 批次序號只當「是不是第一批」用，而且不信任：不是正整數一律當第 0 批（一樣要過冷卻）
    const rawBatch = parseInt(request.headers.get("X-Batch-Index") || "0", 10);
    const batchIndex = Number.isInteger(rawBatch) && rawBatch > 0 ? rawBatch : 0;
    const declared = parseInt(request.headers.get("Content-Length") || "0", 10);
    if (declared > GENERATE_MAX_BYTES) {
      return new Response(JSON.stringify({ error: { message: "上傳內容太大，請縮小檔案後再試" } }), {
        status: 413,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
    const isAdmin = adminPassMatches(request, env);
    const userApiKey = (request.headers.get("X-Gemini-Api-Key") || "").trim();
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const clientId = (request.headers.get("X-Client-Id") || "").trim();

    // 使用者自帶 Key（BYOK）時，用量算他自己的，跳過冷卻。
    // 走伺服器內建 Key 池時：第 0 批要過冷卻，通過後發給一份「後續批次額度」；
    // 後續批次（含重試）只認這份額度，不認前端自己填的批次序號。
    // 冷卻以裝置ID為主、IP為備援，避免同校/同網路多位老師互相卡到彼此的冷卻，
    // 另外加每 IP 每小時上限，擋「一直換裝置ID」洗額度。
    if (!isAdmin && !userApiKey) {
      const cooldownKey = `cooldown:${clientId || ip}`;
      const runKey = `run:${clientId || ip}`;
      const now = Date.now();
      const tooMany = (remaining) =>
        new Response(JSON.stringify({ error: { code: "COOLDOWN", remaining } }), {
          status: 429,
          headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Retry-After": String(remaining) },
        });

      if (batchIndex === 0) {
        // 訪客限次數：這裡只檢查，真的通過冷卻才扣（被冷卻擋下的重按不算一次）
        const isGuest = !(await verifySession(request, env));
        const guestKey = `guestgen:${clientId || ip}:${Math.floor((now + 8 * 3600000) / 86400000)}`;   // 以臺灣時間（UTC+8）換日;
        const guestUsed = isGuest ? parseInt((await env.COOLDOWN_KV.get(guestKey)) || "0", 10) : 0;
        if (isGuest && guestUsed >= GUEST_DAILY_GENERATE_LIMIT) {
          return new Response(JSON.stringify({ error: { code: "GUEST_LIMIT", message: "訪客模式今天的出題次數用完了，登入教師帳號就能繼續使用" } }), {
            status: 429,
            headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
          });
        }
        const lastTs = await env.COOLDOWN_KV.get(cooldownKey);
        if (lastTs) {
          const elapsed = now - parseInt(lastTs, 10);
          if (elapsed < COOLDOWN_MS) return tooMany(Math.ceil((COOLDOWN_MS - elapsed) / 1000));
        }
        const hourKey = `ipgen:${ip}:${Math.floor(now / 3600000)}`;
        const used = parseInt((await env.COOLDOWN_KV.get(hourKey)) || "0", 10);
        if (used >= GENERATE_IP_HOURLY_LIMIT) return tooMany(300);
        await env.COOLDOWN_KV.put(hourKey, String(used + 1), { expirationTtl: 3700 });
        if (isGuest) await env.COOLDOWN_KV.put(guestKey, String(guestUsed + 1), { expirationTtl: 90000 });
        await env.COOLDOWN_KV.put(cooldownKey, String(now), { expirationTtl: 60 });
        await env.COOLDOWN_KV.put(runKey, String(GENERATE_RUN_ALLOWANCE), { expirationTtl: GENERATE_RUN_TTL_SECONDS });
      } else {
        const left = parseInt((await env.COOLDOWN_KV.get(runKey)) || "0", 10);
        if (left <= 0) return tooMany(Math.ceil(COOLDOWN_MS / 1000));
        await env.COOLDOWN_KV.put(runKey, String(left - 1), { expirationTtl: GENERATE_RUN_TTL_SECONDS });
      }
    }

    const apiKeys = userApiKey ? [userApiKey] : getApiKeys(env);
    if (apiKeys.length === 0) {
      throw new Error("未提供 API Key，且伺服器未設定 GEMINI_API_KEYS / GEMINI_API_KEY（請以 wrangler secret put 設定）");
    }

    const payload = await request.json();
    // 只收前端的 contents；generationConfig 一律用伺服器自己的，不讓外人指定輸出長度或模型參數。
    // parts 只收文字與圖片／文件（inline_data），數量設上限
    if (!Array.isArray(payload.contents) || payload.contents.length === 0 || payload.contents.length > 4) {
      throw new Error("格式錯誤：缺少 contents");
    }
    for (const c of payload.contents) {
      if (!c || !Array.isArray(c.parts) || c.parts.length === 0 || c.parts.length > GENERATE_MAX_PARTS) {
        throw new Error("格式錯誤：parts 數量不正確");
      }
      for (const p of c.parts) {
        const isText = p && typeof p.text === "string";
        const isFile = p && p.inline_data && typeof p.inline_data.data === "string" && typeof p.inline_data.mime_type === "string";
        if (!isText && !isFile) throw new Error("格式錯誤：不支援的內容");
      }
    }
    const baseConfig = {
      responseMimeType: "application/json",
      // 國語注音這類要逐字查核的題目，思考太少會邊寫解析邊推翻自己（2026-11-03 注音題三個選項都對、解析自打臉），
      // 溫度也壓低讓答案穩定
      temperature: 0.4,
      // 原本8192太容易被題數多/計算解析題較長的輸出截斷,導致JSON陣列沒收尾解析失敗
      // (Steve回報「AI回傳的內容無法解析成題目格式」常出現),提高上限降低截斷機率
      maxOutputTokens: 32768,
      // gemini-3.x 是思考模型,思考用掉的 token 也算在 maxOutputTokens 裡。
      // 實測一批 10 題國語文:預設(high)思考 4804 tokens、輸出才 1699;low 降到 1571,但品質不夠
      // (注音題出現互相矛盾的解析),所以用 medium。maxOutputTokens 有 32768,不會因此截斷。
      thinkingConfig: { thinkingLevel: "medium" },
    };
    const requestBody = JSON.stringify({ contents: payload.contents, generationConfig: baseConfig });
    // 萬一某個模型不吃 thinkingConfig(例如舊模型),同一組 Key 拿掉它再試一次,不要整批失敗
    const noThinkConfig = { ...baseConfig };
    delete noThinkConfig.thinkingConfig;
    const requestBodyNoThink = JSON.stringify({ contents: payload.contents, generationConfig: noThinkConfig });

    // 回應有 200 但拿不到文字的情況(思考吃光額度被 MAX_TOKENS 截斷、被安全機制擋掉…),
    // 前端只會看到「AI回傳的內容無法解析成題目格式」。這裡先判掉,讓它換下一組 Key／模型重試。
    const extractText = (d) => {
      const parts = d?.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) return "";
      return parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("");
    };

    const callGemini = async (url, body) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return await res.json();
    };

    // 每次請求隨機挑一個起始 Key，讓多組 Key 的用量平均分散，
    // 而不是永遠先打第一組（第一組額度用完前，後面的 Key 都閒置）。
    const startIdx = await nextKeyStart(apiKeys.length, env);

    let data = null;
    let lastError = null;

    outer: for (const model of GEMINI_MODELS) {
      for (let i = 0; i < apiKeys.length; i++) {
        const apiKey = apiKeys[(startIdx + i) % apiKeys.length];
        const googleUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        try {
          let resData = await callGemini(googleUrl, requestBody);
          if (resData.error && /thinking|thinkingConfig|thinkingLevel/i.test(resData.error.message || "")) {
            resData = await callGemini(googleUrl, requestBodyNoThink);
          }
          if (resData.error) {
            lastError = resData.error;
            continue;
          }
          if (!extractText(resData)) {
            // 200 但沒有可用文字：記下 finishReason 方便日後追，然後換下一組 Key／模型
            const reason = resData?.candidates?.[0]?.finishReason || "UNKNOWN";
            lastError = { message: `模型 ${model} 回應沒有文字內容（finishReason=${reason}）` };
            continue;
          }
          data = resData;
          break outer;
        } catch (err) {
          lastError = { message: err.message };
        }
      }
    }

    if (!data) {
      return new Response(JSON.stringify({ error: lastError || { message: "所有 Key／模型皆呼叫失敗" } }), {
        status: 400,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: { message: err.message } }), {
      status: 500,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
}

// ==================== 帳號系統 (學生/家長/老師/超級管理員) ====================
// 密碼用PBKDF2雜湊(Workers runtime原生crypto.subtle支援,不需額外套件)，
// session token是HMAC-SHA256簽章的{uid,role,exp}，存在前端localStorage，
// 每次請求帶X-Session-Token header驗證(跟現有X-Admin-Pass同樣是header-based,不用cookie，
// 避免要重新設定CORS credentials)。帳號/班級/歷史資料存D1(binding DB)，關聯式查詢跟
// 50筆上限裁剪這種需要交易語意的操作，KV做不好。

function bytesToBase64(bytes) {
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function hashPassword(password, existingSaltB64) {
  const enc = new TextEncoder();
  const salt = existingSaltB64 ? base64ToBytes(existingSaltB64) : crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    keyMaterial,
    256
  );
  return { hash: bytesToBase64(new Uint8Array(bits)), salt: bytesToBase64(salt) };
}

async function verifyPassword(password, saltB64, expectedHashB64) {
  const { hash } = await hashPassword(password, saltB64);
  return hash === expectedHashB64;
}

// 帳號密碼規則（Steve 2026-11-03）：最多 16 字，只能用英文、數字和半形符號（不可中文、不可空白），不分大小寫。
// 不分大小寫的做法：註冊與改密碼一律轉小寫再存；登入時帳號轉小寫比對，密碼先用小寫試、再用原樣試
// （舊帳號的密碼可能含大寫，不能讓他們登不進去）。舊帳號若有中文或超過 16 字，只擋新註冊，不擋登入。
const CRED_MAX_LEN = 16;
const CRED_MIN_PASSWORD_LEN = 6;
const CRED_CHARS_RE = /^[!-~]+$/;
function normalizeUsername(v) {
  return String(v || "").trim().toLowerCase();
}
function normalizePassword(v) {
  return String(v || "").toLowerCase();
}
// 回傳錯誤訊息；null 代表通過。username、password 要先經過 normalize
function credentialError(username, password) {
  if (username.length > CRED_MAX_LEN) return "帳號最多 " + CRED_MAX_LEN + " 個字";
  if (!CRED_CHARS_RE.test(username)) return "帳號只能用英文、數字和符號，不能有中文或空白";
  if (password.length < CRED_MIN_PASSWORD_LEN) return "密碼至少需要" + CRED_MIN_PASSWORD_LEN + "碼";
  if (password.length > CRED_MAX_LEN) return "密碼最多 " + CRED_MAX_LEN + " 個字";
  if (!CRED_CHARS_RE.test(password)) return "密碼只能用英文、數字和符號，不能有中文或空白";
  return null;
}
// 回傳 "lower"（密碼已是小寫版）、"exact"（舊帳號，密碼是照原樣大小寫存的）、或 null（不符）
async function verifyPasswordLoose(password, saltB64, expectedHashB64) {
  const lower = normalizePassword(password);
  if (await verifyPassword(lower, saltB64, expectedHashB64)) return "lower";
  if (lower !== password && (await verifyPassword(password, saltB64, expectedHashB64))) return "exact";
  return null;
}

// 登入失敗太多次先鎖一下：密碼不分大小寫又限 16 字，強度變低，補一道擋暴力猜測。
// 以帳號為單位（不用 IP：同校共用網路會互相牽連），15 分鐘內錯 10 次就先停 15 分鐘
const LOGIN_FAIL_LIMIT = 10;
const LOGIN_FAIL_TTL_SECONDS = 15 * 60;

async function hmacSign(data, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return bytesToBase64(new Uint8Array(sig));
}

async function signToken(payloadObj, secret) {
  // 沒設 SESSION_SECRET 就拒絕簽發:空字串當金鑰等於任何人都能自簽 token(2026-11-08 對抗式審查)
  if (!secret) throw new Error("伺服器設定不完整,暫時無法登入");
  const payload = bytesToBase64(new TextEncoder().encode(JSON.stringify(payloadObj)));
  const sig = await hmacSign(payload, secret);
  return payload + "." + sig;
}

// 解出並驗證前端帶來的X-Session-Token，回傳{uid,role,exp}或null(沒登入/簽章不符/過期)
async function verifySession(request, env) {
  const token = request.headers.get("X-Session-Token") || "";
  if (!token) return null;
  const dotIdx = token.lastIndexOf(".");
  if (dotIdx === -1) return null;
  const payloadB64 = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!env.SESSION_SECRET) return null;   // 沒設金鑰一律視為沒登入,不拿空字串驗章
  const expectedSig = await hmacSign(payloadB64, env.SESSION_SECRET);
  if (sig !== expectedSig) return null;
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(base64ToBytes(payloadB64)));
  } catch (e) {
    return null;
  }
  if (!data || !data.exp || Date.now() > data.exp) return null;
  return data;
}

// 自由註冊：任何人都能選學生/家長/老師其中一種角色註冊(超級管理員不開放自助註冊，
// 避免任何人自封管理員；superadmin帳號由Steve用wrangler d1 execute手動塞一筆)。
// 老師註冊時一併建立自己的班級(班級名稱如「六年1班」全站唯一，同時當作學生加入用的班級代碼，
// 不是給老師看的內部數字ID)；學生註冊時可選填班級代碼加入，沒填之後也能在帳號頁面補填。
async function handleAuthRegister(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "POST") return json({ error: { message: "Method Not Allowed" } }, 405);

  try {
    const body = await request.json();
    const username = normalizeUsername(body.username);
    const password = normalizePassword(body.password);
    const role = String(body.role || "");
    const displayName = String(body.displayName || username).slice(0, 50);

    if (!username || !password || !["student", "parent", "teacher"].includes(role)) {
      return json({ error: { message: "請填寫帳號、密碼，並選擇學生/家長/老師其中一種角色" } }, 400);
    }
    const credErr = credentialError(username, password);
    if (credErr) return json({ error: { message: credErr } }, 400);

    const existing = await env.DB.prepare("SELECT id FROM users WHERE lower(username) = ?").bind(username).first();
    if (existing) {
      return json({ error: { message: "這個帳號名稱已經被使用" } }, 400);
    }

    let classId = null;
    let className = "";
    let customCode = "";
    if (role === "teacher") {
      // 2026-11-10：註冊表單不再問班級名稱（老師可能帶很多班，代碼才是識別）。舊用戶端還是可以帶 className。
      className = String(body.className || "").trim().slice(0, 50);
      // 2026-11-11 起班級名稱不再全站唯一（只要求同一老師不重名，新老師沒有舊班，所以這裡不用檢查）；
      // 學生加入以 classes.join_code 為準，見 classcode.js
      // 老師自訂班級代碼（選填）；沒填就由系統產一組好唸的
      if (String(body.joinCode || "").trim()) {
        const v = validateCustomCode(body.joinCode);
        if (v.error) return json({ error: { message: v.error } }, 400);
        if (!(await codeIsFree(env, v.code, null))) return json({ error: { message: "這個班級代碼已經有人用了，請換一個" } }, 400);
        customCode = v.code;
      } else if (!className) {
        // 沒填班級名稱時要先知道代碼，名稱重複才能補代碼區分
        for (let i = 0; i < 12 && !customCode; i++) {
          const c = newClassCode();
          if (await codeIsFree(env, c, null)) customCode = c;
        }
      }
      if (!className) {
        // 自動命名「<顯示名稱>的班級」；已被用走就加上代碼（班級名稱有唯一索引）
        className = (displayName + "的班級").slice(0, 50);
        const taken = await env.DB.prepare("SELECT id FROM classes WHERE name = ?").bind(className).first();
        if (taken) className = (displayName.slice(0, 30) + "的班級（" + (customCode || newClassCode()) + "）").slice(0, 50);
      }
    } else if (role === "student" && body.classCode) {
      // 班級代碼(選填)：學生可以先註冊，之後再透過 /api/auth/join-class 補填
      const cls = await findClassByCodeOrName(env, body.classCode);
      if (!cls) return json({ error: { message: "找不到這個班級代碼，請跟老師確認代碼是否正確" } }, 400);
      classId = cls.id;
    }

    // 同意《個人資料蒐集告知》：前端勾選後送版本日期（如 2026-11-05），伺服器補上時間一起存
    const privacyVersion = String(body.privacyVersion || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(privacyVersion)) {
      return json({ error: { message: "請先閱讀並勾選《個人資料蒐集告知》" } }, 400);
    }

    const { hash, salt } = await hashPassword(password);
    const now = Date.now();

    const insertUser = await env.DB.prepare(
      "INSERT INTO users (username, password_hash, salt, role, display_name, class_id, created_at, privacy_consent_at, privacy_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(username, hash, salt, role, displayName, classId, now, now, privacyVersion).run();
    const userId = insertUser.meta.last_row_id;

    if (role === "teacher") {
      classId = await insertClass(env, className, userId, now, customCode);
      await env.DB.prepare("UPDATE users SET class_id = ? WHERE id = ?").bind(classId, userId).run();
    }

    const token = await signToken({ uid: userId, role, exp: now + SESSION_TTL_SECONDS * 1000 }, env.SESSION_SECRET || "");
    const classCode = role === "teacher" && classId ? await ensureClassCode(env, classId) : null;
    const classes = role === "teacher" ? await listTeacherClasses(env, userId) : undefined;
    return json({ token, user: { id: userId, username, role, displayName, classId, className: role === "teacher" ? className : null, classCode, classes } });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

async function handleAuthLogin(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "POST") return json({ error: { message: "Method Not Allowed" } }, 405);

  try {
    const body = await request.json();
    const username = normalizeUsername(body.username).slice(0, 50);
    const password = String(body.password || "");

    const failKey = "loginfail:" + username;
    const failCount = parseInt((await env.COOLDOWN_KV.get(failKey)) || "0", 10);
    if (failCount >= LOGIN_FAIL_LIMIT) {
      return json({ error: { message: "這個帳號登入失敗次數太多，請 15 分鐘後再試" } }, 429);
    }

    // 舊資料可能有只差大小寫的帳號，全部撈出來逐一比對密碼
    const candidates = await env.DB.prepare(
      "SELECT id, username, password_hash, salt, role, display_name, class_id FROM users WHERE lower(username) = ?"
    ).bind(username).all();
    let user = null;
    let matchedBy = null;
    for (const row of candidates.results || []) {
      matchedBy = await verifyPasswordLoose(password, row.salt, row.password_hash);
      if (matchedBy) { user = row; break; }
    }
    // 舊帳號的密碼含大寫、而且這次是照原樣打對的：趁現在改存小寫版，之後就不分大小寫了
    // （雜湊只能驗證不能還原，不趁登入成功這一刻做，就永遠沒機會）
    if (user && matchedBy === "exact") {
      const migrated = await hashPassword(normalizePassword(password));
      await env.DB.prepare("UPDATE users SET password_hash = ?, salt = ? WHERE id = ?").bind(migrated.hash, migrated.salt, user.id).run();
    }

    if (!user) {
      await env.COOLDOWN_KV.put(failKey, String(failCount + 1), { expirationTtl: LOGIN_FAIL_TTL_SECONDS });
      return json({ error: { message: "帳號或密碼錯誤" } }, 401);
    }
    if (failCount > 0) await env.COOLDOWN_KV.delete(failKey);

    const now = Date.now();
    const token = await signToken({ uid: user.id, role: user.role, exp: now + SESSION_TTL_SECONDS * 1000 }, env.SESSION_SECRET || "");
    let className = null;
    if (user.class_id) {
      const cls = await env.DB.prepare("SELECT name FROM classes WHERE id = ?").bind(user.class_id).first();
      className = cls ? cls.name : null;
    }
    const classCode = user.role === "teacher" && user.class_id ? await ensureClassCode(env, user.class_id) : null;
    const classes = user.role === "teacher" ? await listTeacherClasses(env, user.id) : undefined;
    return json({
      token,
      user: { id: user.id, username: user.username, role: user.role, displayName: user.display_name, classId: user.class_id, className, classCode, classes },
    });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

// ==================== 遊戲雲端存檔 ====================
// 給「小虎乘法大冒險」這類小遊戲用：登入沿用本站帳號，存檔一人四格。
// 單格上限 200KB——遊戲存檔是純數值 JSON，正常只有幾 KB，這個上限是擋灌爆用的。
const GAME_SAVE_MAX_BYTES = 200 * 1024;
const GAME_ID_RE = /^[a-z0-9_-]{2,24}$/;

function gameIdOf(v) {
  const g = String(v || "mul99").toLowerCase();
  return GAME_ID_RE.test(g) ? g : "mul99";
}
function slotOf(v) {
  const n = Number(v) || 1;
  return Math.max(1, Math.min(4, Math.floor(n)));
}

async function handleGameSave(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  const session = await verifySession(request, env);
  if (!session) return json({ error: { message: "未登入或登入已過期" } }, 401);

  const url = new URL(request.url);

  if (request.method === "GET") {
    const game = gameIdOf(url.searchParams.get("game"));
    const slot = slotOf(url.searchParams.get("slot"));
    const row = await env.DB.prepare(
      "SELECT data, updated FROM game_saves WHERE uid = ? AND game = ? AND slot = ?"
    ).bind(session.uid, game, slot).first();
    let data = null;
    if (row) { try { data = JSON.parse(row.data); } catch (e) { data = null; } }
    return json({ game, slot, data, updated: row ? row.updated : 0 });
  }

  if (request.method === "POST") {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: { message: "格式錯誤" } }, 400); }
    if (!body || typeof body.data !== "object" || body.data === null) {
      return json({ error: { message: "缺少存檔內容" } }, 400);
    }
    const game = gameIdOf(body.game);
    const slot = slotOf(body.slot);
    const text = JSON.stringify(body.data);
    if (text.length > GAME_SAVE_MAX_BYTES) return json({ error: { message: "存檔太大" } }, 413);
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      "INSERT INTO game_saves (uid, game, slot, data, updated) VALUES (?,?,?,?,?) " +
      "ON CONFLICT(uid, game, slot) DO UPDATE SET data = excluded.data, updated = excluded.updated"
    ).bind(session.uid, game, slot, text, now).run();
    return json({ ok: true, game, slot, updated: now });
  }

  if (request.method === "DELETE") {
    const game = gameIdOf(url.searchParams.get("game"));
    const slot = slotOf(url.searchParams.get("slot"));
    await env.DB.prepare("DELETE FROM game_saves WHERE uid = ? AND game = ? AND slot = ?")
      .bind(session.uid, game, slot).run();
    return json({ ok: true });
  }

  return json({ error: { message: "不支援的方法" } }, 405);
}

// 四個存檔位的摘要，給遊戲的選角畫面用（不必把整包存檔抓下來）
async function handleGameSlots(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  const session = await verifySession(request, env);
  if (!session) return json({ error: { message: "未登入或登入已過期" } }, 401);

  const url = new URL(request.url);
  const game = gameIdOf(url.searchParams.get("game"));
  const rs = await env.DB.prepare(
    "SELECT slot, data, updated FROM game_saves WHERE uid = ? AND game = ?"
  ).bind(session.uid, game).all();

  const slots = (rs.results || []).map((r) => {
    let d = null;
    try { d = JSON.parse(r.data); } catch (e) {}
    const s = (d && d.save) || {};
    return {
      slot: r.slot, updated: r.updated,
      lv: s.lv || 1, hero: s.hero || "", pname: s.pname || "",
      gold: s.gold || 0, totalKill: s.totalKill || 0,
    };
  });
  return json({ game, slots });
}

async function handleAuthMe(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  const session = await verifySession(request, env);
  if (!session) return json({ error: { message: "未登入或登入已過期" } }, 401);

  const user = await env.DB.prepare(
    "SELECT id, username, role, display_name, class_id FROM users WHERE id = ?"
  ).bind(session.uid).first();
  if (!user) return json({ error: { message: "帳號不存在" } }, 401);

  let className = null;
  if (user.class_id) {
    const cls = await env.DB.prepare("SELECT name FROM classes WHERE id = ?").bind(user.class_id).first();
    className = cls ? cls.name : null;
  }
  const classCode = user.role === "teacher" && user.class_id ? await ensureClassCode(env, user.class_id) : null;
  const classes = user.role === "teacher" ? await listTeacherClasses(env, user.id) : undefined;

  return json({
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      displayName: user.display_name,
      classId: user.class_id,
      className,
      classCode,
      classes,
    },
  });
}

// 學生註冊時沒填班級代碼，之後想補填/更換班級用（例如轉班、註冊時還沒問到老師）
async function handleAuthJoinClass(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "POST") return json({ error: { message: "Method Not Allowed" } }, 405);

  const session = await verifySession(request, env);
  if (!session) return json({ error: { message: "未登入或登入已過期" } }, 401);
  if (session.role !== "student") return json({ error: { message: "只有學生帳號可以加入班級" } }, 403);

  try {
    const body = await request.json();
    if (!String(body.classCode || "").trim()) return json({ error: { message: "請輸入班級代碼" } }, 400);
    const cls = await findClassByCodeOrName(env, body.classCode);
    if (!cls) return json({ error: { message: "找不到這個班級代碼，請跟老師確認代碼是否正確" } }, 400);

    await env.DB.prepare("UPDATE users SET class_id = ? WHERE id = ?").bind(cls.id, session.uid).run();
    return json({ classId: cls.id, className: cls.name });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

// ==================== 班級出題歷史 (老師登入後專用，每班上限50份) ====================

async function handleHistoryCreate(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "POST") return json({ error: { message: "Method Not Allowed" } }, 405);

  const session = await verifySession(request, env);
  if (!session || session.role !== "teacher") {
    return json({ error: { message: "只有登入的老師可以存班級歷史" } }, 401);
  }

  try {
    const body = await request.json();
    const title = String(body.title || "測驗").slice(0, 200);
    const items = body.items;
    if (!Array.isArray(items) || items.length === 0) {
      return json({ error: { message: "沒有題目內容可以存" } }, 400);
    }

    // 多班：body.classId 指定存進哪個班（必須是自己的），沒帶就存進目前班
    const classId = await resolveTeacherClassId(env, session.uid, body.classId);
    if (!classId) {
      return json({ error: { message: "找不到你的班級" } }, 400);
    }
    const itemsJson = JSON.stringify(items);
    const now = Date.now();

    await env.DB.prepare(
      "INSERT INTO quiz_history (class_id, title, items_json, created_by, created_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(classId, title, itemsJson, session.uid, now).run();

    // 超過50筆自動刪最舊的,保持每班上限50份
    const countRow = await env.DB.prepare("SELECT COUNT(*) as c FROM quiz_history WHERE class_id = ?").bind(classId).first();
    if (countRow.c > HISTORY_MAX_PER_CLASS) {
      const toDelete = countRow.c - HISTORY_MAX_PER_CLASS;
      const oldest = await env.DB.prepare(
        "SELECT id FROM quiz_history WHERE class_id = ? ORDER BY created_at ASC LIMIT ?"
      ).bind(classId, toDelete).all();
      for (const row of oldest.results) {
        await env.DB.prepare("DELETE FROM quiz_history WHERE id = ?").bind(row.id).run();
      }
    }

    return json({ ok: true });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

async function handleHistoryList(request, env, url) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  const session = await verifySession(request, env);
  if (!session || session.role !== "teacher") {
    return json({ error: { message: "只有登入的老師可以查看班級歷史" } }, 401);
  }

  // ?classId=12 看指定班（必須是自己的，不是就回 404）；沒帶就看目前班
  const wanted = url ? url.searchParams.get("classId") : null;
  const classId = await resolveTeacherClassId(env, session.uid, wanted);
  if (!classId) {
    if (wanted) return json({ error: { message: "找不到這個班級" } }, 404);
    return json({ history: [] });
  }

  const rows = await env.DB.prepare(
    "SELECT id, title, items_json, created_at FROM quiz_history WHERE class_id = ? ORDER BY created_at DESC"
  ).bind(classId).all();

  const history = rows.results.map((r) => ({
    id: r.id,
    title: r.title,
    items: JSON.parse(r.items_json),
    createdAt: r.created_at,
  }));

  return json({ history });
}

async function handleHistoryDelete(request, env, idStr) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "DELETE") return json({ error: { message: "Method Not Allowed" } }, 405);

  const session = await verifySession(request, env);
  if (!session || session.role !== "teacher") {
    return json({ error: { message: "只有登入的老師可以刪除班級歷史" } }, 401);
  }

  const id = Number(idStr);
  // 這筆歷史所屬的班必須是這位老師自己的班（不限目前班，多班都能刪）
  const row = await env.DB.prepare(
    "SELECT h.class_id FROM quiz_history h JOIN classes c ON c.id = h.class_id WHERE h.id = ? AND c.teacher_id = ?"
  ).bind(id, session.uid).first();
  if (!row) {
    return json({ error: { message: "找不到這筆歷史記錄，或不屬於你的班級" } }, 404);
  }

  await env.DB.prepare("DELETE FROM quiz_history WHERE id = ?").bind(id).run();
  return json({ ok: true });
}

// ==================== 家長連結孩子帳號 ====================
// 2026-11-08 起要孩子同意:孩子登入後產生 6 位綁定碼(10 分鐘有效、用一次就作廢),
// 家長輸入綁定碼才建立連結,不能只靠猜孩子的帳號名稱。
// 之後可以在即時監看頁面選擇要看哪個孩子的作答狀況。
const BIND_CODE_TTL_SECONDS = 600;
const BIND_FAIL_LIMIT_PER_HOUR = 10;

async function handleStudentBindCode(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "POST") return json({ error: { message: "Method Not Allowed" } }, 405);

  const session = await verifySession(request, env);
  if (!session || session.role !== "student") {
    return json({ error: { message: "只有登入的學生可以產生家長綁定碼" } }, 401);
  }
  // 6 位數字,用密碼學亂數產生;撞到還沒過期的就重抽
  for (let attempt = 0; attempt < 5; attempt++) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0] % 900000 + 100000;
    const code = String(n);
    if (await env.COOLDOWN_KV.get("bindcode:" + code)) continue;
    await env.COOLDOWN_KV.put("bindcode:" + code, String(session.uid), { expirationTtl: BIND_CODE_TTL_SECONDS });
    return json({ code, expiresInSeconds: BIND_CODE_TTL_SECONDS });
  }
  return json({ error: { message: "請稍後再試一次" } }, 503);
}

async function handleParentLinkChild(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method !== "POST") return json({ error: { message: "Method Not Allowed" } }, 405);

  const session = await verifySession(request, env);
  if (!session || session.role !== "parent") {
    return json({ error: { message: "只有登入的家長可以連結孩子帳號" } }, 401);
  }

  try {
    const body = await request.json();
    const code = String(body.bindCode || "").replace(/\D/g, "");
    if (code.length !== 6) return json({ error: { message: "請輸入孩子帳號上的 6 位數綁定碼" } }, 400);

    // 防猜碼:每位家長每小時最多猜錯 10 次
    const failKey = "bindfail:" + session.uid + ":" + Math.floor(Date.now() / 3600000);
    const fails = parseInt((await env.COOLDOWN_KV.get(failKey)) || "0", 10);
    if (fails >= BIND_FAIL_LIMIT_PER_HOUR) return json({ error: { message: "輸入錯誤次數太多，請一小時後再試" } }, 429);

    const studentId = await env.COOLDOWN_KV.get("bindcode:" + code);
    const student = studentId
      ? await env.DB.prepare("SELECT id, role, display_name FROM users WHERE id = ?").bind(Number(studentId)).first()
      : null;
    if (!student || student.role !== "student") {
      await env.COOLDOWN_KV.put(failKey, String(fails + 1), { expirationTtl: 3600 });
      return json({ error: { message: "綁定碼不對或已過期，請孩子重新產生一組" } }, 404);
    }
    await env.COOLDOWN_KV.delete("bindcode:" + code);   // 一次性

    await env.DB.prepare(
      "INSERT OR IGNORE INTO parent_child_links (parent_id, student_id) VALUES (?, ?)"
    ).bind(session.uid, student.id).run();

    return json({ ok: true, displayName: student.display_name });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

async function handleParentChildren(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  const session = await verifySession(request, env);
  if (!session || session.role !== "parent") {
    return json({ error: { message: "只有登入的家長可以查看" } }, 401);
  }

  const rows = await env.DB.prepare(
    "SELECT u.id, u.username, u.display_name FROM parent_child_links l JOIN users u ON u.id = l.student_id WHERE l.parent_id = ?"
  ).bind(session.uid).all();

  return json({ children: rows.results.map((r) => ({ id: r.id, username: r.username, displayName: r.display_name })) });
}

// 家長監考式即時監看：用已連結孩子的username直接撈出他最近一筆即時進度(含每題實際作答內容)，
// 格式跟handleLiveProgressGet一樣，前端可以共用同一套渲染函式。
async function handleParentChildLive(request, env, studentUsername) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  const session = await verifySession(request, env);
  if (!session || session.role !== "parent") {
    return json({ error: { message: "只有登入的家長可以查看" } }, 401);
  }
  studentUsername = normalizeUsername(studentUsername);
  if (!studentUsername) {
    return json({ error: { message: "缺少學生帳號" } }, 400);
  }

  const link = await env.DB.prepare(
    "SELECT 1 FROM parent_child_links l JOIN users u ON u.id = l.student_id WHERE l.parent_id = ? AND lower(u.username) = ?"
  ).bind(session.uid, studentUsername).first();
  if (!link) {
    return json({ error: { message: "尚未連結這個學生帳號" } }, 403);
  }

  // 孩子最近在寫的那一份（8小時內），直接一條 SQL 問完
  const active = await env.DB.prepare(
    `SELECT share_id, student_id FROM live_progress
      WHERE lower(student_username) = ? AND updated_at >= ?
      ORDER BY updated_at DESC LIMIT 1`
  ).bind(studentUsername, Date.now() - LIVE_PROGRESS_TTL_SECONDS * 1000).first();
  if (!active) {
    return json({ error: { message: "孩子目前沒有正在作答中的測驗" } }, 404);
  }

  const live = await getLiveProgressRow(env, active.share_id, active.student_id);
  if (!live) {
    return json({ error: { message: "找不到即時進度，可能已過期(8小時)" } }, 404);
  }

  return json(live);
}

// ==================== 超級管理員後台 ====================
// 帳號列表/搜尋/手動建立/改角色/重設密碼/刪除。superadmin帳號不開放自助註冊(見handleAuthRegister的白名單)，
// 只能由既有superadmin帳號用「手動建立帳號」功能生出下一個，或Steve自己用wrangler d1 execute塞第一筆。

async function requireSuperadmin(request, env) {
  const session = await verifySession(request, env);
  if (!session || session.role !== "superadmin") return null;
  return session;
}

async function handleAdminUsersList(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  const session = await requireSuperadmin(request, env);
  if (!session) return json({ error: { message: "需要管理員登入" } }, 401);

  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();

  let rows;
  if (q) {
    const like = "%" + q + "%";
    rows = await env.DB.prepare(
      "SELECT u.id, u.username, u.role, u.display_name, u.class_id, u.created_at, c.name as class_name " +
      "FROM users u LEFT JOIN classes c ON c.id = u.class_id " +
      "WHERE u.username LIKE ? OR u.display_name LIKE ? ORDER BY u.created_at DESC"
    ).bind(like, like).all();
  } else {
    rows = await env.DB.prepare(
      "SELECT u.id, u.username, u.role, u.display_name, u.class_id, u.created_at, c.name as class_name " +
      "FROM users u LEFT JOIN classes c ON c.id = u.class_id ORDER BY u.created_at DESC"
    ).all();
  }

  const users = rows.results.map((r) => ({
    id: r.id,
    username: r.username,
    role: r.role,
    displayName: r.display_name,
    classId: r.class_id,
    className: r.class_name,
    createdAt: r.created_at,
  }));

  return json({ users });
}

// 管理員專用建立管道：跟自助註冊(handleAuthRegister)不同，這裡role可以是superadmin，
// 也不限制一人一種角色的自然限制(管理員可以幫任何人開任何角色的帳號)。
async function handleAdminUsersCreate(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  const session = await requireSuperadmin(request, env);
  if (!session) return json({ error: { message: "需要管理員登入" } }, 401);

  try {
    const body = await request.json();
    const username = normalizeUsername(body.username);
    const password = normalizePassword(body.password);
    const role = String(body.role || "");
    const displayName = String(body.displayName || username).slice(0, 50);

    if (!username || !password || !["student", "parent", "teacher", "superadmin"].includes(role)) {
      return json({ error: { message: "請填寫帳號、密碼，並選擇正確的角色" } }, 400);
    }
    const credErr = credentialError(username, password);
    if (credErr) return json({ error: { message: credErr } }, 400);

    const existing = await env.DB.prepare("SELECT id FROM users WHERE lower(username) = ?").bind(username).first();
    if (existing) return json({ error: { message: "這個帳號名稱已經被使用" } }, 400);

    let classId = null;
    let className = "";
    if (role === "teacher") {
      className = String(body.className || "").trim().slice(0, 50);
      if (!className) return json({ error: { message: "老師帳號請填寫班級名稱" } }, 400);
    }

    const { hash, salt } = await hashPassword(password);
    const now = Date.now();

    const insertUser = await env.DB.prepare(
      "INSERT INTO users (username, password_hash, salt, role, display_name, class_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(username, hash, salt, role, displayName, classId, now).run();
    const userId = insertUser.meta.last_row_id;

    if (role === "teacher") {
      classId = await insertClass(env, className, userId, now);
      await env.DB.prepare("UPDATE users SET class_id = ? WHERE id = ?").bind(classId, userId).run();
    }

    return json({ ok: true, id: userId });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

async function handleAdminUsersUpdate(request, env, idStr) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  const session = await requireSuperadmin(request, env);
  if (!session) return json({ error: { message: "需要管理員登入" } }, 401);

  const id = Number(idStr);
  const target = await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(id).first();
  if (!target) return json({ error: { message: "找不到這個帳號" } }, 404);

  try {
    const body = await request.json();
    const updates = [];
    const values = [];

    if (typeof body.displayName === "string" && body.displayName.trim()) {
      updates.push("display_name = ?");
      values.push(body.displayName.trim().slice(0, 50));
    }
    if (typeof body.role === "string" && ["student", "parent", "teacher", "superadmin"].includes(body.role)) {
      updates.push("role = ?");
      values.push(body.role);
    }
    if (typeof body.newPassword === "string" && body.newPassword) {
      const newPassword = normalizePassword(body.newPassword);
      const pwErr = credentialError("x", newPassword);
      if (pwErr) return json({ error: { message: pwErr.replace("密碼至少需要", "新密碼至少需要") } }, 400);
      const { hash, salt } = await hashPassword(newPassword);
      updates.push("password_hash = ?", "salt = ?");
      values.push(hash, salt);
    }

    if (updates.length === 0) return json({ error: { message: "沒有要更新的欄位" } }, 400);

    values.push(id);
    await env.DB.prepare("UPDATE users SET " + updates.join(", ") + " WHERE id = ?").bind(...values).run();

    return json({ ok: true });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

// 刪除帳號會連帶清理關聯資料：老師連班級+該班歷史記錄一起刪(該班學生的class_id設回NULL)，
// 家長/學生則清掉parent_child_links裡對應的連結記錄，避免留下指向已刪除帳號的孤兒資料。
async function handleAdminUsersDelete(request, env, idStr) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  const session = await requireSuperadmin(request, env);
  if (!session) return json({ error: { message: "需要管理員登入" } }, 401);

  const id = Number(idStr);
  if (id === session.uid) {
    return json({ error: { message: "不能刪除自己目前登入的帳號" } }, 400);
  }

  const target = await env.DB.prepare("SELECT id, role, class_id FROM users WHERE id = ?").bind(id).first();
  if (!target) return json({ error: { message: "找不到這個帳號" } }, 404);

  try {
    if (target.role === "teacher") {
      // 一位老師可能有多個班，全部清掉
      const owned = await env.DB.prepare("SELECT id FROM classes WHERE teacher_id = ?").bind(id).all();
      for (const cls of owned.results || []) {
        await env.DB.prepare("DELETE FROM quiz_history WHERE class_id = ?").bind(cls.id).run();
        await env.DB.prepare("UPDATE users SET class_id = NULL WHERE class_id = ?").bind(cls.id).run();
        await env.DB.prepare("DELETE FROM classes WHERE id = ?").bind(cls.id).run();
      }
    } else if (target.role === "parent") {
      await env.DB.prepare("DELETE FROM parent_child_links WHERE parent_id = ?").bind(id).run();
    } else if (target.role === "student") {
      await env.DB.prepare("DELETE FROM parent_child_links WHERE student_id = ?").bind(id).run();
    }

    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
    return json({ ok: true });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

// ==================== 原卷直上（Kami 式文件互動，AI 大腦用我們自己的） ====================
// 流程：老師上傳現成考卷影像 → Gemini 視覺自動抓每題作答區 → 老師拖拉微調 → 發分享連結
//      → 學生在原卷上作答（選擇題點選／填空打字／計算題手寫）→ 自動判選擇填空
//      → 老師批改介面按「AI 協助批改」讀手寫給建議，老師確認才算數。
//
// 權限模型沿用既有的 dashKey：建立卷子時發一把只有出題者拿得到的金鑰（KV `dashkey:<paperId>`），
// 卷子 ID 本身只夠拿來作答，不足以看答案、看全班成績、改分數。

// 影像本身不做身分驗證（跟現有分享連結同一套信任模型：拿得到連結就看得到卷子），
// 但答案、成績、批改一律要 dashKey 或老師帳號。
async function isPaperOwner(request, env, paperId) {
  if (await hasValidDashKey(request, env, paperId)) return true;
  const session = await verifySession(request, env);
  if (!session) return false;
  if (session.role === "superadmin") return true;
  if (session.role !== "teacher") return false;
  const row = await env.DB.prepare("SELECT owner_user_id FROM papers WHERE id = ?").bind(paperId).first();
  return !!row && Number(row.owner_user_id) === Number(session.uid);
}

async function getPaperRow(env, paperId) {
  if (!paperId) return null;
  const row = await env.DB.prepare("SELECT * FROM papers WHERE id = ?").bind(paperId).first();
  if (!row) return null;
  // 過期的卷子當作不存在（實體檔案由刪除流程清掉）
  if (Number(row.expires_at) < Date.now()) return null;
  return row;
}

function safeParse(text, fallback) {
  try {
    const v = JSON.parse(text);
    return v === null || v === undefined ? fallback : v;
  } catch (e) {
    return fallback;
  }
}

// 呼叫 Gemini 並要求回 JSON。沿用 /api/generate 那套「隨機起始 Key → 換 Key → 換模型」的容錯，
// 差別是這裡吃的是多模態 parts（圖片 inlineData + 文字），而且回傳的是解析後的物件。
async function geminiJson(env, parts, maxOutputTokens) {
  const apiKeys = getApiKeys(env);
  if (apiKeys.length === 0) {
    throw new Error("伺服器未設定 GEMINI_API_KEYS");
  }
  const body = JSON.stringify({
    contents: [{ parts }],
    generationConfig: {
      responseMimeType: "application/json",
      maxOutputTokens: maxOutputTokens || 8192,
      // 3.x 的 thinking token 算在 maxOutputTokens 裡，不壓就會被截斷成沒有文字的 200
      thinkingConfig: { thinkingLevel: "minimal" },
    },
  });

  const startIdx = await nextKeyStart(apiKeys.length, env);
  let lastError = null;

  for (const model of GEMINI_MODELS) {
    for (let i = 0; i < apiKeys.length; i++) {
      const apiKey = apiKeys[(startIdx + i) % apiKeys.length];
      const url = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + apiKey;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        const data = await res.json();
        if (data.error) {
          lastError = data.error;
          continue;
        }
        const textParts = data && data.candidates && data.candidates[0] && data.candidates[0].content
          ? data.candidates[0].content.parts
          : null;
        const text = Array.isArray(textParts)
          ? textParts.map((p) => (typeof p.text === "string" ? p.text : "")).join("")
          : "";
        if (!text) {
          const reason = (data && data.candidates && data.candidates[0] && data.candidates[0].finishReason) || "UNKNOWN";
          lastError = { message: "模型 " + model + " 回應沒有文字內容（finishReason=" + reason + "）" };
          continue;
        }
        // 模型偶爾會用 markdown 圍欄包起來，先剝掉再解析
        const cleaned = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
        const parsed = safeParse(cleaned, null);
        if (parsed === null) {
          lastError = { message: "AI 回傳的內容不是合法 JSON" };
          continue;
        }
        return parsed;
      } catch (err) {
        lastError = { message: err.message };
      }
    }
  }
  throw new Error((lastError && lastError.message) || "所有 Key／模型皆呼叫失敗");
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  // 一次全部丟給 fromCharCode 會在大檔案時爆堆疊，分塊處理
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// ---- 建立卷子 ----
async function handlePaperCreate(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (!env.PAPERS_R2) return json({ error: { message: "伺服器尚未開通原卷儲存空間（R2）" } }, 503);

  let body;
  try {
    body = await request.json();
  } catch (e) {
    body = {};
  }
  const title = String(body.title || "原卷測驗").slice(0, 200);
  const clientId = (request.headers.get("X-Client-Id") || "").trim();
  const session = await verifySession(request, env);
  const now = Date.now();
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const dashKey = crypto.randomUUID().replace(/-/g, "").slice(0, 16);

  try {
    await env.DB.prepare(
      "INSERT INTO papers (id, title, owner_client_id, owner_user_id, page_count, total_bytes," +
        " regions_json, answer_key_json, status, created_at, expires_at)" +
        " VALUES (?, ?, ?, ?, 0, 0, '[]', '{}', 'draft', ?, ?)"
    ).bind(id, title, clientId, session ? session.uid : null, now, now + PAPER_TTL_SECONDS * 1000).run();

    await env.COOLDOWN_KV.put("dashkey:" + id, dashKey, { expirationTtl: PAPER_TTL_SECONDS });
    return json({ id, dashKey, maxPages: PAPER_MAX_PAGES, maxBytes: PAPER_MAX_BYTES });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

// ---- 上傳一頁原卷影像（PUT，body 就是圖片本體）----
async function handlePaperPageUpload(request, env, paperId, pageStr) {
  if (!env.PAPERS_R2) return json({ error: { message: "伺服器尚未開通原卷儲存空間（R2）" } }, 503);
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子，可能已過期" } }, 404);
  if (!(await isPaperOwner(request, env, paperId))) {
    return json({ error: { message: "只有這份卷子的老師可以上傳頁面" } }, 403);
  }

  const page = parseInt(pageStr, 10);
  if (!Number.isInteger(page) || page < 1 || page > PAPER_MAX_PAGES) {
    return json({ error: { message: "頁碼必須是 1～" + PAPER_MAX_PAGES } }, 400);
  }

  const contentType = request.headers.get("Content-Type") || "image/jpeg";
  if (!/^image\//.test(contentType)) {
    return json({ error: { message: "只接受圖片格式（PDF 請在前端先轉成圖片再上傳）" } }, 400);
  }

  const buf = await request.arrayBuffer();
  const size = buf.byteLength;
  if (size === 0) return json({ error: { message: "沒有收到影像內容" } }, 400);

  // 同一頁重傳要換算差額，不能直接累加，否則老師重拍幾次就假性超額
  const key = "papers/" + paperId + "/p" + page;
  const existing = await env.PAPERS_R2.head(key);
  const prevSize = existing ? existing.size : 0;
  const newTotal = Number(paper.total_bytes) - prevSize + size;
  if (newTotal > PAPER_MAX_BYTES) {
    return json(
      { error: { message: "整份卷子上限 " + Math.round(PAPER_MAX_BYTES / 1024 / 1024) + "MB，這一頁放不下了（請降低掃描解析度或減少頁數）" } },
      413
    );
  }

  await env.PAPERS_R2.put(key, buf, { httpMetadata: { contentType } });
  const pageCount = Math.max(Number(paper.page_count), page);
  await env.DB.prepare("UPDATE papers SET page_count = ?, total_bytes = ? WHERE id = ?")
    .bind(pageCount, newTotal, paperId)
    .run();

  return json({ ok: true, page, pageCount, totalBytes: newTotal });
}

// ---- 取一頁原卷影像（學生要看，不做身分驗證，跟分享連結同一套信任模型）----
async function handlePaperPageGet(request, env, paperId, pageStr) {
  if (!env.PAPERS_R2) return json({ error: { message: "伺服器尚未開通原卷儲存空間（R2）" } }, 503);
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子，可能已過期" } }, 404);

  const page = parseInt(pageStr, 10);
  const obj = await env.PAPERS_R2.get("papers/" + paperId + "/p" + page);
  if (!obj) return json({ error: { message: "找不到這一頁" } }, 404);

  return new Response(obj.body, {
    headers: Object.assign({}, CORS_HEADERS, {
      "Content-Type": (obj.httpMetadata && obj.httpMetadata.contentType) || "image/jpeg",
      // 卷子影像上傳後就不會變（重傳等於換內容、前端會帶 cache-buster），可以放心長快取
      "Cache-Control": "public, max-age=86400",
    }),
  });
}

// ---- AI 自動抓作答區 ----
// 回傳座標一律 0~1 正規化，前端不管螢幕多寬都能還原到影像上。
// 抓不準是常態：這裡只負責給老師一個起點，微調由前端的拖拉框負責。
async function handlePaperDetect(request, env, paperId) {
  if (!env.PAPERS_R2) return json({ error: { message: "伺服器尚未開通原卷儲存空間（R2）" } }, 503);
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子，可能已過期" } }, 404);
  if (!(await isPaperOwner(request, env, paperId))) {
    return json({ error: { message: "只有這份卷子的老師可以使用自動辨識" } }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    body = {};
  }
  const page = parseInt(body.page, 10) || 1;
  const obj = await env.PAPERS_R2.get("papers/" + paperId + "/p" + page);
  if (!obj) return json({ error: { message: "找不到這一頁，請先上傳" } }, 404);

  const buf = await obj.arrayBuffer();
  const prompt = [
    "你是台灣國中小考卷的版面分析助手。這是一張考卷影像。",
    "請找出「學生需要作答的位置」，每一題一個作答區，並用影像的相對比例回報座標。",
    "",
    "回傳格式（只回 JSON 陣列，不要任何說明文字）：",
    '[{"no":"1","type":"choice","x":0.12,"y":0.21,"w":0.30,"h":0.04,"label":"第1題","options":["A","B","C","D"],"score":5}]',
    "",
    "欄位規則：",
    "- no：題號（照卷面上的編號，字串）",
    "- type：choice（選擇題／是非題）、fill（填空、單行短答）、hand（需要計算、作圖、長文，得手寫）",
    "- x,y,w,h：作答區左上角座標與寬高，全部是 0~1 之間、相對於整張影像的比例",
    "- 選擇題的作答區請框「選項那一列」或「答案格」，不要框整段題目文字",
    "- options：選擇題的選項代號陣列（例如 A B C D 或 甲乙丙丁）；非選擇題給空陣列",
    "- score：這題配分，看不出來就填 5",
    "",
    "找不到任何題目時回傳空陣列 []。寧可少框也不要框錯位置。",
  ].join("\n");

  try {
    const parsed = await geminiJson(
      env,
      [
        { text: prompt },
        {
          inlineData: {
            mimeType: (obj.httpMetadata && obj.httpMetadata.contentType) || "image/jpeg",
            data: arrayBufferToBase64(buf),
          },
        },
      ],
      8192
    );
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.regions) ? parsed.regions : [];
    const clamp = (v) => Math.min(1, Math.max(0, Number(v) || 0));
    const regions = list.slice(0, 100).map((r, i) => ({
      id: "p" + page + "q" + (i + 1) + "_" + Math.random().toString(36).slice(2, 7),
      page,
      no: String(r.no || i + 1),
      type: ["choice", "fill", "hand"].includes(r.type) ? r.type : "fill",
      x: clamp(r.x),
      y: clamp(r.y),
      w: Math.max(0.02, clamp(r.w)),
      h: Math.max(0.02, clamp(r.h)),
      label: String(r.label || "第" + (r.no || i + 1) + "題").slice(0, 60),
      options: Array.isArray(r.options) ? r.options.slice(0, 10).map((o) => String(o).slice(0, 6)) : [],
      score: Number(r.score) > 0 ? Number(r.score) : 5,
    }));
    return json({ regions, page });
  } catch (err) {
    return json({ error: { message: err.message } }, 502);
  }
}

// ---- 老師微調存檔 ----
async function handlePaperUpdate(request, env, paperId) {
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子，可能已過期" } }, 404);
  if (!(await isPaperOwner(request, env, paperId))) {
    return json({ error: { message: "只有這份卷子的老師可以修改" } }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: { message: "格式錯誤" } }, 400);
  }

  const sets = [];
  const binds = [];
  if (typeof body.title === "string") {
    sets.push("title = ?");
    binds.push(body.title.slice(0, 200));
  }
  if (Array.isArray(body.regions)) {
    sets.push("regions_json = ?");
    binds.push(JSON.stringify(body.regions.slice(0, 300)));
  }
  if (body.answerKey && typeof body.answerKey === "object") {
    sets.push("answer_key_json = ?");
    binds.push(JSON.stringify(body.answerKey));
  }
  if (body.status === "draft" || body.status === "published") {
    sets.push("status = ?");
    binds.push(body.status);
  }
  if (sets.length === 0) return json({ ok: true });

  binds.push(paperId);
  try {
    const stmt = env.DB.prepare("UPDATE papers SET " + sets.join(", ") + " WHERE id = ?");
    await stmt.bind(...binds).run();
    return json({ ok: true });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

// ---- 讀卷子資訊 ----
// 學生只拿得到題目與作答區；標準答案只在確認是老師時才附上。
async function handlePaperGet(request, env, paperId) {
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子，可能已過期或連結錯誤" } }, 404);

  const out = {
    id: paper.id,
    title: paper.title,
    pageCount: Number(paper.page_count),
    status: paper.status,
    regions: safeParse(paper.regions_json, []),
    createdAt: Number(paper.created_at),
    expiresAt: Number(paper.expires_at),
  };
  if (await isPaperOwner(request, env, paperId)) {
    out.answerKey = safeParse(paper.answer_key_json, {});
    out.isOwner = true;
  }
  return json(out);
}

async function handlePaperDelete(request, env, paperId) {
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子" } }, 404);
  if (!(await isPaperOwner(request, env, paperId))) {
    return json({ error: { message: "只有這份卷子的老師可以刪除" } }, 403);
  }
  try {
    await purgePaper(env, paperId);
    return json({ ok: true });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

// 把一份卷子的所有痕跡清乾淨：R2 的原卷影像與學生手寫圖、D1 的兩張表、KV 的 dashKey。
// 老師手動刪除與過期自動清理共用這一支,避免兩邊邏輯走鐘漏刪 R2 檔案。
async function purgePaper(env, paperId) {
  if (env.PAPERS_R2) {
    const prefixes = ["papers/" + paperId + "/", "subs/" + paperId + "/"];
    for (const prefix of prefixes) {
      let cursor;
      do {
        const listed = await env.PAPERS_R2.list({ prefix, cursor });
        if (listed.objects.length) {
          await env.PAPERS_R2.delete(listed.objects.map((o) => o.key));
        }
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
    }
  }
  await env.DB.prepare("DELETE FROM paper_submissions WHERE paper_id = ?").bind(paperId).run();
  await env.DB.prepare("DELETE FROM papers WHERE id = ?").bind(paperId).run();
  await env.COOLDOWN_KV.delete("dashkey:" + paperId);
}

// 管理者手動觸發清理(排程一天才跑一次，要驗證/急著回收空間時用這支)。
// `?dry=1` 只回報不刪；真刪**只接受 POST**——GET 是安全方法，
// 瀏覽器預取、重整、歷史紀錄都可能重打，不能讓它直接刪資料。
async function handlePapersPurge(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (!adminPassMatches(request, env)) {
    return json({ error: { message: "需要管理者密碼" } }, 403);
  }
  const params = new URL(request.url).searchParams;
  const dry = params.get("dry") === "1";
  if (!dry && request.method !== "POST") {
    return json({ error: { message: "真的執行清理請用 POST（GET 只支援 ?dry=1）" } }, 405);
  }
  try {
    if (dry) {
      const rows = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM papers WHERE expires_at IS NOT NULL AND expires_at < ?"
      )
        .bind(Date.now())
        .all();
      const orphans = params.get("orphans") === "1" ? await findOrphanObjects(env) : null;
      return json({
        dryRun: true,
        expired: (rows.results && rows.results[0] && rows.results[0].n) || 0,
        ...(orphans ? { orphanObjects: orphans.keys.length, orphanScanTruncated: orphans.truncated } : {}),
      });
    }
    const out = await purgeExpiredPapers(env);
    if (params.get("orphans") === "1") out.orphans = await purgeOrphanObjects(env);
    return json(out);
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

// Cron 觸發的過期清理。`expires_at` 到期只讓卷子讀不到(getPaperRow 回 null),
// R2 的實體影像不會自己消失,不清會把 10GB 免費額度吃光,所以要主動掃。
// R2 bucket 的生命週期規則做不到這件事:它只認物件年齡,而卷子的到期日是建立時就寫進 D1 的,
// 且 D1 那兩張表也得一起清,才不會留下讀不到卻佔位的孤兒列。
// 單次上限 200 份,避免一次 cron 跑太久;沒清完會回 truncated,隔天接著清。
async function purgeExpiredPapers(env, limit = 200) {
  const rows = await env.DB.prepare(
    "SELECT id FROM papers WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ?"
  )
    .bind(Date.now(), limit)
    .all();
  const ids = (rows.results || []).map((r) => r.id);
  let purged = 0;
  const failed = [];
  for (const id of ids) {
    try {
      await purgePaper(env, id);
      purged++;
    } catch (err) {
      failed.push(id + ": " + err.message);
    }
  }
  // 撈滿 limit 代表可能還有沒清到的,講出來,不要讓呼叫端誤以為已經清乾淨
  return { found: ids.length, purged, failed, truncated: ids.length === limit };
}

// 孤兒檔案：R2 有影像、但 D1 已經沒有對應的卷子。
// 來源是「purgePaper 刪到一半失敗」或別的管道直接刪了 D1 的列——
// 這種檔案不屬於任何卷子,purgeExpiredPapers 永遠掃不到它(它只走 D1 還有列的卷子),
// 沒有這支就會永遠佔著 R2 空間,那正是這套清理要防的事。
// 孤兒判定的緩衝期。正式環境用預設 24 小時；本地測試才用 var 覆寫成 0，
// 否則剛塞進去的測試孤兒會被緩衝擋掉，驗不到真的刪除路徑。
const ORPHAN_GRACE_MS = 86400000; // 24 小時

function orphanGraceMs(env) {
  const v = Number(env.ORPHAN_GRACE_MS);
  return Number.isFinite(v) && v >= 0 ? v : ORPHAN_GRACE_MS;
}

async function findOrphanObjects(env, maxObjects = 5000) {
  if (!env.PAPERS_R2) return { keys: [], truncated: false };
  const rows = await env.DB.prepare("SELECT id FROM papers").all();
  const alive = new Set((rows.results || []).map((r) => String(r.id)));
  const cutoff = Date.now() - orphanGraceMs(env);
  const keys = [];
  let scanned = 0;
  let truncated = false;
  for (const prefix of ["papers/", "subs/"]) {
    let cursor;
    do {
      const listed = await env.PAPERS_R2.list({ prefix, cursor });
      for (const obj of listed.objects) {
        scanned++;
        // key 長相：papers/<paperId>/p1、subs/<paperId>/<studentId>/<regionId>.png
        const paperId = obj.key.split("/")[1];
        if (!paperId || alive.has(paperId)) continue;
        // 保險：剛上傳 24 小時內的一律不動。萬一哪天出現「先寫 R2 再寫 D1」的路徑，
        // 這道緩衝可以擋掉把使用者剛上傳的東西當孤兒刪掉的慘劇。
        const uploaded = obj.uploaded ? new Date(obj.uploaded).getTime() : 0;
        if (uploaded && uploaded > cutoff) continue;
        keys.push(obj.key);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
      if (scanned >= maxObjects) { truncated = true; cursor = undefined; }
    } while (cursor);
    if (truncated) break;
  }
  return { keys, truncated };
}

async function purgeOrphanObjects(env, maxObjects = 5000) {
  const { keys, truncated } = await findOrphanObjects(env, maxObjects);
  for (let i = 0; i < keys.length; i += 100) {
    await env.PAPERS_R2.delete(keys.slice(i, i + 100));
  }
  return { deleted: keys.length, truncated };
}

// 選擇／填空的自動比對。手寫題一律不在這裡判分，交給老師（可按「AI 協助批改」拿建議）。
function autoGradeAnswer(region, given, want) {
  const norm = (s) =>
    String(s == null ? "" : s)
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "")
      .replace(/[，。、．.,]/g, "");
  if (region.type === "hand") return null;
  if (want === undefined || want === null || String(want).trim() === "") return null;
  return norm(given) === norm(want) ? 1 : 0;
}

// ---- 學生送出作答 ----
async function handlePaperSubmit(request, env, paperId) {
  if (!env.PAPERS_R2) return json({ error: { message: "伺服器尚未開通原卷儲存空間（R2）" } }, 503);
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子，可能已過期" } }, 404);

  const raw = await request.text();
  if (raw.length > SUBMIT_MAX_BYTES) {
    return json({ error: { message: "作答內容太大，請減少手寫塗鴉的範圍後再送出" } }, 413);
  }
  const body = safeParse(raw, null);
  if (!body) return json({ error: { message: "格式錯誤" } }, 400);

  const clientId = deviceClientId(request);
  const session = await verifySession(request, env);
  // 以前直接信 body.studentId：任何人填別人的 "u5" 就能蓋掉那位學生的作答（也會拿來組 R2 路徑）。
  // 現在只收「等於自己的裝置 ID 或自己的帳號代號」，其他一律退回自己的
  const requested = String(body.studentId || "").trim();
  const ownId = session ? "u" + session.uid : clientId;
  const studentId = requested && (requested === clientId || (session && requested === "u" + session.uid)) ? requested : ownId;
  if (!studentId) return json({ error: { message: "缺少學生識別碼" } }, 400);
  if (!ID_RE.test(studentId)) return json({ error: { message: "學生識別碼格式不正確" } }, 400);

  const regions = safeParse(paper.regions_json, []);
  const answerKey = safeParse(paper.answer_key_json, {});
  const given = body.answers && typeof body.answers === "object" ? body.answers : {};

  const answers = {};
  const auto = {};
  let score = 0;
  let maxScore = 0;
  let hasHand = false;

  for (const region of regions) {
    const rScore = Number(region.score) > 0 ? Number(region.score) : 0;
    maxScore += rScore;
    const a = given[region.id];
    if (!a) continue;

    if (typeof a.img === "string" && a.img.indexOf("data:image/") === 0) {
      // 手寫作答：把該作答區的塗鴉截圖存進 R2，D1 只留 key
      const b64 = a.img.split(",")[1] || "";
      const bytes = base64ToBytes(b64);
      if (bytes.length > HAND_MAX_BYTES) {
        return json({ error: { message: "第 " + region.no + " 題的手寫內容太大，請簡化後再送出" } }, 413);
      }
      const key = "subs/" + paperId + "/" + studentId + "/" + region.id + ".png";
      await env.PAPERS_R2.put(key, bytes, { httpMetadata: { contentType: "image/png" } });
      answers[region.id] = { img: key };
      hasHand = true;
      continue;
    }

    const v = String(a.v == null ? "" : a.v).slice(0, 2000);
    answers[region.id] = { v };
    const ok = autoGradeAnswer(region, v, answerKey[region.id]);
    if (ok !== null) {
      auto[region.id] = { ok, got: v, want: String(answerKey[region.id]) };
      if (ok === 1) score += rScore;
    }
  }

  const now = Date.now();
  try {
    await env.DB.prepare(
      "INSERT INTO paper_submissions" +
        " (paper_id, student_id, student_username, grade, class_name, seat, name," +
        "  answers_json, auto_json, ai_json, teacher_json, marks_json, score, max_score, status, submitted_at, updated_at)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '{}', '[]', ?, ?, 'submitted', ?, ?)" +
        " ON CONFLICT(paper_id, student_id) DO UPDATE SET" +
        "   student_username = excluded.student_username," +
        "   grade = excluded.grade, class_name = excluded.class_name," +
        "   seat = excluded.seat, name = excluded.name," +
        "   answers_json = excluded.answers_json, auto_json = excluded.auto_json," +
        "   score = excluded.score, max_score = excluded.max_score," +
        "   status = 'submitted', updated_at = excluded.updated_at"
    )
      .bind(
        paperId,
        studentId,
        session && session.username ? String(session.username) : "",
        String(body.grade || "").slice(0, 20),
        String(body.className || "").slice(0, 40),
        String(body.seat || "").slice(0, 10),
        String(body.name || "").slice(0, 40),
        JSON.stringify(answers),
        JSON.stringify(auto),
        score,
        maxScore,
        now,
        now
      )
      .run();

    return json({
      ok: true,
      score,
      maxScore,
      auto,
      // 有手寫題就老實說分數還沒算完，不要讓學生以為這是最終成績
      pending: hasHand,
    });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}

// ---- 老師端：全班作答清單 ----
async function handlePaperSubmissionList(request, env, paperId) {
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子" } }, 404);
  if (!(await isPaperOwner(request, env, paperId))) {
    return json({ error: { message: "需要老師的批改連結才能看全班成績" } }, 403);
  }
  const rows = await env.DB.prepare(
    "SELECT student_id, name, seat, class_name, grade, score, max_score, status, submitted_at, updated_at" +
      " FROM paper_submissions WHERE paper_id = ? ORDER BY seat, submitted_at"
  ).bind(paperId).all();
  return json({ submissions: rows.results || [] });
}

// ---- 單筆作答：老師看得到，學生看得到自己的，家長看得到已連結孩子的 ----
async function canReadSubmission(request, env, paperId, studentId) {
  if (await isPaperOwner(request, env, paperId)) return true;
  const clientId = deviceClientId(request);
  if (clientId && clientId === studentId) return true;
  const session = await verifySession(request, env);
  if (!session) return false;
  if ("u" + session.uid === studentId) return true;
  if (session.role === "parent") {
    const row = await env.DB.prepare(
      "SELECT 1 FROM paper_submissions s" +
        " JOIN users u ON lower(u.username) = lower(s.student_username)" +
        " JOIN parent_child_links l ON l.student_id = u.id" +
        " WHERE l.parent_id = ? AND s.paper_id = ? AND s.student_id = ? LIMIT 1"
    ).bind(session.uid, paperId, studentId).first();
    return !!row;
  }
  return false;
}

async function handlePaperSubmissionGet(request, env, paperId, studentId) {
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子" } }, 404);
  if (!(await canReadSubmission(request, env, paperId, studentId))) {
    return json({ error: { message: "沒有權限看這份作答" } }, 403);
  }
  const row = await env.DB.prepare(
    "SELECT * FROM paper_submissions WHERE paper_id = ? AND student_id = ?"
  ).bind(paperId, studentId).first();
  if (!row) return json({ error: { message: "這位學生還沒有作答紀錄" } }, 404);

  return json({
    studentId: row.student_id,
    name: row.name,
    seat: row.seat,
    className: row.class_name,
    grade: row.grade,
    answers: safeParse(row.answers_json, {}),
    auto: safeParse(row.auto_json, {}),
    ai: safeParse(row.ai_json, {}),
    teacher: safeParse(row.teacher_json, {}),
    marks: safeParse(row.marks_json, []),
    score: row.score,
    maxScore: row.max_score,
    status: row.status,
    submittedAt: Number(row.submitted_at),
    updatedAt: Number(row.updated_at),
  });
}

// ---- 學生手寫作答的截圖 ----
async function handlePaperHandGet(request, env, paperId, studentId, regionIdRaw) {
  if (!env.PAPERS_R2) return json({ error: { message: "伺服器尚未開通原卷儲存空間（R2）" } }, 503);
  if (!(await canReadSubmission(request, env, paperId, studentId))) {
    return json({ error: { message: "沒有權限看這份作答" } }, 403);
  }
  const regionId = regionIdRaw.replace(/\.png$/, "");
  const obj = await env.PAPERS_R2.get("subs/" + paperId + "/" + studentId + "/" + regionId + ".png");
  if (!obj) return json({ error: { message: "找不到這一題的手寫內容" } }, 404);
  return new Response(obj.body, {
    headers: Object.assign({}, CORS_HEADERS, {
      "Content-Type": "image/png",
      "Cache-Control": "private, max-age=600",
    }),
  });
}

// ---- AI 協助批改（老師按鈕才觸發，建議分數不會自動生效）----
// 一次把這位學生所有手寫題送給 Gemini，回建議分數與評語。Gemini 免費層每個模型每天 20 次，
// 所以刻意做成「一位學生一次呼叫」而不是「一題一次」，30 人班級批完是 30 次而不是幾百次。
async function handlePaperAiGrade(request, env, paperId, studentId) {
  if (!env.PAPERS_R2) return json({ error: { message: "伺服器尚未開通原卷儲存空間（R2）" } }, 503);
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子" } }, 404);
  if (!(await isPaperOwner(request, env, paperId))) {
    return json({ error: { message: "只有老師可以使用 AI 協助批改" } }, 403);
  }

  const row = await env.DB.prepare(
    "SELECT * FROM paper_submissions WHERE paper_id = ? AND student_id = ?"
  ).bind(paperId, studentId).first();
  if (!row) return json({ error: { message: "這位學生還沒有作答紀錄" } }, 404);

  const regions = safeParse(paper.regions_json, []);
  const answerKey = safeParse(paper.answer_key_json, {});
  const answers = safeParse(row.answers_json, {});

  const parts = [];
  const wanted = [];
  for (const region of regions) {
    const a = answers[region.id];
    if (!a || !a.img) continue;
    const obj = await env.PAPERS_R2.get(a.img);
    if (!obj) continue;
    const max = Number(region.score) > 0 ? Number(region.score) : 5;
    wanted.push({ id: region.id, no: region.no, score: max });
    parts.push({
      text:
        "以下是第 " + region.no + " 題（作答區代號 " + region.id + "，滿分 " + max + " 分" +
        (answerKey[region.id] ? "，參考答案：" + answerKey[region.id] : "，沒有提供參考答案") +
        "）的學生手寫作答：",
    });
    parts.push({ inlineData: { mimeType: "image/png", data: arrayBufferToBase64(await obj.arrayBuffer()) } });
  }

  if (wanted.length === 0) {
    return json({ error: { message: "這位學生沒有手寫題需要 AI 協助批改" } }, 400);
  }

  parts.unshift({
    text: [
      "你是台灣國中小老師的批改助手。以下是一位學生的手寫作答影像，請逐題判讀並給建議分數。",
      "",
      "注意事項：",
      "- 學生是小孩，字跡潦草是常態。看不清楚就在 comment 說明「字跡難以辨識」，不要亂猜。",
      "- 有參考答案時以參考答案為準；沒有參考答案時就依作答過程的合理性給分。",
      "- 計算題請看過程，過程對但算錯給部分分數。",
      "- comment 用繁體中文、台灣用語，寫給小學生看得懂，20 字以內，語氣鼓勵但要指出錯在哪。",
      "",
      "只回 JSON 陣列，不要任何說明文字：",
      '[{"id":"作答區代號","score":3,"comment":"步驟對，最後一步進位算錯"}]',
      "",
      "作答區代號必須原樣使用，不要自己編。",
    ].join("\n"),
  });

  try {
    const parsed = await geminiJson(env, parts, 4096);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.results) ? parsed.results : [];
    const byId = {};
    for (const w of wanted) byId[w.id] = w;
    const ai = safeParse(row.ai_json, {});
    for (const r of list) {
      const id = String(r.id || "");
      if (!byId[id]) continue;
      ai[id] = {
        score: Math.min(byId[id].score, Math.max(0, Number(r.score) || 0)),
        comment: String(r.comment || "").slice(0, 100),
      };
    }
    await env.DB.prepare("UPDATE paper_submissions SET ai_json = ?, updated_at = ? WHERE paper_id = ? AND student_id = ?")
      .bind(JSON.stringify(ai), Date.now(), paperId, studentId)
      .run();
    return json({ ok: true, ai });
  } catch (err) {
    return json({ error: { message: err.message } }, 502);
  }
}

// ---- 老師確認批改（最終分數以這裡為準）----
async function handlePaperSubmissionGrade(request, env, paperId, studentId) {
  const paper = await getPaperRow(env, paperId);
  if (!paper) return json({ error: { message: "找不到這份卷子" } }, 404);
  if (!(await isPaperOwner(request, env, paperId))) {
    return json({ error: { message: "只有老師可以批改" } }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: { message: "格式錯誤" } }, 400);
  }

  const row = await env.DB.prepare(
    "SELECT * FROM paper_submissions WHERE paper_id = ? AND student_id = ?"
  ).bind(paperId, studentId).first();
  if (!row) return json({ error: { message: "這位學生還沒有作答紀錄" } }, 404);

  const regions = safeParse(paper.regions_json, []);
  const auto = safeParse(row.auto_json, {});
  const teacher = body.teacher && typeof body.teacher === "object" ? body.teacher : safeParse(row.teacher_json, {});
  const marks = Array.isArray(body.marks) ? body.marks.slice(0, 500) : safeParse(row.marks_json, []);

  // 總分重算：老師給過分的題以老師為準，其餘用自動判分的結果
  let score = 0;
  let maxScore = 0;
  for (const region of regions) {
    const rScore = Number(region.score) > 0 ? Number(region.score) : 0;
    maxScore += rScore;
    const t = teacher[region.id];
    if (t && t.score !== undefined && t.score !== null && t.score !== "") {
      score += Math.min(rScore, Math.max(0, Number(t.score) || 0));
    } else if (auto[region.id] && auto[region.id].ok === 1) {
      score += rScore;
    }
  }

  try {
    await env.DB.prepare(
      "UPDATE paper_submissions" +
        " SET teacher_json = ?, marks_json = ?, score = ?, max_score = ?, status = ?, updated_at = ?" +
        " WHERE paper_id = ? AND student_id = ?"
    )
      .bind(
        JSON.stringify(teacher),
        JSON.stringify(marks),
        score,
        maxScore,
        body.status === "graded" ? "graded" : row.status,
        Date.now(),
        paperId,
        studentId
      )
      .run();
    return json({ ok: true, score, maxScore });
  } catch (err) {
    return json({ error: { message: err.message } }, 500);
  }
}
