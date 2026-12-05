"""Seed a local VictoriaLogs with synthetic logs, for plugin catalog screenshots.

Usage: python3 scripts/seed_demo_logs.py [http://localhost:9428]
"""

import json
import random
import sys
import time
import urllib.request

URL = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:9428") + "/insert/jsonline"
HOURS = 6
random.seed(42)

SERVICES = {
    "api-gateway": 40,
    "checkout": 18,
    "payments": 12,
    "auth": 15,
    "notifications": 8,
    "search": 22,
}
NAMESPACES = {"api-gateway": "edge", "auth": "edge", "search": "catalog"}
PATHS = ["/api/v1/orders", "/api/v1/cart", "/api/v1/users/me", "/api/v1/search", "/api/v1/login", "/healthz"]
METHODS = ["GET", "GET", "GET", "POST", "PUT", "DELETE"]
REGIONS = ["eu-west-1", "us-east-1", "ap-south-1"]
ERRORS = [
    "upstream connect error: connection refused",
    "context deadline exceeded",
    "card declined by issuer",
    "token expired",
    "redis: pool timeout",
]


def level_for(t: float, start: float) -> str:
    # An incident in the middle of the window makes the volume chart interesting
    incident = start + HOURS * 3600 * 0.55 < t < start + HOURS * 3600 * 0.62
    r = random.random()
    if r < (0.12 if incident else 0.02):
        return "error"
    if r < (0.25 if incident else 0.08):
        return "warn"
    if r < 0.15:
        return "debug"
    return "info"


def entry(service: str, t: float, start: float) -> dict:
    level = level_for(t, start)
    method, path = random.choice(METHODS), random.choice(PATHS)
    status = random.choice([500, 502, 503]) if level == "error" else random.choice([200, 200, 201, 204, 404])
    duration = round(random.lognormvariate(3.5, 0.8) * (4 if level != "info" else 1), 1)
    if level == "error":
        msg = f"{method} {path} failed: {random.choice(ERRORS)}"
    else:
        msg = f"{method} {path} {status} in {duration}ms"
    return {
        "_time": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + f".{int(t % 1 * 1e9):09d}Z",
        "_msg": msg,
        "service_name": service,
        "namespace": NAMESPACES.get(service, "shop"),
        "cluster": "prod-eu",
        "region": random.choice(REGIONS),
        "level": level,
        "method": method,
        "path": path,
        "status": status,
        "duration_ms": duration,
        "user_id": f"u{random.randint(1000, 1400)}",
        "pod": f"{service}-{random.choice(['7f9c', '5d2a', '9b1e'])}",
    }


def main() -> None:
    now = time.time()
    start = now - HOURS * 3600
    lines = []
    for service, per_min in SERVICES.items():
        t = start
        while t < now:
            t += random.expovariate(per_min / 60)
            lines.append(json.dumps(entry(service, t, start)))
    for i in range(0, len(lines), 1000):
        req = urllib.request.Request(
            URL + "?_stream_fields=service_name,namespace,cluster&_time_field=_time&_msg_field=_msg",
            data=("\n".join(lines[i : i + 1000]) + "\n").encode(),
            method="POST",
            # The default form content type makes VictoriaLogs read the body as form values
            headers={"Content-Type": "application/stream+json"},
        )
        urllib.request.urlopen(req).read()
    print(f"sent {len(lines)} logs to {URL}")


if __name__ == "__main__":
    main()
