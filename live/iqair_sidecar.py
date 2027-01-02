#!/usr/bin/env python3
"""
IQAIR//OS - Live sidecar
Bridges the Trading OS (TypeScript kernel) to your iqair library:
  https://github.com/Omerhrr/iqair

Run it on the machine that talks to IQ Option:

    pip install -e /path/to/iqair          # your library
    pip install requests                   # already needed by iqair
    python iqair_sidecar.py                # listens on 127.0.0.1:8788

Then in the Trading OS: Settings -> LIVE mode -> URL http://127.0.0.1:8788
and your IQ Option credentials. Everything the OS needs (candles, prices,
balances, turbo/binary/forex/crypto/CFD trades, positions, history) flows
through THIS process using iqair directly.

PRACTICE balance is the default and strongly recommended. The OS never
switches to REAL unless you ask the sidecar to.
"""

import contextlib
import json
import os
import re
import subprocess
import sys
import threading
import time

# Self-heal the iqair dependency: sandbox snapshot resets can revert the venv
# to a state without this package. Install on demand (PyPI: omerhrr/iqair) so
# a freshly spawned sidecar is always able to serve /connect.
try:
    import iqair  # noqa: F401
except ModuleNotFoundError:
    import subprocess
    import sys

    try:
        subprocess.run(
            [sys.executable, "-m", "pip", "install", "--quiet", "iqair"],
            check=True,
            timeout=180,
        )
        print("[sidecar] iqair was missing - installed from PyPI")
    except Exception as _exc:  # noqa: BLE001
        print(f"[sidecar] WARNING: auto-install of iqair failed: {_exc}")

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote


def _hard_exit(code: int) -> None:
    """os._exit skips the stdio flush - under Docker (stdout is a pipe,
    block-buffered) a WATCHDOG print right before a hard exit would be
    silently swallowed, exactly when docker logs is the only evidence of
    why the process died. Flush, then vanish. (PYTHONUNBUFFERED=1 in the
    Dockerfile covers the normal lines; this covers the exit path even if
    the sidecar is ever run without it.)"""
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:  # noqa: BLE001
        pass
    os._exit(code)


# Static symbol map (symbol -> numeric active id) used to validate assets and
# to translate the kernel's symbol strings into ids the broker API expects.
try:
    import iqair.constants as OP_code
except Exception:  # noqa: BLE001
    OP_code = None

# The lib's candle-generated dispatcher reverse-resolves the active_id through
# the legacy ACTIVES table and indexes its maxdict table with THAT name; a
# name/size we never subscribed auto-vivifies an empty DICT there and crashes
# the dispatch loop ("'<' not supported between instances of 'int' and
# 'dict'") for EVERY streamed candle - e.g. server-side subscriptions that
# survive a reconnect. Patch it to drop those messages harmlessly instead.
try:
    from iqair.ws.client import WebsocketClient as _WsClient

    _orig_dict_queue_add = _WsClient.dict_queue_add

    def _safe_dict_queue_add(self, dic, maxdict, key1, key2, key3, value):
        if not isinstance(maxdict, int) or maxdict <= 0:
            return  # candle for a name/size this session never subscribed
        try:
            _orig_dict_queue_add(self, dic, maxdict, key1, key2, key3, value)
        except Exception:  # noqa: BLE001
            pass  # stream bookkeeping must never kill the dispatch loop

    _WsClient.dict_queue_add = _safe_dict_queue_add
except Exception:  # noqa: BLE001
    pass

# Bind to 127.0.0.1 for local/Windows use (matches the OS's default LIVE-mode
# URL in Settings). In Docker, override via SIDECAR_HOST=0.0.0.0 so the
# iqos-web container can reach this one over the internal network - binding
# to loopback INSIDE a container makes it unreachable from any other
# container, even on the same Docker network.
HOST = os.environ.get("SIDECAR_HOST", "127.0.0.1")
PORT = int(os.environ.get("SIDECAR_PORT", "8788"))

_lock = threading.Lock()
_client = None  # iqair IQOptionClient, set by /connect
_assets_cache = None  # (rows, ts) - the ~90s instrument table, 30 min TTL
_assets_fetching = False  # dedupe concurrent metadata crunches (they run unlocked)
_asset_ids = {}  # ticker -> numeric active_id, from the account's own metadata
_margin_ids = {"forex": {}, "cfd": {}, "crypto": {}}  # the same for the margin (CFD) instruments, kept apart: a ticker sold as option and as CFD has two ids
# THE BUG this fixed: _asset_ids above conflates the turbo and binary
# active_id namespaces into ONE dict keyed only by ticker (binary is seeded
# last in the loops below, so any ticker present in BOTH groups - most
# FX/OTC pairs - permanently resolved to its BINARY id even for a TURBO
# order). IQ's buyv3 infers binary-vs-turbo purely from which group the
# submitted active_id belongs to, so sending the wrong group's id is a
# request for an instrument/duration pairing that doesn't exist on the
# broker's side - rejected with the generic "Cannot purchase an option (the
# asset is not available at the moment)" for every asset, independent of
# expiry duration. _asset_ids itself is left alone (still used everywhere
# else: the asset table, /health, /connect's mapped-count) - only the /trade
# buy path now resolves through the group-aware table below.
_asset_ids_by_group = {"turbo": {}, "binary": {}, "blitz": {}}  # ticker -> numeric active_id, split by instrument group - see _resolve_active_id_for_group
_digital_ids = {}  # ticker -> numeric active_id, digital-option group only
_asset_norm = {}  # normalized alias key -> account ticker (turbo/binary map)
_digital_norm = {}  # normalized alias key -> account underlying (digital map)
_stream_names = {}  # normalized alias key -> name the stream subscribes under
_prices_cache = {}  # ticker -> (price, ts) for the /prices batch, 30s TTL


def _norm_key(ticker):
    """Case/punctuation-insensitive alias key. IQ renamed OTC instruments
    across API generations (EURUSD_otc -> EURUSD-OTC) and this OS still
    speaks both dialects: EURUSD_otc / EURUSD-otc / EURUSD(OTC) / EURUSD OTC
    all collapse onto one key so every alias resolves to the account name."""
    t = str(ticker or "").strip().upper()
    for ch in "()-_ ":
        t = t.replace(ch, "")
    if t.endswith("OTC"):
        return t[:-3] + "-OTC"
    if t.endswith("OP"):
        return t[:-2] + "-OP"
    return t


def _reindex_norm():
    """Rebuild alias indexes after the id maps change (connect seed, lazy
    scan). setdefault keeps the FIRST account name seen per alias key."""
    for t in _asset_ids:
        _asset_norm.setdefault(_norm_key(t), t)
    for t in _digital_ids:
        _digital_norm.setdefault(_norm_key(t), t)


_TICKER_ALTS = {
    "XAUUSD": ("XAUUSD-op", "XAUUSD-OP"),
    "GOLD": ("XAUUSD-op", "XAUUSD-OP"),
    "XAGUSD": ("XAGUSD-op", "XAGUSD-OP"),
}


def _alias_ticker(ticker, table, norm):
    """Exact match first, then the normalized alias dialect
    (EURUSD_otc -> EURUSD-OTC). Returns the ACCOUNT-format ticker or None."""
    if ticker in table:
        return ticker
    hit = norm.get(_norm_key(ticker))
    if hit:
        return hit
    # the options table spells metals with an "-op" suffix (XAUUSD-op), a different instrument from the CFD/margin XAUUSD
    for alt in _TICKER_ALTS.get(str(ticker or "").strip().upper(), ()):
        if alt in table:
            return alt
        hit = norm.get(_norm_key(alt))
        if hit:
            return hit
    return None


def _is_otc_ticker(ticker):
    """True for any OTC dialect (EURUSD-OTC / EURUSD_otc / EURUSD(OTC))."""
    return "OTC" in str(ticker or "").upper()


def _canonical_ticker(ticker):
    """Map any ticker dialect to the name THIS account actually uses."""
    t = _alias_ticker(ticker, _asset_ids, _asset_norm)
    if t:
        return t
    return _alias_ticker(ticker, _digital_ids, _digital_norm)

# ---- websocket stream price engine ----
# get_financial_information / get_candles are UNBOUNDED busy-wait round-trips
# on the shared iqair websocket ('while ...: pass' with no timeout); every
# /price tick used to ride them under the global lock, so one slow IQ
# response froze every price in the OS ("the price is not moving at all").
# Instead: subscribe IQ's candle stream per watched asset and read the
# in-memory candle table (client.get_realtime_candles) - a pure RAM read,
# no lock, no round-trip, never blocks.
_STREAM_SIZE = 5      # 5s candles = freshest streamed close per asset
_STREAM_MAXDICT = 2   # keep only the newest 2 candles per asset in RAM
_streamed = set()     # tickers with a LIVE stream subscription
_seeding = set()      # ticker whose seed thread is in flight (ONE at a time)
_watch = {}           # ticker -> last-touched ts (reaper expires stale subs)
_seed_lock = threading.Lock()
WATCH_TTL = 300.0     # stop streams untouched for 5 min
WATCH_CAP = 48        # max concurrent subscriptions
PRICE_WAIT = 2.0      # max lock wait for PRICE paths - polls must never block

# The iqair lib has UNBOUNDED busy-wait loops (get_candles et al spin forever
# on a half-open websocket - client.py 'while ...: pass' with no timeout).
# A lib call that never returns while holding the global lock froze the whole
# bus once (489 request threads piled up behind it). Two defenses:
#   1. lock_guard(): WAITERS get a fast 503 after LOCK_WAIT_TIMEOUT instead of
#      queueing forever, so one slow call degrades instead of deadlocking.
#   2. _lock_watchdog(): a holder running longer than LOCK_STUCK_EXIT_SECS is
#      by definition a hung lib call (legit calls cap at ~40s worst case) -
#      exit hard and let the keeper respawn a fresh sidecar.
LOCK_WAIT_TIMEOUT = 15.0
LOCK_STUCK_EXIT_SECS = 60.0
_held_since = None  # ts when the current holder acquired _lock


# ---------------------------------------------------------------------------
# COPY TRADING: follower sessions.
# One sidecar process holds exactly ONE IQ session (module-level client, the
# iqair library's process-wide SSID slot), so every follower account gets its
# OWN sidecar process: this same script, started with a private port and a
# private session dir (its own saved ssid). The kernel talks to a follower at
# http://<this host>:<follower port>, exactly like it talks to the master.
# This process only supervises them (spawn / stop / forget / respawn); it never
# sees or stores a follower's password - the kernel sends that straight to the
# follower's own /connect once, and only the ssid is saved (like the master).
# ---------------------------------------------------------------------------
FOLLOWER_ROLE = os.environ.get("SIDECAR_FOLLOWER") == "1"
_SESSION_ROOT = os.environ.get("SIDECAR_SESSION_DIR") or os.path.dirname(os.path.abspath(__file__))
_FOLLOWERS_FILE = os.path.join(_SESSION_ROOT, "followers.json")
_FOLLOWER_BASE_PORT = int(os.environ.get("SIDECAR_FOLLOWER_BASE_PORT", "47400"))
_FID_RE = re.compile(r"^[a-z0-9_-]{1,40}$")
_followers_lock = threading.Lock()
_follower_procs = {}  # id -> subprocess.Popen


def _followers_read():
    try:
        with open(_FOLLOWERS_FILE, "r", encoding="utf-8") as fh:
            d = json.load(fh)
        return d if isinstance(d, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def _followers_write(d):
    try:
        os.makedirs(os.path.dirname(_FOLLOWERS_FILE), exist_ok=True)
        tmp = _FOLLOWERS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(d, fh)
        os.replace(tmp, _FOLLOWERS_FILE)
    except Exception as exc:  # noqa: BLE001
        print(f"[sidecar] followers file write failed: {exc}")


def _follower_dir(fid):
    return os.path.join(_SESSION_ROOT, "followers", fid)


def _follower_alive(fid):
    p = _follower_procs.get(fid)
    return p is not None and p.poll() is None


def _follower_health(port, timeout=1.5):
    import urllib.request
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=timeout) as r:
            return r.status == 200
    except Exception:  # noqa: BLE001
        return False


def _follower_spawn(fid):
    """start (or keep) the follower's sidecar process; returns its port"""
    with _followers_lock:
        reg = _followers_read()
        ent = reg.get(fid) or {}
        port = ent.get("port")
        if not port:
            used = {int(v.get("port", 0)) for v in reg.values() if isinstance(v, dict)}
            port = _FOLLOWER_BASE_PORT
            while port in used:
                port += 1
        reg[fid] = {"port": int(port), "run": True}
        _followers_write(reg)
        if not _follower_alive(fid):
            os.makedirs(_follower_dir(fid), exist_ok=True)
            env = dict(os.environ)
            env.update({
                "SIDECAR_FOLLOWER": "1",
                "SIDECAR_HOST": "0.0.0.0",
                "SIDECAR_PORT": str(port),
                "SIDECAR_SESSION_DIR": _follower_dir(fid),
            })
            _follower_procs[fid] = subprocess.Popen([sys.executable, os.path.abspath(__file__)], env=env)
            print(f"[sidecar] follower {fid}: started on port {port}")
    # wait (outside the lock) until its HTTP server answers
    for _ in range(40):
        if _follower_health(port):
            break
        time.sleep(0.5)
    return int(port)


def _follower_stop(fid, keep_registered=True):
    with _followers_lock:
        p = _follower_procs.pop(fid, None)
        if p is not None and p.poll() is None:
            try:
                p.terminate()
                p.wait(timeout=5)
            except Exception:  # noqa: BLE001
                try:
                    p.kill()
                except Exception:  # noqa: BLE001
                    pass
        reg = _followers_read()
        if fid in reg:
            if keep_registered:
                reg[fid]["run"] = False
            else:
                reg.pop(fid, None)
            _followers_write(reg)


def _follower_forget(fid):
    """stop the process, drop it from the registry and delete its saved session"""
    import shutil
    _follower_stop(fid, keep_registered=False)
    shutil.rmtree(_follower_dir(fid), ignore_errors=True)


def _followers_listing():
    reg = _followers_read()
    out = []
    for fid, ent in reg.items():
        port = int((ent or {}).get("port", 0))
        out.append({"id": fid, "port": port, "run": bool((ent or {}).get("run", True)), "alive": _follower_alive(fid)})
    return out


def _followers_supervisor():
    """boot: start every follower that was running; then respawn any that died (watchdog exits, OOM ...)"""
    first = True
    while True:
        try:
            for fid, ent in list(_followers_read().items()):
                if (ent or {}).get("run", True) and not _follower_alive(fid):
                    if not first:
                        print(f"[sidecar] follower {fid}: process gone, respawning")
                    _follower_spawn(fid)
        except Exception as exc:  # noqa: BLE001
            print(f"[sidecar] follower supervisor error: {exc}")
        first = False
        time.sleep(15)



class SidecarBusy(Exception):
    """Raised when the global iqair lock cannot be acquired in time."""


@contextlib.contextmanager
def lock_guard(timeout=None):
    global _held_since
    if not _lock.acquire(timeout=LOCK_WAIT_TIMEOUT if timeout is None else timeout):
        raise SidecarBusy("iqair bus busy - another call is holding the lock")
    _held_since = time.time()
    try:
        yield
    finally:
        _held_since = None
        _lock.release()


# THE SETTLEMENT-STARVATION FIX: the portfolio endpoints (/order_result,
# /positions, /history) hit the lib's SHARED api.positions / api.position_
# history_v2 response slots, so they must serialize among THEMSELVES - but
# they must NOT queue behind the global iqair bus, where candle/price/trade
# traffic holds the lock for tens of seconds at a time. The kernel's
# settlement polls used to sit in that queue past their HTTP timeout, every
# single sweep, which looked EXACTLY like "IQ never confirms" from the
# outside (silent null -> keep waiting -> forever). Portfolio calls now wait
# on their own lock; a stuck holder inside THIS lock is covered by
# _portfolio_watchdog below (the "bounded-wait lib call" assumption was
# proven wrong in production - the lib does have unbounded loops).
_portfolio_lock = threading.Lock()
PORTFOLIO_WAIT = 10  # seconds to ACQUIRE the portfolio lock before giving up

# THE SECOND STUCK-HOLDER HOLE (found in production, docker compose logs
# 2026-11): the global bus watchdog above covers _lock only. A lib call that
# hangs forever INSIDE a portfolio route (unbounded busy-wait on a half-open
# websocket - iqair's connect/timesync loops have no timeout) held
# _portfolio_lock forever: every /order_result then waited PORTFOLIO_WAIT,
# 503'd, and the kernel saw "sidecar busy or down" on 90+ consecutive
# settlement polls while /health stayed green and NOTHING in the sidecar
# logged a word (the per-lookup print never ran - the payload was never
# reached). Same treatment as the global bus: stamp the hold, exit hard past
# a threshold that no legitimate payload can reach (worst legit payload is
# /order_debug: 4 types x (10s positions + 2x10s history) = 120s).
PORTFOLIO_STUCK_EXIT_SECS = 180.0
_portfolio_held_since = None  # ts when the current portfolio holder acquired


