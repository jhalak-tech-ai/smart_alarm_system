/* ============================================================
   SMART TIME MANAGER v6.0 — Frontend Logic
   ============================================================ */
const $ = (id) => document.getElementById(id);
const API = {
  alarms: '/api/alarms', events: '/api/events', meetings: '/api/meetings',
  tasks: '/api/tasks', pomodoro: '/api/pomodoro',
  settings: '/api/settings', analytics: '/api/analytics',
  triggers: '/api/triggers', aiPlan: '/api/ai/plan',
  gcStatus: '/api/google-calendar/status'
};
const DAY_NAMES = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const MONTHS = ['January','February','March','April','May','June',
                'July','August','September','October','November','December'];

let is24Hour = true;
let selectedDate = new Date();
let calCursor = new Date();
let calView = 'month';
let allEvents = [], alarmsCache = [], meetingsCache = [], tasksCache = [];
let settings = {};
let firedKeys = new Set();
let currentAlarm = null;

function pad(n) { return String(n).padStart(2, '0'); }
function isoDate(d) { return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; }
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  }[c]));
}
function toast(msg, ms=2400) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(t._to); t._to = setTimeout(() => t.classList.add('hidden'), ms);
}
async function api(url, method='GET', body=null) {
  const opts = { method, headers: {} };
  if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(url, opts);
  let data = null; try { data = await res.json(); } catch(e) {}
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

function fmtClock(d) {
  let h = d.getHours();
  const m = pad(d.getMinutes()), s = pad(d.getSeconds());
  let suf = '';
  if (!is24Hour) { suf = h >= 12 ? ' PM' : ' AM'; h = h % 12 || 12; }
  return `${pad(h)}:${m}:${s}${suf}`;
}
function fmtDate(d) {
  const dayName = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][d.getDay()];
  return `${dayName}, ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}
function greetingFor(d) {
  const h = d.getHours();
  if (h < 5) return 'Good Night 🌙';
  if (h < 12) return 'Good Morning ☀️';
  if (h < 17) return 'Good Afternoon 🌤️';
  if (h < 21) return 'Good Evening 🌆';
  return 'Good Night 🌙';
}

let audioCtx = null, alarmInterval = null, alarmNodes = [], alarmStartTime = 0;
let alarmBaseVol = 0.8, alarmGradual = true;

function ensureAudio() {
  if (!audioCtx) { const AC = window.AudioContext || window.webkitAudioContext; audioCtx = new AC(); }
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}
function beepPulse(type, volume) {
  const ctx = ensureAudio(); const now = ctx.currentTime;
  const patterns = {
    beep: [880,880,880], classic: [1000,800,1000],
    digital: [660,880,1100], chime: [1046,1318,1568]
  };
  const freqs = patterns[type] || patterns.beep;
  freqs.forEach((f, i) => {
    const osc = ctx.createOscillator(); const gain = ctx.createGain();
    osc.type = type === 'classic' ? 'square' : 'sine';
    osc.frequency.value = f; gain.gain.value = 0;
    osc.connect(gain).connect(ctx.destination);
    const t0 = now + i * 0.14;
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(volume, t0 + 0.02);
    gain.gain.linearRampToValueAtTime(0, t0 + 0.12);
    osc.start(t0); osc.stop(t0 + 0.13);
    alarmNodes.push(osc);
  });
}
function startAlarmSound(type, volume, gradual) {
  ensureAudio(); stopAlarmSound();
  alarmStartTime = Date.now(); alarmBaseVol = volume; alarmGradual = gradual;
  const tick = () => {
    let v = alarmBaseVol;
    if (alarmGradual) {
      const elapsed = (Date.now() - alarmStartTime) / 1000;
      const ramp = Math.min(1, elapsed / 20);
      v = alarmBaseVol * (0.25 + 0.75 * ramp);
    }
    beepPulse(type, v);
  };
  tick(); alarmInterval = setInterval(tick, 900);
}
function stopAlarmSound() {
  if (alarmInterval) { clearInterval(alarmInterval); alarmInterval = null; }
  alarmNodes.forEach(o => { try { o.stop(); } catch(e) {} });
  alarmNodes = [];
}

function tickClock() {
  const now = new Date();
  $('clock').textContent = fmtClock(now);
  $('dateLine').textContent = fmtDate(now);
  $('greeting').textContent = greetingFor(now);
  updateTimezoneTimes(now);
  updateFullscreenClock(now);
  checkLocalAlarms(now);
  updateCountdowns(now);
}
function checkLocalAlarms(now) {
  if (currentAlarm) return;
  const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const today = now.getDay();
  const key = `${now.toDateString()}-${hhmm}`;
  for (const a of alarmsCache) {
    if (!a.enabled || a.time !== hhmm) continue;
    if (a.recurring) {
      const days = a.days ? a.days.split(',') : [];
      if (!days.includes(String(today))) continue;
    }
    const fkey = `${a.id}-${key}`;
    if (firedKeys.has(fkey)) continue;
    firedKeys.add(fkey);
    triggerAlarm(a);
    break;
  }
}
async function pollTriggers() {
  try {
    const items = await api(API.triggers);
    for (const it of items) {
      if (it.kind === 'alarm') { if (!currentAlarm) triggerAlarm(it.payload); }
      else if (it.kind === 'event') showNotif('📅 Event Soon', `${it.payload.title} at ${it.payload.time}`, 'event');
      else if (it.kind === 'meeting') showNotif('🎥 Meeting Soon', `${it.payload.title} at ${it.payload.time}`, 'meeting', { url: it.payload.url });
    }
  } catch(e) {}
}
function triggerAlarm(a) {
  currentAlarm = a;
  $('popupTitle').textContent = a.title || 'Alarm!';
  $('popupTime').textContent = `${pad(new Date().getHours())}:${pad(new Date().getMinutes())}`;
  $('alarmPopup').classList.remove('hidden');
  startAlarmSound(a.sound || 'beep', a.volume ?? 0.8, a.gradual !== 0);
  if (settings.notifications !== 'off' && 'Notification' in window && Notification.permission === 'granted') {
    new Notification('Smart Alarm', { body: a.title || 'Alarm!' });
  }
}
function snooze(minutes) {
  const a = currentAlarm;
  stopAlarmSound(); $('alarmPopup').classList.add('hidden'); currentAlarm = null;
  if (!a) return;
  const target = new Date(Date.now() + minutes * 60000);
  api(API.alarms, 'POST', {
    time: `${pad(target.getHours())}:${pad(target.getMinutes())}`,
    title: `⏰ Snooze: ${a.title}`, days: [], recurring: false,
    sound: a.sound, volume: a.volume, gradual: false
  }).then(loadAlarms).catch(() => {});
  toast(`Snoozed ${minutes} min`);
}

function showNotif(title, body, type='event', opts={}) {
  $('notifTitle').textContent = title;
  $('notifBody').textContent = body;
  $('notifIcon').textContent = type === 'meeting' ? '🎥' : '📅';
  const actions = $('notifActions');
  actions.innerHTML = '<button class="pill-btn" onclick="closeNotif()">Dismiss</button>';
  if (opts.url) {
    const b = document.createElement('button');
    b.className = 'pill-btn accent'; b.textContent = 'Join';
    b.onclick = () => { window.open(opts.url, '_blank'); closeNotif(); };
    actions.appendChild(b);
  }
  $('notifPopup').classList.remove('hidden');
  setTimeout(() => $('notifPopup').classList.add('hidden'), 8000);
}
window.closeNotif = () => $('notifPopup').classList.add('hidden');

const TIMEZONES = [
  { id:'America/New_York', label:'New York' }, { id:'America/Los_Angeles', label:'Los Angeles' },
  { id:'America/Chicago', label:'Chicago' }, { id:'America/Sao_Paulo', label:'São Paulo' },
  { id:'Europe/London', label:'London' }, { id:'Europe/Paris', label:'Paris' },
  { id:'Europe/Berlin', label:'Berlin' }, { id:'Europe/Moscow', label:'Moscow' },
  { id:'Africa/Cairo', label:'Cairo' }, { id:'Asia/Dubai', label:'Dubai' },
  { id:'Asia/Kolkata', label:'India (IST)' }, { id:'Asia/Singapore', label:'Singapore' },
  { id:'Asia/Shanghai', label:'Shanghai' }, { id:'Asia/Tokyo', label:'Tokyo' },
  { id:'Asia/Seoul', label:'Seoul' }, { id:'Australia/Sydney', label:'Sydney' },
  { id:'Pacific/Auckland', label:'Auckland' }, { id:'UTC', label:'UTC' }
];
let savedTZ = [];
function loadSavedTZ() { try { savedTZ = JSON.parse(localStorage.getItem('stmTZ') || '[]'); } catch(e) { savedTZ = []; } }
function saveTZ() { localStorage.setItem('stmTZ', JSON.stringify(savedTZ)); }
function initTzSelect() {
  const sel = $('tzSelect'); if (!sel) return;
  sel.innerHTML = '<option value="">— Add —</option>';
  TIMEZONES.forEach(tz => {
    if (savedTZ.includes(tz.id)) return;
    const o = document.createElement('option'); o.value = tz.id; o.textContent = tz.label;
    sel.appendChild(o);
  });
}
function fmtTzTime(date, tz) {
  try { return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour:'2-digit', minute:'2-digit', second:'2-digit', hour12: !is24Hour
  }).format(date); } catch(e) { return '--:--:--'; }
}
function fmtTzDate(date, tz) {
  try { return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, weekday:'short', day:'numeric', month:'short'
  }).format(date); } catch(e) { return ''; }
}
function renderTimezones() {
  const box = $('tzList'); if (!box) return;
  if (!savedTZ.length) { box.innerHTML = '<p class="empty">None yet.</p>'; return; }
  box.innerHTML = savedTZ.map(id => {
    const meta = TIMEZONES.find(t => t.id === id); const lbl = meta ? meta.label : id;
    return `<div class="tz-card" data-tz="${id}">
      <button class="tz-remove" onclick="removeTZ('${id}')">✕</button>
      <div class="tz-card-label">${escapeHtml(lbl)}</div>
      <div class="tz-card-time" data-tz-time="${id}">--:--:--</div>
      <div class="tz-card-date" data-tz-date="${id}"></div>
    </div>`;
  }).join('');
  updateTimezoneTimes(new Date());
}
function updateTimezoneTimes(now) {
  document.querySelectorAll('[data-tz-time]').forEach(el => el.textContent = fmtTzTime(now, el.dataset.tzTime));
  document.querySelectorAll('[data-tz-date]').forEach(el => el.textContent = fmtTzDate(now, el.dataset.tzDate));
}
window.removeTZ = (id) => {
  savedTZ = savedTZ.filter(t => t !== id); saveTZ(); renderTimezones(); initTzSelect(); toast('Removed');
};

function updateFullscreenClock(now) {
  const fc = $('fsClock'); if (!fc) return;
  fc.textContent = fmtClock(now);
  $('fsDate').textContent = fmtDate(now);
  $('fsGreeting').textContent = greetingFor(now);
}
function enterFS() {
  $('fsOverlay').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  updateFullscreenClock(new Date());
}
function exitFS() { $('fsOverlay').classList.add('hidden'); document.body.style.overflow = ''; }
function applyClockTheme(theme) {
  document.body.className = document.body.className.split(' ')
    .filter(c => !c.startsWith('clock-theme-')).join(' ');
  if (theme && theme !== 'default') document.body.classList.add('clock-theme-' + theme);
  document.querySelectorAll('.theme-dot').forEach(d => d.classList.toggle('active', d.dataset.ctheme === theme));
  localStorage.setItem('stmClockTheme', theme || 'default');
}

async function loadAlarms() {
  try { alarmsCache = await api(API.alarms); renderAlarms(); updateKpis(); }
  catch(e) { toast('Load alarms failed'); }
}
function renderAlarms() {
  const box = $('alarmList');
  if (!alarmsCache.length) { box.innerHTML = '<p class="empty">No alarms set.</p>'; $('kpiActiveAlarms').textContent = '0'; return; }
  let active = 0;
  box.innerHTML = alarmsCache.map(a => {
    if (a.enabled) active++;
    const days = a.days ? a.days.split(',').map(d => DAY_NAMES[+d]).join(', ') : 'One-time';
    return `<div class="item ${a.enabled ? '' : 'disabled'}">
      <div class="item-info">
        <div class="item-title">${escapeHtml(a.title)}</div>
        <div class="item-meta">${a.time} · ${days} · ${a.sound} · vol ${Math.round(a.volume*100)}%</div>
      </div>
      <div class="item-actions">
        <button class="act-btn toggle" onclick="toggleAlarm(${a.id})">${a.enabled ? '✓' : '⏸'}</button>
        <button class="act-btn delete" onclick="deleteAlarm(${a.id})">🗑</button>
      </div>
    </div>`;
  }).join('');
  $('kpiActiveAlarms').textContent = active;
}
window.toggleAlarm = async (id) => {
  const a = alarmsCache.find(x => x.id === id); if (!a) return;
  try { await api(API.alarms + '/' + id, 'PUT', { enabled: a.enabled ? 0 : 1 }); await loadAlarms(); }
  catch(e) { toast('Toggle failed'); }
};
window.deleteAlarm = async (id) => {
  if (!confirm('Delete this alarm?')) return;
  try { await api(API.alarms + '/' + id, 'DELETE'); await loadAlarms(); toast('Deleted'); }
  catch(e) { toast('Delete failed'); }
};

async function loadEvents() {
  try { allEvents = await api(API.events); renderCalendarView(); renderSelectedEvents(); updateKpis(); }
  catch(e) { toast('Load events failed'); }
}
function renderCalendarView() {
  if (calView === 'month') { showOnly('calendarGrid'); renderMonth(); }
  else if (calView === 'week') { showOnly('weekView'); renderWeek(); }
  else { showOnly('dayView'); renderDay(); }
}
function showOnly(id) { ['calendarGrid','weekView','dayView'].forEach(x => $(x).classList.add('hidden')); $(id).classList.remove('hidden'); }
function renderMonth() {
  const y = calCursor.getFullYear(), m = calCursor.getMonth();
  $('monthLabel').textContent = `${MONTHS[m]} ${y}`;
  const firstDay = new Date(y, m, 1).getDay();
  const daysIn = new Date(y, m + 1, 0).getDate();
  const prevIn = new Date(y, m, 0).getDate();
  const todayStr = isoDate(new Date());
  const selStr = isoDate(selectedDate);
  let html = '';
  ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].forEach(d => html += `<div class="cal-day-head">${d}</div>`);
  for (let i = firstDay - 1; i >= 0; i--) { const dt = new Date(y, m - 1, prevIn - i); html += cellHtml(dt, isoDate(dt), 'other', todayStr, selStr); }
  for (let d = 1; d <= daysIn; d++) {
    const dt = new Date(y, m, d); const iso = isoDate(dt);
    const extra = dt.toDateString() === new Date().toDateString() ? 'today' : '';
    html += cellHtml(dt, iso, extra, todayStr, selStr);
  }
  const remaining = 42 - (firstDay + daysIn);
  for (let d = 1; d <= remaining; d++) { const dt = new Date(y, m + 1, d); html += cellHtml(dt, isoDate(dt), 'other', todayStr, selStr); }
  $('calendarGrid').innerHTML = html;
  document.querySelectorAll('#calendarGrid .cal-cell').forEach(cell => {
    cell.addEventListener('click', () => {
      const [yy, mm, dd] = cell.dataset.date.split('-').map(Number);
      selectedDate = new Date(yy, mm - 1, dd);
      renderMonth(); renderSelectedEvents();
    });
  });
}
function cellHtml(dt, iso, extraCls, todayStr, selStr) {
  const evs = allEvents.filter(e => e.date === iso);
  const cls = ['cal-cell', extraCls];
  if (iso === todayStr) cls.push('today');
  if (iso === selStr) cls.push('selected');
  const dots = evs.slice(0,3).map(e => `<div class="cal-dot" style="background:${e.color || '#06b6d4'}"></div>`).join('');
  return `<div class="${cls.join(' ')}" data-date="${iso}">
    <span>${dt.getDate()}</span>${dots ? `<div class="cal-dots">${dots}</div>` : ''}</div>`;
}
function renderWeek() {
  const start = new Date(calCursor); start.setDate(start.getDate() - start.getDay());
  const end = new Date(start); end.setDate(start.getDate() + 6);
  $('monthLabel').textContent = `${start.getDate()} ${MONTHS[start.getMonth()]} – ${end.getDate()} ${MONTHS[end.getMonth()]}`;
  let html = '';
  for (let i = 0; i < 7; i++) {
    const d = new Date(start); d.setDate(start.getDate() + i);
    const iso = isoDate(d); const evs = allEvents.filter(e => e.date === iso);
    const dayName = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][d.getDay()];
    html += `<div class="week-day">
      <div class="week-day-label">${dayName}<br>${d.getDate()} ${MONTHS[d.getMonth()]}</div>
      <div class="week-day-events">
        ${evs.length ? evs.map(e => `<div class="week-ev" style="border-left-color:${e.color||'#06b6d4'}">${e.event_time || 'All day'} — ${escapeHtml(e.title)}</div>`).join('') : '<span class="muted">No events</span>'}
      </div></div>`;
  }
  $('weekView').innerHTML = html;
}
function renderDay() {
  const iso = isoDate(selectedDate);
  $('monthLabel').textContent = `${selectedDate.getDate()} ${MONTHS[selectedDate.getMonth()]} ${selectedDate.getFullYear()}`;
  const evs = allEvents.filter(e => e.date === iso);
  $('dayView').innerHTML = evs.length ? evs.map(e => `<div class="day-ev" style="border-left-color:${e.color||'#06b6d4'}">
      <strong>${e.event_time || 'All day'}</strong> — ${escapeHtml(e.title)}
      ${e.description ? `<div class="muted">${escapeHtml(e.description)}</div>` : ''}</div>`).join('')
    : '<p class="empty">No events for this day.</p>';
}
function renderSelectedEvents() {
  const iso = isoDate(selectedDate);
  $('selectedDateLabel').textContent = `${selectedDate.getDate()} ${MONTHS[selectedDate.getMonth()]} ${selectedDate.getFullYear()}`;
  const evs = allEvents.filter(e => e.date === iso);
  const box = $('eventList');
  if (!evs.length) { box.innerHTML = '<p class="empty">No events.</p>'; return; }
  box.innerHTML = evs.map(e => `<div class="item" style="border-left-color:${e.color||'#06b6d4'}">
    <div class="item-info"><div class="item-title">${escapeHtml(e.title)}</div>
    <div class="item-meta">${e.event_time || 'All day'}${e.description ? ' · ' + escapeHtml(e.description) : ''}</div></div>
    <div class="item-actions"><button class="act-btn delete" onclick="deleteEvent(${e.id})">🗑</button></div>
  </div>`).join('');
}
window.deleteEvent = async (id) => {
  if (!confirm('Delete event?')) return;
  try { await api(API.events + '/' + id, 'DELETE'); await loadEvents(); toast('Deleted'); }
  catch(e) { toast('Delete failed'); }
};

async function loadMeetings() {
  try { meetingsCache = await api(API.meetings); renderMeetings(); updateKpis(); }
  catch(e) { toast('Load meetings failed'); }
}
function renderMeetings() {
  const box = $('meetingList');
  if (!meetingsCache.length) { box.innerHTML = '<p class="empty">No meetings scheduled.</p>'; return; }
  const now = new Date();
  const up = meetingsCache.map(m => {
    const [y, mo, d] = m.date.split('-').map(Number);
    const [hh, mm] = m.time.split(':').map(Number);
    return { ...m, dt: new Date(y, mo - 1, d, hh, mm) };
  }).filter(m => m.dt >= now).sort((a, b) => a.dt - b.dt);
  if (!up.length) { box.innerHTML = '<p class="empty">No upcoming meetings.</p>'; return; }
  box.innerHTML = up.map(m => `<div class="item">
    <div class="item-info"><div class="item-title">${escapeHtml(m.title)}</div>
    <div class="item-meta">${m.date} ${m.time} · Remind ${m.remind_minutes}m${m.description ? ' · ' + escapeHtml(m.description) : ''}</div></div>
    <div class="item-actions">
      <button class="act-btn join" onclick="joinMeeting('${escapeHtml(m.url)}')">Join</button>
      <button class="act-btn delete" onclick="deleteMeeting(${m.id})">🗑</button>
    </div></div>`).join('');
}
window.joinMeeting = (url) => window.open(url, '_blank', 'noopener');
window.deleteMeeting = async (id) => {
  if (!confirm('Delete meeting?')) return;
  try { await api(API.meetings + '/' + id, 'DELETE'); await loadMeetings(); toast('Deleted'); }
  catch(e) { toast('Delete failed'); }
};

async function loadTasks() {
  try { tasksCache = await api(API.tasks); renderTasks(); updateKpis(); }
  catch(e) { toast('Load tasks failed'); }
}
function renderTasks() {
  const box = $('taskList');
  if (!tasksCache.length) { box.innerHTML = '<p class="empty">No tasks yet.</p>'; return; }
  box.innerHTML = tasksCache.map(t => {
    const prio = `prio-${t.priority}`;
    const badge = { high: '🔴', medium: '🟡', low: '🟢' }[t.priority] || '⚪';
    return `<div class="item ${prio} ${t.completed ? 'done' : ''}">
      <div class="item-info"><div class="item-title">${badge} ${escapeHtml(t.title)}</div>
      <div class="item-meta">${t.deadline ? 'Due ' + t.deadline : 'No deadline'} · Est ${t.estimate_min}m${t.description ? ' · ' + escapeHtml(t.description) : ''}</div></div>
      <div class="item-actions">
        <button class="act-btn complete" onclick="toggleTask(${t.id}, ${t.completed ? 0 : 1})">${t.completed ? '↺' : '✓'}</button>
        <button class="act-btn delete" onclick="deleteTask(${t.id})">🗑</button>
      </div></div>`;
  }).join('');
}
window.toggleTask = async (id, completed) => {
  try { await api(API.tasks + '/' + id, 'PUT', { completed }); await loadTasks(); }
  catch(e) { toast('Toggle failed'); }
};
window.deleteTask = async (id) => {
  if (!confirm('Delete task?')) return;
  try { await api(API.tasks + '/' + id, 'DELETE'); await loadTasks(); toast('Deleted'); }
  catch(e) { toast('Delete failed'); }
};

let pomoMode = 'work', pomoTimer = null, pomoRemaining = 25 * 60, pomoTotal = 25 * 60;
function getPomoConfig() {
  return {
    work: parseInt($('pomoWorkMin').value, 10) || 25,
    short_break: parseInt($('pomoShortMin').value, 10) || 5,
    long_break: parseInt($('pomoLongMin').value, 10) || 15
  };
}
function setPomoMode(mode) {
  pomoMode = mode; const cfg = getPomoConfig();
  pomoRemaining = cfg[mode] * 60; pomoTotal = pomoRemaining;
  document.querySelectorAll('.pomo-tab').forEach(t => t.classList.toggle('active', t.dataset.mode === mode));
  updatePomoDisplay();
}
function updatePomoDisplay() {
  const m = Math.floor(pomoRemaining / 60), s = pomoRemaining % 60;
  $('pomoDisplay').textContent = `${pad(m)}:${pad(s)}`;
}
function startPomo() {
  if (pomoTimer) return;
  $('pomoStartBtn').textContent = '⏸ Pause';
  pomoTimer = setInterval(() => {
    pomoRemaining--; updatePomoDisplay();
    if (pomoRemaining <= 0) { clearInterval(pomoTimer); pomoTimer = null; $('pomoStartBtn').textContent = '▶ Start'; onPomoComplete(); }
  }, 1000);
}
function pausePomo() { if (pomoTimer) { clearInterval(pomoTimer); pomoTimer = null; } $('pomoStartBtn').textContent = '▶ Start'; }
async function onPomoComplete() {
  try { await api(API.pomodoro, 'POST', { duration: Math.round(pomoTotal / 60), type: pomoMode, task_id: null }); } catch(e) {}
  ensureAudio(); beepPulse('chime', 0.6);
  showNotif('🍅 Pomodoro', `${pomoMode === 'work' ? 'Work' : 'Break'} complete!`, 'event');
  loadPomoHistory(); loadAnalytics();
  if (pomoMode === 'work') setPomoMode('short_break'); else setPomoMode('work');
}
async function loadPomoHistory() {
  try {
    const rows = await api(API.pomodoro);
    const box = $('pomoHistory');
    if (!rows.length) { box.innerHTML = '<p class="empty">None yet.</p>'; return; }
    box.innerHTML = rows.slice(0, 10).map(r => {
      const when = new Date(r.completed_at + 'Z').toLocaleString();
      return `<div class="item"><div class="item-info">
        <div class="item-title">${r.type === 'work' ? '🍅 Work' : r.type === 'short_break' ? '☕ Short' : '🛋 Long'} — ${r.duration} min</div>
        <div class="item-meta">${when}</div></div></div>`;
    }).join('');
  } catch(e) {}
}

async function generatePlan(e) {
  e.preventDefault();
  const box = $('aiPlanResult');
  box.innerHTML = '<p class="empty">⏳ Generating…</p>';
  try {
    const res = await api(API.aiPlan, 'POST', { start_time: $('planStart').value, end_time: $('planEnd').value });
    if (!res.plan || !res.plan.length) { box.innerHTML = `<p class="empty">${res.note || 'No plan.'}</p>`; return; }
    box.innerHTML = res.plan.map(p => `<div class="plan-item ${p.type}">
      <span class="plan-time">${escapeHtml(p.time || '')}</span>
      <span class="plan-activity">${escapeHtml(p.activity || '')}</span></div>`).join('')
      + `<p class="hint">Source: ${res.source}</p>`;
  } catch(e) { box.innerHTML = `<p class="empty">Error: ${escapeHtml(e.message)}</p>`; }
}

async function loadAnalytics() {
  try {
    const a = await api(API.analytics);
    $('anTotalTasks').textContent = a.total_tasks;
    $('anDone').textContent = a.done_tasks;
    $('anPending').textContent = a.pending_tasks;
    $('anToday').textContent = a.done_today;
    $('anWeek').textContent = a.done_week;
    $('anFocusToday').textContent = a.pomodoro_today_min;
    $('kpiProductivity').textContent = a.productivity_pct + '%';
    $('kpiPendingTasks').textContent = a.pending_tasks;
    const chart = $('analyticsChart');
    const maxTasks = Math.max(1, ...a.daily.map(d => d.tasks));
    const maxFocus = Math.max(1, ...a.daily.map(d => d.focus_min));
    chart.innerHTML = a.daily.map(d => {
      const tH = (d.tasks / maxTasks) * 100, fH = (d.focus_min / maxFocus) * 100;
      return `<div class="bar-group">
        <div class="bar" style="height:${tH}%">${d.tasks || ''}</div>
        <div class="bar focus" style="height:${fH}%">${d.focus_min ? d.focus_min + 'm' : ''}</div>
        <div class="bar-label">${d.date.slice(5)}</div></div>`;
    }).join('');
  } catch(e) { toast('Analytics failed'); }
}

async function loadSettings() {
  try {
    settings = await api(API.settings);
    if (settings.clock_format) { is24Hour = settings.clock_format === '24'; $('formatToggle').textContent = is24Hour ? '24-HOUR' : '12-HOUR'; $('setClockFormat').value = settings.clock_format; }
    if (settings.default_reminder) $('setDefaultReminder').value = settings.default_reminder;
    if (settings.default_sound) $('setDefaultSound').value = settings.default_sound;
    if (settings.notifications) $('setNotifications').value = settings.notifications;
    if (settings.volume) $('setVolume').value = settings.volume;
  } catch(e) {}
  try { const gc = await api(API.gcStatus); $('gcStatus').textContent = gc.connected ? '✅ Connected' : '⚪ Not connected'; } catch(e) {}
}
async function saveSettings(e) {
  e.preventDefault();
  const payload = {
    default_reminder: $('setDefaultReminder').value,
    clock_format: $('setClockFormat').value,
    default_sound: $('setDefaultSound').value,
    notifications: $('setNotifications').value,
    volume: $('setVolume').value
  };
  try {
    await api(API.settings, 'PUT', payload);
    is24Hour = payload.clock_format === '24';
    $('formatToggle').textContent = is24Hour ? '24-HOUR' : '12-HOUR';
    toast('Settings saved ✓');
  } catch(e) { toast('Save failed'); }
}

function updateKpis() {
  $('kpiActiveAlarms').textContent = alarmsCache.filter(a => a.enabled).length;
  const today = isoDate(new Date());
  $('kpiTodayEvents').textContent = allEvents.filter(e => e.date === today).length;
  $('kpiPendingTasks').textContent = tasksCache.filter(t => !t.completed).length;
  const sched = [];
  allEvents.filter(e => e.date === today).forEach(e => sched.push(`📅 ${e.event_time || 'All day'} — ${e.title}`));
  meetingsCache.forEach(m => { if (m.date === today) sched.push(`🎥 ${m.time} — ${m.title}`); });
  sched.sort();
  $('todaySchedule').innerHTML = sched.length
    ? sched.map(s => `<div class="item"><div class="item-info"><div class="item-title">${escapeHtml(s)}</div></div></div>`).join('')
    : '<p class="empty">Nothing yet.</p>';
  const pending = tasksCache.filter(t => !t.completed).slice(0, 5);
  $('dashboardTasks').innerHTML = pending.length
    ? pending.map(t => `<div class="item prio-${t.priority}"><div class="item-info">
        <div class="item-title">${escapeHtml(t.title)}</div>
        <div class="item-meta">${t.deadline ? 'Due ' + t.deadline : 'No deadline'} · ${t.priority}</div></div></div>`).join('')
    : '<p class="empty">No pending tasks.</p>';
}
function updateCountdowns(now) {
  let soonest = null;
  for (const a of alarmsCache) {
    if (!a.enabled) continue;
    const [hh, mm] = a.time.split(':').map(Number);
    for (let i = 0; i <= 7; i++) {
      const t = new Date(now); t.setDate(now.getDate() + i); t.setHours(hh, mm, 0, 0);
      if (t <= now) continue;
      if (a.recurring) {
        const days = a.days ? a.days.split(',').map(Number) : [];
        if (!days.includes(t.getDay())) continue;
      }
      if (!soonest || t < soonest) soonest = t;
      break;
    }
  }
  $('kpiNextAlarm').textContent = soonest ? fmtRemaining(soonest - now) : '—';
  let nm = null;
  for (const m of meetingsCache) {
    const [y, mo, d] = m.date.split('-').map(Number);
    const [hh, mm] = m.time.split(':').map(Number);
    const t = new Date(y, mo - 1, d, hh, mm);
    if (t <= now) continue;
    if (!nm || t < nm) nm = t;
  }
  $('kpiNextMeeting').textContent = nm ? fmtRemaining(nm - now) : '—';
}
function fmtRemaining(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

let recognition = null, voiceListening = false;
function initVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $('voiceBtn').style.display = 'none'; return; }
  recognition = new SR(); recognition.lang = 'en-US'; recognition.continuous = false; recognition.interimResults = false;
  $('voiceBtn').addEventListener('click', () => {
    if (voiceListening) { recognition.stop(); return; }
    try { recognition.start(); voiceListening = true; $('voiceBtn').textContent = '🔴'; } catch(e) { toast('Mic error'); }
  });
  recognition.onresult = async (ev) => { const text = ev.results[0][0].transcript.toLowerCase(); toast('Heard: ' + text); await handleVoiceCommand(text); };
  recognition.onend = () => { voiceListening = false; $('voiceBtn').textContent = '🎤'; };
  recognition.onerror = () => { voiceListening = false; $('voiceBtn').textContent = '🎤'; };
}
function speak(text) {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(text); u.rate = 1; u.pitch = 1;
  window.speechSynthesis.cancel(); window.speechSynthesis.speak(u);
}
async function handleVoiceCommand(text) {
  if (/what.*time|current time|tell.*time/.test(text)) { const t = fmtClock(new Date()); speak(`It is ${t}`); toast('Time: ' + t); return; }
  if (/what.*date|today.*date/.test(text)) { const d = fmtDate(new Date()); speak(d); toast(d); return; }
  const am = text.match(/set (?:an )?alarm (?:for|at) (\d{1,2})[:.]?(\d{2})?\s*(am|pm)?/);
  if (am) {
    let h = parseInt(am[1], 10); const m = parseInt(am[2] || '0', 10); const ap = am[3];
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    const time = `${pad(h)}:${pad(m)}`;
    try {
      await api(API.alarms, 'POST', { time, title: 'Voice Alarm', days: [], recurring: false,
        sound: settings.default_sound || 'beep', volume: parseFloat(settings.volume || 0.8), gradual: true });
      await loadAlarms(); speak(`Alarm set for ${time}`); toast('Alarm set ✓');
    } catch(e) { speak('Failed'); }
    return;
  }
  const tm = text.match(/(?:add|create) (?:a )?task (.+)/);
  if (tm) {
    const title = tm[1].trim();
    try { await api(API.tasks, 'POST', { title, priority: 'medium', estimate_min: 30 });
      await loadTasks(); speak(`Task ${title} added`); toast('Task added ✓');
    } catch(e) { speak('Failed'); }
    return;
  }
  if (/upcoming events|my events|what.*events/.test(text)) {
    const today = isoDate(new Date());
    const up = allEvents.filter(e => e.date >= today).slice(0, 3);
    if (!up.length) { speak('No upcoming events'); return; }
    speak(`Upcoming: ${up.map(e => `${e.title} on ${e.date}`).join(', ')}`); return;
  }
  speak("Sorry, I didn't understand. Try 'set alarm for 7 AM' or 'add task'.");
}

function initNavigation() {
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
      $('view-' + btn.dataset.view).classList.add('active');
      if (btn.dataset.view === 'analytics') loadAnalytics();
      if (btn.dataset.view === 'pomodoro') loadPomoHistory();
      if (btn.dataset.view === 'calendar') renderCalendarView();
    });
  });
}
function bindForm(id, handler) { const el = $(id); if (el) el.addEventListener('submit', handler); }

function initAll() {
  initNavigation();
  $('formatToggle').addEventListener('click', () => {
    is24Hour = !is24Hour; $('formatToggle').textContent = is24Hour ? '24-HOUR' : '12-HOUR';
    tickClock(); renderTimezones();
  });
  $('themeToggle').addEventListener('click', () => {
    document.body.classList.toggle('light');
    $('themeToggle').textContent = document.body.classList.contains('light') ? '☀️' : '🌙';
  });
  $('fullscreenBtn').addEventListener('click', enterFS);
  $('fsExitBtn').addEventListener('click', exitFS);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('fsOverlay').classList.contains('hidden')) exitFS();
  });
  document.querySelectorAll('.theme-dot').forEach(dot => dot.addEventListener('click', () => applyClockTheme(dot.dataset.ctheme)));
  applyClockTheme(localStorage.getItem('stmClockTheme') || 'default');
  $('tzAddBtn').addEventListener('click', () => {
    const sel = $('tzSelect'); const id = sel.value;
    if (!id) return toast('Pick a timezone');
    if (savedTZ.includes(id)) return toast('Already added');
    savedTZ.push(id); saveTZ(); renderTimezones(); initTzSelect(); sel.value = '';
  });
  $('audioEnableBtn').addEventListener('click', () => { ensureAudio(); beepPulse('beep', 0.4); toast('Audio ready ✓'); });
  $('daysPicker').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-day]'); if (!b) return;
    b.classList.toggle('active');
    if (document.querySelectorAll('#daysPicker button.active').length) $('alarmRecurring').checked = true;
  });
  bindForm('alarmForm', async (e) => {
    e.preventDefault();
    const days = [...document.querySelectorAll('#daysPicker button.active')].map(b => b.dataset.day);
    const recurring = $('alarmRecurring').checked;
    if (recurring && !days.length) return toast('Pick days for recurring');
    try {
      await api(API.alarms, 'POST', {
        time: $('alarmTime').value,
        title: $('alarmTitle').value.trim() || 'Alarm',
        days, recurring, sound: $('alarmSound').value,
        volume: parseFloat($('alarmVolume').value),
        gradual: $('alarmGradual').checked
      });
      $('alarmForm').reset();
      document.querySelectorAll('#daysPicker button.active').forEach(b => b.classList.remove('active'));
      await loadAlarms(); toast('Alarm set ✓');
    } catch(e) { toast('Error: ' + e.message); }
  });
  $('previewSoundBtn').addEventListener('click', () => { ensureAudio(); beepPulse($('alarmSound').value, parseFloat($('alarmVolume').value)); });
  $('snoozeBtn').addEventListener('click', () => snooze(5));
  $('snooze10Btn').addEventListener('click', () => snooze(10));
  $('snooze15Btn').addEventListener('click', () => snooze(15));
  $('stopAlarmBtn').addEventListener('click', () => { stopAlarmSound(); $('alarmPopup').classList.add('hidden'); currentAlarm = null; });
  $('prevPeriod').addEventListener('click', () => {
    if (calView === 'month') calCursor.setMonth(calCursor.getMonth() - 1);
    else if (calView === 'week') calCursor.setDate(calCursor.getDate() - 7);
    else { selectedDate.setDate(selectedDate.getDate() - 1); calCursor = new Date(selectedDate); }
    renderCalendarView(); renderSelectedEvents();
  });
  $('nextPeriod').addEventListener('click', () => {
    if (calView === 'month') calCursor.setMonth(calCursor.getMonth() + 1);
    else if (calView === 'week') calCursor.setDate(calCursor.getDate() + 7);
    else { selectedDate.setDate(selectedDate.getDate() + 1); calCursor = new Date(selectedDate); }
    renderCalendarView(); renderSelectedEvents();
  });
  document.querySelectorAll('.cal-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.cal-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active'); calView = tab.dataset.cal; renderCalendarView();
    });
  });
  $('exportIcsBtn').addEventListener('click', () => window.open('/api/events/export.ics', '_blank'));
  bindForm('eventForm', async (e) => {
    e.preventDefault();
    const title = $('eventTitle').value.trim(); if (!title) return;
    try {
      await api(API.events, 'POST', { date: isoDate(selectedDate), title,
        event_time: $('eventTime').value, description: $('eventDesc').value.trim(), color: $('eventColor').value });
      $('eventForm').reset(); $('eventColor').value = '#06b6d4';
      await loadEvents(); toast('Event added ✓');
    } catch(e) { toast('Error: ' + e.message); }
  });
  bindForm('meetingForm', async (e) => {
    e.preventDefault();
    try {
      await api(API.meetings, 'POST', {
        title: $('meetingTitle').value.trim(),
        description: $('meetingDesc').value.trim(),
        url: $('meetingUrl').value.trim(),
        date: $('meetingDate').value, time: $('meetingTime').value,
        remind_minutes: parseInt($('meetingRemind').value, 10)
      });
      $('meetingForm').reset(); $('meetingDate').value = isoDate(new Date());
      await loadMeetings(); toast('Meeting saved ✓');
    } catch(e) { toast('Error: ' + e.message); }
  });
  bindForm('taskForm', async (e) => {
    e.preventDefault();
    try {
      await api(API.tasks, 'POST', {
        title: $('taskTitle').value.trim(),
        description: $('taskDesc').value.trim(),
        priority: $('taskPriority').value,
        deadline: $('taskDeadline').value,
        estimate_min: parseInt($('taskEstimate').value, 10) || 30
      });
      $('taskForm').reset(); await loadTasks(); toast('Task added ✓');
    } catch(e) { toast('Error: ' + e.message); }
  });
  bindForm('aiPlanForm', generatePlan);
  $('pomoStartBtn').addEventListener('click', () => pomoTimer ? pausePomo() : startPomo());
  $('pomoResetBtn').addEventListener('click', () => { pausePomo(); setPomoMode(pomoMode); });
  document.querySelectorAll('.pomo-tab').forEach(t => t.addEventListener('click', () => { pausePomo(); setPomoMode(t.dataset.mode); }));
  bindForm('settingsForm', saveSettings);
  initVoice();
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
}

async function init() {
  $('meetingDate').value = isoDate(new Date());
  initAll();
  loadSavedTZ(); initTzSelect(); renderTimezones(); setPomoMode('work');
  await loadSettings();
  await Promise.all([loadAlarms(), loadEvents(), loadMeetings(), loadTasks()]);
  loadPomoHistory(); loadAnalytics();
  tickClock();
  setInterval(tickClock, 1000);
  setInterval(pollTriggers, 2000);
}

init();