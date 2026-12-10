// Цех: server for the hub (shared data in D1) and the Telegram bot.
// Secrets (set in Cloudflare, never in this file): BOT_TOKEN, SESSION_SECRET, WEBHOOK_SECRET.
// Vars (wrangler.toml): HUB_URL, ALLOW_ORIGIN, BOT_USERNAME.

const COLS = ['workers', 'orders', 'tasks', 'settings'];
const BTN_TASKS = '📋 Мои задачи';
const BTN_LOGIN = '💻 Войти с компьютера';
const BTN_HELP = '❓ Помощь';
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const enc = new TextEncoder();

export default {
  async fetch(req, env, ctx) {
    try { return await route(req, env, ctx); }
    catch (err) { console.error(err); return json({ error: 'server' }, 500, env); }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(daily(env)); }
};

async function route(req, env, ctx) {
  const url = new URL(req.url), p = url.pathname;
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors(env, req) });
  if (p === '/tg' && req.method === 'POST') return tgUpdate(req, env, ctx);
  if (p === '/setup') return setup(env, url);
  if (p === '/api/auth' && req.method === 'POST') return auth(req, env);
  if (p.startsWith('/api/')) {
    const me = await session(req, env);
    if (!me) return json({ error: 'auth' }, 401, env, req);
    if (p === '/api/data' && req.method === 'GET') return data(env, me, req);
    const m = p.match(/^\/api\/doc\/(workers|orders|tasks|settings)\/([\w-]{1,64})$/);
    if (m && req.method === 'PUT') return putDoc(req, env, ctx, me, m[1], m[2]);
    if (m && req.method === 'DELETE') return delDoc(req, env, me, m[1], m[2]);
    if (p === '/api/digest' && req.method === 'POST') { if (!me.lead) return json({ error: 'forbidden' }, 403, env, req); await daily(env, me.id); return json({ ok: true }, 200, env, req); }
  }
  if (p === '/') return new Response('Цех: сервер работает', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  return json({ error: 'not found' }, 404, env, req);
}

/* ---------- helpers ---------- */
function cors(env, req) {
  const origin = req && req.headers.get('Origin');
  const allowed = String(env.ALLOW_ORIGIN || '').split(',').map(s => s.trim());
  return {
    'Access-Control-Allow-Origin': origin && allowed.includes(origin) ? origin : allowed[0] || '',
    'Access-Control-Allow-Methods': 'GET,PUT,DELETE,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}
const json = (o, status, env, req) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'content-type': 'application/json; charset=utf-8', ...cors(env, req) } });
const deny = (env, req) => json({ error: 'forbidden' }, 403, env, req);
const e = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const clone = x => JSON.parse(JSON.stringify(x));
const canon = v => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
  : JSON.stringify(v === undefined ? null : v);
const sameExcept = (a, b, keys) => { const c = x => { const y = { ...x }; for (const k of keys) delete y[k]; delete y.id; return canon(y); }; return c(a) === c(b); };
const fmtD = ymd => { const [y, m, d] = String(ymd).split('-').map(Number); return d ? `${d} ${MONTHS[m - 1]}` : ''; };
const almatyDate = add => new Date(Date.now() + 5 * 3600e3 + (add || 0) * 864e5).toISOString().slice(0, 10);
const onStages = o => (o.stages || []).filter(s => s.on !== false);
const isCurrent = (o, i) => o.stages.slice(0, i).every(s => s.on === false || s.st === 'done');
const prevOn = (o, i) => { for (let j = i - 1; j >= 0; j--) if (o.stages[j].on !== false) return o.stages[j]; return null; };
const nextOn = (o, i) => { for (let j = i + 1; j < o.stages.length; j++) if (o.stages[j].on !== false) return j; return -1; };
const finished = o => { const a = onStages(o); return a.length > 0 && a.every(s => s.st === 'done'); };

