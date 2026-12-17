"""Gaggomat: liest das PetKit-Katzenklo (Pura Max 2) über die PetKit-Cloud. Sendet keine Befehle ans Gerät.

server.py übernimmt Besuche und Reinigungen regelmässig nach history.db; litterbox.overview() führt sie mit
denen des UBPet-Klos zusammen.

Beispiele:
    python petkit.py raw                 # Gerät und Besuche von heute nach petkit-raw.json schreiben
    python petkit.py sync                # einmal nach history.db übernehmen

Zugangsdaten gehören in petkit.json (nicht committen): account, password, region, timezone. Am besten ein
eigenes PetKit-Konto verwenden, für das das Klo freigegeben ist: PetKit erlaubt nur eine Anmeldung pro Konto.

Das API ist inoffiziell. Anmeldung und Signatur übernimmt pypetkitapi (Version in requirements fixiert).
"""

import argparse
import asyncio
import json
import sys
import time
from datetime import date, timedelta
from pathlib import Path

import history

CONFIG_FILE = Path(__file__).with_name("petkit.json")
RAW_FILE = Path(__file__).with_name("petkit-raw.json")

PURA_MAX = "t4"  # Gerätetyp im API, gilt auch für den Pura Max 2
CLEANED, VISIT = 5, 10  # eventType: clean_over, pet_out
MAX_DAYS = 30  # weiter zurück gibt die Cloud nichts heraus
OVERLAP_DAYS = 3  # so weit zurück nachlesen: Besuche lassen sich in der App nachträglich zuordnen
TIMEOUT = 90  # Sekunden für einen ganzen Abgleich


class PetkitError(RuntimeError):
    pass


def configured() -> bool:
    return CONFIG_FILE.exists()


def load_config() -> dict:
    if not configured():
        raise PetkitError(f"{CONFIG_FILE.name} fehlt")
    config = json.loads(CONFIG_FILE.read_text())
    if not config.get("account") or not config.get("password"):
        raise PetkitError(f"Bitte account und password in {CONFIG_FILE.name} eintragen")
    return config


# ---------- Cloud ----------

_session = None  # Login wiederverwenden: jede neue Anmeldung meldet andere Geräte mit demselben Konto ab
_device_id: int | None = None


async def _fetch(days: list[date]) -> tuple[dict, list[dict]]:
    """Gerätedaten und alle Ereignisse der angegebenen Tage."""
    # Erst hier importieren: ohne PetKit-Klo braucht der Server das Paket nicht
    import aiohttp
    from pypetkitapi import PetKitClient
    from pypetkitapi.exceptions import PetkitSessionExpiredError

    global _session, _device_id
    config = load_config()
    async with aiohttp.ClientSession() as http:
        client = PetKitClient(config["account"], config["password"], config.get("region", "CH"),
                              config.get("timezone", "Europe/Zurich"), http)

        async def login() -> None:
            global _session
            await client.login()
            _session = (client._session, client.req.base_url)

        async def call(url: str, **params):
            headers = await client.get_session_id()
            return await client.req.request(method="POST", url=f"{PURA_MAX}/{url}", params=params, headers=headers)

        async def read() -> tuple[dict, list[dict]]:
            global _device_id
            if _device_id is None:
                await client._get_account_data()
                _device_id = next((d.device_id for a in client.account_data for d in a.device_list or []
                                   if d.device_type == PURA_MAX), None)
                if _device_id is None:
                    raise PetkitError("Kein Pura Max in diesem Konto gefunden")
            detail = await call("device_detail", id=_device_id)
            records = []
            for day in days:
                records += await call("getDeviceRecord", date=int(day.strftime("%Y%m%d")), deviceId=_device_id) or []
            return detail, records

        if _session is None:
            await login()
            return await read()
        client._session, client.req.base_url = _session
        try:
            return await read()
        except PetkitSessionExpiredError:
            await login()
            return await read()


def fetch(days: list[date]) -> tuple[dict, list[dict]]:
    async def limited():
        return await asyncio.wait_for(_fetch(days), TIMEOUT)

    try:
        return asyncio.run(limited())
    except asyncio.TimeoutError as err:
        raise PetkitError("PetKit-Cloud antwortet nicht") from err


