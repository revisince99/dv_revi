#!/usr/bin/env python3
"""Sync Naver Search Ads Media master report (media_id -> Korean name) into Cloudflare D1.

Runs cleanly inside GitHub Actions with no Cloudflare Worker CPU/memory pressure.
"""
import base64
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.parse
import urllib.request

BASE_URL = "https://api.searchad.naver.com"


def make_signature(ts: str, method: str, uri: str, secret_key: str) -> str:
    msg = f"{ts}.{method.upper()}.{uri}".encode("utf-8")
    digest = hmac.new(secret_key.encode("utf-8"), msg, hashlib.sha256).digest()
    return base64.b64encode(digest).decode("utf-8")


def naver_request(method: str, uri: str, customer_id: str, api_key: str, secret_key: str,
                  body=None, raw_url=None, as_text=False):
    url = raw_url or (BASE_URL + uri)
    sign_uri = urllib.parse.urlparse(raw_url).path if raw_url else uri
    ts = str(int(time.time() * 1000))
    headers = {
        "X-Timestamp": ts,
        "X-API-KEY": api_key,
        "X-Customer": str(customer_id),
        "X-Signature": make_signature(ts, method, sign_uri, secret_key),
    }
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=UTF-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
    with urllib.request.urlopen(req, timeout=60) as resp:
        raw = resp.read()
    text = raw.decode("utf-8", errors="replace")
    if as_text:
        return text
    return json.loads(text) if text.strip() else {}


def parse_media_tsv(tsv_text: str):
    items = []
    seen = set()
    for line in tsv_text.splitlines():
        if not line:
            continue
        cols = line.split("\t")
        if len(cols) < 10:
            continue
        mid = cols[1].strip()
        name = cols[2].strip()
        if not mid or not name or mid in seen or not mid.isdigit():
            continue
        seen.add(mid)
        items.append({
            "id": mid,
            "name": name,
            "url": cols[3].strip(),
            "isNaver": cols[4].strip() in ("1", "Y", "true"),
            "isPc": cols[6].strip() in ("1", "Y", "true"),
            "isMobile": cols[7].strip() in ("1", "Y", "true"),
            "isSearch": cols[8].strip() in ("1", "Y", "true"),
            "isContents": cols[9].strip() in ("1", "Y", "true"),
        })
    return items


def main():
    api_key = os.environ.get("NAVER_API_KEY", "").strip()
    secret_key = os.environ.get("NAVER_SECRET_KEY", "").strip()
    customer_id = os.environ.get("NAVER_CUSTOMER_ID", "").strip()
    worker_url = os.environ.get("CF_WORKER_URL", "").strip().rstrip("/")
    trigger_key = os.environ.get("CF_TRIGGER_KEY", "").strip()

    if not (api_key and secret_key and customer_id and worker_url and trigger_key):
        print("Skipping media master sync: missing required env vars.")
        return 0

    print(f"Creating Naver master-report (Media) for customer {customer_id[-4:].rjust(len(customer_id), '*')}...")
    created = naver_request("POST", "/master-reports", customer_id, api_key, secret_key, body={"item": "Media"})
    job_id = str(created.get("id") or "")
    status = str(created.get("status") or "")
    dl_url = str(created.get("downloadUrl") or "")

    for attempt in range(25):
        if status == "BUILT" and dl_url:
            break
        if status in ("NONE", "ERROR"):
            print(f"Master report ended with status={status}")
            return 0
        time.sleep(1.5)
        st = naver_request("GET", f"/master-reports/{job_id}", customer_id, api_key, secret_key)
        status = str(st.get("status") or "")
        dl_url = str(st.get("downloadUrl") or "")

    if status != "BUILT" or not dl_url:
        print(f"Timed out waiting for Media master report (last status={status})")
        return 1

    print("Downloading Media master TSV...")
    tsv = naver_request("GET", "/report-download", customer_id, api_key, secret_key, raw_url=dl_url, as_text=True)
    items = parse_media_tsv(tsv)
    print(f"Parsed {len(items)} media entries from {len(tsv):,} bytes.")

    chunk_size = 400
    uploaded = 0
    for i in range(0, len(items), chunk_size):
        chunk = items[i:i + chunk_size]
        req = urllib.request.Request(
            f"{worker_url}/d1/media-master",
            data=json.dumps({"items": chunk}).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "X-Trigger-Key": trigger_key,
                "Origin": "https://revisince99.github.io",
                "User-Agent": "dv-revi-media-sync/1.0",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=60) as resp:
            res = json.loads(resp.read().decode("utf-8"))
            uploaded += int(res.get("upserted") or 0)
    print(f"Uploaded {uploaded} media entries to D1 media_master.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
