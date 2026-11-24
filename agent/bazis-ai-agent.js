// BAZIS AI agent v6 — ЕДИНСТВЕННЫЙ файл, живущий внутри БАЗИС-Мебельщик.
//
// Рабочая копия по ТЗ BAZIS AI (15.2–15.5): собственный каталог настроек
// (C:/ProgramData/BazisAI), никаких обращений к сторонним сервисам прежнего
// референса, локальный outbox с записью НАМЕРЕНИЯ до apply и ИТОГА после
// commit (temp file + rename), строгая проверка версии протокола задания
// ДО исполнения, лимиты размеров.
//
// Интерпретатор команд v5/v6 сохраняет семантику проверенного референса
// (reference/teril-agent.js): Action.Commit обязателен; удаление только
// верхнего уровня; DrillHoles напрямую. Полный оригинал не копируется:
// только проверенное ядро исполнения + новый транспорт/надёжность.
//
// Файл ES5-совместим: он же грузится в тесты (tests/integration) поверх
// fake host. Русские строки записаны \uXXXX-эскейпами, поэтому итоговая
// кодировка файла не влияет на их корректность (при сборке dist может
// перекодироваться в Windows-1251).

var PROTOCOL_VERSION = 6;
var V5_ACCEPT = 5; // сервер может выдать задание v5 (compatibility)

var AGENT_DIR = 'C:/ProgramData/BazisAI';
var CONFIG_FILE = AGENT_DIR + '/server.json';
var LOG_FILE = AGENT_DIR + '/agent.log';
var OUTBOX_FILE = AGENT_DIR + '/outbox.json';
var LOG_MAX = 200 * 1024;
var BAKED_URL = ""; // вписывает сервер при раздаче (src/web/http.ts)

// Лимиты (ТЗ 20): ограничение ответа/задания/base64.
var MAX_JOB_BYTES = 8 * 1024 * 1024;
var MAX_CMDS = 20000;

/* -- Утилиты -------------------------------------------------------------- */

function log(level, msg) {
  try {
    var fs = require('fs');
    var line = new Date().toISOString() + ' [' + level + '] ' + msg;
    try { if (fs.statSync(LOG_FILE).size > LOG_MAX) fs.writeFileSync(LOG_FILE, ''); } catch (e) {}
    try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) {}
    if (TRACE_ON) { try { console.log(line); } catch (e) {} }
  } catch (e) {}
}

/** След шагов: зависание живёт МЕЖДУ шагами, а не на них (референс). */
var TRACE_ON = false;
function trace(step) {
  if (TRACE_ON) log('T', step);
}

/** Атомарная запись outbox: temp + rename (ТЗ 15.4). */
function outboxWrite(fs, data) {
  var tmp = OUTBOX_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  // rename поверх старого файла — атомарен на одной файловой системе.
  try { fs.renameSync(tmp, OUTBOX_FILE); } catch (e) {
    // Windows: если rename не прошёл, перезапись всё же лучше потери.
    fs.writeFileSync(OUTBOX_FILE, JSON.stringify(data));
  }
}

function outboxRead(fs) {
  try { return JSON.parse(fs.readFileSync(OUTBOX_FILE, 'utf8')); } catch (e) { return { results: [] }; }
}

