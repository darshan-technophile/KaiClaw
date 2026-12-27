/* KaiClaw 0.4.0 - PicoClaw-like agent harness for KaiOS (Gecko 48).
   Strict ES5: var only, XMLHttpRequest only, textContent only for data.
   The agent loop runs on the phone and calls Cloudflare Workers AI
   directly (privileged app, systemXHR / mozSystem XHR). The LAN
   companion is optional: PC-side tools and a mock model only. */
'use strict';

var MAX_STEPS = 8;
var HISTORY_CAP = 60;
var CONTEXT_CAP = 12;
var LIST_CAP = 100;
var DEFAULT_SOUL = 'You are KaiClaw, a tiny helpful agent living on a KaiOS ' +
  'feature phone with a 240x320 screen. Keep answers short and plain. ' +
  'Use your tools when they help instead of guessing.';
var DEFAULT_MODEL = '@cf/openai/gpt-oss-20b';
var WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
var TTS_MODEL = '@cf/deepgram/aura-2-en';
var VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
var MAX_RECORD_SECONDS = 60;
var SCHEDULE_CAP = 50;
var CAMERA_TIMEOUT_MS = 60000;

var state = {
  settings: { url: '', token: '', soul: DEFAULT_SOUL,
              cfAccount: '', cfToken: '', model: DEFAULT_MODEL,
              speakReplies: false },
  /* {id, role: user|assistant|tool|error|system, text,
      voice?: {dur: seconds}} - voice audio itself is session-only,
      kept in audioCache below, never persisted. */
  history: [],
  notes: [],     /* {text, ts} */
  todos: [],     /* {text, done, ts} */
  memory: {},    /* key -> value */
  schedules: []  /* {id, at, task, repeat, alarmId, created, lastFired} */
};
var screen = 'chat';
var busy = false;
var idCounter = 0;
var audioCache = {};   /* history id -> object URL (this session only) */
var playingId = null;
var playingAudio = null;
var loadingAudioId = null;
var pendingSpeak = false;  /* speak the next assistant reply (voice mode) */
var rec = null;            /* active recording state, or null */
var cam = null;            /* active camera capture state, or null */
var photoCache = {};       /* history id -> data URL (this session only) */
var agentQueue = [];       /* scheduled tasks waiting for the agent */
var scheduleTimer = null;  /* setTimeout to the next due schedule */

function id(name) { return document.getElementById(name); }
function trim(s) { return String(s == null ? '' : s).replace(/^\s+|\s+$/g, ''); }
function capText(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.substring(0, n) + '...' : s;
}

/* ---------- storage ---------- */
function storeGet(key, fallback) {
  try {
    var raw = localStorage.getItem('kaiclaw.' + key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) { return fallback; }
}
function storeSet(key, value) {
  try { localStorage.setItem('kaiclaw.' + key, JSON.stringify(value)); }
  catch (e) { /* storage full/unavailable: keep running in-memory */ }
}
function saveAll() {
  storeSet('settings', state.settings);
  storeSet('history', state.history.slice(-HISTORY_CAP));
  storeSet('notes', state.notes.slice(-LIST_CAP));
  storeSet('todos', state.todos.slice(-LIST_CAP));
  storeSet('memory', state.memory);
  storeSet('schedules', state.schedules.slice(0, SCHEDULE_CAP));
}
function loadAll() {
  var s = storeGet('settings', null);
  if (s) {
    /* v0.1 settings had only url/token/soul; new fields default cleanly. */
    state.settings.url = s.url || '';
    state.settings.token = s.token || '';
    state.settings.soul = s.soul || DEFAULT_SOUL;
    state.settings.cfAccount = s.cfAccount || '';
    state.settings.cfToken = s.cfToken || '';
    state.settings.model = s.model || DEFAULT_MODEL;
    state.settings.speakReplies = !!s.speakReplies;
  }
  state.history = storeGet('history', []) || [];
  /* Pre-v0.3 entries have no id; Play buttons key off it. */
  for (var hi = 0; hi < state.history.length; hi++) {
    if (!state.history[hi].id) {
      state.history[hi].id = 'mold' + hi + '_' + (++idCounter);
    }
  }
  state.notes = storeGet('notes', []) || [];
  state.todos = storeGet('todos', []) || [];
  state.memory = storeGet('memory', {}) || {};
  state.schedules = storeGet('schedules', []) || [];
  sortSchedules();
}

/* ---------- safe arithmetic (no eval) ---------- */
function calcEval(expr) {
  var tokens = [];
  var i = 0;
  expr = String(expr || '');
  while (i < expr.length) {
    var ch = expr.charAt(i);
    if (ch === ' ' || ch === '\t') { i++; continue; }
    if ('+-*/%^()'.indexOf(ch) >= 0) { tokens.push(ch); i++; continue; }
    var m = /^[0-9]*\.?[0-9]+/.exec(expr.substring(i));
    if (!m) { throw new Error('bad character: ' + ch); }
    tokens.push(parseFloat(m[0]));
    i += m[0].length;
  }
  var pos = 0;
  function peek() { return pos < tokens.length ? tokens[pos] : null; }
  function parseExpr() {
    var v = parseTerm();
    while (peek() === '+' || peek() === '-') {
      var op = tokens[pos++];
      var rhs = parseTerm();
      v = op === '+' ? v + rhs : v - rhs;
    }
    return v;
  }
  function parseTerm() {
    var v = parseFactor();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      var op = tokens[pos++];
      var rhs = parseFactor();
      if (op === '*') { v = v * rhs; }
      else if (op === '/') {
        if (rhs === 0) { throw new Error('division by zero'); }
        v = v / rhs;
      } else { v = v % rhs; }
    }
    return v;
  }
  function parseFactor() {
    var v = parseUnary();
    if (peek() === '^') { pos++; v = Math.pow(v, parseFactor()); }
    return v;
  }
  function parseUnary() {
    if (peek() === '-') { pos++; return -parseUnary(); }
    if (peek() === '+') { pos++; return parseUnary(); }
    return parseAtom();
  }
  function parseAtom() {
    var t = peek();
    if (t === '(') {
      pos++;
      var v = parseExpr();
      if (peek() !== ')') { throw new Error('missing closing bracket'); }
      pos++;
      return v;
    }
    if (typeof t === 'number') { pos++; return t; }
    throw new Error('unexpected token');
  }
  if (!tokens.length) { throw new Error('empty expression'); }
  var result = parseExpr();
  if (pos !== tokens.length) { throw new Error('trailing junk in expression'); }
  if (!isFinite(result)) { throw new Error('result is not finite'); }
  return Math.round(result * 1e10) / 1e10;
}


/* ---------- schedules + vision: pure helpers (node-tested) ---------- */
function pad2(n) { return (n < 10 ? '0' : '') + n; }
var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
              'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function formatScheduleTime(at, now) {
  var d = new Date(at);
  var n = new Date(now == null ? Date.now() : now);
  var hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }
  if (sameDay(d, n)) { return 'today ' + hm; }
  var tomorrow = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1);
  if (sameDay(d, tomorrow)) { return 'tomorrow ' + hm; }
  return d.getDate() + ' ' + MONTHS[d.getMonth()] +
    (d.getFullYear() !== n.getFullYear() ? ' ' + d.getFullYear() : '') +
    ' ' + hm;
}
/* Next occurrence strictly after `now` for a repeating schedule.
   Daily keeps the local time of day across DST changes. */
function nextOccurrence(at, repeat, now) {
  var t = at;
  if (repeat !== 'daily' && repeat !== 'hourly') { return t; }
  var guard = 0;
  while (t <= now && guard < 10000) {
    var d = new Date(t);
    if (repeat === 'daily') { d.setDate(d.getDate() + 1); }
    else { d.setHours(d.getHours() + 1); }
    t = d.getTime();
    guard++;
  }
  return t;
}
/* Parse schedule_add arguments. Returns {at, repeat}; throws Error with
   a plain message the model can relay/fix. `now` is epoch ms. */
function parseScheduleWhen(args, now) {
  args = args || {};
  var repeat = trim(args.repeat).toLowerCase() || 'none';
  if (repeat === 'once') { repeat = 'none'; }
  if (repeat !== 'none' && repeat !== 'daily' && repeat !== 'hourly') {
    throw new Error('repeat must be none, daily or hourly');
  }
  var at = null;
  if (args.at_iso != null && trim(args.at_iso)) {
    var iso = trim(args.at_iso);
    var m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/
      .exec(iso);
    if (m) {
      /* No offset: read as phone-local time, built field by field so
         Gecko 48 does not reinterpret it as UTC. */
      at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5],
                    m[6] ? +m[6] : 0).getTime();
    } else {
      at = Date.parse(iso);
    }
    if (!at || isNaN(at)) {
      throw new Error('could not parse at_iso "' + iso +
        '" - use YYYY-MM-DDTHH:MM local time');
    }
  } else if (args.in_minutes != null) {
    var mins = Number(args.in_minutes);
    if (!isFinite(mins) || mins <= 0) {
      throw new Error('in_minutes must be a positive number');
    }
    if (mins > 60 * 24 * 366) {
      throw new Error('in_minutes is too far out (max about a year)');
    }
    at = now + Math.round(mins * 60000);
  } else {
    throw new Error('schedule needs in_minutes or at_iso');
  }
  if (at <= now) {
    if (repeat === 'none') {
      throw new Error('that time is in the past (' +
        formatScheduleTime(at, now) + ')');
    }
    at = nextOccurrence(at, repeat, now);
  }
  return { at: at, repeat: repeat };
}
function visionPayload(question, dataUrl) {
  return { model: VISION_MODEL, messages: [{ role: 'user', content: [
    { type: 'text',
      text: trim(question) || 'Describe what you see briefly.' },
    { type: 'image_url', image_url: { url: dataUrl } }
  ] }] };
}
function sortSchedules() {
  state.schedules.sort(function (a, b) { return a.at - b.at; });
}
function scheduleLine(sched, now) {
  return formatScheduleTime(sched.at, now) +
    (sched.repeat && sched.repeat !== 'none'
      ? ' (' + sched.repeat + ')' : '') + ' - ' + sched.task;
}

/* ---------- tools ---------- */
/* Model-facing names use underscores (OpenAI function names cannot contain
   dots); dotted names are the canonical/display form: todo_add <-> todo.add */