@contextlib.contextmanager
def lock_guard_for(lock, timeout=None):
    global _portfolio_held_since
    if not lock.acquire(timeout=LOCK_WAIT_TIMEOUT if timeout is None else timeout):
        raise SidecarBusy("portfolio bus busy - another lookup is holding the lock")
    if lock is _portfolio_lock:
        _portfolio_held_since = time.time()
    try:
        yield
    finally:
        if lock is _portfolio_lock:
            _portfolio_held_since = None
        lock.release()


def _portfolio_watchdog():
    while True:
        time.sleep(5)
        if _portfolio_held_since is not None:
            held = time.time() - _portfolio_held_since
            if held > PORTFOLIO_STUCK_EXIT_SECS:
                print(f"[sidecar] WATCHDOG: portfolio call held the settlement bus for {held:.0f}s "
                      f"(hung lib call on a dead websocket) - restarting process")
                _hard_exit(1)


threading.Thread(target=_portfolio_watchdog, daemon=True).start()


# ---- session-liveness bookkeeping: the half-open-socket rot detector ----
# THE HOLE (found in production right after the portfolio-lock fix):
# check_connect() only reads global_value.check_websocket_if_connect, which
# the lib sets in on_close/on_error - NEITHER fires on a half-open socket
# (TCP established, IQ silently stopped answering - the classic VPS <-> IQ
# drop). The flag stayed green for HOURS while every portfolio round-trip
# burned its full max_wait, so the old watchdog never restarted and the
# kernel polled a corpse. Track the two things that actually matter instead:
# the last time an IQ round-trip was ATTEMPTED (demand) and the last time one
# DEMONSTRABLY SUCCEEDED (a parsed answer, not a flag). Lookups flowing in
# while zero answers come out = rotten session = restart and let the keeper
# auto-resume the saved ssid. Deliberately NOT counted as "ok": stream/RAM
# reads (_stream_price, the tick capture loop) - they go stale exactly when
# the socket rots, so counting them would mask the rot.
_iq_last_ok = None       # time.time() of the last lib call that returned a real answer
_iq_last_attempt = None  # time.time() of the last lib round-trip attempted


def _note_iq_ok():
    global _iq_last_ok
    _iq_last_ok = time.time()


def _note_iq_attempt():
    global _iq_last_attempt
    _iq_last_attempt = time.time()


def _session_watchdog_verdict(now, client_present, last_ok, last_attempt,
                              demand_window=90.0, stale_after=120.0):
    """Pure decision table (unit-tested): True when the operator is actively
    asking IQ for things but IQ has demonstrably answered NOTHING for
    stale_after seconds. Idle sessions (no recent demand) are never judged -
    an untouched-but-healthy session must not be restarted for its own sake."""
    if not client_present:
        return False, ""
    if last_attempt is None or now - last_attempt > demand_window:
        return False, ""  # no recent demand - nothing to judge
    if last_ok is None or now - last_ok > stale_after:
        age = "never" if last_ok is None else f"{now - last_ok:.0f}s ago"
        return True, f"no successful IQ response since {age} while lookups are actively being attempted"
    return False, ""


def _lock_watchdog():
    while True:
        time.sleep(5)
        if _lock.locked() and _held_since is not None:
            held = time.time() - _held_since
            if held > LOCK_STUCK_EXIT_SECS:
                print(f"[sidecar] WATCHDOG: iqair call held the bus for {held:.0f}s "
                      f"(hung lib call, dead websocket) - restarting process")
                _hard_exit(1)


threading.Thread(target=_lock_watchdog, daemon=True).start()


# ---------------- stream price engine ----------------

def _stream_price(ticker):
    """Freshest streamed candle close for ticker, straight from RAM.
    Returns None when no stream data exists (asset not seeded yet)."""
    if _client is None:
        return None
    try:
        # the dispatch stores candles under the REVERSE-resolved ACTIVES name
        # (see _seed_stream) - read from that key, not from the raw request
        name = _stream_names.get(_norm_key(ticker)) or _canonical_ticker(ticker) or ticker
        table = _client.get_realtime_candles(name, _STREAM_SIZE)
        if isinstance(table, dict) and table:
            c = table[max(table.keys())]
            for k in ("close", "ask", "price"):
                v = c.get(k)
                if v is not None:
                    f = float(v)
                    if f > 0:
                        return f
    except Exception:  # noqa: BLE001
        pass
    return None


def _seed_stream(key):
    """Subscribe the websocket candle stream for one asset (key = normalized
    alias). The seed does a single get_candles round-trip (history fill) under
    the lock, so seeds are STRICTLY serialized (one at a time) - a batch of
    new watch tickers must never monopolize the bus and stall /price
    //prices again. Tickers whose seed was deferred are retried on the next
    /price touch poll."""
    with _seed_lock:
        if _seeding:  # another seed in flight -> defer, next touch retries
            return
        _seeding.add(key)

    def _run():
        try:
            if _client is None:
                return
            with lock_guard():
                if _client is None:
                    return
                # Subscribe under the name the lib's candle-generated
                # dispatcher will file the messages under (first ACTIVES key
                # with this active_id) - otherwise the data lands in a table
                # bucket we never read and the readiness flag never flips
                # (start_candles_one_stream would busy-wait 20s in the lock).
                stream_name = _canonical_ticker(key) or key
                if OP_code is not None:
                    aid = _resolve_active_id(stream_name)
                    if aid is not None:
                        try:
                            rev = next(k for k, v in OP_code.ACTIVES.items() if v == int(aid))
                            if rev:
                                stream_name = rev
                        except StopIteration:
                            pass
                _client.start_candles_stream(stream_name, _STREAM_SIZE, _STREAM_MAXDICT)
            _streamed.add(key)
            _stream_names[key] = stream_name
            print(f"[sidecar] stream live: {stream_name} (size={_STREAM_SIZE}s)")
        except SidecarBusy:
            pass  # bus busy - the next /price touch retries
        except Exception as exc:  # noqa: BLE001
            print(f"[sidecar] stream seed failed for {key}: {exc}")
            _streamed.discard(key)
        finally:
            with _seed_lock:
                _seeding.discard(key)

    threading.Thread(target=_run, daemon=True).start()


def _touch_watch(ticker):
    """Mark a ticker as wanted and (re)arm its stream when needed.
    Called on every /price and /prices touch - cheap by design."""
    key = _norm_key(ticker)
    _watch[key] = time.time()
    if key not in _streamed and key not in _seeding:
        _seed_stream(key)


# ---------------- randomness-audit tick capture ----------------
# Pure descriptive-statistics support: a rolling buffer of raw price
# observations per watched asset, so the OS can characterize an OTC feed's
# statistical behavior (step size, return volatility/kurtosis, update
# cadence) instead of guessing from candle closes alone.
#
# HONESTY NOTE on what this actually is: IQ Option's public API does not
# expose a push-based tick/quote websocket we can subscribe to directly -
# the only sub-candle-boundary signal available is that the in-memory
# candle table _stream_price() reads from (client.get_realtime_candles) is
# updated by the lib's own websocket dispatch thread continuously as the
# broker pushes quotes into the CURRENTLY OPEN candle, not just once per
# candle boundary. There is no notification when that happens, so the only
# way to observe it is to poll the RAM table fast enough to catch distinct
# values. The capture loop below polls every TICK_POLL_SEC and records a
# new sample only when the observed price actually changes, with the WALL
# CLOCK TIME WE OBSERVED the change as the timestamp. This is a real
# capture of the broker's own price changes (not synthesized), but the
# measured update cadence is upper-bounded by our poll rate - if the feed
# updates faster than TICK_POLL_SEC, some updates will be coalesced. We
# poll fast (100ms) specifically so this bound rarely matters in practice,
# but /tick_stats reports dataSource:"tick" with this caveat documented so
# the OS can label it honestly rather than imply a raw broker tick stream.
TICK_POLL_SEC = 0.1
TICK_BUF_MAX = 1000
_tick_lock = threading.Lock()
_tick_buffers = {}  # norm key -> list of (ts_ms, price), oldest first


def _tick_capture_loop():
    while True:
        time.sleep(TICK_POLL_SEC)
        if _client is None or not _streamed:
            continue
        now_ms = time.time() * 1000.0
        for key in list(_streamed):
            try:
                price = _stream_price(key)
            except Exception:  # noqa: BLE001
                price = None
            if price is None:
                continue
            with _tick_lock:
                buf = _tick_buffers.setdefault(key, [])
                if not buf or buf[-1][1] != price:
                    buf.append((now_ms, price))
                    if len(buf) > TICK_BUF_MAX:
                        del buf[: len(buf) - TICK_BUF_MAX]


threading.Thread(target=_tick_capture_loop, daemon=True).start()



# ---------------- true quote ticks (every IQ quote, with IQ's own timestamp) ----------------
# The 100 ms sampler above reads the candle table and keeps price CHANGES, so bursts faster than 100 ms are merged and the clock is this host's, not IQ's.
# Every `candle-generated` push IS one quote (value/close + bid/ask + `at` server time), so we also keep each of them untouched. /tick_stats serves these
# first (source "quotes") and falls back to the sampled buffer until enough have arrived.
RAW_TICK_MAX = 6000
_raw_ticks = {}   # active_id -> [(ms, price, bid, ask)]
_raw_lock = threading.Lock()


def _at_ms(v):
    try:
        v = float(v)
    except Exception:  # noqa: BLE001
        return None
    if v > 1e17:
        return v / 1e6     # nanoseconds
    if v > 1e14:
        return v / 1e3     # microseconds
    if v > 1e11:
        return v           # milliseconds
    if v > 1e8:
        return v * 1000.0  # seconds
    return None


def _raw_tick(m):
    aid = m.get("active_id")
    px = m.get("close")
    if px is None:
        px = m.get("value")
    if aid is None or px is None:
        return
    try:
        px = float(px)
    except Exception:  # noqa: BLE001
        return
    if not px > 0:
        return
    ms = _at_ms(m.get("at"))
    if ms is None:
        ms = time.time() * 1000.0
    bid = m.get("bid")
    ask = m.get("ask")
    with _raw_lock:
        buf = _raw_ticks.setdefault(aid, [])
        if buf:
            last = buf[-1]
            if ms < last[0]:
                ms = last[0]
            if ms == last[0] and px == last[1]:
                return  # the same quote delivered for another candle size
        buf.append((ms, px, bid, ask))
        if len(buf) > RAW_TICK_MAX:
            del buf[: len(buf) - RAW_TICK_MAX]


def _raw_points(asset, since=None, limit=1000):
    """True quote ticks for an asset as [{time (s), price, bid, ask}], oldest first; [] while fewer than 20 have arrived."""
    aid = _mood_active_id(asset)
    if aid is None:
        return []
    with _raw_lock:
        buf = list(_raw_ticks.get(aid, []))
    if len(buf) < 20:
        return []
    if since:
        buf = [b for b in buf if b[0] / 1000.0 > since]
    buf = buf[-limit:]
    out = []
    for ms, px, bid, ask in buf:
        p = {"time": ms / 1000.0, "price": px}
        if bid is not None:
            p["bid"] = bid
        if ask is not None:
            p["ask"] = ask
        out.append(p)
    return out

# ---------------- traders mood (IQ Option's buy/sell "sentiment" bar) ----------------
# IQ's websocket pushes `traders-mood-changed` per asset (instrument turbo-option): the share of traders currently on CALL. The iqair lib stores the
# latest value in api.traders_mood[active_id]; this loop subscribes each streamed asset once, samples that value and keeps a short history so the kernel
# can serve it (/mood) and record it. MOOD_VALUE_IS=put flips the reading if IQ's value turns out to be the PUT share on your account.
MOOD_POLL_SEC = 5.0
MOOD_HIST_MAX = 2000
MOOD_VALUE_IS = os.environ.get("MOOD_VALUE_IS", "call").lower()
# IQ publishes mood PER INSTRUMENT (the website bar follows the instrument you trade); the iqair lib only subscribes turbo-option and drops the
# instrument name, which can leave a flat 50%. We subscribe all of these, keep the raw message per (active_id, instrument) and prefer in this order
# (MOOD_INSTRUMENT=<name> forces one; see /mood_raw to compare with the website).
MOOD_INSTRUMENTS = ["binary-option", "turbo-option", "blitz-option", "digital-option"]
# The forex / CFD / crypto chart has its own BUY/SELL bar (a different crowd from the binary HIGHER/LOWER one). The instrument names IQ uses for it are not confirmed, so several candidates are subscribed;
# whichever answers shows up in /mood_raw and as "margin" in /mood. It never feeds the binary reading (_mood_pick) - ind.mood() is unchanged.
MOOD_MARGIN_INSTRUMENTS = ["marginal-forex", "marginal-cfd", "marginal-crypto", "forex", "cfd", "crypto"]
MOOD_INSTRUMENT = os.environ.get("MOOD_INSTRUMENT", "auto").lower()
_mood_hist = {}     # normalized ticker -> [(ts_sec, call_share 0..1)]
_mood_subbed = set()  # (id(client), active_id, instrument)
_mood_raw = {}      # (active_id, instrument) -> (value, ts, raw_msg)
_mood_lock = threading.Lock()

try:
    from iqair.ws.client import WebsocketClient as _WSC
    _orig_publish = _WSC._publish_event

    def _publish_with_mood(self, message):
        try:
            if isinstance(message, dict) and message.get("name") == "candle-generated":
                _raw_tick(message.get("msg") or {})
            if isinstance(message, dict) and message.get("name") == "traders-mood-changed":
                m = message.get("msg") or {}
                aid = m.get("asset_id")
                if aid is not None and m.get("value") is not None:
                    with _mood_lock:
                        _mood_raw[(aid, str(m.get("instrument") or "turbo-option"))] = (m.get("value"), time.time(), m)
        except Exception:  # noqa: BLE001
            pass
        return _orig_publish(self, message)

    _WSC._publish_event = _publish_with_mood
except Exception as _exc:  # noqa: BLE001
    print(f"[sidecar] mood raw capture unavailable: {_exc}")


def _mood_active_id(ticker):
    if OP_code is None:
        return None
    canon = _canonical_ticker(ticker) or ticker
    return OP_code.ACTIVES.get(canon)


def _mood_subscribe(aid):
    cl = _client
    if cl is None:
        return
    for ins in MOOD_INSTRUMENTS + MOOD_MARGIN_INSTRUMENTS:
        k = (id(cl), aid, ins)
        if k in _mood_subbed:
            continue
        _mood_subbed.add(k)
        try:
            cl.api.send_websocket_request("subscribeMessage", {
                "name": "traders-mood-changed",
                "params": {"routingFilters": {"instrument": ins, "asset_id": aid}},
            })
        except Exception:  # noqa: BLE001
            _mood_subbed.discard(k)


def _mood_pick(aid):
    """(value 0..1, instrument) preferred reading for an active id, or (None, None)."""
    with _mood_lock:
        # IQ marks a reading "is_valid": false when it has no crowd data for that pair / instrument and sends a flat 0.5: that is NOT a real 50/50, so it is skipped (no reading at all)
        got = {ins: _mood_raw[(aid, ins)] for ins in MOOD_INSTRUMENTS if (aid, ins) in _mood_raw and not (isinstance(_mood_raw[(aid, ins)][2], dict) and _mood_raw[(aid, ins)][2].get("is_valid") is False)}
    if MOOD_INSTRUMENT != "auto" and MOOD_INSTRUMENT in got:
        order = [MOOD_INSTRUMENT]
    else:
        order = [i for i in MOOD_INSTRUMENTS if i in got]
    for ins in order:
        try:
            v = float(got[ins][0])
        except Exception:  # noqa: BLE001
            continue
        if v > 1.0:
            v = v / 100.0
        return min(1.0, max(0.0, v)), ins
    return None, None


def _mood_margin(aid):
    """(call share 0..100, instrument) of the forex / CFD / crypto BUY-SELL bar when IQ has pushed one for this active id, else (None, None). Display / MSL-future only: never mixed into the binary reading."""
    with _mood_lock:
        got = {ins: _mood_raw[(aid, ins)] for ins in MOOD_MARGIN_INSTRUMENTS if (aid, ins) in _mood_raw and not (isinstance(_mood_raw[(aid, ins)][2], dict) and _mood_raw[(aid, ins)][2].get("is_valid") is False)}
    for ins in MOOD_MARGIN_INSTRUMENTS:
        if ins in got:
            try:
                v = float(got[ins][0])
            except Exception:  # noqa: BLE001
                continue
            if v <= 1.0:
                v = v * 100.0
            v = min(100.0, max(0.0, v))
            return round(100.0 - v if MOOD_VALUE_IS == "put" else v, 2), ins
    return None, None