/** Настройки: явный аргумент > зашитое > файл > окружение. */
function agentConfig(config, fs) {
  var file = {};
  try { file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {}
  var env = {};
  try { env = process.env || {}; } catch (e) {}
  return {
    url: (config && config.url) || BAKED_URL || file.url || env.BAZIS_API_URL || 'http://127.0.0.1:8787',
    token: (config && config.token) || file.token || env.BAZIS_API_TOKEN || '',
    ui: file.ui !== false && !(config && config.ui === false),
    trace: file.trace === true,
    console: file.console === true,
    source: BAKED_URL ? 'baked' : file.url ? 'file' : 'default'
  };
}

function noToken(t) { return !t; }

/* -- Строгая проверка задания ---------------------------------------------- */

/** Версия протокола: v6 — наш; v5 — compatibility; прочее — отказ ДО begin. */
function checkJobVersion(job) {
  if (job && (job.v === PROTOCOL_VERSION || job.v === V5_ACCEPT)) return true;
  return false;
}

/** Проверка размеров и лимитов ДО разбора JSON целиком. */
function jobLooksSane(job) {
  if (!job || typeof job !== 'object') return 'job is not an object';
  if (JSON.stringify(job).length > MAX_JOB_BYTES) return 'job exceeds size limit';
  if (job.method === 'apply' && job.cmds && job.cmds.length > MAX_CMDS) return 'too many commands';
  return null;
}

/* -- Исполнение команд (ядро, проверенное референсом) ---------------------- */

function emptyStats() {
  return { panels: 0, fasteners: 0, butts: 0, assemblies: 0, extrusions: 0, deleted: 0, commits: 0, fastenersSkipped: 0 };
}

function need(made, ref) {
  var o = made[ref];
  if (o === undefined) throw new Error('\u0441\u0441\u044b\u043b\u043a\u0430 \u043d\u0430 \u043d\u0435\u0441\u043e\u0437\u0434\u0430\u043d\u043d\u044b\u0439 \u043e\u0431\u044a\u0435\u043a\u0442 #' + ref);
  return o;
}

/** Крайнее вдоль мировой оси ребро контура: как в референсе, геометрически. */
function pickEdge(host, panel, side) {
  var axis = side.charAt(0);
  var sign = side.charAt(1);
  var slot = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  var edges = host.contourEdges(panel);
  if (!edges || !edges.length) throw new Error('panel has no contour');
  var best = null, bestV = 0, minV = 0, maxV = 0;
  for (var i = 0; i < edges.length; i++) {
    var v = edges[i].mid[slot];
    if (best === null) { best = edges[i]; bestV = v; minV = v; maxV = v; }
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if (sign === '-' ? v < bestV : v > bestV) { best = edges[i]; bestV = v; }
  }
  if (maxV - minV === 0) throw new Error('side "' + side + '" does not resolve edges');
  return best.i;
}

function matches(host, obj, match) {
  if (!match) return false;
  if (match.name !== undefined && host.objName(obj) !== match.name) return false;
  if (match.prop !== undefined && String(host.objProp(obj, match.prop.key)) !== String(match.prop.value)) return false;
  return match.name !== undefined || match.prop !== undefined;
}

/** Удаление ТОЛЬКО верхнего уровня (двойное удаление роняет процесс). */
function deleteTop(host, match) {
  var top = host.topObjects();
  var doomed = [];
  for (var i = 0; i < top.length; i++) {
    if (matches(host, top[i], match)) doomed.push(top[i]);
  }
  for (var k = doomed.length - 1; k >= 0; k--) host.remove(doomed[k]);
  return doomed.length;
}

function runCmd(cmd, host, made, topCreated, depth, stats, scopes) {
  var obj;
  switch (cmd.c) {
    case 'material': host.material(cmd.name, cmd.t); return;
    case 'panel':
      if (cmd.plane !== 'vert' && cmd.plane !== 'horiz' && cmd.plane !== 'front') {
        // СТРОГО: референс молча трактовал неверный plane как front.
        throw new Error('plane "' + cmd.plane + '" is invalid');
      }
      obj = host.panel(cmd.plane, cmd.a1, cmd.b1, cmd.a2, cmd.b2, cmd.pos, cmd.name);
      made.push(obj); born(obj, topCreated, depth, scopes); stats.panels++; return;
    case 'butt':
      var p = need(made, cmd.panel);
      host.setButt(p, pickEdge(host, p, cmd.side), cmd.material, cmd.t, cmd.w, cmd.clip !== false);
      stats.butts++; return;
    case 'fastenerDB':
      // В этой сборке Базиса скриптового крепежа может не быть: фиксируем
      // факт и едем дальше -- панели и блоки собираются без него.
      if (host.fastenersSupported === false) { stats.fastenersSkipped = (stats.fastenersSkipped || 0); return; }
      host.fastenerDB(cmd.id, cmd.b64); return;
    case 'fastener':
      if (host.fastenersSupported === false) { stats.fastenersSkipped = (stats.fastenersSkipped || 0) + 1; return; }
      host.fastener(cmd.pos, cmd.t1, cmd.t2, cmd.offset, cmd.orientZ, cmd.orientY, cmd.at,
                    need(made, cmd.drill[0]), need(made, cmd.drill[1]));
      stats.fasteners++; return;
    case 'blockBegin':
      if (cmd.purchased) {
        obj = host.assembly(cmd.name);
        made.push(obj); born(obj, topCreated, depth, scopes);
        scopes.push({ obj: obj, kids: [] });
      } else {
        obj = host.blockBegin(cmd.name);
        made.push(obj); born(obj, topCreated, depth, scopes);
        scopes.push(null);
      }
      return;
    case 'blockEnd':
      if (!scopes.length) throw new Error('blockEnd without blockBegin');
      var scope = scopes.pop();
      if (scope) for (var c = 0; c < scope.kids.length; c++) host.adopt(scope.kids[c], scope.obj);
      else host.blockEnd();
      return;
    case 'assembly':
      obj = host.assembly(cmd.name, cmd.at);
      made.push(obj); born(obj, topCreated, depth, scopes);
      for (var a = 0; a < (cmd.adopt || []).length; a++) host.adopt(need(made, cmd.adopt[a]), obj);
      stats.assemblies++; return;
    case 'extrude':
      obj = host.extrude(cmd.name, cmd.contour.d, cmd.len, cmd.material, cmd.materialWidth,
                         cmd.orientZ, cmd.orientY, cmd.at);
      made.push(obj); born(obj, topCreated, depth, scopes);
      stats.extrusions++; return;
    case 'prop': host.prop(need(made, cmd.ref), cmd.key, cmd.value); return;
    case 'deleteTop': stats.deleted += deleteTop(host, cmd.match); return;
    default: throw new Error('unknown command');
  }
}

function born(obj, topCreated, depth, scopes) {
  if (depth === 0) topCreated.push(obj);
  var scope = scopes.length ? scopes[scopes.length - 1] : null;
  if (scope) scope.kids.push(obj);
}

/** Идемпотентность: маркер jobId на верхнем уровне — переживает рестарт. */
function jobAlreadyApplied(host, jobId) {
  var top = host.topObjects();
  for (var i = 0; i < top.length; i++) {
    if (String(host.objProp(top[i], 'jobId')) === String(jobId)) return true;
  }
  return false;
}

/** Одно задание = одна транзакция: commit или цельнsй revert. */
function applyJob(job, host) {
  var stats = emptyStats();
  if (!checkJobVersion(job)) {
    return {
      v: PROTOCOL_VERSION, jobId: job && job.jobId, ok: false, duplicate: false,
      error: 'protocol version ' + (job && job.v) + ' is not supported (agent v6)'
    };
  }
  var insane = jobLooksSane(job);
  if (insane) {
    return { v: PROTOCOL_VERSION, jobId: job.jobId, ok: false, duplicate: false, error: insane };
  }
  var already = jobAlreadyApplied(host, job.jobId);
  if (already) {
    return { v: PROTOCOL_VERSION, jobId: job.jobId, ok: true, duplicate: true, stats: stats };
  }

  var made = [], topCreated = [], scopes = [], depth = 0;
  var cmds = job.cmds || [];
  host.begin();
  try {
    for (var i = 0; i < cmds.length; i++) {
      var cmd = cmds[i];
      trace('cmd ' + (i + 1) + '/' + cmds.length + ': ' + cmd.c);
      try { runCmd(cmd, host, made, topCreated, depth, stats, scopes); }
      catch (e) {
        throw new Error('cmds[' + i + '] (' + cmd.c + '): ' + (e && e.message ? e.message : e));
      }
      if (cmd.c === 'blockBegin') depth++;
      if (cmd.c === 'blockEnd') depth--;
    }
    if (depth !== 0) throw new Error('unclosed blocks: ' + depth);
    for (var k = 0; k < topCreated.length; k++) {
      host.prop(topCreated[k], 'jobId', job.jobId);
      if (job.payloadHash) host.prop(topCreated[k], 'payloadHash', job.payloadHash);
    }
    host.commit();
    stats.commits = 1;
  } catch (err) {
    host.revert();
    log('ERROR', 'apply ' + job.jobId + ' revert: ' + (err && err.message ? err.message : err));
    return {
      v: PROTOCOL_VERSION, jobId: job.jobId, ok: false, duplicate: false,
      stats: stats, error: err && err.message ? err.message : String(err)
    };
  }
  return { v: PROTOCOL_VERSION, jobId: job.jobId, ok: true, duplicate: false, stats: stats };
}

/** Точка входа: ping/model/ui/apply. */
function handle(job, host) {
  if (job.method === 'ping') {
    return { v: PROTOCOL_VERSION, jobId: job.jobId, ok: true, duplicate: false,
             data: { protocol: PROTOCOL_VERSION, api: host.apiVersion() } };
  }
  if (job.method === 'model') {
    return { v: PROTOCOL_VERSION, jobId: job.jobId, ok: true, duplicate: false, data: host.serialize() };
  }
  if (job.method === 'apply') return applyJob(job, host);
  if (job.method === 'ui') {
    if (host.ui) host.ui(job.text || '', job.kind || 'log', job.turnId);
    return { v: PROTOCOL_VERSION, jobId: job.jobId, ok: true, duplicate: false };
  }
  return { v: PROTOCOL_VERSION, jobId: job.jobId, ok: false, duplicate: false, error: 'unknown method: ' + job.method };
}

/* -- Форма чата (по образцу референса: одна форма, вход в ней же) --------- */

var FORM_W = 560;
var FORM_H = 680;
var PAD = 6;
var GAP = 8;
var FIELD_H = 22;
var ROW_H = 18;
var LOGOUT_W = 150;
var CHECK_W = 150;
var LOGOUT_ARM_MS = 15000;
var FORM_INNER_W = FORM_W - 2 * PAD - 8;
var ASK_VIEW_H = PAD + 2 * (FIELD_H + GAP);
var CHAT_TOP = PAD + ASK_VIEW_H + GAP;
var CHAT_VIEW_H = Math.floor((FORM_H - 26 - CHAT_TOP - PAD) / ROW_H) * ROW_H;
var CHAT_ROWS = Math.floor(CHAT_VIEW_H / ROW_H);
var CHAT_SCROLL_X = 3;
var CHAT_POOL = CHAT_ROWS * CHAT_SCROLL_X;
var CHAT_BLOCK = CHAT_ROWS - 6;
var WRAP_W = 76;
var CHAT_CAPTION = 'BAZIS AI: design assistant';
var CHAT_CAPTION_BUSY = CHAT_CAPTION + ' - turn in progress...';
var CHAT_CAPTION_LOGIN = 'BAZIS AI: sign in';

function placeProp(prop, left, top, width, height) {
  try {
    prop.Align = AlignType.None;
    prop.SetLayout(left, top, width, height);
  } catch (e) { log('WARN', 'form layout: ' + (e && e.message ? e.message : e)); }
  return prop;
}

/** Форма чата: поле «Что сделать», лог разговора, вход по токену.
 *  Отправка — фиксацией поля (OnValueChange), как в референсе: кнопка
 *  читала бы незафиксированное значение редактора БАЗИС. */
function chatForm(opts) {
  trace('form: NewForm');
  var form = NewForm();
  form.Caption = CHAT_CAPTION;
  form.Width = FORM_W;
  form.Height = FORM_H;
  form.Resizable = false;
  form.Dockable = false;
  form.OKButton = false;
  form.CancelButton = false;
  var props = form.Properties;
  trace('form: top fields');

  var text = props.NewString('What to do');
  placeProp(text, PAD, PAD, FORM_INNER_W, FIELD_H);
  var force = props.NewBool('Allow overwriting manual edits');
  placeProp(force, PAD, PAD + FIELD_H + GAP, FORM_INNER_W - LOGOUT_W - GAP, FIELD_H);
  var stopBtn = props.NewButton('Stop turn');
  placeProp(stopBtn, PAD, PAD, FORM_INNER_W - CHECK_W - GAP, FIELD_H);
  stopBtn.Visible = false;
  var checkBtn = props.NewButton('Check now');
  placeProp(checkBtn, PAD + FORM_INNER_W - CHECK_W, PAD, CHECK_W, FIELD_H);
  checkBtn.Visible = false;
  var logoutBtn = props.NewButton('Log out');
  placeProp(logoutBtn, PAD + FORM_INNER_W - LOGOUT_W, PAD + FIELD_H + GAP, LOGOUT_W, FIELD_H);
  trace('form: buttons ready');

  var tokenField = props.NewString('Token');
  placeProp(tokenField, PAD, PAD, FORM_INNER_W - LOGOUT_W - GAP, FIELD_H);
  tokenField.Value = '';
  tokenField.Visible = false;
  var loginBtn = props.NewButton('Sign in');
  placeProp(loginBtn, PAD + FORM_INNER_W - LOGOUT_W, PAD, LOGOUT_W, FIELD_H);
  loginBtn.Visible = false;
  trace('form: login ready');

  var dialog = props.NewGroup('');
  placeProp(dialog, PAD, CHAT_TOP, FORM_INNER_W, CHAT_VIEW_H);
  dialog.Scrollable = CHAT_SCROLL_X > 1;
  trace('form: log group, rows...');

  var rows = [], shown = [];
  for (var r = 0; r < CHAT_POOL; r++) {
    var p = dialog.NewString('');
    placeProp(p, 0, r * ROW_H, FORM_INNER_W - (dialog.Scrollable ? 28 : 8), ROW_H);
    p.Value = '';
    p.Enabled = false;
    p.Visible = false;
    rows.push(p);
    if ((r + 1) % 30 === 0) trace('form: rows ' + (r + 1));
  }
  trace('form: rows ready (' + CHAT_POOL + ')');

  var turning = false;
  var asking = false;
  var sending = false;
  /* Ход принят сервером и ещё не завершён (дробёный watch между заходами):
   * видно поле ввода И кнопку Check now, stop тоже доступен. */
  var inFlight = false;

  function mode() {
    var turn = turning && !asking;
    var wait = inFlight && !asking && !turn;
    tokenField.Visible = asking;
    loginBtn.Visible = asking;
    text.Visible = !asking && !turn;
    force.Visible = !asking && !turn;
    logoutBtn.Visible = !asking && !turn;
    stopBtn.Visible = turn || wait;
    checkBtn.Visible = wait;
    form.Caption = asking ? CHAT_CAPTION_LOGIN
      : turn ? CHAT_CAPTION_BUSY
      : wait ? CHAT_CAPTION + ' - turn in progress...' : CHAT_CAPTION;
  }

  function render() {
    var n = 0;
    for (var i = 0; i < rows.length; i++) {
      var want = i < shown.length ? shown[i] : '';
      var vis = want !== '';
      if (rows[i].Value !== want) { rows[i].Value = want; n++; }
      if (rows[i].Visible !== vis) rows[i].Visible = vis;
    }
    trace('render: rows ' + n);
  }

  function put(line) {
    if (shown.length >= CHAT_POOL) shown.shift();
    shown.push(line);
  }

  function wrap(s) {
    var out = [], line = '';
    var words = String(s).split(' ');
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      while (w.length > WRAP_W) {
        if (line) { out.push(line); line = ''; }
        out.push(w.substring(0, WRAP_W));
        w = w.substring(WRAP_W);
      }
      if (line && (line.length + 1 + w.length) > WRAP_W) { out.push(line); line = w; }
      else line = line ? line + ' ' + w : w;
    }
    if (line) out.push(line);
    return out.length ? out : [''];
  }

  function flush() { }

  function append(message, kind) {
    var lines = String(message).split(/\r?\n/);
    var mark = kind === 'me' ? '> ' : kind === 'error' ? '! ' : kind === 'bot' ? '* ' : '  ';
    if (lines.length > CHAT_BLOCK) {
      var hidden = lines.length - CHAT_BLOCK;
      lines = lines.slice(0, CHAT_BLOCK);
      lines.push('... ' + hidden + ' more lines - see agent.log');
    }
    for (var i = 0; i < lines.length; i++) {
      var parts = wrap(lines[i]);
      for (var j = 0; j < parts.length; j++) put((i === 0 && j === 0 ? mark : '  ') + parts[j]);
    }
    flush();
    render();
    log(kind === 'error' ? 'ERROR' : 'INFO', 'ui: ' + message);
  }

  function busy() { turning = true; inFlight = true; mode(); }
  function ready() { turning = false; inFlight = false; mode(); }
  /* Ожидание между заходами: окно живо, ход продолжается на сервере. */
  function wait() { turning = false; inFlight = true; mode(); }
  function askTokenUi(msg) {
    asking = true;
    mode();
    tokenField.Value = '';
    append(msg || 'Enter the BAZIS AI workstation token and press Sign in.', 'error');
  }

  /* Все сетевые вызовы СИНХРОННЫЕ: движок БАЗИС 2018 не даёт асинхронной сети из
   * обработчиков формы, а дочерние процессы (curl) открывают видимые консоли.
   * Поэтому вся сеть -- синхронный файловый обмен с релеем (см. httpSync). */

  stopBtn.OnClick = function () {
    if (!opts.stop) return;
    append('Stopping the turn...');
    opts.stop();
  };

  checkBtn.OnClick = function () {
    if (!opts.check) return;
    opts.check();
  };

  var armed = null;
  logoutBtn.OnClick = function () {
    if (!opts.logout) return;
    if (armed) {
      clearTimeout(armed);
      armed = null;
      opts.logout();
      return;
    }
    append('Log out will erase the token from this machine. Click Log out again to confirm.', 'error');
    armed = setTimeout(function () {
      armed = null;
      append('Log out cancelled: no second click.');
    }, LOGOUT_ARM_MS);
  };

  loginBtn.OnClick = function () {
    var t = String(tokenField.Value || '').replace(/^\s+|\s+$/g, '');
    if (!t) { append('Token is empty.', 'error'); return; }
    asking = false;
    mode();
    opts.login(t);
  };

  function submit() {
    if (sending) return;
    var t = text.Value;
    // Пустой Enter = «обновить ход»: длинные ходы дробятся на заходы
    // (движок Базиса подвешивает скрипт дольше ~2.5 минут непрерывной
    // работы), refresh продолжает watch новым заходом.
    if (!t) { if (opts.refresh) opts.refresh(); return; }
    if (asking) return;
    if (turning) {
      append('Turn in progress: request not sent. Wait for the reply or press Stop turn.', 'error');
      return;
    }
    sending = true;
    try {
      var allow = force.Value === true;
      text.Value = '';
      force.Value = false;
      append(t, 'me');
      busy();
      opts.send(t, allow);
    } finally {
      sending = false;
    }
  }

  text.OnValueChange = submit;

  form.OnClose = function () {
    if (opts.close) opts.close();
  };

  trace('form: handlers wired, showing');
  form.Show();
  trace('form: Show() done');
  return { append: append, ready: ready, busy: busy, wait: wait, askToken: askTokenUi, form: form };
}