# ---------- Verlauf in history.db ----------


def db():
    con = history.db()
    con.executescript("""
        CREATE TABLE IF NOT EXISTS petkit_visit (ts INTEGER PRIMARY KEY, cat TEXT, weight REAL, duration INTEGER);
        CREATE TABLE IF NOT EXISTS petkit_cleaning (ts INTEGER PRIMARY KEY);
    """)
    return con


def _meta(con, key: str) -> str | None:
    row = con.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return row[0] if row else None


def last_sync() -> float:
    with db() as con:
        return float(_meta(con, "petkit|synced") or 0)


def sync() -> int:
    """Übernimmt Besuche, Reinigungen und Gerätestatus. Gibt die Anzahl neuer Besuche zurück."""
    now, today, synced = time.time(), date.today(), last_sync()
    back = MAX_DAYS - 1
    if synced:
        back = min(back, (today - date.fromtimestamp(synced)).days + OVERLAP_DAYS)
    detail, records = fetch([today - timedelta(days=n) for n in range(back, -1, -1)])

    visits = []
    for r in records:
        content = r.get("content") or {}
        if r.get("eventType") == VISIT and content.get("timeIn") and content.get("timeOut"):
            weight = content.get("petWeight")
            # ts = Beginn des Besuchs. petName fehlt, wenn das Klo die Katze nicht erkannt hat
            visits.append((content["timeIn"], r.get("petName"), weight / 1000 if weight else None,
                           content["timeOut"] - content["timeIn"]))
    # Eine Reinigung hängt am Besuch, der sie ausgelöst hat, oder steht für sich allein
    events = records + [sub for r in records for sub in r.get("subContent") or []]
    cleanings = {(e["timestamp"],) for e in events if e.get("eventType") == CLEANED}

    state = detail.get("state") or {}
    sand = state.get("sandWeight")
    status = {
        "name": detail.get("name"),
        "online": state.get("pim") == 1 if "pim" in state else None,
        "boxFull": state.get("boxFull"),
        "sandLack": state.get("sandLack"),
        "sandKg": sand / 1000 if sand else None,
    }
    with db() as con:
        before = con.execute("SELECT COUNT(*) FROM petkit_visit").fetchone()[0]
        con.executemany("INSERT OR REPLACE INTO petkit_visit VALUES (?, ?, ?, ?)", visits)
        con.executemany("INSERT OR IGNORE INTO petkit_cleaning VALUES (?)", cleanings)
        con.executemany("INSERT OR REPLACE INTO meta VALUES (?, ?)",
                        [("petkit|status", json.dumps(status)), ("petkit|synced", str(now))])
        return con.execute("SELECT COUNT(*) FROM petkit_visit").fetchone()[0] - before


def stored(since: float) -> dict:
    """Stand aus history.db. Katzen stehen hier mit Namen, nicht mit der ID des UBPet-Klos."""
    with db() as con:
        status, synced = _meta(con, "petkit|status"), _meta(con, "petkit|synced")
        return {
            "visits": con.execute("SELECT ts, cat, weight, duration FROM petkit_visit WHERE ts >= ?", (since,)).fetchall(),
            "cleanings": [ts for ts, in con.execute("SELECT ts FROM petkit_cleaning WHERE ts >= ?", (since,))],
            "oldest": con.execute("SELECT MIN(ts) FROM petkit_visit").fetchone()[0],
            "status": json.loads(status) if status else None,
            "synced": float(synced) if synced else None,
        }


def main():
    parser = argparse.ArgumentParser(description="PetKit-Katzenklo lesen")
    parser.add_argument("command", choices=["raw", "sync"])
    args = parser.parse_args()
    try:
        if args.command == "sync":
            print(f"{sync()} neue Besuche übernommen")
            return
        detail, records = fetch([date.today()])
    except Exception as err:  # auch Fehler aus pypetkitapi und aiohttp
        sys.exit(f"Fehler: {err}")
    RAW_FILE.write_text(json.dumps({"device": detail, "records": records}, indent=2, ensure_ascii=False))
    print(f"{len(records)} Ereignisse → {RAW_FILE.name}")


if __name__ == "__main__":
    main()
