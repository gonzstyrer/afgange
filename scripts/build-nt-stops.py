#!/usr/bin/env python3
"""
Bygger kompakte JSON-filer for hele NT-området (Region Nordjylland):
  - nt-stops.json  : alle busstoppesteder i NT-området
  - nt-routes.json : buslinjernes ruteforløb (retninger, stoppesteder i rækkefølge og evt. vejgeometri)

Kilder (i prioriteret rækkefølge):
  1. Rejseplanens officielle åbne GTFS-feed (stops.txt, routes.txt, trips.txt, stop_times.txt, shapes.txt)
  2. Geofabrik Postpass (PostGIS over OpenStreetMap: postpass_point + postpass_line)
  3. Overpass API (kun til stoppesteds-fallback)
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import re
import sys
import tempfile
import urllib.parse
import urllib.request
import zipfile
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

# NT / Region Nordjylland bounding box (south, west, north, east)
MIN_LAT = 56.55
MIN_LON = 8.15
MAX_LAT = 57.76
MAX_LON = 11.20

# Udvidet område så regionale NT-ruter der krydser lidt syd for grænsen (fx Randers/Viborg) bevarer hele forløbet
EXT_MIN_LAT = 56.15
EXT_MIN_LON = 7.95
EXT_MAX_LAT = 57.85
EXT_MAX_LON = 11.40

REJSEPLANEN_GTFS_URL = "https://www.rejseplanen.info/labs/GTFS.zip"
POSTPASS_URL = "https://postpass.geofabrik.de/api/interpreter"
OVERPASS_ENDPOINTS = [
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass-api.de/api/interpreter",
]
USER_AGENT = "liveafgange-nt-stops-builder/1.1 (+https://github.com/gonzstyrer/liveafgange)"

LINE_PREFIX_RE = re.compile(
    r"^(?:bybus|regionalbus|lokalbus|ekspresbus|x-?bus|natbus|telebus|flexbus|servicebus|bus|linje)\s+",
    re.IGNORECASE,
)


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6_371_000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def is_in_nt_bounds(lat: float, lon: float) -> bool:
    return MIN_LAT <= lat <= MAX_LAT and MIN_LON <= lon <= MAX_LON


def is_in_ext_bounds(lat: float, lon: float) -> bool:
    return EXT_MIN_LAT <= lat <= EXT_MAX_LAT and EXT_MIN_LON <= lon <= EXT_MAX_LON


def clean_name(raw: str | None) -> str:
    text = " ".join(str(raw or "").split())
    return text or "Busstoppested"


def clean_routes(raw: str | None) -> str:
    return ", ".join(part.strip() for part in str(raw or "").replace(";", ",").split(",") if part.strip())


def normalize_line_key(raw: str | None) -> str:
    text = " ".join(str(raw or "").split())
    text = LINE_PREFIX_RE.sub("", text).strip()
    return text.upper()


def is_gtfs_bus_route_type(raw_type: str | None) -> bool:
    val = (raw_type or "").strip()
    if val == "":
        return True
    try:
        num = int(val)
    except ValueError:
        return False
    # Standard GTFS 3 = Bus; extended GTFS 700-799 = Bus Service
    return num == 3 or (700 <= num <= 799)


def parse_gtfs_time_seconds(raw: str | None) -> int | None:
    """Parser GTFS-tid ('HH:MM:SS', inkl. >= 24:00:00 over midnat) til sekunder."""
    text = (raw or "").strip()
    if not text:
        return None
    parts = text.split(":")
    if len(parts) < 2:
        return None
    try:
        h = int(parts[0])
        m = int(parts[1])
        s = int(parts[2]) if len(parts) >= 3 else 0
    except ValueError:
        return None
    if h < 0 or m < 0 or s < 0:
        return None
    return h * 3600 + m * 60 + s


def compute_stop_offsets_min(times_sec: list[int | None]) -> list[int] | None:
    """Beregner minutforskydning fra første stop for hvert stop (interpolerer manglende tider)."""
    n = len(times_sec)
    known = [(i, t) for i, t in enumerate(times_sec) if t is not None]
    if len(known) < 2:
        return None

    filled = list(times_sec)
    first_i, first_t = known[0]
    for i in range(first_i):
        filled[i] = first_t
    last_i, last_t = known[-1]
    for i in range(last_i + 1, n):
        filled[i] = last_t

    for (i1, t1), (i2, t2) in zip(known, known[1:]):
        span = i2 - i1
        if span > 1:
            for k in range(1, span):
                filled[i1 + k] = round(t1 + (t2 - t1) * (k / span))

    base = filled[0]
    if base is None:
        return None
    return [max(0, round((t - base) / 60.0)) for t in filled]  # type: ignore[operator]


def douglas_peucker(points: list[tuple[float, float]], eps: float = 0.00018) -> list[tuple[float, float]]:
    """Forenkler en polyline med Douglas-Peucker (iterativ, undgår rekursionsgrænse)."""
    n = len(points)
    if n <= 2:
        return points

    keep = [False] * n
    keep[0] = True
    keep[n - 1] = True
    stack = [(0, n - 1)]
    eps_sq = eps * eps

    while stack:
        start, end = stack.pop()
        if end - start <= 1:
            continue
        x1, y1 = points[start]
        x2, y2 = points[end]
        dx = x2 - x1
        dy = y2 - y1
        seg_len_sq = dx * dx + dy * dy

        max_dist_sq = -1.0
        max_idx = -1
        for i in range(start + 1, end):
            px, py = points[i]
            if seg_len_sq == 0.0:
                dist_sq = (px - x1) ** 2 + (py - y1) ** 2
            else:
                t = ((px - x1) * dx + (py - y1) * dy) / seg_len_sq
                t = 0.0 if t < 0.0 else (1.0 if t > 1.0 else t)
                proj_x = x1 + t * dx
                proj_y = y1 + t * dy
                dist_sq = (px - proj_x) ** 2 + (py - proj_y) ** 2
            if dist_sq > max_dist_sq:
                max_dist_sq = dist_sq
                max_idx = i

        if max_dist_sq > eps_sq and max_idx != -1:
            keep[max_idx] = True
            stack.append((start, max_idx))
            stack.append((max_idx, end))

    return [pt for pt, flag in zip(points, keep) if flag]


def deduplicate_stops(raw_stops: list[dict]) -> list[list]:
    """
    Beholder alle stoppesteder (inkl. modsatte sider af vejen) og fjerner kun
    identiske punkter inden for få meter.
    """
    grid: dict[tuple[int, int], list[dict]] = {}

    def cell(lat: float, lon: float) -> tuple[int, int]:
        return (int(lat * 1000), int(lon * 1000))

    def neighbors(lat: float, lon: float) -> list[dict]:
        cx, cy = cell(lat, lon)
        out = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                out.extend(grid.get((cx + dx, cy + dy), ()))
        return out

    kept: list[dict] = []
    for stop in raw_stops:
        near = neighbors(stop["lat"], stop["lon"])
        dup = False
        for other in near:
            dist = haversine_m(stop["lat"], stop["lon"], other["lat"], other["lon"])
            if dist < 4.0 or (dist < 10.0 and other["name"].lower() == stop["name"].lower()):
                if not other["routes"] and stop["routes"]:
                    other["routes"] = stop["routes"]
                if other["name"] == "Busstoppested" and stop["name"] != "Busstoppested":
                    other["name"] = stop["name"]
                dup = True
                break
        if not dup:
            kept.append(stop)
            grid.setdefault(cell(stop["lat"], stop["lon"]), []).append(stop)

    kept.sort(key=lambda s: (round(s["lat"], 5), round(s["lon"], 5), s["name"]))

    compact: list[list] = []
    for idx, stop in enumerate(kept, start=1):
        lat_r = round(stop["lat"], 5)
        lon_r = round(stop["lon"], 5)
        stop_id = stop.get("id") or f"nt-{idx}"
        if stop["routes"]:
            compact.append([stop_id, lat_r, lon_r, stop["name"], stop["routes"]])
        else:
            compact.append([stop_id, lat_r, lon_r, stop["name"]])
    return compact


def parse_gtfs_stops_text(text: str) -> list[dict]:
    reader = csv.DictReader(io.StringIO(text))
    stops: list[dict] = []
    for row in reader:
        loc_type = (row.get("location_type") or "").strip()
        if loc_type not in ("", "0"):
            continue
        try:
            lat = float(row.get("stop_lat") or "")
            lon = float(row.get("stop_lon") or "")
        except ValueError:
            continue
        if not is_in_nt_bounds(lat, lon):
            continue
        stop_id = (row.get("stop_id") or "").strip()
        name = clean_name(row.get("stop_name"))
        stops.append(
            {
                "id": f"rp-{stop_id}" if stop_id else "",
                "lat": lat,
                "lon": lon,
                "name": name,
                "routes": "",
            }
        )
    return stops


def extract_gtfs_stops_and_routes(zf: zipfile.ZipFile) -> tuple[list[dict], dict]:
    """Udtrækker både NT-stoppesteder og NT-busruter fra et åbent GTFS-arkiv."""
    members = {name.lower().rsplit("/", 1)[-1]: name for name in zf.namelist()}
    if "stops.txt" not in members:
        raise RuntimeError("GTFS.zip indeholder ikke stops.txt")

    # 1. stops.txt
    nt_stops_raw: list[dict] = []
    nt_stop_ids: set[str] = set()
    ext_stops: dict[str, tuple[float, float, str]] = {}

    with zf.open(members["stops.txt"], "r") as raw_fh:
        text_fh = io.TextIOWrapper(raw_fh, encoding="utf-8-sig", errors="replace", newline="")
        for row in csv.DictReader(text_fh):
            loc_type = (row.get("location_type") or "").strip()
            if loc_type not in ("", "0"):
                continue
            stop_id = (row.get("stop_id") or "").strip()
            if not stop_id:
                continue
            try:
                lat = float(row.get("stop_lat") or "")
                lon = float(row.get("stop_lon") or "")
            except ValueError:
                continue
            name = clean_name(row.get("stop_name"))
            if is_in_ext_bounds(lat, lon):
                ext_stops[stop_id] = (lat, lon, name)
            if is_in_nt_bounds(lat, lon):
                nt_stop_ids.add(stop_id)
                nt_stops_raw.append(
                    {
                        "id": f"rp-{stop_id}",
                        "lat": lat,
                        "lon": lon,
                        "name": name,
                        "routes": "",
                    }
                )

    if not nt_stops_raw:
        raise RuntimeError("Fandt 0 NT-stoppesteder i GTFS stops.txt")

    routes_payload: dict = {
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "Rejseplanen GTFS",
        "stopCount": 0,
        "routeCount": 0,
        "stops": [],
        "routes": {},
    }

    if not all(k in members for k in ("routes.txt", "trips.txt", "stop_times.txt")):
        return nt_stops_raw, routes_payload

    # 2. routes.txt — kun buslinjer
    bus_routes: dict[str, str] = {}
    with zf.open(members["routes.txt"], "r") as raw_fh:
        text_fh = io.TextIOWrapper(raw_fh, encoding="utf-8-sig", errors="replace", newline="")
        for row in csv.DictReader(text_fh):
            if not is_gtfs_bus_route_type(row.get("route_type")):
                continue
            route_id = (row.get("route_id") or "").strip()
            line = normalize_line_key(row.get("route_short_name") or row.get("route_long_name"))
            if route_id and line:
                bus_routes[route_id] = line

    # 3. trips.txt — vælg repræsentative ture pr. (route_id, direction_id, headsign, shape_id)
    group_trips: dict[tuple[str, str, str, str], list[str]] = defaultdict(list)
    trip_meta: dict[str, tuple[str, str, str]] = {}

    with zf.open(members["trips.txt"], "r") as raw_fh:
        text_fh = io.TextIOWrapper(raw_fh, encoding="utf-8-sig", errors="replace", newline="")
        for row in csv.DictReader(text_fh):
            route_id = (row.get("route_id") or "").strip()
            line = bus_routes.get(route_id)
            if not line:
                continue
            trip_id = (row.get("trip_id") or "").strip()
            if not trip_id:
                continue
            headsign = " ".join((row.get("trip_headsign") or "").split())
            direction_id = (row.get("direction_id") or "").strip()
            shape_id = (row.get("shape_id") or "").strip()
            key = (route_id, direction_id, headsign, shape_id)
            max_samples = 2 if shape_id else 5
            bucket = group_trips[key]
            if len(bucket) < max_samples:
                bucket.append(trip_id)
                trip_meta[trip_id] = (line, headsign, shape_id)

    candidate_trip_ids = set(trip_meta.keys())

    # 4. stop_times.txt — hurtig enkelt gennemløb for kun de udvalgte kandidat-ture
    trip_stops: dict[str, list[tuple[int, str, int | None]]] = defaultdict(list)
    with zf.open(members["stop_times.txt"], "r") as raw_fh:
        text_fh = io.TextIOWrapper(raw_fh, encoding="utf-8-sig", errors="replace", newline="")
        header_line = text_fh.readline()
        if header_line:
            headers = [h.strip() for h in next(csv.reader([header_line]))]
            try:
                idx_trip = headers.index("trip_id")
                idx_stop = headers.index("stop_id")
                idx_seq = headers.index("stop_sequence")
            except ValueError:
                idx_trip = idx_stop = idx_seq = -1

            idx_arr = headers.index("arrival_time") if "arrival_time" in headers else -1
            idx_dep = headers.index("departure_time") if "departure_time" in headers else -1

            if idx_trip >= 0:
                min_cols = max(idx_trip, idx_stop, idx_seq) + 1
                for raw_line in text_fh:
                    if '"' in raw_line:
                        parts = next(csv.reader([raw_line]))
                    else:
                        parts = raw_line.rstrip("\r\n").split(",")
                    if len(parts) < min_cols:
                        continue
                    tid = parts[idx_trip]
                    if tid not in candidate_trip_ids:
                        continue
                    sid = parts[idx_stop]
                    if sid not in ext_stops:
                        continue
                    try:
                        seq = int(parts[idx_seq])
                    except ValueError:
                        continue
                    t_sec = None
                    if idx_arr >= 0 and idx_arr < len(parts):
                        t_sec = parse_gtfs_time_seconds(parts[idx_arr])
                    if t_sec is None and idx_dep >= 0 and idx_dep < len(parts):
                        t_sec = parse_gtfs_time_seconds(parts[idx_dep])
                    trip_stops[tid].append((seq, sid, t_sec))

    # 5. Filtrer til ture med mindst 2 stop i NT-området og deduplisér varianter
    line_variants: dict[str, list[dict]] = defaultdict(list)
    seen_patterns: set[tuple[str, str, tuple[str, ...]]] = set()
    needed_shape_ids: set[str] = set()

    for tid, seq_stops in trip_stops.items():
        if len(seq_stops) < 2:
            continue
        seq_stops.sort(key=lambda item: item[0])
        ordered_ids = [sid for _, sid, _ in seq_stops]
        nt_hits = sum(1 for sid in ordered_ids if sid in nt_stop_ids)
        if nt_hits < 2:
            continue

        line, headsign, shape_id = trip_meta[tid]
        if not headsign:
            headsign = ext_stops[ordered_ids[-1]][2]

        pattern_key = (line, headsign.lower(), tuple(ordered_ids))
        if pattern_key in seen_patterns:
            continue
        seen_patterns.add(pattern_key)

        if shape_id:
            needed_shape_ids.add(shape_id)

        offsets = compute_stop_offsets_min([t_sec for _, _, t_sec in seq_stops])

        line_variants[line].append(
            {
                "headsign": headsign,
                "stop_ids": ordered_ids,
                "offsets": offsets,
                "shape_id": shape_id,
            }
        )

    # 6. shapes.txt (hvis den findes i GTFS.zip) — forenklet vejgeometri
    shapes_raw: dict[str, list[tuple[int, float, float]]] = defaultdict(list)
    if needed_shape_ids and "shapes.txt" in members:
        with zf.open(members["shapes.txt"], "r") as raw_fh:
            text_fh = io.TextIOWrapper(raw_fh, encoding="utf-8-sig", errors="replace", newline="")
            header_line = text_fh.readline()
            if header_line:
                headers = [h.strip() for h in next(csv.reader([header_line]))]
                try:
                    idx_sid = headers.index("shape_id")
                    idx_lat = headers.index("shape_pt_lat")
                    idx_lon = headers.index("shape_pt_lon")
                    idx_seq = headers.index("shape_pt_sequence")
                except ValueError:
                    idx_sid = -1

                if idx_sid >= 0:
                    min_cols = max(idx_sid, idx_lat, idx_lon, idx_seq) + 1
                    for raw_line in text_fh:
                        if '"' in raw_line:
                            parts = next(csv.reader([raw_line]))
                        else:
                            parts = raw_line.rstrip("\r\n").split(",")
                        if len(parts) < min_cols:
                            continue
                        sh_id = parts[idx_sid]
                        if sh_id not in needed_shape_ids:
                            continue
                        try:
                            seq = int(parts[idx_seq])
                            lat = float(parts[idx_lat])
                            lon = float(parts[idx_lon])
                        except ValueError:
                            continue
                        shapes_raw[sh_id].append((seq, lat, lon))

    simplified_shapes: dict[str, list[list[float]]] = {}
    for sh_id, pts in shapes_raw.items():
        if len(pts) < 2:
            continue
        pts.sort(key=lambda item: item[0])
        coords = [(lat, lon) for _, lat, lon in pts]
        simp = douglas_peucker(coords, eps=0.00018)
        simplified_shapes[sh_id] = [[round(lat, 5), round(lon, 5)] for lat, lon in simp]

    # 7. Pak stoppesteder og ruter kompakt med heltalsindeks
    stop_index: dict[str, int] = {}
    packed_stops: list[list] = []

    def get_stop_idx(sid: str) -> int:
        idx = stop_index.get(sid)
        if idx is not None:
            return idx
        lat, lon, name = ext_stops[sid]
        idx = len(packed_stops)
        stop_index[sid] = idx
        packed_stops.append([round(lat, 5), round(lon, 5), name])
        return idx

    packed_routes: dict[str, list[dict]] = {}
    for line, variants in sorted(line_variants.items()):
        # Bevar længste / mest fuldstændige varianter først (maks 16 pr. linje for at holde filen kompakt)
        variants.sort(key=lambda v: (-len(v["stop_ids"]), v["headsign"]))
        kept_variants: list[dict] = []
        per_headsign_count: dict[str, int] = defaultdict(int)

        for var in variants:
            h_key = var["headsign"].lower()
            if per_headsign_count[h_key] >= 3:
                continue
            per_headsign_count[h_key] += 1
            entry: dict = {
                "h": var["headsign"],
                "s": [get_stop_idx(sid) for sid in var["stop_ids"]],
            }
            if var.get("offsets") and len(var["offsets"]) == len(var["stop_ids"]):
                entry["t"] = var["offsets"]
            poly = simplified_shapes.get(var["shape_id"])
            if poly and len(poly) >= 2:
                entry["p"] = poly
            kept_variants.append(entry)
            if len(kept_variants) >= 16:
                break

        if kept_variants:
            packed_routes[line] = kept_variants

    routes_payload["stopCount"] = len(packed_stops)
    routes_payload["routeCount"] = len(packed_routes)
    routes_payload["stops"] = packed_stops
    routes_payload["routes"] = packed_routes
    return nt_stops_raw, routes_payload


def fetch_via_rejseplanen_gtfs(timeout: int = 55) -> tuple[list[dict], dict, str]:
    print(f"Henter Rejseplanen GTFS fra {REJSEPLANEN_GTFS_URL} ...", flush=True)
    req = urllib.request.Request(REJSEPLANEN_GTFS_URL, headers={"User-Agent": USER_AGENT})
    with tempfile.NamedTemporaryFile(suffix=".zip") as tmp:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                tmp.write(chunk)
        tmp.flush()

        with zipfile.ZipFile(tmp.name, "r") as zf:
            stops, routes_payload = extract_gtfs_stops_and_routes(zf)

    return stops, routes_payload, "Rejseplanen GTFS"


def parse_postpass_json(data: dict) -> list[dict]:
    stops: list[dict] = []

    if isinstance(data.get("result"), list):
        for row in data["result"]:
            if not isinstance(row, dict):
                continue
            try:
                lat = float(row.get("lat"))
                lon = float(row.get("lon"))
            except (TypeError, ValueError):
                continue
            if not is_in_nt_bounds(lat, lon):
                continue
            osm_id = row.get("osm_id")
            stops.append(
                {
                    "id": f"osm-{osm_id}" if osm_id is not None else "",
                    "lat": lat,
                    "lon": lon,
                    "name": clean_name(row.get("name")),
                    "routes": clean_routes(row.get("route_ref")),
                }
            )
        return stops

    if isinstance(data.get("features"), list):
        for feat in data["features"]:
            geom = (feat or {}).get("geometry") or {}
            coords = geom.get("coordinates") or []
            if geom.get("type") != "Point" or len(coords) < 2:
                continue
            lon, lat = float(coords[0]), float(coords[1])
            if not is_in_nt_bounds(lat, lon):
                continue
            props = (feat or {}).get("properties") or {}
            tags = props.get("tags") if isinstance(props.get("tags"), dict) else props
            osm_id = props.get("osm_id") or feat.get("id")
            stops.append(
                {
                    "id": f"osm-{osm_id}" if osm_id is not None else "",
                    "lat": lat,
                    "lon": lon,
                    "name": clean_name(tags.get("name") or props.get("name")),
                    "routes": clean_routes(tags.get("route_ref") or props.get("route_ref")),
                }
            )
    return stops


def parse_postpass_routes_json(data: dict) -> dict:
    """Parser OSM route=bus-relationer fra Geofabrik Postpass til nt-routes.json-format."""
    packed_routes: dict[str, list[dict]] = defaultdict(list)

    for row in data.get("result") or []:
        if not isinstance(row, dict):
            continue
        line = normalize_line_key(row.get("ref"))
        if not line:
            continue
        headsign = clean_name(row.get("dest") or row.get("name") or f"Linje {line}")
        geom_raw = row.get("geojson")
        if isinstance(geom_raw, str):
            try:
                geom = json.loads(geom_raw)
            except json.JSONDecodeError:
                continue
        elif isinstance(geom_raw, dict):
            geom = geom_raw
        else:
            continue

        gtype = geom.get("type")
        coords = geom.get("coordinates") or []
        poly: list | None = None
        if gtype == "LineString" and len(coords) >= 2:
            poly = [[round(float(c[1]), 5), round(float(c[0]), 5)] for c in coords if len(c) >= 2]
        elif gtype == "MultiLineString" and coords:
            segments = [
                [[round(float(c[1]), 5), round(float(c[0]), 5)] for c in seg if len(c) >= 2]
                for seg in coords
            ]
            segments = [seg for seg in segments if len(seg) >= 2]
            if len(segments) == 1:
                poly = segments[0]
            elif segments:
                poly = segments

        if not poly:
            continue
        if len(packed_routes[line]) >= 12:
            continue
        packed_routes[line].append({"h": headsign, "s": [], "p": poly})

    return {
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "OpenStreetMap (Geofabrik Postpass)",
        "stopCount": 0,
        "routeCount": len(packed_routes),
        "stops": [],
        "routes": dict(sorted(packed_routes.items())),
    }


def fetch_routes_via_postpass(timeout: int = 35) -> dict:
    sql = (
        "SELECT osm_id, "
        "tags->>'ref' AS ref, "
        "COALESCE(tags->>'to', tags->>'name', '') AS dest, "
        "tags->>'name' AS name, "
        "ST_AsGeoJSON(ST_Simplify(geom, 0.0002), 5) AS geojson "
        "FROM postpass_line "
        "WHERE osm_type = 'R' "
        "AND tags @> '{\"route\":\"bus\"}'::jsonb "
        "AND tags ? 'ref' "
        f"AND geom && ST_MakeEnvelope({MIN_LON}, {MIN_LAT}, {MAX_LON}, {MAX_LAT}, 4326)"
    )
    encoded = urllib.parse.urlencode({"options[geojson]": "false", "data": sql}).encode("utf-8")
    print(f"Henter NT-busruter fra Geofabrik Postpass ({POSTPASS_URL}) ...", flush=True)
    req = urllib.request.Request(
        POSTPASS_URL,
        data=encoded,
        headers={
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return parse_postpass_routes_json(data)


def fetch_via_postpass(timeout: int = 30) -> tuple[list[dict], dict | None, str]:
    sql = (
        "SELECT osm_id, "
        "COALESCE(tags->>'name', tags->>'official_name', tags->>'alt_name', tags->>'description', 'Busstoppested') AS name, "
        "COALESCE(tags->>'route_ref', tags->>'bus_lines', '') AS route_ref, "
        "ST_Y(geom) AS lat, ST_X(geom) AS lon "
        "FROM postpass_point "
        f"WHERE geom && ST_MakeEnvelope({MIN_LON}, {MIN_LAT}, {MAX_LON}, {MAX_LAT}, 4326) "
        "AND (tags @> '{\"highway\":\"bus_stop\"}'::jsonb "
        "OR tags @> '{\"public_transport\":\"platform\",\"bus\":\"yes\"}'::jsonb) "
        "AND NOT (tags ? 'disused:highway' OR tags ? 'abandoned:highway')"
    )
    encoded = urllib.parse.urlencode({"options[geojson]": "false", "data": sql}).encode("utf-8")
    print(f"Henter NT-stoppesteder fra Geofabrik Postpass ({POSTPASS_URL}) ...", flush=True)
    req = urllib.request.Request(
        POSTPASS_URL,
        data=encoded,
        headers={
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    stops = parse_postpass_json(data)
    if not stops:
        raise RuntimeError("Postpass returnerede 0 stoppesteder")

    routes_payload: dict | None = None
    try:
        routes_payload = fetch_routes_via_postpass(timeout=35)
    except Exception as err:
        print(f"Advarsel: kunne ikke hente busruter fra Postpass: {err}", file=sys.stderr, flush=True)

    return stops, routes_payload, "OpenStreetMap (Geofabrik Postpass)"


def fetch_via_overpass(timeout: int = 20) -> tuple[list[dict], dict | None, str]:
    bbox = f"{MIN_LAT},{MIN_LON},{MAX_LAT},{MAX_LON}"
    query = (
        f"[out:json][timeout:15];("
        f'node["highway"="bus_stop"]({bbox});'
        f'node["public_transport"="platform"]["bus"="yes"]({bbox});'
        f");out body;"
    )
    encoded = urllib.parse.urlencode({"data": query}).encode("utf-8")

    last_err = None
    for endpoint in OVERPASS_ENDPOINTS:
        try:
            print(f"Forsøger Overpass fallback: {endpoint} ...", flush=True)
            req = urllib.request.Request(
                endpoint,
                data=encoded,
                headers={
                    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                    "User-Agent": USER_AGENT,
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            stops: list[dict] = []
            for el in data.get("elements") or []:
                lat, lon = el.get("lat"), el.get("lon")
                if lat is None or lon is None or not is_in_nt_bounds(lat, lon):
                    continue
                tags = el.get("tags") or {}
                stops.append(
                    {
                        "id": f"osm-{el.get('id')}",
                        "lat": float(lat),
                        "lon": float(lon),
                        "name": clean_name(tags.get("name") or tags.get("description")),
                        "routes": clean_routes(tags.get("route_ref") or tags.get("bus_lines")),
                    }
                )
            if stops:
                return stops, None, f"OpenStreetMap ({urllib.parse.urlparse(endpoint).netloc})"
        except Exception as err:
            last_err = err
            print(f"Overpass-fejl fra {endpoint}: {err}", file=sys.stderr, flush=True)

    raise RuntimeError(f"Alle Overpass-servere fejlede: {last_err}")


def fetch_nt_data() -> tuple[list[dict], dict | None, str]:
    errors: list[str] = []
    for label, fn in (
        ("Rejseplanen GTFS", fetch_via_rejseplanen_gtfs),
        ("Geofabrik Postpass", fetch_via_postpass),
        ("Overpass", fetch_via_overpass),
    ):
        try:
            return fn()
        except Exception as err:
            errors.append(f"{label}: {err}")
            print(f"{label} fejlede: {err}", file=sys.stderr, flush=True)
    raise RuntimeError("Kunne ikke hente NT-data fra nogen kilde: " + " | ".join(errors))


def main() -> int:
    parser = argparse.ArgumentParser(description="Byg nt-stops.json og nt-routes.json for hele NT-området")
    parser.add_argument("--output", required=True, help="Sti til output nt-stops.json")
    parser.add_argument("--routes-output", help="Valgfri sti til output nt-routes.json")
    parser.add_argument("--from-gtfs-zip", help="Valgfri lokal GTFS.zip (til test)")
    parser.add_argument("--from-gtfs-csv", help="Valgfri lokal stops.txt-fil (til test)")
    args = parser.parse_args()

    routes_payload: dict | None = None
    if args.from_gtfs_zip:
        with zipfile.ZipFile(args.from_gtfs_zip, "r") as zf:
            raw_stops, routes_payload = extract_gtfs_stops_and_routes(zf)
        source = "Rejseplanen GTFS (lokal test)"
    elif args.from_gtfs_csv:
        raw_stops = parse_gtfs_stops_text(Path(args.from_gtfs_csv).read_text(encoding="utf-8-sig"))
        source = "Rejseplanen GTFS (lokal test)"
    else:
        raw_stops, routes_payload, source = fetch_nt_data()

    compact_stops = deduplicate_stops(raw_stops)
    if len(compact_stops) < 1 and not (args.from_gtfs_csv or args.from_gtfs_zip):
        raise RuntimeError("Fandt 0 stoppesteder — afbryder")

    payload = {
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": source,
        "bounds": [[MIN_LAT, MIN_LON], [MAX_LAT, MAX_LON]],
        "count": len(compact_stops),
        "stops": compact_stops,
    }

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    size_kb = out_path.stat().st_size / 1024.0
    print(f"Skrev {len(compact_stops)} NT-stoppesteder til {out_path} ({size_kb:.1f} KB) [{source}]")

    if args.routes_output and routes_payload:
        routes_path = Path(args.routes_output)
        routes_path.parent.mkdir(parents=True, exist_ok=True)
        routes_path.write_text(
            json.dumps(routes_payload, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        r_kb = routes_path.stat().st_size / 1024.0
        print(
            f"Skrev {routes_payload.get('routeCount', 0)} NT-buslinjer til {routes_path} "
            f"({r_kb:.1f} KB) [{routes_payload.get('source', source)}]"
        )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
