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
  SYNC_WORKERS        동시 수집 업체 수 (기본 5, 1~10)
  CF_WORKER_URL       (선택) Cloudflare Worker URL (설정 시 D1에도 병렬 적재)
  CF_TRIGGER_KEY      (선택) Cloudflare Worker TRIGGER_KEY
"""

import base64
import concurrent.futures
import datetime as dt
import hashlib
import hmac
import json
import os
import random
import sys
import threading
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

STAT_FIELDS = json.dumps(["impCnt", "clkCnt", "salesAmt", "purchaseCcnt", "purchaseConvAmt"])


def make_signature(timestamp_ms: str, method: str, uri: str, secret_key: str) -> str:
    message = f"{timestamp_ms}.{method.upper()}.{uri}"
    digest = hmac.new(secret_key.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).digest()
    return base64.b64encode(digest).decode("utf-8")


def naver_request(method: str, uri: str, customer_id: str, api_key: str, secret_key: str,
                  params: dict | None = None, body: dict | None = None, max_retries: int = 4):
    """Call Naver Search Ads API with HMAC-SHA256 signing and 429/5xx jittered retry."""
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
                retry_after = None
                try:
                    ra = e.headers.get("Retry-After") if e.headers else None
                    if ra:
                        retry_after = min(15.0, max(0.5, float(ra)))
                except Exception:
                    retry_after = None
                wait = retry_after if retry_after is not None else ((2 ** attempt) * 1.0 + random.uniform(0.1, 0.5))
                time.sleep(wait)
                continue
            raise RuntimeError(f"Naver API HTTP {e.code} on {uri}: {err_body}") from e
        except urllib.error.URLError as e:
            if attempt < max_retries - 1:
                time.sleep((2 ** attempt) * 0.8 + random.uniform(0.1, 0.4))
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


def cf_d1_post(worker_url: str, trigger_key: str, path: str, payload: dict, max_retries: int = 3) -> dict:
    url = worker_url.rstrip("/") + path
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json; charset=utf-8",
        "X-Trigger-Key": trigger_key,
        "User-Agent": "dv-revi-sync-collector/1.0",
    }
    for attempt in range(max_retries):
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            err_body = ""
            try:
                err_body = e.read().decode("utf-8", errors="ignore")[:240]
            except Exception:
                pass
            if e.code in (429, 500, 502, 503, 504) and attempt < max_retries - 1:
                time.sleep((2 ** attempt) * 0.8 + random.uniform(0.1, 0.4))
                continue
            raise RuntimeError(f"D1 HTTP {e.code} on {path}: {err_body}") from e
        except urllib.error.URLError as e:
            if attempt < max_retries - 1:
                time.sleep((2 ** attempt) * 0.8)
                continue
            raise RuntimeError(f"D1 network error on {path}: {e}") from e


def push_client_to_d1(worker_url: str, trigger_key: str, tab: str, name: str, bizmoney, rows: list[list], chunk_size: int = 500) -> int:
    if not rows:
        if bizmoney is not None:
            cf_d1_post(worker_url, trigger_key, "/d1/ingest", {
                "tabName": tab, "name": name, "bizmoney": bizmoney, "rows": [],
            })
        return 0
    total = 0
    for i in range(0, len(rows), chunk_size):
        chunk = rows[i:i + chunk_size]
        payload = {"tabName": tab, "name": name, "rows": chunk}
        if i == 0 and bizmoney is not None:
            payload["bizmoney"] = bizmoney
        res = cf_d1_post(worker_url, trigger_key, "/d1/ingest", payload)
        if not res.get("ok"):
            raise RuntimeError(res.get("error", "D1 ingest failed"))
        total += len(chunk)
    return total


def push_all_clients_to_d1(worker_url: str, trigger_key: str, clients: list[dict], chunk_size: int = 100) -> int:
    if not clients:
        return 0
    total = 0
    for i in range(0, len(clients), chunk_size):
        chunk = clients[i:i + chunk_size]
        res = cf_d1_post(worker_url, trigger_key, "/d1/clients", {"clients": chunk})
        if not res.get("ok"):
            raise RuntimeError(res.get("error", "D1 clients sync failed"))
        total += int(res.get("upserted", len(chunk)) or len(chunk))
    return total


def target_dates(end_date_str: str | None, lookback_days: int) -> list[str]:
    if end_date_str:
        end_d = dt.date.fromisoformat(end_date_str)
    else:
        end_d = dt.datetime.now(KST).date() - dt.timedelta(days=1)
    days = max(1, min(31, lookback_days))
    return [(end_d - dt.timedelta(days=i)).isoformat() for i in range(days - 1, -1, -1)]


def fetch_client_rows(customer_id: str, api_key: str, secret_key: str, dates: list[str]) -> list[list]:
    """Fetch campaigns, adgroups, and daily adgroup stats for one client.

    Note: Naver multi-ID /stats?ids=... only supports timeIncrement="allDays",
    so we keep one call per (date, 100-adgroup batch) and parallelize safely
    within Naver's per-CUSTOMER_ID burst limit.
    """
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

    # Fetch adgroups per campaign in parallel (safe bounded pool, preserves campaign relation)
    grp_map = {}

    def _fetch_groups(item):
        cid, (ctype, cname) = item
        out = {}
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
                        out[gid] = (ctype, cname, g.get("name", gid))
        except Exception:
            # Skip individual campaign error without aborting whole client
            return {}
        return out

    if camp_map:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(3, len(camp_map))) as pool:
            for part in pool.map(_fetch_groups, camp_map.items()):
                grp_map.update(part)

    grp_ids = list(grp_map.keys())
    if not grp_ids:
        return []

    chunk_size = 100
    tasks = []
    for d in dates:
        time_range = json.dumps({"since": d, "until": d})
        for i in range(0, len(grp_ids), chunk_size):
            tasks.append((d, time_range, grp_ids[i:i + chunk_size]))

    def _fetch_stats(task):
        d, time_range, batch = task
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
        part_rows = []
        for item in data_list:
            gid = item.get("id")
            if gid not in grp_map:
                continue
            imp = int(round(float(item.get("impCnt") or 0)))
            clk = int(round(float(item.get("clkCnt") or 0)))
            cost = int(round(float(item.get("salesAmt") or 0)))
            conv = float(item.get("purchaseCcnt") or 0)
            if conv.is_integer():
                conv = int(conv)
            rev = int(round(float(item.get("purchaseConvAmt") or 0)))
            if imp == 0 and clk == 0 and cost == 0 and conv == 0 and rev == 0:
                continue
            ctype, cname, gname = grp_map[gid]
            part_rows.append([d, ctype, cname, gname, imp, clk, cost, conv, rev])
        return part_rows

    rows = []
    inner_workers = min(2, len(tasks))
    if inner_workers <= 1:
        for t in tasks:
            rows.extend(_fetch_stats(t))
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=inner_workers) as pool:
            for part in pool.map(_fetch_stats, tasks):
                rows.extend(part)

    return rows


def _extract_items(res) -> tuple[list, bool]:
    """Handle both plain JSON list and paginated dict responses."""
    if isinstance(res, list):
        return res, True
    if isinstance(res, dict):
        items = None
        for k in ("content", "data", "items", "list", "childAdAccounts", "adAccounts", "records", "results"):
            if isinstance(res.get(k), list):
                items = res.get(k)
                break
        if items is None:
            return [], True
        if "last" in res:
            return items, bool(res.get("last"))
        total_pages = res.get("totalPages")
        number = res.get("number")
        if total_pages is not None and number is not None:
            return items, (int(number) + 1 >= int(total_pages))
        total_el = res.get("totalElements")
        size = res.get("size")
        if total_el is not None and size and number is not None:
            return items, ((int(number) + 1) * int(size) >= int(total_el))
        return items, True
    return [], True


def _fetch_paginated(uri: str, my_customer_id: str, api_key: str, secret_key: str, size: int = 100) -> list:
    out = []
    for page in range(50):
        res = naver_request(
            "GET",
            uri,
            my_customer_id,
            api_key,
            secret_key,
            params={"page": page, "size": size},
        )
        items, is_last = _extract_items(res)
        if page == 0:
            if isinstance(res, dict):
                print(f"    [debug] {uri} page=0 keys={list(res.keys())} totalElements={res.get('totalElements')} totalPages={res.get('totalPages')} len={len(items)}")
            else:
                print(f"    [debug] {uri} page=0 type={type(res).__name__} len={len(items)}")
        if not items:
            break
        out.extend(items)
        if is_last:
            break
        time.sleep(0.08)
    return out


def discover_clients(my_customer_id: str, api_key: str, secret_key: str) -> list[dict]:
    """
    List all accessible client ad accounts using Naver's current APIs (replacing retired /customer-links):
    - GET /ad-accounts (adAccount.masterCustomerId)
    - GET /manager-accounts -> GET /manager-accounts/{managerAccountNo}/child-ad-accounts (customerId)
    """
    found: dict[str, dict] = {}

    def add_entry(cid, name="", memo=""):
        cid_s = "".join(ch for ch in str(cid or "") if ch.isdigit())
        if not cid_s or cid_s == str(my_customer_id):
            return
        if cid_s in found:
            if name and found[cid_s]["name"].startswith("업체_"):
                found[cid_s]["name"] = name
            return
        found[cid_s] = {
            "customerId": cid_s,
            "loginId": "",
            "name": name or f"업체_{cid_s}",
            "memo": memo or "API 자동 발견",
        }

    # 1) Direct member ad accounts: GET /ad-accounts
    try:
        ad_accounts = _fetch_paginated("/ad-accounts", my_customer_id, api_key, secret_key)
        print(f"  /ad-accounts returned {len(ad_accounts)} item(s)")
        if ad_accounts and isinstance(ad_accounts[0], dict):
            print(f"    sample keys: {list(ad_accounts[0].keys())}")
            if isinstance(ad_accounts[0].get("adAccount"), dict):
                print(f"    sample adAccount keys: {list(ad_accounts[0]['adAccount'].keys())}")
        for it in ad_accounts:
            if not isinstance(it, dict):
                continue
            acc = it.get("adAccount") if isinstance(it.get("adAccount"), dict) else it
            cid = acc.get("masterCustomerId") or acc.get("customerId") or it.get("masterCustomerId") or it.get("customerId")
            name = str(acc.get("name") or acc.get("adAccountName") or it.get("name") or it.get("alias") or "").strip()
            acc_no = acc.get("adAccountNo") or it.get("adAccountNo") or ""
            add_entry(cid, name, f"API 자동 발견 (ad-accounts, accNo: {acc_no})" if acc_no else "API 자동 발견 (ad-accounts)")
    except Exception as e:
        print(f"  Warning on /ad-accounts: {e}", file=sys.stderr)

    # 2) Manager accounts -> child ad accounts: GET /manager-accounts/{no}/child-ad-accounts
    try:
        managers = _fetch_paginated("/manager-accounts", my_customer_id, api_key, secret_key)
        print(f"  /manager-accounts returned {len(managers)} item(s)")
        if managers and isinstance(managers[0], dict):
            print(f"    sample manager keys: {list(managers[0].keys())}")
        for m in managers:
            if not isinstance(m, dict):
                continue
            m_obj = m.get("managerAccount") if isinstance(m.get("managerAccount"), dict) else m
            mno = m_obj.get("managerAccountNo") or m.get("managerAccountNo")
            if not mno:
                continue
            try:
                children = _fetch_paginated(
                    f"/manager-accounts/{mno}/child-ad-accounts",
                    my_customer_id,
                    api_key,
                    secret_key,
                )
                print(f"    manager {mno}: {len(children)} child ad account(s)")
                for ch in children:
                    if not isinstance(ch, dict):
                        continue
                    cid = ch.get("customerId") or ch.get("masterCustomerId") or (ch.get("adAccount") or {}).get("masterCustomerId")
                    name = str(ch.get("name") or ch.get("adAccountName") or ch.get("alias") or (ch.get("adAccount") or {}).get("name") or "").strip()
                    add_entry(cid, name, f"API 자동 발견 (manager: {mno})")
            except Exception as e:
                print(f"    Warning on manager {mno} child-ad-accounts: {e}", file=sys.stderr)
            time.sleep(0.08)
    except Exception as e:
        print(f"  Warning on /manager-accounts: {e}", file=sys.stderr)

    return list(found.values())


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

    cf_worker_url = os.environ.get("CF_WORKER_URL", "").strip().rstrip("/")
    cf_trigger_key = os.environ.get("CF_TRIGGER_KEY", "").strip()
    d1_enabled = bool(cf_worker_url and cf_trigger_key)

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
        if d1_enabled:
            try:
                all_meta = gas_get(gas_url, {"action": "meta", "days": "7"})
                all_cfg = all_meta.get("configClients", []) if isinstance(all_meta, dict) else []
                if all_cfg:
                    upserted = push_all_clients_to_d1(cf_worker_url, cf_trigger_key, all_cfg)
                    print(f"  [D1] Synced all {upserted} _설정 client record(s) after discovery.")
            except Exception as d1_disc_err:
                print(f"  [D1] Warning: discovery D1 client sync skipped: {str(d1_disc_err)[:140]}", file=sys.stderr)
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

    try:
        workers_raw = int(os.environ.get("SYNC_WORKERS", "5") or "5")
    except ValueError:
        workers_raw = 5
    workers = max(1, min(10, workers_raw))
    dates = target_dates(target_date, lookback_days)
    t_start = time.monotonic()
    print(f"[DV REVI] Sync start | dates={dates[0]}..{dates[-1]} ({len(dates)}d) | workers={workers} | dry_run={dry_run}")

    meta_params = {"action": "sync_targets"}
    if sync_secret:
        meta_params["secret"] = sync_secret
    meta = gas_get(gas_url, meta_params)
    if not meta.get("ok"):
        print(f"ERROR: Failed to fetch sync_targets from GAS: {meta.get('error')}", file=sys.stderr)
        return 1

    targets = [t for t in meta.get("targets", []) if str(t.get("customerId", "")).strip()]
    if not targets:
        print("No active sync targets found in `_설정` (set CUSTOMER_ID and 자동수집=TRUE).")
        return 0

    print(f"Found {len(targets)} target client(s). Fetching in parallel (workers={min(workers, len(targets))}) | d1={d1_enabled}...")

    if d1_enabled and not dry_run:
        try:
            all_cfg = None
            try:
                full_meta = gas_get(gas_url, {"action": "meta", "days": "7"})
                if isinstance(full_meta, dict) and full_meta.get("ok") and isinstance(full_meta.get("configClients"), list):
                    all_cfg = full_meta["configClients"]
            except Exception:
                all_cfg = None
            if all_cfg:
                cid_by_tab = {
                    str(t.get("tabName") or t.get("name") or "").strip(): str(t.get("customerId") or "").strip()
                    for t in targets
                    if str(t.get("customerId") or "").strip()
                }
                for item in all_cfg:
                    tab_k = str(item.get("tabName") or item.get("name") or "").strip()
                    if tab_k in cid_by_tab and not item.get("customerId"):
                        item["customerId"] = cid_by_tab[tab_k]
            clients_to_push = all_cfg if all_cfg else targets
            upserted = push_all_clients_to_d1(cf_worker_url, cf_trigger_key, clients_to_push)
            print(f"  [D1] Synced {upserted} client metadata record(s) (full_meta={bool(all_cfg)}).")
        except Exception as d1_meta_err:
            print(f"  [D1] Warning: client metadata sync skipped: {str(d1_meta_err)[:140]}", file=sys.stderr)

    ok_count = 0
    total_rows = 0
    d1_rows_total = 0
    failures = []
    gas_lock = threading.Lock()
    print_lock = threading.Lock()
    done_counter = 0

    def _process_client(t: dict):
        nonlocal ok_count, total_rows, d1_rows_total, done_counter
        name = t.get("name") or t.get("tabName")
        tab = t.get("tabName") or name
        cid = str(t.get("customerId", "")).strip()
        c_start = time.monotonic()
        try:
            rows = fetch_client_rows(cid, api_key, secret_key, dates)
            bizmoney = None
            try:
                bm = naver_request("GET", "/billing/bizmoney", cid, api_key, secret_key)
                if isinstance(bm, dict) and bm.get("bizmoney") is not None:
                    bizmoney = int(round(float(bm.get("bizmoney"))))
            except Exception as bm_err:
                with print_lock:
                    print(f"    (bizmoney skipped for {name}: {str(bm_err)[:80]})")

            fetch_sec = time.monotonic() - c_start
            if dry_run:
                with print_lock:
                    done_counter += 1
                    ok_count += 1
                    total_rows += len(rows)
                    print(f"  [{done_counter}/{len(targets)}] {name} (DRY_RUN): {len(rows)} rows, bizmoney={bizmoney} ({fetch_sec:.1f}s)")
                return

            d1_ingested = 0
            d1_tag = ""
            if d1_enabled:
                try:
                    d1_ingested = push_client_to_d1(cf_worker_url, cf_trigger_key, tab, name, bizmoney, rows)
                    d1_tag = f" d1={d1_ingested}"
                except Exception as d1_err:
                    d1_tag = " d1=ERR"
                    with print_lock:
                        print(f"    [D1] Warning for {name}: {str(d1_err)[:120]}", file=sys.stderr)

            # Serialize Google Apps Script writes to avoid LockService contention
            with gas_lock:
                res = gas_post(gas_url, {
                    "action": "upsert_client_rows",
                    "secret": sync_secret,
                    "tabName": tab,
                    "rows": rows,
                })
                if not res.get("ok"):
                    raise RuntimeError(res.get("error", "GAS upsert failed"))
                if bizmoney is not None:
                    try:
                        bm_res = gas_post(gas_url, {
                            "action": "update_client_meta",
                            "secret": sync_secret,
                            "tabName": tab,
                            "bizmoney": bizmoney,
                        })
                        if not bm_res.get("ok"):
                            with print_lock:
                                print(f"    (bizmoney sheet update skipped for {name}: {bm_res.get('error', 'unknown')})")
                    except Exception as bm_post_err:
                        with print_lock:
                            print(f"    (bizmoney sheet update error for {name}: {str(bm_post_err)[:80]})")

            total_sec = time.monotonic() - c_start
            with print_lock:
                done_counter += 1
                ok_count += 1
                total_rows += len(rows)
                d1_rows_total += d1_ingested
                print(
                    f"  [{done_counter}/{len(targets)}] OK {name}: collected={len(rows)} "
                    f"inserted={res.get('inserted', 0)} updated={res.get('updated', 0)}{d1_tag} "
                    f"bizmoney={bizmoney} (fetch={fetch_sec:.1f}s, total={total_sec:.1f}s)",
                    flush=True,
                )
        except Exception as e:
            msg = str(e)[:180]
            with print_lock:
                done_counter += 1
                print(f"  [{done_counter}/{len(targets)}] FAIL {name}: {msg}", file=sys.stderr, flush=True)
                failures.append(f"{name}: {msg}")

    with concurrent.futures.ThreadPoolExecutor(max_workers=min(workers, len(targets))) as pool:
        futures = [pool.submit(_process_client, t) for t in targets]
        concurrent.futures.wait(futures)

    elapsed_total = time.monotonic() - t_start
    summary = (
        f"성공 {ok_count}/{len(targets)}개 업체 · 총 {total_rows}행 수집 "
        f"({dates[0]}~{dates[-1]}, 소요 {elapsed_total:.1f}s)"
    )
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
