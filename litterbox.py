"""Gaggomat: liest das UBPet-Katzenklo (C41) über die UPET-Cloud. Sendet keine Befehle ans Gerät.

server.py übernimmt Besuche und Reinigungen regelmässig nach history.db und zeigt sie auf der Seite /gaggomat.

Beispiele:
    python litterbox.py status              # alle Antworten ausgeben
    python litterbox.py raw                 # alle Antworten nach litterbox-raw.json schreiben
    python litterbox.py sync                # einmal nach history.db übernehmen

Zugangsdaten gehören in litterbox.json (nicht committen). Am besten ein eigenes UPET-Konto verwenden,
für das das Klo in der App freigegeben ist: die Cloud erlaubt evtl. nur eine Anmeldung pro Konto.

Das API ist inoffiziell. Endpunkte und Signatur laut https://github.com/CrazzyBerg/upet-hass (C31).
"""

import argparse
import hashlib
import json
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from datetime import datetime
from pathlib import Path

import history
import petkit

CONFIG_FILE = Path(__file__).with_name("litterbox.json")
RAW_FILE = Path(__file__).with_name("litterbox-raw.json")

# messageType der Ereignisliste
VISITS, DEVICE_EVENTS = 0, 1
CLEANED = 31  # eventType, kommt jeweils kurz nach einem Besuch (aus den Daten abgeleitet, nicht dokumentiert)
MIN_WEIGHT = 2.5  # kg; alle Katzen wiegen über 3 kg, darunter standen nur Pfoten drauf. Bleibt in der DB, zählt aber nicht als Besuch
PAGE_SIZE = 30  # mehr liefert die Cloud nicht auf einmal
MAX_PAGES = 200
SYNC_OVERLAP = 3 * 86400  # so weit zurück nachlesen: Besuche lassen sich in der App nachträglich zuordnen


class UpetError(RuntimeError):
    pass


