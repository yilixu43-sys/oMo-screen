"""Python 3.8+ single-vehicle UDP v1 receiver. No ROS dependencies."""
import argparse
import json
import math
import socket
import time
from collections import Counter, deque
from pathlib import Path

KINDS = {"pose", "status", "origin", "gnss", "global", "local"}


def vector(values, size):
    return isinstance(values, list) and len(values) == size and all(
        type(v) in (float, int) and math.isfinite(v) for v in values)


def receiver_config():
    config = Path(__file__).with_name("receiver_config.json")
    return json.loads(config.read_text(encoding="utf-8"))


class Receiver:
    def __init__(self, vehicle=None, timeout=6.0, stale=0.5, assembly=3.0):
        if vehicle is None:
            vehicle = receiver_config()["vehicle"]
        self.vehicle = vehicle
        self.timeout, self.stale, self.assembly = timeout, stale, assembly
        self.retired = deque(maxlen=32)
        self.session = None
        self.stats = Counter()
        self.reset()

    def reset(self):
        self.high = self.first = self.unique = 0
        self.seen = set()
        self.last_rx = None
        self.map_key = None
        self.latest = {}
        self.floor = 0
        self.reset_map()

    def reset_map(self):
        self.data = {}
        self.pending = {}
        self.versions = {}
        self.until = {}

    def expire(self, now):
        if self.last_rx is not None and now - self.last_rx > self.timeout:
            self.reset_map()
            self.last_rx = None
            self.floor = self.high
        for key, deadline in list(self.until.items()):
            if now >= deadline:
                self.data.pop(key, None)
                del self.until[key]
        for key, group in list(self.pending.items()):
            if now >= group["deadline"]:
                del self.pending[key]
                self.stats["expired"] += 1

    @property
    def missing(self):
        return max(0, self.high - self.first + 1 - self.unique)

    def accept(self, msg, now):
        self.expire(now)
        if not isinstance(msg, dict) or msg.get("vehicle") != self.vehicle or msg.get("v") != 1:
            return False
        kind, seq, session = msg["type"], msg["seq"], msg["session"]
        if (kind not in KINDS or type(seq) is not int or seq < 1 or
                not isinstance(session, str) or not session or session in self.retired or
                type(msg["valid"]) is not bool or type(msg["origin_id"]) is not int):
            return False
        if session != self.session:
            if self.session is not None:
                self.retired.append(self.session)
            self.session = session
            self.reset()
        if seq <= self.floor:
            return False
        if seq in self.seen:
            self.stats["duplicate"] += 1
            return False
        if seq < self.high:
            self.stats["reordered"] += 1
            if seq <= self.high - 4096:
                return False
        self.first = min(self.first or seq, seq)
        self.high = max(seq, self.high)
        self.unique += 1
        self.seen.add(seq)
        if len(self.seen) > 8192:
            self.seen = {n for n in self.seen if n > self.high - 4096}
        key = (msg["origin_id"], msg["map_version"])
        if key != self.map_key:
            if self.map_key and key[0] <= self.map_key[0]:
                return False
            self.reset_map()
            self.map_key = key
        self.last_rx = now
        self.stats["datagrams"] += 1
        if kind in ("global", "local"):
            return self.path(msg, now)
        if seq <= self.latest.get(kind, 0):
            return False
        if msg["valid"]:
            if kind in ("origin", "gnss") and not vector(msg["lla"], 3):
                return False
            if kind == "pose" and (msg["frame"] != "map" or not vector(msg["xyz"], 3)
                                   or not vector(msg["xyzw"], 4) or not math.isfinite(msg["yaw_rad"])):
                return False
        self.latest[kind] = seq
        self.data[kind] = msg
        if kind in ("pose", "gnss"):
            self.until[kind] = now + self.stale
        if kind == "origin" and not msg["valid"]:
            self.pending.clear()
            for name in ("global", "local", "pose"):
                self.data.pop(name, None)
        return True

    def path(self, msg, now):
        kind, version = msg["type"], msg["version"]
        if msg["path_id"] != kind or msg["frame"] != "map" or type(version) is not int:
            return False
        old = self.versions.get(kind, -1)
        if version < old:
            return False
        if version > old:
            self.data.pop(kind, None)
            self.pending.pop(kind, None)
            self.versions[kind] = version
        if not msg["valid"]:
            self.data.pop(kind, None)
            self.pending.pop(kind, None)
            return True
        part, total, points = msg["part"], msg["parts"], msg["points_mm"]
        if (type(part) is not int or type(total) is not int or not 0 <= part < total <= 1500
                or not 1 <= len(points) <= 16 or (part + 1 < total and len(points) != 16)
                or not all(vector(p, 3) and all(type(v) is int and abs(v) <= 2000000000
                                               for v in p) for p in points)):
            return False
        group = self.pending.setdefault(kind, {"deadline": now + self.assembly,
                                               "total": total, "pieces": {}})
        if group["total"] != total:
            return False
        group["pieces"][part] = points
        if len(group["pieces"]) != total:
            return False
        self.data[kind] = [p for index in range(total) for p in group["pieces"][index]]
        self.until[kind] = now + (self.timeout if kind == "global" else self.stale)
        del self.pending[kind]
        return True


def main():
    defaults = receiver_config()
    parser = argparse.ArgumentParser()
    parser.add_argument("--bind", default=defaults["bind"])
    parser.add_argument("--port", default=defaults["port"], type=int)
    parser.add_argument("--vehicle", default=defaults["vehicle"], help="Override receiver_config.json vehicle")
    parser.add_argument("--source")
    parser.add_argument("--raw", action="store_true")
    parser.add_argument("--timeout", type=float, default=6.0)
    parser.add_argument("--stale", type=float, default=0.5)
    parser.add_argument("--assembly", type=float, default=3.0)
    args = parser.parse_args()
    state = Receiver(args.vehicle, args.timeout, args.stale, args.assembly)
    rates = Counter()
    previous = 0
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.bind((args.bind, args.port))
        sock.settimeout(0.1)
        start = time.monotonic()
        while True:
            try:
                wire, peer = sock.recvfrom(1201)
                if len(wire) <= 1200 and (not args.source or args.source == peer[0]):
                    msg = json.loads(wire.decode("utf8"))
                    if args.raw:
                        print(wire.decode("utf8"), flush=True)
                    if state.accept(msg, time.monotonic()):
                        rates[msg["type"]] += 1
            except socket.timeout:
                pass
            except (ValueError, KeyError, TypeError, OverflowError, RecursionError):
                state.stats["malformed"] += 1
            now = time.monotonic()
            state.expire(now)
            if now - start >= 1:
                hz = {k: round(n / (now - start), 1) for k, n in rates.items()}
                packets = state.stats["datagrams"]
                hz["datagrams"] = round((packets - previous) / (now - start), 1)
                previous = packets
                print("session", state.session, "seq", state.high, "missing", state.missing,
                      "stats", dict(state.stats), "Hz", hz, "online", state.last_rx is not None,
                      "pose", state.data.get("pose", {}).get("valid", False),
                      "global_points", len(state.data.get("global", [])), flush=True)
                rates.clear()
                start = now


if __name__ == "__main__":
    main()