def _mood_sample(ticker):
    """Subscribe (once per client + instrument) and read the latest mood; returns the call share 0..1 or None."""
    if _client is None:
        return None
    aid = _mood_active_id(ticker)
    if aid is None:
        return None
    _mood_subscribe(aid)
    v, _ins = _mood_pick(aid)
    if v is None:
        return None
    return 1.0 - v if MOOD_VALUE_IS == "put" else v


def _mood_record(ticker):
    v = _mood_sample(ticker)
    if v is None:
        return None
    now = time.time()
    key = _norm_key(ticker)
    with _mood_lock:
        h = _mood_hist.setdefault(key, [])
        if not h or h[-1][1] != v or now - h[-1][0] >= 30:
            h.append((now, v))
            if len(h) > MOOD_HIST_MAX:
                del h[: len(h) - MOOD_HIST_MAX]
    return v


def _mood_loop():
    while True:
        time.sleep(MOOD_POLL_SEC)
        if _client is None or not _streamed:
            continue
        for key in list(_streamed):
            try:
                _mood_record(key)
            except Exception:  # noqa: BLE001
                pass


threading.Thread(target=_mood_loop, daemon=True).start()


def _tick_series_for(asset):
    """Returns (points, dataSource) for /tick_stats. points is a list of
    {time (unix seconds, float), price}. Looks up the buffer under the same
    normalized key the capture loop and the stream engine both use."""
    canon = _canonical_ticker(asset) or asset
    key = _norm_key(asset)
    with _tick_lock:
        buf = _tick_buffers.get(key) or _tick_buffers.get(_norm_key(canon)) or []
        points = [{"time": ts / 1000.0, "price": p} for ts, p in buf]
    return points


def _watch_reaper():
    """Stop streams the OS stopped asking about (asset switch, closed watch
    rows) so websocket subscriptions stay bounded."""
    while True:
        time.sleep(60)
        if _client is None or not _watch:
            continue
        now = time.time()
        stale = [t for t, ts in _watch.items() if now - ts > WATCH_TTL]
        over = len(_watch) - WATCH_CAP
        if over > 0:
            oldest = sorted(_watch.items(), key=lambda kv: kv[1])[:over]
            stale += [t for t, _ in oldest if t not in stale]
        for t in stale:
            _watch.pop(t, None)
            was_live = t in _streamed
            _streamed.discard(t)
            if not was_live:
                continue
            try:
                with lock_guard():
                    if _client is not None:
                        _client.stop_candles_stream(_stream_names.pop(t, t), _STREAM_SIZE)
                print(f"[sidecar] stream stopped: {t}")
            except Exception:  # noqa: BLE001
                pass


threading.Thread(target=_watch_reaper, daemon=True).start()

# ---------------- session resume ----------------
# The iqair lib keeps the authenticated session in a module global
# (global_value.SSID) and its connect() takes a FAST ssid path when that slot
# is pre-filled - no password round-trip. Persisting the ssid lets keeper
# respawns / watchdog restarts resume transparently instead of demanding a
# manual re-login. File lives next to the sidecar, chmod 600, never committed.
# Task 58: session dir overridable (docker persists ONLY this dir, not the
# whole /app workdir - a whole-workdir volume shadowed rebuilt images)
SESSION_FILE = os.path.join(
    os.environ.get("SIDECAR_SESSION_DIR") or os.path.dirname(os.path.abspath(__file__)), ".iq_session"
)

try:
    import iqair.global_value as _gv
except Exception:  # noqa: BLE001
    _gv = None


def _save_session(email, balance_mode="PRACTICE"):
    if _gv is None or not getattr(_gv, "SSID", None):
        return
    try:
        with open(SESSION_FILE, "w") as f:
            json.dump({"email": email, "ssid": _gv.SSID, "balance_mode": str(balance_mode or "PRACTICE").upper()}, f)
        os.chmod(SESSION_FILE, 0o600)
        print("[sidecar] session token saved - future respawns will auto-resume")
    except Exception as exc:  # noqa: BLE001
        print(f"[sidecar] session save failed: {exc}")


def _persist_balance_mode(mode):
    """Remember a balance switch made after login (POST /balance_mode): the saved session is what a respawn / restart resumes
    with, and it used to keep the mode from /connect - a follower switched to REAL went back to PRACTICE on the next respawn."""
    try:
        with open(SESSION_FILE) as f:
            saved = json.load(f)
        saved["balance_mode"] = str(mode or "PRACTICE").upper()
        with open(SESSION_FILE, "w") as f:
            json.dump(saved, f)
        os.chmod(SESSION_FILE, 0o600)
    except Exception as exc:  # noqa: BLE001
        print(f"[sidecar] could not persist balance mode: {exc}")


# THE BOOT-RESUME HANG GUARD: the lib's connect() contains
# `while global_value.balance_id == None: pass` - an UNBOUNDED busy-wait
# with NO timeout. If IQ never pushes the balance after the saved ssid is
# injected (half-rotten session at boot), the resume thread spins forever,
# _client stays None, every endpoint 400s "not connected", nothing ever
# settles - and the liveness watchdog deliberately skips that state (it
# only judges when a client EXISTS). Track both session-establishment
# paths (boot auto-resume, manual /connect); the watchdog exits hard when
# one has been pending >90s (legit connect is 20-55s) so the keeper
# restarts and the ssid gets another chance instead of spinning forever.
_resume_pending_since = None
_connect_pending_since = None


def _try_resume_session():
    """Boot-time resume with a few patient retries. A single failure used to mean
    "manual login required" forever: right after a host-wide restart / rebuild IQ
    (or the box) can answer slowly or refuse one early attempt although the saved
    ssid is fine. Three attempts (now, +20 s, +60 s); the saved ssid is never
    deleted by a failed attempt."""
    global _resume_pending_since
    for delay in (0, 20, 60):
        if delay:
            time.sleep(delay)
        if _client is not None:
            return True  # a manual /connect already established a session meanwhile
        if not os.path.exists(SESSION_FILE):
            return False  # nothing saved - nothing to resume
        _resume_pending_since = time.time()
        try:
            if _try_resume_session_inner():
                return True
        finally:
            _resume_pending_since = None
        print(f"[sidecar] session resume attempt failed - {'retrying' if delay != 60 else 'giving up'}")
    return False


def _try_resume_session_inner():
    """Boot-time auto-resume: inject the saved ssid into the lib's global slot
    BEFORE client.connect() so api.connect() sends the ssid over a fresh
    websocket (fast path, no credentials).

    THE WRONG-BALANCE-RESUME FIX: this used to ALWAYS land on PRACTICE. An
    operator trading the REAL account had every sidecar respawn silently
    re-scope the session (and therefore every portfolio.get-positions /
    portfolio.get-history-positions user_balance_id) to the PRACTICE balance
    - from that moment IQ's own books for the REAL trades were unreadable:
    live positions past expiry polled "still awaiting IQ confirmation"
    FOREVER while the trades sat closed on the real account, and nothing
    ever errored because the queries themselves succeeded (they just queried
    the wrong balance). The saved balance mode is now persisted at /connect
    time and restored here, loudly."""
    global _client
    try:
        with open(SESSION_FILE) as f:
            saved = json.load(f)
        ssid = str(saved.get("ssid") or "")
        if not ssid or _gv is None:
            return False
        from iqair.client import IQOptionClient

        _gv.SSID = ssid
        client = IQOptionClient(str(saved.get("email") or ""), "")
        check, reason = client.connect()
        if not check:
            print(f"[sidecar] session resume failed ({reason}) - manual login required")
            return False
        # restore the balance mode the operator actually traded on - default
        # PRACTICE only when the saved session predates this fix
        mode = str(saved.get("balance_mode") or "PRACTICE").upper()
        if mode not in ("PRACTICE", "REAL"):
            mode = "PRACTICE"
        client.change_balance(mode)
        _client = client
        _save_session(str(saved.get("email") or ""), mode)
        threading.Thread(target=_seed_ids_from_init, daemon=True).start()
        if mode == "REAL":
            print("[sidecar] session RESUMED from saved token - balance_mode=REAL (restored)")
        else:
            print("[sidecar] session RESUMED from saved token (no re-login needed) - balance_mode=PRACTICE")
        return True
    except FileNotFoundError:
        return False
    except Exception as exc:  # noqa: BLE001
        print(f"[sidecar] session resume error: {exc}")
        return False


def _session_establishment_watchdog():
    while True:
        time.sleep(5)
        for label, since in (
            ("boot session resume", _resume_pending_since),
            ("manual /connect", _connect_pending_since),
        ):
            if since is not None and time.time() - since > 90:
                print(f"[sidecar] WATCHDOG: {label} stuck >90s (lib connect busy-wait, "
                      f"IQ not answering) - restarting process to retry the session")
                _hard_exit(1)


threading.Thread(target=_session_establishment_watchdog, daemon=True).start()


def _ws_health_monitor():
    """On a dead websocket every lib call silently pays a FULL re-login
    inside the lock (20-55s each - that is what made /price time out while
    /health stayed green). Detect a dead socket proactively and exit hard:
    the keeper respawns in ~5s and the saved ssid auto-resumes.

    TWO detectors, because a websocket dies in TWO ways:
      1. flag-drop (on_close/on_error fired) - the classic check_connect()
         read below catches it in ~30s.
      2. HALF-OPEN socket (TCP alive, IQ silently stopped answering) - the
         flag NEVER drops (see the liveness bookkeeping comment), which is
         exactly how a session rotted for hours in production while every
         portfolio poll burned its max_wait. The verdict below catches it:
         lookups being attempted with zero successful IQ responses for 2min
         = rotten, regardless of what the flag claims."""
    dead = 0
    time.sleep(45)  # let boot resume / first login settle
    while True:
        time.sleep(10)
        if _client is None:
            dead = 0
            continue
        try:
            alive = bool(_client.check_connect())
        except Exception:  # noqa: BLE001
            alive = False
        dead = dead + 1 if not alive else 0
        if dead >= 3:
            print("[sidecar] WATCHDOG: websocket dead ~30s - restarting for auto-resume")
            _hard_exit(1)
        rotten, why = _session_watchdog_verdict(time.time(), True, _iq_last_ok, _iq_last_attempt)
        if rotten:
            print(f"[sidecar] WATCHDOG: iq session rotten ({why}; ws flag says connected "
                  f"- half-open socket) - restarting for auto-resume")
            _hard_exit(1)


threading.Thread(target=_ws_health_monitor, daemon=True).start()


# ---- the chart must be the instrument the option is sold on ----
# IQ sells some options on a machine-made OTC price under the PLAIN name: ticker "USDSGD", instrument name "front.USDSGD-OTC". Orders already used that option id, but the
# candles / prices came from the library's 2018 ACTIVES table, where USDSGD is the REAL market (id 892): the OS analysed one price and traded another. For those names the
# option id now wins in ACTIVES too. A name the table never had (ATOMUSD, USDCOP) was right all along. Real pairs are left alone.
_otc_marks = set()     # names the owner marked as OTC in the kernel's OTC map (sent along with GET /assets)
_chart_moved = {}      # ticker -> [old id, option id], for the kernel (it sets the candles of the other instrument aside)


def _option_groups(init):
    for group in ("turbo", "binary", "blitz"):
        table = init.get(group) if isinstance(init, dict) else None
        for aid, active in ((table or {}).get("actives") or {}).items():
            if isinstance(active, dict):
                yield group, aid, active


def _active_ticker(active):
    return active.get("ticker") or str(active.get("name", "")).split(".")[-1]


_chart_kept = set()    # sold BOTH as the real market and as OTC under one name: the plain name is the real one, the OTC one is "<name>-OTC"
_option_names = {}     # ticker -> what IQ calls its options, e.g. "turbo 76 front.EURUSD-OTC*; turbo 1861 front.EURUSD-op" (* = the one this OS uses)
_MAJORS = ("USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD")


def _is_major(t):
    t = str(t or "").upper()
    return len(t) == 6 and t[:3] in _MAJORS and t[3:] in _MAJORS


def _use_option_charts(init):
    """One name, one instrument - for the chart AND the order. IQ may list a ticker twice in the same table (EURUSD: the real market and front.EURUSD-OTC, id 76); "the last one read" used to
    decide which was bought. Only OTC listed -> the chart moves to the OTC instrument. Both listed -> the plain name is the REAL market (unless the owner marked it OTC; a major pair never is)
    and the OTC one is reachable as <name>-OTC. Safe to call again and again."""
    if OP_code is None or not isinstance(init, dict):
        return
    seen = {}
    for group, aid, active in _option_groups(init):
        t = _active_ticker(active)
        try:
            aid = int(aid)
        except (TypeError, ValueError):
            continue
        if t and not _is_otc_ticker(t):
            seen.setdefault(t, []).append((group, aid, str(active.get("name", "")), bool(active.get("enabled"))))
    for t, rows in seen.items():
        twin = OP_code.ACTIVES.get(t + "-OTC") or _digital_ids.get(t + "-OTC")
        marked = t.upper() in _otc_marks
        otc = {aid for _g, aid, name, _e in rows if _is_otc_ticker(name) or aid == twin}
        real = [r for r in rows if r[1] not in otc]
        if marked and not otc:  # the owner says OTC and IQ's names do not contradict it
            otc, real = {r[1] for r in rows}, []
        use_otc = bool(otc) and not _is_major(t) and (marked or not real)  # a real one that is switched off right now (DAX in the evening) is still the real one
        for group in ("turbo", "binary", "blitz"):
            table = _asset_ids_by_group[group]
            mine = [r[1] for r in rows if r[0] == group and (r[1] in otc) == use_otc]
            other = [r[1] for r in rows if r[0] == group and (r[1] in otc) != use_otc]
            if mine:
                table[t] = mine[-1]
            elif other:
                table.pop(t, None)  # this group only sells the other instrument: never buy that under this name
            side = [r[1] for r in rows if r[0] == group and r[1] in otc]
            if side and not use_otc:
                table.setdefault(t + "-OTC", side[-1])
        used = set(table_id for table_id in (_asset_ids_by_group[g].get(t) for g in ("turbo", "binary", "blitz")) if table_id is not None)
        _option_names[t] = "; ".join(f"{g} {aid} {name}{'' if en else ' (off)'}{'*' if aid in used else ''}" for g, aid, name, en in rows)
        old = OP_code.ACTIVES.get(t)
        if not use_otc:
            if otc:
                _chart_kept.add(t)
                if old in otc and real:  # the table only knew the OTC id under this name
                    OP_code.ACTIVES.setdefault(t + "-OTC", old)
                    OP_code.ACTIVES[t] = old = real[-1][1]
                if _asset_ids.get(t) in otc:
                    if old is not None and old not in otc:
                        _asset_ids[t] = old
                    elif real:
                        _asset_ids[t] = real[-1][1]
            continue
        aid = [r[1] for r in rows if r[1] in otc][-1]
        _asset_ids[t] = aid
        if old == aid:
            continue
        if old is not None:
            OP_code.ACTIVES.setdefault(t + "-REAL", old)  # first: the library looks names up BY id and its message loop dies on an id without a name. The real chart stays readable as USDSGD-REAL.
        OP_code.ACTIVES[t] = aid
        if old is not None:
            _chart_moved[t] = [old, aid]
            key = _norm_key(t)
            _streamed.discard(key)       # the running stream is the other instrument: the next price touch subscribes again
            _stream_names.pop(key, None)
            _prices_cache.pop(t, None)
            with _tick_lock:
                _tick_buffers.pop(key, None)
            print(f"[sidecar] chart of {t}: {old} -> {aid} ({_option_names[t]})")
    _add_long_names(init)


def _add_long_names(init):
    """IQ's digital list calls a market "USDNGN-OTC" / "XAUUSD-op"; its binary, turbo and blitz tables call the same one USDNGN / GC=F and keep the long spelling in the instrument name ("front.USDNGN-OTC").
    Without the long spelling in those tables a binary order on "USDNGN-OTC" was not found there and went out as a DIGITAL option."""
    rows = [(g, aid, _active_ticker(a), str(a.get("name", "")).split(".", 1)[-1].strip()) for g, aid, a in _option_groups(init)]
    tickers = {t for _g, _i, t, _n in rows}
    for group, aid, _t, name in rows:
        if name and name not in tickers and name.upper().endswith(("-OTC", "-OP")):
            try:
                _asset_ids_by_group[group][name] = int(aid)
            except (TypeError, ValueError):
                continue


