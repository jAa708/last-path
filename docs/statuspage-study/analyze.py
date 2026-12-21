"""Recompute the report offline from the frozen CSVs or a separate new collection."""

import argparse
import csv
import gzip
import hashlib
import json
import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from fractions import Fraction
from itertools import combinations
from pathlib import Path
from statistics import median


ROOT = Path(__file__).resolve().parent
# Keep any later collection and its derived tables apart from the study.
DATA = ROOT / "recollection"
RAW = DATA / "raw"
MIN_WINDOWS = 5
MAX_DURATION = timedelta(days=7)
LONG_DURATION = timedelta(hours=2)
DOCUMENTATION = "https://status.atlassian.com/api/v2"
API_OVERVIEW = "https://support.atlassian.com/statuspage/docs/what-are-the-different-apis-under-statuspage/"
PAIR_TYPES = ("shared_component", "different_components_only", "no_components")
TEST_TITLE = re.compile(
    r"^\s*(?:\[\s*(?:test|demo|dry run)\s*\]|"
    r"(?:test|demo|dry run)\s*[:–—-]|"
    r"(?:test(?:\s+(?:entry|incident|notification|scheduled maintenance|maintenance))?"
    r"|(?:scheduled\s+)?maintenance\s+test|dry run|demo)[\s.!]*$)",
    re.IGNORECASE,
)
MISSING = "—"


@dataclass
class Snapshot:
    outcome: str
    metadata: dict = field(default_factory=dict)
    data: dict | None = None


@dataclass(frozen=True)
class Window:
    maintenance_id: str
    name: str
    status: str
    start: datetime
    end: datetime
    component_ids: frozenset[str]
    source_row: int

    @property
    def duration(self):
        return self.end - self.start


@dataclass
class Page:
    host: str
    organization: str
    sector: str
    source_url: str
    summary: Snapshot
    maintenance: Snapshot
    disposition: str
    raw_count: int | None = None
    page_id: str = ""
    windows: list[Window] = field(default_factory=list)
    excluded: list[dict] = field(default_factory=list)


@dataclass
class Metrics:
    windows: int
    overlapping: int
    pairs: Counter
    long_windows: int
    median_minutes: float | None
    p90_minutes: float | None

    @property
    def pair_count(self):
        return self.pairs.total()


def read_snapshot(host, endpoint):
    path = RAW / host / f"{endpoint}.json"
    sidecar = path.with_suffix(".meta.json")
    if not sidecar.exists():
        if path.exists():
            raise ValueError(f"Missing retrieval metadata for {path}")
        return Snapshot("not_attempted")
    meta = json.loads(sidecar.read_bytes())
    if meta["outcome"] != "response":
        return Snapshot(meta["outcome"], meta)
    body = path.read_bytes()
    if len(body) != meta["bytes"] or hashlib.sha256(body).hexdigest() != meta["sha256"]:
        raise ValueError(f"Archived bytes differ from retrieval metadata for {path}")
    if meta["http_status"] != 200:
        return Snapshot(f"http_{meta['http_status']}", meta)
    encoding = meta.get("content_encoding", "identity").lower()
    if encoding not in ("gzip", "identity"):
        return Snapshot("unsupported_content_encoding", meta)
    try:
        data = json.loads(gzip.decompress(body) if encoding == "gzip" else body)
    except (ValueError, OSError, EOFError):
        return Snapshot("invalid_json", meta)
    required_lists = ("components", "incidents", "scheduled_maintenances")
    if endpoint != "summary":
        required_lists = ("scheduled_maintenances",)
    if (
        not isinstance(data, dict)
        or not isinstance(data.get("page"), dict)
        or not isinstance(data["page"].get("id"), str)
        or not data["page"]["id"]
        or any(not isinstance(data.get(key), list) for key in required_lists)
        or (endpoint == "summary" and not isinstance(data.get("status"), dict))
    ):
        return Snapshot("unexpected_json_shape", meta)
    return Snapshot("valid", meta, data)


