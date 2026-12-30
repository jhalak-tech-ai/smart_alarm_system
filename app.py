
"""
SMART TIME MANAGER v6.0 — Flask Backend (Production / Render Ready)
"""
import sqlite3, os, re, json, threading, time, atexit
from datetime import datetime, timedelta, date
from flask import Flask, request, jsonify, render_template, g, Response
from apscheduler.schedulers.background import BackgroundScheduler

try:
    from dotenv import load_dotenv
    load_dotenv()
except Exception:
    pass

try:
    import google.generativeai as genai
    GEMINI_OK = True
except Exception:
    GEMINI_OK = False

# ---------- Paths (Render Disk aware) ----------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("DATA_DIR", BASE_DIR)
os.makedirs(DATA_DIR, exist_ok=True)
DATABASE = os.path.join(DATA_DIR, "database.db")
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()

app = Flask(__name__)

# ---------- DB helpers ----------
def get_db():
    if "db" not in g:
        g.db = sqlite3.connect(DATABASE)
        g.db.row_factory = sqlite3.Row
    return g.db

@app.teardown_appcontext
def close_db(exc=None):
    db = g.pop("db", None)
    if db:
        db.close()

def _connect():
    conn = sqlite3.connect(DATABASE)
    conn.row_factory = sqlite3.Row
    return conn

def init_db():
    conn = sqlite3.connect(DATABASE)
    c = conn.cursor()
    c.execute("""CREATE TABLE IF NOT EXISTS alarms(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        time TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT 'Alarm',
        days TEXT NOT NULL DEFAULT '',
        recurring INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        sound TEXT NOT NULL DEFAULT 'beep',
        volume REAL NOT NULL DEFAULT 0.8,
        gradual INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL)""")
    c.execute("""CREATE TABLE IF NOT EXISTS events(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        event_time TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#06b6d4',
        created_at TEXT NOT NULL)""")
    c.execute("""CREATE TABLE IF NOT EXISTS meetings(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL,
        date TEXT NOT NULL,
        time TEXT NOT NULL,
        remind_minutes INTEGER NOT NULL DEFAULT 10,
        created_at TEXT NOT NULL)""")
    c.execute("""CREATE TABLE IF NOT EXISTS tasks(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        priority TEXT NOT NULL DEFAULT 'medium',
        deadline TEXT NOT NULL DEFAULT '',
        estimate_min INTEGER NOT NULL DEFAULT 30,
        completed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        completed_at TEXT NOT NULL DEFAULT '')""")
    c.execute("""CREATE TABLE IF NOT EXISTS pomodoro(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER,
        duration INTEGER NOT NULL,
        type TEXT NOT NULL DEFAULT 'work',
        completed_at TEXT NOT NULL)""")
    c.execute("""CREATE TABLE IF NOT EXISTS settings(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL)""")
    c.execute("""CREATE TABLE IF NOT EXISTS fired_alarms(
        alarm_id INTEGER,
        occurrence TEXT,
        PRIMARY KEY (alarm_id, occurrence))""")
    conn.commit()
    conn.close()

    # Safe column migrations for v5 DBs
    conn = sqlite3.connect(DATABASE)
    c = conn.cursor()
    migrations = [
        ("alarms", "gradual", "INTEGER NOT NULL DEFAULT 1"),
        ("events", "color", "TEXT NOT NULL DEFAULT '#06b6d4'"),
        ("meetings", "description", "TEXT NOT NULL DEFAULT ''"),
    ]
    for table, col, defn in migrations:
        try:
            cols = [r[1] for r in c.execute(f"PRAGMA table_info({table})").fetchall()]
            if col not in cols:
                c.execute(f"ALTER TABLE {table} ADD COLUMN {col} {defn}")
        except Exception:
            pass
    conn.commit()
    conn.close()

# ---------- Validation ----------
TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

def ok_time(t): return bool(TIME_RE.match(t or ""))
def ok_date(d):
    if not DATE_RE.match(d or ""): return False
    try:
        datetime.strptime(d, "%Y-%m-%d"); return True
    except ValueError: return False
def ok_url(u): return bool(re.match(r"^https?://", u or ""))

# ---------- Background scheduler ----------
scheduler = BackgroundScheduler(daemon=True)
PENDING_TRIGGERS = []
TRIGGER_LOCK = threading.Lock()