def _sched(active):
    """An option's opening windows as [[open, close], ...] in epoch seconds; None when IQ sends none. Both spellings IQ uses are read: [open, close] and {"open":, "close":}."""
    out = []
    for w in (active or {}).get("schedule") or []:
        try:
            a, b = (w["open"], w["close"]) if isinstance(w, dict) else (w[0], w[1])
            a, b = int(a), int(b)
        except (KeyError, IndexError, TypeError, ValueError):
            continue
        if b > a > 0:
            out.append([a, b])
    return sorted(out) or None


def _option_schedules(init):
    """ticker -> opening windows of the instrument this OS buys under that name (a doubled name has other hours for its OTC twin), from the first option group that has them"""
    out = {}
    for group, aid, active in _option_groups(init):
        t = _active_ticker(active)
        used = _asset_ids_by_group[group].get(t)
        if t and t not in out and (used is None or str(used) == str(aid)):
            w = _sched(active)
            if w:
                out[t] = w
    return out


def _blitz_rows(init):
    """/assets rows for IQ's blitz table: open flag and payout, read the same way as the turbo / binary ones. A missing payout stays None."""
    out = []
    table = init.get("blitz") if isinstance(init, dict) else None
    for active in ((table or {}).get("actives") or {}).values():
        if not isinstance(active, dict):
            continue
        t = active.get("ticker") or str(active.get("name", "")).split(".")[-1]
        if not t:
            continue
        pay = None
        try:
            pay = (100.0 - float(active["option"]["profit"]["commission"])) / 100.0
        except (KeyError, TypeError, ValueError):
            pass
        out.append({"ticker": t, "category": "blitz", "is_open": bool(active.get("enabled")) and not bool(active.get("is_suspended")), "payout": pay})
    return out


def _seed_ids_from_init():
    """Best-effort build of the ticker -> active_id map from the turbo/binary
    init table right after connect, so the first trade already resolves fast.
    Also seeds the library's stale 2018 static ACTIVES table with real ids."""
    try:
        data = _client.get_all_init_v2()
        for option in ("turbo", "binary"):
            actives = (data or {}).get(option, {}).get("actives", {})
            for aid, active in actives.items():
                t = active.get("ticker") or str(active.get("name", "")).split(".")[-1]
                try:
                    aidi = int(aid)
                except (TypeError, ValueError):
                    continue
                _asset_ids[t] = aidi
                _asset_ids_by_group[option][t] = aidi
        # blitz: NOT merged into _asset_ids (the shared/legacy namespace) -
        # only into its own group table, same reasoning as the turbo/binary
        # split above. Whether the raw initialization-data payload actually
        # carries a "blitz" key alongside "turbo"/"binary" is unconfirmed
        # (the iqair library never reads one) - this is a no-op if it doesn't.
        blitz_actives = (data or {}).get("blitz", {}).get("actives", {})
        for aid, active in blitz_actives.items():
            t = active.get("ticker") or str(active.get("name", "")).split(".")[-1]
            try:
                aidi = int(aid)
            except (TypeError, ValueError):
                continue
            _asset_ids_by_group["blitz"][t] = aidi
        if OP_code is not None:
            for t, aid in _asset_ids.items():
                OP_code.ACTIVES.setdefault(t, aid)
        _use_option_charts(data)
        print(f"[sidecar] blitz active_id map: {len(_asset_ids_by_group['blitz'])} tickers" + ("" if _asset_ids_by_group["blitz"] else " (none - init payload may not carry a separate blitz table; blitz orders will fall back to turbo/binary ids)"))
        if OP_code is not None:
            for t, aid in _asset_ids.items():
                if t not in OP_code.ACTIVES:
                    OP_code.ACTIVES[t] = aid
        print(f"[sidecar] active_id map ready: {len(_asset_ids)} tickers")
    except Exception as exc:  # noqa: BLE001
        print(f"[sidecar] active_id map deferred (will build lazily): {exc}")
    # digital underlyings in the same background sweep: one fast round trip,
    # and it is the ONLY group the metadata-based scan below may miss when
    # the account has instruments exclusively as digital options
    try:
        dig = _client.get_digital_underlying_list_data()
        for item in (dig or {}).get("underlying", []):
            t = item.get("underlying")
            aid = item.get("active_id")
            if t and aid is not None:
                try:
                    _digital_ids[t] = int(aid)
                except (TypeError, ValueError):
                    pass
        print(f"[sidecar] digital id map ready: {len(_digital_ids)} tickers")
    except Exception as exc:  # noqa: BLE001
        print(f"[sidecar] digital id map deferred: {exc}")
    _reindex_norm()


def _resolve_active_id(ticker):
    """ticker -> IQ numeric active_id. Cached map first, one-shot live scan of
    the turbo/binary init table on miss, seeded static table last. Returns
    None only when the account truly has no such instrument - NEVER sends a
    null active_id to the broker."""
    # right after /connect the seed thread may still be in flight - give it
    # a moment instead of failing the first trade with "not an instrument"
    deadline = time.time() + 8
    while not _asset_ids and _client is not None and time.time() < deadline:
        time.sleep(0.2)
    if ticker in _asset_ids:
        return _asset_ids[ticker]
    _reindex_norm()
    canon = _alias_ticker(ticker, _asset_ids, _asset_norm)
    if canon is not None:
        return _asset_ids[canon]
    if _client is None:
        return None
    try:
        data = _client.get_all_init_v2()
        for option in ("turbo", "binary"):
            actives = (data or {}).get(option, {}).get("actives", {})
            for aid, active in actives.items():
                t = active.get("ticker") or str(active.get("name", "")).split(".")[-1]
                try:
                    aidi = int(aid)
                except (TypeError, ValueError):
                    continue
                _asset_ids[t] = aidi
                _asset_ids_by_group[option][t] = aidi
        for aid, active in (data or {}).get("blitz", {}).get("actives", {}).items():
            t = active.get("ticker") or str(active.get("name", "")).split(".")[-1]
            try:
                aidi = int(aid)
            except (TypeError, ValueError):
                continue
            _asset_ids_by_group["blitz"][t] = aidi
        _use_option_charts(data)
    except Exception:  # noqa: BLE001
        pass
    if ticker in _asset_ids:
        return _asset_ids[ticker]
    _reindex_norm()
    canon = _alias_ticker(ticker, _asset_ids, _asset_norm)
    if canon is not None:
        return _asset_ids[canon]
    if OP_code is not None:
        v = OP_code.ACTIVES.get(ticker)
        if isinstance(v, int):
            _asset_ids[ticker] = v
            return v
    return None


# Fallback order per requested group for _resolve_active_id_for_group: tried
# in order after the requested group itself comes up empty for a ticker.
# turbo/binary mirror each other (the original account-availability
# fallback). blitz has no confirmed id-sharing relationship with turbo/binary
# (reverse-engineered from a single captured trade - see the big comment on
# _asset_ids_by_group) but is the same short-duration options family, so
# turbo is tried first as the most plausible fallback, then binary.
_GROUP_FALLBACKS = {
    "turbo": ("binary",),
    "binary": ("turbo",),
    "blitz": ("turbo", "binary"),
}


_last_opt_rescan = 0.0


def _rescan_option_ids(force=False):
    """Re-read the turbo/binary/blitz init tables into the per-group maps. The maps are built once at connect, so an instrument that was closed/absent then (gold outside its hours) stays missing until this runs; _resolve_active_id skips its own rescan whenever the SAME ticker exists in the shared map (as a CFD/static entry), which is exactly gold's case."""
    global _last_opt_rescan
    if _client is None or (not force and time.time() - _last_opt_rescan < 20):
        return
    _last_opt_rescan = time.time()
    try:
        data = _client.get_all_init_v2()
        for option in ("turbo", "binary", "blitz"):
            for aid, active in ((data or {}).get(option, {}).get("actives", {}) or {}).items():
                t = active.get("ticker") or str(active.get("name", "")).split(".")[-1]
                try:
                    aidi = int(aid)
                except (TypeError, ValueError):
                    continue
                _asset_ids_by_group[option][t] = aidi
                if option != "blitz":
                    _asset_ids[t] = aidi
        _use_option_charts(data)
        _reindex_norm()
    except Exception:  # noqa: BLE001
        pass


def _resolve_active_id_for_group(ticker, group):
    """Group-aware variant of _resolve_active_id, for the /trade buy path
    ONLY - see the big comment on _asset_ids_by_group above for why this
    exists. `group` is "turbo", "binary", or "blitz" (the group the caller
    actually wants to trade). Returns (active_id, resolved_group) where
    resolved_group may be a DIFFERENT group when the account only carries
    this ticker there (mirroring the existing turbo<->digital account
    fallback already in the /trade handler) - the caller must adjust the
    duration validation/labeling to match resolved_group, not the one it
    asked for. Returns (None, None) when the account has this ticker in
    NONE of the groups tried."""
    fallbacks = _GROUP_FALLBACKS.get(group, ())
    groups_to_try = (group,) + fallbacks
    # piggyback on _resolve_active_id's own seed-wait + lazy live rescan (it
    # populates _asset_ids_by_group as a side effect now) before concluding
    # none of the groups has this ticker
    if not any(ticker in _asset_ids_by_group.get(g, {}) for g in groups_to_try):
        _resolve_active_id(ticker)
    _have = lambda: any((ticker in _asset_ids_by_group.get(g, {})) or any(a in _asset_ids_by_group.get(g, {}) for a in _TICKER_ALTS.get(str(ticker or "").strip().upper(), ())) or (_alias_ticker(ticker, _asset_ids_by_group.get(g, {}), _asset_norm) in _asset_ids_by_group.get(g, {})) for g in groups_to_try)
    _spelled = lambda: any(_norm_key(n) == _norm_key(ticker) for g in groups_to_try for n in _asset_ids_by_group.get(g, {}))
    if not _have() and not _spelled():
        _rescan_option_ids()
    for g in groups_to_try:
        table = _asset_ids_by_group.get(g, {})
        if ticker in table:
            return table[ticker], g
        canon = _alias_ticker(ticker, table, _asset_norm)
        if canon is not None and canon in table:
            return table[canon], g
        # "GOLD"/"XAUUSD" exist in the shared map as other instruments, so the alias above can name one this group does not carry: try the options spelling (XAUUSD-op) directly
        for alt in _TICKER_ALTS.get(str(ticker or "").strip().upper(), ()):
            if alt in table:
                return table[alt], g
        key = _norm_key(ticker)
        for name, aid in table.items():  # other spellings of a long name: XAUUSD-OP, USDNGN_otc
            if _norm_key(name) == key:
                return aid, g
    return None, None


def _resolve_digital_id(ticker):
    """ticker -> active_id for the DIGITAL option group. Cached map first,
    then one fast live scan of the digital underlying list."""
    if ticker in _digital_ids:
        return _digital_ids[ticker]
    if _client is None:
        return None
    try:
        dig = _client.get_digital_underlying_list_data()
        for item in (dig or {}).get("underlying", []):
            t = item.get("underlying")
            aid = item.get("active_id")
            if t and aid is not None:
                try:
                    _digital_ids[t] = int(aid)
                except (TypeError, ValueError):
                    pass
    except Exception:  # noqa: BLE001
        pass
    _reindex_norm()
    canon = _alias_ticker(ticker, _digital_ids, _digital_norm)
    return _digital_ids[canon] if canon is not None else None


def _buy_digital_spot(amount, ticker, direction, expiry_minutes):
    """Digital-option spot (ATM) buy through iqair's buy_digital_spot, which
    resolves a REAL tradable instrument id server-side. iqair's low-level
    buy_digital() takes a pre-built instrument id + index - calling it with a
    ticker/direction crashed with int('put') - so it is never used here.
    Returns (True, order_id) or (False, reason)."""
    if direction not in ("call", "put"):
        return False, "direction must be call or put"
    fn = getattr(_client, "buy_digital_spot", None)
    if not callable(fn):
        return False, "iqair client has no buy_digital_spot"
    try:
        res = fn(ticker, float(amount), direction, int(max(1, expiry_minutes)), max_wait_sec=25)
    except Exception as exc:  # noqa: BLE001
        print(f"[sidecar] digital buy error: {ticker}: {exc}")
        return False, f"digital buy failed: {exc}"
    if res == -1:
        return False, "invalid direction"
    if isinstance(res, tuple) and len(res) == 2:
        ok, data = bool(res[0]), res[1]
        if ok:
            print(f"[sidecar] digital buy ok: {ticker} x {amount} {direction} {expiry_minutes}m -> order {data}")
        else:
            print(f"[sidecar] digital buy rejected: {ticker}: {data}")
        return ok, data
    return False, str(res)


def _reconcile_recent_open(active_id, amount, direction, symbol=None, max_age_sec=120):
    """Task 58 (P1): best-effort scan of open option positions for a just-placed
    order matching this buy (instrument, amount, direction, opened within the
    last 2 minutes). Returns the broker order id or None. Used after a buyv3
    answer timeout: no ack does NOT mean the order wasn't placed, and a blind
    retry (each attempt carries a fresh req_id, so there is no idempotency)
    can DOUBLE the position. Any failure here = None (honest unknown)."""
    names = {symbol} if symbol else set()
    try:
        for t, aid in (_asset_ids or {}).items():
            if aid == active_id:
                names.add(t)
                names.add(t.replace("-OTC", ""))
    except Exception:  # noqa: BLE001
        pass
    now_ms = time.time() * 1000
    for itype in ("binary-option", "turbo-option", "digital-option"):
        try:
            ok, data = _client.get_positions(itype, max_wait_sec=6)
        except Exception:  # noqa: BLE001
            continue
        if not (ok and isinstance(data, dict)):
            continue
        for item in data.get("positions", []) or []:
            try:
                instr = str(item.get("instrument_id") or "")
                if names and instr and instr not in names:
                    continue
                opened = float(item.get("open_time") or item.get("created") or 0)
                if opened <= 0:
                    continue
                opened_ms = opened if opened > 1e12 else opened * 1000
                if now_ms - opened_ms > max_age_sec * 1000:
                    continue
                inv = float(item.get("invest_sum") or item.get("amount") or item.get("sum") or 0)
                if amount and inv and abs(inv - float(amount)) > 1e-9:
                    continue
                d = str(item.get("direction") or "").lower()
                if direction and d and d not in (direction.lower(), "buy" if direction == "call" else "sell"):
                    continue
                oid = item.get("id") or item.get("external_id") or item.get("position_id")
                if oid is not None:
                    return str(oid)
            except Exception:  # noqa: BLE001
                continue
    return None


# ---- BROKER CLOCK ----------------------------------------------------------------------------------------------------------------------------
# IQ expires a turbo/binary option on a minute boundary decided by ITS clock, not this machine's, so the kernel needs to know how far apart the two are. The websocket's timeSync
# stream carries the server's timestamp; this sampler notes the local time each time it CHANGES. A sample is (server stamp - local time at receipt) = true offset minus the network
# delay, so the HIGHEST recent sample is the one with the least delay = the best estimate. Served on GET /clock (works before /connect: serverMs is then null).
_clk_lock = threading.Lock()
_clk_samples = []      # (local_ts, offset_ms) newest last
_clk_last_raw = None
_clk_changes = 0
_last_buy_timing = {}  # filled by _buy_fast: when the order LEFT (broker ms), how long the broker took to answer

def _clock_sampler():
    global _clk_last_raw, _clk_changes
    while True:
        try:
            c = _client
            if c is not None:
                ts = c.api.timesync.server_timestamp  # seconds (float) of the last timeSync message
                if ts is not None and ts != _clk_last_raw:
                    _clk_last_raw = ts
                    _clk_changes += 1
                    if _clk_changes >= 3:  # the first values are the library's own initial guess, not a server stamp
                        now = time.time()
                        with _clk_lock:
                            _clk_samples.append((now, ts * 1000.0 - now * 1000.0))
                            cut = now - 120
                            while _clk_samples and _clk_samples[0][0] < cut:
                                _clk_samples.pop(0)
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.02)

threading.Thread(target=_clock_sampler, daemon=True).start()

def _clock_offset_ms():
    """broker clock minus this machine's clock (ms), or None before there is a usable sample"""
    with _clk_lock:
        if not _clk_samples:
            return None
        return max(o for _, o in _clk_samples)

def _broker_now_ms():
    off = _clock_offset_ms()
    return None if off is None else time.time() * 1000.0 + off


