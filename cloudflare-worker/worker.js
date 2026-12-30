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
                  customer_id_masked, has_sheet, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                  has_customer_id = excluded.has_customer_id,
                  customer_id_masked = CASE WHEN excluded.customer_id_masked != '' THEN excluded.customer_id_masked ELSE clients.customer_id_masked END,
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