def _push_trigger(kind, payload):
    with TRIGGER_LOCK:
        PENDING_TRIGGERS.append({"kind": kind, "payload": payload, "ts": time.time()})

def _already_fired(db, alarm_id, occurrence):
    r = db.execute("SELECT 1 FROM fired_alarms WHERE alarm_id=? AND occurrence=?",
                   (alarm_id, occurrence)).fetchone()
    return r is not None

def _mark_fired(db, alarm_id, occurrence):
    try:
        db.execute("INSERT OR IGNORE INTO fired_alarms(alarm_id, occurrence) VALUES(?,?)",
                   (alarm_id, occurrence))
        db.commit()
    except Exception:
        pass

def _check_alarms():
    try:
        db = _connect()
        now = datetime.now()
        hhmm = now.strftime("%H:%M")
        today_dow = str((now.weekday() + 1) % 7)
        occurrence = now.strftime("%Y-%m-%d %H:%M")
        rows = db.execute("SELECT * FROM alarms WHERE enabled=1 AND time=?", (hhmm,)).fetchall()
        for r in rows:
            if r["recurring"]:
                days = [d.strip() for d in (r["days"] or "").split(",") if d.strip()]
                if today_dow not in days: continue
            if _already_fired(db, r["id"], occurrence): continue
            _mark_fired(db, r["id"], occurrence)
            _push_trigger("alarm", {
                "id": r["id"], "title": r["title"], "time": r["time"],
                "sound": r["sound"], "volume": r["volume"], "gradual": r["gradual"]
            })
        db.close()
    except Exception as e:
        print("[scheduler] alarm:", e)

def _check_events():
    try:
        db = _connect()
        now = datetime.now()
        today = now.strftime("%Y-%m-%d")
        rows = db.execute("SELECT * FROM events WHERE date=? AND event_time<>''", (today,)).fetchall()
        for r in rows:
            try:
                ev_dt = datetime.strptime(f"{r['date']} {r['event_time']}", "%Y-%m-%d %H:%M")
                diff = (ev_dt - now).total_seconds()
                if 540 <= diff <= 660:
                    occ = f"ev-{r['id']}-{r['date']} {r['event_time']}"
                    if not _already_fired(db, r["id"] + 100000, occ):
                        _mark_fired(db, r["id"] + 100000, occ)
                        _push_trigger("event", {"id": r["id"], "title": r["title"],
                                                "time": r["event_time"], "date": r["date"],
                                                "description": r["description"]})
            except Exception: pass
        db.close()
    except Exception as e:
        print("[scheduler] event:", e)

def _check_meetings():
    try:
        db = _connect()
        now = datetime.now()
        rows = db.execute("SELECT * FROM meetings").fetchall()
        for r in rows:
            try:
                mdt = datetime.strptime(f"{r['date']} {r['time']}", "%Y-%m-%d %H:%M")
                diff = (mdt - now).total_seconds() / 60.0
                if 0 <= diff <= (r["remind_minutes"] + 0.5):
                    occ = f"mt-{r['id']}-{r['date']} {r['time']}"
                    if not _already_fired(db, r["id"] + 200000, occ):
                        _mark_fired(db, r["id"] + 200000, occ)
                        _push_trigger("meeting", {"id": r["id"], "title": r["title"],
                                                  "url": r["url"], "time": r["time"],
                                                  "date": r["date"]})
            except Exception: pass
        db.close()
    except Exception as e:
        print("[scheduler] meeting:", e)

def start_scheduler():
    if scheduler.running: return
    scheduler.add_job(_check_alarms, "interval", seconds=15, id="alarms", replace_existing=True)
    scheduler.add_job(_check_events, "interval", seconds=30, id="events", replace_existing=True)
    scheduler.add_job(_check_meetings, "interval", seconds=30, id="meetings", replace_existing=True)
    scheduler.start()
    atexit.register(lambda: scheduler.shutdown(wait=False) if scheduler.running else None)

# ---------- Routes ----------
@app.route("/")
def index(): return render_template("index.html")

@app.route("/api/triggers", methods=["GET"])
def get_triggers():
    with TRIGGER_LOCK:
        items = list(PENDING_TRIGGERS); PENDING_TRIGGERS.clear()
    return jsonify(items)

