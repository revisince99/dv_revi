/**
 * DV REVI — Cloudflare Worker (무료 플랜 · 보안 강화 · D1 초고속 DB 지원)
 *
 * 기능:
 * 1. GitHub Actions(네이버 검색광고 수집·계정 발견) 안전 실행 프록시 (/trigger, /status)
 * 2. Cloudflare D1(SQLite 5GB 무료) 초고속 조회·적재 (/d1/init, /d1/ingest, /d1/data, /d1/clients)
 *
 * 필수 Cloudflare Worker Secrets (Settings -> Variables and Secrets -> Type: Secret):
 *  - GITHUB_TOKEN  : Fine-grained PAT (revisince99/dv_revi Actions: Read and write)
 *  - TRIGGER_KEY   : 대시보드 설정 & GitHub Secrets(CF_TRIGGER_KEY)에 입력할 비밀번호
 *
 * 필수 D1 바인딩 (Settings -> Bindings -> Add -> D1 database):
 *  - Variable name : DB
 *  - Database      : dv-revi-db (생성한 D1 데이터베이스 선택)
 *
 * 선택 환경변수 ([vars]):
 *  - GITHUB_OWNER  : 기본값 "revisince99"
 *  - GITHUB_REPO   : 기본값 "dv_revi"
 *  - WORKFLOW_FILE : 기본값 "sync-naver-ads.yml"
 *  - ALLOWED_ORIGIN: 허용 Origin 목록 (쉼표 구분, 기본값 "https://revisince99.github.io")
 */

function parseAllowedOrigins(env) {
  const raw = String(env.ALLOWED_ORIGIN || 'https://revisince99.github.io').trim();
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

function corsHeaders(env, request) {
  const list = parseAllowedOrigins(env);
  const reqOrigin = request.headers.get('Origin') || '';
  let allowOrigin = list[0] || 'https://revisince99.github.io';
  if (list.includes('*')) {
    allowOrigin = '*';
  } else if (reqOrigin && list.includes(reqOrigin)) {
    allowOrigin = reqOrigin;
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Trigger-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  };
}

function jsonResp(data, status, env, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders(env, request),
  });
}

// Constant-time string comparison to reduce timing side-channel risk
function safeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa.length || !sb.length || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS clients (
    tab_name TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    target_roas REAL DEFAULT 300,
    daily_budget REAL DEFAULT 0,
    manager TEXT DEFAULT '',
    status TEXT DEFAULT '활성',
    alert_enabled INTEGER DEFAULT 1,
    memo TEXT DEFAULT '',
    grp TEXT DEFAULT '',
    bizmoney REAL,
    auto_sync INTEGER DEFAULT 0,
    has_customer_id INTEGER DEFAULT 0,
    customer_id_masked TEXT DEFAULT '',
    has_sheet INTEGER DEFAULT 1,
    updated_at TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS ad_stats (
    tab_name TEXT NOT NULL,
    stat_date TEXT NOT NULL,
    campaign_type TEXT NOT NULL DEFAULT '',
    campaign TEXT NOT NULL DEFAULT '',
    adgroup TEXT NOT NULL DEFAULT '',
    imp INTEGER DEFAULT 0,
    clk INTEGER DEFAULT 0,
    cost INTEGER DEFAULT 0,
    conv REAL DEFAULT 0,
    rev INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT '',
    PRIMARY KEY (tab_name, stat_date, campaign_type, campaign, adgroup)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ad_stats_date ON ad_stats (stat_date)`,
  `CREATE INDEX IF NOT EXISTS idx_ad_stats_tab_date ON ad_stats (tab_name, stat_date)`,
  `CREATE TABLE IF NOT EXISTS sync_meta (
    key TEXT PRIMARY KEY,
    value TEXT DEFAULT '',
    updated_at TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS momcafe_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ym TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT '맘카페',
    client_name TEXT NOT NULL DEFAULT '',
    cafe_name TEXT NOT NULL DEFAULT '',
    cafe_url TEXT DEFAULT '',
    work_type TEXT NOT NULL DEFAULT '게시글',
    target_count INTEGER DEFAULT 1,
    done_count INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT '예정',
    work_date TEXT DEFAULT '',
    account_nick TEXT DEFAULT '',
    keyword TEXT DEFAULT '',
    post_url TEXT DEFAULT '',
    memo TEXT DEFAULT '',
    created_at TEXT DEFAULT '',
    updated_at TEXT DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_momcafe_ym ON momcafe_tasks (ym)`,
  `CREATE TABLE IF NOT EXISTS spend_rules (
    tab_name TEXT PRIMARY KEY,
    excluded INTEGER DEFAULT 0,
    split_n REAL DEFAULT 1,
    excluded_types_json TEXT DEFAULT '[]',
    campaign_rules_json TEXT DEFAULT '{}',
    memo TEXT DEFAULT '',
    updated_at TEXT DEFAULT ''
  )`,
];

async function ensureSchema(db) {
  for (const sql of SCHEMA_STATEMENTS) {
    await db.prepare(sql).run();
  }
  try {
    await db.prepare(`ALTER TABLE clients ADD COLUMN customer_id TEXT DEFAULT ''`).run();
  } catch (_) {
    // Column already exists
  }
}

function nowIsoKst() {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  return kst.toISOString().replace('T', ' ').slice(0, 19);
}

function toNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function shiftDateIso(dateStr, deltaDays) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

async function runBatches(db, stmts, chunkSize = 80) {
  for (let i = 0; i < stmts.length; i += chunkSize) {
    await db.batch(stmts.slice(i, i + chunkSize));
  }
}

const NAVER_API_BASE = 'https://api.searchad.naver.com';
const NAVER_CAMPAIGN_TP_MAP = {
  WEB_SITE: '파워링크',
  SHOPPING: '쇼핑검색',
  BRAND_SEARCH: '브랜드검색',
  POWER_CONTENTS: '파워컨텐츠',
  PLACE: '플레이스',
  NEW_SEARCH: '신규검색',
  CATALOG: '카탈로그',
};

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function naverSign(timestamp, method, uri, secretKey) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secretKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${method.toUpperCase()}.${uri}`));
  const bytes = new Uint8Array(sigBuf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function naverApiFetch(method, uri, customerId, apiKey, secretKey, opts = {}) {
  const { params = null, body = null, rawUrl = null, asText = false, retries = 2 } = opts;
  let targetUrl = rawUrl || (NAVER_API_BASE + uri);
  if (!rawUrl && params && typeof params === 'object') {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const q = qs.toString();
    if (q) targetUrl += '?' + q;
  }
  const signUri = rawUrl ? new URL(rawUrl).pathname : uri;
  const payload = body !== null && body !== undefined ? JSON.stringify(body) : undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const ts = String(Date.now());
    const sig = await naverSign(ts, method, signUri, secretKey);
    const headers = {
      'X-Timestamp': ts,
      'X-API-KEY': apiKey,
      'X-Customer': String(customerId),
      'X-Signature': sig,
    };
    if (payload !== undefined) headers['Content-Type'] = 'application/json; charset=UTF-8';
    const res = await fetch(targetUrl, { method: method.toUpperCase(), headers, body: payload });
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await sleepMs(300 * (attempt + 1) + Math.floor(Math.random() * 200));
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`Naver API HTTP ${res.status} (${signUri}): ${text.slice(0, 220)}`);
      err.status = res.status;
      err.body = text.slice(0, 400);
      throw err;
    }
    if (asText) return text;
    if (!text.trim()) return {};
    try { return JSON.parse(text); } catch (_) { return { raw: text }; }
  }
  throw new Error('Naver API 호출 재시도 초과');
}