def _buy_fast(amount, active_id, direction, expiry_minutes, symbol=None, expired_epoch=None):
    """Direct buyv3 order with a pre-resolved active_id: ONE websocket round
    trip, no per-order init re-scan. Mirrors iqair's _buy_once response wait.
    Returns (True, order_id, expired_unix | None) or (False, reason, None).
    `expired` is the broker-computed expiration echoed in the open-option
    response (minute-boundary aligned - the REAL settlement second)."""
    req_id = f"iqos-{int(time.time() * 1000)}"
    _client.api.buy_multi_option = {}
    _client.api.buy_successful = None
    sent_local = time.time()
    _last_buy_timing.clear()
    _last_buy_timing.update({"sentServerMs": _broker_now_ms(), "viaRawExpiry": bool(expired_epoch)})
    if expired_epoch:
        # the kernel's entry planner chose the exact expiry (a minute boundary on the BROKER's clock) - send it as is instead of letting the library derive one from the second it runs at
        _client.api.buyv3_by_raw_expired(amount, active_id, direction, "turbo", int(expired_epoch), req_id)
    else:
        _client.api.buyv3(amount, active_id, direction, expiry_minutes, req_id)
    deadline = time.time() + 10
    resp = None
    while time.time() < deadline:
        resp = (_client.api.buy_multi_option or {}).get(req_id)
        if isinstance(resp, dict) and (resp.get("id") is not None or resp.get("message")):
            break
        time.sleep(0.02)
    _last_buy_timing["rttMs"] = round((time.time() - sent_local) * 1000.0)
    if not isinstance(resp, dict):
        print(f"[sidecar] buy timeout: {active_id} x {amount} ({expiry_minutes}m)")
        # Task 58 (P1): a timeout is NOT a rejection - the websocket round-trip
        # may have completed server-side after our 10s wait, and req_id is
        # unique per attempt so a retry would be a brand-new order (double-
        # submit risk). Reconcile first: if the order actually landed, return
        # it as a success; otherwise fail with an explicit DO-NOT-RETRY state.
        landed = _reconcile_recent_open(active_id, amount, direction, symbol)
        if landed is not None:
            print(f"[sidecar] buy timeout RECONCILED: order {landed} landed despite the timeout")
            return True, landed, None
        return False, "broker did not answer the order in time - order state UNKNOWN, do NOT blind-retry (check the IQ trades page first)", None
    if resp.get("id") is None:
        msg = resp.get("message") or "rejected"
        print(f"[sidecar] buy rejected: {active_id} x {amount}: {msg}")
        return False, str(msg), None
    print(f"[sidecar] buy ok: active_id {active_id} x {amount} {direction} {expiry_minutes}m -> order {resp['id']}")
    expired = resp.get("expired")
    try:
        expired = int(expired) if expired else None
    except (TypeError, ValueError):
        expired = None
    return True, resp["id"], expired


def _buy_blitz(amount, active_id, direction, duration_sec, profit_percent=80):
    """Blitz-option order: NOT supported by the iqair library at all (it only
    knows "blitz-option" as a label for reading portfolio/history, never for
    placing one - see the big comment on this in the /trade handler below),
    so this sends the raw "binary-options.open-option" v2.0 websocket
    request directly via _client.api, the same underlying call buyv3() makes
    for turbo/binary, bypassing the library's buyv3() wrapper (which only
    ever sets option_type_id to 1 or 3).

    Body shape and field names (user_balance_id, active_id, option_type_id,
    direction, expired, refund_value, price, expiration_size, profit_percent)
    are copied EXACTLY from a real captured blitz trade (HAR+console capture,
    2026-10-19) - option_type_id 12 is what IQ Option's own web client sent
    for a blitz order; expiration_size is the blitz duration in SECONDS (not
    minutes - blitz durations are sub-minute). This is reverse-engineered
    from a single sample, not from any documented API, so treat it as
    best-effort: a rejection here may mean a field this capture didn't
    exercise (e.g. an unsupported duration_sec) rather than a real "asset
    unavailable".

    profit_percent: THE SERVER REJECTS THE ORDER WITHOUT IT ("mandatory field
    OpenOptionRequestV2.ProfitPercent is not found") - confirmed live
    (2026-10-19). It's the displayed payout percentage (e.g. 87 for +87%),
    which the real web client reads off its own live quote stream before
    building the request - this sidecar has no equivalent live blitz payout
    feed, so the caller (the /trade handler, which gets it from the kernel's
    own best-estimate payout) is expected to pass the real current number;
    the 80 default here is only a last-resort fallback and may not match
    what IQ Option is actually quoting right now for this active_id.

    THE RATE-CHANGE REJECTION ("The option has not been purchased because of
    the profit rate change"): confirmed live (2026-10-19) that this fires
    even with a plausible, recently-correct profit_percent - blitz quotes
    move fast enough that IQ Option's own server validates the submitted
    rate against whatever it's quoting at the literal instant it processes
    the order. This sidecar has no live blitz quote feed to read a
    guaranteed-fresh rate from (unlike the real web client, which has the
    chart component's own live subscription open), so some rate-change
    rejections are expected even when profit_percent is a good estimate -
    the same race a human clicking "buy" on IQ Option's own site would
    occasionally hit. One immediate retry (fresh request_id, same
    profit_percent) is the practical mitigation: by the time it resends, the
    rate has very likely settled onto whatever the estimate already
    reflects.

    Returns (True, order_id, expired_unix | None) or (False, reason, None) -
    same contract as _buy_fast()."""

    def _attempt():
        req_id = f"iqos-blitz-{int(time.time() * 1000)}"
        _client.api.buy_multi_option = {}
        _client.api.buy_successful = None
        now_server = _client.api.timesync.server_timestamp
        expired_at = int(now_server) + int(duration_sec)
        body = {
            "user_balance_id": int(_gv.balance_id),
            "active_id": int(active_id),
            "option_type_id": 12,
            "direction": str(direction).lower(),
            "expired": expired_at,
            "refund_value": 0,
            "price": amount,
            "expiration_size": int(duration_sec),
            "profit_percent": int(round(profit_percent)),
        }
        msg = {"name": "binary-options.open-option", "version": "2.0", "body": body}
        _client.api.send_websocket_request("sendMessage", msg, req_id)
        deadline = time.time() + 10
        resp = None
        while time.time() < deadline:
            resp = (_client.api.buy_multi_option or {}).get(req_id)
            if isinstance(resp, dict) and (resp.get("id") is not None or resp.get("message")):
                break
            time.sleep(0.15)
        return resp

    resp = _attempt()
    if not isinstance(resp, dict):
        print(f"[sidecar] blitz buy timeout: {active_id} x {amount} ({duration_sec}s)")
        return False, "broker did not answer the blitz order in time - order state UNKNOWN, do NOT blind-retry (check the IQ trades page first)", None
    if resp.get("id") is None:
        msg_text = str(resp.get("message") or "rejected")
        if "profit rate" in msg_text.lower():
            print(f"[sidecar] blitz buy rate-race rejection, retrying once: {active_id} x {amount}: {msg_text}")
            resp = _attempt()
            if not isinstance(resp, dict):
                return False, "broker did not answer the blitz retry in time - order state UNKNOWN, do NOT blind-retry (check the IQ trades page first)", None
            if resp.get("id") is None:
                msg_text = str(resp.get("message") or "rejected")
                print(f"[sidecar] blitz buy rejected (after retry): {active_id} x {amount}: {msg_text}")
                return False, msg_text, None
        else:
            print(f"[sidecar] blitz buy rejected: {active_id} x {amount}: {msg_text}")
            return False, msg_text, None
    print(f"[sidecar] blitz buy ok: active_id {active_id} x {amount} {direction} {duration_sec}s -> order {resp['id']}")
    expired = resp.get("expired")
    try:
        expired = int(expired) if expired else None
    except (TypeError, ValueError):
        expired = None
    return True, resp["id"], expired


# ---------------- settlement lookup engine (moved OUT of Handler) ----------------
#
# THE WHY: /order_result is the kernel's ONLY authoritative settlement input
# ("wait for IQ to report back"). Three independent failure modes used to make
# it return {"found": false} forever for trades IQ had long since closed:
#   1. LOCK STARVATION - the handler ran inside the global iqair bus lock,
#      behind candle/price/trade traffic, so the kernel's HTTP poll timed out
#      before the response ever left (silent null -> "keep waiting" -> 11h+).
#      The route now runs under _portfolio_lock (see its comment) with the
#      kernel polling at a 30s budget.
#   2. WRONG BALANCE SCOPE - a respawned sidecar used to auto-resume on
#      PRACTICE while the operator traded REAL; every portfolio query scoped
#      to the wrong user_balance_id and came back healthy-but-empty (fixed in
#      _try_resume_session; /order_debug below exists to prove/disprove any
#      remaining scope mismatch in one call).
#   3. SILENT ROW-SHAPE MISSES - ids arriving float-ized (14425223607.0),
#      pnl figures arriving as strings ("−10.40") or under a different key
#      were each enough to skip a row that was literally in the response.
#      _norm_id/_num below close those classes, and a matched CLOSED row with
#      no parseable pnl now returns an explicit pnl_unreadable verdict (the
#      kernel settles it flat under a loud reconciliation alert) instead of
#      silently looping forever.


def _norm_id(v):
    """String-normalize an id-ish field: ints, digit strings, and floats that
    are really ints (JSON parsers hand large ids back as 14425223607.0 more
    often than anyone would like) all collapse onto one comparable form."""
    if v is None:
        return None
    if isinstance(v, bool):
        return None
    if isinstance(v, (int,)):
        return str(v)
    if isinstance(v, float):
        return str(int(v)) if v.is_integer() else str(v)
    s = str(v).strip()
    try:
        f = float(s)
        if f.is_integer():
            return str(int(f))
    except (TypeError, ValueError):
        pass
    return s