def to_utc(value):
    if not isinstance(value, str):
        raise ValueError("Timestamp is not text")
    result = datetime.fromisoformat(value)
    if result.tzinfo is None:
        raise ValueError("Timestamp lacks a UTC offset")
    return result.astimezone(timezone.utc)


def excluded_row(item, host, row_number, reason):
    return {
        "host": host, "source_row": row_number, "maintenance_id": item.get("id", ""),
        "name": item.get("name", ""), "status": item.get("status", ""),
        "scheduled_for": item.get("scheduled_for", ""),
        "scheduled_until": item.get("scheduled_until", ""), "reason": reason,
    }


def parse_window(item, seen_ids):
    if not isinstance(item, dict):
        return None, "malformed_record"
    maintenance_id = item.get("id")
    if not isinstance(maintenance_id, str) or not maintenance_id.strip():
        return None, "no_maintenance_id"
    name = item.get("name") or ""
    if isinstance(name, str) and TEST_TITLE.search(name):
        return None, "test_entry"
    if not item.get("scheduled_for") or not item.get("scheduled_until"):
        return None, "no_window"
    try:
        start, end = (to_utc(item[key]) for key in ("scheduled_for", "scheduled_until"))
    except ValueError:
        return None, "invalid_window_timestamp"
    if end < start:
        return None, "end_before_start"
    if end == start:
        return None, "zero_duration"
    if end - start > MAX_DURATION:
        return None, "over_7_days"
    if maintenance_id in seen_ids:
        return None, "duplicate_maintenance_id"
    components = item.get("components")
    if components is None:
        components = []
    if not isinstance(components, list) or any(
        not isinstance(component, dict)
        or not isinstance(component.get("id"), str)
        or not component["id"].strip()
        for component in components
    ):
        return None, "malformed_component_list"
    return (maintenance_id, name, item.get("status") or "", start, end,
            frozenset(component["id"] for component in components)), ""


def read_csv(filename):
    with (ROOT / filename).open(encoding="utf-8", newline="") as stream:
        return list(csv.DictReader(stream))


def read_candidates():
    candidates = read_csv("candidates.csv")
    if len({row["host"] for row in candidates}) != len(candidates):
        raise ValueError("Duplicate host in candidate list")
    return candidates


def read_pages():
    candidates = read_candidates()
    pages = []
    known_page_ids = {}
    for entry in candidates:
        host = entry["host"]
        summary = read_snapshot(host, "summary")
        maintenance = read_snapshot(host, "scheduled-maintenances")
        page = Page(**entry, summary=summary, maintenance=maintenance,
                    disposition=maintenance.outcome)
        pages.append(page)
        if maintenance.data is None:
            continue
        items = maintenance.data["scheduled_maintenances"]
        page.raw_count = len(items)
        page.page_id = maintenance.data["page"]["id"]
        if summary.data is not None and summary.data["page"]["id"] != page.page_id:
            page.disposition = "summary_page_mismatch"
        elif page.page_id in known_page_ids:
            page.disposition = f"duplicate_page_of_{known_page_ids[page.page_id]}"
        else:
            known_page_ids[page.page_id] = host
            page.disposition = "no_records" if not items else "all_records_excluded"

        seen_ids = set()
        for row_number, item in enumerate(items, 1):
            if page.disposition == "summary_page_mismatch" or page.disposition.startswith("duplicate_page_of_"):
                values, reason = None, page.disposition
            else:
                values, reason = parse_window(item, seen_ids)
            if values is None:
                page.excluded.append(excluded_row(
                    item if isinstance(item, dict) else {}, host, row_number, reason
                ))
            else:
                window = Window(*values, source_row=row_number)
                page.windows.append(window)
                seen_ids.add(window.maintenance_id)
                page.disposition = "has_data"
        if len(page.windows) + len(page.excluded) != page.raw_count:
            raise ValueError(f"Unaccounted maintenance records for {host}")
    return pages