function toolDef(name, description, properties, required) {
  return { type: 'function', function: {
    name: name.replace('.', '_'), description: description,
    parameters: { type: 'object', properties: properties,
                  required: required || [] } } };
}
function toolDefs(includePc) {
  var str = { type: 'string' };
  var defs = [
    toolDef('note.add', 'Save a note on the phone', { text: str }, ['text']),
    toolDef('note.list', 'List notes saved on the phone', {}),
    toolDef('todo.add', 'Add a todo on the phone', { text: str }, ['text']),
    toolDef('todo.list', 'List todos on the phone with their numbers', {}),
    toolDef('todo.done', 'Mark a todo done by number or matching text',
      { index: { type: 'number' }, text: str }),
    toolDef('memory.set', 'Remember a fact on the phone under a key',
      { key: str, value: str }, ['key', 'value']),
    toolDef('memory.get', 'Recall a remembered fact by key', { key: str }, ['key']),
    toolDef('clock.now', 'Current date and time on the phone', {}),
    toolDef('calc', 'Evaluate an arithmetic expression (+ - * / % ^ brackets)',
      { expression: str }, ['expression']),
    toolDef('battery', 'Phone battery level if available', {}),
    toolDef('schedule.add',
      'Schedule a task or reminder for later. The agent runs the task ' +
      'when it fires, even if the app was closed (alarm). Give either ' +
      'in_minutes (relative, e.g. 20) or at_iso (local time, ' +
      'YYYY-MM-DDTHH:MM). repeat: none (default), daily or hourly. ' +
      'Examples: "remind me in 20 minutes to drink water", ' +
      '"every day at 7am summarise my todos".',
      { task: str, in_minutes: { type: 'number' }, at_iso: str,
        repeat: str }, ['task']),
    toolDef('schedule.list', 'List scheduled tasks with their numbers', {}),
    toolDef('schedule.cancel',
      'Cancel a scheduled task by number (from schedule_list) or id',
      { index: { type: 'number' }, id: str }),
    toolDef('camera.look',
      'Open the phone camera so the user can take a photo, then answer ' +
      'a question about what the photo shows. Use when the user asks ' +
      'you to look at something, read text in front of them, or ' +
      'identify an object. The user aims and presses Enter to capture.',
      { question: str })
  ];
  /* PC tools are only advertised when a companion is configured, so in
     direct-only mode the model never tries to call a PC that is not there. */
  if (includePc) {
    defs.push(
      toolDef('pc.stats', 'Stats of the companion PC (cpu, ram, uptime)', {}),
      toolDef('web.fetch', 'Fetch a public web page as plain text (max 64KB)',
        { url: str }, ['url']),
      toolDef('file.list', 'List files in the companion PC workspace folder',
        { path: str }),
      toolDef('file.read', 'Read a text file from the companion PC workspace',
        { path: str }, ['path']));
  }
  return defs;
}
var PC_TOOLS = { 'pc.stats': 1, 'web.fetch': 1, 'file.list': 1, 'file.read': 1 };

function listText(items, render) {
  if (!items.length) { return '(none)'; }
  var out = [];
  for (var i = 0; i < items.length; i++) { out.push(render(items[i], i)); }
  return out.join('\n');
}

function executeLocalTool(name, args, cb) {
  var text;
  try {
    if (name === 'note.add') {
      text = trim(args.text);
      if (!text) { return cb('error: note text is empty'); }
      state.notes.push({ text: capText(text, 500), ts: Date.now() });
      saveAll(); renderNotes();
      return cb('note saved: ' + text);
    }
    if (name === 'note.list') {
      return cb(listText(state.notes, function (n, i) {
        return (i + 1) + '. ' + n.text;
      }));
    }
    if (name === 'todo.add') {
      text = trim(args.text);
      if (!text) { return cb('error: todo text is empty'); }
      state.todos.push({ text: capText(text, 200), done: false, ts: Date.now() });
      saveAll(); renderNotes();
      return cb('todo added (#' + state.todos.length + '): ' + text);
    }
    if (name === 'todo.list') {
      return cb(listText(state.todos, function (t, i) {
        return (i + 1) + '. [' + (t.done ? 'x' : ' ') + '] ' + t.text;
      }));
    }
    if (name === 'todo.done') {
      var idx = -1;
      if (typeof args.index === 'number') { idx = Math.floor(args.index) - 1; }
      else if (args.text) {
        var needle = trim(args.text).toLowerCase();
        for (var i = 0; i < state.todos.length; i++) {
          if (state.todos[i].text.toLowerCase().indexOf(needle) >= 0) { idx = i; break; }
        }
      }
      if (idx < 0 || idx >= state.todos.length) {
        return cb('error: no matching todo');
      }
      state.todos[idx].done = true;
      saveAll(); renderNotes();
      return cb('todo done: ' + state.todos[idx].text);
    }
    if (name === 'memory.set') {
      var key = trim(args.key);
      if (!key) { return cb('error: memory key is empty'); }
      var keys = Object.keys(state.memory);
      if (!state.memory.hasOwnProperty(key) && keys.length >= 50) {
        return cb('error: memory is full (50 keys)');
      }
      state.memory[key] = capText(args.value, 500);
      saveAll(); renderNotes();
      return cb('remembered ' + key + ' = ' + state.memory[key]);
    }
    if (name === 'memory.get') {
      var k = trim(args.key);
      return cb(state.memory.hasOwnProperty(k)
        ? k + ' = ' + state.memory[k] : 'nothing remembered for "' + k + '"');
    }
    if (name === 'clock.now') {
      return cb(new Date().toString());
    }
    if (name === 'calc') {
      return cb(String(args.expression) + ' = ' + calcEval(args.expression));
    }
    if (name === 'battery') {
      if (navigator.getBattery) {
        navigator.getBattery().then(function (b) {
          cb('battery ' + Math.round(b.level * 100) + '%' +
             (b.charging ? ' (charging)' : ''));
        }, function () { cb('battery level unavailable on this device'); });
        return;
      }
      return cb('battery level unavailable on this device');
    }
    if (name === 'schedule.add') {
      var task = trim(args.task);
      if (!task) { return cb('error: schedule task is empty'); }
      if (state.schedules.length >= SCHEDULE_CAP) {
        return cb('error: too many schedules (max ' + SCHEDULE_CAP +
          ') - cancel one first');
      }
      var when = parseScheduleWhen(args, Date.now());
      var sched = addSchedule(capText(task, 300), when.at, when.repeat);
      return cb('scheduled (#' + (state.schedules.indexOf(sched) + 1) +
        ') for ' + formatScheduleTime(sched.at) +
        (sched.repeat !== 'none' ? ', repeating ' + sched.repeat : '') +
        ': ' + sched.task);
    }
    if (name === 'schedule.list') {
      sortSchedules();
      return cb(listText(state.schedules, function (sc, i) {
        return (i + 1) + '. ' + scheduleLine(sc);
      }));
    }
    if (name === 'schedule.cancel') {
      var cancelled = cancelSchedule(args);
      if (!cancelled) { return cb('error: no matching schedule'); }
      return cb('cancelled schedule: ' + scheduleLine(cancelled));
    }
    return cb('error: unknown tool ' + name);
  } catch (e) {
    return cb('error: ' + (e && e.message ? e.message : e));
  }
}

function executeTool(dottedName, args, cb) {
  if (dottedName === 'camera.look') {
    startCameraLook(args && args.question, cb);
    return;
  }
  if (PC_TOOLS[dottedName]) {
    if (!companionBase()) {
      return cb('error: ' + dottedName + ' needs the optional PC companion, ' +
        'which is not configured in Settings');
    }
    xhr('POST', '/api/tool', { name: dottedName, arguments: args }, 20000,
      function (err, json) {
        if (err) { return cb('error: companion tool failed - ' + err); }
        cb(String(json.result == null ? '' : json.result));
      });
    return;
  }
  executeLocalTool(dottedName, args, cb);
}


/* ---------- schedules (Alarm API + in-app watcher) ---------- */
/* Firing path, in order of preference: mozAlarms wakes the app at the
   due time even when closed; a 30s in-app watcher covers builds without
   mozAlarms and alarms missed while the phone was off; startup sweeps
   anything overdue. lastFired dedupes so one occurrence fires once. */
function registerAlarm(sched) {
  if (!navigator.mozAlarms || !navigator.mozAlarms.add) { return; }
  try {
    var req = navigator.mozAlarms.add(new Date(sched.at),
      'honorTimezone', { kaiclawScheduleId: sched.id });
    req.onsuccess = function () {
      sched.alarmId = req.result;
      saveAll();
    };
    req.onerror = function () { sched.alarmId = null; };
  } catch (e) { sched.alarmId = null; }
}
function unregisterAlarm(sched) {
  if (sched.alarmId == null) { return; }
  try {
    if (navigator.mozAlarms && navigator.mozAlarms.remove) {
      navigator.mozAlarms.remove(sched.alarmId);
    }
  } catch (e) { /* alarm already gone */ }
  sched.alarmId = null;
}
function addSchedule(task, at, repeat) {
  var sched = { id: 's' + Date.now() + '_' + (++idCounter), at: at,
                task: task, repeat: repeat || 'none', alarmId: null,
                created: Date.now(), lastFired: 0 };
  state.schedules.push(sched);
  sortSchedules();
  saveAll();
  registerAlarm(sched);
  armScheduleTimer();
  renderNotes();
  return sched;
}
function cancelSchedule(ref) {
  sortSchedules();
  var idx = -1;
  var i;
  if (ref && ref.id) {
    for (i = 0; i < state.schedules.length; i++) {
      if (state.schedules[i].id === ref.id) { idx = i; break; }
    }
  } else if (ref && typeof ref.index === 'number') {
    idx = Math.floor(ref.index) - 1;
  }
  if (idx < 0 || idx >= state.schedules.length) { return null; }
  var sched = state.schedules[idx];
  unregisterAlarm(sched);
  state.schedules.splice(idx, 1);
  saveAll();
  armScheduleTimer();
  renderNotes();
  return sched;
}
function notifySchedule(task) {
  try {
    if (navigator.vibrate) { navigator.vibrate([200, 100, 200]); }
  } catch (e) { /* no vibrator */ }
  try {
    if (typeof Notification !== 'undefined' && Notification &&
        Notification.permission === 'granted') {
      new Notification('KaiClaw', { body: capText(task, 120) });
    }
  } catch (e2) { /* notifications unavailable; history entry stands */ }
}
function fireSchedule(sched, late) {
  var occurrence = sched.at;
  if (sched.lastFired === occurrence) { return; }
  sched.lastFired = occurrence;
  if (sched.repeat && sched.repeat !== 'none') {
    sched.at = nextOccurrence(occurrence, sched.repeat, Date.now());
    sortSchedules();
    saveAll();
    registerAlarm(sched);
  } else {
    unregisterAlarm(sched);
    var idx = state.schedules.indexOf(sched);
    if (idx >= 0) { state.schedules.splice(idx, 1); }
    saveAll();
  }
  renderNotes();
  notifySchedule(sched.task);
  pushHistory('system', '⏰ Scheduled' + (late ? ' (late)' : '') + ': ' +
    sched.task);
  if (activeMode(state.settings) === 'none') {
    pushHistory('error', 'Scheduled task could not run: KaiClaw is not ' +
      'configured yet (Settings).');
    return;
  }
  agentQueue.push(sched.task);
  processAgentQueue();
}
/* Scheduled tasks run one at a time, after any chat/voice/camera work
   already in flight finishes. */
