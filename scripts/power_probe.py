"""Collect two on-demand snapshots. Example: python scripts/power_probe.py https://fiio-host.local"""
import argparse
import base64
import getpass
import http.client
import json
import time
from urllib.parse import urlsplit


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
                return json.loads(response.read(4096))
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
        "hostCpuPercentOfOneCore": round((last["hostCpuUs"] - first["hostCpuUs"]) / (10 * ms), 3),
        "uiLoopsPerSecond": round((last["loopIterations"] - first["loopIterations"]) * 1000 / ms, 3),
    }, indent=2))


if __name__ == "__main__":
    main()
