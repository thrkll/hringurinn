"""OpenStreetMap from a local extract (.osm.pbf, e.g. Geofabrik's daily country extract), read
with a small pure-Python PBF decoder (NumPy for the packed arrays; no compiled OSM library).
The extract is downloaded once into the cache. Gives the same element shape as an Overpass
`out geom` answer, so callers can use either source:

    {"type": "way", "id": 1, "tags": {...}, "geometry": [{"lat": ..., "lon": ...}, ...]}
    {"type": "relation", "id": 2, "tags": {...}, "members": [{"role": "outer", "geometry": [...]}]}

Relation members are joined into closed rings (one member per ring). The public Overpass servers
limit requests per client, which makes a region of a few thousand km² slow to fetch; the extract
has the whole country in one download.

PBF format: https://wiki.openstreetmap.org/wiki/PBF_Format
"""

from __future__ import annotations

import datetime
import struct
import urllib.request
import zlib
from collections.abc import Callable, Iterator
from pathlib import Path

import numpy as np

Tags = dict[str, str]


def extract(url: str, cache_dir: Path) -> Path:
    """The extract at `url`, downloaded into `cache_dir/osm/` if not there yet."""
    path = cache_dir / "osm" / url.rsplit("/", 1)[-1]
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        print(f"  downloading {url} ...")
        req = urllib.request.Request(url, headers={"User-Agent": "hringurinn-terrain-pipeline"})
        tmp = path.with_suffix(".part")
        with urllib.request.urlopen(req, timeout=600) as res, open(tmp, "wb") as f:
            while chunk := res.read(1 << 20):
                f.write(chunk)
        tmp.replace(path)
    return path


# --- Protobuf decoding ---------------------------------------------------------------------------


def _varint(buf: bytes, i: int) -> tuple[int, int]:
    shift = result = 0
    while True:
        b = buf[i]
        i += 1
        result |= (b & 0x7F) << shift
        if b < 0x80:
            return result, i
        shift += 7


def _fields(buf: bytes) -> Iterator[tuple[int, int | bytes]]:
    """(field number, value) for each field: ints for varints, bytes for length-delimited."""
    i, n = 0, len(buf)
    while i < n:
        key, i = _varint(buf, i)
        field, wt = key >> 3, key & 7
        if wt == 0:
            v, i = _varint(buf, i)
            yield field, v
        elif wt == 2:
            ln, i = _varint(buf, i)
            yield field, buf[i : i + ln]
            i += ln
        elif wt == 1:
            yield field, struct.unpack_from("<q", buf, i)[0]
            i += 8
        elif wt == 5:
            yield field, struct.unpack_from("<i", buf, i)[0]
            i += 4
        else:
            raise ValueError(f"Unsupported wire type {wt}")


def _packed(buf: bytes) -> np.ndarray:
    """Packed varints as uint64."""
    if not buf:
        return np.zeros(0, np.uint64)
    a = np.frombuffer(buf, np.uint8)
    ends = np.flatnonzero(a < 0x80)
    starts = np.concatenate([[0], ends[:-1] + 1])
    pos = np.arange(len(a)) - np.repeat(starts, ends - starts + 1)
    parts = (a & 0x7F).astype(np.uint64) << (7 * pos).astype(np.uint64)
    return np.add.reduceat(parts, starts)  # the 7-bit groups do not overlap: sum = or


def _zigzag(u: np.ndarray) -> np.ndarray:
    return (u >> np.uint64(1)).astype(np.int64) ^ -(u & np.uint64(1)).astype(np.int64)