def read_frozen_pages():
    """Use only provenance and collection outcomes from the page table.

    Recompute every timing and overlap statistic from the individual windows.
    Keep a separate check on the published per-page totals before writing.
    """
    pages = {}
    expected = read_csv("pages.csv")
    for entry, row in zip(read_candidates(), expected, strict=True):
        def endpoint(name):
            return Snapshot(row[name + "_outcome"], {"retrieved_at_utc": row[name + "_retrieved_at_utc"]})

        pages[entry["host"]] = Page(
            **entry, summary=endpoint("summary"), maintenance=endpoint("maintenance"),
            disposition=row["disposition"], page_id=row["page_id"],
            raw_count=int(row["raw_records"]) if row["raw_records"] else None,
        )
    seen = {host: set() for host in pages}
    for row in read_csv("maintenances.csv"):
        host = row["host"]
        ids = row["component_ids"].split()
        values, error = parse_window(
            {**row, "id": row["maintenance_id"], "components": [{"id": key} for key in ids]}, seen[host]
        )
        if error:
            raise ValueError(f"{host} row {row['source_row']}: {error}")
        window = Window(*values, source_row=int(row["source_row"]))
        if (len(window.component_ids) != int(row["component_count"])
                or abs(minutes(window.duration) - float(row["duration_minutes"])) > 1e-9):
            raise ValueError(f"Inconsistent window for {host} row {window.source_row}")
        pages[host].windows.append(window)
        seen[host].add(window.maintenance_id)
    for row in read_csv("excluded.csv"):
        pages[row["host"]].excluded.append(row)
    return list(pages.values()), expected


def check_page_rows(pages, page_metrics, expected):
    for page, row in zip(pages, expected, strict=True):
        actual = page_row(page, page_metrics.get(page.host))
        for key, value in actual.items():
            if row[key] != ("" if value is None else str(value)):
                raise ValueError(f"Inconsistent {key} for {page.host} in pages.csv")
        source_rows = [w.source_row for w in page.windows] + [int(r["source_row"]) for r in page.excluded]
        if sorted(source_rows) != list(range(1, (page.raw_count or 0) + 1)):
            raise ValueError(f"Unaccounted source rows for {page.host}")


def classify_pairs(windows):
    overlapping_ids = set()
    pairs = Counter()
    for left, right in combinations(windows, 2):
        if max(left.start, right.start) >= min(left.end, right.end):
            continue
        overlapping_ids.update((left.maintenance_id, right.maintenance_id))
        if not left.component_ids or not right.component_ids:
            pairs["no_components"] += 1
        elif left.component_ids.intersection(right.component_ids):
            pairs["shared_component"] += 1
        else:
            pairs["different_components_only"] += 1
    return len(overlapping_ids), pairs


def minutes(duration):
    return duration.total_seconds() / 60


def percentile90(values):
    ordered = sorted(values)
    low, remainder = divmod(9 * (len(ordered) - 1), 10)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (remainder / 10)


def metrics(windows, overlapping, pairs):
    lengths = [minutes(window.duration) for window in windows]
    return Metrics(
        len(windows), overlapping, pairs,
        sum(window.duration > LONG_DURATION for window in windows),
        median(lengths) if lengths else None, percentile90(lengths) if lengths else None,
    )


def write_csv(filename, columns, rows):
    with (DATA / filename).open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=columns.split(), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def write_tables(pages, page_metrics):
    write_csv("maintenances.csv",
              "host maintenance_id name status scheduled_for scheduled_until duration_minutes "
              "component_count component_ids source_row",
              ({"host": page.host, "maintenance_id": w.maintenance_id, "name": w.name,
                "status": w.status, "scheduled_for": w.start.isoformat(), "scheduled_until": w.end.isoformat(),
                "duration_minutes": f"{minutes(w.duration):.9f}".rstrip("0").rstrip("."),
                "component_count": len(w.component_ids), "component_ids": " ".join(sorted(w.component_ids)),
                "source_row": w.source_row}
               for page in pages for w in page.windows))
    write_csv("excluded.csv",
              "host source_row maintenance_id name status scheduled_for scheduled_until reason",
              (row for page in pages for row in page.excluded))
    write_csv("components.csv", "host component_id name",
              ({"host": page.host, "component_id": component["id"], "name": component.get("name", "")}
               for page in pages if page.summary.data
               for component in page.summary.data["components"]
               if isinstance(component, dict) and component.get("id")))
    write_csv("pages.csv",
              "host organization sector source_url disposition page_id summary_outcome maintenance_outcome "
              "summary_retrieved_at_utc maintenance_retrieved_at_utc raw_records excluded_records "
              "kept_records included_in_pool first_scheduled_start_utc last_scheduled_start_utc "
              "last_scheduled_end_utc overlapping_windows overlapping_pairs shared_component_pairs "
              "different_components_only_pairs no_components_pairs median_minutes p90_minutes longer_than_2h",
              (page_row(page, page_metrics.get(page.host)) for page in pages))