# ===== ALARMS =====
@app.route("/api/alarms", methods=["GET"])
def alarms_list():
    return jsonify([dict(r) for r in get_db().execute("SELECT * FROM alarms ORDER BY time").fetchall()])

@app.route("/api/alarms", methods=["POST"])
def alarms_create():
    d = request.get_json(silent=True) or {}
    t = (d.get("time") or "").strip()
    title = (d.get("title") or "Alarm").strip()[:100]
    days = d.get("days", "")
    rec = 1 if d.get("recurring") else 0
    sound = (d.get("sound") or "beep").strip()
    vol = float(d.get("volume", 0.8))
    gradual = 1 if d.get("gradual", True) else 0
    if not ok_time(t): return jsonify({"error": "Invalid time."}), 400
    if not (0 <= vol <= 1): return jsonify({"error": "Volume must be 0-1."}), 400
    if isinstance(days, list): days = ",".join(map(str, days))
    days = ",".join(sorted({x.strip() for x in str(days).split(",") if x.strip().isdigit()}))
    if rec and not days: return jsonify({"error": "Recurring needs days."}), 400
    db = get_db()
    cur = db.execute("""INSERT INTO alarms(time,title,days,recurring,enabled,sound,volume,gradual,created_at)
                        VALUES(?,?,?,?,1,?,?,?,?)""",
                     (t, title, days, rec, sound, vol, gradual, datetime.utcnow().isoformat()))
    db.commit()
    return jsonify(dict(db.execute("SELECT * FROM alarms WHERE id=?", (cur.lastrowid,)).fetchone())), 201

@app.route("/api/alarms/<int:aid>", methods=["PUT"])
def alarms_update(aid):
    d = request.get_json(silent=True) or {}
    db = get_db()
    row = db.execute("SELECT * FROM alarms WHERE id=?", (aid,)).fetchone()
    if not row: return jsonify({"error": "Not found."}), 404
    t = (d.get("time", row["time"]) or "").strip()
    title = (d.get("title", row["title"]) or "Alarm").strip()[:100]
    days = d.get("days", row["days"])
    rec = 1 if d.get("recurring", row["recurring"]) else 0
    en = 1 if d.get("enabled", row["enabled"]) else 0
    sound = (d.get("sound", row["sound"]) or "beep").strip()
    vol = float(d.get("volume", row["volume"]))
    gradual = 1 if d.get("gradual", row["gradual"]) else 0
    if not ok_time(t): return jsonify({"error": "Invalid time."}), 400
    if isinstance(days, list): days = ",".join(map(str, days))
    days = ",".join(sorted({x.strip() for x in str(days).split(",") if x.strip().isdigit()}))
    if rec and not days: return jsonify({"error": "Recurring needs days."}), 400
    db.execute("""UPDATE alarms SET time=?,title=?,days=?,recurring=?,enabled=?,sound=?,volume=?,gradual=?
                  WHERE id=?""", (t, title, days, rec, en, sound, vol, gradual, aid))
    db.commit()
    return jsonify(dict(db.execute("SELECT * FROM alarms WHERE id=?", (aid,)).fetchone()))

@app.route("/api/alarms/<int:aid>", methods=["DELETE"])
def alarms_delete(aid):
    db = get_db()
    cur = db.execute("DELETE FROM alarms WHERE id=?", (aid,))
    db.commit()
    if cur.rowcount == 0: return jsonify({"error": "Not found."}), 404
    return jsonify({"success": True})

# ===== EVENTS =====
@app.route("/api/events", methods=["GET"])
def events_list():
    month = request.args.get("month")
    db = get_db()
    if month and re.match(r"^\d{4}-\d{2}$", month):
        rows = db.execute("SELECT * FROM events WHERE date LIKE ? ORDER BY date,event_time",
                          (month + "%",)).fetchall()
    else:
        rows = db.execute("SELECT * FROM events ORDER BY date,event_time").fetchall()
    return jsonify([dict(r) for r in rows])