function processAgentQueue() {
  if (busy || rec || cam || !agentQueue.length) { return; }
  var task = agentQueue.shift();
  pushHistory('user', task);
  startAgent();
}
/* Precise in-app firing: wake at the next due time (30s cap as a
   safety net), instead of only polling. */
function armScheduleTimer() {
  if (scheduleTimer) { clearTimeout(scheduleTimer); scheduleTimer = null; }
  if (!state.schedules.length) { return; }
  sortSchedules();
  var delay = state.schedules[0].at - Date.now();
  if (delay < 250) { delay = 250; }
  if (delay > 30000) { delay = 30000; }
  scheduleTimer = setTimeout(checkDueSchedules, delay);
}
function checkDueSchedules() {
  var now = Date.now();
  var due = [];
  for (var i = 0; i < state.schedules.length; i++) {
    if (state.schedules[i].at <= now) { due.push(state.schedules[i]); }
  }
  due.sort(function (a, b) { return a.at - b.at; });
  for (var j = 0; j < due.length; j++) {
    fireSchedule(due[j], now - due[j].at > 120000);
  }
  armScheduleTimer();
}
function initSchedules() {
  if (navigator.mozSetMessageHandler) {
    try {
      navigator.mozSetMessageHandler('alarm', function (mozAlarm) {
        var data = mozAlarm && mozAlarm.data;
        var found = null;
        if (data && data.kaiclawScheduleId) {
          for (var i = 0; i < state.schedules.length; i++) {
            if (state.schedules[i].id === data.kaiclawScheduleId) {
              found = state.schedules[i];
              break;
            }
          }
        }
        if (found && found.at <= Date.now() + 60000) {
          fireSchedule(found, Date.now() - found.at > 120000);
        }
        checkDueSchedules();
      });
    } catch (e) { /* watcher below still covers firing while open */ }
  }
  /* Re-register alarms for everything pending (ids from a previous
     install/session may be stale), then sweep anything overdue. */
  for (var i = 0; i < state.schedules.length; i++) {
    if (state.schedules[i].at > Date.now()) {
      registerAlarm(state.schedules[i]);
    }
  }
  setInterval(checkDueSchedules, 30000);
  checkDueSchedules();
  armScheduleTimer();
}

/* ---------- companion XHR ---------- */
function companionBase() {
  var url = trim(state.settings.url);
  if (!url) { return ''; }
  if (url.indexOf('http://') !== 0 && url.indexOf('https://') !== 0) {
    url = 'http://' + url;
  }
  return url.replace(/\/+$/, '');
}
function xhr(method, path, body, timeoutMs, cb) {
  var base = companionBase();
  if (!base) { return cb('no companion URL set - open Settings', null); }
  var req = new XMLHttpRequest();
  var done = false;
  function finish(err, json) { if (!done) { done = true; cb(err, json); } }
  req.open(method, base + path, true);
  req.timeout = timeoutMs;
  if (body) { req.setRequestHeader('Content-Type', 'application/json'); }
  if (state.settings.token) {
    req.setRequestHeader('X-KaiClaw-Token', state.settings.token);
  }
  req.onreadystatechange = function () {
    if (req.readyState !== 4) { return; }
    if (req.status === 0) {
      return finish('companion unreachable at ' + base +
        ' (same Wi-Fi? server running?)', null);
    }
    var json = null;
    try { json = JSON.parse(req.responseText); } catch (e) { /* handled below */ }
    if (req.status >= 200 && req.status < 300) {
      if (!json) { return finish('companion sent malformed JSON', null); }
      return finish(null, json);
    }
    finish('HTTP ' + req.status +
      (json && json.error ? ': ' + json.error : ''), null);
  };
  req.ontimeout = function () { finish('companion timed out', null); };
  req.onerror = function () {
    finish('companion unreachable at ' + base + ' (same Wi-Fi? server running?)', null);
  };
  req.send(body ? JSON.stringify(body) : null);
}

/* ---------- direct mode: phone -> Cloudflare Workers AI ---------- */
/* Pure helpers (also exercised under node by the test suite). */
function activeMode(settings) {
  if (trim(settings.cfAccount) && trim(settings.cfToken)) { return 'direct'; }
  if (trim(settings.url)) { return 'companion'; }
  return 'none';
}
function modelShort(model) {
  model = trim(model) || DEFAULT_MODEL;
  var slash = model.lastIndexOf('/');
  return slash >= 0 ? model.substring(slash + 1) : model;
}
function directUrl(accountId) {
  return 'https://api.cloudflare.com/client/v4/accounts/' +
    encodeURIComponent(trim(accountId)) + '/ai/v1/chat/completions';
}
function directPayload(settings, messages, tools) {
  var model = trim(settings.model) || DEFAULT_MODEL;
  var payload = { model: model, messages: messages };
  if (model.indexOf('gpt-oss') >= 0) { payload.reasoning_effort = 'low'; }
  if (tools && tools.length) {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }
  return payload;
}

/* Parse kaiclaw.json config-file text. Pure; throws Error with a plain
   message on bad input. Accepts snake_case and camelCase keys. */
function parseConfig(text) {
  var data;
  try { data = JSON.parse(text); }
  catch (e) { throw new Error('kaiclaw.json is not valid JSON'); }
  if (!data || typeof data !== 'object') {
    throw new Error('kaiclaw.json must be a JSON object');
  }
  function pick(a, b) {
    var v = data[a] != null ? data[a] : data[b];
    return typeof v === 'string' ? trim(v) : '';
  }
  var cfg = {
    cfAccount: pick('account_id', 'accountId'),
    cfToken: pick('api_token', 'apiToken'),
    model: pick('model', 'model'),
    url: pick('companion_url', 'companionUrl')
  };
  if (!cfg.url) { cfg.url = pick('url', 'url'); }
  if (!(cfg.cfAccount && cfg.cfToken) && !cfg.url) {
    throw new Error('kaiclaw.json needs account_id + api_token ' +
      '(or companion_url)');
  }
  return cfg;
}

/* One direct chat completion. cb(err, message) where message is the
   OpenAI-shaped {content, tool_calls?} the agent loop already consumes. */
function directChat(messages, tools, timeoutMs, cb) {
  directChatPayload(directPayload(state.settings, messages, tools),
    timeoutMs, cb);
}
function directChatPayload(payload, timeoutMs, cb) {
  var settings = state.settings;
  var req;
  try {
    /* mozSystem = systemXHR: bypasses CORS for privileged apps. */
    req = new XMLHttpRequest({ mozSystem: true });
  } catch (e) {
    req = new XMLHttpRequest();
  }
  var done = false;
  function finish(err, msg) { if (!done) { done = true; cb(err, msg); } }
  req.open('POST', directUrl(settings.cfAccount), true);
  req.timeout = timeoutMs;
  req.setRequestHeader('Content-Type', 'application/json');
  req.setRequestHeader('Authorization', 'Bearer ' + trim(settings.cfToken));
  req.onreadystatechange = function () {
    if (req.readyState !== 4) { return; }
    if (req.status === 0) {
      return finish('network error (status 0) calling Cloudflare - could ' +
        'be no network connection, a TLS/certificate problem on Gecko 48, ' +
        'or the systemXHR permission not being granted by the installer', null);
    }
    if (req.status < 200 || req.status >= 300) {
      return finish('Cloudflare HTTP ' + req.status + ': ' +
        capText(req.responseText, 200), null);
    }
    var json = null;
    try { json = JSON.parse(req.responseText); } catch (e) { /* below */ }
    var msg = json && json.choices && json.choices[0] &&
      json.choices[0].message;
    if (!msg) {
      return finish('Cloudflare reply had no choices[0].message: ' +
        capText(req.responseText, 200), null);
    }
    finish(null, { content: msg.content || '', tool_calls: msg.tool_calls });
  };
  req.ontimeout = function () { finish('Cloudflare request timed out', null); };
  req.onerror = function () {
    finish('network error calling Cloudflare - could be no network ' +
      'connection, a TLS/certificate problem on Gecko 48, or the ' +
      'systemXHR permission not being granted by the installer', null);
  };
  req.send(JSON.stringify(payload));
}

/* Single model-call entry point shared by the agent loop and the
   Settings test: direct when Cloudflare details are set, else companion. */
function modelCall(messages, tools, timeoutMs, cb) {
  if (activeMode(state.settings) === 'direct') {
    return directChat(messages, tools, timeoutMs, cb);
  }
  xhr('POST', '/api/chat', { messages: messages, tools: tools }, timeoutMs,
    function (err, json) {
      if (err) { return cb(err, null); }
      cb(null, json.message || {});
    });
}

/* ---------- voice: pure helpers (node-tested) ---------- */
var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/* bytes: Array or Uint8Array. Manual codec: no btoa/atob dependency and
   no giant String.fromCharCode argument lists on long recordings. */
function base64EncodeBytes(bytes) {
  var out = '';
  var i = 0;
  var n = bytes.length;
  while (i + 2 < n) {
    var v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64.charAt((v >> 18) & 63) + B64.charAt((v >> 12) & 63) +
           B64.charAt((v >> 6) & 63) + B64.charAt(v & 63);
    i += 3;
  }
  if (n - i === 1) {
    var v1 = bytes[i] << 16;
    out += B64.charAt((v1 >> 18) & 63) + B64.charAt((v1 >> 12) & 63) + '==';
  } else if (n - i === 2) {
    var v2 = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64.charAt((v2 >> 18) & 63) + B64.charAt((v2 >> 12) & 63) +
           B64.charAt((v2 >> 6) & 63) + '=';
  }
  return out;
}
function base64DecodeBytes(text) {
  text = String(text || '').replace(/[^A-Za-z0-9+/=]/g, '');
  var bytes = [];
  var i = 0;
  while (i + 3 < text.length) {
    var a = B64.indexOf(text.charAt(i));
    var b = B64.indexOf(text.charAt(i + 1));
    var c = text.charAt(i + 2) === '=' ? -1 : B64.indexOf(text.charAt(i + 2));
    var d = text.charAt(i + 3) === '=' ? -1 : B64.indexOf(text.charAt(i + 3));
    if (a < 0 || b < 0) { break; }
    bytes.push(((a << 2) | (b >> 4)) & 255);
    if (c >= 0) {
      bytes.push((((b & 15) << 4) | (c >> 2)) & 255);
      if (d >= 0) { bytes.push((((c & 3) << 6) | d) & 255); }
    }
    i += 4;
  }
  return bytes;
}
function formatDuration(seconds) {
  seconds = Math.max(0, Math.round(seconds || 0));
  var m = Math.floor(seconds / 60);
  var sec = seconds % 60;
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}
/* Reply text -> something worth listening to: no tool traces, no
   markdown, no URLs read aloud, capped (Aura bills per character:
   ~2,727 neurons per 1,000 chars, so 400 chars is ~1,100 neurons). */
