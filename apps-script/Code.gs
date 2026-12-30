/**
 * DV REVI - 업체별 네이버 검색광고 성과 대시보드 (Google Apps Script)
 *
 * 사용법:
 * 1. Google 스프레드시트 상단 메뉴 [확장 프로그램] -> [Apps Script]
 * 2. 기존 코드를 모두 지우고 이 파일 내용을 붙여넣기 후 저장
 * 3. 우측 상단 [배포] -> [새 배포] -> 유형: [웹 앱]
 *    - 실행 사용자: 나
 *    - 액세스 권한: 모든 사용자 (또는 조직 내 사용자)
 * 4. 생성된 웹 앱 URL(.../exec)을 DV REVI 대시보드 [설정]에 입력
 *
 * 선택: 매일 아침 자동 이슈 감지 트리거
 * - 좌측 [트리거] 메뉴 -> 트리거 추가
 * - 실행할 함수: sendMorningBriefingTrigger / 시간 기반 / 일 타이머 / 오전 8시~9시
 * - 프로젝트 설정 -> 스크립트 속성에 아래 값을 추가하면 이메일/웹훅도 자동 발송됩니다.
 *   - ALERT_EMAIL: 수신 이메일 (쉼표로 복수 지정 가능)
 *   - ALERT_WEBHOOK_URL: Slack/Discord/Dooray/Google Chat 등 Incoming Webhook URL
 */

const SYSTEM_TABS = {
  config: {
    name: '_설정',
    headers: ['업체명', '시트탭명', '목표ROAS(%)', '일예산(원)', '담당자', '상태', '알림활성', '메모', 'CUSTOMER_ID', '자동수집', '그룹', '비즈머니']
  },
  calendar: {
    name: '_캘린더',
    headers: ['event_id', 'date', 'client', 'title', 'category', 'assignee', 'is_done', 'done_by', 'done_at', 'memo']
  },
  alerts: {
    name: '_알림로그',
    headers: ['alert_id', 'created_at', 'date', 'client', 'severity', 'title', 'body', 'read']
  }
};

const AD_HEADERS = ['날짜', '캠페인유형', '캠페인', '광고그룹', '노출수', '클릭수', '총비용', '구매완료 전환수', '구매완료 전환매출액(원)', '업데이트일시'];
const IGNORED_TAB_NAMES = ['사용안내', '가이드', 'guide', 'README', 'readme'];
const DEFAULT_TARGET_ROAS = 300;
const TIMEZONE = 'Asia/Seoul';

function safeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa.length || !sb.length || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

function verifySyncSecret(supplied) {
  const expected = PropertiesService.getScriptProperties().getProperty('SYNC_SECRET');
  if (!expected) return true; // Optional until configured in Script Properties
  return safeEqualStr(supplied, expected);
}

function verifyDashboardWriteKey(supplied) {
  const expected = PropertiesService.getScriptProperties().getProperty('DASHBOARD_KEY');
  if (!expected) return true; // Optional until configured in Script Properties
  return safeEqualStr(supplied, expected);
}

function getSecurityStatus() {
  const props = PropertiesService.getScriptProperties();
  return {
    syncSecretConfigured: Boolean(props.getProperty('SYNC_SECRET')),
    dashboardKeyConfigured: Boolean(props.getProperty('DASHBOARD_KEY'))
  };
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateSheet(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    if (headers && headers.length) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]);
      sh.setFrozenRows(1);
    }
  }
  return sh;
}

function isClientTab(name) {
  if (!name) return false;
  const trimmed = String(name).trim();
  if (trimmed.startsWith('_')) return false;
  if (IGNORED_TAB_NAMES.indexOf(trimmed) !== -1) return false;
  return true;
}

