#!/usr/bin/env python3
"""Read a kid's YouTube watch history from a real Chrome on hearth, for KidsTube.

    scripts/hearth-history.py login 5   # on hearth's desktop: sign in as the kid, then close Chrome
    scripts/hearth-history.py read 5    # nightly (kidstube-history.timer): writes the history file

Google signs out a login copied into another browser (the old saved Playwright session), so
the kid's login lives in its own Chrome profile on hearth instead and Chrome keeps it fresh
itself. `read` opens that profile headless, loads the history page and writes what it showed
to data/sessions/history_<id>.json, which history-scraper.js reads instead of the old session.
Both commands use --password-store=basic, so the headless run can read cookies the desktop
login saved (the desktop keyring isn't unlocked at night).
"""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

CHROME = os.environ.get("CHROME", "/usr/bin/google-chrome")
PROFILES = Path.home() / ".local/share/kidstube-chrome"
SESSIONS = Path(os.environ.get("KIDSTUBE_DATA", str(Path.home() / "kidstube/data"))) / "sessions"
HISTORY_URL = "https://www.youtube.com/feed/history"
LOGIN_URL = "https://accounts.google.com/ServiceLogin?service=youtube&continue=" + HISTORY_URL
MAX_VIDEOS = 100


def profile_dir(pid):
    return PROFILES / f"profile_{pid}"


def common_args(pid):
    return [CHROME, f"--user-data-dir={profile_dir(pid)}", "--password-store=basic",
            "--no-first-run", "--no-default-browser-check"]


def desktop():
    """(env, extra Chrome args) for the desktop session logged in on hearth's screen, or None.
    `login` can be run over ssh: Chrome still opens on the screen (seen through Jump Desktop)."""
    # The desktop's own gnome-shell knows its screen: the seat's, or Jump Desktop's virtual
    # one (DISPLAY :99, an XAUTHORITY under /run/jump), so take its settings.
    p = subprocess.run(["pgrep", "-u", str(os.getuid()), "-x", "gnome-shell"],
                       capture_output=True, text=True).stdout.split()
    for pid in p:
        try:
            raw = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
        except OSError:
            continue
        shell = dict(kv.decode().split("=", 1) for kv in raw if b"=" in kv)
        keys = ("DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS")
        env = dict(os.environ, **{k: shell[k] for k in keys if k in shell})
        if "WAYLAND_DISPLAY" in shell:
            return env, ["--ozone-platform=wayland"]
        if "DISPLAY" in shell:
            return env, []
    return None


def login(pid):
    profile_dir(pid).mkdir(parents=True, exist_ok=True)
    found = desktop()
    if not found:
        print("Log into hearth's desktop in Jump Desktop; Chrome will open there.")
        while not found:
            time.sleep(3)
            found = desktop()
    env, extra = found
    print("Chrome is open on hearth's screen. Sign in to the kid's Google account, check the"
          " history page shows their videos, then close Chrome.")
    subprocess.run(common_args(pid) + extra + [LOGIN_URL], env=env,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    read(pid)


def user_agent():
    # Headless Chrome says "HeadlessChrome" in its user agent; send the desktop one instead.
    out = subprocess.run([CHROME, "--version"], capture_output=True, text=True).stdout
    m = re.search(r"(\d+)\.", out)
    major = m.group(1) if m else "130"
    return (f"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
            f"Chrome/{major}.0.0.0 Safari/537.36")


def video_ids(html):
    """The history entries, most recent first: rendered watch links, else the page's data."""
    ids = re.findall(r'href="/watch\?v=([A-Za-z0-9_-]{11})', html)
    if not ids:
        ids = re.findall(r'"videoId":"([A-Za-z0-9_-]{11})"', html)
    seen, out = set(), []
    for i in ids:
        if i not in seen:
            seen.add(i)
            out.append(i)
    return out[:MAX_VIDEOS]


def signed_out(html):
    return "isn't viewable when signed out" in html or "accounts.google.com/ServiceLogin" in html


def read(pid):
    result = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "videoIds": [],
              "signedOut": False, "error": None}
    if not profile_dir(pid).exists():
        result["error"] = "No Chrome login on hearth yet (run: hearth-history.py login %s)" % pid
    else:
        try:
            p = subprocess.run(common_args(pid) + [
                "--headless=new", "--disable-gpu", f"--user-agent={user_agent()}",
                "--window-size=1280,4000", "--virtual-time-budget=20000", "--dump-dom", HISTORY_URL],
                capture_output=True, text=True, timeout=120)
            html = p.stdout
            result["videoIds"] = video_ids(html)
            result["signedOut"] = not result["videoIds"] and signed_out(html)
            if not html:
                result["error"] = "Chrome returned no page (exit %s): %s" % (p.returncode, p.stderr[-300:])
        except subprocess.TimeoutExpired:
            result["error"] = "Chrome took over 2 minutes to load the history page"
    SESSIONS.mkdir(parents=True, exist_ok=True)
    out = SESSIONS / f"history_{pid}.json"
    tmp = out.with_suffix(".tmp")
    tmp.write_text(json.dumps(result))
    tmp.replace(out)
    state = "signed out" if result["signedOut"] else result["error"] or "%d videos" % len(result["videoIds"])
    print(f"profile {pid}: {state}")


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("login", "read"):
        raise SystemExit(__doc__)
    {"login": login, "read": read}[sys.argv[1]](sys.argv[2])