function startAgent(config) {
  var fs = require('fs');
  var cp = null; // spawn-транспорт удалён: окна консоли в этой сборке не прячутся

  try { fs.mkdirSync(AGENT_DIR); } catch (e) {}
  var cfg = agentConfig(config, fs);
  TRACE_ON = Boolean(cfg.trace);
  trace('startAgent: config read (ui=' + cfg.ui + ')');

  // Лок от второго инстанса: пульс-файл обновляется каждым опросом; живый
  // инстанс моложе 60 секунд не пускает повторный запуск (меню можно кликать
  // дважды -- это реальный сценарий, а не теория).
  var HEARTBEAT_FILE = AGENT_DIR + '/agent.alive';
  var HEARTBEAT_FRESH_MS = 60000;
  function heartbeat() {
    try { require('fs').writeFileSync(HEARTBEAT_FILE, String(Date.now())); } catch (e) {}
  }
  function instanceAlive() {
    try {
      var age = Date.now() - Number(require('fs').readFileSync(HEARTBEAT_FILE, 'utf8'));
      return age >= 0 && age < HEARTBEAT_FRESH_MS;
    } catch (e) { return false; }
  }
  if (instanceAlive()) {
    log('WARN', 'agent already running (fresh heartbeat): second instance refused');
    return;
  }
  heartbeat();
  trace('startAgent: lock checked, heartbeat written');

  var RELAY_URL = cfg.url, RELAY_TOKEN = cfg.token;

  function setEndpoint(u, t) {
    RELAY_URL = u; RELAY_TOKEN = t;
  }
  setEndpoint(RELAY_URL, RELAY_TOKEN);

  var RESULT_TIMEOUT_MS = 30000;
  /* Пауза между опросами живёт НА СЕРВЕРЕ: hold=1000 -- пустой /poll держится
   * секунду, тем самым и pacing, и никакой своей отсрочки не нужно. */
  var POLL_HOLD_MS = 1000;
  var TURN_WATCHDOG_MS = 15 * 60 * 1000;
  /* Бюджет одного непрерывного захода: движок Базиса подвешивает скрипт
   * дольше ~2.5 минут работы без перерыва -- ход дробится на заходы. */
  var TURN_STRETCH_MS = 100000;
  /* Релей-файлообменник: ни curl, ни spawnSync -- в этой сборке Базиса каждый
   * дочерний процесс открывает ВИДИМУЮ консоль (windowsHide игнорируется).
   * Запрос кладётся файлом в relay/, живой релей (scripts/relay.mjs) делает
   * HTTP и кладёт ответ рядом; агент лишь крутит файловый опрос. */
  var RELAY_DIR = AGENT_DIR + '/relay';

  var host = bazisHost();
  var chat = null;
  /* Событие done приезжает ВНУТРИ handle() и гасит цикл опроса хода. */
  var turnDone = false;
  /* Ход, который мы смотрим: done чужого хода игнорируется (в очереди могли
   * остаться события прежнего провала). */
  var watchTurnId = null;
  /* Ход принят сервером и ещё не завершён: пустой Enter продолжает watch. */
  var turnInFlight = false;

  function say(text, kind) {
    if (chat) chat.append(text, kind);
    else log('INFO', String(text));
  }

  /* Пауза ТОЛЬКО крутым циклом: Atomics.wait в node.dll этой сборки
   * подвисает навсегда после нескольких вызовов (конфликт с прерываниями
   * js32) -- на нём встал весь ход. Сожжём одно ядро, но не зависнем. */
  function sleepMs(ms) {
    var end = Date.now() + ms;
    while (Date.now() < end) {}
  }

  function httpSync(method, pathWithQuery, body, timeoutMs) {
    var id = String(Date.now()) + '-' + Math.floor(Math.random() * 1000000);
    var req = {
      id: id, method: method, path: pathWithQuery,
      timeoutMs: timeoutMs || RESULT_TIMEOUT_MS,
      headers: { 'Authorization': 'Bearer ' + RELAY_TOKEN },
    };
    if (body !== undefined) req.body = body;
    try { fs.mkdirSync(RELAY_DIR); } catch (e) {}
    try {
      fs.writeFileSync(RELAY_DIR + '/req-' + id + '.json', JSON.stringify(req), 'utf8');
    } catch (e) { return { err: 'cannot write relay request: ' + e.message }; }
    var resFile = RELAY_DIR + '/res-' + id + '.json';
    var deadline = Date.now() + (timeoutMs || RESULT_TIMEOUT_MS) + 20000;
    var raw = null;
    while (Date.now() < deadline) {
      if (fs.existsSync(resFile)) {
        try { raw = fs.readFileSync(resFile, 'utf8'); fs.unlinkSync(resFile); } catch (e) { raw = null; }
        break;
      }
      sleepMs(15);
    }
    if (raw === null) return { err: 'relay timeout' };
    var parsed = null;
    try { parsed = JSON.parse(raw); } catch (e) { return { err: 'bad relay response' }; }
    if (parsed.error) return { err: parsed.error };
    if (!parsed.status) return { err: 'no http status' };
    return { status: parsed.status, data: parsed.body === undefined ? null : parsed.body };
  }

  /** Отправка результата с локальным outbox (ТЗ 15.4):
   *  НАМЕРЕНИЕ до отправки, ИТОГ после 200, повторная отправка при старте. */
  function sendResult(result) {
    var box = outboxRead(fs);
    box.results.push({ jobId: result.jobId, result: result, state: 'pending', at: new Date().toISOString() });
    outboxWrite(fs, box);
    var r = httpSync('POST', '/result', result, RESULT_TIMEOUT_MS);
    var box2 = outboxRead(fs);
    for (var i = 0; i < box2.results.length; i++) {
      if (box2.results[i].jobId === result.jobId) {
        box2.results[i].state = (!r.err && r.status === 200) ? 'sent' : 'failed';
      }
    }
    outboxWrite(fs, box2);
    return r;
  }

  /** Дослать неотправленные результаты ПРЕЖДЕ новых apply. */
  function flushOutbox() {
    var box = outboxRead(fs);
    for (var i = 0; i < box.results.length; i++) {
      if (box.results[i].state === 'sent') continue;
      var r = httpSync('POST', '/result', box.results[i].result, RESULT_TIMEOUT_MS);
      var box2 = outboxRead(fs);
      for (var j = 0; j < box2.results.length; j++) {
        if (box2.results[j].jobId === box.results[i].jobId && !r.err && r.status === 200) {
          box2.results[j].state = 'sent';
        }
      }
      outboxWrite(fs, box2);
    }
  }

  function startSession() {
    var r = httpSync('POST', '/api/v1/agent/session',
      { agentInstanceId: instanceId(), documentId: currentDocumentId() }, RESULT_TIMEOUT_MS);
    if (r.err || r.status === 401) {
      say('could not start session: ' + (r.err ? r.err : 'status ' + r.status), 'error');
      if (r.status === 401) askToken();
      return false;
    }
    if (r.status !== 200) {
      say('could not start session: status ' + r.status, 'error');
      return false;
    }
    log('INFO', 'session ' + (r.data && r.data.sessionId));
    say('Session started. Type your request; press Enter to send. Close the window to end.');
    return true;
  }

  /** Стабильный instance id машины: сохранён в файле настроек. */
  function instanceId() {
    try {
      var file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (file.instanceId) return file.instanceId;
    } catch (e) {}
    var id = 'ws-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    var file2 = outboxRead(fs);
    void file2;
    saveConfig({ instanceId: id });
    return id;
  }

  /** Document identity: v6 честно говорит «не знаю» до проверки API БАЗИС.
   *  Никаких выдуманных DocumentId (ТЗ 15.3). */
  function currentDocumentId() {
    return null; // metadata persistence НЕ ПОДТВЕРЖДЕНА: explicit-rebind-only
  }

  function saveConfig(patch) {
    var file = {};
    try { file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {}
    for (var k in patch) { if (Object.prototype.hasOwnProperty.call(patch, k)) file[k] = patch[k]; }
    try { fs.mkdirSync(AGENT_DIR); } catch (e) {}
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(file, null, 2));
  }

  function askToken(msg) {
    if (!cfg.ui) { log('WARN', 'no token: put {"url":...,"token":...} into ' + CONFIG_FILE); return; }
    if (chat) chat.askToken(msg);
    else say('Server rejected the token. Set it in ' + CONFIG_FILE, 'error');
  }

  /** Отправить просьбу пользователя (ходит с токеном рабочего места).
   *  ВЕСЬ ход обслуживается здесь же, синхронно: POST, затем цикл опросов
   *  до события done (или сторожа). Поток занят -- окно не перерисовывается,
   *  зато весь разговор приезжает разом, когда ход закончится. */
  function sendTurn(textValue, allowForce) {
    var r = httpSync('POST', '/api/turn', { text: textValue, images: [], allowForce: !!allowForce }, RESULT_TIMEOUT_MS);
    if (r.err) { say('request failed: ' + r.err, 'error'); chat.ready(); return; }
    if (r.status === 401) { chat.ready(); askToken(); return; }
    if (r.status === 409) { say('turn already in progress - wait for the reply', 'error'); chat.ready(); return; }
    if (r.status !== 202) { say('server refused (' + r.status + ')', 'error'); chat.ready(); return; }
    watchTurnId = (r.data && r.data.turnId) || null;
    pollTurnSync();
  }

  /** Цикл опроса одного хода: /poll?hold=1000 (паузу держит сервер),
   *  apply и ui разбирает handle(), выход -- по done или сторожу.
   *  ЗАХОД ограничен TURN_STRETCH_MS: движок Базиса подвешивает скрипт,
   *  работающий без перерыва дольше ~2.5 минут, поэтому каждый заход
   *  короче, окно оживает, а ход продолжается на сервере; следующий заход
   *  поднимает пустой Enter (refresh). */
  function pollTurnSync() {
    var deadline = Date.now() + TURN_WATCHDOG_MS;
    var stretchEnd = Date.now() + TURN_STRETCH_MS;
    var fails = 0;
    turnInFlight = true;
    for (;;) {
      if (turnDone) { turnInFlight = false; heartbeat(); return; }
      if (Date.now() > deadline) {
        turnInFlight = false;
        say('Turn timed out: stopped watching. Rerun the script if this repeats.', 'error');
        chat.ready();
        return;
      }
      if (Date.now() > stretchEnd) {
        // Движок Базиса подвешивает скрипт дольше ~2.5 минут непрерывной
        // работы: окно оживает, ход продолжается на сервере. Возобновление
        // АВТОМАТИЧЕСКОЕ (таймер 15 c); Check now -- запасной путь, если
        // таймер в этой сборке не сработает.
        say('Turn still in progress: updating automatically.', 'log');
        chat.wait();
        setTimeout(autoResume, 15000);
        return;
      }
      heartbeat();
      var r = httpSync('GET', '/poll?hold=' + POLL_HOLD_MS, undefined, RESULT_TIMEOUT_MS);
      if (r.err || (r.status !== 200 && r.status !== 204)) {
        // Разовый сбой сети не отменяет ход: релей/API могли мигнуть.
        fails++;
        if (fails >= 10) { turnInFlight = false; say('poll failed: ' + (r.err || r.status), 'error'); chat.ready(); return; }
        continue;
      }
      fails = 0;
      if (r.status === 401) { turnInFlight = false; chat.ready(); askToken(); return; }
      if (r.status !== 200 || !r.data) continue; // 204: пусто, сервер сам подержал паузу
      var job = r.data;
      var result;
      try { result = handle(job, host); }
      catch (e) {
        result = { v: PROTOCOL_VERSION, jobId: job.jobId, ok: false, duplicate: false, error: e.message };
      }
      log(result.ok ? 'INFO' : 'ERROR', 'job ' + job.jobId + ' ok=' + result.ok);
      if (job.method === 'apply') {
        var rr = sendResult(result);
        if (rr.err) log('ERROR', 'result: ' + rr.err);
        else if (rr.status !== 200) log('ERROR', 'result status=' + rr.status);
      }
    }
  }

  /** Возобновить watch хода: кнопка Check now / пустой Enter в поле. */
  function checkNow() {
    if (!turnInFlight) return;
    trace('check: resuming turn watch');
    chat.busy();
    pollTurnSync();
  }

  /** АВТО-возобновление: таймер после конца захода. В этой сборке таймеры
   *  после возврата из обработчика может и не быть -- тогда остаётся
   *  кнопка Check now (клики движок доставляет всегда). */
  function autoResume() {
    if (!turnInFlight) return;
    trace('auto-resume: continuing turn watch');
    try {
      chat.busy();
      pollTurnSync();
    } catch (e) {
      log('ERROR', 'auto-resume: ' + (e && e.message ? e.message : e));
      turnInFlight = false;
      try { chat.ready(); } catch (e2) {}
    }
  }

  function stopTurn() {
    var r = httpSync('POST', '/api/turn/stop', {}, RESULT_TIMEOUT_MS);
    if (r.err) say('could not stop: ' + r.err, 'error');
    else if (r.status !== 200) say('could not stop (status ' + r.status + ')', 'error');
    else if (r.data && r.data.stopped === false) { say('nothing to stop: turn already finished'); chat.ready(); }
    else say('Stop requested: the turn ends when the model answers.', 'log');
  }

  /** Выход: токен стирается с машины, агент возвращается к входу. */
  function logout() {
    saveConfig({ token: '' });
    setEndpoint(RELAY_URL, '');
    say('Logged out. Token erased from this machine - enter a new one to sign in.');
    askToken();
  }

  /** Вход по токену из формы. */
  function useToken(t) {
    saveConfig({ url: RELAY_URL, token: t });
    setEndpoint(RELAY_URL, t);
    say('Token accepted, settings saved to ' + CONFIG_FILE);
    startSession();
  }

  /** Поднять форму чата; без неё агент остаётся «головным» (только лог). */
  function openChat() {
    if (!cfg.ui || chat) return;
    try {
      chat = chatForm({
        send: sendTurn, stop: stopTurn, close: function () { say('window closed: rerun the script for a new window'); },
        logout: logout, login: useToken, refresh: checkNow, check: checkNow,
      });
      host.ui = function (textMsg, kind, turnId) {
        if (kind === 'done') {
          // done ЧУЖОГО хода (хвост прежнего провала в очереди) не гасит
          // наш watch -- иначе новый ход остаётся без наблюдателя.
          if (turnId && watchTurnId && turnId !== watchTurnId) return;
          turnDone = true;
          chat.ready();
          return;
        }
        chat.append(textMsg || '', kind === 'step' ? 'log' : kind);
      };
    } catch (e) {
      log('ERROR', 'could not open the form, staying headless: ' + (e && e.message ? e.message : e));
    }
  }

  if (typeof Action !== 'undefined') { try { Action.Continue(); trace('startAgent: Action.Continue() ok'); } catch (e) { log('WARN', 'Action.Continue: ' + e.message); } }
  log('INFO', 'bazis-ai-agent v' + PROTOCOL_VERSION + ' - ' + RELAY_URL + ' (config: ' + cfg.source + ')');

  // Форма поднимается ДО входа: без неё токен спрашивать некому.
  trace('startAgent: opening chat form');
  openChat();
  trace('startAgent: form opened (chat=' + (chat ? 'yes' : 'no') + ')');
  flushOutbox();
  trace('startAgent: outbox flushed');
  if (noToken(RELAY_TOKEN)) { askToken('Enter the BAZIS AI workstation token and press Sign in.'); return; }
  startSession();
  trace('startAgent: session sent; agent idles until the first turn');
}