function normDate(v) {
  if (!v && v !== 0) return '';
  if (v instanceof Date && !isNaN(v.getTime())) {
    return Utilities.formatDate(v, TIMEZONE, 'yyyy-MM-dd');
  }
  const s = String(v).trim()
    .replace(/\./g, '-')
    .replace(/\//g, '-')
    .replace(/\s+/g, '')
    .replace(/-$/, '');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return '';
  return m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0');
}

function toNum(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  if (v === null || v === undefined || v === '') return 0;
  const cleaned = String(v).replace(/[,원%\s₩]/g, '').trim();
  const n = Number(cleaned);
  return isFinite(n) ? n : 0;
}

function findHeaderIndex(headers, candidates) {
  const norm = headers.map(h => String(h || '').replace(/\s+/g, '').toLowerCase());
  for (let i = 0; i < candidates.length; i++) {
    const target = candidates[i].replace(/\s+/g, '').toLowerCase();
    const exact = norm.indexOf(target);
    if (exact !== -1) return exact;
  }
  for (let i = 0; i < candidates.length; i++) {
    const target = candidates[i].replace(/\s+/g, '').toLowerCase();
    for (let j = 0; j < norm.length; j++) {
      if (norm[j] && norm[j].indexOf(target) !== -1) return j;
    }
  }
  return -1;
}

function readConfigMap() {
  const sh = getOrCreateSheet(SYSTEM_TABS.config.name, SYSTEM_TABS.config.headers);
  const lastRow = sh.getLastRow();
  const map = {};
  if (lastRow <= 1) return map;
  const colCount = Math.max(8, Math.min(SYSTEM_TABS.config.headers.length, sh.getLastColumn()));
  const rows = sh.getRange(2, 1, lastRow - 1, colCount).getValues();
  rows.forEach(r => {
    const name = String(r[0] || '').trim();
    const tab = String(r[1] || name).trim();
    if (!tab) return;
    map[tab] = {
      name: name || tab,
      tabName: tab,
      targetRoas: toNum(r[2]) || DEFAULT_TARGET_ROAS,
      dailyBudget: toNum(r[3]) || 0,
      manager: String(r[4] || '').trim(),
      status: String(r[5] || '활성').trim() || '활성',
      alertEnabled: String(r[6]).toUpperCase() !== 'FALSE',
      memo: String(r[7] || '').trim(),
      customerId: r.length > 8 ? String(r[8] || '').replace(/[^\d]/g, '').trim() : '',
      autoSync: r.length > 9 ? String(r[9]).toUpperCase() === 'TRUE' : false,
      group: r.length > 10 ? String(r[10] || '').trim() : '',
      bizmoney: r.length > 11 && r[11] !== '' ? toNum(r[11]) : null
    };
  });
  return map;
}

function readClientSheetRows(sh, days, startCut, endCut) {
  const lastRow = sh.getLastRow();
  const lastCol = sh.getLastColumn();
  if (lastRow <= 1 || lastCol < 5) return [];

  const allVals = sh.getRange(1, 1, lastRow, Math.min(lastCol, 12)).getValues();
  // Detect header row within first 5 rows (handles Naver CSV title row)
  let headerIdx = 0;
  for (let i = 0; i < Math.min(5, allVals.length); i++) {
    const joined = allVals[i].join(' ');
    if (joined.indexOf('캠페인') !== -1 || joined.indexOf('노출') !== -1 || joined.indexOf('클릭') !== -1) {
      headerIdx = i;
      break;
    }
  }
  const headers = allVals[headerIdx];
  const iDate = findHeaderIndex(headers, ['날짜', '일별', '일자', 'date']);
  const iType = findHeaderIndex(headers, ['캠페인유형', '유형', '매체구분', 'type']);
  const iCamp = findHeaderIndex(headers, ['캠페인', '캠페인명', 'campaign']);
  const iGrp  = findHeaderIndex(headers, ['광고그룹', '광고그룹명', '그룹', 'adgroup']);
  const iImp  = findHeaderIndex(headers, ['노출수', '노출', 'impressions']);
  const iClk  = findHeaderIndex(headers, ['클릭수', '클릭', 'clicks']);
  const iCost = findHeaderIndex(headers, ['총비용', '총비용(vat포함,원)', '비용', '광고비', 'cost']);
  const iConv = findHeaderIndex(headers, ['구매완료전환수', '구매전환수', '전환수', 'conversions']);
  const iRev  = findHeaderIndex(headers, ['구매완료전환매출액(원)', '구매완료전환매출액', '전환매출액(원)', '전환매출액', '매출액', 'revenue']);

  if (iDate === -1 || iCost === -1) return [];

  const rows = [];
  const dateSet = {};
  for (let i = headerIdx + 1; i < allVals.length; i++) {
    const r = allVals[i];
    const d = normDate(r[iDate]);
    if (!d) continue;
    dateSet[d] = true;
    rows.push([
      d,
      iType !== -1 ? String(r[iType] || '').trim() : '',
      iCamp !== -1 ? String(r[iCamp] || '').trim() : '',
      iGrp !== -1 ? String(r[iGrp] || '').trim() : '',
      iImp !== -1 ? toNum(r[iImp]) : 0,
      iClk !== -1 ? toNum(r[iClk]) : 0,
      iCost !== -1 ? toNum(r[iCost]) : 0,
      iConv !== -1 ? toNum(r[iConv]) : 0,
      iRev !== -1 ? toNum(r[iRev]) : 0
    ]);
  }

  if (!rows.length) return [];
  const dates = Object.keys(dateSet).sort();
  let minD = startCut || '';
  if (!minD && days > 0) {
    const cutIdx = Math.max(0, dates.length - days);
    minD = dates[cutIdx];
  }
  const maxD = endCut || dates[dates.length - 1];
  return rows.filter(r => (!minD || r[0] >= minD) && (!maxD || r[0] <= maxD));
}

function readCalendar() {
  const sh = getOrCreateSheet(SYSTEM_TABS.calendar.name, SYSTEM_TABS.calendar.headers);
  const lastRow = sh.getLastRow();
  if (lastRow <= 1) return [];
  return sh.getRange(2, 1, lastRow - 1, SYSTEM_TABS.calendar.headers.length).getDisplayValues()
    .filter(r => r[0])
    .map(r => ({
      id: String(r[0]),
      date: normDate(r[1]),
      client: String(r[2] || '전체').trim(),
      title: String(r[3] || '').trim(),
      category: String(r[4] || '기타').trim(),
      assignee: String(r[5] || '').trim(),
      isDone: String(r[6]).toUpperCase() === 'TRUE',
      doneBy: String(r[7] || '').trim(),
      doneAt: String(r[8] || '').trim(),
      memo: String(r[9] || '').trim()
    }));
}

function readAlerts() {
  const sh = getOrCreateSheet(SYSTEM_TABS.alerts.name, SYSTEM_TABS.alerts.headers);
  const lastRow = sh.getLastRow();
  if (lastRow <= 1) return [];
  return sh.getRange(2, 1, lastRow - 1, SYSTEM_TABS.alerts.headers.length).getDisplayValues()
    .filter(r => r[0])
    .map(r => ({
      id: String(r[0]),
      createdAt: String(r[1] || ''),
      date: normDate(r[2]),
      client: String(r[3] || '전체'),
      severity: String(r[4] || 'info'),
      title: String(r[5] || ''),
      body: String(r[6] || ''),
      read: String(r[7]).toUpperCase() === 'TRUE'
    }))
    .reverse();
}

function buildMetaAndData(days, includeRows) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const configMap = readConfigMap();
  const sheets = ss.getSheets();
  const clients = [];
  const rowsByClient = {};
  const allDatesSet = {};
  let totalRows = 0;

  sheets.forEach(sh => {
    const tabName = sh.getName();
    if (!isClientTab(tabName)) return;
    const rows = readClientSheetRows(sh, days || 90, '', '');
    const dSet = {};
    rows.forEach(r => { dSet[r[0]] = true; allDatesSet[r[0]] = true; });
    const dates = Object.keys(dSet).sort();
    const cfg = configMap[tabName] || {
      name: tabName,
      tabName,
      targetRoas: DEFAULT_TARGET_ROAS,
      dailyBudget: 0,
      manager: '',
      status: '활성',
      alertEnabled: true,
      memo: ''
    };
    clients.push({
      tabName,
      name: cfg.name || tabName,
      targetRoas: cfg.targetRoas,
      dailyBudget: cfg.dailyBudget,
      manager: cfg.manager,
      status: cfg.status,
      alertEnabled: cfg.alertEnabled,
      memo: cfg.memo,
      group: cfg.group || '',
      bizmoney: cfg.bizmoney,
      autoSync: Boolean(cfg.autoSync),
      hasCustomerId: Boolean(cfg.customerId),
      customerIdMasked: cfg.customerId ? ('****' + String(cfg.customerId).slice(-4)) : '',
      rowCount: rows.length,
      dateCount: dates.length,
      minDate: dates[0] || '',
      maxDate: dates[dates.length - 1] || ''
    });
    totalRows += rows.length;
    if (includeRows) rowsByClient[tabName] = rows;
  });

  const configClients = Object.values(configMap).map(cfg => {
    const hasSheet = Boolean(ss.getSheetByName(cfg.tabName));
    const cid = String(cfg.customerId || '');
    return {
      tabName: cfg.tabName,
      name: cfg.name || cfg.tabName,
      targetRoas: cfg.targetRoas,
      dailyBudget: cfg.dailyBudget,
      manager: cfg.manager,
      status: cfg.status,
      alertEnabled: cfg.alertEnabled,
      memo: cfg.memo,
      group: cfg.group || '',
      bizmoney: cfg.bizmoney,
      autoSync: Boolean(cfg.autoSync),
      hasCustomerId: Boolean(cid),
      customerIdMasked: cid ? ('****' + cid.slice(-4)) : '',
      hasSheet
    };
  });

  const allDates = Object.keys(allDatesSet).sort();
  return {
    spreadsheetTitle: ss.getName(),
    spreadsheetUrl: ss.getUrl(),
    updatedAt: Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss'),
    totalRows,
    minDate: allDates[0] || '',
    maxDate: allDates[allDates.length - 1] || '',
    dates: allDates,
    clients,
    configClients,
    rowsByClient: includeRows ? rowsByClient : undefined
  };
}