function speakableText(text) {
  var lines = String(text == null ? '' : text).split('\n');
  var kept = [];
  for (var i = 0; i < lines.length; i++) {
    if (/^\s*(⚙|tool:)/.test(lines[i])) { continue; }
    kept.push(lines[i]);
  }
  var out = kept.join(' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/[^\s)]+/g, 'link')
    .replace(/[*_\x60#>]/g, '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ');
  out = trim(out);
  if (out.length > 400) {
    var cut = out.substring(0, 360);
    var space = cut.lastIndexOf(' ');
    if (space > 200) { cut = cut.substring(0, space); }
    out = cut + '... Full reply is on screen.';
  }
  return out;
}
/* Speech models are NOT on the OpenAI-compatible /ai/v1 surface; they
   live on the native REST endpoint with {result: {...}} responses. */
function nativeRunUrl(accountId, model) {
  return 'https://api.cloudflare.com/client/v4/accounts/' +
    encodeURIComponent(trim(accountId)) + '/ai/run/' +
    trim(model).replace(/^\/+/, '');
}
function whisperPayload(base64Audio) { return { audio: base64Audio }; }
function auraPayload(text) {
  /* MeloTTS was deprecated 2026-11-20 (HTTP 410 / error 5028);
     Cloudflare's replacement is Deepgram Aura-2. */
  return { text: speakableText(text), speaker: 'luna' };
}

/* One native Workers AI call returning JSON (Whisper). cb(err, result). */
function cfRun(model, payload, timeoutMs, cb) {
  var settings = state.settings;
  var req;
  try { req = new XMLHttpRequest({ mozSystem: true }); }
  catch (e) { req = new XMLHttpRequest(); }
  var done = false;
  function finish(err, result) { if (!done) { done = true; cb(err, result); } }
  req.open('POST', nativeRunUrl(settings.cfAccount, model), true);
  req.timeout = timeoutMs;
  req.setRequestHeader('Content-Type', 'application/json');
  req.setRequestHeader('Authorization', 'Bearer ' + trim(settings.cfToken));
  req.onreadystatechange = function () {
    if (req.readyState !== 4) { return; }
    if (req.status === 0) {
      return finish('network error (status 0) calling Cloudflare - could ' +
        'be no network connection, a TLS/certificate problem on Gecko 48, ' +
        'or the systemXHR permission not being granted by the installer', null);
    }
    if (req.status < 200 || req.status >= 300) {
      return finish('Cloudflare HTTP ' + req.status + ': ' +
        capText(req.responseText, 200), null);
    }
    var json = null;
    try { json = JSON.parse(req.responseText); } catch (e) { /* below */ }
    if (!json || json.result == null) {
      return finish('Cloudflare reply had no result: ' +
        capText(req.responseText, 200), null);
    }
    finish(null, json.result);
  };
  req.ontimeout = function () { finish('Cloudflare request timed out', null); };
  req.onerror = function () {
    finish('network error calling Cloudflare - could be no network ' +
      'connection, a TLS/certificate problem on Gecko 48, or the ' +
      'systemXHR permission not being granted by the installer', null);
  };
  req.send(JSON.stringify(payload));
}


/* Native Workers AI call returning raw audio bytes (Aura TTS returns an
   MP3 stream, not JSON). cb(err, arrayBuffer). */
function cfRunBinary(model, payload, timeoutMs, cb) {
  var settings = state.settings;
  var req;
  try { req = new XMLHttpRequest({ mozSystem: true }); }
  catch (e) { req = new XMLHttpRequest(); }
  var done = false;
  function finish(err, buf) { if (!done) { done = true; cb(err, buf); } }
  req.open('POST', nativeRunUrl(settings.cfAccount, model), true);
  req.timeout = timeoutMs;
  req.responseType = 'arraybuffer';
  req.setRequestHeader('Content-Type', 'application/json');
  req.setRequestHeader('Authorization', 'Bearer ' + trim(settings.cfToken));
  req.onreadystatechange = function () {
    if (req.readyState !== 4) { return; }
    if (req.status === 0) {
      return finish('network error (status 0) calling Cloudflare', null);
    }
    if (req.status < 200 || req.status >= 300) {
      var msg = '';
      try {
        var bytes = new Uint8Array(req.response || new ArrayBuffer(0));
        for (var i = 0; i < bytes.length && i < 200; i++) {
          msg += String.fromCharCode(bytes[i]);
        }
      } catch (e) { /* keep empty */ }
      return finish('Cloudflare HTTP ' + req.status + ': ' + msg, null);
    }
    if (!req.response || !req.response.byteLength) {
      return finish('Cloudflare sent no audio.', null);
    }
    finish(null, req.response);
  };
  req.ontimeout = function () { finish('Cloudflare request timed out', null); };
  req.onerror = function () { finish('network error calling Cloudflare', null); };
  req.send(JSON.stringify(payload));
}

/* ---------- agent loop (runs on the phone) ---------- */
function systemPrompt() {
  var lines = [state.settings.soul || DEFAULT_SOUL, ''];
  var keys = Object.keys(state.memory);
  if (keys.length) {
    lines.push('Remembered facts:');
    for (var i = 0; i < keys.length && i < 20; i++) {
      lines.push('- ' + keys[i] + ': ' + capText(state.memory[keys[i]], 120));
    }
    lines.push('');
  }
  var nowDate = new Date();
  lines.push('Current local time: ' + nowDate.toString() +
    ' (UTC offset ' + (-nowDate.getTimezoneOffset() / 60) + 'h).');
  lines.push('Scheduling: when the user asks for a reminder or a future ' +
    'or repeating task, use schedule_add (in_minutes for relative times, ' +
    'at_iso YYYY-MM-DDTHH:MM local for clock times, repeat daily/hourly ' +
    'when asked). The task text is the instruction you will receive when ' +
    'it fires, so write it self-contained, e.g. "Remind the user to ' +
    'drink water" or "Summarise the user\'s todos". Confirm the time ' +
    'back to the user. Use schedule_list/schedule_cancel to manage them.');
  lines.push('Camera: camera_look opens the camera for the user to take ' +
    'a photo and answers a question about it. Use it when asked to look ' +
    'at, read, or identify something in front of the user.');
  lines.push('Work agentically: break multi-part requests into steps, ' +
    'call tools one stage at a time when later steps depend on earlier ' +
    'results, check each tool result, and keep going until the whole ' +
    'request is done - do not stop after the first tool if more remains. ' +
    'Verify with a read tool (list/get) when it matters.');
  lines.push('Tools: notes/todos/memory/clock/calc/battery/schedule/' +
    'camera run on the phone' +
    (companionBase()
      ? '; pc_stats, web_fetch, file_list, file_read run on the companion PC'
      : '') +
    '. There is no shell tool. Answer in a few short lines - the screen is tiny.');
  return lines.join('\n');
}
function buildMessages() {
  var msgs = [{ role: 'system', content: systemPrompt() }];
  var convo = [];
  for (var i = 0; i < state.history.length; i++) {
    var h = state.history[i];
    if (h.role === 'user' || h.role === 'assistant') { convo.push(h); }
  }
  convo = convo.slice(-CONTEXT_CAP);
  for (var j = 0; j < convo.length; j++) {
    msgs.push({ role: convo[j].role, content: convo[j].text });
  }
  return msgs;
}

function pushHistory(role, text, extra) {
  var entry = { id: 'm' + Date.now() + '_' + (++idCounter),
                role: role, text: capText(text, 2000) };
  if (extra && extra.voice) { entry.voice = extra.voice; }
  if (extra && extra.photo) { entry.photo = true; }
  state.history.push(entry);
  if (state.history.length > HISTORY_CAP) {
    state.history = state.history.slice(-HISTORY_CAP);
  }
  saveAll();
  renderHistory();
  return entry;
}
function historyById(idValue) {
  for (var i = 0; i < state.history.length; i++) {
    if (state.history[i].id === idValue) { return state.history[i]; }
  }
  return null;
}

function setAgentStatus(text) {
  var el = id('status');
  if (el) { el.textContent = text; el.className = 'ok'; }
}
function agentStep(working, step) {
  setAgentStatus('thinking · step ' + (step + 1) + '/' + MAX_STEPS);
  modelCall(working, toolDefs(!!companionBase()), 90000,
    function (err, msg) {
      if (err) {
        busy = false;
        pendingSpeak = false;
        checkStatus();
        pushHistory('error', 'KaiClaw could not reach the model: ' + err);
        processAgentQueue();
        return;
      }
      msg = msg || {};
      var calls = msg.tool_calls || [];
      if (calls.length && step < MAX_STEPS) {
        working.push({ role: 'assistant', content: msg.content || '',
                       tool_calls: calls });
        runCalls(calls, 0, working, step, function () {
          agentStep(working, step + 1);
        });
        return;
      }
      busy = false;
      checkStatus();
      var reply = trim(msg.content);
      if (!reply && calls.length) {
        reply = '(stopped after ' + MAX_STEPS + ' tool steps)';
      }
      var entry = pushHistory('assistant', reply || '(empty reply from model)');
      /* Voice mode: a voice-note question gets a spoken answer. The
         Settings toggle extends that to typed chats too. */
      if ((pendingSpeak || state.settings.speakReplies) &&
          activeMode(state.settings) === 'direct') {
        speakEntry(entry);
      }
      pendingSpeak = false;
      processAgentQueue();
    });
}
function runCalls(calls, index, working, step, done) {
  if (index >= calls.length) { return done(); }
  var call = calls[index];
  var fn = (call && call.function) || {};
  var dotted = String(fn.name || '').replace('_', '.');
  var args = {};
  try { args = JSON.parse(fn.arguments || '{}'); } catch (e) { args = {}; }
  executeTool(dotted, args, function (result) {
    pushHistory('tool', '⚙ [' + (step + 1) + '] ' + dotted + ' → ' +
      capText(result, 160));
    working.push({ role: 'tool', tool_call_id: call.id || ('call_' + index),
                   content: capText(result, 4000) });
    runCalls(calls, index + 1, working, step, done);
  });
}
/* User entry already in history; run the loop over the conversation. */
function startAgent() {
  if (activeMode(state.settings) === 'none') {
    pushHistory('error', 'Not configured yet. Press SoftLeft to open ' +
      'Settings and enter your Cloudflare Account ID + Workers AI token ' +
      '(direct mode, no PC needed) - or a companion URL for mock/PC tools.');
    return;
  }
  busy = true;
  agentStep(buildMessages(), 0);
}
function sendChat() {
  var input = id('chat-input');
  var text = trim(input.value);
  if (!text || busy || rec) { return; }
  input.value = '';
  pendingSpeak = false;
  pushHistory('user', text);
  startAgent();
}

/* ---------- voice notes: record, transcribe, speak ---------- */
function setVoiceStatus(text, recording) {
  var el = id('voice-status');
  if (!el) { return; }
  el.textContent = text;
  el.className = recording ? 'recording' : '';
}
function updateVoiceButton() {
  var btn = id('voice-btn');
  if (!btn) { return; }
  if (rec) {
    btn.textContent = 'Stop ' + formatDuration((Date.now() - rec.started) / 1000);
    btn.className = 'recording';
    id('soft-right').textContent = 'Cancel';
  } else {
    btn.textContent = 'Voice';
    btn.className = '';
    if (screen === 'chat') { id('soft-right').textContent = 'Clear'; }
  }
}
function stopPlayback() {
  if (playingAudio) {
    try { playingAudio.pause(); } catch (e) { /* already stopped */ }
  }
  playingAudio = null;
  playingId = null;
}
function playUrl(entry, url) {
  stopPlayback();
  var audio;
  try { audio = new Audio(url); }
  catch (e) {
    setVoiceStatus('Audio playback is not available on this device.');
    return;
  }
  playingAudio = audio;
  playingId = entry.id;
  audio.onended = function () {
    if (playingId === entry.id) { stopPlayback(); renderHistory(true); }
  };
  audio.onerror = function () {
    if (playingId === entry.id) {
      stopPlayback();
      setVoiceStatus('Could not play that audio on this device.');
      renderHistory(true);
    }
  };
  renderHistory(true);
  try {
    var attempt = audio.play();
    if (attempt && attempt.catch) {
      attempt.catch(function () {
        if (playingId === entry.id) {
          stopPlayback();
          setVoiceStatus('Playback was blocked or failed on this device.');
          renderHistory(true);
        }
      });
    }
  } catch (e) {
    stopPlayback();
    setVoiceStatus('Playback failed: ' + (e && e.message ? e.message : e));
    renderHistory(true);
  }
}
/* Fetch (once, cached for the session) and play a spoken reply. */
function speakEntry(entry) {
  if (audioCache[entry.id]) { playUrl(entry, audioCache[entry.id]); return; }
  if (activeMode(state.settings) !== 'direct') {
    setVoiceStatus('Voice needs direct Cloudflare mode - add your ' +
      'Cloudflare details in Settings.');
    return;
  }
  if (!speakableText(entry.text)) {
    setVoiceStatus('Nothing speakable in that reply.');
    return;
  }
  loadingAudioId = entry.id;
  setVoiceStatus('Making voice note...');
  renderHistory(true);
  cfRunBinary(TTS_MODEL, auraPayload(entry.text), 90000, function (err, buf) {
    loadingAudioId = null;
    if (err) {
      setVoiceStatus('Voice reply failed: ' + err);
      renderHistory(true);
      return;
    }
    var blob = new Blob([buf], { type: 'audio/mpeg' });
    audioCache[entry.id] = URL.createObjectURL(blob);
    setVoiceStatus('Voice note ready.');
    playUrl(entry, audioCache[entry.id]);
  });
}
function togglePlayEntry(entry) {
  if (!entry) { return; }
  if (playingId === entry.id) {
    stopPlayback();
    renderHistory(true);
    return;
  }
  if (audioCache[entry.id]) { playUrl(entry, audioCache[entry.id]); return; }
  if (entry.role === 'assistant') { speakEntry(entry); return; }
  setVoiceStatus('That voice note audio was from an earlier session; ' +
    'only the transcript was kept.');
}

function stopStreamTracks(stream) {
  if (!stream) { return; }
  try {
    if (stream.getTracks) {
      var tracks = stream.getTracks();
      for (var i = 0; i < tracks.length; i++) { tracks[i].stop(); }
      return;
    }
  } catch (e) { /* fall through */ }
  try { if (stream.stop) { stream.stop(); } } catch (e2) { /* gone */ }
}
function endRecordingUi() {
  if (rec && rec.tick) { clearInterval(rec.tick); }
  if (rec && rec.autoStop) { clearTimeout(rec.autoStop); }
  rec = null;
  updateVoiceButton();
}
function toggleVoice() {
  if (rec) { stopRecording(false); return; }
  if (busy) {
    setVoiceStatus('KaiClaw is busy - wait for the reply, then record.');
    return;
  }
  if (activeMode(state.settings) !== 'direct') {
    setVoiceStatus('Voice needs direct Cloudflare mode - add your ' +
      'Cloudflare details in Settings (companion/mock cannot transcribe).');
    return;
  }
  stopPlayback();
  var getUM = navigator.mozGetUserMedia || navigator.getUserMedia;
  if (!getUM || typeof MediaRecorder === 'undefined') {
    startDictation();
    return;
  }
  setVoiceStatus('Asking for the microphone...');
  try {
    getUM.call(navigator, { audio: true }, function (stream) {
      startRecorder(stream);
    }, function (err) {
      setVoiceStatus('Microphone unavailable or permission denied' +
        (err && err.name ? ' (' + err.name + ')' : '') +
        '. Grant the mic prompt, or type instead.');
    });
  } catch (e) {
    setVoiceStatus('Microphone failed to start: ' +
      (e && e.message ? e.message : e));
  }
}
function startRecorder(stream) {
  var recorder = null;
  var mime = '';
  var candidates = ['audio/ogg; codecs=opus', 'audio/ogg', ''];
  for (var i = 0; i < candidates.length && !recorder; i++) {
    try {
      if (candidates[i] && MediaRecorder.isTypeSupported &&
          !MediaRecorder.isTypeSupported(candidates[i])) { continue; }
      recorder = candidates[i]
        ? new MediaRecorder(stream, { mimeType: candidates[i] })
        : new MediaRecorder(stream);
      mime = candidates[i];
    } catch (e) { recorder = null; }
  }
  if (!recorder) {
    stopStreamTracks(stream);
    setVoiceStatus('This build cannot record audio (MediaRecorder ' +
      'refused every format). Trying dictation instead...');
    startDictation();
    return;
  }
  rec = { recorder: recorder, stream: stream, chunks: [], mime: mime,
          started: Date.now(), cancelled: false, tick: null,
          autoStop: null, dictation: false };
  recorder.ondataavailable = function (e) {
    if (rec && e.data && e.data.size) { rec.chunks.push(e.data); }
  };
  recorder.onstop = function () { finishRecording(); };
  recorder.onerror = function () {
    var was = rec;
    endRecordingUi();
    if (was) { stopStreamTracks(was.stream); }
    setVoiceStatus('Recording failed on this device. Type instead, or ' +
      'try Voice again.');
  };
  try { recorder.start(); }
  catch (e) {
    endRecordingUi();
    stopStreamTracks(stream);
    setVoiceStatus('Recording failed to start: ' +
      (e && e.message ? e.message : e));
    return;
  }
  rec.tick = setInterval(function () {
    updateVoiceButton();
    setVoiceStatus('Recording ' +
      formatDuration((Date.now() - rec.started) / 1000) +
      ' - Voice/Stop to send, SoftRight to cancel', true);
  }, 250);
  rec.autoStop = setTimeout(function () { stopRecording(false); },
    MAX_RECORD_SECONDS * 1000);
  updateVoiceButton();
  setVoiceStatus('Recording 0:00 - Voice/Stop to send, SoftRight to cancel',
    true);
}
function stopRecording(cancelled) {
  if (!rec) { return; }
  if (rec.dictation) {
    var recognition = rec.recognition;
    rec.cancelled = cancelled;
    try { if (cancelled) { recognition.abort(); } else { recognition.stop(); } }
    catch (e) { /* onend may never fire; reset below */ endRecordingUi(); }
    if (cancelled) { setVoiceStatus('Dictation cancelled.'); }
    return;
  }
  rec.cancelled = cancelled;
  try { rec.recorder.stop(); }
  catch (e) {
    var was = rec;
    endRecordingUi();
    stopStreamTracks(was.stream);
    setVoiceStatus(cancelled ? 'Recording cancelled.'
      : 'Recording could not be stopped cleanly.');
  }
}
function finishRecording() {
  var was = rec;
  if (!was) { return; }
  var durMs = Date.now() - was.started;
  var chunks = was.chunks;
  var mime = (was.recorder && was.recorder.mimeType) || was.mime ||
    'audio/ogg';
  endRecordingUi();
  stopStreamTracks(was.stream);
  if (was.cancelled) {
    setVoiceStatus('Recording cancelled.');
    return;
  }
  if (durMs < 500) {
    setVoiceStatus('Too short - tap Voice, speak, then tap Stop.');
    return;
  }
  var blob = new Blob(chunks, { type: mime });
  if (!blob.size) {
    setVoiceStatus('Recording came back empty on this device. Try again.');
    return;
  }
  if (blob.size > 8 * 1024 * 1024) {
    setVoiceStatus('Recording too large to send (' +
      Math.round(blob.size / 1024) + ' KB). Keep voice notes under a minute.');
    return;
  }
  var dur = Math.max(1, Math.round(durMs / 1000));
  var entry = pushHistory('user', 'Transcribing...', { voice: { dur: dur } });
  audioCache[entry.id] = URL.createObjectURL(blob);
  renderHistory();
  transcribeVoiceNote(entry, blob);
}
function transcribeVoiceNote(entry, blob) {
  busy = true;
  setVoiceStatus('Transcribing voice note...');
  var reader = new FileReader();
  reader.onerror = function () {
    busy = false;
    entry.text = '(voice note - could not read the recording)';
    saveAll(); renderHistory(true);
    setVoiceStatus('Could not read the recording on this device.');
  };
  reader.onload = function () {
    var bytes = new Uint8Array(reader.result);
    cfRun(WHISPER_MODEL, whisperPayload(base64EncodeBytes(bytes)), 90000,
      function (err, result) {
        busy = false;
        if (err) {
          entry.text = '(voice note - transcription failed)';
          saveAll(); renderHistory(true);
          setVoiceStatus('Transcription failed: ' + err);
          return;
        }
        var transcript = trim(result.text);
        if (!transcript) {
          entry.text = "(voice note - didn't catch that)";
          saveAll(); renderHistory(true);
          setVoiceStatus("Didn't catch that - try Voice again, closer " +
            'to the mic.');
          return;
        }
        entry.text = capText(transcript, 2000);
        saveAll(); renderHistory();
        setVoiceStatus('Heard: ' + capText(transcript, 60));
        pendingSpeak = true;
        startAgent();
      });
  };
  reader.readAsArrayBuffer(blob);
}
/* Fallback when in-page recording APIs are absent: platform dictation.
   Text only - no playable voice-note bubble on such builds. */
function startDictation() {
  var SR = null;
  if (typeof webkitSpeechRecognition !== 'undefined') {
    SR = webkitSpeechRecognition;
  } else if (typeof SpeechRecognition !== 'undefined') {
    SR = SpeechRecognition;
  }
  if (!SR) {
    setVoiceStatus('Voice is not available on this build: no ' +
      'getUserMedia/MediaRecorder and no platform SpeechRecognition. ' +
      'Type instead.');
    return;
  }
  var recognition;
  try { recognition = new SR(); }
  catch (e) {
    setVoiceStatus('Dictation failed to start: ' +
      (e && e.message ? e.message : e));
    return;
  }
  recognition.lang = 'en-IN';
  recognition.interimResults = false;
  rec = { dictation: true, recognition: recognition, started: Date.now(),
          cancelled: false, transcript: '', tick: null, autoStop: null };
  recognition.onresult = function (e) {
    var text = '';
    for (var i = 0; i < e.results.length; i++) {
      if (e.results[i][0]) { text += e.results[i][0].transcript; }
    }
    if (rec) { rec.transcript = trim(text); }
  };
  recognition.onerror = function (e) {
    var was = rec;
    endRecordingUi();
    if (was && was.cancelled) { return; }
    setVoiceStatus('Dictation failed' +
      (e && e.error ? ' (' + e.error + ')' : '') +
      ' - the platform speech service may not work on this build. ' +
      'Type instead.');
  };
  recognition.onend = function () {
    var was = rec;
    endRecordingUi();
    if (!was || was.cancelled) { return; }
    if (!was.transcript) {
      setVoiceStatus("Didn't catch that - try Voice again.");
      return;
    }
    setVoiceStatus('Heard (dictation, no voice-note audio on this ' +
      'build): ' + capText(was.transcript, 50));
    pushHistory('user', was.transcript);
    pendingSpeak = true;
    startAgent();
  };
  rec.tick = setInterval(updateVoiceButton, 250);
  rec.autoStop = setTimeout(function () { stopRecording(false); },
    MAX_RECORD_SECONDS * 1000);
  try { recognition.start(); }
  catch (e2) {
    endRecordingUi();
    setVoiceStatus('Dictation failed to start: ' +
      (e2 && e2.message ? e2.message : e2));
    return;
  }
  updateVoiceButton();
  setVoiceStatus('Listening (dictation) - Voice/Stop when done, ' +
    'SoftRight to cancel', true);
}


/* ---------- camera: capture a photo, ask the vision model ---------- */
/* Flow: camera_look tool (or # key) -> viewfinder overlay -> user aims
   and presses Enter -> frame downscaled to <=640px JPEG -> vision model
   answers. The tool call waits for the user, 60s max. If in-page video
   capture is unavailable, fall back to the system pick activity. */
function endCameraUi() {
  if (!cam) { return; }
  if (cam.timer) { clearTimeout(cam.timer); }
  if (cam.stream) { stopStreamTracks(cam.stream); }
  if (cam.overlay && cam.overlay.parentNode) {
    cam.overlay.parentNode.removeChild(cam.overlay);
  }
  cam = null;
  if (screen === 'chat') { id('soft-right').textContent = 'Clear'; }
}
function finishCamera(result) {
  var was = cam;
  endCameraUi();
  if (was && was.cb) { was.cb(result); }
  processAgentQueue();
}
function startCameraLook(question, cb) {
  question = trim(question) ||
    'Describe what you see briefly. Read any text you can see.';
  if (cam) { return cb('error: camera is already open'); }
  if (activeMode(state.settings) !== 'direct') {
    return cb('error: camera needs direct Cloudflare mode - add your ' +
      'Cloudflare details in Settings (companion/mock has no vision)');
  }
  stopPlayback();
  var getUM = navigator.mozGetUserMedia || navigator.getUserMedia;
  if (!getUM) {
    pickPhotoFallback(question, cb,
      'getUserMedia is not available on this build');
    return;
  }
  setVoiceStatus('Asking for the camera...');
  try {
    getUM.call(navigator, { video: true }, function (stream) {
      showViewfinder(stream, question, cb);
    }, function (err) {
      pickPhotoFallback(question, cb, 'camera unavailable or ' +
        'permission denied' + (err && err.name ? ' (' + err.name + ')' : ''));
    });
  } catch (e) {
    pickPhotoFallback(question, cb, 'camera failed to start: ' +
      (e && e.message ? e.message : e));
  }
}
function showViewfinder(stream, question, cb) {
  var overlay = document.createElement('div');
  overlay.className = 'camera-overlay';
  var video = document.createElement('video');
  video.className = 'camera-video';
  video.setAttribute('autoplay', 'autoplay');
  var label = document.createElement('div');
  label.className = 'camera-status';
  label.textContent = 'Point camera, Enter to capture, SoftRight to cancel';
  overlay.appendChild(video);
  overlay.appendChild(label);
  id('screen-chat').appendChild(overlay);
  cam = { stream: stream, video: video, overlay: overlay,
          question: question, cb: cb, timer: null };
  try { video.mozSrcObject = stream; } catch (e) { /* below */ }
  if (!video.mozSrcObject) {
    try { video.srcObject = stream; }
    catch (e2) {
      try { video.src = URL.createObjectURL(stream); }
      catch (e3) { /* capture will report the failure */ }
    }
  }
  try { video.play(); } catch (e4) { /* autoplay attr may cover it */ }
  overlay.addEventListener('click', capturePhoto);
  id('soft-right').textContent = 'Cancel';
  setVoiceStatus('Camera open - Enter to capture, SoftRight to cancel');
  cam.timer = setTimeout(function () {
    finishCamera('error: user did not capture a photo within 60 seconds');
  }, CAMERA_TIMEOUT_MS);
}
function capturePhoto() {
  if (!cam) { return; }
  var video = cam.video;
  var vw = video.videoWidth || 320;
  var vh = video.videoHeight || 240;
  var scale = vw > 640 ? 640 / vw : 1;
  var canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(vw * scale));
  canvas.height = Math.max(1, Math.round(vh * scale));
  var dataUrl = '';
  try {
    canvas.getContext('2d').drawImage(video, 0, 0,
      canvas.width, canvas.height);
    dataUrl = canvas.toDataURL('image/jpeg', 0.7);
  } catch (e) {
    finishCamera('error: could not capture a frame on this device (' +
      (e && e.message ? e.message : e) + ')');
    return;
  }
  var question = cam.question;
  var cb = cam.cb;
  endCameraUi();
  askVision(question, dataUrl, cb);
}
function cancelCamera() {
  if (!cam) { return; }
  setVoiceStatus('Camera cancelled.');
  finishCamera('error: user cancelled the camera capture');
}
/* Fallback: system pick activity (gallery/camera app returns a blob). */
function pickPhotoFallback(question, cb, reason) {
  if (typeof MozActivity === 'undefined') {
    cb('error: ' + reason + ', and no MozActivity pick fallback on ' +
      'this build');
    return;
  }
  setVoiceStatus('Opening photo picker (' + reason + ')...');
  var activity;
  try {
    activity = new MozActivity({ name: 'pick',
                                 data: { type: 'image/jpeg' } });
  } catch (e) {
    cb('error: ' + reason + '; photo picker failed to start: ' +
      (e && e.message ? e.message : e));
    return;
  }
  var settled = false;
  var timer = setTimeout(function () {
    if (!settled) {
      settled = true;
      cb('error: user did not pick a photo within 60 seconds');
    }
  }, CAMERA_TIMEOUT_MS);
  activity.onsuccess = function () {
    if (settled) { return; }
    settled = true;
    clearTimeout(timer);
    var result = activity.result || {};
    var blob = result.blob || result;
    if (!blob || typeof blob.size !== 'number') {
      cb('error: photo picker returned no image');
      return;
    }
    if (blob.size > 4 * 1024 * 1024) {
      cb('error: picked photo is too large (' +
        Math.round(blob.size / 1024) + ' KB, max 4 MB)');
      return;
    }
    var reader = new FileReader();
    reader.onerror = function () {
      cb('error: could not read the picked photo on this device');
    };
    reader.onload = function () {
      downscaleDataUrl(String(reader.result || ''), function (dataUrl) {
        askVision(question, dataUrl, cb);
      });
    };
    reader.readAsDataURL(blob);
  };
  activity.onerror = function () {
    if (settled) { return; }
    settled = true;
    clearTimeout(timer);
    cb('error: ' + reason + '; photo picker was cancelled or failed' +
      (activity.error && activity.error.name
        ? ' (' + activity.error.name + ')' : ''));
  };
}
function downscaleDataUrl(dataUrl, done) {
  var img = new Image();
  img.onload = function () {
    try {
      var scale = img.width > 640 ? 640 / img.width : 1;
      if (scale === 1) { return done(dataUrl); }
      var canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0,
        canvas.width, canvas.height);
      done(canvas.toDataURL('image/jpeg', 0.7));
    } catch (e) { done(dataUrl); }
  };
  img.onerror = function () { done(dataUrl); };
  img.src = dataUrl;
}
function askVision(question, dataUrl, cb) {
  var entry = pushHistory('user', '📷 ' + question, { photo: true });
  photoCache[entry.id] = dataUrl;
  renderHistory();
  setVoiceStatus('Looking at the photo...');
  (function attempt(agreed) {
    directChatPayload(visionPayload(question, dataUrl), 90000,
      function (err, msg) {
        if (err && !agreed && /agree/i.test(err)) {
          /* Meta licence gate: Llama vision refuses until the account
             submits the prompt "agree" once. Do it, then retry. */
          setVoiceStatus('Accepting vision model licence...');
          cfRun(VISION_MODEL, { prompt: 'agree' }, 30000,
            function (agreeErr) {
              if (agreeErr) {
                setVoiceStatus('Vision licence failed: ' + agreeErr);
                cb('error: vision model needs licence agreement and ' +
                  'submitting "agree" failed - ' + agreeErr);
                return;
              }
              attempt(true);
            });
          return;
        }
        if (err) {
          setVoiceStatus('Vision failed: ' + err);
          cb('error: vision model failed - ' + err);
          return;
        }
        var answer = trim(msg && msg.content);
        setVoiceStatus('Photo answered.');
        cb(answer || 'error: vision model returned an empty answer');
      });
  })(false);
}
/* # key: manual camera, answer lands as a normal assistant reply. */
function manualCamera() {
  if (busy || rec) {
    setVoiceStatus('KaiClaw is busy - wait for the reply, then camera.');
    return;
  }
  startCameraLook('', function (result) {
    if (/^error:/.test(String(result))) {
      pushHistory('error', 'Camera: ' +
        String(result).replace(/^error: /, ''));
      return;
    }
    var entry = pushHistory('assistant', result);
    if (state.settings.speakReplies &&
        activeMode(state.settings) === 'direct') {
      speakEntry(entry);
    }
  });
}

/* ---------- rendering (textContent only) ---------- */
function playButton(entry, label) {
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'play-btn' + (playingId === entry.id ? ' playing' : '');
  btn.setAttribute('tabindex', '0');
  btn.setAttribute('data-play', entry.id);
  btn.textContent = loadingAudioId === entry.id ? 'Loading...'
    : (playingId === entry.id ? 'Stop' : label);
  return btn;
}
function renderHistory(keepScroll) {
  var box = id('history');
  var oldScroll = box.scrollTop;
  while (box.firstChild) { box.removeChild(box.firstChild); }
  for (var i = 0; i < state.history.length; i++) {
    var h = state.history[i];
    var div = document.createElement('div');
    div.className = 'msg ' + h.role;
    if (h.role === 'user' || h.role === 'assistant') {
      var who = document.createElement('span');
      who.className = 'who';
      who.textContent = h.role === 'user' ? 'you' : 'kaiclaw';
      div.appendChild(who);
    }
    if (h.voice) {
      var row = document.createElement('div');
      row.className = 'voice-row';
      if (audioCache[h.id]) {
        row.appendChild(playButton(h,
          'Play ' + formatDuration(h.voice.dur)));
      }
      var meta = document.createElement('span');
      meta.className = 'voice-meta';
      meta.textContent = 'Voice note ' + formatDuration(h.voice.dur) +
        (audioCache[h.id] ? ''
          : ' (audio from earlier session unavailable)');
      row.appendChild(meta);
      div.appendChild(row);
    }
    if (h.photo) {
      if (photoCache[h.id]) {
        var img = document.createElement('img');
        img.className = 'photo-thumb';
        img.src = photoCache[h.id];
        img.alt = 'Captured photo';
        div.appendChild(img);
      } else {
        var pmeta = document.createElement('div');
        pmeta.className = 'voice-meta';
        pmeta.textContent = '(photo from earlier session unavailable)';
        div.appendChild(pmeta);
      }
    }
    if (!h.voice && h.role === 'assistant') {
      var arow = document.createElement('div');
      arow.className = 'voice-row';
      arow.appendChild(playButton(h, 'Play voice'));
      div.appendChild(arow);
    }
    div.appendChild(document.createTextNode(h.text));
    box.appendChild(div);
  }
  box.scrollTop = keepScroll ? oldScroll : box.scrollHeight;
}
function renderList(el, items, render) {
  while (el.firstChild) { el.removeChild(el.firstChild); }
  if (!items.length) {
    var empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '(none yet - ask KaiClaw in Chat)';
    el.appendChild(empty);
    return;
  }
  for (var i = 0; i < items.length; i++) { el.appendChild(render(items[i], i)); }
}
function renderNotes() {
  var keys = Object.keys(state.memory);
  renderList(id('memory-list'), keys, function (key) {
    var div = document.createElement('div');
    div.className = 'item';
    div.textContent = key + ': ' + state.memory[key];
    return div;
  });
  renderList(id('todo-list'), state.todos, function (todo, i) {
    var div = document.createElement('div');
    div.className = 'item focusable' + (todo.done ? ' done' : '');
    div.setAttribute('tabindex', '0');
    div.setAttribute('data-todo', String(i));
    div.textContent = '[' + (todo.done ? 'x' : ' ') + '] ' + todo.text;
    return div;
  });
  sortSchedules();
  renderList(id('schedule-list'), state.schedules, function (sched) {
    var div = document.createElement('div');
    div.className = 'item focusable';
    div.setAttribute('tabindex', '0');
    div.setAttribute('data-schedule', sched.id);
    div.textContent = '⏰ ' + scheduleLine(sched);
    return div;
  });
  renderList(id('note-list'), state.notes, function (note) {
    var div = document.createElement('div');
    div.className = 'item';
    div.textContent = note.text;
    return div;
  });
}

/* ---------- screens / keys ---------- */
var SCREENS = ['chat', 'notes', 'settings'];
function showScreen(name) {
  screen = name;
  for (var i = 0; i < SCREENS.length; i++) {
    id('screen-' + SCREENS[i]).className =
      'screen' + (SCREENS[i] === name ? '' : ' hidden');
    id('tab-' + SCREENS[i]).className =
      'tab' + (SCREENS[i] === name ? ' active' : '');
  }
  id('soft-center').textContent =
    name === 'chat' ? 'Send' : (name === 'notes' ? 'Toggle' : 'Save');
  id('soft-right').textContent = rec ? 'Cancel'
    : (name === 'chat' ? 'Clear' : 'Chat');
  if (name === 'notes') { renderNotes(); }
  focusFirst();
}
function focusables() {
  var els = [];
  if (screen === 'chat') {
    var plays = id('history').getElementsByClassName('play-btn');
    for (var pi = 0; pi < plays.length; pi++) { els.push(plays[pi]); }
    els.push(id('history'), id('chat-input'), id('voice-btn'),
             id('send-btn'));
  } else if (screen === 'settings') {
    els = [id('set-cf-account'), id('set-cf-token'), id('set-model'),
           id('set-speak'), id('import-btn'), id('set-url'),
           id('set-token'), id('set-soul'), id('save-btn')];
  } else {
    var items = id('notes-scroll').getElementsByClassName('focusable');
    for (var i = 0; i < items.length; i++) { els.push(items[i]); }
    if (!els.length) { els = [id('notes-scroll')]; }
  }
  return els;
}
function focusFirst() {
  var els = focusables();
  var target = screen === 'chat' ? id('chat-input') : els[0];
  if (target) { target.focus(); }
}
function moveFocus(dir) {
  var els = focusables();
  var idx = els.indexOf(document.activeElement);
  var next = idx < 0 ? 0 : Math.min(els.length - 1, Math.max(0, idx + dir));
  els[next].focus();
  if (els[next].scrollIntoView) { els[next].scrollIntoView(); }
}

/* verify=true (from Save) actually tests the active mode; at startup we
   only label the header, so launching the app burns no neurons. */
function checkStatus(verify, note) {
  var statusEl = id('status');
  var prefix = note ? note + ' ' : '';
  var mode = activeMode(state.settings);
  if (mode === 'none') {
    statusEl.textContent = 'not configured';
    statusEl.className = 'bad';
    if (verify) {
      id('settings-status').textContent = prefix + 'Nothing to test: ' +
        'enter Cloudflare Account ID + token, or a companion URL.';
    }
    return;
  }
  if (mode === 'direct') {
    statusEl.textContent = 'direct · ' + modelShort(state.settings.model);
    statusEl.className = 'ok';
    if (!verify) { return; }
    id('settings-status').textContent = prefix + 'Testing direct Cloudflare call...';
    directChat([{ role: 'user', content: 'ping' }], null, 30000,
      function (err, msg) {
        if (err) {
          statusEl.textContent = 'direct · error';
          statusEl.className = 'bad';
          id('settings-status').textContent = prefix + 'Direct test failed: ' + err;
          return;
        }
        statusEl.textContent = 'direct · ' + modelShort(state.settings.model);
        statusEl.className = 'ok';
        id('settings-status').textContent = prefix + 'Direct OK (HTTP 200). Model: ' +
          (trim(state.settings.model) || DEFAULT_MODEL) + ' replied: ' +
          capText(trim(msg.content), 80);
      });
    return;
  }
  xhr('GET', '/api/status', null, 8000, function (err, json) {
    if (err) {
      statusEl.textContent = 'companion offline';
      statusEl.className = 'bad';
      id('settings-status').textContent = prefix + 'Connection failed: ' + err;
      return;
    }
    statusEl.textContent = json.mode + ' · ' + json.model;
    statusEl.className = 'ok';
    id('settings-status').textContent = prefix + 'Connected. Mode: ' + json.mode +
      ', model: ' + json.model +
      (json.mode === 'mock' ? ' (mock model; add Cloudflare details above for direct mode)' : '');
  });
}
function saveSettings() {
  state.settings.cfAccount = trim(id('set-cf-account').value);
  state.settings.cfToken = trim(id('set-cf-token').value);
  state.settings.model = trim(id('set-model').value) || DEFAULT_MODEL;
  state.settings.url = trim(id('set-url').value);
  state.settings.token = trim(id('set-token').value);
  state.settings.soul = id('set-soul').value || DEFAULT_SOUL;
  state.settings.speakReplies = !!id('set-speak').checked;
  saveAll();
  id('settings-status').textContent = 'Saved. Testing connection...';
  checkStatus(true);
}

/* Import kaiclaw.json from the SD card (device-storage:sdcard, readonly)
   so a 32-char account ID + long token never have to be typed on T9.
   The token is never displayed; only account last-4 + model are shown. */
function applyImportedConfig(cfg) {
  if (cfg.cfAccount) { state.settings.cfAccount = cfg.cfAccount; }
  if (cfg.cfToken) { state.settings.cfToken = cfg.cfToken; }
  if (cfg.model) { state.settings.model = cfg.model; }
  if (cfg.url) { state.settings.url = cfg.url; }
  saveAll();
  id('set-cf-account').value = state.settings.cfAccount;
  id('set-cf-token').value = state.settings.cfToken;
  id('set-model').value = state.settings.model;
  id('set-url').value = state.settings.url;
  var acct = state.settings.cfAccount;
  var note = 'Imported kaiclaw.json' +
    (acct ? ' (account ...' + acct.substring(Math.max(0, acct.length - 4)) + ')' : '') +
    ', model ' + modelShort(state.settings.model) +
    '. Now delete kaiclaw.json from the phone.';
  setImportStatus(note + ' Testing...');
  checkStatus(true, note);
}
function setImportStatus(text) {
  /* The settings-status line sits at the very bottom of a long screen, so
     import feedback also goes in #import-status right under the button;
     otherwise a tap looks like it did nothing. */
  var el = id('import-status');
  if (el) {
    el.textContent = text;
    if (el.scrollIntoView) { el.scrollIntoView(false); }
  }
  id('settings-status').textContent = text;
}
function importFromSdCard() {
  if (!navigator.getDeviceStorage && !navigator.getDeviceStorages) {
    setImportStatus('Import unavailable: this device/OS does not expose ' +
      'the Device Storage API (privileged permission may not have been ' +
      'granted by the installer). Type the details manually instead.');
    return;
  }
  /* 'sdcard' is also the name of the internal storage on KaiOS, and
     getDeviceStorage() returns only the *default* media location, which
     may point at an absent SD card. Enumerate every storage area. */
  var storages = [];
  try {
    if (navigator.getDeviceStorages) {
      storages = navigator.getDeviceStorages('sdcard') || [];
    }
  } catch (e) { storages = []; }
  if (!storages.length) {
    try {
      var one = navigator.getDeviceStorage('sdcard');
      if (one) { storages = [one]; }
    } catch (e2) { storages = []; }
  }
  if (!storages.length) {
    setImportStatus('Import unavailable: no storage area found. ' +
      'Type the details manually instead.');
    return;
  }
  var paths = ['kaiclaw.json', 'downloads/kaiclaw.json',
               'Download/kaiclaw.json', 'Downloads/kaiclaw.json'];
  var errors = [];
  setImportStatus('Looking for kaiclaw.json in ' + storages.length +
    ' storage area(s)...');
  function readFile(file, where) {
    var reader = new FileReader();
    reader.onload = function () {
      var cfg;
      try { cfg = parseConfig(String(reader.result || '')); }
      catch (err) {
        setImportStatus('Found ' + where + ' but import failed: ' +
          (err && err.message ? err.message : err));
        return;
      }
      setImportStatus('Found ' + where + '. Importing...');
      applyImportedConfig(cfg);
    };
    reader.onerror = function () {
      setImportStatus('Import failed: could not read ' + where + '.');
    };
    reader.readAsText(file);
  }
  function scanStorage(si) {
    /* Last resort: walk the storage looking for any kaiclaw.json. */
    if (si >= storages.length) {
      setImportStatus('kaiclaw.json not found in any storage area' +
        (errors.length ? ' (errors: ' + errors.join(', ') + ')' : '') +
        '. Put it in the downloads folder or storage root, or type ' +
        'the details manually.');
      return;
    }
    var storage = storages[si];
    var label = storage.storageName || ('storage ' + (si + 1));
    var cursor;
    try { cursor = storage.enumerate(); }
    catch (e) { errors.push(label + ': ' + (e && e.name ? e.name : e)); return scanStorage(si + 1); }
    var seen = 0, done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; errors.push(label + ': scan timed out'); scanStorage(si + 1); }
    }, 8000);
    cursor.onsuccess = function () {
      if (done) { return; }
      var file = cursor.result;
      if (!file) {
        done = true; clearTimeout(timer); scanStorage(si + 1); return;
      }
      seen++;
      var name = file.name || '';
      if (/(^|\/)kaiclaw\.json$/i.test(name)) {
        done = true; clearTimeout(timer);
        readFile(file, name);
        return;
      }
      if (seen > 3000) {
        done = true; clearTimeout(timer);
        errors.push(label + ': too many files to scan');
        scanStorage(si + 1);
        return;
      }
      if (cursor.continue) { cursor.continue(); }
      else { done = true; clearTimeout(timer); scanStorage(si + 1); }
    };
    cursor.onerror = function () {
      if (done) { return; }
      done = true; clearTimeout(timer);
      errors.push(label + ': ' +
        (cursor.error && cursor.error.name ? cursor.error.name : 'scan error'));
      scanStorage(si + 1);
    };
  }
  function tryGet(si, pi) {
    if (si >= storages.length) { scanStorage(0); return; }
    if (pi >= paths.length) { tryGet(si + 1, 0); return; }
    var storage = storages[si];
    var label = storage.storageName || ('storage ' + (si + 1));
    var req, settled = false;
    try { req = storage.get(paths[pi]); }
    catch (e) {
      errors.push(label + '/' + paths[pi] + ': ' + (e && e.name ? e.name : e));
      tryGet(si, pi + 1);
      return;
    }
    var timer = setTimeout(function () {
      if (!settled) {
        settled = true;
        errors.push(label + '/' + paths[pi] + ': timed out');
        tryGet(si, pi + 1);
      }
    }, 4000);
    req.onsuccess = function () {
      if (settled) { return; }
      settled = true; clearTimeout(timer);
      if (req.result) { readFile(req.result, label + '/' + paths[pi]); }
      else { tryGet(si, pi + 1); }
    };
    req.onerror = function () {
      if (settled) { return; }
      settled = true; clearTimeout(timer);
      tryGet(si, pi + 1);
    };
  }
  tryGet(0, 0);
}