/* ---------- D1 ---------- */
const all = async (env, col) => (await env.DB.prepare('SELECT id, data FROM docs WHERE col = ?').bind(col).all()).results.map(r => ({ ...JSON.parse(r.data), id: r.id }));
const get1 = async (env, col, id) => { const r = await env.DB.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').bind(col, id).first(); return r ? { ...JSON.parse(r.data), id } : null; };
const save = (env, col, obj) => { const { id, ...d } = obj; return env.DB.prepare('INSERT INTO docs (col, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT (col, id) DO UPDATE SET data = excluded.data, updated = excluded.updated').bind(col, id, JSON.stringify(d), Date.now()).run(); };
const remove = (env, col, id) => env.DB.prepare('DELETE FROM docs WHERE col = ? AND id = ?').bind(col, id).run();
const kvGet = async (env, k) => { const r = await env.DB.prepare('SELECT v, exp FROM kv WHERE k = ?').bind(k).first(); return !r || (r.exp && r.exp < Date.now()) ? null : r.v; };
const kvSet = (env, k, v, ttl) => env.DB.prepare('INSERT INTO kv (k, v, exp) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, exp = excluded.exp').bind(k, v, ttl ? Date.now() + ttl : 0).run();
const kvDel = (env, k) => env.DB.prepare('DELETE FROM kv WHERE k = ?').bind(k).run();

/* ---------- crypto and sessions ---------- */
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return atob(s); };
const hmacKey = raw => crypto.subtle.importKey('raw', typeof raw === 'string' ? enc.encode(raw) : raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const hmac = async (key, msg) => crypto.subtle.sign('HMAC', await hmacKey(key), enc.encode(msg));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const rnd = (n = 18) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const safeEq = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };

async function makeSession(env, wid) {
  const p = b64u(enc.encode(JSON.stringify({ w: wid, e: Date.now() + 60 * 864e5 })));
  return p + '.' + b64u(await hmac(env.SESSION_SECRET, p));
}
async function session(req, env) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const [p, s] = t.split('.');
  if (!p || !s || !env.SESSION_SECRET) return null;
  if (!safeEq(s, b64u(await hmac(env.SESSION_SECRET, p)))) return null;
  let o; try { o = JSON.parse(unb64u(p)); } catch (err) { return null; }
  if (!o.w || !(o.e > Date.now())) return null;
  const w = await get1(env, 'workers', o.w);
  return w && !w.gone ? w : null;
}
async function checkInitData(env, raw) {
  if (!env.BOT_TOKEN || typeof raw !== 'string') return null;
  const q = new URLSearchParams(raw), hash = q.get('hash');
  if (!hash) return null;
  q.delete('hash');
  const dcs = [...q.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => k + '=' + v).join('\n');
  const secret = await hmac('WebAppData', env.BOT_TOKEN);
  const sig = hex(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(dcs)));
  if (!safeEq(sig, hash)) return null;
  if (Date.now() / 1000 - Number(q.get('auth_date')) > 86400) return null;
  try { return JSON.parse(q.get('user')); } catch (err) { return null; }
}

/* ---------- API for the hub ---------- */
async function auth(req, env) {
  const b = await req.json().catch(() => ({}));
  let w = null;
  if (b.initData) {
    const u = await checkInitData(env, b.initData);
    if (u) w = (await all(env, 'workers')).find(x => String(x.tgId) === String(u.id) && !x.gone) || null;
  } else if (typeof b.login === 'string' && b.login) {
    const wid = await kvGet(env, 'login:' + b.login);
    if (wid) { await kvDel(env, 'login:' + b.login); w = await get1(env, 'workers', wid); }
  }
  if (!w || w.gone) return json({ error: 'auth' }, 401, env, req);
  return json({ token: await makeSession(env, w.id), me: w.id }, 200, env, req);
}

async function data(env, me, req) {
  const out = { me: me.id };
  for (const c of COLS) {
    let l = await all(env, c);
    if (c === 'workers') l = l.map(({ usedInvite, invite, ...w }) => (me.lead ? { ...w, invite } : w));
    out[c] = l;
  }
  return json(out, 200, env, req);
}

function workerOrderOk(o, n, mid) {
  if (!o || !sameExcept(o, n, ['stages'])) return false;
  const a = o.stages || [], b = n.stages || [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (canon(a[i]) === canon(b[i])) continue;
    if (a[i].who !== mid || !sameExcept(a[i], b[i], ['st', 'note', 'at', 'by', 'who'])) return false;
  }
  return true;
}