def page_row(page, result):
    starts = [w.start for w in page.windows]
    ends = [w.end for w in page.windows]
    return {
        "host": page.host, "organization": page.organization, "sector": page.sector,
        "source_url": page.source_url, "disposition": page.disposition, "page_id": page.page_id,
        "summary_outcome": page.summary.outcome, "maintenance_outcome": page.maintenance.outcome,
        "summary_retrieved_at_utc": page.summary.metadata.get("retrieved_at_utc"),
        "maintenance_retrieved_at_utc": page.maintenance.metadata.get("retrieved_at_utc"),
        "raw_records": page.raw_count,
        "excluded_records": len(page.excluded) if page.raw_count is not None else None,
        "kept_records": len(page.windows) if page.raw_count is not None else None,
        "included_in_pool": len(page.windows) >= MIN_WINDOWS,
        "first_scheduled_start_utc": min(starts).isoformat() if starts else "",
        "last_scheduled_start_utc": max(starts).isoformat() if starts else "",
        "last_scheduled_end_utc": max(ends).isoformat() if ends else "",
        "overlapping_windows": result.overlapping if result else None,
        "overlapping_pairs": result.pair_count if result else None,
        "shared_component_pairs": result.pairs["shared_component"] if result else None,
        "different_components_only_pairs": result.pairs["different_components_only"] if result else None,
        "no_components_pairs": result.pairs["no_components"] if result else None,
        "median_minutes": result.median_minutes if result else None,
        "p90_minutes": result.p90_minutes if result else None,
        "longer_than_2h": result.long_windows if result else None,
    }


def number(value):
    return f"{value:,}"


def share(count, total):
    if not total:
        return f"{MISSING} (n = 0)"
    return f"{number(count)}/{number(total)} ({count / total:.1%})"


def per_page_share(counts):
    ordered = sorted((Fraction(count, n), count, n) for count, n in counts if n)
    if not ordered:
        return MISSING
    midpoint = len(ordered) // 2
    middle = ordered[midpoint:midpoint + 1] if len(ordered) % 2 else ordered[midpoint - 1:midpoint + 1]
    contributing = " and ".join(f"{number(count)}/{number(n)}" for _, count, n in middle)
    rate = median([fraction for fraction, _, _ in middle])
    return f"{float(rate):.1%} ({contributing}, {number(len(ordered))} pages)"


def median_per_page(values):
    return f"{median(values):,.1f} ({number(len(values))} pages)" if values else MISSING


def length_cell(value, n):
    return f"{value:,.1f} (n = {number(n)})" if value is not None else MISSING