@app.route("/api/events", methods=["POST"])
def events_create():
    d = request.get_json(silent=True) or {}
    datev = (d.get("date") or "").strip()
    title = (d.get("title") or "").strip()[:120]
    desc = (d.get("description") or "").strip()[:500]
    et = (d.get("event_time") or "").strip()
    color = (d.get("color") or "#06b6d4").strip()[:20]
    if not ok_date(datev): return jsonify({"error": "Invalid date."}), 400
    if not title: return jsonify({"error": "Title required."}), 400
    if et and not ok_time(et): return jsonify({"error": "Invalid time."}), 400
    db = get_db()
    cur = db.execute("INSERT INTO events(date,title,description,event_time,color,created_at) VALUES(?,?,?,?,?,?)",
                     (datev, title, desc, et, color, datetime.utcnow().isoformat()))
    db.commit()
    return jsonify(dict(db.execute("SELECT * FROM events WHERE id=?", (cur.lastrowid,)).fetchone())), 201

@app.route("/api/events/<int:eid>", methods=["PUT"])
def events_update(eid):
    d = request.get_json(silent=True) or {}
    db = get_db()
    row = db.execute("SELECT * FROM events WHERE id=?", (eid,)).fetchone()
    if not row: return jsonify({"error": "Not found."}), 404
    datev = (d.get("date", row["date"]) or "").strip()
    title = (d.get("title", row["title"]) or "").strip()[:120]
    desc = (d.get("description", row["description"]) or "").strip()[:500]
    et = (d.get("event_time", row["event_time"]) or "").strip()
    color = (d.get("color", row["color"]) or "#06b6d4").strip()[:20]
    if not ok_date(datev): return jsonify({"error": "Invalid date."}), 400
    if not title: return jsonify({"error": "Title required."}), 400
    if et and not ok_time(et): return jsonify({"error": "Invalid time."}), 400
    db.execute("UPDATE events SET date=?,title=?,description=?,event_time=?,color=? WHERE id=?",
               (datev, title, desc, et, color, eid))
    db.commit()
    return jsonify(dict(db.execute("SELECT * FROM events WHERE id=?", (eid,)).fetchone()))

@app.route("/api/events/<int:eid>", methods=["DELETE"])
def events_delete(eid):
    db = get_db()
    cur = db.execute("DELETE FROM events WHERE id=?", (eid,))
    db.commit()
    if cur.rowcount == 0: return jsonify({"error": "Not found."}), 404
    return jsonify({"success": True})

# ===== MEETINGS =====
@app.route("/api/meetings", methods=["GET"])
def meetings_list():
    return jsonify([dict(r) for r in get_db().execute("SELECT * FROM meetings ORDER BY date,time").fetchall()])

@app.route("/api/meetings", methods=["POST"])
def meetings_create():
    d = request.get_json(silent=True) or {}
    title = (d.get("title") or "").strip()[:120]
    desc = (d.get("description") or "").strip()[:300]
    url = (d.get("url") or "").strip()
    datev = (d.get("date") or "").strip()
    t = (d.get("time") or "").strip()
    rem = int(d.get("remind_minutes", 10))
    if not title: return jsonify({"error": "Title required."}), 400
    if not ok_url(url): return jsonify({"error": "Invalid URL."}), 400
    if not ok_date(datev): return jsonify({"error": "Invalid date."}), 400
    if not ok_time(t): return jsonify({"error": "Invalid time."}), 400
    if rem not in (5, 10, 15, 30): return jsonify({"error": "Invalid reminder."}), 400
    db = get_db()
    cur = db.execute("""INSERT INTO meetings(title,description,url,date,time,remind_minutes,created_at)
                        VALUES(?,?,?,?,?,?,?)""",
                     (title, desc, url, datev, t, rem, datetime.utcnow().isoformat()))
    db.commit()
    return jsonify(dict(db.execute("SELECT * FROM meetings WHERE id=?", (cur.lastrowid,)).fetchone())), 201

@app.route("/api/meetings/<int:mid>", methods=["PUT"])
def meetings_update(mid):
    d = request.get_json(silent=True) or {}
    db = get_db()
    row = db.execute("SELECT * FROM meetings WHERE id=?", (mid,)).fetchone()
    if not row: return jsonify({"error": "Not found."}), 404
    title = (d.get("title", row["title"]) or "").strip()[:120]
    desc = (d.get("description", row["description"]) or "").strip()[:300]
    url = (d.get("url", row["url"]) or "").strip()
    datev = (d.get("date", row["date"]) or "").strip()
    t = (d.get("time", row["time"]) or "").strip()
    rem = int(d.get("remind_minutes", row["remind_minutes"]))
    if not ok_url(url): return jsonify({"error": "Invalid URL."}), 400
    if not ok_date(datev): return jsonify({"error": "Invalid date."}), 400
    if not ok_time(t): return jsonify({"error": "Invalid time."}), 400
    if rem not in (5, 10, 15, 30): return jsonify({"error": "Invalid reminder."}), 400
    db.execute("""UPDATE meetings SET title=?,description=?,url=?,date=?,time=?,remind_minutes=?
                  WHERE id=?""", (title, desc, url, datev, t, rem, mid))
    db.commit()
    return jsonify(dict(db.execute("SELECT * FROM meetings WHERE id=?", (mid,)).fetchone()))