async function putDoc(req, env, ctx, me, col, id) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'bad' }, 400, env, req);
  if (JSON.stringify(body).length > 200000) return json({ error: 'too big' }, 413, env, req);
  const old = await get1(env, col, id);
  const n = { ...body, id };
  const lead = !!me.lead;
  if (col === 'workers') {
    if (!lead) return deny(env, req);
    for (const k of ['tgId', 'tgChat', 'tgUser', 'usedInvite']) { if (old && old[k] !== undefined) n[k] = old[k]; else delete n[k]; }
    if (old && old.usedInvite && n.invite === old.usedInvite) n.invite = '';
  } else if (col === 'settings') {
    if (!lead) return deny(env, req);
  } else if (col === 'orders') {
    if (!lead && !workerOrderOk(old, n, me.id)) return deny(env, req);
  } else if (col === 'tasks') {
    if (!lead) {
      if (!old) n.by = me.id;
      else if (!(old.who === me.id && sameExcept(old, n, ['done', 'at']))) return deny(env, req);
    }
  }
  await save(env, col, n);
  ctx.waitUntil(notifyChange(env, me, col, old, n).catch(err => console.error('notify', err)));
  return json({ ok: true }, 200, env, req);
}

async function delDoc(req, env, me, col, id) {
  if (!me.lead) return deny(env, req);
  if (col === 'workers' && id === me.id) return deny(env, req);
  await remove(env, col, id);
  return json({ ok: true }, 200, env, req);
}