function summarizeDay(rows, dateStr) {
  let imp = 0, click = 0, cost = 0, conv = 0, rev = 0;
  rows.forEach(r => {
    if (r[0] !== dateStr) return;
    imp += r[4]; click += r[5]; cost += r[6]; conv += r[7]; rev += r[8];
  });
  return {
    imp, click, cost, conv, rev,
    roas: cost > 0 ? (rev / cost) * 100 : 0,
    ctr: imp > 0 ? (click / imp) * 100 : 0,
    cpc: click > 0 ? cost / click : 0
  };
}

function detectIssuesFromData(bundle) {
  const issues = [];
  const todayStr = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
  const todayMs = new Date(todayStr + 'T00:00:00+09:00').getTime();

  bundle.clients.forEach(c => {
    if (c.status !== '활성' || !c.alertEnabled) return;
    const rows = (bundle.rowsByClient && bundle.rowsByClient[c.tabName]) || [];
    if (!rows.length) {
      issues.push({
        client: c.name, severity: 'warning', date: todayStr,
        title: '데이터 없음',
        body: `${c.tabName} 탭에 인식 가능한 광고 데이터가 없습니다.`
      });
      return;
    }

    const dates = Array.from(new Set(rows.map(r => r[0]))).sort();
    const latestDate = dates[dates.length - 1];
    const prevDate = dates.length > 1 ? dates[dates.length - 2] : '';

    // Stale data check (> 2 days old)
    const latestMs = new Date(latestDate + 'T00:00:00+09:00').getTime();
    const diffDays = Math.floor((todayMs - latestMs) / 86400000);
    if (diffDays >= 2) {
      issues.push({
        client: c.name, severity: 'warning', date: latestDate,
        title: `데이터 미갱신 (${diffDays}일 경과)`,
        body: `최근 데이터가 ${latestDate} 기준입니다. 시트 업데이트 여부를 확인하세요.`
      });
    }

    const cur = summarizeDay(rows, latestDate);
    const prev = prevDate ? summarizeDay(rows, prevDate) : null;

    if (cur.cost > 0 && cur.roas < c.targetRoas * 0.8) {
      issues.push({
        client: c.name, severity: 'critical', date: latestDate,
        title: `목표 ROAS 크게 미달 (${Math.round(cur.roas)}% / 목표 ${c.targetRoas}%)`,
        body: `${latestDate} 비용 ${Math.round(cur.cost).toLocaleString()}원, 매출 ${Math.round(cur.rev).toLocaleString()}원`
      });
    } else if (cur.cost > 0 && cur.roas < c.targetRoas) {
      issues.push({
        client: c.name, severity: 'warning', date: latestDate,
        title: `목표 ROAS 미달 (${Math.round(cur.roas)}% / 목표 ${c.targetRoas}%)`,
        body: `${latestDate} 전일 비용 대비 매출 효율 점검이 필요합니다.`
      });
    }

    if (prev && prev.cost > 0) {
      const costChg = ((cur.cost - prev.cost) / prev.cost) * 100;
      if (costChg >= 30) {
        issues.push({
          client: c.name, severity: 'warning', date: latestDate,
          title: `전일 대비 비용 급증 (+${Math.round(costChg)}%)`,
          body: `${Math.round(prev.cost).toLocaleString()}원 → ${Math.round(cur.cost).toLocaleString()}원`
        });
      }
      if (prev.roas > 0 && ((cur.roas - prev.roas) / prev.roas) * 100 <= -25) {
        issues.push({
          client: c.name, severity: 'critical', date: latestDate,
          title: `전일 대비 ROAS 급락 (${Math.round(prev.roas)}% → ${Math.round(cur.roas)}%)`,
          body: `전환수 ${prev.conv}건 → ${cur.conv}건`
        });
      }
    }

    if (c.dailyBudget > 0 && cur.cost > c.dailyBudget * 1.15) {
      issues.push({
        client: c.name, severity: 'warning', date: latestDate,
        title: `일예산 초과 집행 (${Math.round((cur.cost / c.dailyBudget) * 100)}%)`,
        body: `설정 일예산 ${Math.round(c.dailyBudget).toLocaleString()}원 / 집행 ${Math.round(cur.cost).toLocaleString()}원`
      });
    }

    // Campaign zero conversion warning
    const campMap = {};
    rows.filter(r => r[0] === latestDate).forEach(r => {
      const key = r[2] || '기타';
      if (!campMap[key]) campMap[key] = { cost: 0, conv: 0 };
      campMap[key].cost += r[6];
      campMap[key].conv += r[7];
    });
    Object.keys(campMap).forEach(camp => {
      const v = campMap[camp];
      if (v.cost >= 100000 && v.conv === 0) {
        issues.push({
          client: c.name, severity: 'warning', date: latestDate,
          title: `${camp} 캠페인 무전환`,
          body: `비용 ${Math.round(v.cost).toLocaleString()}원 집행 대비 구매 전환 0건`
        });
      }
    });
  });

  return issues;
}