@app.route("/api/meetings/<int:mid>", methods=["DELETE"])
def meetings_delete(mid):
    db = get_db()
    cur = db.execute("DELETE FROM meetings WHERE id=?", (mid,))
    db.commit()
    if cur.rowcount == 0: return jsonify({"error": "Not found."}), 404
    return jsonify({"success": True})

# ===== TASKS =====
@app.route("/api/tasks", methods=["GET"])
def tasks_list():
    rows = get_db().execute("""SELECT * FROM tasks
        ORDER BY completed ASC,
        CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
        deadline ASC, id DESC""").fetchall()
    return jsonify([dict(r) for r in rows])

@app.route("/api/tasks", methods=["POST"])
def tasks_create():
    d = request.get_json(silent=True) or {}
    title = (d.get("title") or "").strip()[:150]
    desc = (d.get("description") or "").strip()[:500]
    prio = (d.get("priority") or "medium").lower()
    deadline = (d.get("deadline") or "").strip()
    est = int(d.get("estimate_min", 30))
    if not title: return jsonify({"error": "Title required."}), 400
    if prio not in ("low", "medium", "high"): return jsonify({"error": "Priority must be low/medium/high."}), 400
    if deadline and not ok_date(deadline): return jsonify({"error": "Invalid deadline."}), 400
    db = get_db()
    cur = db.execute("""INSERT INTO tasks(title,description,priority,deadline,estimate_min,completed,created_at)
                        VALUES(?,?,?,?,?,0,?)""",
                     (title, desc, prio, deadline, est, datetime.utcnow().isoformat()))
    db.commit()
    return jsonify(dict(db.execute("SELECT * FROM tasks WHERE id=?", (cur.lastrowid,)).fetchone())), 201

@app.route("/api/tasks/<int:tid>", methods=["PUT"])
def tasks_update(tid):
    d = request.get_json(silent=True) or {}
    db = get_db()
    row = db.execute("SELECT * FROM tasks WHERE id=?", (tid,)).fetchone()
    if not row: return jsonify({"error": "Not found."}), 404
    title = (d.get("title", row["title"]) or "").strip()[:150]
    desc = (d.get("description", row["description"]) or "").strip()[:500]
    prio = (d.get("priority", row["priority"]) or "medium").lower()
    deadline = (d.get("deadline", row["deadline"]) or "").strip()
    est = int(d.get("estimate_min", row["estimate_min"]))
    completed = 1 if d.get("completed", row["completed"]) else 0
    completed_at = row["completed_at"]
    if completed and not row["completed"]: completed_at = datetime.utcnow().isoformat()
    elif not completed: completed_at = ""
    db.execute("""UPDATE tasks SET title=?,description=?,priority=?,deadline=?,estimate_min=?,
                  completed=?,completed_at=? WHERE id=?""",
               (title, desc, prio, deadline, est, completed, completed_at, tid))
    db.commit()
    return jsonify(dict(db.execute("SELECT * FROM tasks WHERE id=?", (tid,)).fetchone()))

@app.route("/api/tasks/<int:tid>", methods=["DELETE"])
def tasks_delete(tid):
    db = get_db()
    cur = db.execute("DELETE FROM tasks WHERE id=?", (tid,))
    db.commit()
    if cur.rowcount == 0: return jsonify({"error": "Not found."}), 404
    return jsonify({"success": True})

# ===== POMODORO =====
@app.route("/api/pomodoro", methods=["GET"])
def pomodoro_list():
    rows = get_db().execute("SELECT * FROM pomodoro ORDER BY completed_at DESC LIMIT 50").fetchall()
    return jsonify([dict(r) for r in rows])

