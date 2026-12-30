/**
 * DV REVI — Cloudflare Worker (무료 플랜)
 * 대시보드 안에서 안전하게 GitHub Actions(네이버 검색광고 수집·계정 발견)를 실행하고
 * 실시간 진행 상태를 조회하는 초경량 프록시입니다.
 *
 * 필수 Cloudflare Worker Secrets (wrangler secret put 또는 대시보드 Variables and Secrets):
 *  - GITHUB_TOKEN  : Fine-grained PAT (대상 저장소 revisince99/dv_revi 의 Actions: Read and write 권한만 부여)
 *  - TRIGGER_KEY   : 대시보드 설정에 입력할 임의 비밀번호 (예: dv-revi-2026-secret)
 *
 * 선택 환경변수 (wrangler.toml [vars]):
 *  - GITHUB_OWNER  : 기본값 "revisince99"
 *  - GITHUB_REPO   : 기본값 "dv_revi"
 *  - WORKFLOW_FILE : 기본값 "sync-naver-ads.yml"
 *  - ALLOWED_ORIGIN: 기본값 "*" (보안 강화를 원하면 "https://revisince99.github.io")
 */

function corsHeaders(env, request) {
  const allowed = env.ALLOWED_ORIGIN || '*';
  const reqOrigin = request.headers.get('Origin') || '';
  const origin = allowed === '*' ? '*' : (reqOrigin === allowed ? allowed : allowed);
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Trigger-Key',
    'Access-Control-Max-Age': '86400',
    'Content-Type': 'application/json; charset=utf-8',
  };
}

function jsonResp(data, status, env, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders(env, request),
  });
}

function verifyKey(request, env) {
  const expected = String(env.TRIGGER_KEY || '').trim();
  if (!expected) return true; // TRIGGER_KEY 미설정 시 통과 (권장: 반드시 설정)
  const got = String(request.headers.get('X-Trigger-Key') || '').trim();
  return got.length > 0 && got === expected;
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

    if (url.pathname === '/' || url.pathname === '/health') {
      return jsonResp({
        ok: true,
        service: 'dv-revi-sync-worker',
        repo: `${owner}/${repo}`,
        workflow,
        tokenConfigured: Boolean(ghToken),
        keyRequired: Boolean(String(env.TRIGGER_KEY || '').trim()),
      }, 200, env, request);
    }

    if (!verifyKey(request, env)) {
      return jsonResp({ ok: false, error: '인증 키(TRIGGER_KEY)가 일치하지 않습니다.' }, 401, env, request);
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
      const lookback = String(Math.max(1, Math.min(30, Number(body.lookback_days) || 3)));
      const targetDate = String(body.target_date || '').trim();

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
        error: `GitHub Actions 실행 실패 (HTTP ${ghRes.status}): ${errText.slice(0, 200)}`,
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
        status: r.status,         // queued | in_progress | completed
        conclusion: r.conclusion, // success | failure | cancelled | null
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
