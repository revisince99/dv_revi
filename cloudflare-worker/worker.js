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
  const isLocalDev = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(reqOrigin);
  let allowOrigin = list[0] || 'https://revisince99.github.io';
  if (list.includes('*')) {
    allowOrigin = '*';
  } else if (reqOrigin && (list.includes(reqOrigin) || isLocalDev)) {
    allowOrigin = reqOrigin;
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Trigger-Key, Authorization',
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
    owner_user_id INTEGER DEFAULT 0,
    owner_name TEXT DEFAULT '',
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
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    pw_salt TEXT NOT NULL,
    pw_hash TEXT NOT NULL,
    avatar_color TEXT NOT NULL DEFAULT '#E07A1F',
    is_active INTEGER NOT NULL DEFAULT 1,
    last_login_at TEXT DEFAULT '',
    created_at TEXT DEFAULT '',
    updated_at TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS user_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    device_label TEXT DEFAULT '',
    expires_at INTEGER NOT NULL,
    created_at TEXT DEFAULT '',
    last_seen_at TEXT DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id)`,
  `CREATE TABLE IF NOT EXISTS user_settings (
    user_id INTEGER PRIMARY KEY,
    my_clients_json TEXT DEFAULT '[]',
    client_overrides_json TEXT DEFAULT '{}',
    prefs_json TEXT DEFAULT '{}',
    custom_groups_json TEXT DEFAULT '["운영"]',
    monthly_budgets_json TEXT DEFAULT '{}',
    kw_defaults_json TEXT DEFAULT '{}',
    theme TEXT DEFAULT '',
    sidebar_pinned INTEGER DEFAULT 0,
    view_scope TEXT DEFAULT 'mine',
    updated_at TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS user_spend_rules (
    user_id INTEGER NOT NULL,
    tab_name TEXT NOT NULL,
    excluded INTEGER DEFAULT 0,
    split_n REAL DEFAULT 1,
    excluded_types_json TEXT DEFAULT '[]',
    campaign_rules_json TEXT DEFAULT '{}',
    memo TEXT DEFAULT '',
    updated_at TEXT DEFAULT '',
    PRIMARY KEY (user_id, tab_name)
  )`,
  `CREATE TABLE IF NOT EXISTS media_master (
    media_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    url TEXT DEFAULT '',
    is_naver INTEGER DEFAULT 0,
    is_pc INTEGER DEFAULT 0,
    is_mobile INTEGER DEFAULT 0,
    is_search INTEGER DEFAULT 0,
    is_contents INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT PRIMARY KEY,
    owner_user_id INTEGER DEFAULT 0,
    owner_name TEXT DEFAULT '',
    event_date TEXT NOT NULL DEFAULT '',
    client TEXT DEFAULT '전체',
    title TEXT NOT NULL DEFAULT '',
    category TEXT DEFAULT '기타',
    assignee TEXT DEFAULT '',
    is_done INTEGER DEFAULT 0,
    done_by TEXT DEFAULT '',
    done_at TEXT DEFAULT '',
    memo TEXT DEFAULT '',
    updated_at TEXT DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_calendar_date ON calendar_events (event_date)`,
];

let _schemaReady = false;

async function ensureSchema(db, force = false) {
  if (_schemaReady && !force) return;
  for (const sql of SCHEMA_STATEMENTS) {
    await db.prepare(sql).run();
  }
  const alters = [
    `ALTER TABLE clients ADD COLUMN customer_id TEXT DEFAULT ''`,
    `ALTER TABLE momcafe_tasks ADD COLUMN owner_user_id INTEGER DEFAULT 0`,
    `ALTER TABLE momcafe_tasks ADD COLUMN owner_name TEXT DEFAULT ''`,
  ];
  for (const sql of alters) {
    try { await db.prepare(sql).run(); } catch (_) { /* already exists */ }
  }
  _schemaReady = true;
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

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex) {
  const clean = String(hex || '').trim();
  const arr = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < arr.length; i++) {
    arr[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return arr;
}

function randomHex(byteLen = 32) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

async function sha256Hex(input) {
  const enc = new TextEncoder();
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(input || '')));
  return bytesToHex(new Uint8Array(digest));
}

async function hashPasswordPbkdf2(password, saltHex, iterations = 100000) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(password || '')),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: hexToBytes(saltHex),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

function safeJsonParse(raw, fallback) {
  try {
    const v = JSON.parse(String(raw || ''));
    return v !== null && v !== undefined ? v : fallback;
  } catch (_) {
    return fallback;
  }
}

function normalizeUsername(raw) {
  return String(raw || '').trim().toLowerCase();
}

function parseUserSettingsRow(row) {
  const r = row || {};
  const myClients = safeJsonParse(r.my_clients_json, []);
  const clientOverrides = safeJsonParse(r.client_overrides_json, {});
  const prefs = safeJsonParse(r.prefs_json, {});
  const customGroups = safeJsonParse(r.custom_groups_json, ['운영']);
  const monthlyBudgets = safeJsonParse(r.monthly_budgets_json, {});
  const kwDefaults = safeJsonParse(r.kw_defaults_json, {});
  return {
    myClients: Array.isArray(myClients) ? Array.from(new Set(myClients.map(String).filter(Boolean))) : [],
    clientOverrides: (clientOverrides && typeof clientOverrides === 'object' && !Array.isArray(clientOverrides)) ? clientOverrides : {},
    prefs: (prefs && typeof prefs === 'object' && !Array.isArray(prefs)) ? prefs : {},
    customGroups: Array.isArray(customGroups) && customGroups.length ? Array.from(new Set(customGroups.map(String).filter(Boolean))) : ['운영'],
    monthlyBudgets: (monthlyBudgets && typeof monthlyBudgets === 'object' && !Array.isArray(monthlyBudgets)) ? monthlyBudgets : {},
    kwDefaults: (kwDefaults && typeof kwDefaults === 'object' && !Array.isArray(kwDefaults)) ? kwDefaults : {},
    theme: String(r.theme || ''),
    sidebarPinned: Number(r.sidebar_pinned) === 1,
    viewScope: String(r.view_scope || 'mine') === 'team' ? 'team' : 'mine',
    updatedAt: String(r.updated_at || ''),
  };
}

async function getOrCreateUserSettings(db, userId) {
  let row = await db.prepare(`SELECT * FROM user_settings WHERE user_id = ?`).bind(userId).first();
  if (!row) {
    const nowStr = nowIsoKst();
    await db.prepare(`
      INSERT INTO user_settings (user_id, my_clients_json, client_overrides_json, prefs_json, custom_groups_json, monthly_budgets_json, kw_defaults_json, theme, sidebar_pinned, view_scope, updated_at)
      VALUES (?, '[]', '{}', '{}', '["운영"]', '{}', '{}', '', 0, 'mine', ?)
    `).bind(userId, nowStr).run();
    row = await db.prepare(`SELECT * FROM user_settings WHERE user_id = ?`).bind(userId).first();
  }
  return parseUserSettingsRow(row);
}

async function getTeamClientOwnersMap(db) {
  const res = await db.prepare(`
    SELECT u.id, u.username, u.display_name, u.role, u.avatar_color, u.is_active, u.last_login_at, u.created_at, s.my_clients_json
    FROM users u
    LEFT JOIN user_settings s ON s.user_id = u.id
    ORDER BY u.id ASC
  `).all();
  const unionSet = new Set();
  const ownersByTab = {};
  const members = [];
  for (const r of (res.results || [])) {
    const list = safeJsonParse(r.my_clients_json, []);
    const cleanList = Array.isArray(list) ? Array.from(new Set(list.map(String).filter(Boolean))) : [];
    const active = Number(r.is_active) === 1;
    const disp = String(r.display_name || r.username || '');
    if (active) {
      for (const tab of cleanList) {
        unionSet.add(tab);
        if (!ownersByTab[tab]) ownersByTab[tab] = [];
        if (!ownersByTab[tab].includes(disp)) ownersByTab[tab].push(disp);
      }
    }
    members.push({
      id: Number(r.id),
      username: String(r.username || ''),
      displayName: disp,
      role: String(r.role || 'member') === 'admin' ? 'admin' : 'member',
      avatarColor: String(r.avatar_color || '#E07A1F'),
      isActive: active,
      clientCount: cleanList.length,
      lastLoginAt: String(r.last_login_at || ''),
      createdAt: String(r.created_at || ''),
    });
  }
  return { unionSet, ownersByTab, members };
}

async function recomputeGlobalAutoSync(db) {
  const info = await getTeamClientOwnersMap(db);
  if (info.members.length === 0) return info;
  await db.prepare(`UPDATE clients SET auto_sync = 0 WHERE auto_sync != 0`).run();
  const tabs = Array.from(info.unionSet);
  if (tabs.length > 0) {
    const stmts = tabs.map(t => db.prepare(`UPDATE clients SET auto_sync = 1 WHERE tab_name = ?`).bind(t));
    await runBatches(db, stmts, 80);
  }
  return info;
}

async function createSessionForUser(db, userId, remember = true, deviceLabel = '') {
  const rawToken = randomHex(32);
  const tokenHash = await sha256Hex(rawToken);
  const ttlMs = (remember ? 30 : 2) * 86400 * 1000;
  const expiresAt = Date.now() + ttlMs;
  const nowStr = nowIsoKst();
  // Clean up expired sessions opportunistically (non-blocking)
  try { await db.prepare(`DELETE FROM user_sessions WHERE expires_at < ?`).bind(Date.now()).run(); } catch (_) {}
  await db.prepare(`
    INSERT INTO user_sessions (token_hash, user_id, device_label, expires_at, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(tokenHash, userId, String(deviceLabel || '').slice(0, 120), expiresAt, nowStr, nowStr).run();
  try { await db.prepare(`UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?`).bind(nowStr, nowStr, userId).run(); } catch (_) {}
  return { token: rawToken, expiresAt };
}

async function authenticateRequest(request, env, db, triggerKey) {
  const gotKey = String(request.headers.get('X-Trigger-Key') || '').trim();
  if (triggerKey && gotKey && safeEqual(gotKey, triggerKey)) {
    return { ok: true, mode: 'trigger_key', isAdmin: true, user: null, tokenHash: '' };
  }
  const authHdr = String(request.headers.get('Authorization') || '').trim();
  const m = authHdr.match(/^Bearer\s+([a-fA-F0-9]{32,128})$/);
  if (m && db) {
    await ensureSchema(db);
    const tokenHash = await sha256Hex(m[1]);
    const row = await db.prepare(`
      SELECT s.token_hash, s.expires_at, u.id, u.username, u.display_name, u.role, u.avatar_color, u.is_active
      FROM user_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
      LIMIT 1
    `).bind(tokenHash).first();
    if (row && Number(row.is_active) === 1 && Number(row.expires_at) > Date.now()) {
      const role = String(row.role || 'member') === 'admin' ? 'admin' : 'member';
      return {
        ok: true,
        mode: 'session',
        isAdmin: role === 'admin',
        tokenHash,
        user: {
          id: Number(row.id),
          username: String(row.username || ''),
          displayName: String(row.display_name || row.username || ''),
          role,
          avatarColor: String(row.avatar_color || '#E07A1F'),
        },
      };
    }
  }
  return { ok: false, mode: 'none', isAdmin: false, user: null, tokenHash: '' };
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

function isPurchaseConvType(convType) {
  const c = String(convType || '').trim().toLowerCase();
  return c === '1' || c === 'purchase';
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
      if (isPurchaseConvType(convType)) {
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
      if (isPurchaseConvType(convType)) {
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
      if (isPurchaseConvType(convType)) {
        cur.conv += cnt;
        cur.rev += rev;
      }
      cur.totalConv += cnt;
      cur.totalRev += rev;
    }
  }
}

const COMMON_NAVER_MEDIA = {
  '8753': { name: '네이버 통합검색(모바일)', url: 'https://m.search.naver.com', isNaver: true, isPc: false, isMobile: true, isSearch: true, isContents: false },
  '27758': { name: '네이버 통합검색(PC)', url: 'https://search.naver.com', isNaver: true, isPc: true, isMobile: false, isSearch: true, isContents: false },
  '33420': { name: '네이버 쇼핑검색(PC)', url: 'https://search.shopping.naver.com', isNaver: true, isPc: true, isMobile: false, isSearch: true, isContents: false },
  '33421': { name: '네이버 쇼핑검색(모바일)', url: 'https://msearch.shopping.naver.com', isNaver: true, isPc: false, isMobile: true, isSearch: true, isContents: false },
  '11068': { name: '네이버 검색탭(PC)', url: 'https://search.naver.com', isNaver: true, isPc: true, isMobile: false, isSearch: true, isContents: false },
  '122876': { name: '네이버 검색탭(모바일)', url: 'https://m.search.naver.com', isNaver: true, isPc: false, isMobile: true, isSearch: true, isContents: false },
  '36010': { name: '네이버 블로그', url: 'https://blog.naver.com', isNaver: true, isPc: true, isMobile: true, isSearch: false, isContents: true },
  '36011': { name: '네이버 카페', url: 'https://cafe.naver.com', isNaver: true, isPc: true, isMobile: true, isSearch: false, isContents: true },
  '36012': { name: '네이버 지식iN', url: 'https://kin.naver.com', isNaver: true, isPc: true, isMobile: true, isSearch: false, isContents: true },
  '11067': { name: '다음(PC)', url: 'https://search.daum.net', isNaver: false, isPc: true, isMobile: false, isSearch: true, isContents: false },
  '15446': { name: '다음(모바일)', url: 'https://m.search.daum.net', isNaver: false, isPc: false, isMobile: true, isSearch: true, isContents: false },
};

function parseMasterMediaTsv(tsvText, filterSet = null) {
  const map = {};
  if (filterSet && filterSet.size > 0) {
    for (const code of filterSet) {
      if (COMMON_NAVER_MEDIA[code]) map[code] = COMMON_NAVER_MEDIA[code];
    }
  }
  if (!tsvText) return map;
  const len = tsvText.length;
  let pos = 0;
  let matched = 0;
  const targetCount = filterSet ? filterSet.size : 0;
  while (pos < len) {
    let nl = tsvText.indexOf('\n', pos);
    if (nl === -1) nl = len;
    // Quick skip when filtering: extract 2nd tab column (media id) first
    const t1 = tsvText.indexOf('\t', pos);
    if (t1 !== -1 && t1 < nl) {
      const t2 = tsvText.indexOf('\t', t1 + 1);
      if (t2 !== -1 && t2 < nl) {
        const id = tsvText.slice(t1 + 1, t2).trim();
        if (id && (!filterSet || filterSet.has(id))) {
          let lineEnd = nl;
          if (lineEnd > pos && tsvText.charCodeAt(lineEnd - 1) === 13) lineEnd--;
          const cols = tsvText.slice(pos, lineEnd).split('\t');
          if (cols.length >= 10) {
            const name = String(cols[2] || '').trim();
            if (name) {
              if (!map[id]) matched++;
              map[id] = {
                name,
                url: String(cols[3] || '').trim(),
                isNaver: cols[4] === '1' || cols[4] === 'Y',
                isPc: cols[6] === '1' || cols[6] === 'Y',
                isMobile: cols[7] === '1' || cols[7] === 'Y',
                isSearch: cols[8] === '1' || cols[8] === 'Y',
                isContents: cols[9] === '1' || cols[9] === 'Y',
              };
              if (filterSet && matched >= targetCount) break;
            }
          }
        }
      }
    }
    pos = nl + 1;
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
      let hasUsers = false;
      if (db) {
        try {
          await ensureSchema(db);
          const cntRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM users`).first();
          hasUsers = Number(cntRow && cntRow.cnt) > 0;
        } catch (_) {}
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
        authConfigured: true,
        hasUsers,
        originRestricted: !parseAllowedOrigins(env).includes('*'),
      }, 200, env, request);
    }

    // Fail-closed: refuse requests if TRIGGER_KEY is not configured
    if (!triggerKey) {
      return jsonResp({ ok: false, error: '보안상 Worker Secret에 TRIGGER_KEY를 반드시 설정해야 합니다.' }, 500, env, request);
    }

    // =========================================================
    // Public Auth Endpoints (/auth/status, /auth/bootstrap, /auth/login)
    // =========================================================
    if (url.pathname === '/auth/status' && request.method === 'GET') {
      if (!db) {
        return jsonResp({ ok: false, error: 'D1 데이터베이스가 연결되지 않았습니다.' }, 500, env, request);
      }
      await ensureSchema(db);
      const cntRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM users`).first();
      const userCount = Number(cntRow && cntRow.cnt) || 0;
      return jsonResp({
        ok: true,
        d1Configured: true,
        hasUsers: userCount > 0,
        bootstrapRequired: userCount === 0,
      }, 200, env, request);
    }

    if (url.pathname === '/auth/bootstrap' && request.method === 'POST') {
      if (!db) {
        return jsonResp({ ok: false, error: 'D1 데이터베이스가 연결되지 않았습니다.' }, 500, env, request);
      }
      await ensureSchema(db);
      const cntRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM users`).first();
      if (Number(cntRow && cntRow.cnt) > 0) {
        return jsonResp({ ok: false, error: '이미 관리자 계정이 생성되어 있습니다. 로그인 화면을 이용해 주세요.' }, 403, env, request);
      }
      const body = await request.json().catch(() => ({}));
      const username = normalizeUsername(body.username);
      const displayName = String(body.displayName || username).trim().slice(0, 40);
      const password = String(body.password || '');
      const avatarColor = /^#[0-9a-fA-F]{6}$/.test(String(body.avatarColor || '')) ? String(body.avatarColor) : '#E07A1F';
      if (!/^[a-z0-9_.-]{2,30}$/.test(username)) {
        return jsonResp({ ok: false, error: '아이디는 영문 소문자, 숫자, _, ., - 조합 2~30자로 입력해 주세요.' }, 400, env, request);
      }
      if (password.length < 4) {
        return jsonResp({ ok: false, error: '비밀번호는 최소 4자 이상 입력해 주세요.' }, 400, env, request);
      }

      const saltHex = randomHex(16);
      const pwHash = await hashPasswordPbkdf2(password, saltHex);
      const nowStr = nowIsoKst();
      const ins = await db.prepare(`
        INSERT INTO users (username, display_name, role, pw_salt, pw_hash, avatar_color, is_active, last_login_at, created_at, updated_at)
        VALUES (?, ?, 'admin', ?, ?, ?, 1, ?, ?, ?)
      `).bind(username, displayName || username, saltHex, pwHash, avatarColor, nowStr, nowStr, nowStr).run();
      const userId = Number(ins.meta && ins.meta.last_row_id ? ins.meta.last_row_id : 1);

      // Migrate existing auto_sync=1 clients & overrides to initial admin
      const autoRes = await db.prepare(`SELECT tab_name, grp, target_roas, daily_budget, status, alert_enabled FROM clients WHERE auto_sync = 1 ORDER BY name ASC`).all();
      const myClients = [];
      const clientOverrides = {};
      for (const c of (autoRes.results || [])) {
        const tab = String(c.tab_name || '').trim();
        if (!tab) continue;
        myClients.push(tab);
        clientOverrides[tab] = {
          group: String(c.grp || ''),
          targetRoas: toNum(c.target_roas, 300),
          dailyBudget: toNum(c.daily_budget, 0),
          status: String(c.status || '활성'),
          alertEnabled: Number(c.alert_enabled) !== 0,
        };
      }

      const initSet = (body.initialSettings && typeof body.initialSettings === 'object') ? body.initialSettings : {};
      const prefs = (initSet.prefs && typeof initSet.prefs === 'object') ? initSet.prefs : {};
      const customGroups = Array.isArray(initSet.customGroups) && initSet.customGroups.length
        ? Array.from(new Set(initSet.customGroups.map(String).filter(Boolean)))
        : ['운영'];
      const monthlyBudgets = (initSet.monthlyBudgets && typeof initSet.monthlyBudgets === 'object') ? initSet.monthlyBudgets : {};
      const kwDefaults = (initSet.kwDefaults && typeof initSet.kwDefaults === 'object') ? initSet.kwDefaults : {};
      const theme = String(initSet.theme || '');
      const sidebarPinned = initSet.sidebarPinned ? 1 : 0;

      await db.prepare(`
        INSERT INTO user_settings (
          user_id, my_clients_json, client_overrides_json, prefs_json,
          custom_groups_json, monthly_budgets_json, kw_defaults_json,
          theme, sidebar_pinned, view_scope, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'mine', ?)
      `).bind(
        userId,
        JSON.stringify(myClients),
        JSON.stringify(clientOverrides),
        JSON.stringify(prefs),
        JSON.stringify(customGroups),
        JSON.stringify(monthlyBudgets),
        JSON.stringify(kwDefaults),
        theme,
        sidebarPinned,
        nowStr
      ).run();

      // Migrate legacy global spend_rules into user_spend_rules for first admin
      const legacyRules = await db.prepare(`SELECT * FROM spend_rules`).all();
      const ruleStmts = (legacyRules.results || []).map(r => db.prepare(`
        INSERT OR IGNORE INTO user_spend_rules (user_id, tab_name, excluded, split_n, excluded_types_json, campaign_rules_json, memo, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        userId,
        String(r.tab_name),
        Number(r.excluded) || 0,
        toNum(r.split_n, 1) || 1,
        String(r.excluded_types_json || '[]'),
        String(r.campaign_rules_json || '{}'),
        String(r.memo || ''),
        nowStr
      ));
      if (ruleStmts.length) await runBatches(db, ruleStmts, 60);

      // Optional initial calendar import
      if (Array.isArray(initSet.calendar) && initSet.calendar.length > 0) {
        const calStmts = initSet.calendar
          .filter(ev => ev && (ev.title || ev.date))
          .slice(0, 500)
          .map((ev, idx) => db.prepare(`
            INSERT OR IGNORE INTO calendar_events (
              id, owner_user_id, owner_name, event_date, client, title, category, assignee, is_done, done_by, done_at, memo, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            String(ev.id || `ev_${Date.now()}_${idx}`),
            userId,
            displayName || username,
            String(ev.date || ''),
            String(ev.client || '전체'),
            String(ev.title || ''),
            String(ev.category || '기타'),
            String(ev.assignee || displayName || username),
            ev.isDone ? 1 : 0,
            String(ev.doneBy || ''),
            String(ev.doneAt || ''),
            String(ev.memo || ''),
            nowStr
          ));
        if (calStmts.length) await runBatches(db, calStmts, 60);
      }

      const sess = await createSessionForUser(db, userId, body.remember !== false, body.deviceLabel || '');
      const settings = await getOrCreateUserSettings(db, userId);
      const teamInfo = await getTeamClientOwnersMap(db);
      return jsonResp({
        ok: true,
        token: sess.token,
        expiresAt: sess.expiresAt,
        user: {
          id: userId,
          username,
          displayName: displayName || username,
          role: 'admin',
          avatarColor,
        },
        settings,
        teamMembers: teamInfo.members,
      }, 200, env, request);
    }

    if (url.pathname === '/auth/login' && request.method === 'POST') {
      if (!db) {
        return jsonResp({ ok: false, error: 'D1 데이터베이스가 연결되지 않았습니다.' }, 500, env, request);
      }
      await ensureSchema(db);
      const body = await request.json().catch(() => ({}));
      const username = normalizeUsername(body.username);
      const password = String(body.password || '');
      if (!username || !password) {
        return jsonResp({ ok: false, error: '아이디와 비밀번호를 모두 입력해 주세요.' }, 400, env, request);
      }
      const row = await db.prepare(`SELECT * FROM users WHERE username = ? LIMIT 1`).bind(username).first();
      if (!row) {
        await sleepMs(180);
        return jsonResp({ ok: false, error: '아이디 또는 비밀번호가 일치하지 않습니다.' }, 401, env, request);
      }
      if (Number(row.is_active) !== 1) {
        return jsonResp({ ok: false, error: '비활성화된 계정입니다. 관리자에게 문의해 주세요.' }, 403, env, request);
      }
      const computed = await hashPasswordPbkdf2(password, String(row.pw_salt || ''));
      if (!safeEqual(computed, String(row.pw_hash || ''))) {
        await sleepMs(180);
        return jsonResp({ ok: false, error: '아이디 또는 비밀번호가 일치하지 않습니다.' }, 401, env, request);
      }
      const userId = Number(row.id);
      const role = String(row.role || 'member') === 'admin' ? 'admin' : 'member';
      const sess = await createSessionForUser(db, userId, body.remember !== false, body.deviceLabel || '');
      const settings = await getOrCreateUserSettings(db, userId);
      const teamInfo = await getTeamClientOwnersMap(db);
      const teamMembers = role === 'admin'
        ? teamInfo.members
        : teamInfo.members.filter(m => m.isActive).map(m => ({
            id: m.id,
            username: m.username,
            displayName: m.displayName,
            role: m.role,
            avatarColor: m.avatarColor,
            clientCount: m.clientCount,
          }));
      return jsonResp({
        ok: true,
        token: sess.token,
        expiresAt: sess.expiresAt,
        user: {
          id: userId,
          username: String(row.username),
          displayName: String(row.display_name || row.username),
          role,
          avatarColor: String(row.avatar_color || '#E07A1F'),
        },
        settings,
        teamMembers,
      }, 200, env, request);
    }

    // =========================================================
    // Authenticate All Protected Routes (Session Bearer OR X-Trigger-Key)
    // =========================================================
    const auth = await authenticateRequest(request, env, db, triggerKey);
    if (!auth.ok) {
      return jsonResp({ ok: false, code: 'AUTH_REQUIRED', error: '로그인이 필요하거나 세션이 만료되었습니다.' }, 401, env, request);
    }

    // =========================================================
    // Protected Auth & Team Management Endpoints (/auth/*)
    // =========================================================
    if (url.pathname.startsWith('/auth/')) {
      if (!db) {
        return jsonResp({ ok: false, error: 'D1 데이터베이스가 연결되지 않았습니다.' }, 500, env, request);
      }
      await ensureSchema(db);

      if (request.method === 'GET' && url.pathname === '/auth/me') {
        if (!auth.user) {
          return jsonResp({ ok: false, error: '세션 로그인이 필요합니다.' }, 401, env, request);
        }
        const settings = await getOrCreateUserSettings(db, auth.user.id);
        const teamInfo = await getTeamClientOwnersMap(db);
        const teamMembers = auth.isAdmin
          ? teamInfo.members
          : teamInfo.members.filter(m => m.isActive).map(m => ({
              id: m.id,
              username: m.username,
              displayName: m.displayName,
              role: m.role,
              avatarColor: m.avatarColor,
              clientCount: m.clientCount,
            }));
        return jsonResp({ ok: true, user: auth.user, settings, teamMembers }, 200, env, request);
      }

      if (request.method === 'POST' && url.pathname === '/auth/logout') {
        const body = await request.json().catch(() => ({}));
        if (auth.user && body.allDevices === true) {
          await db.prepare(`DELETE FROM user_sessions WHERE user_id = ?`).bind(auth.user.id).run();
        } else if (auth.tokenHash) {
          await db.prepare(`DELETE FROM user_sessions WHERE token_hash = ?`).bind(auth.tokenHash).run();
        }
        return jsonResp({ ok: true }, 200, env, request);
      }

      if (request.method === 'POST' && url.pathname === '/auth/profile') {
        if (!auth.user) {
          return jsonResp({ ok: false, error: '세션 로그인이 필요합니다.' }, 401, env, request);
        }
        const body = await request.json().catch(() => ({}));
        const row = await db.prepare(`SELECT * FROM users WHERE id = ?`).bind(auth.user.id).first();
        if (!row) return jsonResp({ ok: false, error: '사용자를 찾을 수 없습니다.' }, 404, env, request);

        const nextName = body.displayName !== undefined
          ? (String(body.displayName || '').trim().slice(0, 40) || String(row.display_name))
          : String(row.display_name);
        const nextColor = /^#[0-9a-fA-F]{6}$/.test(String(body.avatarColor || ''))
          ? String(body.avatarColor)
          : String(row.avatar_color || '#E07A1F');
        let nextSalt = String(row.pw_salt);
        let nextHash = String(row.pw_hash);

        if (body.newPassword) {
          const curPw = String(body.currentPassword || '');
          const curHash = await hashPasswordPbkdf2(curPw, nextSalt);
          if (!safeEqual(curHash, nextHash)) {
            return jsonResp({ ok: false, error: '현재 비밀번호가 일치하지 않습니다.' }, 400, env, request);
          }
          if (String(body.newPassword).length < 4) {
            return jsonResp({ ok: false, error: '새 비밀번호는 최소 4자 이상이어야 합니다.' }, 400, env, request);
          }
          nextSalt = randomHex(16);
          nextHash = await hashPasswordPbkdf2(String(body.newPassword), nextSalt);
        }

        const nowStr = nowIsoKst();
        await db.prepare(`
          UPDATE users SET display_name = ?, avatar_color = ?, pw_salt = ?, pw_hash = ?, updated_at = ?
          WHERE id = ?
        `).bind(nextName, nextColor, nextSalt, nextHash, nowStr, auth.user.id).run();

        return jsonResp({
          ok: true,
          user: {
            ...auth.user,
            displayName: nextName,
            avatarColor: nextColor,
          },
        }, 200, env, request);
      }

      if (request.method === 'POST' && url.pathname === '/auth/settings') {
        if (!auth.user) {
          return jsonResp({ ok: false, error: '세션 로그인이 필요합니다.' }, 401, env, request);
        }
        const body = await request.json().catch(() => ({}));
        const cur = await getOrCreateUserSettings(db, auth.user.id);
        const nextMyClients = Array.isArray(body.myClients)
          ? Array.from(new Set(body.myClients.map(String).filter(Boolean)))
          : cur.myClients;
        const nextOverrides = (body.clientOverrides && typeof body.clientOverrides === 'object' && !Array.isArray(body.clientOverrides))
          ? { ...cur.clientOverrides, ...body.clientOverrides }
          : cur.clientOverrides;
        const nextPrefs = (body.prefs && typeof body.prefs === 'object' && !Array.isArray(body.prefs))
          ? { ...cur.prefs, ...body.prefs }
          : cur.prefs;
        const nextGroups = Array.isArray(body.customGroups)
          ? (body.customGroups.map(String).filter(Boolean).length ? Array.from(new Set(body.customGroups.map(String).filter(Boolean))) : ['운영'])
          : cur.customGroups;
        const nextBudgets = (body.monthlyBudgets && typeof body.monthlyBudgets === 'object' && !Array.isArray(body.monthlyBudgets))
          ? (body.replaceBudgets ? body.monthlyBudgets : { ...cur.monthlyBudgets, ...body.monthlyBudgets })
          : cur.monthlyBudgets;
        const nextKw = (body.kwDefaults && typeof body.kwDefaults === 'object' && !Array.isArray(body.kwDefaults))
          ? { ...cur.kwDefaults, ...body.kwDefaults }
          : cur.kwDefaults;
        const nextTheme = body.theme !== undefined ? String(body.theme || '') : cur.theme;
        const nextPinned = body.sidebarPinned !== undefined ? (body.sidebarPinned ? 1 : 0) : (cur.sidebarPinned ? 1 : 0);
        const nextScope = body.viewScope !== undefined ? (body.viewScope === 'team' ? 'team' : 'mine') : cur.viewScope;
        const nowStr = nowIsoKst();

        await db.prepare(`
          UPDATE user_settings SET
            my_clients_json = ?, client_overrides_json = ?, prefs_json = ?,
            custom_groups_json = ?, monthly_budgets_json = ?, kw_defaults_json = ?,
            theme = ?, sidebar_pinned = ?, view_scope = ?, updated_at = ?
          WHERE user_id = ?
        `).bind(
          JSON.stringify(nextMyClients),
          JSON.stringify(nextOverrides),
          JSON.stringify(nextPrefs),
          JSON.stringify(nextGroups),
          JSON.stringify(nextBudgets),
          JSON.stringify(nextKw),
          nextTheme,
          nextPinned,
          nextScope,
          nowStr,
          auth.user.id
        ).run();

        if (Array.isArray(body.myClients)) {
          await recomputeGlobalAutoSync(db);
        }
        const settings = await getOrCreateUserSettings(db, auth.user.id);
        return jsonResp({ ok: true, settings, updatedAt: nowStr }, 200, env, request);
      }

      // Admin-only Team Management (/auth/users*)
      if (url.pathname.startsWith('/auth/users')) {
        if (!auth.isAdmin) {
          return jsonResp({ ok: false, error: '관리자(admin) 권한이 필요합니다.' }, 403, env, request);
        }

        if (request.method === 'GET' && url.pathname === '/auth/users') {
          const teamInfo = await getTeamClientOwnersMap(db);
          return jsonResp({ ok: true, users: teamInfo.members }, 200, env, request);
        }

        if (request.method === 'POST' && url.pathname === '/auth/users/create') {
          const body = await request.json().catch(() => ({}));
          const username = normalizeUsername(body.username);
          const displayName = String(body.displayName || username).trim().slice(0, 40);
          const password = String(body.password || '');
          const role = body.role === 'admin' ? 'admin' : 'member';
          const avatarColor = /^#[0-9a-fA-F]{6}$/.test(String(body.avatarColor || '')) ? String(body.avatarColor) : '#6366F1';
          const seedMode = String(body.seedMode || 'empty');

          if (!/^[a-z0-9_.-]{2,30}$/.test(username)) {
            return jsonResp({ ok: false, error: '아이디는 영문 소문자, 숫자, _, ., - 조합 2~30자로 입력해 주세요.' }, 400, env, request);
          }
          if (password.length < 4) {
            return jsonResp({ ok: false, error: '초기 비밀번호는 최소 4자 이상 입력해 주세요.' }, 400, env, request);
          }
          const dup = await db.prepare(`SELECT id FROM users WHERE username = ?`).bind(username).first();
          if (dup) {
            return jsonResp({ ok: false, error: `이미 사용 중인 아이디입니다 (${username}).` }, 400, env, request);
          }

          const saltHex = randomHex(16);
          const pwHash = await hashPasswordPbkdf2(password, saltHex);
          const nowStr = nowIsoKst();
          const ins = await db.prepare(`
            INSERT INTO users (username, display_name, role, pw_salt, pw_hash, avatar_color, is_active, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
          `).bind(username, displayName || username, role, saltHex, pwHash, avatarColor, nowStr, nowStr).run();
          const newUserId = Number(ins.meta && ins.meta.last_row_id ? ins.meta.last_row_id : 0);

          let seedClients = [];
          let seedOverrides = {};
          let seedGroups = ['운영'];
          if (seedMode === 'copy_mine' && auth.user) {
            const mySet = await getOrCreateUserSettings(db, auth.user.id);
            seedClients = mySet.myClients;
            seedOverrides = mySet.clientOverrides;
            seedGroups = mySet.customGroups;
          } else if (Array.isArray(body.initialClients)) {
            seedClients = Array.from(new Set(body.initialClients.map(String).filter(Boolean)));
          }

          await db.prepare(`
            INSERT INTO user_settings (
              user_id, my_clients_json, client_overrides_json, prefs_json,
              custom_groups_json, monthly_budgets_json, kw_defaults_json,
              theme, sidebar_pinned, view_scope, updated_at
            ) VALUES (?, ?, ?, '{}', ?, '{}', '{}', '', 0, 'mine', ?)
          `).bind(
            newUserId,
            JSON.stringify(seedClients),
            JSON.stringify(seedOverrides),
            JSON.stringify(seedGroups),
            nowStr
          ).run();

          const teamInfo = await recomputeGlobalAutoSync(db);
          return jsonResp({ ok: true, createdUserId: newUserId, users: teamInfo.members }, 200, env, request);
        }

        if (request.method === 'POST' && url.pathname === '/auth/users/update') {
          const body = await request.json().catch(() => ({}));
          const targetId = Math.floor(Number(body.userId) || 0);
          if (targetId <= 0) {
            return jsonResp({ ok: false, error: '유효한 userId가 필요합니다.' }, 400, env, request);
          }
          const target = await db.prepare(`SELECT * FROM users WHERE id = ?`).bind(targetId).first();
          if (!target) {
            return jsonResp({ ok: false, error: '대상 사용자를 찾을 수 없습니다.' }, 404, env, request);
          }

          const nextRole = body.role !== undefined ? (body.role === 'admin' ? 'admin' : 'member') : String(target.role);
          const nextActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : Number(target.is_active);
          if (String(target.role) === 'admin' && (nextRole !== 'admin' || nextActive !== 1)) {
            const admRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?`).bind(targetId).first();
            if (Number(admRow && admRow.cnt) === 0) {
              return jsonResp({ ok: false, error: '최소 1명의 활성 관리자(admin) 계정은 유지되어야 합니다.' }, 400, env, request);
            }
          }

          const nextDisp = body.displayName !== undefined
            ? (String(body.displayName || '').trim().slice(0, 40) || String(target.display_name))
            : String(target.display_name);
          const nextColor = /^#[0-9a-fA-F]{6}$/.test(String(body.avatarColor || ''))
            ? String(body.avatarColor)
            : String(target.avatar_color || '#6366F1');
          let nextSalt = String(target.pw_salt);
          let nextHash = String(target.pw_hash);
          if (body.newPassword) {
            if (String(body.newPassword).length < 4) {
              return jsonResp({ ok: false, error: '초기화할 비밀번호는 최소 4자 이상이어야 합니다.' }, 400, env, request);
            }
            nextSalt = randomHex(16);
            nextHash = await hashPasswordPbkdf2(String(body.newPassword), nextSalt);
          }

          const nowStr = nowIsoKst();
          await db.prepare(`
            UPDATE users SET display_name = ?, role = ?, avatar_color = ?, is_active = ?, pw_salt = ?, pw_hash = ?, updated_at = ?
            WHERE id = ?
          `).bind(nextDisp, nextRole, nextColor, nextActive, nextSalt, nextHash, nowStr, targetId).run();

          if (nextActive !== 1 || body.newPassword) {
            await db.prepare(`DELETE FROM user_sessions WHERE user_id = ?`).bind(targetId).run();
          }
          const teamInfo = await recomputeGlobalAutoSync(db);
          return jsonResp({ ok: true, users: teamInfo.members }, 200, env, request);
        }

        if (request.method === 'POST' && url.pathname === '/auth/users/delete') {
          const body = await request.json().catch(() => ({}));
          const targetId = Math.floor(Number(body.userId) || 0);
          if (targetId <= 0) {
            return jsonResp({ ok: false, error: '유효한 userId가 필요합니다.' }, 400, env, request);
          }
          if (auth.user && auth.user.id === targetId) {
            return jsonResp({ ok: false, error: '현재 로그인된 본인 계정은 삭제할 수 없습니다.' }, 400, env, request);
          }
          const target = await db.prepare(`SELECT * FROM users WHERE id = ?`).bind(targetId).first();
          if (!target) {
            return jsonResp({ ok: false, error: '대상 사용자를 찾을 수 없습니다.' }, 404, env, request);
          }
          if (String(target.role) === 'admin') {
            const admRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?`).bind(targetId).first();
            if (Number(admRow && admRow.cnt) === 0) {
              return jsonResp({ ok: false, error: '마지막 관리자 계정은 삭제할 수 없습니다.' }, 400, env, request);
            }
          }
          await db.batch([
            db.prepare(`DELETE FROM user_sessions WHERE user_id = ?`).bind(targetId),
            db.prepare(`DELETE FROM user_settings WHERE user_id = ?`).bind(targetId),
            db.prepare(`DELETE FROM user_spend_rules WHERE user_id = ?`).bind(targetId),
            db.prepare(`DELETE FROM users WHERE id = ?`).bind(targetId),
          ]);
          const teamInfo = await recomputeGlobalAutoSync(db);
          return jsonResp({ ok: true, deletedUserId: targetId, users: teamInfo.members }, 200, env, request);
        }
      }

      return jsonResp({ ok: false, error: '지원하지 않는 Auth 경로입니다.' }, 404, env, request);
    }

    // =========================================================
    // Cloudflare D1 endpoints (/d1/init, /d1/clients, /d1/ingest, /d1/data, /d1/momcafe, /d1/spend-rules, /d1/calendar)
    // =========================================================
    if (url.pathname.startsWith('/d1/')) {
      if (!db) {
        return jsonResp({ ok: false, error: 'D1 데이터베이스 바인딩(DB)이 아직 설정되지 않았습니다.' }, 500, env, request);
      }

      try {
        // POST /d1/init — 테이블 생성 (자동 실행되지만 수동 초기화도 지원)
        if (request.method === 'POST' && url.pathname === '/d1/init') {
          await ensureSchema(db, true);
          return jsonResp({ ok: true, message: 'D1 스키마 초기화 완료' }, 200, env, request);
        }

        // POST /d1/clients — _설정 업체 메타 일괄 upsert (+ 로그인 사용자별 내 담당 업체/오버라이드 분리 저장)
        if (request.method === 'POST' && url.pathname === '/d1/clients') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          const clients = Array.isArray(body.clients) ? body.clients : [];
          const nowStr = nowIsoKst();

          if (auth.user) {
            // Session user saving client configs: update user's personal myClients + clientOverrides,
            // update shared non-personal fields (name, manager, memo), and recompute global auto_sync union.
            const curSet = await getOrCreateUserSettings(db, auth.user.id);
            const mySet = new Set(curSet.myClients);
            const overrides = { ...curSet.clientOverrides };

            if (Array.isArray(body.replaceMyClients)) {
              mySet.clear();
              body.replaceMyClients.map(String).filter(Boolean).forEach(t => mySet.add(t));
            }

            const sharedStmts = [];
            for (const c of clients) {
              if (!c || !(c.tabName || c.name)) continue;
              const tab = String(c.tabName || c.name).trim();
              if (!Array.isArray(body.replaceMyClients) && c.autoSync !== undefined) {
                if (c.autoSync) mySet.add(tab);
                else mySet.delete(tab);
              }
              overrides[tab] = {
                group: String(c.group ?? (overrides[tab]?.group || '')).trim(),
                targetRoas: toNum(c.targetRoas, overrides[tab]?.targetRoas || 300) || 300,
                dailyBudget: toNum(c.dailyBudget, overrides[tab]?.dailyBudget || 0),
                status: String(c.status || overrides[tab]?.status || '활성').trim() || '활성',
                alertEnabled: c.alertEnabled === undefined ? (overrides[tab]?.alertEnabled !== false) : Boolean(c.alertEnabled),
              };
              sharedStmts.push(db.prepare(`
                UPDATE clients SET
                  name = COALESCE(NULLIF(?, ''), name),
                  manager = ?,
                  updated_at = ?
                WHERE tab_name = ?
              `).bind(
                String(c.name || '').trim(),
                String(c.manager || '').trim(),
                nowStr,
                tab
              ));
            }

            if (sharedStmts.length) await runBatches(db, sharedStmts, 80);

            const nextMyClients = Array.from(mySet);
            await db.prepare(`
              UPDATE user_settings SET my_clients_json = ?, client_overrides_json = ?, updated_at = ?
              WHERE user_id = ?
            `).bind(JSON.stringify(nextMyClients), JSON.stringify(overrides), nowStr, auth.user.id).run();

            const teamInfo = await recomputeGlobalAutoSync(db);
            return jsonResp({
              ok: true,
              upserted: clients.length,
              myClientCount: nextMyClients.length,
              globalAutoSyncCount: teamInfo.unionSet.size,
              updatedAt: nowStr,
            }, 200, env, request);
          }

          // Machine-to-machine (GitHub Actions / X-Trigger-Key): upsert shared client catalog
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
          // Preserve union of active team users' client assignments if users exist
          await recomputeGlobalAutoSync(db);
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

        // GET /d1/data?days=60&scope=mine|team — 대시보드 초고속 번들 조회 (사용자별 내 담당 업체 오버레이)
        if (request.method === 'GET' && url.pathname === '/d1/data') {
          await ensureSchema(db);
          const days = Math.max(7, Math.min(180, Math.floor(Number(url.searchParams.get('days')) || 60)));
          const maxRow = await db.prepare(`SELECT MAX(stat_date) AS max_d FROM ad_stats`).first();
          const maxDate = maxRow && maxRow.max_d ? String(maxRow.max_d) : '';
          const minCut = maxDate ? shiftDateIso(maxDate, -(days - 1)) : '';

          const clientRes = await db.prepare(`SELECT * FROM clients ORDER BY name ASC`).all();
          const metaRow = await db.prepare(`SELECT value FROM sync_meta WHERE key = 'last_ingest_at'`).first();
          const updatedAt = (metaRow && metaRow.value) ? String(metaRow.value) : nowIsoKst();

          const teamInfo = await getTeamClientOwnersMap(db);
          let userSettings = null;
          let mySet = null;
          let overrides = {};
          let scope = 'mine';
          if (auth.user) {
            userSettings = await getOrCreateUserSettings(db, auth.user.id);
            mySet = new Set(userSettings.myClients);
            overrides = userSettings.clientOverrides || {};
            const reqScope = String(url.searchParams.get('scope') || userSettings.viewScope || 'mine');
            scope = (reqScope === 'team' && auth.isAdmin) ? 'team' : 'mine';
          }

          const cfgMap = {};
          const configClients = (clientRes.results || []).map(c => {
            const tab = String(c.tab_name);
            const ov = overrides[tab] || null;
            const globalAuto = teamInfo.members.length > 0
              ? teamInfo.unionSet.has(tab)
              : (Number(c.auto_sync) === 1);
            const isMine = mySet ? mySet.has(tab) : globalAuto;
            const effectiveAuto = mySet
              ? (scope === 'team' ? globalAuto : isMine)
              : globalAuto;
            const obj = {
              tabName: tab,
              name: String(c.name || c.tab_name),
              targetRoas: ov && ov.targetRoas ? toNum(ov.targetRoas, 300) : toNum(c.target_roas, 300),
              dailyBudget: ov && ov.dailyBudget !== undefined ? toNum(ov.dailyBudget, 0) : toNum(c.daily_budget, 0),
              manager: String(c.manager || ''),
              status: ov && ov.status ? String(ov.status) : String(c.status || '활성'),
              alertEnabled: ov && ov.alertEnabled !== undefined ? Boolean(ov.alertEnabled) : (Number(c.alert_enabled) !== 0),
              memo: String(c.memo || ''),
              group: ov && ov.group !== undefined ? String(ov.group || '') : String(c.grp || ''),
              bizmoney: (c.bizmoney === null || c.bizmoney === undefined) ? null : toNum(c.bizmoney, 0),
              autoSync: effectiveAuto,
              isMine,
              globalAutoSync: globalAuto,
              owners: teamInfo.ownersByTab[tab] || [],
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
              isMine: false,
              globalAutoSync: false,
              owners: [],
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

          // Bundle D1 calendar events if present
          const calRes = await db.prepare(`SELECT * FROM calendar_events ORDER BY event_date ASC, updated_at DESC LIMIT 1000`).all();
          const d1Calendar = (calRes.results || []).map(ev => ({
            id: String(ev.id),
            ownerUserId: Number(ev.owner_user_id) || 0,
            ownerName: String(ev.owner_name || ''),
            date: String(ev.event_date || ''),
            client: String(ev.client || '전체'),
            title: String(ev.title || ''),
            category: String(ev.category || '기타'),
            assignee: String(ev.assignee || ''),
            isDone: Number(ev.is_done) === 1,
            doneBy: String(ev.done_by || ''),
            doneAt: String(ev.done_at || ''),
            memo: String(ev.memo || ''),
          }));

          return jsonResp({
            ok: true,
            source: 'd1',
            scope,
            updatedAt,
            totalRows,
            minDate: allDates[0] || '',
            maxDate: allDates[allDates.length - 1] || '',
            dates: allDates,
            clients,
            configClients,
            rowsByClient,
            d1Calendar,
            userSettings,
          }, 200, env, request);
        }

        // GET /d1/calendar — D1 일정 목록 조회
        if (request.method === 'GET' && url.pathname === '/d1/calendar') {
          await ensureSchema(db);
          const calRes = await db.prepare(`SELECT * FROM calendar_events ORDER BY event_date ASC, updated_at DESC LIMIT 1000`).all();
          const events = (calRes.results || []).map(ev => ({
            id: String(ev.id),
            ownerUserId: Number(ev.owner_user_id) || 0,
            ownerName: String(ev.owner_name || ''),
            date: String(ev.event_date || ''),
            client: String(ev.client || '전체'),
            title: String(ev.title || ''),
            category: String(ev.category || '기타'),
            assignee: String(ev.assignee || ''),
            isDone: Number(ev.is_done) === 1,
            doneBy: String(ev.done_by || ''),
            doneAt: String(ev.done_at || ''),
            memo: String(ev.memo || ''),
          }));
          return jsonResp({ ok: true, events }, 200, env, request);
        }

        // POST /d1/calendar — D1 일정 저장/삭제/일괄동기화
        if (request.method === 'POST' && url.pathname === '/d1/calendar') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          const nowStr = nowIsoKst();
          const ownerId = auth.user ? auth.user.id : 0;
          const ownerName = auth.user ? auth.user.displayName : '';

          if (body.deleteId) {
            await db.prepare(`DELETE FROM calendar_events WHERE id = ?`).bind(String(body.deleteId)).run();
            return jsonResp({ ok: true, deletedId: String(body.deleteId) }, 200, env, request);
          }

          if (body.event && typeof body.event === 'object') {
            const ev = body.event;
            const id = String(ev.id || `ev_${Date.now()}`);
            await db.prepare(`
              INSERT INTO calendar_events (
                id, owner_user_id, owner_name, event_date, client, title, category, assignee, is_done, done_by, done_at, memo, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                event_date = excluded.event_date,
                client = excluded.client,
                title = excluded.title,
                category = excluded.category,
                assignee = excluded.assignee,
                is_done = excluded.is_done,
                done_by = excluded.done_by,
                done_at = excluded.done_at,
                memo = excluded.memo,
                updated_at = excluded.updated_at
            `).bind(
              id,
              Number(ev.ownerUserId) || ownerId,
              String(ev.ownerName || ownerName),
              String(ev.date || ''),
              String(ev.client || '전체'),
              String(ev.title || ''),
              String(ev.category || '기타'),
              String(ev.assignee || ownerName || ''),
              ev.isDone ? 1 : 0,
              String(ev.doneBy || ''),
              String(ev.doneAt || ''),
              String(ev.memo || ''),
              nowStr
            ).run();
            return jsonResp({ ok: true, id }, 200, env, request);
          }

          if (Array.isArray(body.events)) {
            await db.prepare(`DELETE FROM calendar_events`).run();
            const stmts = body.events
              .filter(ev => ev && (ev.title || ev.date))
              .slice(0, 1000)
              .map((ev, idx) => db.prepare(`
                INSERT INTO calendar_events (
                  id, owner_user_id, owner_name, event_date, client, title, category, assignee, is_done, done_by, done_at, memo, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).bind(
                String(ev.id || `ev_${Date.now()}_${idx}`),
                Number(ev.ownerUserId) || ownerId,
                String(ev.ownerName || ownerName),
                String(ev.date || ''),
                String(ev.client || '전체'),
                String(ev.title || ''),
                String(ev.category || '기타'),
                String(ev.assignee || ''),
                ev.isDone ? 1 : 0,
                String(ev.doneBy || ''),
                String(ev.doneAt || ''),
                String(ev.memo || ''),
                nowStr
              ));
            if (stmts.length) await runBatches(db, stmts, 60);
            return jsonResp({ ok: true, count: stmts.length }, 200, env, request);
          }

          return jsonResp({ ok: false, error: '유효한 일정 데이터가 없습니다.' }, 400, env, request);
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
            ownerUserId: Number(r.owner_user_id) || 0,
            ownerName: String(r.owner_name || ''),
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
          const ownerUserId = auth.user ? auth.user.id : (Number(body.ownerUserId) || 0);
          const ownerName = String(body.ownerName || (auth.user ? auth.user.displayName : '')).trim();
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
              task: { id, ym, channel, clientName, cafeName, cafeUrl, workType, targetCount, doneCount, status, workDate, accountNick, keyword, postUrl, memo, ownerUserId, ownerName, updatedAt: nowStr },
            }, 200, env, request);
          }

          const ins = await db.prepare(`
            INSERT INTO momcafe_tasks (
              ym, channel, client_name, cafe_name, cafe_url,
              work_type, target_count, done_count, status,
              work_date, account_nick, keyword, post_url, memo, owner_user_id, owner_name, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            ym, channel, clientName, cafeName, cafeUrl,
            workType, targetCount, doneCount, status,
            workDate, accountNick, keyword, postUrl, memo, ownerUserId, ownerName, nowStr, nowStr
          ).run();
          const newId = Number(ins.meta && ins.meta.last_row_id ? ins.meta.last_row_id : 0);
          return jsonResp({
            ok: true,
            task: { id: newId, ym, channel, clientName, cafeName, cafeUrl, workType, targetCount, doneCount, status, workDate, accountNick, keyword, postUrl, memo, ownerUserId, ownerName, createdAt: nowStr, updatedAt: nowStr },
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
                work_date, account_nick, keyword, post_url, memo, owner_user_id, owner_name, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '예정', '', ?, ?, '', ?, ?, ?, ?, ?)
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
              Number(r.owner_user_id) || (auth.user ? auth.user.id : 0),
              String(r.owner_name || (auth.user ? auth.user.displayName : '')),
              nowStr,
              nowStr
            ));
          }
          if (stmts.length) await runBatches(db, stmts, 60);
          return jsonResp({ ok: true, fromYm, toYm, cloned: stmts.length, skipped: srcRows.length - stmts.length }, 200, env, request);
        }

        // GET /d1/spend-rules — 사용자별 월 광고비 정산 규칙 조회 (관리자는 ?userId=<id> 조회 지원)
        if (request.method === 'GET' && url.pathname === '/d1/spend-rules') {
          await ensureSchema(db);
          let targetUserId = auth.user ? auth.user.id : 0;
          const qUid = Number(url.searchParams.get('userId') || 0);
          if (auth.isAdmin && qUid > 0) targetUserId = qUid;

          let rows = [];
          if (targetUserId > 0) {
            const uRes = await db.prepare(`SELECT * FROM user_spend_rules WHERE user_id = ? ORDER BY tab_name ASC`).bind(targetUserId).all();
            rows = uRes.results || [];
            // One-time lazy fallback for user #1 if legacy spend_rules had data prior to bootstrap
            if (rows.length === 0 && targetUserId === 1) {
              const legRes = await db.prepare(`SELECT * FROM spend_rules ORDER BY tab_name ASC`).all();
              rows = legRes.results || [];
            }
          } else {
            const legRes = await db.prepare(`SELECT * FROM spend_rules ORDER BY tab_name ASC`).all();
            rows = legRes.results || [];
            if (rows.length === 0) {
              const adminRow = await db.prepare(`SELECT id FROM users WHERE role = 'admin' AND is_active = 1 ORDER BY id ASC LIMIT 1`).first();
              if (adminRow && adminRow.id) {
                targetUserId = Number(adminRow.id);
                const uRes = await db.prepare(`SELECT * FROM user_spend_rules WHERE user_id = ? ORDER BY tab_name ASC`).bind(targetUserId).all();
                rows = uRes.results || [];
              }
            }
          }

          const rules = {};
          for (const r of rows) {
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
          return jsonResp({ ok: true, userId: targetUserId, rules }, 200, env, request);
        }

        // POST /d1/spend-rules — 사용자별 월 광고비 정산 규칙 저장
        if (request.method === 'POST' && url.pathname === '/d1/spend-rules') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          let targetUserId = auth.user ? auth.user.id : 0;
          if (auth.isAdmin && Number(body.userId) > 0) targetUserId = Math.floor(Number(body.userId));

          if (body.reset === true) {
            if (targetUserId > 0) {
              await db.prepare(`DELETE FROM user_spend_rules WHERE user_id = ?`).bind(targetUserId).run();
            } else {
              await db.prepare(`DELETE FROM spend_rules`).run();
            }
            return jsonResp({ ok: true, reset: true, userId: targetUserId }, 200, env, request);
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
              if (targetUserId > 0) {
                return db.prepare(`
                  INSERT INTO user_spend_rules (user_id, tab_name, excluded, split_n, excluded_types_json, campaign_rules_json, memo, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(user_id, tab_name) DO UPDATE SET
                    excluded = excluded.excluded,
                    split_n = excluded.split_n,
                    excluded_types_json = excluded.excluded_types_json,
                    campaign_rules_json = excluded.campaign_rules_json,
                    memo = excluded.memo,
                    updated_at = excluded.updated_at
                `).bind(targetUserId, tab, excluded, splitN, JSON.stringify(exTypes), JSON.stringify(campRules), memo, nowStr);
              }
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
          return jsonResp({ ok: true, userId: targetUserId, upserted: stmts.length, updatedAt: nowStr }, 200, env, request);
        }

        // POST /d1/media-master — 네이버 매체 마스터(media_id -> 한글 매체명/분류) 일괄 저장 (GitHub Actions 전용)
        if (request.method === 'POST' && url.pathname === '/d1/media-master') {
          await ensureSchema(db);
          const body = await request.json().catch(() => ({}));
          const items = Array.isArray(body.items) ? body.items : [];
          const nowStr = nowIsoKst();
          const stmts = items
            .filter(it => it && String(it.id || '').trim() && String(it.name || '').trim())
            .map(it => db.prepare(`
              INSERT INTO media_master (media_id, name, url, is_naver, is_pc, is_mobile, is_search, is_contents, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(media_id) DO UPDATE SET
                name = excluded.name,
                url = excluded.url,
                is_naver = excluded.is_naver,
                is_pc = excluded.is_pc,
                is_mobile = excluded.is_mobile,
                is_search = excluded.is_search,
                is_contents = excluded.is_contents,
                updated_at = excluded.updated_at
            `).bind(
              String(it.id).trim(),
              String(it.name).trim(),
              String(it.url || '').trim(),
              it.isNaver ? 1 : 0,
              it.isPc ? 1 : 0,
              it.isMobile ? 1 : 0,
              it.isSearch ? 1 : 0,
              it.isContents ? 1 : 0,
              nowStr
            ));
          if (stmts.length) await runBatches(db, stmts, 80);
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
        // (호출당 최대 400개 코드 · 병렬 D1 IN 조회로 타임아웃/서브리퀘스트 한도 완벽 방지)
        if (request.method === 'POST' && url.pathname === '/naver/master-media') {
          const reqCodes = Array.isArray(body.mediaCodes)
            ? Array.from(new Set(body.mediaCodes.map(c => String(c || '').trim()).filter(Boolean))).slice(0, 400)
            : [];
          const mediaMap = {};
          if (reqCodes.length) {
            for (const c of reqCodes) {
              if (COMMON_NAVER_MEDIA[c]) mediaMap[c] = COMMON_NAVER_MEDIA[c];
            }
          } else {
            Object.assign(mediaMap, COMMON_NAVER_MEDIA);
          }
          let d1Hits = 0;
          if (db) {
            try {
              await ensureSchema(db);
              if (reqCodes.length) {
                const chunks = [];
                for (let i = 0; i < reqCodes.length; i += 100) chunks.push(reqCodes.slice(i, i + 100));
                const results = await Promise.all(chunks.map(chunk => {
                  const placeholders = chunk.map(() => '?').join(',');
                  return db.prepare(
                    `SELECT media_id, name, url, is_naver, is_pc, is_mobile, is_search, is_contents FROM media_master WHERE media_id IN (${placeholders})`
                  ).bind(...chunk).all();
                }));
                for (const res of results) {
                  for (const r of (res.results || [])) {
                    const id = String(r.media_id || '');
                    if (!id || !r.name) continue;
                    mediaMap[id] = {
                      name: String(r.name),
                      url: String(r.url || ''),
                      isNaver: Number(r.is_naver) === 1,
                      isPc: Number(r.is_pc) === 1,
                      isMobile: Number(r.is_mobile) === 1,
                      isSearch: Number(r.is_search) === 1,
                      isContents: Number(r.is_contents) === 1,
                    };
                    d1Hits++;
                  }
                }
              } else {
                const res = await db.prepare(
                  `SELECT media_id, name, url, is_naver, is_pc, is_mobile, is_search, is_contents FROM media_master LIMIT 1000`
                ).all();
                for (const r of (res.results || [])) {
                  const id = String(r.media_id || '');
                  if (!id || !r.name) continue;
                  mediaMap[id] = {
                    name: String(r.name),
                    url: String(r.url || ''),
                    isNaver: Number(r.is_naver) === 1,
                    isPc: Number(r.is_pc) === 1,
                    isMobile: Number(r.is_mobile) === 1,
                    isSearch: Number(r.is_search) === 1,
                    isContents: Number(r.is_contents) === 1,
                  };
                  d1Hits++;
                }
              }
            } catch (_) {}
          }
          return jsonResp({ ok: true, mediaMap, count: Object.keys(mediaMap).length, d1Hits, source: d1Hits > 0 ? 'd1' : 'builtin' }, 200, env, request);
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