def result_lines(pooled, eligible):
    rows = [
        ("Maintenance windows with an overlap",
         share(pooled.overlapping, pooled.windows),
         per_page_share((m.overlapping, m.windows) for m in eligible)),
        ("Overlapping pairs",
         number(pooled.pair_count) if pooled.windows else MISSING,
         median_per_page([m.pair_count for m in eligible])),
    ]
    for title, key in zip(
        ("Pairs sharing a component", "Pairs with different components only", "Pairs with missing component lists"),
        PAIR_TYPES,
    ):
        rows.append((title, share(pooled.pairs[key], pooled.pair_count),
                     per_page_share((m.pairs[key], m.pair_count) for m in eligible)))
    rows.extend([
        ("Median window length (minutes)", length_cell(pooled.median_minutes, pooled.windows),
         median_per_page([m.median_minutes for m in eligible])),
        ("90th percentile window length (minutes)", length_cell(pooled.p90_minutes, pooled.windows),
         median_per_page([m.p90_minutes for m in eligible])),
        ("Windows longer than 2 hours", share(pooled.long_windows, pooled.windows),
         per_page_share((m.long_windows, m.windows) for m in eligible)),
    ])
    return ["| Metric | Pooled | Median page |", "| --- | ---: | ---: |"] + [
        f"| {title} | {pool} | {typical} |" for title, pool, typical in rows
    ]


def display_outcome(snapshot):
    return snapshot.outcome.replace("_", " ")


