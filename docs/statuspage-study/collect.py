"""Archive the two documented public Statuspage endpoints once per candidate."""

import argparse
import csv
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener


ROOT = Path(__file__).resolve().parent
RAW = ROOT / "recollection" / "raw"
ENDPOINTS = ("summary.json", "scheduled-maintenances.json")


class NoRedirect(HTTPRedirectHandler):
    """Record redirects without requesting another host or path."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def capture(host):
    folder = RAW / host
    folder.mkdir(parents=True, exist_ok=True)
    opener = build_opener(NoRedirect())
    blocked = None
    for index, endpoint in enumerate(ENDPOINTS):
        path = folder / endpoint
        sidecar = path.with_suffix(".meta.json")
        if sidecar.exists():
            previous = json.loads(sidecar.read_bytes())
            if previous.get("http_status") in (403, 429):
                blocked = previous["http_status"]
            continue
        if path.exists():
            raise FileExistsError(f"Response without a sidecar already exists for {path}")
        url = f"https://{host}/api/v2/{endpoint}"
        meta = {"url": url, "requested_at_utc": None, "retrieved_at_utc": None}
        if blocked is not None:
            meta["outcome"] = f"skipped_after_{blocked}"
        else:
            if index:
                time.sleep(1.1)
            request = Request(url, headers={
                "Accept": "application/json",
                "Accept-Encoding": "identity",
                "User-Agent": "StatuspageMaintenanceStudy/1.0 (public API research)",
            })
            meta["requested_at_utc"] = utc_now()
            try:
                try:
                    response = opener.open(request, timeout=12)
                except HTTPError as error:
                    response = error
                with response:
                    code = response.code
                    meta["http_status"] = code
                    if code in (403, 429):
                        blocked = code
                    for header in ("Content-Type", "Content-Encoding", "Date", "Age", "Location"):
                        if header in response.headers:
                            meta[header.lower().replace("-", "_")] = response.headers[header]
                    body = response.read()
            except (URLError, OSError, ValueError, HTTPException) as error:
                meta.update(outcome="request_error", ended_at_utc=utc_now(),
                            error=f"{type(error).__name__}: {error}")
            else:
                meta["retrieved_at_utc"] = utc_now()
                path.write_bytes(body)
                meta.update(outcome="response", bytes=len(body),
                            sha256=hashlib.sha256(body).hexdigest())
        sidecar.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return host


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("hosts", nargs="*", help="Capture only the named candidates")
    args = parser.parse_args()
    with (ROOT / "candidates.csv").open(encoding="utf-8", newline="") as stream:
        hosts = [row["host"] for row in csv.DictReader(stream)]
    if len(set(hosts)) != len(hosts):
        parser.error("Candidate hosts must be unique")
    if args.hosts and set(args.hosts) - set(hosts):
        parser.error("All hosts must be present in candidates.csv")
    hosts = [host for host in hosts if not args.hosts or host in args.hosts]
    with ThreadPoolExecutor(max_workers=6) as pool:
        for host in pool.map(capture, hosts):
            print(host, flush=True)


if __name__ == "__main__":
    main()