function onKey(e) {
  var key = e.key;
  var target = document.activeElement;
  var inText = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
  if (cam && key === 'Enter') {
    e.preventDefault();
    capturePhoto();
  } else if (key === 'SoftLeft' || key === 'F1') {
    e.preventDefault();
    if (!cam) {
      showScreen(SCREENS[(SCREENS.indexOf(screen) + 1) % SCREENS.length]);
    }
  } else if (key === 'SoftRight' || key === 'F2') {
    e.preventDefault();
    if (cam) { cancelCamera(); }
    else if (rec) { stopRecording(true); }
    else if (screen === 'chat') { id('chat-input').value = ''; id('chat-input').focus(); }
    else { showScreen('chat'); }
  } else if (key === '*' && screen === 'chat' && !inText) {
    e.preventDefault();
    toggleVoice();
  } else if (key === '#' && screen === 'chat' && !inText) {
    e.preventDefault();
    manualCamera();
  } else if (key === 'ArrowDown' || key === 'ArrowUp') {
    var dir = key === 'ArrowDown' ? 1 : -1;
    if (target === id('history')) {
      var box = id('history');
      var atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 2;
      if (dir > 0 && atBottom) { e.preventDefault(); id('chat-input').focus(); }
      else if (dir < 0 && box.scrollTop <= 0) { e.preventDefault(); }
      else { e.preventDefault(); box.scrollTop += dir * 60; }
      return;
    }
    e.preventDefault();
    moveFocus(dir);
  } else if (key === 'Enter') {
    e.preventDefault();
    if (screen === 'chat') {
      if (target && target.getAttribute &&
          target.getAttribute('data-play')) {
        togglePlayEntry(historyById(target.getAttribute('data-play')));
      } else if (target === id('voice-btn')) { toggleVoice(); }
      else if (target === id('history')) { id('chat-input').focus(); }
      else { sendChat(); }
    } else if (screen === 'settings') {
      if (target === id('import-btn')) { importFromSdCard(); }
      else if (target === id('set-speak')) {
        target.checked = !target.checked;
        saveSettings();
      } else { saveSettings(); }
    } else if (target && target.getAttribute &&
               target.getAttribute('data-schedule')) {
      var cancelled = cancelSchedule(
        { id: target.getAttribute('data-schedule') });
      id('notes-status').textContent = cancelled
        ? 'Cancelled schedule: ' + scheduleLine(cancelled)
        : 'That schedule is already gone.';
      var focusable = focusables();
      if (focusable[0]) { focusable[0].focus(); }
    } else if (target && target.getAttribute &&
               target.getAttribute('data-todo') !== null) {
      var idx = parseInt(target.getAttribute('data-todo'), 10);
      if (state.todos[idx]) {
        state.todos[idx].done = !state.todos[idx].done;
        saveAll(); renderNotes();
        var items = id('todo-list').getElementsByClassName('focusable');
        if (items[idx]) { items[idx].focus(); }
      }
    }
  } else if (key === 'Backspace' && !inText) {
    e.preventDefault();
    if (screen !== 'chat') { showScreen('chat'); }
  }
}