class UpetClient:
    def __init__(self, config: dict):
        self.config = config
        self.token = None

    def _request(self, method: str, path: str, payload: dict | None = None):
        cfg = self.config
        name = path.split("?")[0]
        timestamp, nonce = str(int(time.time())), secrets.token_hex(5)
        digest = hashlib.md5((timestamp + cfg["app_key"] + nonce + cfg["device_id"]).encode()).hexdigest()
        headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Accept": "application/json",
            "X-UBT-Language": "en",
            "X-UBT-AppId": cfg["app_id"],
            "X-UBT-DeviceId": cfg["device_id"],
            "X-UBT-Sign": f"{digest} {timestamp} {nonce} v2",
        }
        if self.token:
            headers |= {"Authorization": self.token, "Product": cfg["product"]}
        body = None if payload is None else json.dumps(payload).encode()
        request = urllib.request.Request(cfg["base_url"] + path, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                text = response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", "replace")[:300]
            raise UpetError(f"{name}: HTTP {err.code} {detail}") from err
        except OSError as err:
            raise UpetError(f"{name}: {err}") from err
        try:
            data = json.loads(text)
        except json.JSONDecodeError as err:
            raise UpetError(f"{name}: keine JSON-Antwort") from err
        if isinstance(data, dict) and data.get("code") not in (None, 0):
            raise UpetError(f"{name}: {data.get('code')} {data.get('message') or data.get('msg')}")
        return data.get("data", data) if isinstance(data, dict) else data

    def login(self):
        self.token = None
        data = self._request("PUT", "/user-service-rest/v2/user/login", {
            "account": self.config["account"],
            "password": hashlib.md5(self.config["password"].encode()).hexdigest(),
            "accountType": "1" if "@" in self.config["account"] else "0",
            "areaCode": self.config["country"],
        })
        try:
            self.token = data["token"]["token"]
        except (KeyError, TypeError) as err:
            raise UpetError("Login: Antwort enthält kein Token") from err

    def devices(self) -> list[dict]:
        return self._request("GET", "/user-service-rest/v2/robot/common/device/list") or []

    def cats(self):
        return self._request("GET", "/catbox-server/web/cat/info")

    def records(self, serial: str, message_type: int, before: int = 0, size: int = PAGE_SIZE) -> list[dict]:
        """Ereignisse, neueste zuerst. before = eventTime in ms, ab dem weiter zurückgeblättert wird (0 = von vorne)."""
        data = self._request("POST", "/catbox-server/web/box/record/new",
                             {"eventTime": str(before), "serialNumber": serial, "size": size, "messageType": message_type})
        return (data or {}).get("records") or []

    def records_since(self, serial: str, message_type: int, since: float) -> list[dict]:
        out, before = [], 0
        for _ in range(MAX_PAGES):
            page = self.records(serial, message_type, before)
            out += page
            oldest = min((r["eventTime"] for r in page), default=0)
            if not page or oldest < since * 1000 or oldest == before:
                break
            before = oldest
        return out

    def details(self, serial: str) -> dict:
        """Alle Leseabfragen zu einem Gerät. Fehler einzelner Abfragen landen als Text im Ergebnis."""
        sn = urllib.parse.quote(serial, safe="")

        calls = {
            "online": ("GET", f"/v1/ubtechinc-im-manager/im/online/device/?sn={sn}"),
            "config": ("GET", f"/catbox-server/box/config/allConfig?serialNumber={sn}"),
            "use_times": ("GET", f"/catbox-server/box/config/box-use-times/?serialNumber={sn}"),
            "deodorant": ("GET", f"/catbox-server/app/deodorant-block/status?serialNumber={sn}"),
        }
        return {name: attempt(self._request, *call) for name, call in calls.items()}


def attempt(func, *args):
    try:
        return func(*args)
    except UpetError as err:
        return {"error": str(err)}


def load_config() -> dict:
    if not CONFIG_FILE.exists():
        raise UpetError(f"{CONFIG_FILE.name} fehlt")
    config = json.loads(CONFIG_FILE.read_text())
    if not config.get("account") or not config.get("password"):
        raise UpetError(f"Bitte account und password in {CONFIG_FILE.name} eintragen")
    return config


# ---------- Verlauf in history.db ----------


def db():
    con = history.db()
    con.executescript("""
        CREATE TABLE IF NOT EXISTS litter_visit (id INTEGER PRIMARY KEY, ts REAL, cat INTEGER, weight REAL, duration INTEGER);
        CREATE TABLE IF NOT EXISTS litter_event (id INTEGER PRIMARY KEY, ts REAL, type INTEGER);
    """)
    # Früher stand in litter_visit.ts das Ende des Besuchs. Einmalig auf den Beginn umrechnen, wie beim PetKit
    if _meta(con, "litter|visit_start") is None:
        con.execute("UPDATE litter_visit SET ts = ts - duration")
        con.execute("INSERT INTO meta VALUES ('litter|visit_start', '1')")
        con.commit()
    return con


def _meta(con, key: str) -> str | None:
    row = con.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return row[0] if row else None


def last_sync() -> float:
    with db() as con:
        return float(_meta(con, "litter|synced") or 0)


_client: UpetClient | None = None


def sync() -> int:
    """Übernimmt Besuche, Reinigungen und Füllstand. Gibt die Anzahl neuer Besuche zurück.

    Das Login-Token wird wiederverwendet; ist es abgelaufen, wird einmal neu angemeldet.
    """
    global _client
    if _client is None:
        client = UpetClient(load_config())
        client.login()
        _client = client
        return _sync(client)
    try:
        return _sync(_client)
    except UpetError:
        _client.login()
        return _sync(_client)


def _sync(client: UpetClient) -> int:
    device = next((d for d in client.devices() if d.get("serialNumber")), None)
    if device is None:
        raise UpetError("Kein Katzenklo in diesem Konto gefunden")
    serial, now = device["serialNumber"], time.time()
    since = max(last_sync() - SYNC_OVERLAP, 0)
    visits = client.records_since(serial, VISITS, since)
    events = client.records_since(serial, DEVICE_EVENTS, since)
    cats = client.cats() or []
    details = client.details(serial)
    use, config = details["use_times"] or {}, details["config"] or {}
    status = {
        "name": device.get("deviceName"),
        "online": (details["online"] or {}).get("online"),
        "uses": use.get("boxUseTimes"),
        "usesMax": use.get("boxFullMax"),
        "usesAlert": use.get("boxFullAlert"),
        "deodorantDays": (details["deodorant"] or {}).get("remainingDays"),
        "cleanDelay": config.get("lazyTime"),
    }
    cats = [{"id": c["catInfoId"], "name": c["nickname"]} for c in cats]
    # eventTime ist UTC und markiert das Ende des Besuchs (gespeichert wird der Beginn).
    # timeStr nicht verwenden: das ist chinesische Zeit.
    with db() as con:
        before = con.execute("SELECT COUNT(*) FROM litter_visit").fetchone()[0]
        con.executemany("INSERT OR REPLACE INTO litter_visit VALUES (?, ?, ?, ?, ?)",
                        [(r["recordId"], r["eventTime"] / 1000 - (r.get("costTime") or 0), r.get("catInfoId") or None,
                          r.get("weight") or None, r.get("costTime") or 0) for r in visits])
        con.executemany("INSERT OR REPLACE INTO litter_event VALUES (?, ?, ?)",
                        [(r["recordId"], r["eventTime"] / 1000, r["eventType"]) for r in events])
        con.executemany("INSERT OR REPLACE INTO meta VALUES (?, ?)", [
            ("litter|status", json.dumps(status)), ("litter|cats", json.dumps(cats)), ("litter|synced", str(now))])
        return con.execute("SELECT COUNT(*) FROM litter_visit").fetchone()[0] - before


def overview(days: int) -> dict:
    """Alles für die Seite Gaggomat: beide Klos mit Status, dazu Katzen, Besuche und Reinigungen der letzten `days` Tage.

    box sagt, welches Klo es war: "ubpet" oder "petkit". Die Katzen beider Klos werden über den Namen zusammengeführt.
    """
    def iso(ts: float | None) -> str | None:
        return None if ts is None else datetime.fromtimestamp(ts).isoformat(timespec="seconds")

    since = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp() - (days - 1) * 86400
    with db() as con:
        own = con.execute("SELECT id, ts, cat, weight, duration FROM litter_visit WHERE ts >= ?", (since,)).fetchall()
        cleaned = con.execute("SELECT ts FROM litter_event WHERE type = ? AND ts >= ?", (CLEANED, since)).fetchall()
        oldest = con.execute("SELECT MIN(ts) FROM litter_visit").fetchone()[0]
        status, cats, synced = (_meta(con, f"litter|{k}") for k in ("status", "cats", "synced"))
    other = petkit.stored(since)
    cats = json.loads(cats) if cats else []
    # Eine Katze, die nur das PetKit kennt, bekommt eine eigene (negative) ID
    ids = {c["name"].casefold(): c["id"] for c in cats}
    for name in sorted({name for _, name, *_ in other["visits"] if name}):
        if name.casefold() not in ids:
            ids[name.casefold()] = -len(cats) - 1
            cats.append({"id": ids[name.casefold()], "name": name})

    visits = [("ubpet", i, ts, cat, w, d) for i, ts, cat, w, d in own]
    visits += [("petkit", ts, ts, ids[name.casefold()] if name else None, w, d) for ts, name, w, d in other["visits"]]
    visits.sort(key=lambda v: v[2])
    cleanings = sorted([(ts, "ubpet") for ts, in cleaned] + [(ts, "petkit") for ts in other["cleanings"]])
    return {
        "boxes": {
            "ubpet": {"status": json.loads(status) if status else None, "since": iso(oldest),
                      "syncedAt": iso(float(synced)) if synced else None},
            "petkit": {"status": other["status"], "since": iso(other["oldest"]), "syncedAt": iso(other["synced"])},
        },
        "cats": cats,
        "visits": [{"id": f"{box}-{i}", "box": box, "ts": iso(ts), "cat": cat, "weight": w, "duration": d}
                   for box, i, ts, cat, w, d in visits if w is None or w >= MIN_WEIGHT],
        # Das UBPet zählt auch Pfoten als Nutzung, darum braucht die Prognose fürs Leeren alle Einträge
        "usesPerDay": Counter(iso(ts)[:10] for _, ts, *_ in own),
        "cleanings": [{"ts": iso(ts), "box": box} for ts, box in cleanings],
    }


def main():
    parser = argparse.ArgumentParser(description="Status des UBPet-Katzenklos lesen")
    parser.add_argument("command", choices=["status", "raw", "sync"])
    args = parser.parse_args()

    try:
        if args.command == "sync":
            print(f"{sync()} neue Besuche übernommen")
            return
        client = UpetClient(load_config())
        client.login()
        devices = client.devices()
    except UpetError as err:
        sys.exit(f"Fehler: {err}")
    result = {
        "devices": [{"device": d, **client.details(d["serialNumber"]),
                     "visits": attempt(client.records, d["serialNumber"], VISITS),
                     "events": attempt(client.records, d["serialNumber"], DEVICE_EVENTS)}
                    for d in devices if d.get("serialNumber")],
        "cats": attempt(client.cats),
    }
    if not result["devices"]:
        print("Login ok, aber kein Gerät in diesem Konto gefunden.", file=sys.stderr)
    output = json.dumps(result, indent=2, ensure_ascii=False)
    if args.command == "raw":
        RAW_FILE.write_text(output)
        print(f"{len(result['devices'])} Gerät(e) → {RAW_FILE.name}")
    else:
        print(output)


if __name__ == "__main__":
    main()
