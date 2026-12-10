// Цех: server for the hub (shared data in D1) and the Telegram bot.
// Secrets (set in Cloudflare, never in this file): BOT_TOKEN, SESSION_SECRET, WEBHOOK_SECRET.
// Vars (wrangler.toml): HUB_URL, ALLOW_ORIGIN, BOT_USERNAME.

const COLS = ['workers', 'orders', 'tasks', 'settings', 'payments'];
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
  if (p === '/mcp') return mcp(req, env, ctx);
  if (p.startsWith('/api/')) {
    const me = await session(req, env);
    if (!me) return json({ error: 'auth' }, 401, env, req);
    if (p === '/api/data' && req.method === 'GET') return data(env, me, req);
    const m = p.match(/^\/api\/doc\/(workers|orders|tasks|settings|payments)\/([\w-]{1,64})$/);
    if (m && req.method === 'PUT') {
      const body = await req.json().catch(() => null);
      const r = await saveDoc(env, ctx, me, m[1], m[2], body);
      return json(r.ok ? { ok: true } : { error: r.error }, r.status, env, req);
    }
    if (m && req.method === 'DELETE') return delDoc(req, env, me, m[1], m[2]);
    if (p === '/api/assistant-key' && (req.method === 'POST' || req.method === 'DELETE')) return assistantKey(req, env, me);
    if (p === '/api/assistant-key' && req.method === 'GET') return json({ on: await assistantStatus(env, me) }, 200, env, req);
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
    if (!me.lead && c === 'orders') l = l.map(o => ({ ...o, stages: (o.stages || []).map(s => { if (s.who === me.id) return s; const { pay, ...r } = s; return r; }) }));
    if (!me.lead && c === 'payments') l = l.filter(x => x.who === me.id);
    out[c] = l;
  }
  return json(out, 200, env, req);
}

const fmtM = n => Math.round(+n || 0).toLocaleString('ru-RU').replace(/\u00a0|\u202f/g, ' ') + ' ₸';
function ledger(orders, payments, wid) {
  let earned = 0, paid = 0, pending = 0;
  for (const o of orders) for (const s of o.stages || []) {
    const v = +s.pay || 0;
    if (s.on === false || s.who !== wid || !v) continue;
    if (s.st === 'done') earned += v; else if (!o.archived) pending += v;
  }
  for (const p of payments) if (p.who === wid) { if (p.kind === 'add') earned += +p.amount || 0; else paid += +p.amount || 0; }
  return { earned, paid, owed: earned - paid, pending };
}
const owedText = l => l.owed < 0 ? `0 ₸ (выдан аванс ${fmtM(-l.owed)})` : fmtM(l.owed);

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