function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    const action = p.action || 'bundle';
    const days = Math.min(180, Math.max(7, Number(p.days) || 60));

    if (action === 'meta') {
      const meta = buildMetaAndData(days, false);
      return jsonOut(Object.assign({ ok: true }, meta));
    }

    if (action === 'sync_targets') {
      if (!verifySyncSecret(p.secret)) return jsonOut({ ok: false, error: '인증 실패 (SYNC_SECRET 불일치)' });
      const cfgMap = readConfigMap();
      const targets = Object.values(cfgMap).filter(c => c.autoSync && c.customerId && c.status !== '일시정지');
      return jsonOut({ ok: true, count: targets.length, targets });
    }

    if (action === 'calendar_get') {
      return jsonOut({ ok: true, events: readCalendar() });
    }

    if (action === 'alerts_get') {
      return jsonOut({ ok: true, alerts: readAlerts() });
    }

    if (action === 'client_rows') {
      const clientTab = String(p.client || '').trim();
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sh = ss.getSheetByName(clientTab);
      if (!sh || !isClientTab(clientTab)) {
        return jsonOut({ ok: false, error: '업체 시트 탭을 찾을 수 없습니다: ' + clientTab });
      }
      const rows = readClientSheetRows(sh, days, p.start || '', p.end || '');
      return jsonOut({ ok: true, client: clientTab, rows });
    }

    if (action === 'all_rows') {
      const data = buildMetaAndData(days, true);
      return jsonOut(Object.assign({ ok: true }, data));
    }

    if (action === 'issues') {
      const data = buildMetaAndData(days, true);
      const issues = detectIssuesFromData(data);
      return jsonOut({ ok: true, date: data.maxDate, count: issues.length, issues });
    }

    // Default: full bootstrap bundle (single fast HTTP round-trip)
    const data = buildMetaAndData(days, true);
    const calendar = readCalendar();
    const alerts = readAlerts();
    const issues = p.skipIssues === '1' ? [] : detectIssuesFromData(data);
    return jsonOut(Object.assign({ ok: true, calendar, alerts, issues, securityStatus: getSecurityStatus() }, data));
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}