async function runPool(items, limit, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function mapExpMatchType(code) {
  const c = String(code ?? '').trim();
  if (c === '0' || c === '5') return '일치';
  if (c === '2') return '유사';
  if (c === '1') return '확장';
  return c ? `기타(${c})` : '기타';
}

function accumulateStatReportTsv(reportTp, tsvText, aggMap) {
  if (!tsvText) return;
  const lines = tsvText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split('\t');
    if (reportTp === 'EXPKEYWORD') {
      if (cols.length < 11) continue;
      const cid = String(cols[2] || '').trim();
      const gid = String(cols[3] || '').trim();
      const term = String(cols[4] || '').trim();
      if (!term || term === '-') continue;
      const matchType = mapExpMatchType(cols[7]);
      const imp = toNum(cols[8], 0);
      const clk = toNum(cols[9], 0);
      const cost = toNum(cols[10], 0);
      if (imp === 0 && clk === 0 && cost === 0) continue;
      const key = `${cid}\u0001${gid}\u0001${term}\u0001${matchType}`;
      let cur = aggMap.get(key);
      if (!cur) {
        cur = { cid, gid, term, matchType, imp: 0, clk: 0, cost: 0 };
        aggMap.set(key, cur);
      }
      cur.imp += imp;
      cur.clk += clk;
      cur.cost += cost;
    } else if (reportTp === 'SHOPPINGKEYWORD_DETAIL') {
      if (cols.length < 15) continue;
      const cid = String(cols[2] || '').trim();
      const gid = String(cols[3] || '').trim();
      const term = String(cols[4] || '').trim();
      if (!term || term === '-') continue;
      const imp = toNum(cols[11], 0);
      const clk = toNum(cols[12], 0);
      const cost = toNum(cols[13], 0);
      const rankSum = toNum(cols[14], 0);
      if (imp === 0 && clk === 0 && cost === 0) continue;
      const key = `${cid}\u0001${gid}\u0001${term}`;
      let cur = aggMap.get(key);
      if (!cur) {
        cur = { cid, gid, term, imp: 0, clk: 0, cost: 0, rankSum: 0 };
        aggMap.set(key, cur);
      }
      cur.imp += imp;
      cur.clk += clk;
      cur.cost += cost;
      cur.rankSum += rankSum;
    } else if (reportTp === 'SHOPPINGKEYWORD_CONVERSION_DETAIL') {
      if (cols.length < 15) continue;
      const cid = String(cols[2] || '').trim();
      const gid = String(cols[3] || '').trim();
      const term = String(cols[4] || '').trim();
      if (!term || term === '-') continue;
      const convType = String(cols[12] || '').trim();
      const cnt = toNum(cols[13], 0);
      const rev = toNum(cols[14], 0);
      if (cnt === 0 && rev === 0) continue;
      const key = `${cid}\u0001${gid}\u0001${term}`;
      let cur = aggMap.get(key);
      if (!cur) {
        cur = { cid, gid, term, conv: 0, rev: 0, totalConv: 0, totalRev: 0 };
        aggMap.set(key, cur);
      }
      if (convType === '1') {
        cur.conv += cnt;
        cur.rev += rev;
      }
      cur.totalConv += cnt;
      cur.totalRev += rev;
    } else if (reportTp === 'AD') {
      if (cols.length < 13) continue;
      const cid = String(cols[2] || '').trim();
      const gid = String(cols[3] || '').trim();
      const mediaCode = String(cols[7] || '').trim();
      const device = String(cols[8] || '').trim().toUpperCase() || 'U';
      if (!mediaCode || mediaCode === '-') continue;
      const imp = toNum(cols[9], 0);
      const clk = toNum(cols[10], 0);
      const cost = toNum(cols[11], 0);
      const rankSum = toNum(cols[12], 0);
      if (imp === 0 && clk === 0 && cost === 0) continue;
      const key = `${cid}\u0001${gid}\u0001${mediaCode}\u0001${device}`;
      let cur = aggMap.get(key);
      if (!cur) {
        cur = { cid, gid, mediaCode, device, imp: 0, clk: 0, cost: 0, rankSum: 0 };
        aggMap.set(key, cur);
      }
      cur.imp += imp;
      cur.clk += clk;
      cur.cost += cost;
      cur.rankSum += rankSum;
    } else if (reportTp === 'AD_CONVERSION') {
      if (cols.length < 13) continue;
      const cid = String(cols[2] || '').trim();
      const gid = String(cols[3] || '').trim();
      const mediaCode = String(cols[7] || '').trim();
      const device = String(cols[8] || '').trim().toUpperCase() || 'U';
      if (!mediaCode || mediaCode === '-') continue;
      const convType = String(cols[10] || '').trim();
      const cnt = toNum(cols[11], 0);
      const rev = toNum(cols[12], 0);
      if (cnt === 0 && rev === 0) continue;
      const key = `${cid}\u0001${gid}\u0001${mediaCode}\u0001${device}`;
      let cur = aggMap.get(key);
      if (!cur) {
        cur = { cid, gid, mediaCode, device, conv: 0, rev: 0, totalConv: 0, totalRev: 0 };
        aggMap.set(key, cur);
      }
      if (convType === '1') {
        cur.conv += cnt;
        cur.rev += rev;
      }
      cur.totalConv += cnt;
      cur.totalRev += rev;
    } else if (reportTp === 'CRITERION') {
      if (cols.length < 7) continue;
      const critId = String(cols[2] || '').trim();
      const tilde = critId.indexOf('~');
      if (tilde <= 0) continue;
      const gid = critId.slice(0, tilde);
      const code = critId.slice(tilde + 1).toUpperCase();
      let dim = '';
      if (code.startsWith('GN')) dim = 'gender';
      else if (code.startsWith('AG')) dim = 'age';
      else continue;
      const device = String(cols[3] || '').trim().toUpperCase() || 'U';
      const imp = toNum(cols[4], 0);
      const clk = toNum(cols[5], 0);
      const cost = toNum(cols[6], 0);
      if (imp === 0 && clk === 0 && cost === 0) continue;
      const key = `${gid}\u0001${dim}\u0001${code}\u0001${device}`;
      let cur = aggMap.get(key);
      if (!cur) {
        cur = { gid, dim, code, device, imp: 0, clk: 0, cost: 0 };
        aggMap.set(key, cur);
      }
      cur.imp += imp;
      cur.clk += clk;
      cur.cost += cost;
    } else if (reportTp === 'CRITERION_CONVERSION') {
      if (cols.length < 8) continue;
      const critId = String(cols[2] || '').trim();
      const tilde = critId.indexOf('~');
      if (tilde <= 0) continue;
      const gid = critId.slice(0, tilde);
      const code = critId.slice(tilde + 1).toUpperCase();
      let dim = '';
      if (code.startsWith('GN')) dim = 'gender';
      else if (code.startsWith('AG')) dim = 'age';
      else continue;
      const device = String(cols[3] || '').trim().toUpperCase() || 'U';
      const convType = String(cols[5] || '').trim();
      const cnt = toNum(cols[6], 0);
      const rev = toNum(cols[7], 0);
      if (cnt === 0 && rev === 0) continue;
      const key = `${gid}\u0001${dim}\u0001${code}\u0001${device}`;
      let cur = aggMap.get(key);
      if (!cur) {
        cur = { gid, dim, code, device, conv: 0, rev: 0, totalConv: 0, totalRev: 0 };
        aggMap.set(key, cur);
      }
      if (convType === '1') {
        cur.conv += cnt;
        cur.rev += rev;
      }
      cur.totalConv += cnt;
      cur.totalRev += rev;
    }
  }
}