// Saves one document after the permission checks. Used by the hub API, the bot and the assistant tools.
async function saveDoc(env, ctx, me, col, id, body) {
  const no = (status, error) => ({ ok: false, status, error });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return no(400, 'bad');
  if (JSON.stringify(body).length > 200000) return no(413, 'too big');
  const old = await get1(env, col, id);
  const n = { ...body, id };
  const lead = !!me.lead;
  if (col === 'workers') {
    if (!lead) return no(403, 'forbidden');
    for (const k of ['tgId', 'tgChat', 'tgUser', 'usedInvite']) { if (old && old[k] !== undefined) n[k] = old[k]; else delete n[k]; }
    if (old && old.usedInvite && n.invite === old.usedInvite) n.invite = '';
  } else if (col === 'settings') {
    if (!lead) return no(403, 'forbidden');
  } else if (col === 'payments') {
    if (!lead) return no(403, 'forbidden');
    n.amount = Math.round(Number(n.amount));
    if (!(n.amount > 0) || !n.who || !(await get1(env, 'workers', n.who))) return no(400, 'bad payment');
    n.kind = n.kind === 'add' ? 'add' : 'pay';
    if (!old) n.by = me.id;
  } else if (col === 'orders') {
    if (!lead) {
      // Workers never see or change pay on other people's stages: keep the stored amounts.
      if (old && Array.isArray(n.stages)) n.stages.forEach((s, i) => { const p = (old.stages || [])[i]; if (!s || typeof s !== 'object') return; if (p && p.pay !== undefined) s.pay = p.pay; else delete s.pay; });
      if (!workerOrderOk(old, n, me.id)) return no(403, 'forbidden');
    }
  } else if (col === 'tasks') {
    if (!lead) {
      if (!old) n.by = me.id;
      else if (!(old.who === me.id && sameExcept(old, n, ['done', 'at']))) return no(403, 'forbidden');
    }
  }
  await save(env, col, n);
  const job = notifyChange(env, me, col, old, n).catch(err => console.error('notify', err));
  if (ctx) ctx.waitUntil(job); else await job;
  return { ok: true, status: 200, doc: n, old };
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
💰 /money: сколько начислено, выплачено и сколько осталось получить.

Каждое утро в 9:00 (пн–сб) бот присылает, что можно делать сегодня.` + (w && w.lead ? `

<b>Для руководителя</b>
• <b>Новый заказ</b>: «Цех» → «Новый заказ». Люди на этапы подставятся сами, по участкам. Поменять: нажмите на человека, потом на этап.
• <b>Новый человек</b>: «Команда» → «Новый человек». Потом в его карточке «Пригласить в Telegram-бот» и отправьте ему ссылку. Ссылка срабатывает один раз.
• О проблеме придёт сообщение с кнопкой «Проблема решена». Нажмите её, когда всё уладили: работник получит сообщение, что можно продолжать.
• <b>Оплата</b>: в заказе у каждого этапа есть поле «Оплата за этап». Когда этап готов, сумма начисляется работнику. Выплаты записывайте в «Команда» → «Расчёты».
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
  return `${head ? head + '\n' : ''}<b>${e(s.name)}</b> · № ${e(o.num)}\n${e(o.item || 'Без названия')}${contact}${o.due ? `\nСдать: ${fmtD(o.due)}${late}` : ''}${o.note ? `\n📝 ${e(o.note)}` : ''}${s.note && s.st !== 'problem' ? `\n📝 ${e(s.note)}` : ''}${+s.pay ? `\n💰 Оплата за этап: ${fmtM(s.pay)}` : ''}`;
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
  if (col === 'payments' && !old) {
    const l = ledger(await all(env, 'orders'), await all(env, 'payments'), n.who);
    to(W(n.who), `${n.kind === 'add' ? '➕ <b>Начисление</b>' : '💰 <b>Выплата</b>'}: ${fmtM(n.amount)}${n.note ? `\n${e(n.note)}` : ''}\n\nК выплате сейчас: ${owedText(l)}`);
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
  if (text === '/money') { const l = ledger(await all(env, 'orders'), await all(env, 'payments'), me.id); return send(env, chat, `<b>Мои расчёты</b>\nК выплате сейчас: ${owedText(l)}\nЕщё в работе: ${fmtM(l.pending)}\nЗаработано всего: ${fmtM(l.earned)}\nВыплачено всего: ${fmtM(l.paid)}`, mainKb()); }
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
    await mark('✅ Готово' + (+s.pay && s.who === me.id ? ` · начислено ${fmtM(s.pay)}` : ''));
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
    commands: (await tg(env, 'setMyCommands', { commands: [{ command: 'tasks', description: 'Мои задачи' }, { command: 'login', description: 'Войти в цех с компьютера' }, { command: 'money', description: 'Мои расчёты' }, { command: 'help', description: 'Как пользоваться ботом' }] })).ok,
    menu: (await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Цех', web_app: { url: env.HUB_URL } } })).ok,
    description: (await tg(env, 'setMyDescription', { description: 'Бот мебельного цеха: этапы заказов, задачи и уведомления. Подключение по приглашению руководителя.' })).ok,
    short: (await tg(env, 'setMyShortDescription', { short_description: 'Этапы заказов и задачи цеха' })).ok
  };
  return json(res, 200, env);
}

/* ---------- AI assistant: hub tools over MCP (Streamable HTTP, JSON responses) ----------
   The assistant (e.g. Hermes) connects to POST /mcp with "Authorization: Bearer <key>".
   A lead creates the key in the hub (Команда → AI-помощник); only its SHA-256 is stored.
   The assistant acts as that person: same permissions, same notifications, and it cannot delete anything. */
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function assistantKey(req, env, me) {
  if (!me.lead) return deny(env, req);
  await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'akey:%' AND v = ?").bind(me.id).run();
  if (req.method === 'DELETE') return json({ ok: true }, 200, env, req);
  const key = 'ceh_' + rnd(30);
  await kvSet(env, 'akey:' + await sha(key), me.id);
  return json({ key, url: new URL(req.url).origin + '/mcp' }, 200, env, req);
}
async function assistantStatus(env, me) { return !!(await env.DB.prepare("SELECT 1 AS x FROM kv WHERE k LIKE 'akey:%' AND v = ?").bind(me.id).first()); }

const MCP_INSTRUCTIONS = `Это инструменты хаба мебельного цеха «Цех»: заказы, этапы производства, команда, разовые задачи и расчёты с работниками (сдельная оплата за этапы).
Правила:
- Всегда общайся по-русски, коротко и просто.
- Прежде чем что-то менять (create_order, update_order, update_stage, add_task, complete_task, add_person, record_payment), одним коротким сообщением перечисли, что именно изменится, и дождись подтверждения («да», «сохраняй»). Только чтение (hub_overview, find_orders, get_order, list_tasks, list_team, money_overview) можно без подтверждения.
- Голосовые сообщения распознаются с ошибками. Если имя человека или номер заказа не находится или подходит несколько, переспроси, а не угадывай.
- Даты передавай в формате ГГГГ-ММ-ДД. Сегодняшняя дата есть в hub_overview (время Алматы).
- Суммы в тенге, целым числом.
- Удалять ничего нельзя: если просят удалить, предложи убрать заказ в архив или скажи, что это делается в хабе.
- Когда этап отмечен «Готово», оплата за него начисляется работнику автоматически; record_payment записывает выплату (деньги отданы) или начисление вне этапов.`;

const STAGE_LIST = [['zamer', 'Замер'], ['proekt', 'Проект'], ['zakup', 'Закупка'], ['raskroy', 'Раскрой'], ['kromka', 'Кромка'], ['prisadka', 'Присадка'], ['pokraska', 'Покраска'], ['sborka', 'Сборка'], ['montazh', 'Доставка и монтаж']];
const ST_RU = { todo: 'ждёт', doing: 'в работе', done: 'готово', problem: 'проблема' };
const ST_IN = { todo: 'todo', 'ждёт': 'todo', doing: 'doing', 'в работе': 'doing', done: 'done', 'готово': 'done', problem: 'problem', 'проблема': 'problem' };
const norm = s => String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
const STR = { type: 'string' }, INT = { type: 'integer' }, BOOL = { type: 'boolean' };
const MCP_TOOLS = [
  { name: 'hub_overview', description: 'Сводка по цеху: сегодняшняя дата, проблемы, просроченные заказы, что сдавать скоро, заказы в работе с текущим этапом, команда и список этапов. Вызывай первым, чтобы понять обстановку.', inputSchema: { type: 'object', properties: {} } },
  { name: 'find_orders', description: 'Найти заказы по номеру, изделию, клиенту или телефону. Без запроса возвращает все заказы в работе.', inputSchema: { type: 'object', properties: { query: { ...STR, description: 'Часть названия изделия, имя клиента, телефон или номер' }, include_finished: { ...BOOL, description: 'Включить заказы, где все этапы готовы' }, include_archived: { ...BOOL, description: 'Включить архив' } } } },
  { name: 'get_order', description: 'Полная карточка заказа по номеру: клиент, срок, все этапы с исполнителем, статусом, оплатой и заметками.', inputSchema: { type: 'object', properties: { number: { ...INT, description: 'Номер заказа, например 1007' } }, required: ['number'] } },
  { name: 'create_order', description: 'Создать заказ. Исполнители и оплата этапов подставляются по участкам; их можно задать явно. Сначала подтверди у пользователя.', inputSchema: { type: 'object', properties: { item: { ...STR, description: 'Что делаем, например «Кухня угловая 3,2 м»' }, client: STR, phone: STR, due: { ...STR, description: 'Срок сдачи, ГГГГ-ММ-ДД' }, note: STR, skip_stages: { type: 'array', items: STR, description: 'Этапы, которые не нужны (название или ключ)' }, stages: { type: 'array', description: 'Явно задать исполнителя и/или оплату этапа', items: { type: 'object', properties: { stage: STR, person: STR, pay: INT }, required: ['stage'] } } }, required: ['item'] } },
  { name: 'update_order', description: 'Изменить данные заказа (изделие, клиент, телефон, срок, примечание) или убрать в архив. Сначала подтверди у пользователя.', inputSchema: { type: 'object', properties: { number: INT, item: STR, client: STR, phone: STR, due: { ...STR, description: 'ГГГГ-ММ-ДД' }, note: STR, archived: BOOL }, required: ['number'] } },
  { name: 'update_stage', description: 'Изменить этап заказа: назначить человека (person, пустая строка — снять), статус (todo/doing/done/problem или ждёт/в работе/готово/проблема), оплату в тенге, заметку, включить/выключить этап. Сначала подтверди у пользователя.', inputSchema: { type: 'object', properties: { number: INT, stage: { ...STR, description: 'Название или ключ этапа' }, person: STR, status: STR, pay: INT, note: STR, enabled: BOOL }, required: ['number', 'stage'] } },
  { name: 'list_tasks', description: 'Разовые задачи (вне заказов). Можно отфильтровать по человеку.', inputSchema: { type: 'object', properties: { person: STR, include_done: BOOL } } },
  { name: 'add_task', description: 'Добавить разовую задачу, например «забрать петли у поставщика». Сначала подтверди у пользователя.', inputSchema: { type: 'object', properties: { title: STR, person: STR, due: { ...STR, description: 'ГГГГ-ММ-ДД' } }, required: ['title'] } },
  { name: 'complete_task', description: 'Отметить разовую задачу выполненной. task_id берётся из list_tasks.', inputSchema: { type: 'object', properties: { task_id: STR }, required: ['task_id'] } },
  { name: 'list_team', description: 'Команда: кто что делает, постоянный или на проект, подключён ли к боту, сколько сейчас этапов в работе.', inputSchema: { type: 'object', properties: { include_former: BOOL } } },
  { name: 'add_person', description: 'Добавить человека в команду. Возвращает ссылку-приглашение в Telegram-бот, которую нужно отправить этому человеку. Сначала подтверди у пользователя.', inputSchema: { type: 'object', properties: { name: STR, stages: { type: 'array', items: STR, description: 'Что делает: этапы' }, phone: STR, telegram: { ...STR, description: 'Ник без @' }, permanent: { ...BOOL, description: 'true — постоянная команда, false — на проект (по умолчанию)' } }, required: ['name'] } },
  { name: 'money_overview', description: 'Расчёты с работниками: кому сколько к выплате, сколько ещё в работе, заработано и выплачено. С person — подробно по одному человеку с историей.', inputSchema: { type: 'object', properties: { person: STR } } },
  { name: 'record_payment', description: 'Записать выплату (kind=payout, деньги отданы) или начисление вне этапов (kind=extra, например доплата за выезд). Сначала подтверди у пользователя.', inputSchema: { type: 'object', properties: { person: STR, amount: { ...INT, description: 'Сумма в тенге' }, kind: { type: 'string', enum: ['payout', 'extra'] }, note: STR, date: { ...STR, description: 'ГГГГ-ММ-ДД, по умолчанию сегодня' } }, required: ['person', 'amount'] } }
];

class ToolError extends Error {}
const fail = m => { throw new ToolError(m); };
function findPerson(ws, q, { allowNone } = {}) {
  const n = norm(q);
  if (!n || ['никто', 'никого', 'нет', 'none'].includes(n)) { if (allowNone) return null; fail('Не указан человек.'); }
  const act = ws.filter(w => !w.gone);
  for (const pick of [w => norm(w.name) === n, w => norm(w.name).startsWith(n) || n.startsWith(norm(w.name)), w => norm(w.name).includes(n)]) {
    const hit = act.filter(pick);
    if (hit.length === 1) return hit[0];
    if (hit.length > 1) fail(`Под «${q}» подходят: ${hit.map(w => w.name).join(', ')}. Уточни, кто именно.`);
  }
  fail(`Человека «${q}» нет в команде. Сейчас в команде: ${act.filter(w => !w.hidden).map(w => w.name).join(', ')}.`);
}
function findStage(q) {
  const n = norm(q);
  const hit = STAGE_LIST.filter(([k, name]) => k === n || norm(name) === n) ;
  const part = hit.length ? hit : STAGE_LIST.filter(([, name]) => norm(name).includes(n) || (n.length >= 4 && n.includes(norm(name).slice(0, 5))));
  if (part.length === 1) return part[0][0];
  fail(`Этап «${q}» не найден. Этапы: ${STAGE_LIST.map(x => x[1]).join(', ')}.`);
}
const ymdOk = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
const pname = (ws, id) => (ws.find(w => w.id === id) || {}).name || (id ? 'удалён из команды' : 'не назначен');
function curStage(o) { const a = onStages(o); const s = a.find(x => x.st !== 'done'); return s || null; }
function orderLine(o, ws) {
  const c = curStage(o), probs = onStages(o).filter(s => s.st === 'problem');
  return `№ ${o.num} · ${o.item || 'без названия'}${o.client ? ' · ' + o.client : ''}${o.due ? ' · сдать ' + o.due : ''}${o.archived ? ' · в архиве' : ''} — ${c ? `сейчас «${c.name}» (${pname(ws, c.who)}, ${ST_RU[c.st]})` : 'все этапы готовы'}${probs.length ? ` ⚠ проблема: ${probs.map(s => `${s.name}: ${s.note || 'без описания'}`).join('; ')}` : ''}`;
}
function orderCard(o, ws) {
  return [`Заказ № ${o.num}: ${o.item || 'без названия'}`, `Клиент: ${o.client || '—'}${o.phone ? ', ' + o.phone : ''}`, `Срок: ${o.due || 'не указан'}${o.archived ? ' (в архиве)' : ''}`, o.note ? `Примечание: ${o.note}` : '', 'Этапы:',
    ...(o.stages || []).map(s => s.on === false ? `- ${s.name}: не нужен` : `- ${s.name}: ${pname(ws, s.who)}, ${ST_RU[s.st] || s.st}${+s.pay ? ', оплата ' + fmtM(s.pay) : ''}${s.note ? ', заметка: ' + s.note : ''}`)].filter(Boolean).join('\n');
}
async function findOrder(env, num) {
  const o = (await all(env, 'orders')).find(x => +x.num === +num);
  if (!o) fail(`Заказ № ${num} не найден. Найди его через find_orders.`);
  return o;
}
async function store(env, ctx, me, col, id, doc) {
  const r = await saveDoc(env, ctx, me, col, id, doc);
  if (!r.ok) fail(r.status === 403 ? 'Нет прав на это изменение.' : 'Не получилось сохранить: ' + r.error);
  return r.doc;
}

async function runTool(env, ctx, me, name, a) {
  a = a || {};
  const ws = await all(env, 'workers');
  if (name === 'hub_overview') {
    const os = await all(env, 'orders'), ts = await all(env, 'tasks');
    const act = os.filter(o => !o.archived && !finished(o)).sort((x, y) => String(x.due || '9').localeCompare(String(y.due || '9')));
    const today = almatyDate(0), soon = almatyDate(2);
    const team = ws.filter(w => !w.gone && !w.hidden);
    return [`Сегодня: ${today} (Алматы). Вы: ${me.name}.`,
      `Заказов в работе: ${act.length}. С проблемой: ${act.filter(o => onStages(o).some(s => s.st === 'problem')).length}. Срок прошёл: ${act.filter(o => o.due && o.due < today).length}. Сдать в ближайшие 2 дня: ${act.filter(o => o.due && o.due >= today && o.due <= soon).length}.`,
      'Заказы в работе:', ...(act.length ? act.map(o => '- ' + orderLine(o, ws)) : ['- нет']),
      `Открытых разовых задач: ${ts.filter(t => !t.done).length}.`,
      'Команда: ' + team.map(w => `${w.name} (${(w.skills || []).map(k => (STAGE_LIST.find(x => x[0] === k) || [, k])[1]).join(', ') || 'участок не выбран'}${w.lead ? ', руководитель' : ''})`).join('; '),
      'Этапы по порядку: ' + STAGE_LIST.map(x => x[1]).join(' → ')].join('\n');
  }
  if (name === 'find_orders') {
    let os = await all(env, 'orders');
    if (!a.include_archived) os = os.filter(o => !o.archived);
    if (!a.include_finished) os = os.filter(o => !finished(o));
    const q = norm(a.query);
    if (q) os = os.filter(o => String(o.num) === q.replace(/\D/g, '') || norm(`${o.item} ${o.client} ${o.phone} ${o.note}`).includes(q) || String(o.phone || '').replace(/\D/g, '').includes(q.replace(/\D/g, '') || '§'));
    os.sort((x, y) => (+y.num || 0) - (+x.num || 0));
    return os.length ? `Найдено: ${os.length}\n` + os.slice(0, 30).map(o => '- ' + orderLine(o, ws)).join('\n') : 'Ничего не найдено.';
  }
  if (name === 'get_order') return orderCard(await findOrder(env, a.number), ws);
  if (name === 'create_order') {
    if (!String(a.item || '').trim()) fail('Нужно указать, что делаем (item).');
    if (a.due && !ymdOk(a.due)) fail('Срок нужен в формате ГГГГ-ММ-ДД.');
    const os = await all(env, 'orders'), set = (await get1(env, 'settings', 'defaults')) || {}, map = set.map || {}, rates = set.rates || {};
    const skip = new Set((a.skip_stages || []).map(findStage));
    const defWho = k => { const m = ws.find(w => w.id === map[k] && !w.gone); if (m) return m.id; const w = ws.filter(w => !w.gone && !w.hidden && (w.skills || []).includes(k)).sort((x, y) => String(x.name).localeCompare(String(y.name), 'ru'))[0]; return w ? w.id : ''; };
    const stages = STAGE_LIST.map(([k, nm]) => ({ k, name: nm, on: !skip.has(k), st: 'todo', who: defWho(k), note: '', at: 0, pay: Math.round(+rates[k] || 0) }));
    for (const x of a.stages || []) { const s = stages.find(y => y.k === findStage(x.stage)); if (x.person !== undefined) { const p = findPerson(ws, x.person, { allowNone: true }); s.who = p ? p.id : ''; } if (x.pay !== undefined) s.pay = Math.max(0, Math.round(+x.pay || 0)); s.on = true; }
    const num = Math.max(1000, ...os.map(o => +o.num || 0)) + 1, id = 'o' + Date.now().toString(36) + rnd(3).replace(/[-_]/g, 'x');
    const o = await store(env, ctx, me, 'orders', id, { num, item: String(a.item).trim(), client: String(a.client || '').trim(), phone: String(a.phone || '').trim(), due: a.due || '', note: String(a.note || '').trim(), created: Date.now(), archived: false, stages, via: 'assistant' });
    return 'Заказ создан. Работникам ушли уведомления в Telegram.\n' + orderCard(o, ws);
  }
  if (name === 'update_order') {
    const o = await findOrder(env, a.number), n = clone(o);
    for (const k of ['item', 'client', 'phone', 'note']) if (a[k] !== undefined) n[k] = String(a[k]).trim();
    if (a.due !== undefined) { if (a.due && !ymdOk(a.due)) fail('Срок нужен в формате ГГГГ-ММ-ДД.'); n.due = a.due || ''; }
    if (a.archived !== undefined) n.archived = !!a.archived;
    return 'Сохранено.\n' + orderCard(await store(env, ctx, me, 'orders', o.id, n), ws);
  }
  if (name === 'update_stage') {
    const o = await findOrder(env, a.number), n = clone(o), k = findStage(a.stage), i = n.stages.findIndex(s => s.k === k);
    if (i < 0) fail('В этом заказе нет такого этапа.');
    const s = n.stages[i];
    if (a.enabled !== undefined) s.on = !!a.enabled;
    if (a.person !== undefined) { const p = findPerson(ws, a.person, { allowNone: true }); s.who = p ? p.id : ''; }
    if (a.pay !== undefined) s.pay = Math.max(0, Math.round(+a.pay || 0));
    if (a.note !== undefined) s.note = String(a.note);
    if (a.status !== undefined) { const st = ST_IN[norm(a.status)]; if (!st) fail('Статус: ждёт, в работе, готово или проблема.'); if (st !== s.st) { s.st = st; if (st === 'done') { s.at = Date.now(); s.by = me.id; } else s.at = 0; } }
    await store(env, ctx, me, 'orders', o.id, n);
    return `Сохранено. ${s.name} (№ ${o.num}): ${s.on === false ? 'этап выключен' : `${pname(ws, s.who)}, ${ST_RU[s.st]}${+s.pay ? ', оплата ' + fmtM(s.pay) : ''}`}.${s.st === 'done' && +s.pay && s.who ? ` ${pname(ws, s.who)}: начислено ${fmtM(s.pay)}.` : ''}`;
  }
  if (name === 'list_tasks') {
    let ts = await all(env, 'tasks');
    if (!a.include_done) ts = ts.filter(t => !t.done);
    if (a.person) { const p = findPerson(ws, a.person); ts = ts.filter(t => t.who === p.id); }
    return ts.length ? ts.map(t => `- [${t.id}] ${t.title} · ${pname(ws, t.who)}${t.due ? ' · до ' + t.due : ''}${t.done ? ' · сделано' : ''}`).join('\n') : 'Задач нет.';
  }
  if (name === 'add_task') {
    if (!String(a.title || '').trim()) fail('Нужно описание задачи.');
    if (a.due && !ymdOk(a.due)) fail('Срок нужен в формате ГГГГ-ММ-ДД.');
    const p = a.person ? findPerson(ws, a.person, { allowNone: true }) : null;
    const t = await store(env, ctx, me, 'tasks', 't' + Date.now().toString(36) + rnd(3).replace(/[-_]/g, 'x'), { title: String(a.title).trim(), who: p ? p.id : '', due: a.due || '', done: false, created: Date.now(), at: 0, via: 'assistant' });
    return `Задача добавлена: «${t.title}»${p ? ` для ${p.name} (ему ушло сообщение в Telegram, если он подключён)` : ''}${t.due ? ', срок ' + t.due : ''}.`;
  }
  if (name === 'complete_task') {
    const t = await get1(env, 'tasks', String(a.task_id || ''));
    if (!t) fail('Задача не найдена. Возьми task_id из list_tasks.');
    await store(env, ctx, me, 'tasks', t.id, { ...t, done: true, at: Date.now() });
    return `Задача «${t.title}» отмечена выполненной.`;
  }
  if (name === 'list_team') {
    const os = (await all(env, 'orders')).filter(o => !o.archived);
    const team = ws.filter(w => !w.hidden && (a.include_former || !w.gone));
    return team.map(w => { const n = os.reduce((c, o) => c + onStages(o).filter(s => s.who === w.id && s.st !== 'done').length, 0);
      return `- ${w.name}: ${(w.skills || []).map(k => (STAGE_LIST.find(x => x[0] === k) || [, k])[1]).join(', ') || 'участок не выбран'}${w.lead ? ', руководитель' : ''}; ${w.gone ? 'больше не работает' : w.core ? 'постоянный' : 'на проект'}${w.remote ? ', удалённо' : ''}; ${w.tgChat ? 'в боте' : 'не подключён к боту'}${w.phone ? '; тел. ' + w.phone : ''}; открытых этапов: ${n}`; }).join('\n');
  }
  if (name === 'add_person') {
    const nm = String(a.name || '').trim();
    if (!nm) fail('Нужно имя.');
    if (ws.some(w => !w.gone && norm(w.name) === norm(nm))) fail(`${nm} уже есть в команде.`);
    const skills = [...new Set((a.stages || []).map(findStage))], invite = rnd(9);
    await store(env, ctx, me, 'workers', 'w' + Date.now().toString(36) + rnd(3).replace(/[-_]/g, 'x'), { name: nm, skills, lead: false, core: !!a.permanent, remote: false, phone: String(a.phone || '').trim(), tg: String(a.telegram || '').replace(/^@/, '').trim(), invite, created: Date.now(), via: 'assistant' });
    return `${nm} добавлен(а) в команду${skills.length ? ' (' + skills.map(k => STAGE_LIST.find(x => x[0] === k)[1]).join(', ') + ')' : ''}. Ссылка-приглашение в бот, отправь её этому человеку (срабатывает один раз): https://t.me/${env.BOT_USERNAME}?start=${invite}`;
  }
  if (name === 'money_overview') {
    const os = await all(env, 'orders'), ps = await all(env, 'payments');
    if (a.person) {
      const p = findPerson(ws, a.person), l = ledger(os, ps, p.id);
      const items = [];
      for (const o of os) for (const s of o.stages || []) if (s.on !== false && s.who === p.id && +s.pay && s.st === 'done') items.push([s.at || 0, `+${fmtM(s.pay)} ${s.name}, № ${o.num} ${o.item || ''}`]);
      for (const x of ps) if (x.who === p.id) items.push([x.at || Date.parse(x.date) || 0, `${x.kind === 'add' ? '+' : '−'}${fmtM(x.amount)} ${x.kind === 'add' ? 'начисление' : 'выплата'}${x.note ? ': ' + x.note : ''}${x.date ? ` (${x.date})` : ''}`]);
      items.sort((x, y) => y[0] - x[0]);
      return [`${p.name}: к выплате ${owedText(l)}; ещё в работе ${fmtM(l.pending)}; заработано всего ${fmtM(l.earned)}; выплачено всего ${fmtM(l.paid)}.`, 'Последние записи:', ...(items.length ? items.slice(0, 20).map(x => '- ' + x[1]) : ['- нет'])].join('\n');
    }
    const rows = ws.filter(w => !w.hidden).map(w => ({ w, l: ledger(os, ps, w.id) })).filter(x => x.l.earned || x.l.paid || x.l.pending);
    if (!rows.length) return 'Начислений пока нет: у этапов не указана оплата.';
    const tot = rows.reduce((s, x) => s + Math.max(0, x.l.owed), 0), pend = rows.reduce((s, x) => s + x.l.pending, 0);
    return [`Всего к выплате: ${fmtM(tot)}. Ещё в работе: ${fmtM(pend)}.`, ...rows.sort((x, y) => y.l.owed - x.l.owed).map(({ w, l }) => `- ${w.name}: к выплате ${owedText(l)}, в работе ${fmtM(l.pending)}`)].join('\n');
  }
  if (name === 'record_payment') {
    const p = findPerson(ws, a.person), amount = Math.round(+a.amount || 0);
    if (!(amount > 0)) fail('Нужна сумма больше нуля.');
    if (a.date && !ymdOk(a.date)) fail('Дата нужна в формате ГГГГ-ММ-ДД.');
    const kind = a.kind === 'extra' ? 'add' : 'pay', date = a.date || almatyDate(0);
    await store(env, ctx, me, 'payments', 'p' + Date.now().toString(36) + rnd(3).replace(/[-_]/g, 'x'), { who: p.id, amount, kind, note: String(a.note || '').trim(), date, at: Date.parse(date) || Date.now(), via: 'assistant' });
    const l = ledger(await all(env, 'orders'), await all(env, 'payments'), p.id);
    return `Записано: ${kind === 'add' ? 'начисление' : 'выплата'} ${fmtM(amount)} — ${p.name}. Теперь к выплате: ${owedText(l)}.`;
  }
  fail('Неизвестный инструмент: ' + name);
}

async function mcp(req, env, ctx) {
  const h = { 'content-type': 'application/json' };
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const key = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const wid = key.startsWith('ceh_') ? await kvGet(env, 'akey:' + await sha(key)) : null;
  const me = wid && await get1(env, 'workers', wid);
  if (!me || me.gone) return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Неверный ключ помощника. Создайте новый в хабе: Команда → AI-помощник.' } }), { status: 401, headers: { ...h, 'WWW-Authenticate': 'Bearer' } });
  const body = await req.json().catch(() => null);
  if (!body) return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }), { status: 400, headers: h });
  const one = async m => {
    if (!m || m.id === undefined || m.id === null) return null; // notification
    const ok = result => ({ jsonrpc: '2.0', id: m.id, result }), err = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    if (m.method === 'initialize') {
      const want = m.params && m.params.protocolVersion, known = ['2024-11-05', '2025-03-26', '2025-06-18'];
      return ok({ protocolVersion: known.includes(want) ? want : '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'ceh-hub', title: 'Цех: хаб', version: '1.0.0' }, instructions: MCP_INSTRUCTIONS });
    }
    if (m.method === 'ping') return ok({});
    if (m.method === 'tools/list') return ok({ tools: MCP_TOOLS });
    if (m.method === 'tools/call') {
      const p = m.params || {};
      if (!MCP_TOOLS.some(t => t.name === p.name)) return err(-32602, 'Unknown tool: ' + p.name);
      try { return ok({ content: [{ type: 'text', text: await runTool(env, ctx, me, p.name, p.arguments) }] }); }
      catch (x) { if (!(x instanceof ToolError)) console.error('tool', p.name, x); return ok({ content: [{ type: 'text', text: x instanceof ToolError ? x.message : 'Ошибка на сервере, попробуйте ещё раз.' }], isError: true }); }
    }
    return err(-32601, 'Method not found: ' + m.method);
  };
  if (Array.isArray(body)) { const out = (await Promise.all(body.map(one))).filter(Boolean); return out.length ? new Response(JSON.stringify(out), { headers: h }) : new Response(null, { status: 202 }); }
  const r = await one(body);
  return r ? new Response(JSON.stringify(r), { headers: h }) : new Response(null, { status: 202 });
}