@app.route("/api/pomodoro", methods=["POST"])
def pomodoro_create():
    d = request.get_json(silent=True) or {}
    dur = int(d.get("duration", 25))
    ptype = (d.get("type") or "work").lower()
    task_id = d.get("task_id")
    if ptype not in ("work", "short_break", "long_break"):
        return jsonify({"error": "Invalid type."}), 400
    db = get_db()
    cur = db.execute("INSERT INTO pomodoro(task_id,duration,type,completed_at) VALUES(?,?,?,?)",
                     (task_id, dur, ptype, datetime.utcnow().isoformat()))
    db.commit()
    return jsonify(dict(db.execute("SELECT * FROM pomodoro WHERE id=?", (cur.lastrowid,)).fetchone())), 201

# ===== SETTINGS =====
@app.route("/api/settings", methods=["GET"])
def settings_get():
    rows = get_db().execute("SELECT key,value FROM settings").fetchall()
    return jsonify({r["key"]: r["value"] for r in rows})

@app.route("/api/settings", methods=["PUT"])
def settings_put():
    d = request.get_json(silent=True) or {}
    db = get_db()
    for k, v in d.items():
        db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                   (str(k), str(v)))
    db.commit()
    return jsonify({"success": True})

# ===== ANALYTICS =====
@app.route("/api/analytics", methods=["GET"])
def analytics():
    db = get_db()
    today = date.today().isoformat()
    week_start = (date.today() - timedelta(days=date.today().weekday())).isoformat()
    total_tasks = db.execute("SELECT COUNT(*) c FROM tasks").fetchone()["c"]
    done_tasks = db.execute("SELECT COUNT(*) c FROM tasks WHERE completed=1").fetchone()["c"]
    pending = total_tasks - done_tasks
    done_today = db.execute("SELECT COUNT(*) c FROM tasks WHERE completed=1 AND substr(completed_at,1,10)=?",
                            (today,)).fetchone()["c"]
    done_week = db.execute("SELECT COUNT(*) c FROM tasks WHERE completed=1 AND substr(completed_at,1,10)>=?",
                           (week_start,)).fetchone()["c"]
    pomo_today = db.execute("""SELECT COALESCE(SUM(duration),0) mins, COUNT(*) c FROM pomodoro
                               WHERE type='work' AND substr(completed_at,1,10)=?""", (today,)).fetchone()
    pomo_week = db.execute("""SELECT COALESCE(SUM(duration),0) mins FROM pomodoro
                              WHERE type='work' AND substr(completed_at,1,10)>=?""", (week_start,)).fetchone()
    daily = []
    for i in range(6, -1, -1):
        day = (date.today() - timedelta(days=i)).isoformat()
        d_tasks = db.execute("SELECT COUNT(*) c FROM tasks WHERE completed=1 AND substr(completed_at,1,10)=?",
                             (day,)).fetchone()["c"]
        d_mins = db.execute("SELECT COALESCE(SUM(duration),0) m FROM pomodoro WHERE type='work' AND substr(completed_at,1,10)=?",
                            (day,)).fetchone()["m"]
        daily.append({"date": day, "tasks": d_tasks, "focus_min": d_mins})
    pct = round((done_tasks / total_tasks) * 100) if total_tasks else 0
    return jsonify({
        "total_tasks": total_tasks, "done_tasks": done_tasks, "pending_tasks": pending,
        "done_today": done_today, "done_week": done_week,
        "pomodoro_today_min": pomo_today["mins"], "pomodoro_today_count": pomo_today["c"],
        "pomodoro_week_min": pomo_week["mins"],
        "daily": daily, "productivity_pct": pct
    })