def write_report(pages, page_metrics, eligible, pooled, output):
    attempted = sum(any(s.outcome != "not_attempted" for s in (p.summary, p.maintenance)) for p in pages)
    valid = sum(p.maintenance.outcome == "valid" for p in pages)
    with_data = sum(bool(p.windows) for p in pages)
    empty = sum(p.disposition == "no_records" for p in pages)
    refused = sum(any(s.outcome in ("http_403", "http_429") for s in (p.summary, p.maintenance))
                  for p in pages)
    exclusions = Counter(row["reason"] for p in pages for row in p.excluded)
    outcome_counts = Counter(p.disposition for p in pages)
    outcome_text = ", ".join(f"{number(n)} {label.replace('_', ' ')}" for label, n in sorted(outcome_counts.items()))
    times = [to_utc(s.metadata["retrieved_at_utc"]) for p in pages for s in (p.summary, p.maintenance)
             if s.metadata.get("retrieved_at_utc")]
    lines = [
        "# Overlap in public Statuspage maintenance calendars", "",
        f"The collector attempted HTTPS retrieval on {number(attempted)} of {number(len(pages))} candidate hosts. "
        f"Valid maintenance archives came from {number(valid)} hosts and usable windows came from {number(with_data)}. "
        f"Successful responses included {number(empty)} empty maintenance lists. "
        f"The number of hosts returning HTTP 403 or 429 was {number(refused)}.", "",
    ]
    if times:
        lines += [f"Archived HTTP responses were received between {min(times).isoformat(timespec='seconds')} "
                  f"and {max(times).isoformat(timespec='seconds')}.", ""]
    lines += [
        "## Data and method", "",
        "Candidates came from public API documentation found through web searches across developer tools, hosting, "
        "payments, communications and SaaS, and from Atlassian's published Statuspage examples. "
        "The appendix gives the discovery source for each host. This is a purposive sample of provider calendars "
        "from different sectors, including large platforms and specialist services.", "",
        "Atlassian distinguishes its public page-level Status API from the authenticated management API. "
        "The public `/api/v2/scheduled-maintenances.json` endpoint documents up to 50 recent records, including completed "
        "maintenance. It gives the planned bounds in `scheduled_for` and `scheduled_until`. "
        "The analysis reads top-level maintenance `components[].id` when present and uses `/api/v2/summary.json` "
        "as a current component-name lookup. [Status API overview](" + API_OVERVIEW + "), "
        "[public endpoint documentation](" + DOCUMENTATION + ").", "",
        "The collector requests only those two HTTPS paths, waits at least one second between requests to the same "
        "host, records redirects without following them, and stops on a 403 or 429. A response body is stored as "
        "received, with a UTC timestamp, HTTP metadata, byte count and SHA-256 digest alongside it. "
        "Transport errors and skipped requests have metadata of their own. "
        f"Candidate outcomes were {outcome_text}.", "",
        "The analysis uses UTC and retains every status in the maintenance feed. It deduplicates page IDs "
        "in candidate order, then keeps the first usable record per maintenance ID on each page. It excludes "
        "missing or invalid windows, reversed or zero-length windows, windows longer than seven days, and "
        "explicitly labelled tests, demos and dry runs. The test-title rule matches standalone titles or clearly "
        "delimited leading markers, so product names and routine testing work are generally retained. "
        "Malformed records and unusable component schemas are recorded with a reason and the one-based list index. "
        "Blank and absent component lists remain eligible.", "",
        "Two windows overlap when the later start precedes the earlier end. Windows meeting at a boundary "
        "have zero overlap. The numerator for the window share counts each member of an overlapping pair "
        "once. Each unordered pair belongs to one category. With two nonempty component lists, a shared ID "
        "puts the pair in the shared category, and disjoint IDs put it in the different-components category. "
        "If either list is empty or absent, the pair goes in the missing-list category.", "",
        f"The pooled results include pages with at least {MIN_WINDOWS} usable windows. Pooling gives each window or pair "
        "equal weight. The median page gives each eligible page equal weight, using only pages with an overlapping "
        "pair for pair shares. Paired fractions in the median column show the two middle observations when the "
        "number of contributing pages is even. The 90th percentile interpolates at rank "
        "`0.9 × (n − 1)` in the sorted durations, starting at rank zero. "
        "The long-window threshold is strictly greater than 120 minutes.", "",
        "## Reproduction", "",
        "Run `python -B -X utf8 docs/statuspage-study/analyze.py` from the repository root to regenerate "
        "the published report offline. The [windows](maintenances.csv) supply dates and component IDs. "
        "[Page records](pages.csv) supply collection outcomes, retrieval times and reference totals. "
        "The [component catalogue](components.csv) lists labels at collection time. The original "
        "HTTP responses are unavailable for rechecking extraction.", "",
        "A new collection uses the network and may yield different records. From the repository root, "
        "`python -B -X utf8 docs/statuspage-study/collect.py` requests the candidate hosts and preserves "
        "previous attempts. Run `python -B -X utf8 docs/statuspage-study/analyze.py --from-raw` "
        "to process those captures offline. Both commands keep the new study under `recollection/`.", "",
        "## Overlap and window length", "",
        f"The pooled cohort contains {number(len(eligible))} eligible pages, with {number(pooled.windows)} windows "
        f"out of {number(sum(m.windows for m in page_metrics.values()))} kept across all pages. "
        f"Records excluded from archived lists total {number(exclusions.total())}.", "",
    ]
    if exclusions:
        counts = ", ".join(f"{number(n)} {reason.replace('_', ' ')}" for reason, n in sorted(exclusions.items()))
        lines += [f"Exclusions by reason are {counts}. [Excluded records](excluded.csv).", ""]
    if not pooled.windows:
        lines += [
            "The archive contains no eligible windows. A denominator of zero leaves the empirical rates and "
            "duration estimates undefined.", "",
        ]
    lines += result_lines(pooled, eligible)
    lines += ["", "## Coverage and overlap by page", ""]
    if page_metrics:
        lines += [
            "Dates give the earliest and latest retained scheduled start in UTC. The pair columns use overlapping "
            "pairs as their denominator. Pages below the pooling threshold still appear here. "
            "The exact timestamps and counts are in [pages.csv](pages.csv).", "",
            "| Host | Earliest start | Latest start | Overlap | Pairs | Shared | Different only | Missing | Median min | P90 min | >2 h | Pooled |",
            "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
        ]
        for page in pages:
            if page.host not in page_metrics:
                continue
            m = page_metrics[page.host]
            first, last = min(w.start for w in page.windows), max(w.start for w in page.windows)
            cells = [
                page.host, first.date().isoformat(), last.date().isoformat(),
                share(m.overlapping, m.windows), number(m.pair_count),
                *(share(m.pairs[key], m.pair_count) for key in PAIR_TYPES),
                length_cell(m.median_minutes, m.windows), length_cell(m.p90_minutes, m.windows),
                share(m.long_windows, m.windows), "Yes" if m.windows >= MIN_WINDOWS else "No",
            ]
            lines.append("| " + " | ".join(cells) + " |")
        lines.append("")
    else:
        lines += ["There are no archived windows from which to establish per-page coverage dates.", ""]
    lines += [
        "## Limits", "",
        "The endpoint is a recent-record snapshot, so the same record limit can cover very different calendar "
        "periods across hosts. Upcoming records may be revised and the feed can omit older overlapping entries. "
        "Companies choose which work to publish and may combine several changes into one notice. "
        "The candidate selection and minimum-window rule limit generalization.", "",
        "Component granularity varies by page. A status-page component is a publisher-defined service label "
        "and cannot stand in for an infrastructure configuration item or a redundancy map. Two different labels "
        "can still depend on the same infrastructure. A planned-time overlap measures potential calendar alerts. "
        "This study cannot establish whether any overlap caused an outage or whether an alert was unnecessary.", "",
        "## Appendix. Candidate hosts and provenance", "",
        "| Host | Organization | Sector | Summary endpoint | Maintenance endpoint | Discovery source |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for page in pages:
        label = "Public API docs" if "/api" in page.source_url else "Atlassian examples"
        lines.append(
            f"| {page.host} | {page.organization} | {page.sector} | {display_outcome(page.summary)} | "
            f"{display_outcome(page.maintenance)} | [{label}]({page.source_url}) |"
        )
    lines += ["", "## Submission paragraph", ""]
    if pooled.windows and pooled.pair_count:
        median_overlap = per_page_share((m.overlapping, m.windows) for m in eligible)
        lines.append(
            f"On {number(len(eligible))} public Statuspage calendars, {share(pooled.overlapping, pooled.windows)} "
            f"planned windows overlapped another window on the same page. "
            f"The median calendar's overlap rate was {median_overlap}. "
            f"Of {number(pooled.pair_count)} overlapping pairs, {number(pooled.pairs['different_components_only'])} "
            f"({pooled.pairs['different_components_only'] / pooled.pair_count:.1%}) listed only different components."
        )
    elif pooled.windows:
        lines.append(
            f"The eligible sample contained {number(pooled.windows)} usable maintenance windows across "
            f"{number(len(eligible))} pages. "
            f"The window overlap count was {share(pooled.overlapping, pooled.windows)}. "
            f"With {number(pooled.pair_count)} overlapping pairs, the component-pair shares are undefined."
        )
    else:
        lines.append(
            f"Of {number(len(pages))} candidate hosts, collection was attempted on {number(attempted)} "
            f"and produced {number(valid)} valid maintenance archives. "
            f"The eligible pool contains {number(pooled.windows)} windows across {number(len(eligible))} pages. "
            f"With n = {number(pooled.windows)} windows, the study has no estimate of calendar overlap."
        )
    (output / "REPORT.md").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")


def rebuild(from_raw=False):
    if from_raw:
        if not RAW.is_dir():
            raise SystemExit("No new collection found under recollection/raw/. Omit --from-raw to use the frozen CSVs.")
        pages = read_pages()
    else:
        pages, expected = read_frozen_pages()
    page_metrics = {p.host: metrics(p.windows, *classify_pairs(p.windows)) for p in pages if p.windows}
    if not from_raw:
        check_page_rows(pages, page_metrics, expected)
    eligible = [p for p in pages if len(p.windows) >= MIN_WINDOWS]
    eligible_metrics = [page_metrics[p.host] for p in eligible]
    pooled_pairs = Counter()
    for result in eligible_metrics:
        pooled_pairs.update(result.pairs)
    pooled = metrics([w for p in eligible for w in p.windows],
                     sum(m.overlapping for m in eligible_metrics), pooled_pairs)
    if from_raw:
        write_tables(pages, page_metrics)
    write_report(pages, page_metrics, eligible_metrics, pooled, DATA if from_raw else ROOT)
    print(f"Candidates: {len(pages)} | Pages with data: {len(page_metrics)} | "
          f"Eligible pages: {len(eligible_metrics)} | Pooled windows: {pooled.windows}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from-raw", action="store_true", help="Use new local captures under recollection/raw/")
    rebuild(parser.parse_args().from_raw)