def _blocks(path: Path) -> Iterator[tuple[str, bytes]]:
    """(type, decompressed data) of each blob in the file."""
    with open(path, "rb") as f:
        while head := f.read(4):
            header = f.read(struct.unpack(">I", head)[0])
            kind, size = "", 0
            for k, v in _fields(header):
                if k == 1:
                    kind = bytes(v).decode()
                elif k == 3:
                    size = int(v)
            blob = f.read(size)
            raw = b""
            for k, v in _fields(blob):
                if k == 1:
                    raw = bytes(v)
                elif k == 3:
                    raw = zlib.decompress(v)
                elif k in (4, 5, 6, 7):
                    raise ValueError("Unsupported PBF compression (only zlib and raw)")
            yield kind, raw


def timestamp(path: Path) -> str:
    """Date (YYYY-MM-DD) of the extract's data (its replication timestamp, else the file date)."""
    for kind, raw in _blocks(path):
        if kind == "OSMHeader":
            for k, v in _fields(raw):
                if k == 32 and v:
                    return datetime.datetime.fromtimestamp(int(v), datetime.UTC).date().isoformat()
        break
    return datetime.date.fromtimestamp(path.stat().st_mtime).isoformat()


class _Block:
    """One PrimitiveBlock: its string table and groups (raw), decoded on demand."""

    def __init__(self, raw: bytes):
        self.strings: list[str] = []
        self.groups: list[bytes] = []
        self.gran, self.lat_off, self.lon_off = 100, 0, 0
        for k, v in _fields(raw):
            if k == 1:
                self.strings = [bytes(s).decode("utf-8", "replace") for f, s in _fields(v) if f == 1]
            elif k == 2:
                self.groups.append(v)
            elif k == 17:
                self.gran = int(v)
            elif k == 19:
                self.lat_off = int(v)
            elif k == 20:
                self.lon_off = int(v)

    def tags(self, keys: bytes, vals: bytes) -> Tags:
        s = self.strings
        return {s[k]: s[v] for k, v in zip(_packed(keys).tolist(), _packed(vals).tolist())}


def _elements(path: Path, group_field: int) -> Iterator[tuple[_Block, bytes]]:
    """Every element message of one kind (2 dense nodes, 3 ways, 4 relations) with its block."""
    for kind, raw in _blocks(path):
        if kind != "OSMData":
            continue
        block = _Block(raw)
        for g in block.groups:
            for k, v in _fields(g):
                if k == group_field:
                    yield block, v


# --- Queries -------------------------------------------------------------------------------------


def _ways(path: Path, wanted: Callable[[Tags], bool], members: set[int]) -> tuple[dict[int, tuple[Tags, np.ndarray]], dict[int, np.ndarray]]:
    """Ways whose tags pass `wanted` (id → tags, node refs), and untagged-or-not member ways by id."""
    tagged: dict[int, tuple[Tags, np.ndarray]] = {}
    other: dict[int, np.ndarray] = {}
    for block, msg in _elements(path, 3):
        wid, keys, vals, refs = 0, b"", b"", b""
        for k, v in _fields(msg):
            if k == 1:
                wid = int(v)
            elif k == 2:
                keys = v
            elif k == 3:
                vals = v
            elif k == 8:
                refs = v
        tags = block.tags(keys, vals) if keys else {}
        take = bool(tags) and wanted(tags)
        if take or wid in members:
            ids = np.cumsum(_zigzag(_packed(refs)))
            if take:
                tagged[wid] = (tags, ids)
            if wid in members:
                other[wid] = ids
    return tagged, other