# ===== AI PLANNER =====
@app.route("/api/ai/plan", methods=["POST"])
def ai_plan():
    d = request.get_json(silent=True) or {}
    start_time = (d.get("start_time") or "09:00").strip()
    end_time = (d.get("end_time") or "18:00").strip()
    if not ok_time(start_time) or not ok_time(end_time):
        return jsonify({"error": "Invalid start/end time."}), 400

    db = get_db()
    tasks = [dict(r) for r in db.execute("SELECT * FROM tasks WHERE completed=0 ORDER BY deadline, id").fetchall()]
    if not tasks:
        return jsonify({"plan": [], "note": "No pending tasks to plan."})

    if GEMINI_OK and GEMINI_API_KEY:
        try:
            genai.configure(api_key=GEMINI_API_KEY)
            model = genai.GenerativeModel("gemini-1.5-flash")
            prompt = f"""You are a productivity planner. Create a realistic daily schedule
from {start_time} to {end_time} for the following pending tasks. Include short breaks
(5-10 min) between tasks and a lunch break around 12:30-13:30 if the span crosses midday.
Return STRICT JSON only: an array of objects with keys:
"time" (e.g. "09:00-09:45"), "activity", "type" ("task"|"break"|"lunch").
Tasks:
{json.dumps([{'title': t['title'], 'priority': t['priority'],
              'deadline': t['deadline'], 'estimate_min': t['estimate_min']}
             for t in tasks], indent=2)}
Return ONLY the JSON array, no markdown fences."""
            resp = model.generate_content(prompt)
            text = (resp.text or "").strip()
            text = re.sub(r"^```(?:json)?", "", text).strip()
            text = re.sub(r"```$", "", text).strip()
            plan = json.loads(text)
            if isinstance(plan, list) and plan:
                return jsonify({"plan": plan, "source": "gemini"})
        except Exception as e:
            print("[ai_plan] Gemini error:", e)

    plan = []
    cur = datetime.strptime(start_time, "%H:%M")
    end = datetime.strptime(end_time, "%H:%M")
    order = {"high": 0, "medium": 1, "low": 2}
    tasks.sort(key=lambda t: (order.get(t["priority"], 1), t["deadline"] or "9999"))
    lunch_done = False
    for t in tasks:
        if cur >= end: break
        if not lunch_done and 12 <= cur.hour < 14:
            le = min(cur + timedelta(minutes=45), end)
            plan.append({"time": f"{cur.strftime('%H:%M')}-{le.strftime('%H:%M')}",
                         "activity": "Lunch break", "type": "lunch"})
            cur = le; lunch_done = True
        dur = max(15, min(int(t["estimate_min"] or 30), 90))
        te = min(cur + timedelta(minutes=dur), end)
        plan.append({"time": f"{cur.strftime('%H:%M')}-{te.strftime('%H:%M')}",
                     "activity": t["title"], "type": "task", "priority": t["priority"]})
        cur = te
        if cur >= end: break
        be = min(cur + timedelta(minutes=10), end)
        plan.append({"time": f"{cur.strftime('%H:%M')}-{be.strftime('%H:%M')}",
                     "activity": "Short break", "type": "break"})
        cur = be
    return jsonify({"plan": plan, "source": "heuristic"})

# ===== Google Calendar status + ICS export =====
@app.route("/api/google-calendar/status", methods=["GET"])
def gc_status():
    return jsonify({
        "connected": False,
        "note": "Google Calendar sync requires OAuth2 credentials. "
                "This build stores events locally; use Export .ics for manual import."
    })

@app.route("/api/events/export.ics", methods=["GET"])
def export_ics():
    db = get_db()
    rows = db.execute("SELECT * FROM events ORDER BY date,event_time").fetchall()
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SmartTimeManager//EN"]
    for r in rows:
        dt = r["date"].replace("-", "")
        t = (r["event_time"] or "09:00").replace(":", "") + "00"
        lines += ["BEGIN:VEVENT",
                  f"UID:ev-{r['id']}@smart-alarm",
                  f"DTSTAMP:{datetime.utcnow().strftime('%Y%m%dT%H%M%SZ')}",
                  f"DTSTART:{dt}T{t}",
                  f"SUMMARY:{r['title']}",
                  f"DESCRIPTION:{(r['description'] or '').replace(chr(10),' ')}",
                  "END:VEVENT"]
    lines.append("END:VCALENDAR")
    return Response("\n".join(lines), mimetype="text/calendar",
                    headers={"Content-Disposition": "attachment; filename=smart_events.ics"})

# ---------- Bootstrap ----------
init_db()
if not scheduler.running:
    start_scheduler()

# Local dev only — Render runs gunicorn via Procfile / render.yaml
if __name__ == "__main__":
    if os.environ.get("RENDER"):
        print("Running on Render — use gunicorn (Procfile).")
    else:
        app.run(debug=False, host="0.0.0.0", port=int(os.environ.get("PORT", 5000)))