/* ---------- Telegram ---------- */
async function tg(env, method, body) {
  if (!env.BOT_TOKEN) return { ok: false, description: 'no token' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    const j = await r.json();
    if (!j.ok) console.error('tg', method, j.description);
    return j;
  } catch (err) { console.error('tg', method, String(err)); return { ok: false }; }
}
const send = (env, chat, text, kb) => tg(env, 'sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(kb ? { reply_markup: kb } : {}) });
const openBtn = env => ({ text: 'Открыть цех', web_app: { url: env.HUB_URL } });
const mainKb = () => ({ keyboard: [[{ text: BTN_TASKS }], [{ text: BTN_HELP }, { text: BTN_LOGIN }]], resize_keyboard: true, is_persistent: true });
const helpText = w => `<b>Как пользоваться ботом цеха</b>

📋 <b>Мои задачи</b>: ваши этапы и задачи на сегодня.

Когда приходит этап, под ним есть кнопки:
▶ <b>Начать</b>: вы взялись за работу.
✓ <b>Готово</b>: этап закончен. Следующий человек сразу получит сообщение, что можно начинать.
⚠ <b>Проблема</b>: что-то мешает (нет материала, ошибка в размерах). Напишите одним сообщением, что случилось, и руководитель сразу это увидит.

<b>Цех</b>: синяя кнопка слева от поля ввода. В ней все заказы и задачи цеха.
💻 <b>Войти с компьютера</b>: ссылка, чтобы открыть цех в браузере.

Каждое утро в 9:00 (пн–сб) бот присылает, что можно делать сегодня.` + (w && w.lead ? `

<b>Для руководителя</b>
• <b>Новый заказ</b>: «Цех» → «Новый заказ». Люди на этапы подставятся сами, по участкам. Поменять: нажмите на человека, потом на этап.
• <b>Новый человек</b>: «Команда» → «Новый человек». Потом в его карточке «Пригласить в Telegram-бот» и отправьте ему ссылку. Ссылка срабатывает один раз.
• О проблеме придёт сообщение с кнопкой «Проблема решена». Нажмите её, когда всё уладили: работник получит сообщение, что можно продолжать.
• В 9:00 сводка: проблемы, просроченные заказы и что сдавать сегодня или завтра.` : '');
function stageKb(env, o, i, s) {
  const id = `${o.id}:${i}`, rows = [];
  if (s.st === 'todo') rows.push([{ text: '▶ Начать', callback_data: 'a:' + id }, { text: '✓ Готово', callback_data: 'd:' + id }]);
  if (s.st === 'doing') rows.push([{ text: '✓ Готово', callback_data: 'd:' + id }]);
  if (s.st === 'todo' || s.st === 'doing') rows.push([{ text: '⚠ Проблема', callback_data: 'p:' + id }]);
  rows.push([openBtn(env)]);
  return { inline_keyboard: rows };
}
function stageText(o, s, head) {
  const late = o.due && o.due < almatyDate(0) ? ' (срок прошёл)' : '';
  const contact = ['zamer', 'montazh'].includes(s.k) && o.phone ? `\n📞 ${e(o.client || 'Клиент')}: ${e(o.phone)}` : o.client ? `\n${e(o.client)}` : '';
  return `${head ? head + '\n' : ''}<b>${e(s.name)}</b> · № ${e(o.num)}\n${e(o.item || 'Без названия')}${contact}${o.due ? `\nСдать: ${fmtD(o.due)}${late}` : ''}${o.note ? `\n📝 ${e(o.note)}` : ''}${s.note && s.st !== 'problem' ? `\n📝 ${e(s.note)}` : ''}`;
}

async function notifyChange(env, actor, col, old, n) {
  if (!env.BOT_TOKEN) return;
  const ws = await all(env, 'workers'), W = id => ws.find(w => w.id === id);
  const leads = ws.filter(w => w.lead && !w.gone && w.tgChat);
  const jobs = [];
  const to = (w, text, kb) => { if (w && w.tgChat && !w.gone && w.id !== actor.id) jobs.push(send(env, w.tgChat, text, kb)); };
  if (col === 'orders' && !n.archived) {
    const os = (old && old.stages) || [];
    const assigned = {};
    (n.stages || []).forEach((s, i) => {
      if (s.on === false) return;
      const p = os[i] || {};
      if (s.who && s.st !== 'done' && (s.who !== p.who || p.on === false)) (assigned[s.who] = assigned[s.who] || []).push(i);
      if (s.st === 'problem' && p.st !== 'problem')
        leads.forEach(l => to(l, `⚠️ <b>Проблема</b> на этапе «${e(s.name)}»\n№ ${e(n.num)}. ${e(n.item)}\n${e((W(s.who) || {}).name || 'Исполнитель')}: «${e(s.note || 'без описания')}»`, { inline_keyboard: [[{ text: 'Проблема решена', callback_data: `r:${n.id}:${i}` }], [openBtn(env)]] }));
      if (p.st === 'problem' && s.st === 'doing')
        to(W(s.who), stageText(n, s, '✅ Проблема снята, можно продолжать'), stageKb(env, n, i, s));
      if (s.st === 'done' && p.st && p.st !== 'done') {
        const j = nextOn(n, i);
        if (j >= 0) { const ns = n.stages[j]; if (ns.who && ns.st === 'todo' && !assigned[ns.who]) to(W(ns.who), stageText(n, ns, `🟢 Можно начинать: этап «${e(s.name)}» готов`), stageKb(env, n, j, ns)); }
      }
    });
    for (const [wid, is] of Object.entries(assigned)) {
      const ready = is.find(i => isCurrent(n, i));
      const names = is.map(i => n.stages[i].name).join(', ');
      if (ready !== undefined) to(W(wid), stageText(n, n.stages[ready], `🆕 ${old ? 'Вам передали работу' : 'Новый заказ'}${is.length > 1 ? `. Ваши этапы: ${e(names)}` : ''}`), stageKb(env, n, ready, n.stages[ready]));
      else { const pv = prevOn(n, is[0]); to(W(wid), `🆕 <b>${old ? 'Вам передали работу' : 'Новый заказ'}</b> · № ${e(n.num)}\n${e(n.item)}\n${is.length > 1 ? 'Ваши этапы' : 'Ваш этап'}: ${e(names)}${n.due ? `\nСдать: ${fmtD(n.due)}` : ''}\n\nСначала этап «${e(pv ? pv.name : '')}». Я напишу, когда можно начинать.`, { inline_keyboard: [[openBtn(env)]] }); }
    }
    if (old && !finished(old) && finished(n)) leads.forEach(l => to(l, `✅ <b>Заказ № ${e(n.num)} готов</b>: все этапы закрыты.\n${e(n.item)}`));
  }
  if (col === 'tasks' && n.who && !n.done && (!old || old.who !== n.who))
    to(W(n.who), `📌 <b>Новая задача</b>\n${e(n.title)}${n.due ? `\nСрок: ${fmtD(n.due)}` : ''}`, { inline_keyboard: [[{ text: '✓ Готово', callback_data: 't:' + n.id }]] });
  await Promise.allSettled(jobs);
}

async function tgUpdate(req, env, ctx) {
  if (!env.WEBHOOK_SECRET || req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
  const u = await req.json().catch(() => null);
  if (u) ctx.waitUntil(handle(env, u).catch(err => console.error('handle', err)));
  return new Response('ok');
}

async function handle(env, u) {
  if (u.callback_query) return onCallback(env, u.callback_query);
  const m = u.message;
  if (!m || !m.chat || m.chat.type !== 'private' || !m.from) return;
  const chat = m.chat.id, text = (m.text || '').trim();
  const ws = await all(env, 'workers');
  const me = ws.find(w => String(w.tgId) === String(m.from.id) && !w.gone);
  if (text.startsWith('/start')) {
    const code = text.split(/\s+/)[1] || '';
    const w = code && ws.find(x => x.invite && x.invite === code && !x.gone);
    if (w) {
      for (const x of ws) if (x.id !== w.id && String(x.tgId) === String(m.from.id)) { const { tgId, tgChat, tgUser, ...r } = x; await save(env, 'workers', r); }
      await save(env, 'workers', { ...w, tgId: m.from.id, tgChat: chat, tgUser: m.from.username || '', tg: w.tg || m.from.username || '', usedInvite: w.invite, invite: '' });
      await send(env, chat, `Здравствуйте, ${e(w.name)}! 👋\nЭто бот цеха. Сюда будут приходить ваши этапы и задачи, отмечать их можно кнопками прямо здесь.\n\nВесь цех открывается кнопкой «Цех» слева от поля ввода.`, mainKb());
      const h = await send(env, chat, helpText(w));
      if (h && h.ok) await tg(env, 'pinChatMessage', { chat_id: chat, message_id: h.result.message_id, disable_notification: true });
      return;
    }
    if (me) return send(env, chat, `С возвращением, ${e(me.name)}!`, mainKb());
    return send(env, chat, code ? 'Это приглашение уже использовано или устарело. Попросите руководителя прислать новое.' : 'Это бот мебельного цеха. Чтобы подключиться, попросите руководителя прислать вам приглашение.');
  }
  if (!me) return send(env, chat, 'Вы ещё не подключены. Попросите руководителя прислать вам приглашение.');
  const wait = await kvGet(env, 'prob:' + chat);
  if (wait && text && !text.startsWith('/') && text !== BTN_TASKS && text !== BTN_LOGIN && text !== BTN_HELP) {
    await kvDel(env, 'prob:' + chat);
    const [oid, i] = wait.split(':');
    return reportProblem(env, me, chat, oid, +i, text);
  }
  if (text === '/tasks' || text === BTN_TASKS) return sendTasks(env, me, chat);
  if (text === '/login' || text === BTN_LOGIN) return sendLogin(env, me, chat);
  if (text === '/help' || text === BTN_HELP) return send(env, chat, helpText(me), mainKb());
  return send(env, chat, 'Нажмите «Мои задачи», чтобы увидеть свои этапы, или откройте цех кнопкой «Цех».', mainKb());
}

async function sendTasks(env, me, chat) {
  const os = (await all(env, 'orders')).filter(o => !o.archived);
  const ts = (await all(env, 'tasks')).filter(t => t.who === me.id && !t.done);
  const now = [], later = [];
  for (const o of os) (o.stages || []).forEach((s, i) => {
    if (s.on === false || s.who !== me.id || s.st === 'done') return;
    (s.st !== 'todo' || isCurrent(o, i) ? now : later).push({ o, s, i });
  });
  const rk = { problem: 0, doing: 1, todo: 2 };
  now.sort((a, b) => rk[a.s.st] - rk[b.s.st] || String(a.o.due || '9').localeCompare(String(b.o.due || '9')));
  if (!now.length && !later.length && !ts.length) return send(env, chat, 'Открытых задач нет 👌', mainKb());
  await send(env, chat, `<b>Ваши задачи</b>\nСейчас: ${now.length}${later.length ? ` · позже: ${later.length}` : ''}${ts.length ? ` · разовые: ${ts.length}` : ''}`);
  for (const x of now.slice(0, 6)) await send(env, chat, stageText(x.o, x.s, x.s.st === 'problem' ? '⚠️ Ждёт решения руководителя' : x.s.st === 'doing' ? '🔧 В работе' : ''), stageKb(env, x.o, x.i, x.s));
  if (later.length) await send(env, chat, '<b>Позже</b>, когда закончат предыдущие этапы:\n' + later.slice(0, 15).map(x => `• ${e(x.s.name)}, № ${e(x.o.num)} ${e(x.o.item)}`).join('\n'));
  for (const t of ts.slice(0, 6)) await send(env, chat, `📌 ${e(t.title)}${t.due ? `\nСрок: ${fmtD(t.due)}` : ''}`, { inline_keyboard: [[{ text: '✓ Готово', callback_data: 't:' + t.id }]] });
}

async function sendLogin(env, me, chat) {
  const code = rnd(24);
  await kvSet(env, 'login:' + code, me.id, 10 * 60000);
  return send(env, chat, 'Ссылка для входа в цех с компьютера или из браузера. Работает 10 минут и только один раз.', { inline_keyboard: [[{ text: 'Открыть цех в браузере', url: env.HUB_URL + '#login=' + code }]] });
}

async function reportProblem(env, me, chat, oid, i, text) {
  const o = await get1(env, 'orders', oid);
  if (!o || !o.stages || !o.stages[i]) return send(env, chat, 'Заказ не найден.');
  const s = o.stages[i];
  if (s.who !== me.id && !me.lead) return send(env, chat, 'Этот этап назначен другому человеку.');
  const n = clone(o);
  Object.assign(n.stages[i], { st: 'problem', note: text.slice(0, 500) });
  await save(env, 'orders', n);
  await notifyChange(env, me, 'orders', o, n);
  return send(env, chat, `Записал проблему на этапе «${e(s.name)}», № ${e(o.num)}. Руководитель получил сообщение.`, mainKb());
}

async function onCallback(env, q) {
  const ans = t => tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: t || '' });
  const ws = await all(env, 'workers');
  const me = ws.find(w => String(w.tgId) === String(q.from.id) && !w.gone);
  if (!me) return ans('Вы не подключены к цеху');
  const [a, id, is] = String(q.data || '').split(':');
  const chat = q.message && q.message.chat.id;
  const mark = async status => {
    if (!q.message) return;
    await tg(env, 'editMessageText', { chat_id: chat, message_id: q.message.message_id, text: (q.message.text || '') + '\n\n' + status, reply_markup: { inline_keyboard: [] } });
  };
  if (a === 'tasks') { await ans(); return sendTasks(env, me, chat); }
  if (a === 't') {
    const t = await get1(env, 'tasks', id);
    if (!t || t.done) return ans('Задача уже закрыта');
    if (t.who !== me.id && !me.lead) return ans('Это не ваша задача');
    await save(env, 'tasks', { ...t, done: true, at: Date.now() });
    await mark('✅ Сделано');
    return ans('Готово!');
  }
  const o = await get1(env, 'orders', id), i = +is;
  if (!o || !o.stages || !o.stages[i]) return ans('Заказ не найден');
  const s = o.stages[i], n = clone(o);
  if (a === 'r') {
    if (!me.lead) return ans('Это может только руководитель');
    if (s.st !== 'problem') return ans('Проблема уже снята');
    Object.assign(n.stages[i], { st: 'doing', note: '' });
    await save(env, 'orders', n); await notifyChange(env, me, 'orders', o, n);
    await mark('✅ Проблема решена');
    return ans('Отмечено');
  }
  if (s.who !== me.id && !me.lead) return ans('Этот этап назначен другому человеку');
  if (s.st === 'done') { await mark('✅ Готово'); return ans('Этап уже готов'); }
  if (a === 'a') {
    if (s.st !== 'todo') return ans('Этап уже в работе');
    n.stages[i].st = 'doing';
    await save(env, 'orders', n); await notifyChange(env, me, 'orders', o, n);
    if (q.message) await tg(env, 'editMessageReplyMarkup', { chat_id: chat, message_id: q.message.message_id, reply_markup: stageKb(env, n, i, n.stages[i]) });
    return ans('Этап в работе');
  }
  if (a === 'd') {
    Object.assign(n.stages[i], { st: 'done', at: Date.now(), by: me.id });
    await save(env, 'orders', n); await notifyChange(env, me, 'orders', o, n);
    await mark('✅ Готово');
    return ans('Готово!');
  }
  if (a === 'p') {
    await kvSet(env, 'prob:' + chat, `${o.id}:${i}`, 30 * 60000);
    await ans();
    return tg(env, 'sendMessage', { chat_id: chat, text: `Что случилось на этапе «${s.name}», № ${o.num}? Напишите одним сообщением.`, reply_markup: { force_reply: true, input_field_placeholder: 'Например: не хватает петель' } });
  }
  return ans();
}