/* -- Хост: тонкие обёртки над глобалями БАЗИС (как референс) --------------- */

function bazisHost() {
  return {
    apiVersion: function () { try { return system.apiVersion; } catch (e) { return 0; } },
    // Скриптовый крепёж есть не во всех сборках Базиса: без AddFastener
    // крепёжные команды пропускаются (статистика fastenersSkipped).
    fastenersSupported: (typeof AddFastener === 'function' && typeof NewParamFastenerDB === 'function'),
    begin: function () { Action.Continue(); },
    commit: function () { Action.Commit(); },
    revert: function () { Action.Revert(); },
    material: function (name, t) { ActiveMaterial.Make(name, t); },
    panel: function (plane, a1, b1, a2, b2, pos, name) {
      var p = plane === 'vert' ? AddVertPanel(a1, b1, a2, b2, pos)
            : plane === 'horiz' ? AddHorizPanel(a1, b1, a2, b2, pos)
            : AddFrontPanel(a1, b1, a2, b2, pos);
      p.Name = name;
      return p;
    },
    contourEdges: function (p) {
      var out = [], n = p.Contour.Count;
      for (var i = 0; i < n; i++) {
        var L = p.Contour.Objects[i].AsLine();
        var mx = (L.Pos1.x + L.Pos2.x) / 2, my = (L.Pos1.y + L.Pos2.y) / 2;
        var M = p.ToGlobal(NewVector(mx, my, p.Thickness / 2));
        out.push({ i: i, mid: [M.x, M.y, M.z] });
      }
      return out;
    },
    setButt: function (panel, elem, material, t, w, clip) {
      var b = panel.Butts.Add();
      b.ElemIndex = elem; b.Material = material; b.Thickness = t; b.Width = w; b.ClipPanel = clip;
      return b;
    },
    db: null, dbId: null,
    fastenerDB: function (id, b64) {
      if (this.dbId === id && this.db !== null) return;
      var fs = require('fs');
      try { fs.mkdirSync(AGENT_DIR); } catch (e) {}
      var file = AGENT_DIR + '/fasteners.dat';
      fs.writeFileSync(file, Buffer.from(b64, 'base64'));
      var db = NewParamFastenerDB();
      db.LoadFromFile(file);
      if (typeof AddFastener !== 'function') {
        throw new Error('this BASIS cannot place fasteners (no AddFastener)');
      }
      if (!db || !db.Count) {
        throw new Error('fastener database failed to load in this BASIS');
      }
      this.db = db; this.dbId = id;
    },
    fastenerPos: function (prefix) {
      if (this.db === null) throw new Error('fastener database was not delivered with the job');
      var d = this.db;
      for (var i = 0; i < d.Count; i++) {
        var g = d.Items[i];
        for (var j = 0; j < g.Count; j++) {
          if (String(g.Items[j].Name).indexOf(prefix) === 0) return g.Items[j];
        }
      }
      throw new Error('fastener database has no position "' + prefix + '"');
    },
    fastener: function (pos, t1, t2, offset, oz, oy, at, p1, p2) {
      var item = this.fastenerPos(pos);
      item.Thickness1 = t1; item.Thickness2 = t2; item.HingeOffset = offset;
      var src = item.MakeFastener();
      var f = AddFastener(src.Name);
      f.Assign(src);
      f.Orient(NewVector(oz[0], oz[1], oz[2]), NewVector(oy[0], oy[1], oy[2]));
      f.Translate(NewVector(at[0], at[1], at[2]));
      f.DrillHoles(p1, p2); // только напрямую: NewHoleDrilling/MakeFromHoles роняют БАЗИС
      return f;
    },
    blockBegin: function (name) { return BeginBlock(name); },
    blockEnd: function () { EndBlock(); },
    assembly: function (name, at) {
      var a = AddAssembly(name);
      if (at) a.Translate(NewVector(at[0], at[1], at[2]));
      return a;
    },
    adopt: function (child, parent) { child.Owner = parent; },
    extrude: function (name, d, len, material, materialWidth, oz, oy, at) {
      ActiveMaterial.Make(material, materialWidth || d);
      var e = AddExtrusion(name);
      if (materialWidth) e.MaterialWidth = materialWidth;
      e.MaterialName = material;
      e.Contour.AddCircle(0, 0, d / 2);
      e.Orient(NewVector(oz[0], oz[1], oz[2]), NewVector(oy[0], oy[1], oy[2]));
      e.Thickness = len;
      e.Translate(NewVector(at[0], at[1], at[2]));
      try { e.Build(); } catch (err) {}
      return e;
    },
    prop: function (obj, key, value) { obj.UserProperty[key] = value; },
    topObjects: function () {
      var list = (typeof Model.AsList === 'function') ? Model.AsList() : Model;
      var out = [];
      for (var i = 0; i < list.Count; i++) out.push(list.Objects[i]);
      return out;
    },
    objName: function (obj) { try { return obj.Name; } catch (e) { return null; } },
    objProp: function (obj, key) { try { return obj.UserProperty[key]; } catch (e) { return undefined; } },
    remove: function (obj) { DeleteObject(obj); },
    serialize: function () { return serializeModel(); }
  };
}