function init() {
  loadAll();
  id('set-cf-account').value = state.settings.cfAccount;
  id('set-cf-token').value = state.settings.cfToken;
  id('set-model').value = state.settings.model;
  id('set-url').value = state.settings.url;
  id('set-token').value = state.settings.token;
  id('set-soul').value = state.settings.soul;
  id('set-speak').checked = !!state.settings.speakReplies;
  if (!state.history.length) {
    state.history.push({ id: 'm0', role: 'system', text: 'KaiClaw ready. ' +
      'Add your Cloudflare details in Settings (SoftLeft), then try: ' +
      '"add todo: buy milk", "remind me in 20 minutes to drink water", ' +
      '"what time is it" - or tap Voice and say it. # opens the camera.' });
  }
  renderHistory();
  renderNotes();
  id('send-btn').addEventListener('click', sendChat);
  id('voice-btn').addEventListener('click', toggleVoice);
  id('history').addEventListener('click', function (e) {
    var t = e.target;
    if (t && t.getAttribute && t.getAttribute('data-play')) {
      togglePlayEntry(historyById(t.getAttribute('data-play')));
    }
  });
  id('save-btn').addEventListener('click', saveSettings);
  id('import-btn').addEventListener('click', importFromSdCard);
  document.addEventListener('keydown', onKey);
  showScreen('chat');
  checkStatus();
  initSchedules();
}

if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('DOMContentLoaded', init);
}
/* Lets the test suite exercise pure helpers under node. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { calcEval: calcEval, activeMode: activeMode,
    modelShort: modelShort, directUrl: directUrl,
    directPayload: directPayload, toolDefs: toolDefs,
    parseConfig: parseConfig, base64EncodeBytes: base64EncodeBytes,
    base64DecodeBytes: base64DecodeBytes,
    formatDuration: formatDuration, speakableText: speakableText,
    nativeRunUrl: nativeRunUrl, whisperPayload: whisperPayload,
    auraPayload: auraPayload, nextOccurrence: nextOccurrence,
    parseScheduleWhen: parseScheduleWhen,
    formatScheduleTime: formatScheduleTime,
    visionPayload: visionPayload };
}
