"""Collect two on-demand snapshots. Example: python scripts/power_probe.py https://fiio-host.local"""
import argparse
import base64
import getpass
import http.client
import json
import time
from urllib.parse import urlsplit


def cpu_details(first, last, ms):
    result = {}
    total = last.get("systemTicks", 0) - first.get("systemTicks", 0)
    if total > 0 and "idleTicks" in first and "idleTicks" in last:
        result["systemIdlePercent"] = round(100 * (last["idleTicks"] - first["idleTicks"]) / total, 2)
    before = {t["tid"]: t for t in first.get("threads") or []}
    threads = []
    for t in last.get("threads") or []:
        prev = before.get(t["tid"])
        if not prev or prev["name"] != t["name"]:
            continue
        row = {"name": t["name"], "tid": t["tid"]}
        hz = last.get("ticksHz", 0)
        if hz > 0:
            ticks = t["user"] + t["sys"] - prev["user"] - prev["sys"]
            row["cpuPercent"] = round(ticks * 100000 / (ms * hz), 3)
        if "runNs" in t and "runNs" in prev:
            row["schedulerPercent"] = round((t["runNs"] - prev["runNs"]) / (ms * 10000), 3)
        threads.append(row)
    result["persistentThreads"] = threads
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("--seconds", type=int, default=120)
    args = parser.parse_args()
    url = urlsplit(args.url)
    if (url.scheme not in ("http", "https") or not url.hostname or url.username
            or url.path not in ("", "/") or url.query or url.fragment or args.seconds < 1):
        parser.error("Use a base URL without credentials and a positive interval")
    connection = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    headers = {"Connection": "close"}

    def snapshot():
        while True:
            client = connection(url.hostname, url.port, timeout=10)
            try:
                client.request("GET", "/api/debug/power", headers=headers)
                response = client.getresponse()
                if response.status == 401 and "Authorization" not in headers:
                    if url.scheme != "https":
                        raise SystemExit("Use trusted HTTPS to send the PIN")
                    token = ("pin:" + getpass.getpass("Disc PIN: ")).encode()
                    headers["Authorization"] = "Basic " + base64.b64encode(token).decode()
                    continue
                if response.status != 200:
                    raise SystemExit(f"HTTP {response.status}")
                return json.loads(response.read(12288))
            finally:
                client.close()

    first = snapshot()
    time.sleep(args.seconds)
    last = snapshot()
    ms = last["monotonicMs"] - first["monotonicMs"]
    if ms <= 0 or last["hostCpuUs"] < first["hostCpuUs"] or last["loopIterations"] < first["loopIterations"]:
        raise SystemExit("Player or Host restarted during measurement")
    print(json.dumps({
        "first": first, "last": last,
        **cpu_details(first, last, ms),
        "hostCpuPercentOfOneCore": round((last["hostCpuUs"] - first["hostCpuUs"]) / (10 * ms), 3),
        "uiLoopsPerSecond": round((last["loopIterations"] - first["loopIterations"]) * 1000 / ms, 3),
    }, indent=2))


if __name__ == "__main__":
    main()