function r1(v) { return Math.round(v * 10) / 10; }

function serializeModel() {
  var list = (typeof Model.AsList === 'function') ? Model.AsList() : Model;
  var out = [];
  for (var i = 0; i < list.Count; i++) collect(list.Objects[i], out, 0, null);
  return { objects: out };
}

function collect(obj, out, depth, parent) {
  if (!obj || depth > 8) return;
  var rec = { name: null, type: 'unknown', props: {}, depth: depth, parent: parent === undefined ? null : parent };
  try { rec.name = obj.Name; } catch (e) {}
  try { rec.uid = obj.UID; } catch (e) {}
  try {
    var n = obj.UserPropCount;
    for (var u = 0; u < n; u++) rec.props[obj.UserPropertyName[u]] = obj.UserProperty[u];
  } catch (e) {}
  try {
    var mn = obj.GabMin, mx = obj.GabMax;
    if (mn && mx && mn.x !== undefined) {
      rec.min = [r1(mn.x), r1(mn.y), r1(mn.z)];
      rec.max = [r1(mx.x), r1(mx.y), r1(mx.z)];
    }
  } catch (e) {}
  try {
    if (obj.Holes && obj.Holes.Count) {
      rec.type = 'fastener';
      rec.holes = [];
      for (var hi = 0; hi < obj.Holes.Count; hi++) {
        var h = obj.Holes[hi];
        var hp = obj.ObjectToGlobal(h.Position);
        var hd = obj.NObjectToGlobal(h.Direction);
        rec.holes.push({ d: h.Diameter, depth: h.Depth,
                         at: [r1(hp.x), r1(hp.y), r1(hp.z)], dir: [r1(hd.x), r1(hd.y), r1(hd.z)] });
      }
      out.push(rec);
      return;
    }
  } catch (e) {}
  if (obj.List) {
    rec.type = 'group';
    out.push(rec);
    var l = obj.AsList();
    for (var c = 0; c < l.Count; c++) collect(l.Objects[c], out, depth + 1, rec.uid === undefined ? null : rec.uid);
    return;
  }
  try {
    var p = obj.AsPanel;
    if (p && p.ContourWidth !== undefined) {
      rec.type = 'panel';
      rec.t = p.Thickness;
      rec.material = p.MaterialName;
      rec.butts = [];
      var cnt = p.Butts.Count, arr = p.Butts.Butts;
      for (var b = 0; b < cnt; b++) {
        var e2 = arr[b];
        rec.butts.push({ elem: e2.ElemIndex, material: e2.Material, t: e2.Thickness, w: e2.Width });
      }
    }
  } catch (e) {}
  out.push(rec);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PROTOCOL_VERSION: PROTOCOL_VERSION,
    agentConfig: agentConfig,
    applyJob: applyJob,
    handle: handle,
    pickEdge: pickEdge,
    bazisHost: bazisHost,
    startAgent: startAgent
  };
}

// Внутри БАЗИС файл запускается как скрипт: глобаль Action есть только там.
if (typeof Action !== 'undefined' && typeof AddVertPanel !== 'undefined') {
  startAgent();
}
