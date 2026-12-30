#!/usr/bin/env python3
"""
DV REVI - 네이버 검색광고 API 자동 수집기 (30~40개 업체 일괄 동기화)

- 단일 운영/대행사 계정의 API_KEY + SECRET_KEY 1세트로
  Google 시트 `_설정` 탭에 등록된 `자동수집=TRUE` & `CUSTOMER_ID` 업체들을 순회 수집합니다.
- 외부 패키지 없이 Python 3 표준 라이브러리만 사용합니다.
- 결과는 기존 Google Apps Script 웹 앱(`action=upsert_client_rows`)으로 전송해
  각 업체 탭에 날짜+유형+캠페인+광고그룹 기준으로 중복 없이 upsert 합니다.

필수 환경 변수:
  NAVER_API_KEY       네이버 검색광고 API 액세스 라이선스
  NAVER_SECRET_KEY    네이버 검색광고 API 비밀키
  GAS_WEBAPP_URL      DV REVI Apps Script 웹 앱 URL (.../exec)

선택 환경 변수:
  SYNC_SECRET         Apps Script 스크립트 속성의 SYNC_SECRET (설정 시 인증 검증)
  LOOKBACK_DAYS       최근 며칠치를 갱신할지 (기본 3: 전환 소급 반영용)
  TARGET_DATE         특정 기준일 YYYY-MM-DD (기본: KST 어제)
  DRY_RUN             "1"이면 시트 전송 없이 콘솔 출력만 수행
"""

import base64
import datetime as dt
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE_URL = "https://api.searchad.naver.com"
KST = dt.timezone(dt.timedelta(hours=9))

CAMPAIGN_TYPE_MAP = {
    "WEB_SITE": "파워링크",
    "SHOPPING": "쇼핑검색",
    "BRAND_SEARCH": "브랜드검색",
    "POWER_CONTENTS": "파워컨텐츠",
    "PLACE": "플레이스",
    "NEW_SEARCH": "신규검색",
    "CATALOG": "카탈로그",
}

STAT_FIELDS = json.dumps(["impCnt", "clkCnt", "salesAmt", "ccnt", "convAmt"])


def make_signature(timestamp_ms: str, method: str, uri: str, secret_key: str) -> str:
    message = f"{timestamp_ms}.{method.upper()}.{uri}"
    digest = hmac.new(secret_key.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).digest()
    return base64.b64encode(digest).decode("utf-8")


def naver_request(method: str, uri: str, customer_id: str, api_key: str, secret_key: str,
                  params: dict | None = None, body: dict | None = None, max_retries: int = 3):
    """Call Naver Search Ads API with HMAC-SHA256 signing and 429/5xx retry."""
    url = BASE_URL + uri
    if params:
        url += "?" + urllib.parse.urlencode(params)
    data = json.dumps(body).encode("utf-8") if body is not None else None

    for attempt in range(max_retries):
        ts = str(int(time.time() * 1000))
        sig = make_signature(ts, method, uri, secret_key)
        headers = {
            "Content-Type": "application/json; charset=UTF-8",
            "X-Timestamp": ts,
            "X-API-KEY": api_key,
            "X-Customer": str(customer_id),
            "X-Signature": sig,
        }
        req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as e:
            err_body = ""
            try:
                err_body = e.read().decode("utf-8", errors="ignore")[:300]
            except Exception:
                pass
            if e.code in (429, 500, 502, 503, 504) and attempt < max_retries - 1:
                wait = (2 ** attempt) * 1.2
                time.sleep(wait)
                continue
            raise RuntimeError(f"Naver API HTTP {e.code} on {uri}: {err_body}") from e
        except urllib.error.URLError as e:
            if attempt < max_retries - 1:
                time.sleep((2 ** attempt) * 1.0)
                continue
            raise RuntimeError(f"Naver API network error on {uri}: {e}") from e