/* ---------- morning digest, 9:00 Almaty, Mon–Sat ---------- */
async function daily(env, only) {
  if (!env.BOT_TOKEN) return;
  const ws = (await all(env, 'workers')).filter(w => !w.gone && w.tgChat && (!only || w.id === only));
  const os = (await all(env, 'orders')).filter(o => !o.archived && !finished(o));
  const ts = await all(env, 'tasks');
  const today = almatyDate(0), tomorrow = almatyDate(1);
  const prob = os.filter(o => onStages(o).some(s => s.st === 'problem'));
  const late = os.filter(o => o.due && o.due < today);
  const soon = os.filter(o => o.due && o.due >= today && o.due <= tomorrow);
  const line = o => `• № ${e(o.num)} ${e(o.item)}`;
  for (const w of ws) {
    const parts = [];
    if (w.lead) {
      if (prob.length) parts.push(`⚠️ С проблемой: ${prob.length}\n` + prob.map(line).join('\n'));
      if (late.length) parts.push(`⏰ Срок прошёл: ${late.length}\n` + late.map(o => `${line(o)} (до ${fmtD(o.due)})`).join('\n'));
      if (soon.length) parts.push(`📅 Сдать сегодня или завтра: ${soon.length}\n` + soon.map(line).join('\n'));
    }
    const mine = [];
    for (const o of os) (o.stages || []).forEach((s, i) => { if (s.on !== false && s.who === w.id && s.st !== 'done' && (s.st !== 'todo' || isCurrent(o, i))) mine.push(`• ${e(s.name)}, № ${e(o.num)} ${e(o.item)}`); });
    for (const t of ts) if (t.who === w.id && !t.done && t.due && t.due <= today) mine.push(`• ${e(t.title)}`);
    if (mine.length) parts.push(`🔧 Можно делать сейчас: ${mine.length}\n` + mine.slice(0, 15).join('\n'));
    if (parts.length) await send(env, w.tgChat, `Доброе утро, ${e(w.name)}!\n\n` + parts.join('\n\n'), { inline_keyboard: [[{ text: BTN_TASKS, callback_data: 'tasks' }], [openBtn(env)]] });
  }
}

/* ---------- one-time setup: webhook, commands, menu button ---------- */
async function setup(env, url) {
  if (!env.BOT_TOKEN) return json({ ok: false, error: 'BOT_TOKEN is not set yet' }, 400, env);
  const me = await tg(env, 'getMe');
  const res = {
    bot: me.ok ? me.result.username : null,
    webhook: (await tg(env, 'setWebhook', { url: url.origin + '/tg', secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true })).ok,
    commands: (await tg(env, 'setMyCommands', { commands: [{ command: 'tasks', description: 'Мои задачи' }, { command: 'login', description: 'Войти в цех с компьютера' }, { command: 'help', description: 'Как пользоваться ботом' }] })).ok,
    menu: (await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Цех', web_app: { url: env.HUB_URL } } })).ok,
    description: (await tg(env, 'setMyDescription', { description: 'Бот мебельного цеха: этапы заказов, задачи и уведомления. Подключение по приглашению руководителя.' })).ok,
    short: (await tg(env, 'setMyShortDescription', { short_description: 'Этапы заказов и задачи цеха' })).ok
  };
  return json(res, 200, env);
}