def _nodes(path: Path, needed: np.ndarray, wanted: Callable[[Tags], bool] | None = None,
           tagged: list[dict] | None = None) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Sorted ids of the `needed` nodes found, with their lon and lat. With `wanted`, nodes whose
    tags pass it are appended to `tagged` as {"type": "node", "id", "lat", "lon", "tags"}."""
    needed = np.unique(needed)
    ids_out, lon_out, lat_out = [], [], []
    for block, msg in _elements(path, 2):
        ids = lats = lons = None
        kv = b""
        for k, v in _fields(msg):
            if k == 1:
                ids = np.cumsum(_zigzag(_packed(v)))
            elif k == 8:
                lats = np.cumsum(_zigzag(_packed(v)))
            elif k == 9:
                lons = np.cumsum(_zigzag(_packed(v)))
            elif k == 10:
                kv = v
        if ids is None or not len(ids):
            continue
        if wanted is not None and tagged is not None and kv:
            # keys_vals: per node, key and value string indices, ended by 0.
            vals = _packed(kv)
            ends = np.flatnonzero(vals == 0)
            starts = np.concatenate([[0], ends[:-1] + 1])
            for node in np.flatnonzero(ends > starts):
                pairs = vals[starts[node] : ends[node]].tolist()
                tags = {block.strings[pairs[i]]: block.strings[pairs[i + 1]] for i in range(0, len(pairs) - 1, 2)}
                if wanted(tags):
                    tagged.append({"type": "node", "id": int(ids[node]), "tags": tags,
                                   "lat": 1e-9 * (block.lat_off + block.gran * int(lats[node])),
                                   "lon": 1e-9 * (block.lon_off + block.gran * int(lons[node]))})
        if not len(needed):  # only tagged nodes wanted (no ways matched)
            continue
        k = np.searchsorted(needed, ids)
        hit = (k < len(needed)) & (needed[np.minimum(k, len(needed) - 1)] == ids)
        if hit.any():
            ids_out.append(ids[hit])
            lat_out.append(1e-9 * (block.lat_off + block.gran * lats[hit]))
            lon_out.append(1e-9 * (block.lon_off + block.gran * lons[hit]))
    if not ids_out:
        return np.zeros(0, np.int64), np.zeros(0), np.zeros(0)
    ids = np.concatenate(ids_out)
    order = np.argsort(ids)
    return ids[order], np.concatenate(lon_out)[order], np.concatenate(lat_out)[order]


def _rings(parts: list[np.ndarray]) -> list[np.ndarray]:
    """Join member ways (node id arrays) into closed rings; open leftovers are dropped."""
    rings, open_ = [], [p for p in parts if len(p) >= 2]
    while open_:
        cur = open_.pop()
        while cur[0] != cur[-1]:
            for i, p in enumerate(open_):
                if p[0] == cur[-1]:
                    cur = np.concatenate([cur, p[1:]])
                elif p[-1] == cur[-1]:
                    cur = np.concatenate([cur, p[::-1][1:]])
                else:
                    continue
                open_.pop(i)
                break
            else:
                break
        if cur[0] == cur[-1] and len(cur) >= 4:
            rings.append(cur)
    return rings


def query(path: Path, way_filter: Callable[[Tags], bool], bbox: tuple[float, float, float, float],
          relation_filter: Callable[[Tags], bool] | None = None) -> list[dict]:
    """Ways passing `way_filter` and (optionally) multipolygon relations passing
    `relation_filter` with at least one node inside `bbox` (west, south, east, north), in the
    Overpass `out geom` shape (see the module doc)."""
    relations: list[tuple[int, Tags, list[int]]] = []
    if relation_filter:
        for block, msg in _elements(path, 4):
            rid, keys, vals, roles, mem, types = 0, b"", b"", b"", b"", b""
            for k, v in _fields(msg):
                if k == 1:
                    rid = int(v)
                elif k == 2:
                    keys = v
                elif k == 3:
                    vals = v
                elif k == 8:
                    roles = v
                elif k == 9:
                    mem = v
                elif k == 10:
                    types = v
            if not keys:
                continue
            tags = block.tags(keys, vals)
            if tags.get("type") != "multipolygon" or not relation_filter(tags):
                continue
            ids = np.cumsum(_zigzag(_packed(mem)))
            t = _packed(types)
            r = _packed(roles)
            outer = [int(i) for i, ty, ro in zip(ids, t, r) if ty == 1 and block.strings[int(ro)] in ("outer", "")]
            relations.append((rid, tags, outer))
    members = {w for _, _, ws in relations for w in ws}
    tagged, member_ways = _ways(path, way_filter, members)
    needed = [refs for _, refs in tagged.values()] + list(member_ways.values())
    nid, nlon, nlat = _nodes(path, np.concatenate(needed) if needed else np.zeros(0, np.int64))
    w, s, e, n = bbox

    def geometry(refs: np.ndarray) -> list[dict] | None:
        k = np.searchsorted(nid, refs)
        k = np.minimum(k, len(nid) - 1)
        if not len(nid) or not np.all(nid[k] == refs):
            return None  # a node outside the extract
        lon, lat = nlon[k], nlat[k]
        if not np.any((lon >= w) & (lon <= e) & (lat >= s) & (lat <= n)):
            return None
        return [{"lat": float(a), "lon": float(b)} for a, b in zip(lat, lon)]

    out: list[dict] = []
    for wid, (tags, refs) in tagged.items():
        g = geometry(refs)
        if g and len(g) >= 2:
            out.append({"type": "way", "id": wid, "tags": tags, "geometry": g})
    for rid, tags, ways in relations:
        mem = []
        for ring in _rings([member_ways[x] for x in ways if x in member_ways]):
            g = geometry(ring)
            if g:
                mem.append({"type": "way", "role": "outer", "geometry": g})
        if mem:
            out.append({"type": "relation", "id": rid, "tags": tags, "members": mem})
    return out


def points(path: Path, wanted: Callable[[Tags], bool], bbox: tuple[float, float, float, float]) -> list[dict]:
    """Nodes, ways and multipolygon relations whose tags pass `wanted`, as points inside `bbox`
    in the Overpass `out center` shape: nodes with lat/lon, ways and relations with a "center"
    (the middle of their bounding box)."""
    relations: list[tuple[int, Tags, list[int]]] = []
    for block, msg in _elements(path, 4):
        rid, keys, vals, mem, types = 0, b"", b"", b"", b""
        for k, v in _fields(msg):
            if k == 1:
                rid = int(v)
            elif k == 2:
                keys = v
            elif k == 3:
                vals = v
            elif k == 9:
                mem = v
            elif k == 10:
                types = v
        if not keys:
            continue
        tags = block.tags(keys, vals)
        if tags.get("type") == "multipolygon" and wanted(tags):
            ids = np.cumsum(_zigzag(_packed(mem)))
            relations.append((rid, tags, [int(i) for i, t in zip(ids, _packed(types)) if t == 1]))
    members = {w for _, _, ws in relations for w in ws}
    ways, member_ways = _ways(path, wanted, members)
    tagged: list[dict] = []
    needed = [refs for _, refs in ways.values()] + list(member_ways.values())
    nid, nlon, nlat = _nodes(path, np.concatenate(needed) if needed else np.zeros(0, np.int64), wanted, tagged)
    w, s_, e, n = bbox

    def centre(refs: np.ndarray) -> dict | None:
        if not len(nid) or not len(refs):
            return None
        k = np.minimum(np.searchsorted(nid, refs), len(nid) - 1)
        ok = nid[k] == refs
        if not ok.any():
            return None
        lon, lat = nlon[k[ok]], nlat[k[ok]]
        return {"lon": float(lon.min() + lon.max()) / 2, "lat": float(lat.min() + lat.max()) / 2}

    out = [t for t in tagged if w <= t["lon"] <= e and s_ <= t["lat"] <= n]
    for wid, (tags, refs) in ways.items():
        c = centre(refs)
        if c and w <= c["lon"] <= e and s_ <= c["lat"] <= n:
            out.append({"type": "way", "id": wid, "tags": tags, "center": c})
    for rid, tags, ws in relations:
        refs = [member_ways[x] for x in ws if x in member_ways]
        c = centre(np.concatenate(refs)) if refs else None
        if c and w <= c["lon"] <= e and s_ <= c["lat"] <= n:
            out.append({"type": "relation", "id": rid, "tags": tags, "center": c})
    return out