def gas_get(gas_url: str, params: dict) -> dict:
    sep = "&" if "?" in gas_url else "?"
    url = f"{gas_url}{sep}{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def gas_post(gas_url: str, payload: dict) -> dict:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        gas_url,
        data=data,
        headers={"Content-Type": "text/plain;charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode("utf-8"))


def target_dates(end_date_str: str | None, lookback_days: int) -> list[str]:
    if end_date_str:
        end_d = dt.date.fromisoformat(end_date_str)
    else:
        end_d = dt.datetime.now(KST).date() - dt.timedelta(days=1)
    days = max(1, min(31, lookback_days))
    return [(end_d - dt.timedelta(days=i)).isoformat() for i in range(days - 1, -1, -1)]


def fetch_client_rows(customer_id: str, api_key: str, secret_key: str, dates: list[str]) -> list[list]:
    """Fetch campaigns, adgroups, and daily adgroup stats for one client."""
    campaigns = naver_request("GET", "/ncc/campaigns", customer_id, api_key, secret_key)
    if not isinstance(campaigns, list):
        campaigns = []

    camp_map = {}
    for c in campaigns:
        cid = c.get("nccCampaignId")
        if not cid:
            continue
        raw_tp = c.get("campaignTp", "")
        camp_map[cid] = (CAMPAIGN_TYPE_MAP.get(raw_tp, raw_tp or "기타"), c.get("name", cid))

    # Fetch adgroups per campaign (safer & preserves campaign relation even for paused/archived)
    grp_map = {}
    for cid, (ctype, cname) in camp_map.items():
        try:
            groups = naver_request(
                "GET",
                "/ncc/adgroups",
                customer_id,
                api_key,
                secret_key,
                params={"nccCampaignId": cid},
            )
            if isinstance(groups, list):
                for g in groups:
                    gid = g.get("nccAdgroupId")
                    if gid:
                        grp_map[gid] = (ctype, cname, g.get("name", gid))
        except Exception:
            # Skip individual campaign error without aborting whole client
            continue
        time.sleep(0.05)

    grp_ids = list(grp_map.keys())
    if not grp_ids:
        return []

    rows = []
    chunk_size = 100
    for d in dates:
        time_range = json.dumps({"since": d, "until": d})
        for i in range(0, len(grp_ids), chunk_size):
            batch = grp_ids[i:i + chunk_size]
            res = naver_request(
                "GET",
                "/stats",
                customer_id,
                api_key,
                secret_key,
                params={
                    "ids": ",".join(batch),
                    "fields": STAT_FIELDS,
                    "timeRange": time_range,
                    "timeIncrement": "allDays",
                },
            )
            data_list = res.get("data", []) if isinstance(res, dict) else []
            for item in data_list:
                gid = item.get("id")
                if gid not in grp_map:
                    continue
                imp = int(round(float(item.get("impCnt") or 0)))
                clk = int(round(float(item.get("clkCnt") or 0)))
                cost = int(round(float(item.get("salesAmt") or 0)))
                conv = float(item.get("ccnt") or 0)
                if conv.is_integer():
                    conv = int(conv)
                rev = int(round(float(item.get("convAmt") or 0)))
                if imp == 0 and clk == 0 and cost == 0 and conv == 0 and rev == 0:
                    continue
                ctype, cname, gname = grp_map[gid]
                rows.append([d, ctype, cname, gname, imp, clk, cost, conv, rev])
            time.sleep(0.08)

    return rows


def discover_clients(my_customer_id: str, api_key: str, secret_key: str) -> list[dict]:
    """List all client accounts granting access to the caller's own (내계정) account."""
    res = naver_request(
        "GET",
        "/customer-links",
        my_customer_id,
        api_key,
        secret_key,
        params={"type": "MYCLIENTS"},
    )
    items = res if isinstance(res, list) else []
    out = []
    seen = set()
    for it in items:
        cid = str(it.get("clientCustomerId") or "").strip()
        if not cid or cid in seen:
            continue
        seen.add(cid)
        login_id = str(it.get("clientLoginId") or it.get("loginId") or "").strip()
        desc = str(it.get("description") or "").strip()
        role_id = it.get("roleId", "")
        label = desc or login_id or f"업체_{cid}"
        memo = f"API 자동 발견 (loginId: {login_id}, roleId: {role_id})" if login_id else f"API 자동 발견 (roleId: {role_id})"
        out.append({"customerId": cid, "loginId": login_id, "name": label, "memo": memo})
    return out


def run_self_test() -> int:
    """Offline smoke test for HMAC signature and date range generation."""
    sig = make_signature("1700000000000", "GET", "/ncc/campaigns", "test-secret")
    assert isinstance(sig, str) and len(sig) == 44 and sig.endswith("="), f"Bad sig: {sig}"
    dates = target_dates("2026-12-29", 3)
    assert dates == ["2026-12-27", "2026-12-28", "2026-12-29"], f"Bad dates: {dates}"
    print(f"SELF-TEST OK | sig_len={len(sig)} | dates={dates}")
    return 0


def main() -> int:
    if "--self-test" in sys.argv:
        return run_self_test()

    api_key = os.environ.get("NAVER_API_KEY", "").strip()
    secret_key = os.environ.get("NAVER_SECRET_KEY", "").strip()
    my_customer_id = os.environ.get("NAVER_CUSTOMER_ID", "").strip()
    gas_url = os.environ.get("GAS_WEBAPP_URL", "").strip()
    sync_secret = os.environ.get("SYNC_SECRET", "").strip()
    lookback_days = int(os.environ.get("LOOKBACK_DAYS", "3") or "3")
    target_date = os.environ.get("TARGET_DATE", "").strip() or None
    dry_run = os.environ.get("DRY_RUN", "").strip() == "1"
    is_discover = "--discover" in sys.argv or os.environ.get("SYNC_MODE", "").strip().lower() == "discover"

    missing = [k for k, v in [("NAVER_API_KEY", api_key), ("NAVER_SECRET_KEY", secret_key), ("GAS_WEBAPP_URL", gas_url)] if not v]
    if is_discover and not my_customer_id:
        missing.append("NAVER_CUSTOMER_ID")
    if missing:
        print(f"ERROR: Missing required environment variables: {', '.join(missing)}", file=sys.stderr)
        return 1

    if is_discover:
        print(f"[DV REVI] Discovering MYCLIENTS for own account (dry_run={dry_run})...")
        clients = discover_clients(my_customer_id, api_key, secret_key)
        print(f"Found {len(clients)} linked client account(s).")
        if dry_run or not clients:
            return 0
        res = gas_post(gas_url, {
            "action": "merge_discovered_clients",
            "secret": sync_secret,
            "clients": clients,
        })
        if not res.get("ok"):
            print(f"ERROR: merge_discovered_clients failed: {res.get('error')}", file=sys.stderr)
            return 1
        print(f"[DV REVI] Discovery done | added={res.get('added', 0)} skipped={res.get('skipped', 0)} total={res.get('totalClients', 0)}")
        try:
            gas_post(gas_url, {
                "action": "log_sync_status",
                "secret": sync_secret,
                "severity": "good",
                "title": f"연결 업체 목록 자동 불러오기 완료 (신규 {res.get('added', 0)}건)",
                "body": f"총 {len(clients)}개 연결 계정 확인 · 신규 {res.get('added', 0)}개 추가 (기본 자동수집=FALSE). `_설정` 탭에서 수집할 업체만 TRUE로 변경하세요.",
            })
        except Exception:
            pass
        return 0

    dates = target_dates(target_date, lookback_days)
    print(f"[DV REVI] Sync start | dates={dates[0]}..{dates[-1]} ({len(dates)}d) | dry_run={dry_run}")

    meta_params = {"action": "sync_targets"}
    if sync_secret:
        meta_params["secret"] = sync_secret
    meta = gas_get(gas_url, meta_params)
    if not meta.get("ok"):
        print(f"ERROR: Failed to fetch sync_targets from GAS: {meta.get('error')}", file=sys.stderr)
        return 1

    targets = meta.get("targets", [])
    if not targets:
        print("No active sync targets found in `_설정` (set CUSTOMER_ID and 자동수집=TRUE).")
        return 0

    print(f"Found {len(targets)} target client(s).")
    ok_count = 0
    total_rows = 0
    failures = []

    for idx, t in enumerate(targets, 1):
        name = t.get("name") or t.get("tabName")
        tab = t.get("tabName") or name
        cid = str(t.get("customerId", "")).strip()
        if not cid:
            continue
        try:
            rows = fetch_client_rows(cid, api_key, secret_key, dates)
            total_rows += len(rows)
            if dry_run:
                print(f"  [{idx}/{len(targets)}] {name} (DRY_RUN): {len(rows)} rows")
            else:
                res = gas_post(gas_url, {
                    "action": "upsert_client_rows",
                    "secret": sync_secret,
                    "tabName": tab,
                    "rows": rows,
                })
                if not res.get("ok"):
                    raise RuntimeError(res.get("error", "GAS upsert failed"))
                print(f"  [{idx}/{len(targets)}] OK {name}: collected={len(rows)} inserted={res.get('inserted', 0)} updated={res.get('updated', 0)}")
            ok_count += 1
        except Exception as e:
            msg = str(e)[:180]
            print(f"  [{idx}/{len(targets)}] FAIL {name}: {msg}", file=sys.stderr)
            failures.append(f"{name}: {msg}")

    summary = f"성공 {ok_count}/{len(targets)}개 업체 · 총 {total_rows}행 수집 ({dates[0]}~{dates[-1]})"
    if failures:
        summary += f" | 실패 {len(failures)}건: " + "; ".join(failures[:5])
    print(f"[DV REVI] Sync done | {summary}")

    if not dry_run:
        try:
            gas_post(gas_url, {
                "action": "log_sync_status",
                "secret": sync_secret,
                "date": dates[-1],
                "severity": "warning" if failures else "good",
                "title": f"네이버 검색광고 자동 수집 완료 ({ok_count}/{len(targets)})",
                "body": summary,
            })
        except Exception as e:
            print(f"Warning: failed to log sync status: {e}", file=sys.stderr)

    return 0 if ok_count > 0 or not targets else 1


if __name__ == "__main__":
    raise SystemExit(main())