function replaceRows(tabCfg, rows) {
  const sh = getOrCreateSheet(tabCfg.name, tabCfg.headers);
  const lastRow = sh.getLastRow();
  if (lastRow > 1) sh.getRange(2, 1, lastRow - 1, tabCfg.headers.length).clearContent();
  if (rows.length > 0) sh.getRange(2, 1, rows.length, tabCfg.headers.length).setValues(rows);
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const action = body.action || '';

    const isDashboardWrite = ['calendar_save', 'calendar_upsert', 'calendar_delete', 'alert_ack', 'config_save'].indexOf(action) !== -1;
    if (isDashboardWrite && !verifyDashboardWriteKey(body.dashboardKey)) {
      return jsonOut({ ok: false, error: '인증 실패 (DASHBOARD_KEY 불일치)' });
    }

    if (action === 'calendar_save') {
      const rows = (body.events || []).map(ev => [
        ev.id || ('ev_' + Date.now()),
        normDate(ev.date),
        ev.client || '전체',
        ev.title || '',
        ev.category || '기타',
        ev.assignee || '',
        Boolean(ev.isDone),
        ev.doneBy || '',
        ev.doneAt || '',
        ev.memo || ''
      ]);
      replaceRows(SYSTEM_TABS.calendar, rows);
      return jsonOut({ ok: true, count: rows.length });
    }

    if (action === 'calendar_upsert') {
      const ev = body.event || {};
      const sh = getOrCreateSheet(SYSTEM_TABS.calendar.name, SYSTEM_TABS.calendar.headers);
      const events = readCalendar();
      const idx = events.findIndex(x => x.id === ev.id);
      const record = {
        id: ev.id || ('ev_' + Date.now()),
        date: normDate(ev.date),
        client: ev.client || '전체',
        title: ev.title || '',
        category: ev.category || '기타',
        assignee: ev.assignee || '',
        isDone: Boolean(ev.isDone),
        doneBy: ev.doneBy || '',
        doneAt: ev.doneAt || '',
        memo: ev.memo || ''
      };
      if (idx >= 0) events[idx] = record; else events.push(record);
      replaceRows(SYSTEM_TABS.calendar, events.map(x => [
        x.id, x.date, x.client, x.title, x.category, x.assignee, x.isDone, x.doneBy, x.doneAt, x.memo
      ]));
      return jsonOut({ ok: true, event: record, count: events.length });
    }

    if (action === 'calendar_delete') {
      const targetId = String(body.id || '');
      const events = readCalendar().filter(x => x.id !== targetId);
      replaceRows(SYSTEM_TABS.calendar, events.map(x => [
        x.id, x.date, x.client, x.title, x.category, x.assignee, x.isDone, x.doneBy, x.doneAt, x.memo
      ]));
      return jsonOut({ ok: true, count: events.length });
    }

    if (action === 'alert_ack') {
      const sh = getOrCreateSheet(SYSTEM_TABS.alerts.name, SYSTEM_TABS.alerts.headers);
      const lastRow = sh.getLastRow();
      if (lastRow <= 1) return jsonOut({ ok: true, updated: 0 });
      const vals = sh.getRange(2, 1, lastRow - 1, SYSTEM_TABS.alerts.headers.length).getValues();
      const targetId = body.id ? String(body.id) : '';
      let updated = 0;
      vals.forEach(r => {
        if (!targetId || String(r[0]) === targetId) {
          if (String(r[7]).toUpperCase() !== 'TRUE') {
            r[7] = true;
            updated++;
          }
        }
      });
      sh.getRange(2, 1, vals.length, SYSTEM_TABS.alerts.headers.length).setValues(vals);
      return jsonOut({ ok: true, updated });
    }

    if (action === 'config_save') {
      const sh = getOrCreateSheet(SYSTEM_TABS.config.name, SYSTEM_TABS.config.headers);
      sh.getRange(1, 1, 1, SYSTEM_TABS.config.headers.length).setValues([SYSTEM_TABS.config.headers]);
      const existing = readConfigMap();
      (body.clients || []).forEach(c => {
        if (!c || !c.tabName || !isClientTab(c.tabName)) return;
        const prev = existing[c.tabName] || {};
        const cid = c.customerId !== undefined ? String(c.customerId || '').replace(/[^\d]/g, '') : String(prev.customerId || '');
        existing[c.tabName] = {
          name: c.name !== undefined ? String(c.name || c.tabName) : (prev.name || c.tabName),
          tabName: String(c.tabName),
          targetRoas: c.targetRoas !== undefined ? (toNum(c.targetRoas) || DEFAULT_TARGET_ROAS) : (prev.targetRoas || DEFAULT_TARGET_ROAS),
          dailyBudget: c.dailyBudget !== undefined ? toNum(c.dailyBudget) : (prev.dailyBudget || 0),
          manager: c.manager !== undefined ? String(c.manager || '') : (prev.manager || ''),
          status: c.status !== undefined ? String(c.status || '활성') : (prev.status || '활성'),
          alertEnabled: c.alertEnabled !== undefined ? Boolean(c.alertEnabled) : (prev.alertEnabled !== false),
          memo: c.memo !== undefined ? String(c.memo || '') : (prev.memo || ''),
          customerId: cid,
          autoSync: c.autoSync !== undefined ? Boolean(c.autoSync) : Boolean(prev.autoSync),
          group: c.group !== undefined ? String(c.group || '').trim() : String(prev.group || ''),
          bizmoney: c.bizmoney !== undefined && c.bizmoney !== null ? toNum(c.bizmoney) : (prev.bizmoney !== undefined ? prev.bizmoney : null)
        };
      });
      const rows = Object.values(existing).map(c => [
        c.name || c.tabName,
        c.tabName,
        toNum(c.targetRoas) || DEFAULT_TARGET_ROAS,
        toNum(c.dailyBudget) || 0,
        c.manager || '',
        c.status || '활성',
        c.alertEnabled !== false,
        c.memo || '',
        c.customerId ? ("'" + c.customerId) : '',
        Boolean(c.autoSync),
        c.group || '',
        c.bizmoney !== null && c.bizmoney !== undefined ? c.bizmoney : ''
      ]);
      replaceRows(SYSTEM_TABS.config, rows);
      return jsonOut({ ok: true, count: rows.length });
    }

    if (action === 'update_client_meta') {
      if (!verifySyncSecret(body.secret)) return jsonOut({ ok: false, error: '인증 실패 (SYNC_SECRET 불일치)' });
      const sh = getOrCreateSheet(SYSTEM_TABS.config.name, SYSTEM_TABS.config.headers);
      sh.getRange(1, 1, 1, SYSTEM_TABS.config.headers.length).setValues([SYSTEM_TABS.config.headers]);
      const tabName = String(body.tabName || '').trim();
      const existing = readConfigMap();
      if (!tabName || !existing[tabName]) return jsonOut({ ok: false, error: '업체 설정 없음: ' + tabName });
      if (body.bizmoney !== undefined && body.bizmoney !== null) existing[tabName].bizmoney = toNum(body.bizmoney);
      const rows = Object.values(existing).map(c => [
        c.name || c.tabName, c.tabName, toNum(c.targetRoas) || DEFAULT_TARGET_ROAS, toNum(c.dailyBudget) || 0,
        c.manager || '', c.status || '활성', c.alertEnabled !== false, c.memo || '',
        c.customerId ? ("'" + c.customerId) : '', Boolean(c.autoSync), c.group || '',
        c.bizmoney !== null && c.bizmoney !== undefined ? c.bizmoney : ''
      ]);
      replaceRows(SYSTEM_TABS.config, rows);
      return jsonOut({ ok: true, tabName, bizmoney: existing[tabName].bizmoney });
    }

    if (action === 'upsert_client_rows') {
      if (!verifySyncSecret(body.secret)) return jsonOut({ ok: false, error: '인증 실패 (SYNC_SECRET 불일치)' });
      const tabName = String(body.tabName || body.client || '').trim();
      if (!tabName || !isClientTab(tabName)) {
        return jsonOut({ ok: false, error: '유효하지 않은 업체 탭명: ' + tabName });
      }
      const inRows = Array.isArray(body.rows) ? body.rows : [];
      if (!inRows.length) return jsonOut({ ok: true, tabName, inserted: 0, updated: 0, totalRows: 0 });

      const sh = getOrCreateSheet(tabName, AD_HEADERS);
      const nowStr = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
      const lastRow = sh.getLastRow();
      const existing = lastRow > 1 ? sh.getRange(2, 1, lastRow - 1, AD_HEADERS.length).getValues() : [];
      const map = {};
      existing.forEach(r => {
        const d = normDate(r[0]); if (!d) return;
        const k = d + '|||' + String(r[1] || '') + '|||' + String(r[2] || '') + '|||' + String(r[3] || '');
        map[k] = [d, String(r[1] || ''), String(r[2] || ''), String(r[3] || ''), toNum(r[4]), toNum(r[5]), toNum(r[6]), toNum(r[7]), toNum(r[8]), String(r[9] || nowStr)];
      });
      let inserted = 0, updated = 0;
      inRows.forEach(r => {
        const d = normDate(r[0]); if (!d) return;
        const type = String(r[1] || ''), camp = String(r[2] || ''), grp = String(r[3] || '');
        const k = d + '|||' + type + '|||' + camp + '|||' + grp;
        if (map[k]) updated++; else inserted++;
        map[k] = [d, type, camp, grp, toNum(r[4]), toNum(r[5]), toNum(r[6]), toNum(r[7]), toNum(r[8]), nowStr];
      });
      const out = Object.values(map).sort((a, b) => a[0].localeCompare(b[0]) || a[2].localeCompare(b[2]) || a[3].localeCompare(b[3]));
      if (lastRow > 1) sh.getRange(2, 1, lastRow - 1, AD_HEADERS.length).clearContent();
      if (out.length > 0) sh.getRange(2, 1, out.length, AD_HEADERS.length).setValues(out);
      return jsonOut({ ok: true, tabName, inserted, updated, totalRows: out.length });
    }

    if (action === 'merge_discovered_clients') {
      if (!verifySyncSecret(body.secret)) return jsonOut({ ok: false, error: '인증 실패 (SYNC_SECRET 불일치)' });
      const incoming = Array.isArray(body.clients) ? body.clients : [];
      const sh = getOrCreateSheet(SYSTEM_TABS.config.name, SYSTEM_TABS.config.headers);
      // Ensure headers include CUSTOMER_ID, 자동수집, 그룹, 비즈머니
      sh.getRange(1, 1, 1, SYSTEM_TABS.config.headers.length).setValues([SYSTEM_TABS.config.headers]);
      const existingMap = readConfigMap();
      const existingIds = {};
      Object.values(existingMap).forEach(c => { if (c.customerId) existingIds[String(c.customerId)] = true; });
      const existingTabs = {};
      Object.keys(existingMap).forEach(t => { existingTabs[t] = true; });

      const toAppend = [];
      let skipped = 0;
      incoming.forEach(item => {
        const cid = String(item.customerId || '').replace(/[^\d]/g, '').trim();
        if (!cid || existingIds[cid]) { skipped++; return; }
        existingIds[cid] = true;
        const rawLabel = String(item.name || item.loginId || ('업체_' + cid)).trim().replace(/[\\/?*[\]:]/g, '_').slice(0, 40);
        let tabName = rawLabel || ('업체_' + cid);
        if (existingTabs[tabName] || !isClientTab(tabName)) tabName = `${rawLabel}_${cid.slice(-4)}`;
        existingTabs[tabName] = true;
        toAppend.push([
          rawLabel || tabName,
          tabName,
          DEFAULT_TARGET_ROAS,
          0,
          '',
          '활성',
          true,
          item.memo || 'API 자동 발견 (내 계정으로 등록하면 매일 자동 수집)',
          "'" + cid,
          false,
          '',
          ''
        ]);
      });
      if (toAppend.length > 0) {
        sh.getRange(sh.getLastRow() + 1, 1, toAppend.length, SYSTEM_TABS.config.headers.length).setValues(toAppend);
      }
      return jsonOut({ ok: true, added: toAppend.length, skipped, totalClients: Object.keys(existingIds).length });
    }

    if (action === 'log_sync_status') {
      if (!verifySyncSecret(body.secret)) return jsonOut({ ok: false, error: '인증 실패 (SYNC_SECRET 불일치)' });
      const sh = getOrCreateSheet(SYSTEM_TABS.alerts.name, SYSTEM_TABS.alerts.headers);
      const nowStr = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
      const todayStr = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
      const severity = String(body.severity || 'good');
      const title = String(body.title || '자동 수집 완료');
      const text = String(body.body || '');
      sh.getRange(sh.getLastRow() + 1, 1, 1, SYSTEM_TABS.alerts.headers.length).setValues([[
        'al_sync_' + Date.now(), nowStr, String(body.date || todayStr), '자동수집', severity, title, text, severity === 'good'
      ]]);
      return jsonOut({ ok: true });
    }

    return jsonOut({ ok: false, error: '지원하지 않는 요청입니다: ' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 매일 아침 시간 기반 트리거용 함수
 * Apps Script [트리거]에서 매일 오전 8~9시 실행으로 등록하세요.
 */
function sendMorningBriefingTrigger() {
  const data = buildMetaAndData(30, true);
  const issues = detectIssuesFromData(data);
  const todayStr = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
  const nowStr = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
  const sh = getOrCreateSheet(SYSTEM_TABS.alerts.name, SYSTEM_TABS.alerts.headers);

  const newRows = [];
  if (issues.length === 0) {
    newRows.push(['al_' + Date.now(), nowStr, data.maxDate || todayStr, '전체', 'good', '전 업체 특이 이슈 없음', '모든 활성 업체가 정상 범위 내 성과입니다.', false]);
  } else {
    issues.slice(0, 30).forEach((it, idx) => {
      newRows.push([
        'al_' + Date.now() + '_' + idx,
        nowStr,
        it.date || todayStr,
        it.client,
        it.severity,
        it.title,
        it.body,
        false
      ]);
    });
  }
  if (newRows.length) {
    sh.getRange(sh.getLastRow() + 1, 1, newRows.length, SYSTEM_TABS.alerts.headers.length).setValues(newRows);
  }

  // Optional: Calendar items due today
  const todayEvents = readCalendar().filter(ev => ev.date === todayStr && !ev.isDone);
  const critCount = issues.filter(i => i.severity === 'critical').length;
  const warnCount = issues.filter(i => i.severity === 'warning').length;

  const lines = [
    `[DV REVI 아침 브리핑 · ${todayStr}]`,
    `데이터 기준일: ${data.maxDate || '-'} | 긴급 ${critCount}건 · 주의 ${warnCount}건 | 오늘 일정 ${todayEvents.length}건`,
    ''
  ];
  issues.slice(0, 10).forEach(i => {
    const tag = i.severity === 'critical' ? '🚨' : (i.severity === 'warning' ? '⚠️' : '✅');
    lines.push(`${tag} [${i.client}] ${i.title} — ${i.body}`);
  });
  if (todayEvents.length) {
    lines.push('', '📅 오늘의 주요 일정:');
    todayEvents.forEach(ev => lines.push(`- [${ev.client}] ${ev.title} (${ev.assignee || '미지정'})`));
  }
  const summaryText = lines.join('\n');

  const props = PropertiesService.getScriptProperties();
  const webhookUrl = props.getProperty('ALERT_WEBHOOK_URL');
  if (webhookUrl) {
    try {
      UrlFetchApp.fetch(webhookUrl, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({ text: summaryText, content: summaryText }),
        muteHttpExceptions: true
      });
    } catch (err) {
      Logger.log('Webhook error: ' + err);
    }
  }

  const emailTo = props.getProperty('ALERT_EMAIL');
  if (emailTo) {
    try {
      MailApp.sendEmail({
        to: emailTo,
        subject: `[DV REVI] ${todayStr} 아침 이슈 브리핑 (긴급 ${critCount} · 주의 ${warnCount})`,
        body: summaryText
      });
    } catch (err) {
      Logger.log('Email error: ' + err);
    }
  }
}