function parseMasterMediaTsv(tsvText) {
  const map = {};
  if (!tsvText) return map;
  const lines = tsvText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split('\t');
    if (cols.length < 10) continue;
    const id = String(cols[1] || '').trim();
    const name = String(cols[2] || '').trim();
    if (!id || !name) continue;
    map[id] = {
      name,
      url: String(cols[3] || '').trim(),
      isNaver: String(cols[4] || '').trim() === '1' || String(cols[4] || '').trim().toUpperCase() === 'Y',
      isPc: String(cols[6] || '').trim() === '1' || String(cols[6] || '').trim().toUpperCase() === 'Y',
      isMobile: String(cols[7] || '').trim() === '1' || String(cols[7] || '').trim().toUpperCase() === 'Y',
      isSearch: String(cols[8] || '').trim() === '1' || String(cols[8] || '').trim().toUpperCase() === 'Y',
      isContents: String(cols[9] || '').trim() === '1' || String(cols[9] || '').trim().toUpperCase() === 'Y',
    };
  }
  return map;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env, request) });
    }

    const url = new URL(request.url);
    const owner = env.GITHUB_OWNER || 'revisince99';
    const repo = env.GITHUB_REPO || 'dv_revi';
    const workflow = env.WORKFLOW_FILE || 'sync-naver-ads.yml';
    const ghToken = String(env.GITHUB_TOKEN || '').trim();
    const triggerKey = String(env.TRIGGER_KEY || '').trim();
    const naverApiKey = String(env.NAVER_API_KEY || '').trim();
    const naverSecretKey = String(env.NAVER_SECRET_KEY || '').trim();
    const db = env.DB || null;

    if (url.pathname === '/' || url.pathname === '/health') {
      if (request.method !== 'GET') {
        return jsonResp({ ok: false, error: 'Method Not Allowed' }, 405, env, request);
      }
      return jsonResp({
        ok: true,
        service: 'dv-revi-sync-worker',
        repo: `${owner}/${repo}`,
        workflow,
        tokenConfigured: Boolean(ghToken),
        keyRequired: Boolean(triggerKey),
        d1Configured: Boolean(db),
        naverConfigured: Boolean(naverApiKey && naverSecretKey),
        originRestricted: !parseAllowedOrigins(env).includes('*'),
      }, 200, env, request);
    }

    // Fail-closed: refuse requests if TRIGGER_KEY is not configured
    if (!triggerKey) {
      return jsonResp({ ok: false, error: '보안상 Worker Secret에 TRIGGER_KEY를 반드시 설정해야 합니다.' }, 500, env, request);
    }

    const gotKey = String(request.headers.get('X-Trigger-Key') || '').trim();
    if (!safeEqual(gotKey, triggerKey)) {
      return jsonResp({ ok: false, error: '인증 키(TRIGGER_KEY)가 일치하지 않습니다.' }, 401, env, request);
    }

    // =========================================================
    // Cloudflare D1 endpoints (/d1/init, /d1/clients, /d1/ingest, /d1/data)
    // =========================================================
    if (url.pathname.startsWith('/d1/')) {
      if (!db) {
        return jsonResp({ ok: false, error: 'D1 데이터베이스 바인딩(DB)이 아직 설정되지 않았습니다.' }, 500, env, request);
      }

      try {
        // POST /d1/init — 테이블 생성 (자동 실행되지만 수동 초기화도 지원)
        if (request.method === 'POST' && url.pathname === '/d1/init') {
          await ensureSchema(db);
          return jsonResp({ ok: true, message: 'D1 스키마 초기화 완료' }, 200, env, request);
        }

        // POST /d1/clients — _설정 업체 메타 일괄 upsert
        if (request.method === 'POST' && url.pathname === '/d1/clients') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          const clients = Array.isArray(body.clients) ? body.clients : [];
          const nowStr = nowIsoKst();
          const stmts = clients
            .filter(c => c && (c.tabName || c.name))
            .map(c => {
              const tab = String(c.tabName || c.name).trim();
              const cid = String(c.customerId || '').replace(/[^\d]/g, '');
              const hasCid = c.hasCustomerId !== undefined ? Boolean(c.hasCustomerId) : Boolean(cid);
              const masked = c.customerIdMasked !== undefined
                ? String(c.customerIdMasked || '')
                : (cid ? ('****' + cid.slice(-4)) : '');
              const bm = (c.bizmoney === null || c.bizmoney === undefined || c.bizmoney === '') ? null : toNum(c.bizmoney, null);
              return db.prepare(`
                INSERT INTO clients (
                  tab_name, name, target_roas, daily_budget, manager, status,
                  alert_enabled, memo, grp, bizmoney, auto_sync, has_customer_id,
                  customer_id_masked, customer_id, has_sheet, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(tab_name) DO UPDATE SET
                  name = excluded.name,
                  target_roas = excluded.target_roas,
                  daily_budget = excluded.daily_budget,
                  manager = excluded.manager,
                  status = excluded.status,
                  alert_enabled = excluded.alert_enabled,
                  memo = excluded.memo,
                  grp = excluded.grp,
                  bizmoney = COALESCE(excluded.bizmoney, clients.bizmoney),
                  auto_sync = excluded.auto_sync,
                  has_customer_id = CASE WHEN excluded.has_customer_id = 1 THEN 1 ELSE clients.has_customer_id END,
                  customer_id_masked = CASE WHEN excluded.customer_id_masked != '' THEN excluded.customer_id_masked ELSE clients.customer_id_masked END,
                  customer_id = CASE WHEN excluded.customer_id != '' THEN excluded.customer_id ELSE clients.customer_id END,
                  has_sheet = excluded.has_sheet,
                  updated_at = excluded.updated_at
              `).bind(
                tab,
                String(c.name || tab).trim(),
                toNum(c.targetRoas, 300) || 300,
                toNum(c.dailyBudget, 0),
                String(c.manager || '').trim(),
                String(c.status || '활성').trim() || '활성',
                c.alertEnabled === false ? 0 : 1,
                String(c.memo || '').trim(),
                String(c.group || '').trim(),
                bm,
                c.autoSync ? 1 : 0,
                hasCid ? 1 : 0,
                masked,
                cid,
                c.hasSheet === false ? 0 : 1,
                nowStr
              );
            });
          if (stmts.length) await runBatches(db, stmts, 60);
          return jsonResp({ ok: true, upserted: stmts.length, updatedAt: nowStr }, 200, env, request);
        }

        // POST /d1/ingest — 특정 업체 성과 행(rows) + bizmoney upsert
        // Body: { tabName, name?, bizmoney?, rows: [[date, type, camp, grp, imp, clk, cost, conv, rev], ...] }
        if (request.method === 'POST' && url.pathname === '/d1/ingest') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          const tabName = String(body.tabName || '').trim();
          if (!tabName) {
            return jsonResp({ ok: false, error: 'tabName이 필요합니다.' }, 400, env, request);
          }
          const rows = Array.isArray(body.rows) ? body.rows : [];
          const nowStr = nowIsoKst();

          if (body.bizmoney !== undefined && body.bizmoney !== null) {
            await db.prepare(`
              INSERT INTO clients (tab_name, name, bizmoney, updated_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(tab_name) DO UPDATE SET
                bizmoney = excluded.bizmoney,
                updated_at = excluded.updated_at
            `).bind(tabName, String(body.name || tabName).trim(), toNum(body.bizmoney, 0), nowStr).run();
          }

          if (rows.length > 0) {
            const stmts = rows
              .filter(r => Array.isArray(r) && r.length >= 9 && /^\d{4}-\d{2}-\d{2}$/.test(String(r[0] || '')))
              .map(r => db.prepare(`
                INSERT INTO ad_stats (
                  tab_name, stat_date, campaign_type, campaign, adgroup,
                  imp, clk, cost, conv, rev, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(tab_name, stat_date, campaign_type, campaign, adgroup) DO UPDATE SET
                  imp = excluded.imp,
                  clk = excluded.clk,
                  cost = excluded.cost,
                  conv = excluded.conv,
                  rev = excluded.rev,
                  updated_at = excluded.updated_at
              `).bind(
                tabName,
                String(r[0]),
                String(r[1] || ''),
                String(r[2] || ''),
                String(r[3] || ''),
                Math.round(toNum(r[4], 0)),
                Math.round(toNum(r[5], 0)),
                Math.round(toNum(r[6], 0)),
                toNum(r[7], 0),
                Math.round(toNum(r[8], 0)),
                nowStr
              ));
            if (stmts.length) await runBatches(db, stmts, 80);
          }

          await db.prepare(`
            INSERT INTO sync_meta (key, value, updated_at) VALUES ('last_ingest_at', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `).bind(nowStr, nowStr).run();

          return jsonResp({ ok: true, tabName, ingested: rows.length, updatedAt: nowStr }, 200, env, request);
        }

        // GET /d1/data?days=60 — 대시보드 초고속 번들 조회
        if (request.method === 'GET' && url.pathname === '/d1/data') {
          await ensureSchema(db);
          const days = Math.max(7, Math.min(180, Math.floor(Number(url.searchParams.get('days')) || 60)));
          const maxRow = await db.prepare(`SELECT MAX(stat_date) AS max_d FROM ad_stats`).first();
          const maxDate = maxRow && maxRow.max_d ? String(maxRow.max_d) : '';
          const minCut = maxDate ? shiftDateIso(maxDate, -(days - 1)) : '';

          const clientRes = await db.prepare(`SELECT * FROM clients ORDER BY name ASC`).all();
          const metaRow = await db.prepare(`SELECT value FROM sync_meta WHERE key = 'last_ingest_at'`).first();
          const updatedAt = (metaRow && metaRow.value) ? String(metaRow.value) : nowIsoKst();

          const cfgMap = {};
          const configClients = (clientRes.results || []).map(c => {
            const obj = {
              tabName: String(c.tab_name),
              name: String(c.name || c.tab_name),
              targetRoas: toNum(c.target_roas, 300),
              dailyBudget: toNum(c.daily_budget, 0),
              manager: String(c.manager || ''),
              status: String(c.status || '활성'),
              alertEnabled: Number(c.alert_enabled) !== 0,
              memo: String(c.memo || ''),
              group: String(c.grp || ''),
              bizmoney: (c.bizmoney === null || c.bizmoney === undefined) ? null : toNum(c.bizmoney, 0),
              autoSync: Number(c.auto_sync) === 1,
              hasCustomerId: Number(c.has_customer_id) === 1,
              customerIdMasked: String(c.customer_id_masked || ''),
              hasSheet: Number(c.has_sheet) !== 0,
            };
            cfgMap[obj.tabName] = obj;
            return obj;
          });

          const rowsByClient = {};
          const datesSet = new Set();
          const clientDateBounds = {};
          let totalRows = 0;

          if (maxDate) {
            const statsRes = await db.prepare(`
              SELECT tab_name, stat_date, campaign_type, campaign, adgroup, imp, clk, cost, conv, rev
              FROM ad_stats
              WHERE stat_date >= ? AND stat_date <= ?
              ORDER BY stat_date ASC
            `).bind(minCut, maxDate).all();

            for (const r of (statsRes.results || [])) {
              const tab = String(r.tab_name);
              const d = String(r.stat_date);
              if (!rowsByClient[tab]) rowsByClient[tab] = [];
              rowsByClient[tab].push([
                d,
                String(r.campaign_type || ''),
                String(r.campaign || ''),
                String(r.adgroup || ''),
                Number(r.imp) || 0,
                Number(r.clk) || 0,
                Number(r.cost) || 0,
                Number(r.conv) || 0,
                Number(r.rev) || 0,
              ]);
              datesSet.add(d);
              totalRows++;
              let b = clientDateBounds[tab];
              if (!b) {
                b = { min: d, max: d, dates: new Set() };
                clientDateBounds[tab] = b;
              }
              if (d < b.min) b.min = d;
              if (d > b.max) b.max = d;
              b.dates.add(d);
            }
          }

          const allDates = Array.from(datesSet).sort();
          const clients = Object.keys(rowsByClient).sort().map(tab => {
            const cfg = cfgMap[tab] || {
              tabName: tab,
              name: tab,
              targetRoas: 300,
              dailyBudget: 0,
              manager: '',
              status: '활성',
              alertEnabled: true,
              memo: '',
              group: '',
              bizmoney: null,
              autoSync: false,
              hasCustomerId: false,
              customerIdMasked: '',
            };
            const b = clientDateBounds[tab];
            return {
              ...cfg,
              rowCount: rowsByClient[tab].length,
              dateCount: b ? b.dates.size : 0,
              minDate: b ? b.min : '',
              maxDate: b ? b.max : '',
            };
          });

          return jsonResp({
            ok: true,
            source: 'd1',
            updatedAt,
            totalRows,
            minDate: allDates[0] || '',
            maxDate: allDates[allDates.length - 1] || '',
            dates: allDates,
            clients,
            configClients,
            rowsByClient,
          }, 200, env, request);
        }

        // GET /d1/momcafe?ym=YYYY-MM — 월별 맘카페(바이럴) 작업 목록 조회
        if (request.method === 'GET' && url.pathname === '/d1/momcafe') {
          await ensureSchema(db);
          const ym = String(url.searchParams.get('ym') || '').trim();
          const hasYm = /^\d{4}-\d{2}$/.test(ym);
          const tasksRes = hasYm
            ? await db.prepare(`SELECT * FROM momcafe_tasks WHERE ym = ? ORDER BY CASE status WHEN '진행중' THEN 1 WHEN '예정' THEN 2 WHEN '검수중' THEN 3 WHEN '완료' THEN 4 ELSE 5 END, client_name ASC, cafe_name ASC, id DESC`).bind(ym).all()
            : await db.prepare(`SELECT * FROM momcafe_tasks ORDER BY ym DESC, id DESC LIMIT 1000`).all();
          const monthsRes = await db.prepare(`SELECT DISTINCT ym FROM momcafe_tasks ORDER BY ym DESC`).all();
          const months = (monthsRes.results || []).map(r => String(r.ym)).filter(Boolean);
          const tasks = (tasksRes.results || []).map(r => ({
            id: Number(r.id),
            ym: String(r.ym || ''),
            channel: String(r.channel || '맘카페'),
            clientName: String(r.client_name || ''),
            cafeName: String(r.cafe_name || ''),
            cafeUrl: String(r.cafe_url || ''),
            workType: String(r.work_type || '게시글'),
            targetCount: Math.max(0, Math.round(toNum(r.target_count, 1))),
            doneCount: Math.max(0, Math.round(toNum(r.done_count, 0))),
            status: String(r.status || '예정'),
            workDate: String(r.work_date || ''),
            accountNick: String(r.account_nick || ''),
            keyword: String(r.keyword || ''),
            postUrl: String(r.post_url || ''),
            memo: String(r.memo || ''),
            createdAt: String(r.created_at || ''),
            updatedAt: String(r.updated_at || ''),
          }));
          return jsonResp({ ok: true, ym: hasYm ? ym : '', months, tasks }, 200, env, request);
        }

        // POST /d1/momcafe — 맘카페 작업 추가 또는 수정 (id 있으면 UPDATE, 없으면 INSERT)
        if (request.method === 'POST' && url.pathname === '/d1/momcafe') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          const ym = String(body.ym || '').trim();
          if (!/^\d{4}-\d{2}$/.test(ym)) {
            return jsonResp({ ok: false, error: '유효한 월(YYYY-MM)이 필요합니다.' }, 400, env, request);
          }
          const cafeName = String(body.cafeName || '').trim();
          const clientName = String(body.clientName || '').trim();
          if (!cafeName && !clientName) {
            return jsonResp({ ok: false, error: '업체명 또는 카페명을 입력해 주세요.' }, 400, env, request);
          }
          const channel = String(body.channel || '맘카페').trim() || '맘카페';
          const cafeUrl = String(body.cafeUrl || '').trim();
          const workType = String(body.workType || '게시글').trim() || '게시글';
          const targetCount = Math.max(0, Math.round(toNum(body.targetCount, 1)));
          const doneCount = Math.max(0, Math.round(toNum(body.doneCount, 0)));
          const status = String(body.status || '예정').trim() || '예정';
          const workDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.workDate || '').trim()) ? String(body.workDate).trim() : '';
          const accountNick = String(body.accountNick || '').trim();
          const keyword = String(body.keyword || '').trim();
          const postUrl = String(body.postUrl || '').trim();
          const memo = String(body.memo || '').trim();
          const nowStr = nowIsoKst();
          const id = body.id ? Math.floor(Number(body.id)) : 0;

          if (id > 0) {
            await db.prepare(`
              UPDATE momcafe_tasks SET
                ym = ?, channel = ?, client_name = ?, cafe_name = ?, cafe_url = ?,
                work_type = ?, target_count = ?, done_count = ?, status = ?,
                work_date = ?, account_nick = ?, keyword = ?, post_url = ?, memo = ?, updated_at = ?
              WHERE id = ?
            `).bind(
              ym, channel, clientName, cafeName, cafeUrl,
              workType, targetCount, doneCount, status,
              workDate, accountNick, keyword, postUrl, memo, nowStr, id
            ).run();
            return jsonResp({
              ok: true,
              task: { id, ym, channel, clientName, cafeName, cafeUrl, workType, targetCount, doneCount, status, workDate, accountNick, keyword, postUrl, memo, updatedAt: nowStr },
            }, 200, env, request);
          }

          const ins = await db.prepare(`
            INSERT INTO momcafe_tasks (
              ym, channel, client_name, cafe_name, cafe_url,
              work_type, target_count, done_count, status,
              work_date, account_nick, keyword, post_url, memo, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            ym, channel, clientName, cafeName, cafeUrl,
            workType, targetCount, doneCount, status,
            workDate, accountNick, keyword, postUrl, memo, nowStr, nowStr
          ).run();
          const newId = Number(ins.meta && ins.meta.last_row_id ? ins.meta.last_row_id : 0);
          return jsonResp({
            ok: true,
            task: { id: newId, ym, channel, clientName, cafeName, cafeUrl, workType, targetCount, doneCount, status, workDate, accountNick, keyword, postUrl, memo, createdAt: nowStr, updatedAt: nowStr },
          }, 200, env, request);
        }

        // POST /d1/momcafe/delete — 맘카페 작업 삭제
        if (request.method === 'POST' && url.pathname === '/d1/momcafe/delete') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          const id = Math.floor(Number(body.id) || 0);
          if (id <= 0) {
            return jsonResp({ ok: false, error: '유효한 작업 ID가 필요합니다.' }, 400, env, request);
          }
          await db.prepare(`DELETE FROM momcafe_tasks WHERE id = ?`).bind(id).run();
          return jsonResp({ ok: true, deletedId: id }, 200, env, request);
        }

        // POST /d1/momcafe/clone — 이전 월 목록을 대상 월로 복제 (진행 수량/상태/URL 초기화)
        if (request.method === 'POST' && url.pathname === '/d1/momcafe/clone') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          const fromYm = String(body.fromYm || '').trim();
          const toYm = String(body.toYm || '').trim();
          if (!/^\d{4}-\d{2}$/.test(fromYm) || !/^\d{4}-\d{2}$/.test(toYm) || fromYm === toYm) {
            return jsonResp({ ok: false, error: '유효한 원본/대상 월(YYYY-MM)을 지정해 주세요.' }, 400, env, request);
          }
          const srcRes = await db.prepare(`SELECT * FROM momcafe_tasks WHERE ym = ? ORDER BY id ASC`).bind(fromYm).all();
          const srcRows = srcRes.results || [];
          if (!srcRows.length) {
            return jsonResp({ ok: false, error: `${fromYm}에 복제할 작업이 없습니다.` }, 400, env, request);
          }
          const dstRes = await db.prepare(`SELECT channel, client_name, cafe_name, work_type, keyword FROM momcafe_tasks WHERE ym = ?`).bind(toYm).all();
          const existingKeys = new Set((dstRes.results || []).map(r => `${r.channel}|${r.client_name}|${r.cafe_name}|${r.work_type}|${r.keyword}`));
          const nowStr = nowIsoKst();
          const stmts = [];
          for (const r of srcRows) {
            const k = `${r.channel}|${r.client_name}|${r.cafe_name}|${r.work_type}|${r.keyword}`;
            if (existingKeys.has(k)) continue;
            existingKeys.add(k);
            stmts.push(db.prepare(`
              INSERT INTO momcafe_tasks (
                ym, channel, client_name, cafe_name, cafe_url,
                work_type, target_count, done_count, status,
                work_date, account_nick, keyword, post_url, memo, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '예정', '', ?, ?, '', ?, ?, ?)
            `).bind(
              toYm,
              String(r.channel || '맘카페'),
              String(r.client_name || ''),
              String(r.cafe_name || ''),
              String(r.cafe_url || ''),
              String(r.work_type || '게시글'),
              Math.max(0, Math.round(toNum(r.target_count, 1))),
              String(r.account_nick || ''),
              String(r.keyword || ''),
              String(r.memo || ''),
              nowStr,
              nowStr
            ));
          }
          if (stmts.length) await runBatches(db, stmts, 60);
          return jsonResp({ ok: true, fromYm, toYm, cloned: stmts.length, skipped: srcRows.length - stmts.length }, 200, env, request);
        }

        // GET /d1/spend-rules — 월 광고비 정산 규칙 조회 (업체 제외, 1/N 분배, 광고유형/캠페인별 설정)
        if (request.method === 'GET' && url.pathname === '/d1/spend-rules') {
          await ensureSchema(db);
          const res = await db.prepare(`SELECT * FROM spend_rules ORDER BY tab_name ASC`).all();
          const rules = {};
          for (const r of (res.results || [])) {
            let excludedTypes = [];
            let campaignRules = {};
            try { excludedTypes = JSON.parse(String(r.excluded_types_json || '[]')); } catch (_) { excludedTypes = []; }
            try { campaignRules = JSON.parse(String(r.campaign_rules_json || '{}')); } catch (_) { campaignRules = {}; }
            const tab = String(r.tab_name);
            rules[tab] = {
              tabName: tab,
              excluded: Number(r.excluded) === 1,
              splitN: Math.max(0.1, toNum(r.split_n, 1) || 1),
              excludedTypes: Array.isArray(excludedTypes) ? excludedTypes : [],
              campaignRules: (campaignRules && typeof campaignRules === 'object' && !Array.isArray(campaignRules)) ? campaignRules : {},
              memo: String(r.memo || ''),
              updatedAt: String(r.updated_at || ''),
            };
          }
          return jsonResp({ ok: true, rules }, 200, env, request);
        }

        // POST /d1/spend-rules — 월 광고비 정산 규칙 저장 (단건 rule 또는 다건 rules, reset:true 지원)
        if (request.method === 'POST' && url.pathname === '/d1/spend-rules') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          if (body.reset === true) {
            await db.prepare(`DELETE FROM spend_rules`).run();
            return jsonResp({ ok: true, reset: true }, 200, env, request);
          }
          const incoming = Array.isArray(body.rules)
            ? body.rules
            : (body.rule ? [body.rule] : []);
          const nowStr = nowIsoKst();
          const stmts = incoming
            .filter(r => r && String(r.tabName || '').trim())
            .map(r => {
              const tab = String(r.tabName).trim();
              const excluded = r.excluded ? 1 : 0;
              const splitN = Math.max(0.1, Math.min(100, toNum(r.splitN, 1) || 1));
              const exTypes = Array.isArray(r.excludedTypes) ? r.excludedTypes.map(String) : [];
              const campRules = (r.campaignRules && typeof r.campaignRules === 'object' && !Array.isArray(r.campaignRules)) ? r.campaignRules : {};
              const memo = String(r.memo || '').trim();
              return db.prepare(`
                INSERT INTO spend_rules (tab_name, excluded, split_n, excluded_types_json, campaign_rules_json, memo, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(tab_name) DO UPDATE SET
                  excluded = excluded.excluded,
                  split_n = excluded.split_n,
                  excluded_types_json = excluded.excluded_types_json,
                  campaign_rules_json = excluded.campaign_rules_json,
                  memo = excluded.memo,
                  updated_at = excluded.updated_at
              `).bind(tab, excluded, splitN, JSON.stringify(exTypes), JSON.stringify(campRules), memo, nowStr);
            });
          if (stmts.length) await runBatches(db, stmts, 60);
          return jsonResp({ ok: true, upserted: stmts.length, updatedAt: nowStr }, 200, env, request);
        }

        return jsonResp({ ok: false, error: '지원하지 않는 D1 경로입니다.' }, 404, env, request);
      } catch (err) {
        return jsonResp({ ok: false, error: 'D1 오류: ' + String(err && err.message ? err.message : err) }, 500, env, request);
      }
    }

    // =========================================================
    // Naver Search Ads On-Demand Proxy (/naver/*)
    // - 파워링크 등록 키워드 + EXPKEYWORD(일치/확장/유사)
    // - 쇼핑검색 검색어(SHOPPINGKEYWORD_DETAIL + CONVERSION_DETAIL)
    // =========================================================
    if (url.pathname.startsWith('/naver/')) {
      if (!naverApiKey || !naverSecretKey) {
        return jsonResp({
          ok: false,
          code: 'NAVER_KEY_MISSING',
          error: 'Cloudflare Worker Secret에 NAVER_API_KEY 및 NAVER_SECRET_KEY가 설정되지 않았습니다.',
        }, 503, env, request);
      }

      try {
        const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
        let customerId = String(body.customerId || url.searchParams.get('customerId') || '').trim();
        const tabName = String(body.tabName || url.searchParams.get('tabName') || '').trim();
        if (!/^\d{3,15}$/.test(customerId) && tabName && db) {
          await ensureSchema(db);
          const row = await db.prepare(`SELECT customer_id FROM clients WHERE tab_name = ? OR name = ? LIMIT 1`).bind(tabName, tabName).first();
          if (row && row.customer_id) {
            customerId = String(row.customer_id).replace(/[^\d]/g, '');
          }
        }
        if (!/^\d{3,15}$/.test(customerId)) {
          return jsonResp({
            ok: false,
            error: tabName
              ? `[${tabName}] 업체의 네이버 CUSTOMER_ID가 D1에 아직 동기화되지 않았습니다. 상단 [동기화]를 1회 실행해 주세요.`
              : '올바른 네이버 CUSTOMER_ID 또는 업체명(tabName)이 필요합니다.',
          }, 400, env, request);
        }

        // POST /naver/structure — 캠페인(파워링크·쇼핑검색) 및 광고그룹 목록 조회
        if (request.method === 'POST' && url.pathname === '/naver/structure') {
          const allowedTypes = Array.isArray(body.campaignTypes) && body.campaignTypes.length
            ? new Set(body.campaignTypes.map(String))
            : new Set(['WEB_SITE', 'SHOPPING']);
          const requestedCids = Array.isArray(body.campaignIds) ? body.campaignIds.map(String).filter(Boolean) : null;

          let campaigns = [];
          let targetCids = [];
          if (!requestedCids) {
            const rawCamps = await naverApiFetch('GET', '/ncc/campaigns', customerId, naverApiKey, naverSecretKey);
            const campList = Array.isArray(rawCamps) ? rawCamps : [];
            campaigns = campList
              .filter(c => c && c.nccCampaignId && allowedTypes.has(String(c.campaignTp || '')))
              .map(c => ({
                id: String(c.nccCampaignId),
                name: String(c.name || c.nccCampaignId),
                campaignTp: String(c.campaignTp || ''),
                typeName: NAVER_CAMPAIGN_TP_MAP[c.campaignTp] || String(c.campaignTp || '기타'),
                status: String(c.status || ''),
                userLock: Boolean(c.userLock),
              }));
            targetCids = campaigns.map(c => c.id);
          } else {
            targetCids = requestedCids;
          }

          const batchCids = targetCids.slice(0, 24);
          const remainingCampaignIds = targetCids.slice(24);
          const adgroups = [];

          await runPool(batchCids, 4, async (cid) => {
            try {
              const rawGroups = await naverApiFetch('GET', '/ncc/adgroups', customerId, naverApiKey, naverSecretKey, {
                params: { nccCampaignId: cid },
              });
              if (Array.isArray(rawGroups)) {
                for (const g of rawGroups) {
                  if (!g || !g.nccAdgroupId) continue;
                  adgroups.push({
                    id: String(g.nccAdgroupId),
                    campaignId: String(g.nccCampaignId || cid),
                    name: String(g.name || g.nccAdgroupId),
                    bidAmt: toNum(g.bidAmt, 0),
                    status: String(g.status || ''),
                    userLock: Boolean(g.userLock),
                    adgroupType: String(g.adgroupType || ''),
                    useKeywordPlus: Boolean(g.useKeywordPlus),
                  });
                }
              }
            } catch (_) {
              // 개별 캠페인 실패 시 전체 중단 방지
            }
          });

          return jsonResp({
            ok: true,
            campaigns: requestedCids ? undefined : campaigns,
            adgroups,
            remainingCampaignIds,
          }, 200, env, request);
        }

        // POST /naver/keywords — 광고그룹별 등록 키워드(현재 입찰가·상태·품질지수) 조회
        if (request.method === 'POST' && url.pathname === '/naver/keywords') {
          const adgroupIds = Array.isArray(body.adgroupIds)
            ? body.adgroupIds.map(String).filter(Boolean).slice(0, 18)
            : [];
          if (!adgroupIds.length) {
            return jsonResp({ ok: true, keywords: [] }, 200, env, request);
          }

          const keywords = [];
          await runPool(adgroupIds, 5, async (gid) => {
            try {
              const rawKws = await naverApiFetch('GET', '/ncc/keywords', customerId, naverApiKey, naverSecretKey, {
                params: { nccAdgroupId: gid },
              });
              if (Array.isArray(rawKws)) {
                for (const k of rawKws) {
                  if (!k || !k.nccKeywordId) continue;
                  keywords.push({
                    id: String(k.nccKeywordId),
                    adgroupId: String(k.nccAdgroupId || gid),
                    campaignId: String(k.nccCampaignId || ''),
                    keyword: String(k.keyword || ''),
                    bidAmt: toNum(k.bidAmt, 0),
                    useGroupBidAmt: Boolean(k.useGroupBidAmt),
                    status: String(k.status || ''),
                    userLock: Boolean(k.userLock),
                    qiGrade: toNum(k && k.nccQi ? k.nccQi.qiGrade : 0, 0),
                  });
                }
              }
            } catch (_) {
              // 개별 광고그룹 실패 무시
            }
          });

          return jsonResp({ ok: true, keywords }, 200, env, request);
        }

        // POST /naver/stats — 기간 합산 성과(/stats, 최대 1000개 ID = 10배치)
        if (request.method === 'POST' && url.pathname === '/naver/stats') {
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean).slice(0, 1000) : [];
          const since = String(body.since || '').trim();
          const until = String(body.until || '').trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !/^\d{4}-\d{2}-\d{2}$/.test(until)) {
            return jsonResp({ ok: false, error: 'since/until 날짜 형식(YYYY-MM-DD)이 필요합니다.' }, 400, env, request);
          }
          if (!ids.length) {
            return jsonResp({ ok: true, stats: {} }, 200, env, request);
          }

          const fields = JSON.stringify([
            'impCnt', 'clkCnt', 'salesAmt', 'avgRnk',
            'ccnt', 'convAmt', 'purchaseCcnt', 'purchaseConvAmt',
          ]);
          const timeRange = JSON.stringify({ since, until });
          const chunks = [];
          for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));

          const stats = {};
          await runPool(chunks, 3, async (batch) => {
            const res = await naverApiFetch('GET', '/stats', customerId, naverApiKey, naverSecretKey, {
              params: {
                ids: batch.join(','),
                fields,
                timeRange,
                timeIncrement: 'allDays',
              },
            });
            const list = (res && Array.isArray(res.data)) ? res.data : [];
            for (const item of list) {
              const id = String(item && item.id || '');
              if (!id) continue;
              const imp = Math.round(toNum(item.impCnt, 0));
              const clk = Math.round(toNum(item.clkCnt, 0));
              const cost = Math.round(toNum(item.salesAmt, 0));
              const avgRnk = toNum(item.avgRnk, 0);
              const conv = toNum(item.purchaseCcnt, 0);
              const rev = Math.round(toNum(item.purchaseConvAmt, 0));
              const totalConv = toNum(item.ccnt, 0);
              const totalRev = Math.round(toNum(item.convAmt, 0));
              if (imp === 0 && clk === 0 && cost === 0 && conv === 0 && rev === 0 && totalConv === 0) continue;
              stats[id] = { imp, clk, cost, avgRnk, conv, rev, totalConv, totalRev };
            }
          });

          return jsonResp({ ok: true, stats }, 200, env, request);
        }

        // POST /naver/stat-report/create — 일별 검색어/매체/타겟 대용량 리포트 생성 (최대 12일/호출)
        if (request.method === 'POST' && url.pathname === '/naver/stat-report/create') {
          const reportTp = String(body.reportTp || '').trim();
          const validTps = new Set([
            'EXPKEYWORD',
            'SHOPPINGKEYWORD_DETAIL',
            'SHOPPINGKEYWORD_CONVERSION_DETAIL',
            'AD',
            'AD_CONVERSION',
            'CRITERION',
            'CRITERION_CONVERSION',
          ]);
          if (!validTps.has(reportTp)) {
            return jsonResp({ ok: false, error: '지원하지 않는 reportTp입니다.' }, 400, env, request);
          }
          const dates = Array.isArray(body.dates)
            ? body.dates.map(String).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 12)
            : [];
          if (!dates.length) {
            return jsonResp({ ok: true, jobs: [] }, 200, env, request);
          }

          const jobs = await runPool(dates, 4, async (date) => {
            try {
              const res = await naverApiFetch('POST', '/stat-reports', customerId, naverApiKey, naverSecretKey, {
                body: { reportTp, statDt: date },
              });
              return {
                date,
                reportJobId: res && res.reportJobId ? String(res.reportJobId) : '',
                status: String((res && res.status) || 'REGIST'),
                downloadUrl: String((res && res.downloadUrl) || ''),
              };
            } catch (err) {
              const expired = err && err.status === 400 && String(err.body || '').includes('10004');
              return {
                date,
                reportJobId: '',
                status: expired ? 'EXPIRED' : 'ERROR',
                error: String(err && err.message ? err.message : err).slice(0, 160),
              };
            }
          });

          return jsonResp({ ok: true, reportTp, jobs }, 200, env, request);
        }

        // POST /naver/stat-report/fetch — 생성된 리포트 폴링 + 다운로드 + 서버사이드 TSV 집계 (최대 8건/호출)
        if (request.method === 'POST' && url.pathname === '/naver/stat-report/fetch') {
          const reportTp = String(body.reportTp || '').trim();
          const validTps = new Set([
            'EXPKEYWORD',
            'SHOPPINGKEYWORD_DETAIL',
            'SHOPPINGKEYWORD_CONVERSION_DETAIL',
            'AD',
            'AD_CONVERSION',
            'CRITERION',
            'CRITERION_CONVERSION',
          ]);
          if (!validTps.has(reportTp)) {
            return jsonResp({ ok: false, error: '지원하지 않는 reportTp입니다.' }, 400, env, request);
          }
          const jobs = Array.isArray(body.jobs) ? body.jobs.slice(0, 8) : [];
          const aggMap = new Map();
          const pending = [];
          let doneCount = 0;
          let noneCount = 0;
          let errorCount = 0;

          await runPool(jobs, 4, async (job) => {
            const jobId = String(job && job.reportJobId || '').trim();
            const date = String(job && job.date || '');
            if (!jobId) {
              errorCount++;
              return;
            }
            try {
              let status = String(job.status || '');
              let downloadUrl = String(job.downloadUrl || '');
              if (status !== 'BUILT' || !downloadUrl) {
                const st = await naverApiFetch('GET', `/stat-reports/${jobId}`, customerId, naverApiKey, naverSecretKey);
                status = String((st && st.status) || '');
                downloadUrl = String((st && st.downloadUrl) || '');
              }
              if (status === 'BUILT' && downloadUrl) {
                const tsv = await naverApiFetch('GET', '/report-download', customerId, naverApiKey, naverSecretKey, {
                  rawUrl: downloadUrl,
                  asText: true,
                });
                accumulateStatReportTsv(reportTp, tsv, aggMap);
                doneCount++;
              } else if (status === 'NONE') {
                noneCount++;
                doneCount++;
              } else if (status === 'ERROR' || status === 'AGGREGATING_ERROR') {
                errorCount++;
                doneCount++;
              } else {
                pending.push({ date, reportJobId: jobId, status: status || 'RUNNING' });
              }
            } catch (_) {
              errorCount++;
              doneCount++;
            }
          });

          return jsonResp({
            ok: true,
            reportTp,
            rows: Array.from(aggMap.values()),
            pending,
            doneCount,
            noneCount,
            errorCount,
          }, 200, env, request);
        }

        // POST /naver/master-media — 네이버 광고 매체 코드 → 한글 매체명/검색·콘텐츠 매핑 조회
        if (request.method === 'POST' && url.pathname === '/naver/master-media') {
          try {
            const created = await naverApiFetch('POST', '/master-reports', customerId, naverApiKey, naverSecretKey, {
              body: { item: 'Media' },
            });
            const jobId = String((created && created.id) || '');
            let status = String((created && created.status) || '');
            let downloadUrl = String((created && created.downloadUrl) || '');
            for (let i = 0; i < 6 && jobId && status !== 'BUILT' && status !== 'NONE' && status !== 'ERROR'; i++) {
              await sleepMs(650);
              const st = await naverApiFetch('GET', `/master-reports/${jobId}`, customerId, naverApiKey, naverSecretKey);
              status = String((st && st.status) || '');
              downloadUrl = String((st && st.downloadUrl) || '');
            }
            if (status === 'BUILT' && downloadUrl) {
              const tsv = await naverApiFetch('GET', '/report-download', customerId, naverApiKey, naverSecretKey, {
                rawUrl: downloadUrl,
                asText: true,
              });
              const mediaMap = parseMasterMediaTsv(tsv);
              return jsonResp({ ok: true, mediaMap, count: Object.keys(mediaMap).length }, 200, env, request);
            }
            return jsonResp({ ok: true, mediaMap: {}, status }, 200, env, request);
          } catch (_) {
            return jsonResp({ ok: true, mediaMap: {} }, 200, env, request);
          }
        }

        return jsonResp({ ok: false, error: '지원하지 않는 Naver 프록시 경로입니다.' }, 404, env, request);
      } catch (err) {
        return jsonResp({
          ok: false,
          error: 'Naver API 오류: ' + String(err && err.message ? err.message : err),
        }, err && err.status && err.status >= 400 && err.status < 500 ? err.status : 500, env, request);
      }
    }

    if (!ghToken) {
      return jsonResp({ ok: false, error: 'Worker Secret에 GITHUB_TOKEN이 설정되지 않았습니다.' }, 500, env, request);
    }

    const ghHeaders = {
      'Authorization': `Bearer ${ghToken}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'dv-revi-cloudflare-worker',
      'Content-Type': 'application/json',
    };

    // POST /trigger  { mode: "sync" | "discover", lookback_days?: 3, target_date?: "" }
    if (request.method === 'POST' && url.pathname === '/trigger') {
      let body = {};
      try { body = await request.json(); } catch (_) {}
      const mode = body.mode === 'discover' ? 'discover' : 'sync';
      const lookback = String(Math.max(1, Math.min(30, Math.floor(Number(body.lookback_days) || 3))));
      const rawDate = String(body.target_date || '').trim();
      const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : '';

      const ghUrl = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`;
      const ghRes = await fetch(ghUrl, {
        method: 'POST',
        headers: ghHeaders,
        body: JSON.stringify({
          ref: 'main',
          inputs: {
            mode,
            lookback_days: lookback,
            target_date: targetDate,
          },
        }),
      });

      if (ghRes.status === 204 || ghRes.ok) {
        return jsonResp({
          ok: true,
          mode,
          lookback_days: lookback,
          message: mode === 'discover'
            ? '네이버 전체 계정 불러오기(discover)를 시작했습니다.'
            : `내 계정 성과·비즈머니 수집(최근 ${lookback}일)을 시작했습니다.`,
        }, 200, env, request);
      }
      const errText = await ghRes.text().catch(() => '');
      return jsonResp({
        ok: false,
        error: `GitHub Actions 실행 실패 (HTTP ${ghRes.status}): ${errText.slice(0, 180)}`,
      }, ghRes.status, env, request);
    }

    // GET /status — 최근 워크플로 실행 상태 반환
    if (request.method === 'GET' && url.pathname === '/status') {
      const ghUrl = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflow}/runs?per_page=5`;
      const ghRes = await fetch(ghUrl, { method: 'GET', headers: ghHeaders });
      if (!ghRes.ok) {
        const errText = await ghRes.text().catch(() => '');
        return jsonResp({ ok: false, error: `상태 조회 실패 (HTTP ${ghRes.status}): ${errText.slice(0, 160)}` }, ghRes.status, env, request);
      }
      const data = await ghRes.json();
      const runs = (data.workflow_runs || []).map(r => ({
        id: r.id,
        status: r.status,
        conclusion: r.conclusion,
        event: r.event,
        displayTitle: r.display_title || r.name,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        htmlUrl: r.html_url,
      }));
      return jsonResp({ ok: true, latest: runs[0] || null, runs }, 200, env, request);
    }

    return jsonResp({ ok: false, error: '지원하지 않는 경로입니다.' }, 404, env, request);
  },
};