def _num(v):
    """Coerce a broker numeric field that may arrive as int, float, a string
    ("-10.40", unicode minus, thousands separators) - or garbage. Returns a
    float or None; never raises."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v) if v == v and v not in (float("inf"), float("-inf")) else None
    if isinstance(v, str):
        t = v.strip().replace("\u2212", "-").replace(",", "")
        if not t:
            return None
        try:
            return float(t)
        except ValueError:
            return None
    return None


_FX_CODES = set("USD EUR GBP JPY CHF AUD NZD CAD SEK NOK DKK PLN CZK HUF TRY ZAR MXN SGD HKD CNH THB INR BRL COP CLP PEN IDR PHP MYR KRW NGN EGP PKR BDT ILS RUB ARS UAH".split())
_margin_last = {}  # family -> its last good list
_margin_tried = {}  # family -> when its list was last asked for on its own


def _margin_list_ok(family, tickers):
    """The library keeps every "underlying-list" answer in ONE slot, so a late answer to another question can end up as the CFD list. Tell them apart by
    their names: only the CFD list has exchange tickers (USNDAQ100:N, AAPL:US); forex is pairs of six letters."""
    tickers = [str(t) for t in tickers]
    if not tickers:
        return False
    colon = sum(":" in t for t in tickers)
    fx = sum(t[:3].upper() in _FX_CODES and t[3:6].upper() in _FX_CODES for t in tickers)
    if family == "cfd":
        return colon > 0
    if family == "forex":
        return fx * 2 > len(tickers)
    return colon == 0 and fx * 2 <= len(tickers)


def _load_margin(family, wait=10.0, tries=2, every=60.0):
    """Ask IQ for one margin list (forex / cfd / crypto) on its own. Call with the lock held. Returns {ticker: info} or None."""
    now = time.time()
    if now - _margin_tried.get(family, 0) < every:
        return None
    _margin_tried[family] = now
    api = getattr(_client, "api", None)
    ask = getattr(api, "get_marginal_underlying_list", None)
    if not callable(ask):
        return None
    for _ in range(tries):
        api.underlying_list_data = None
        ask(f"marginal-{family}-instruments")
        end = time.time() + wait
        while time.time() < end:
            data = api.underlying_list_data
            if data is None:
                time.sleep(0.05)
                continue
            items = [i for i in (data.get("items") or []) if isinstance(i, dict) and (i.get("ticker") or i.get("name"))] if isinstance(data, dict) else []
            if not _margin_list_ok(family, [i.get("ticker") or i.get("name") for i in items]):
                api.underlying_list_data = None  # the answer to another question: keep waiting for ours
                continue
            t = time.time()
            out = {}
            for i in items:
                sched = [x for x in (i.get("schedule") or []) if isinstance(x, dict)]
                is_open = any((x.get("open") or 0) < t < (x.get("close") or 0) for x in sched) and not i.get("is_suspended", False)
                out[i.get("ticker") or i.get("name")] = {"id": i.get("active_id"), "is_open": is_open, "schedule": sched, "payout": None}
            _keep_margin_ids(family, out)
            print(f"[sidecar] {family} list read on its own: {len(out)} instruments")
            return out
    print(f"[sidecar] IQ did not send its {family} list")
    return None


def _keep_margin_ids(family, entries):
    for t, info in entries.items():
        try:
            aid = int(info["id"])
        except (TypeError, ValueError, KeyError):
            continue
        _margin_ids[family][t] = aid
        _asset_ids.setdefault(t, aid)
        if OP_code is not None:
            OP_code.ACTIVES.setdefault(t, aid)


MARGIN_MODES = ("forex", "crypto", "stock", "index", "commodity", "cfd")


def _margin_family(mode):
    """IQ has three margin products: forex, crypto, and cfd (indices, stocks and commodities all sit in cfd)."""
    return mode if mode in ("forex", "crypto") else "cfd"


def _buy_margin(asset, margin, direction, leverage, family, sl_pct=None):
    """Market order on a margin instrument. IQ wants buy / sell (not call / put) and its stop-loss as a loss in dollars, so the stop given in percent of the
    price becomes margin x leverage x percent. The dollar form is the only one seen in real IQ traffic. The take-profit is NOT sent (never confirmed for
    CFDs): iqOS watches it itself. Returns (ok, order id or reason)."""
    side = "buy" if direction in ("call", "buy", "long") else "sell"
    leverage = int(float(leverage))
    stop = None
    try:
        pct = float(sl_pct) if sl_pct is not None else 0.0
    except (TypeError, ValueError):
        pct = 0.0
    if pct > 0:
        loss = min(margin * leverage * pct / 100.0, margin * 0.95)  # IQ closes at the full margin anyway
        stop = {"type": "pnl", "value": f"-{max(0.01, loss):.2f}"}
    ids = _margin_ids.get(family, {})
    active_id = ids.get(asset)
    if active_id is None:
        up = str(asset).upper()
        active_id = next((v for k, v in ids.items() if k.upper() == up), None)
    place = getattr(getattr(_client, "api", None), f"place_marginal_{family}_market_order", None)
    if active_id is None or not callable(place):
        # the instrument table is not read yet: the library's own call looks the ticker up first (slow)
        fn = getattr(_client, f"buy_{family}_market", None)
        if not callable(fn):
            return False, f"iqair client has no {family} buy method"
        return fn(asset, side, margin, leverage, stop_loss=stop)
    _client.api.margin_order_placed_id = None
    place(side=side, instrument_active_id=active_id, leverage=leverage, margin=margin, is_margin_isolated=True, stop_loss=stop, take_profit=None, keep_position_open=False)
    start_t = time.time()
    while _client.api.margin_order_placed_id is None:
        if time.time() - start_t >= 20:
            return False, "no answer from IQ within 20 s - CHECK the IQ trades page before sending again (the order may have landed)"
        time.sleep(0.05)
    got = _client.api.margin_order_placed_id
    return (True, got) if isinstance(got, int) else (False, got)


def _order_result_payload(body):
    """Authoritative broker-side outcome for a placed order - NOT a price
    quote compared against strike/entry ourselves. Walks the same unified
    portfolio endpoints get_digital_position() already uses (get_positions()
    for still-open, then get_position_history_v2() once IQ has closed it out)
    and reports IQ's own pnl - this is what "wait for IQ to report back"
    means: we ask the broker what actually happened instead of inferring
    win/loss from a fetched candle/stream price."""
    order_id_raw = body.get("order_id")
    if order_id_raw is None:
        return _err("order_id required")
    _note_iq_attempt()  # a settlement poll = live demand for IQ's books
    order_id_norm = _norm_id(order_id_raw)
    order_id_str = str(order_id_raw)
    mode = (body.get("mode") or "turbo").lower()
    wait = min(float(body.get("max_wait_sec", 6)), 20)
    types = (
        ["digital-option", "turbo-option", "binary-option"]
        if mode.startswith("digital")
        else ["blitz-option", "turbo-option", "binary-option"]
        if mode.startswith("blitz")
        else ["binary-option", "turbo-option"]
        if mode.startswith("binary")
        else [f"marginal-{_margin_family(mode)}"]
        if mode in MARGIN_MODES
        else ["turbo-option", "binary-option", "digital-option"]
    )

    def _row_matches(item):
        for key in ("id", "external_id", "position_id", "order_id"):
            if _norm_id(item.get(key)) == order_id_norm:
                return True
        raw_event = item.get("raw_event") or {}
        for value in raw_event.values():
            if isinstance(value, dict):
                for oid in value.get("order_ids", []) or []:
                    if _norm_id(oid) == order_id_norm:
                        return True
        return False

    def _row_outcome(item):
        status = item.get("status")
        if status == "open":
            return {"status": "open"}
        # pnl extraction ladder: pnl -> pnl_net -> close_profit - invest.
        # Every broker figure goes through _num(): a perfectly readable
        # "-10.40" STRING used to be treated as no-pnl-at-all and the row
        # skipped - forever, on every poll.
        pnl = _num(item.get("pnl"))
        if pnl is None:
            pnl = _num(item.get("pnl_net"))
        if pnl is None:
            invest = _num(item.get("invest"))
            close_profit = _num(item.get("close_profit"))
            if close_profit is not None and invest is not None:
                pnl = close_profit - invest
        out = {"status": "closed", "close_reason": item.get("close_reason")}
        if pnl is not None:
            out["pnl"] = pnl
        else:
            # THE UNREADABLE-PNL VERDICT: IQ's own row matched and says the
            # trade is closed, but no field carried a number we could read.
            # Returning found:true + pnl_unreadable lets the kernel settle
            # the position FLAT under a loud reconciliation alert instead of
            # silently polling this same row forever.
            out["pnl_unreadable"] = True
            out["row_keys"] = sorted(k for k in item.keys() if k != "raw_event")
        # THE FAKE-EXIT BUG: the kernel used to record exit_price = entry_price
        # for every broker-settled trade (we only forwarded pnl), so the
        # History tab's Exit column never matched IQ's own trades page. IQ's
        # settled rows carry the settlement quote under `close_quote` -
        # pass it through when present; the kernel sanity-bands it before use.
        for k in ("close_quote", "close_price", "closeprice", "closePrice"):
            v = _num(item.get(k))
            if v is not None and v > 0:
                out["close_price"] = v
                break
        for k in ("close_time", "closetime", "closeTime"):
            v = _num(item.get(k))
            if v is not None and v > 1e9:
                # unix seconds expected; tolerate ms payloads
                out["close_time"] = v / 1000 if v > 1e12 else v
                break
        return out

    # THE DRIFT BUG this fixes: get_positions() is IQ's LIVE/OPEN-positions
    # stream. A row for an order that just crossed its expiry second can show
    # up there with a non-"open" status AND a close_profit/pnl already - but
    # that number can be a PROVISIONAL read. Every CLOSED verdict comes
    # exclusively from get_position_history_v2(), IQ's authoritative settled-
    # trade record; get_positions() is only a fast "still genuinely open" read.
    history_page_size = 100
    history_max_pages = 5  # up to the 500 most-recent closed positions per instrument type

    # Distinguish "we genuinely asked IQ and it said no" from "every lookup
    # call itself failed" (session expired, network blip, rate limit) - both
    # used to collapse into the same {"found": false}, which looks IDENTICAL
    # to "IQ hasn't closed it yet" on the kernel side.
    any_lookup_ok = False
    pages_fetched = 0

    def _find_in_history(itype: str):
        nonlocal any_lookup_ok, pages_fetched
        for page in range(history_max_pages):
            try:
                ok2, data2 = _client.get_position_history_v2(
                    itype, history_page_size, page * history_page_size, max_wait_sec=wait
                )
            except Exception:  # noqa: BLE001
                ok2, data2 = False, None
            if ok2:
                any_lookup_ok = True
            if not (ok2 and isinstance(data2, dict)):
                break
            pages_fetched += 1
            rows = data2.get("positions", []) or []
            for item in rows:
                if _row_matches(item):
                    outcome = _row_outcome(item)
                    if outcome.get("status") == "open":
                        continue  # history row still showing open - not a verdict
                    if "pnl" in outcome or outcome.get("pnl_unreadable"):
                        return outcome
            if len(rows) < history_page_size:
                break  # reached the end of IQ's available history
        return None

    verdict = {"found": False, "status": "unknown"}
    for itype in types:
        try:
            ok, data = _client.get_positions(itype, max_wait_sec=wait)
        except Exception:  # noqa: BLE001
            ok, data = False, None
        if ok:
            any_lookup_ok = True
        if ok and isinstance(data, dict):
            for item in data.get("positions", []) or []:
                if _row_matches(item) and item.get("status") == "open":
                    verdict = {"found": True, "status": "open", "instrument_type": itype}
                    break
        if verdict.get("found"):
            break
        outcome = _find_in_history(itype)
        if outcome is not None:
            verdict = {"found": True, "instrument_type": itype, **outcome}
            break
    if not verdict.get("found") and not any_lookup_ok:
        # every get_positions()/get_position_history_v2() call across every
        # instrument type failed outright (likely an expired/broken IQ
        # session) - surface that as a real error, distinct from a genuine
        # not-found-yet.
        verdict = {"found": False, "status": "unknown", "error": "all broker lookups failed (session/network)"}
    if any_lookup_ok:
        _note_iq_ok()  # at least one IQ call demonstrably answered - session alive
    try:
        bid = int(_gv.balance_id) if _gv is not None and getattr(_gv, "balance_id", None) is not None else "?"
    except Exception:  # noqa: BLE001
        bid = "?"
    print(
        f"[sidecar] order_result {order_id_str} ({mode}): "
        f"{verdict.get('status', 'unknown')}{'/' + str(verdict.get('instrument_type')) if verdict.get('found') else ''} "
        f"pnl={verdict.get('pnl', 'n/a')} pages={pages_fetched} balance={bid}"
    )
    return _ok(verdict)


def _order_debug_payload(body):
    """THE settlement diagnostic: for one order id (optional), report what IQ
    ACTUALLY returns per instrument type - row counts, the newest rows' id-ish
    fields, whether the target matched, which calls failed, and the balance id
    every query was scoped to. One call answers "why is my live binary stuck
    awaiting confirmation": wrong balance scope, empty history, or a row whose
    id/pnl shape we miss - no more guesswork in docker logs."""
    order_id_raw = body.get("order_id")
    order_id_norm = _norm_id(order_id_raw) if order_id_raw is not None else None
    wait = min(float(body.get("max_wait_sec", 4)), 10)
    _note_iq_attempt()
    types = ["binary-option", "turbo-option", "digital-option", "blitz-option"]
    try:
        bid = int(_gv.balance_id) if _gv is not None and getattr(_gv, "balance_id", None) is not None else None
    except Exception:  # noqa: BLE001
        bid = None
    try:
        uid = None
        try:
            prof = _client.get_profile()
            if isinstance(prof, dict) and prof.get("user_id"):
                uid = int(prof["user_id"])
        except Exception:  # noqa: BLE001
            uid = None
        if uid is None:
            uid = getattr(getattr(_client, "api", None).profile, "user_id", None) if _client is not None else None
    except Exception:  # noqa: BLE001
        uid = None
    report = {}
    for itype in types:
        entry = {}
        try:
            ok, data = _client.get_positions(itype, max_wait_sec=wait)
            entry["positions_ok"] = bool(ok)
            if ok:
                _note_iq_ok()
            rows = data.get("positions", []) if ok and isinstance(data, dict) else []
            entry["open_rows"] = len(rows)
        except Exception as exc:  # noqa: BLE001
            entry["positions_ok"] = False
            entry["positions_error"] = str(exc)[:200]
            rows = []
        pages = 0
        hist_rows = []
        hist_ok = False
        hist_error = None
        for page in range(2):
            try:
                ok2, data2 = _client.get_position_history_v2(itype, 50, page * 50, max_wait_sec=wait)
            except Exception as exc:  # noqa: BLE001
                hist_error = str(exc)[:200]
                break
            if not (ok2 and isinstance(data2, dict)):
                if not hist_ok:
                    hist_error = "no/!dict response"
                break
            hist_ok = True
            _note_iq_ok()
            pages += 1
            hist_rows.extend(data2.get("positions", []) or [])
            if len(data2.get("positions", []) or []) < 50:
                break
        entry["history_ok"] = hist_ok
        entry["history_pages"] = pages
        entry["history_rows"] = len(hist_rows)
        if hist_error:
            entry["history_error"] = hist_error
        matched = None
        for item in hist_rows:
            if order_id_norm is not None:
                hit = any(_norm_id(item.get(k)) == order_id_norm for k in ("id", "external_id", "position_id", "order_id"))
                raw_event = item.get("raw_event") or {}
                if not hit and isinstance(raw_event, dict):
                    for value in raw_event.values():
                        if isinstance(value, dict) and any(_norm_id(o) == order_id_norm for o in value.get("order_ids", []) or []):
                            hit = True
                            break
                if hit:
                    matched = {k: item.get(k) for k in ("id", "external_id", "position_id", "status", "pnl", "close_profit", "invest", "close_quote", "close_reason") if k in item}
                    break
        entry["matched"] = matched
        # id-shape sample: the newest 5 closed rows so a field-rename or
        # float-ized id is visible at a glance
        entry["sample_ids"] = [
            {k: item.get(k) for k in ("id", "external_id", "position_id", "status") if k in item}
            for item in hist_rows[:5]
        ]
        report[itype] = entry
    return _ok({"order_id": order_id_raw, "balance_id": bid, "user_id": uid, "types": report})


def _ok(data=None):
    body = {"ok": True}
    if data:
        body.update(data)
    return body


def _err(msg):
    return {"ok": False, "error": str(msg)}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # quiet
        pass

    def _assets_payload(self):
        """GET /assets body - built OUTSIDE the global lock. Serves the cached
        instrument table instantly; on miss fetches the account metadata
        (up to ~95s) while /trade, /candles and /balance stay responsive.
        Rows: {ticker, category, is_open, payout}; the fetch also fills the
        ticker -> active_id map used by the fast trade path."""
        global _assets_cache, _assets_fetching
        now = time.time()
        if _assets_cache and now - _assets_cache[1] < 1800:
            return _ok({"assets": _assets_cache[0], "live": True, "cached": True, "chart_moved": sorted(_chart_moved), "chart_kept": sorted(_chart_kept), "option_names": _option_names})
        if not _assets_fetching:
            _assets_fetching = True
            try:
                # NOTE: must use OUR client - iqair.agent.tools.get_client()
                # is a different, unconnected instance.
                # Task 58 (P2): this lib call used to run OUTSIDE the lock -
                # concurrent iqair calls clobber the lib's shared response
                # slots (see /prices' own comment), so a metadata fetch racing
                # a locked /candles//trade could corrupt BOTH responses. The
                # metadata sweep can take up to ~95s, so it waits with the
                # standard timeout and the caller's own 1800s cache keeps it
                # rare.
                with lock_guard():
                    meta = dict(_client.get_asset_metadata() or {})
                    # a margin list that did not come, or came under the wrong name, is asked for again; failing that the last good one stays
                    for fam in ("forex", "cfd", "crypto"):
                        if not _margin_list_ok(fam, meta.get(fam) or {}):
                            got = _load_margin(fam, every=0.0)
                            meta[fam] = got or _margin_last.get(fam) or {}
                        if meta.get(fam):
                            _margin_last[fam] = meta[fam]
                rows = []
                for cat, entries in (meta or {}).items():
                    if not isinstance(entries, dict):
                        continue
                    for ticker, info in entries.items():
                        is_open = bool((info or {}).get("is_open", False)) if isinstance(info, dict) else False
                        pay = None
                        if isinstance(info, dict) and info.get("payout") is not None:
                            try:
                                pay = float(info["payout"])
                            except (TypeError, ValueError):
                                pay = None
                        if isinstance(info, dict) and info.get("id") is not None:
                            try:
                                _asset_ids[ticker] = int(info["id"])
                                if cat == "digital":
                                    _digital_ids[ticker] = int(info["id"])
                                if cat in _margin_ids:
                                    _margin_ids[cat][ticker] = int(info["id"])
                            except (TypeError, ValueError):
                                pass
                        rows.append({"ticker": ticker, "category": cat, "is_open": is_open, "payout": pay, "schedule": _sched(info) if cat == "digital" else None})
                # blitz has its own table in the same init answer the library just read (it only returns turbo and binary from it)
                init = getattr(_client.api, "api_option_init_all_result_v2", None)
                rows.extend(_blitz_rows(init))
                _use_option_charts(init)
                hours = _option_schedules(init)
                for r in rows:
                    if r["category"] in ("turbo", "binary", "blitz") and r["ticker"] in hours:
                        r["schedule"] = hours[r["ticker"]]
                if rows:
                    # seed the library's stale 2018 static table with real ids:
                    # fixes /candles + /price validation for OTC/new tickers too
                    if OP_code is not None:
                        for t, aid in _asset_ids.items():
                            if t not in OP_code.ACTIVES:
                                OP_code.ACTIVES[t] = aid
                    _use_option_charts(init)
                    # non-fatal cache write: if the bus is stuck we still
                    # return the freshly fetched rows, just uncached
                    if _lock.acquire(timeout=LOCK_WAIT_TIMEOUT):
                        try:
                            _assets_cache = (rows, now)
                        finally:
                            _lock.release()
                    print(f"[sidecar] asset table cached: {len(rows)} rows, {len(_asset_ids)} active_ids")
            except Exception as exc:  # noqa: BLE001
                print(f"[sidecar] asset metadata fetch failed: {exc}")
            finally:
                _assets_fetching = False
        if _assets_cache:
            return _ok({"assets": _assets_cache[0], "live": True, "cached": True, "chart_moved": sorted(_chart_moved), "chart_kept": sorted(_chart_kept), "option_names": _option_names})
        if OP_code is not None:
            # static universe from the library's symbol table (no payout info)
            return _ok({"assets": [{"ticker": k, "category": None, "is_open": None, "payout": None} for k in OP_code.ACTIVES.keys()], "live": False})
        return _ok({"assets": [], "live": False})

    def _send(self, obj, code=200):
        raw = json.dumps(obj, default=str).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.send_header("access-control-allow-origin", "*")
        self.end_headers()
        self.wfile.write(raw)

    def _body(self):
        length = int(self.headers.get("content-length") or 0)
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            return {}

    # ---------------- GET ----------------

    def do_GET(self):
        global _client
        path, _, query = self.path.partition("?")
        params = {k: unquote(v) for k, v in (p.split("=", 1) for p in query.split("&") if "=" in p)}  # "US30%3AN" -> "US30:N"

        if path == "/followers" and not FOLLOWER_ROLE:
            return self._send(_ok({"followers": _followers_listing()}))

        if path == "/health":
            connected = _client is not None
            # the honest session view: flag + the liveness bookkeeping the
            # watchdogs act on. The kernel logs this on settlement-poll
            # streaks so "sidecar busy or down" becomes a precise diagnosis.
            now = time.time()
            ws_flag_ok = False
            try:
                ws_flag_ok = bool(_client.check_connect()) if connected else False
            except Exception:  # noqa: BLE001
                ws_flag_ok = False
            return self._send(_ok({
                "connected": connected,
                "assets_mapped": len(_asset_ids),
                "session": {
                    "ws_flag": ws_flag_ok,
                    "last_iq_ok_age_sec": (now - _iq_last_ok) if _iq_last_ok else None,
                    "last_iq_attempt_age_sec": (now - _iq_last_attempt) if _iq_last_attempt else None,
                    "portfolio_lock_held_sec": (now - _portfolio_held_since) if _portfolio_held_since else None,
                    "bus_lock_held_sec": (now - _held_since) if _held_since else None,
                    "resume_pending_sec": (now - _resume_pending_since) if _resume_pending_since else None,
                    "connect_pending_sec": (now - _connect_pending_since) if _connect_pending_since else None,
                },
            }))

        if path == "/clock":
            # the broker's clock: serverMs = IQ's time right now (None until a timeSync sample exists), offsetMs = broker minus this machine, localMs = this machine
            off = _clock_offset_ms()
            now_ms = time.time() * 1000.0
            return self._send(_ok({"serverMs": (now_ms + off) if off is not None else None, "localMs": now_ms, "offsetMs": off, "samples": len(_clk_samples)}))

        if _client is None:
            return self._send(_err("not connected - POST /connect first"), 400)

        if path == "/assets":
            # served OUTSIDE the global lock on purpose: the metadata
            # round-trip can take IQ ~95s and must never block /trade,
            # /candles or /balance (lock queuing made orders feel dead)
            marks = {t.strip().upper() for t in params.get("otc", "").split(",") if t.strip()}
            if marks - _otc_marks:
                _otc_marks.update(marks)
                try:
                    _use_option_charts(getattr(_client.api, "api_option_init_all_result_v2", None))
                except Exception as exc:  # noqa: BLE001
                    print(f"[sidecar] option charts not updated: {exc}")
            return self._send(self._assets_payload())

        if path == "/price":
            # STREAM FIRST: the freshest price straight from the websocket
            # candle table in RAM - no lock, no round-trip, never blocks and
            # keeps flowing even while /candles or /trade hold the bus. The
            # locked round-trip fallback below only runs before the stream
            # has seeded (first ~2s after connect / asset switch).
            asset = params.get("asset", "EURUSD")
            canon = _canonical_ticker(asset) or asset
            if OP_code is not None and canon not in OP_code.ACTIVES:
                return self._send(_err(f"unknown asset {asset}"), 400)
            _touch_watch(canon)
            sp = _stream_price(canon)
            if sp is not None:
                return self._send(_ok({"asset": asset, "price": sp, "src": "stream"}))
            # fallback: get_financial_information round-trip (busy-waits in
            # the lib). SHORT lock wait - a price poll must never queue
            # behind a 240-bar candle pull; the kernel retries in 4s.
            _note_iq_attempt()
            try:
                with lock_guard(PRICE_WAIT):
                    active_id = OP_code.ACTIVES.get(canon, canon) if OP_code is not None else canon
                    # iqair 1.0.0: returns the payload directly (no ok-wrapper)
                    data = _client.get_financial_information(active_id)
                    if isinstance(data, list) and data:
                        data = data[0]
                    price = None
                    try:
                        price = float(data["ask"]["price"])  # mid-ish quote
                    except Exception:  # noqa: BLE001
                        try:
                            price = float(data.get("price"))
                        except Exception:  # noqa: BLE001
                            pass
                    if price is None:
                        return self._send(_err("no price in response"), 502)
                    _note_iq_ok()
                    return self._send(_ok({"asset": asset, "price": price, "src": "roundtrip"}))
            except SidecarBusy:
                return self._send(_err("iqair bus busy - retry shortly"), 503)
            except Exception as exc:  # noqa: BLE001
                return self._send(_err(exc), 500)

        if path == "/tick_stats":
            # Raw buffered price observations for the randomness-audit tool
            # (descriptive statistics only - see the capture-loop comment
            # above for exactly what this does and does not capture).
            asset = params.get("asset", "EURUSD")
            canon = _canonical_ticker(asset) or asset
            if OP_code is not None and canon not in OP_code.ACTIVES:
                return self._send(_err(f"unknown asset {asset}"), 400)
            _touch_watch(canon)  # ensure the stream (and capture loop) is running
            try:
                lim = max(50, min(5000, int(float(params.get("limit", 1000)))))
            except Exception:  # noqa: BLE001
                lim = 1000
            try:
                since = float(params.get("since", 0)) or None
            except Exception:  # noqa: BLE001
                since = None
            points = _raw_points(canon, since, lim)
            source = "quotes"
            if not points:
                points = _tick_series_for(asset)
                source = "sampled"
            return self._send(_ok({"asset": asset, "points": points, "pollSec": TICK_POLL_SEC, "source": source}))

        if path == "/mood_raw":
            # debug: every raw traders-mood value IQ pushed for this asset, per instrument - compare with the website bar
            asset = params.get("asset", "EURUSD")
            canon = _canonical_ticker(asset) or asset
            aid = _mood_active_id(canon)
            if aid is None:
                return self._send(_err(f"unknown asset {asset}"), 400)
            _touch_watch(canon)
            _mood_subscribe(aid)
            with _mood_lock:
                raw = {ins: {"value": _mood_raw[(aid, ins)][0], "ageSec": round(time.time() - _mood_raw[(aid, ins)][1], 1), "msg": _mood_raw[(aid, ins)][2]} for ins in MOOD_INSTRUMENTS + MOOD_MARGIN_INSTRUMENTS if (aid, ins) in _mood_raw}
            return self._send(_ok({"asset": asset, "activeId": aid, "raw": raw, "subscribed": [i for i in MOOD_INSTRUMENTS + MOOD_MARGIN_INSTRUMENTS if (id(_client), aid, i) in _mood_subbed], "valueIs": MOOD_VALUE_IS, "forced": MOOD_INSTRUMENT}))

        if path == "/mood_batch":
            # many pairs in ONE call (the kernel's sweep): subscribes each pair once, returns its latest reading + a short history. Does not arm price streaming (cheap).
            out = {}
            for asset in [a.strip() for a in params.get("assets", "").split(",") if a.strip()][:120]:
                canon = _canonical_ticker(asset) or asset
                if OP_code is None or canon not in OP_code.ACTIVES:
                    continue
                v = _mood_record(canon)
                with _mood_lock:
                    hist = list(_mood_hist.get(_norm_key(canon), []))[-20:]
                if v is None and hist:
                    v = hist[-1][1]
                _aid = _mood_active_id(canon)
                _fx = _mood_margin(_aid)[0] if _aid is not None else None
                out[asset] = {"call": None if v is None else round(v * 100, 2), "margin": _fx, "ts": hist[-1][0] if hist else None, "history": [[round(ts, 1), round(x * 100, 2)] for ts, x in hist]}
            return self._send(_ok({"moods": out, "valueIs": MOOD_VALUE_IS}))

        if path == "/mood":
            # IQ Option "traders mood": share of traders on CALL vs PUT for the asset, latest + short history
            asset = params.get("asset", "EURUSD")
            canon = _canonical_ticker(asset) or asset
            if OP_code is not None and canon not in OP_code.ACTIVES:
                return self._send(_err(f"unknown asset {asset}"), 400)
            _touch_watch(canon)  # arms the stream so the mood loop keeps sampling this asset
            v = _mood_record(canon)
            with _mood_lock:
                hist = list(_mood_hist.get(_norm_key(canon), []))[-600:]
            if v is None and hist:
                v = hist[-1][1]
            return self._send(_ok({
                "asset": asset,
                "call": None if v is None else round(v * 100, 2),
                "put": None if v is None else round((1 - v) * 100, 2),
                "ts": hist[-1][0] if hist else None,
                "history": [[round(ts, 1), round(x * 100, 2)] for ts, x in hist],
                "valueIs": MOOD_VALUE_IS,
                "instrument": _mood_pick(_mood_active_id(canon))[1] if _mood_active_id(canon) is not None else None,
                "margin": (lambda m: {"buy": m[0], "sell": None if m[0] is None else round(100 - m[0], 2), "instrument": m[1]})(_mood_margin(_mood_active_id(canon)) if _mood_active_id(canon) is not None else (None, None)),
            }))

        if path == "/balance":
            # short lock wait: balance is polled on a 15s cadence, missing
            # one poll is harmless - blocking the bus for it is not
            _note_iq_attempt()
            try:
                with lock_guard(PRICE_WAIT):
                    bal = _client.get_balance()
                    try:
                        mode = _client.get_balance_mode()
                    except Exception:  # noqa: BLE001
                        mode = None
                    _note_iq_ok()
                    return self._send(_ok({"amount": bal, "mode": mode}))
            except SidecarBusy:
                return self._send(_err("iqair bus busy - retry shortly"), 503)
            except Exception as exc:  # noqa: BLE001
                return self._send(_err(exc), 500)

        try:
            with lock_guard():
                if path == "/candles":
                    asset = params.get("asset", "EURUSD")
                    size = int(params.get("size", 300))
                    tf = int(params.get("tf", 60))
                    # optional history window: end=<unix sec> returns candles
                    # ENDING at that second instead of now. This is how the
                    # kernel fetches EXPIRY QUOTES - the broker's own price at
                    # an option's expiration moment - for real-world settlement.
                    end = int(params.get("end", 0))
                    endtime = end if end > 0 else int(time.time())
                    canon = _canonical_ticker(asset) or asset
                    if OP_code is not None and canon not in OP_code.ACTIVES and ":" in asset:
                        # an exchange ticker lives only in the CFD list, which sometimes is missing from the instrument table
                        _load_margin("cfd")
                        canon = _canonical_ticker(asset) or asset
                    if OP_code is not None and canon not in OP_code.ACTIVES:
                        if ":" in asset and not _margin_ids["cfd"]:
                            return self._send(_err(f"IQ has not sent its CFD list yet, so {asset} is not known - try again in a minute"), 400)
                        return self._send(_err(f"unknown asset {asset}"), 400)
                    # iqair 1.0.0: get_candles(ACTIVES, interval, count, endtime)
                    # returns the candle list directly (no ok-wrapper).
                    _note_iq_attempt()
                    data = _client.get_candles(canon, tf, size, endtime)
                    if isinstance(data, list) and data:
                        _note_iq_ok()
                    candles = [
                        {
                            "time": int(c.get("from", 0)),
                            "to": int(c.get("to", c.get("from", 0) + tf)),
                            "open": float(c.get("open", 0)),
                            "high": float(c.get("max", c.get("high", 0))),
                            "low": float(c.get("min", c.get("low", 0))),
                            "close": float(c.get("close", 0)),
                            "volume": float(c.get("volume", 0)),
                        }
                        for c in data
                        if isinstance(c, dict) and c.get("open") is not None
                    ]
                    candles.sort(key=lambda k: k["time"])
                    return self._send(_ok({"candles": candles}))

            return self._send(_err(f"no GET route {path}"), 404)
        except SidecarBusy:
            return self._send(_err("iqair bus busy - retry shortly"), 503)
        except Exception as exc:  # noqa: BLE001
            return self._send(_err(exc), 500)

    # ---------------- POST ----------------

    def do_POST(self):
        global _client, _connect_pending_since
        # Task 58 (P2): CSRF guard - the CORS * header let ANY visited website
        # POST /connect or /trade against a locally-running sidecar from the
        # operator's browser. Browser-originated calls ALWAYS carry an Origin
        # header; server-to-server callers (the kernel, curl) send none. Only
        # local origins are accepted; everything else is refused before any
        # handler runs. (Docker deployments are internal-network only anyway.)
        origin = (self.headers.get("origin") or "").strip().lower()
        if origin and not origin.startswith(("http://localhost", "http://127.0.0.1", "https://localhost", "https://127.0.0.1")):
            return self._send(_err("cross-origin browser calls are not accepted - use the kernel API"), 403)
        path = self.path.split("?")[0]
        body = self._body()

        if path == "/connect":
            try:
                from iqair.client import IQOptionClient

                email = body.get("email") or ""
                password = body.get("password") or ""
                if not email or not password:
                    return self._send(_err("email and password required"), 400)
                # Drop the previous session's websocket before starting a new
                # one. Its background receive thread otherwise keeps running
                # against the OLD account for a few seconds after _client is
                # reassigned below (connect() for the NEW client already
                # closes whatever websocket IT was holding, but never touches
                # a DIFFERENT client object left over from an earlier login).
                if _client is not None:
                    try:
                        _client.api.close()
                    except Exception:  # noqa: BLE001
                        pass
                # BUG FIX: iqair's IQOptionAPI.connect() reuses a PROCESS-WIDE
                # global_value.SSID cookie when one is already set, instead of
                # doing a fresh username/password login - see api.py: "if
                # global_value.SSID != None: check_ssid = self.send_ssid()
                # ... " and only falls back to get_ssid() (real login) if that
                # stale cookie happens to be rejected. Every earlier connect
                # (this manual flow, or the boot-time session resume) leaves
                # that global SSID set, so logging in with a DIFFERENT
                # account's credentials here silently re-authenticated the
                # OLD account's still-valid SSID instead of the new one - the
                # UI showed "connected" but every balance/profile/position
                # read kept coming from the FORMER account. A manual /connect
                # is an explicit "log in as this account" request, so it must
                # never inherit a stale SSID from whatever was connected
                # before - force a real login by clearing it first.
                try:
                    import iqair.global_value as _gv_connect
                    _gv_connect.SSID = None
                    _gv_connect.balance_id = None
                except Exception:  # noqa: BLE001
                    pass
                client = IQOptionClient(email, password)
                # stamp the establishment guard for the WHOLE connect window:
                # connect() itself AND change_balance() are unbounded-busy-wait
                # round-trips in the lib; if IQ never answers, this thread
                # spins forever with _client still None (invisible to the
                # liveness watchdog). _session_establishment_watchdog exits
                # hard past 90s so the keeper retries the login.
                _connect_pending_since = time.time()
                try:
                    check, reason = client.connect()
                    if not check:
                        return self._send(_err(f"connect failed: {reason}"), 401)
                    mode = (body.get("balance_mode") or "PRACTICE").upper()
                    if mode == "REAL":
                        print("[sidecar] WARNING: connecting with REAL balance at user request")
                    client.change_balance(mode)
                    _client = client
                finally:
                    _connect_pending_since = None
                # persist the ssid AND the balance mode: every future keeper
                # respawn / watchdog restart resumes from them instead of
                # asking for credentials - and resumes on the SAME ledger the
                # operator actually trades (see _try_resume_session's
                # wrong-balance-resume fix)
                _save_session(email, mode)
                # build the ticker -> active_id map in the background so the
                # FIRST trade already takes the fast path (connect replies now)
                threading.Thread(target=_seed_ids_from_init, daemon=True).start()
                return self._send(_ok({"connected": True, "balance_mode": mode}))
            except Exception as exc:  # noqa: BLE001
                return self._send(_err(exc), 500)

        if path in ("/follower_spawn", "/follower_stop", "/follower_forget"):
            if FOLLOWER_ROLE:
                return self._send(_err("a follower process does not manage other followers"), 400)
            fid = str(body.get("id") or "").strip().lower()
            if not _FID_RE.match(fid):
                return self._send(_err("follower id must be 1-40 chars of a-z 0-9 _ -"), 400)
            try:
                if path == "/follower_spawn":
                    return self._send(_ok({"id": fid, "port": _follower_spawn(fid)}))
                if path == "/follower_stop":
                    _follower_stop(fid)
                    return self._send(_ok({"id": fid, "stopped": True}))
                _follower_forget(fid)
                return self._send(_ok({"id": fid, "forgotten": True}))
            except Exception as exc:  # noqa: BLE001
                return self._send(_err(exc), 500)

        if _client is None:
            return self._send(_err("not connected - POST /connect first"), 400)

        if path == "/balance_mode":
            # switch the SAME authenticated session between PRACTICE / REAL
            mode = str(body.get("mode") or "").upper()
            if mode not in ("PRACTICE", "REAL"):
                return self._send(_err("mode must be PRACTICE or REAL"), 400)
            print(f"[sidecar] balance_mode switch requested: -> {mode}")
            try:
                with lock_guard():
                    # fast path: already in the requested mode? get_balance_mode()
                    # is a cheap read, while change_balance() is a slow websocket
                    # round-trip (tens of seconds) - skip it when it is a no-op
                    # so paper -> IQ PRACTICE switches feel instant.
                    try:
                        current = _client.get_balance_mode()
                    except Exception:  # noqa: BLE001
                        current = None
                    amount = None
                    if str(current or "").upper() != mode:
                        _client.change_balance(mode)
                    try:
                        amount = _client.get_balance()
                    except Exception:  # noqa: BLE001
                        amount = None
                _persist_balance_mode(mode)
                if mode == "REAL":
                    print("[sidecar] WARNING: session switched to REAL balance")
                else:
                    print(f"[sidecar] balance mode = {mode} (was {current or 'unknown'})")
                return self._send(_ok({"balance_mode": mode, "amount": amount}))
            except Exception as exc:  # noqa: BLE001
                # silent failures here made practice<->real switches look
                # broken (the UI just saw a timeout) - log them loudly
                print(f"[sidecar] balance_mode switch to {mode} FAILED: {exc}")
                return self._send(_err(exc), 500)

        if path == "/prices":
            # batch watch-list prices - served OUTSIDE the global lock:
            # stream-first RAM reads + a short-wait round-trip scan only for
            # tickers whose stream has not seeded yet. A price poll must
            # never queue behind /candles or /trade (that froze the UI).
            raw = body.get("tickers")
            want = [t for t in (raw if isinstance(raw, list) else []) if isinstance(t, str) and t][:40]
            if not want:
                return self._send(_ok({"prices": {}}))
            now = time.time()
            prices = {}
            missing = []
            for t in want:
                # stream first: RAM read, no lock (also auto-subscribes the
                # ticker so FUTURE polls are pure memory reads)
                canon = _canonical_ticker(t) or t
                if OP_code is not None and canon in OP_code.ACTIVES:
                    _touch_watch(canon)
                    sp = _stream_price(canon)
                    if sp is not None:
                        prices[t] = sp
                        _prices_cache[t] = (sp, now)
                        continue
                hit = _prices_cache.get(t)
                if hit and now - hit[1] < 30:
                    prices[t] = hit[0]
                else:
                    missing.append(t)
            if missing:
                # all iqair calls share the global lock: concurrent
                # candle/price requests would clobber the lib's shared
                # response slots (and a KeyError here would push the
                # lib into its reconnect busy-wait). SHORT wait - a
                # price poll degrades to partial results instead of
                # queueing behind a 240-bar candle pull.
                try:
                    with lock_guard(PRICE_WAIT):
                        # per-call fetch budget: a big visible window must
                        # never hold the bus for tens of seconds (that
                        # starved the 4s active-asset poll into timeouts).
                        # Tickers left unfetched stay uncached - the next
                        # UI poll (8s) continues where this one stopped.
                        _note_iq_attempt()
                        budget = time.time() + 3.0
                        for t in missing:
                            if time.time() > budget:
                                break
                            canon = _canonical_ticker(t) or t
                            if OP_code is not None and canon not in OP_code.ACTIVES:
                                continue
                            try:
                                data = _client.get_candles(canon, 60, 1, int(time.time()))
                                if data and isinstance(data[-1], dict) and data[-1].get("close") is not None:
                                    p = float(data[-1]["close"])
                                    _prices_cache[t] = (p, time.time())
                                    prices[t] = p
                                    _note_iq_ok()
                            except Exception:  # noqa: BLE001
                                pass
                except SidecarBusy:
                    pass  # serve the stream/cache hits we already have
            return self._send(_ok({"prices": prices}))

        # ---- portfolio endpoints: _portfolio_lock, NOT the global bus ----
        # The settlement poll must never queue behind candle/price/trade
        # traffic (that starvation was the silent killer - see the comment on
        # _portfolio_lock). /order_result, /positions, /history and /order_
        # debug share api.positions / api.position_history_v2 response slots,
        # so they serialize among themselves HERE; they touch nothing the
        # global-lock endpoints own.
        if path in ("/order_result", "/positions", "/history", "/order_debug"):
            try:
                with lock_guard_for(_portfolio_lock, PORTFOLIO_WAIT):
                    if path == "/order_result":
                        return self._send(_order_result_payload(body))
                    if path == "/order_debug":
                        return self._send(_order_debug_payload(body))
                    if path == "/positions":
                        itype = body.get("instrument_type") or "turbo-option"
                        _note_iq_attempt()
                        ok, data = _client.get_positions(itype)
                        if ok:
                            _note_iq_ok()
                        return self._send(_ok({"positions": data.get("positions", []) if ok and isinstance(data, dict) else []}))
                    if path == "/history":
                        itype = body.get("instrument_type") or "turbo-option"
                        limit = int(body.get("limit", 20))
                        # iqair 1.0.0 moved position history to the api layer:
                        # api.get_position_history_v2 is a command factory; the
                        # websocket response lands in api.position_history_v2.
                        _client.api.position_history_v2 = None
                        user_id = None
                        _note_iq_attempt()
                        try:
                            prof = _client.get_profile()
                            if isinstance(prof, dict) and prof.get("user_id"):
                                user_id = int(prof["user_id"])
                        except Exception:  # noqa: BLE001
                            user_id = None
                        if user_id is None:
                            try:
                                user_id = int(_client.api.profile.user_id)
                            except Exception:  # noqa: BLE001
                                user_id = None
                        _client.api.get_position_history_v2()(itype, limit, offset=0, user_id=user_id)
                        deadline = time.time() + 10
                        while _client.api.position_history_v2 is None and time.time() < deadline:
                            time.sleep(0.1)
                        raw = _client.api.position_history_v2
                        if raw is None:
                            return self._send(_err("history fetch timed out"), 504)
                        _note_iq_ok()
                        payload = raw.get("body", raw) if isinstance(raw, dict) else raw
                        items = payload.get("positions", payload) if isinstance(payload, dict) else payload
                        return self._send(_ok({"history": items if isinstance(items, list) else []}))
            except SidecarBusy:
                return self._send(_err("portfolio bus busy - retry shortly"), 503)
            except Exception as exc:  # noqa: BLE001
                return self._send(_err(exc), 500)

        try:
            with lock_guard():
                if path == "/disconnect":
                    try:
                        _client.disconnect()
                    finally:
                        _client = None
                    return self._send(_ok())

                if path == "/trade":
                    mode = (body.get("mode") or "turbo").lower()
                    asset = body.get("asset")
                    amount = float(body.get("amount", 0))
                    direction = (body.get("direction") or "call").lower()
                    expiry = int(body.get("expiry_minutes", 1))
                    try:
                        expired_epoch_raw = int(body.get("expired_epoch")) if body.get("expired_epoch") else None
                    except (TypeError, ValueError):
                        expired_epoch_raw = None
                    # blitz is sub-minute - expiry_minutes alone can't express
                    # a 5s/10s/15s/30s duration, so the kernel sends the exact
                    # seconds separately for blitz orders only (see _buy_blitz)
                    expiry_seconds_raw = body.get("expiry_seconds")
                    # blitz-only: see _buy_blitz's profit_percent docstring -
                    # the broker rejects a blitz order outright without this
                    profit_percent_raw = body.get("profit_percent")
                    leverage = body.get("leverage")
                    strike_offset = body.get("strike_offset_pct")
                    expired = None  # broker echo of the real expiration (options family)
                    _last_buy_timing.clear()  # only a turbo/binary buyv3 fills it - never report a previous order's timing
                    if amount <= 0 or not asset:
                        return self._send(_err("asset and positive amount required"), 400)

                    # an order may name the balance it must trade on (copy trading sends the follower's own setting): make sure the
                    # session really is on it BEFORE buying - a cheap read when it already is, a switch (slow) only when it is not.
                    # A follower that silently sat on PRACTICE kept copying with practice money after being set to REAL.
                    want_bal = str(body.get("balance_mode") or "").upper()
                    if want_bal in ("PRACTICE", "REAL"):
                        try:
                            cur_bal = str(_client.get_balance_mode() or "").upper()
                        except Exception:  # noqa: BLE001
                            cur_bal = ""
                        if cur_bal != want_bal:
                            print(f"[sidecar] trade wants balance {want_bal} but the session is on {cur_bal or 'unknown'} - switching first")
                            try:
                                _client.change_balance(want_bal)
                                _persist_balance_mode(want_bal)
                            except Exception as exc:  # noqa: BLE001
                                return self._send(_err(f"could not switch to the {want_bal} balance before trading: {exc}"), 502)
                            try:
                                if str(_client.get_balance_mode() or "").upper() != want_bal:
                                    return self._send(_err(f"the session is still not on the {want_bal} balance - order NOT placed"), 502)
                            except Exception:  # noqa: BLE001
                                pass

                    # ---- options family ----
                    if mode in ("turbo", "binary", "blitz", "digital", "digital-option", "binary-option", "turbo-option", "blitz-option"):
                        # Resolve the ticker across BOTH option families and
                        # route to what the account actually offers. IQ splits
                        # instruments into turbo/binary (buyv3, numeric id)
                        # and digital (server-resolved instrument contracts);
                        # an account may carry a ticker in only one of them.
                        #
                        # BUG FIX: this used to call the single-namespace
                        # _resolve_active_id(asset), which conflates turbo and
                        # binary ids into one dict (binary wins when a ticker
                        # is in both) - so a requested turbo order could
                        # silently buy against a BINARY active_id instead,
                        # which IQ's buyv3 rejects with the generic "asset is
                        # not available" message for every asset, independent
                        # of the requested expiry. _resolve_active_id_for_group
                        # resolves the id from the GROUP the caller actually
                        # asked for, falling back to the other group (and
                        # reporting that fallback via tb_group) only when the
                        # account truly doesn't carry this ticker there.
                        digital_req = mode.startswith("digital")
                        requested_group = "binary" if mode.startswith("binary") else "blitz" if mode.startswith("blitz") else "turbo"
                        tb_id, tb_group = _resolve_active_id_for_group(asset, requested_group)
                        # blitz duration in SECONDS (not minutes - see _buy_blitz).
                        # Falls back to expiry_minutes*60 for any caller that
                        # didn't send expiry_seconds, clamped to something sane.
                        try:
                            blitz_duration_sec = int(expiry_seconds_raw) if expiry_seconds_raw is not None else max(1, expiry) * 60
                        except (TypeError, ValueError):
                            blitz_duration_sec = max(1, expiry) * 60
                        blitz_duration_sec = max(1, min(900, blitz_duration_sec))  # IQ sells blitz up to 15 minutes
                        try:
                            blitz_profit_percent = float(profit_percent_raw) if profit_percent_raw is not None else 80.0
                        except (TypeError, ValueError):
                            blitz_profit_percent = 80.0
                        dig_id = _resolve_digital_id(asset) if digital_req or tb_id is None else None
                        # speak the account's dialect for the actual buy calls
                        # (EURUSD_otc -> EURUSD-OTC etc.) - buy_digital_spot
                        # matches underlying names server-side and buyv3 needs
                        # an id resolved from THIS account's tables
                        # FEED-FAMILY GUARD: a REAL ticker must never be bought as its OTC twin (or the reverse). The id/alias resolution above is dialect-tolerant on purpose, so
                        # refuse the order outright if the instrument it resolved to is on the other side of the real/OTC line from what the caller asked for.
                        _req_asset = asset
                        asset = _canonical_ticker(asset) or asset
                        _owner = None
                        if tb_id is not None:
                            # one id can have two names (USDNGN and USDNGN-OTC): the one on the asked side of the real/OTC line counts
                            _owners = [_t for _t, _v in _asset_ids_by_group.get(tb_group, {}).items() if _v == tb_id]
                            _owner = next((_t for _t in _owners if _is_otc_ticker(_t) == _is_otc_ticker(_req_asset)), _owners[0] if _owners else None)
                        if _is_otc_ticker(_req_asset) != _is_otc_ticker(asset) or (_owner is not None and _is_otc_ticker(_owner) != _is_otc_ticker(_req_asset)):
                            return self._send(_err(f"feed-family mismatch: asked for {_req_asset} but the broker instrument resolved to {_owner or asset} - refusing so a real pair is never traded as OTC (or the reverse)"), 400)
                        if digital_req:
                            if dig_id is not None:
                                check, order_id = _buy_digital_spot(amount, asset, direction, expiry)
                            elif tb_id is not None:
                                # requested digital, account only has turbo/binary -
                                # mode now reflects which group tb_id ACTUALLY
                                # belongs to (tb_group), not a hardcoded "turbo"
                                # that could be wrong half the time
                                check, order_id, expired = _buy_fast(amount, int(tb_id), direction, expiry, symbol=asset)
                                mode = tb_group
                            else:
                                _stem = "".join(c for c in str(asset).upper() if c.isalnum())[:3]
                                _seen = sorted({t for g in _asset_ids_by_group.values() for t in g if _stem and _stem in t.upper()})[:12]
                                _cnt = {g: len(v) for g, v in _asset_ids_by_group.items()}
                                return self._send(_err(f"{asset} is not a digital/turbo/binary instrument on this IQ account (option tables hold {_cnt}; similar tickers there: {_seen or 'none'}; digital map has {len(_digital_ids)})"), 400)
                        else:
                            if tb_id is not None and tb_group == "blitz":
                                # blitz: NOT a buyv3 call at all - see _buy_blitz's
                                # docstring for why (the iqair library has no
                                # blitz support whatsoever, this is a raw,
                                # reverse-engineered websocket request)
                                check, order_id, expired = _buy_blitz(amount, int(tb_id), direction, blitz_duration_sec, blitz_profit_percent)
                                mode = tb_group
                            elif tb_id is not None:
                                # turbo/binary fast path (also the fallback when
                                # a requested blitz order's account only carries
                                # this ticker as turbo/binary, never blitz -
                                # blitz_duration_sec is then reinterpreted as a
                                # whole-minute turbo/binary duration, clamped
                                # into iqOS's existing 1-5min validation range):
                                # resolve the numeric active_id ONCE (cached
                                # account metadata) and send buyv3 directly.
                                # _client.buy() re-scans the whole init table on
                                # EVERY order (slow) and falls back to a stale
                                # 2018 static table that lacks OTC/new tickers
                                # -> active_id null -> server rejection
                                # ("ActiveId is not nullable")
                                # no blitz for this ticker: a turbo of at most 5 minutes can stand in for a short one, never for a longer one
                                if requested_group == "blitz" and blitz_duration_sec > 300:
                                    return self._send(_err(f"{asset} is not offered as a blitz option on this account, and nothing else runs exactly {blitz_duration_sec // 60} minutes - order NOT placed"), 400)
                                fallback_expiry = max(1, min(5, round(blitz_duration_sec / 60))) if requested_group == "blitz" else expiry
                                check, order_id, expired = _buy_fast(amount, int(tb_id), direction, fallback_expiry, symbol=asset, expired_epoch=(expired_epoch_raw if requested_group != "blitz" else None))
                                mode = tb_group
                            elif dig_id is not None:
                                # the owner's choice stands: this used to buy a digital option instead, without a word
                                return self._send(_err(f"{asset} is not available at the moment as a {requested_group} option: IQ sells it only as digital on this account - order NOT placed. Choose Digital if you want to trade it."), 400)
                            else:
                                return self._send(_err(f"{asset} is not a turbo/binary/digital instrument on this IQ account"), 400)

                    # ---- margin / CFD family ----
                    elif mode in ("forex", "crypto", "stock", "index", "commodity", "cfd"):
                        check, order_id = _buy_margin(asset, amount, direction, leverage or 10, _margin_family(mode), body.get("sl"))
                    else:
                        return self._send(_err(f"unsupported mode {mode}"), 400)

                    if not check:
                        # say WHICH instrument the broker refused (the rejection itself only names a numeric active id): requested ticker, what it resolved to, the id and group used
                        _lv = locals()
                        print(f"[sidecar] order rejected detail: asked={_lv.get('_req_asset', asset)} resolved={asset} mode={mode} tb_id={_lv.get('tb_id')} tb_group={_lv.get('tb_group')} dig_id={_lv.get('dig_id')} id_owner={_lv.get('_owner')} expiry={expiry}m -> {order_id}")
                        return self._send(_err(f"order rejected: {order_id}"), 502)
                    return self._send(_ok({"order_id": order_id, "mode": mode, "asset": asset, "expired": expired, "timing": dict(_last_buy_timing)}))

                if path == "/close_trade":
                    mode = (body.get("mode") or "turbo").lower()
                    order_id = body.get("order_id")
                    if order_id is None:
                        return self._send(_err("order_id required"), 400)
                    if mode.startswith("digital"):
                        fn = getattr(_client, "close_digital_option", None) or getattr(_client, "sell_option", None)
                        raw = fn(order_id)
                    elif mode.startswith("turbo") or mode.startswith("binary"):
                        # iqair 1.0.0: sell_option returns the response dict directly
                        raw = _client.sell_option(order_id)
                    else:
                        fn = getattr(_client, "close_margin_position", None) or getattr(_client, "close_cfd", None)
                        if fn is None:
                            return self._send(_err("iqair client has no margin close method"), 502)
                        raw = fn(order_id, instrument_type=f"marginal-{_margin_family(mode)}", max_wait_sec=8)
                    # tolerate both legacy (check, data) tuples and direct payloads
                    if isinstance(raw, tuple) and len(raw) == 2:
                        check, data = bool(raw[0]), raw[1]
                    else:
                        check, data = bool(raw), raw
                    return self._send(_ok({"closed": check, "data": data}))

                if path == "/payouts":
                    # best-effort payout snapshot for the active asset
                    asset = body.get("asset") or "EURUSD"
                    out = {"asset": asset}
                    for name, fn_name in (("binary", "get_binary_payout"), ("turbo", "get_turbo_payout"), ("digital", "get_digital_payout")):
                        fn = getattr(_client, fn_name, None)
                        if callable(fn):
                            try:
                                ok2, val = fn(asset)
                                if ok2:
                                    out[name] = val
                            except Exception:
                                pass
                    return self._send(_ok(out))

            return self._send(_err(f"no POST route {path}"), 404)
        except SidecarBusy:
            return self._send(_err("iqair bus busy - retry shortly"), 503)
        except Exception as exc:  # noqa: BLE001
            return self._send(_err(exc), 500)


class Server(ThreadingHTTPServer):
    daemon_threads = True


if __name__ == "__main__":
    print(f"[iqair-sidecar] listening on http://{HOST}:{PORT} - POST /connect to start a session")
    # visible on every boot so a stale/misrouted session path can't hide:
    # if this path is NOT the volume-mounted one, a container recreate just
    # silently dropped the saved ssid
    print(f"[sidecar] session file: {SESSION_FILE}")
    # transparent auto-resume: if a previous session saved its ssid, bring the
    # client back BEFORE anyone asks - kernel boot-restore / adopt will find a
    # connected sidecar and the operator never re-enters credentials
    threading.Thread(target=_try_resume_session, daemon=True).start()
    if not FOLLOWER_ROLE:
        threading.Thread(target=_followers_supervisor, daemon=True).start()
    Server((HOST, PORT), Handler).serve_forever()
