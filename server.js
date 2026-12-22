'use strict';
/* StarShop: магазин Telegram Stars. Mini App + бот + админка. Без зависимостей, Node 22+.
   Оплата: CryptoBot (USDT/TON/...). Выдача звёзд: вручную из админки (или своим скриптом через /api/admin/*). */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./store');

const E = process.env;
const PORT = +E.PORT || 3000;
const BOT_TOKEN = E.BOT_TOKEN || '';
const BOT_USERNAME = (E.BOT_USERNAME || '').replace(/^@/, '');
const ADMIN_IDS = (E.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const ADMIN_KEY = E.ADMIN_KEY || '';
const CB_TOKEN = E.CRYPTOBOT_TOKEN || '';
const CB_URL = (E.CRYPTOBOT_URL || 'https://pay.crypt.bot').replace(/\/+$/, '');
const TG_API = (E.TG_API_URL || 'https://api.telegram.org').replace(/\/+$/, '');
const PUBLIC_URL = (E.PUBLIC_URL || E.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const DEV = !BOT_TOKEN;
const TTL = Math.max(5, +E.PAY_TTL_MIN || 30) * 60;
const MIN_STARS = +E.MIN_STARS || 50, MAX_STARS = +E.MAX_STARS || 100000;
const DEF_TON100 = +E.TON_PER_100 || 2.1; /* цена 100 звёзд в TON (Gram); обновляется с Fragment раз в сутки, в админке можно задать вручную */
const DEF_GRAM_UAH = +E.GRAM_UAH || 39.1; /* гривен за 1 TON (Gram) */
const FRAGMENT = (E.FRAGMENT_URL || 'https://fragment.com').replace(/\/+$/, '');
const PACKS = [50, 100, 250, 500, 1000, 2500, 5000, 10000];
const SECRET = E.PAY_PATH_SECRET || crypto.createHash('sha256').update('shop|' + BOT_TOKEN + '|' + CB_TOKEN + '|' + ADMIN_KEY).digest('hex').slice(0, 24);
const TG_SECRET = crypto.createHash('sha256').update('tg|' + SECRET).digest('hex').slice(0, 32);
const DATA_DIR = E.DATA_DIR || path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
const now = () => Date.now();
let B;

/* ---------- утилиты ---------- */
const send = (res, code, obj) => { const s = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(s); };
const eq = (a, b) => { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); };
function readRaw(req, max) {
  return new Promise((ok, no) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > max) { no(new Error('too big')); req.destroy(); } else ch.push(c); });
    req.on('end', () => ok(Buffer.concat(ch).toString('utf8')));
    req.on('error', no);
  });
}
async function readBody(req, max) { try { return JSON.parse((await readRaw(req, max || 4096)) || '{}') || {}; } catch (e) { return {}; } }
const hits = new Map();
function limited(ip, max) { const t = now(), h = (hits.get(ip) || []).filter(x => t - x < 60000); h.push(t); hits.set(ip, h); return h.length > max; }
setInterval(() => { const t = now(); for (const [k, v] of hits) if (!v.some(x => t - x < 60000)) hits.delete(k); }, 60000).unref();
async function jfetch(url, opt) {
  const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(12000) }, opt));
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* не JSON */ }
  return { status: r.status, json, text };
}
const jpost = (url, headers, body) => jfetch(url, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, headers), body: JSON.stringify(body) });
const tg = (method, body) => jpost(TG_API + '/bot' + BOT_TOKEN + '/' + method, {}, body);
const esc = s => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const money = n => (Math.round(n * 100) / 100).toFixed(2);
async function audit(admin, action, target, details) { try { await B.batch([['INSERT INTO audit(ts,admin,action,target,details) VALUES(?,?,?,?,?)', [now(), String(admin), action, String(target || ''), JSON.stringify(details || {})]]]); } catch (e) { /* журнал не критичен */ } }

/* ---------- настройки (цена за звезду) ---------- */
async function cfgGet(k, def) { const r = (await B.batch([['SELECT value FROM config WHERE key=?', [k]]]))[0].rows[0]; return r ? r.value : def; }
async function cfgSet(k, v) { await B.batch([['INSERT INTO config(key,value,updated) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated', [k, String(v), now()]]]); }
const getTon100 = async () => { const v = +(await cfgGet('ton100', DEF_TON100)); return v > 0 ? v : DEF_TON100; };
const getMarkup = async () => Math.max(0, Math.min(100, +(await cfgGet('markup', 0)) || 0)); /* твоя наценка в % сверху */
const getPer = async () => (await getTon100()) / 100 * (1 + (await getMarkup()) / 100); /* TON за 1 звезду с наценкой */
const getGramUah = async () => { const v = +(await cfgGet('gram_uah', DEF_GRAM_UAH)); return v > 1 ? v : DEF_GRAM_UAH; };
const getCards = async () => { /* список карт: [{bank, number, holder}] */
  try { const l = JSON.parse(await cfgGet('cards', '[]')); if (Array.isArray(l) && l.length) return l.filter(c => c && /^\d{16}$/.test(c.number)).slice(0, 4); } catch (e) { /* пусто */ }
  const n = String(await cfgGet('card', E.CARD_NUMBER || '')).replace(/\s+/g, '');
  return /^\d{16}$/.test(n) ? [{ bank: await cfgGet('bank', E.CARD_BANK || 'Карта'), number: n, holder: await cfgGet('holder', E.CARD_HOLDER || '') }] : [];
};
const CARD_TTL = Math.max(10, +E.CARD_TTL_MIN || 60) * 60;
const calcTon = (stars, per) => Math.max(0.01, Math.ceil(stars * per * 100 - 1e-9) / 100);
const calcUah = (ton, rate) => Math.ceil(ton * rate - 1e-9);

/* ---------- авторизация Mini App ---------- */
function authUser(req) {
  const init = String(req.headers['x-init'] || '');
  if (DEV) { const d = String(req.headers['x-dev-user'] || ''); return /^\d{1,12}$/.test(d) ? { id: d, name: 'Dev ' + d, username: 'dev' + d } : null; }
  if (!init || init.length > 4096) return null;
  const p = new URLSearchParams(init), hash = p.get('hash'); if (!hash) return null;
  p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  if (!eq(crypto.createHmac('sha256', key).update(str).digest('hex'), hash)) return null;
  if (now() / 1000 - Number(p.get('auth_date') || 0) > 86400) return null;
  try { const u = JSON.parse(p.get('user') || ''); if (!u || !u.id) return null; return { id: String(u.id), name: [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Игрок', username: u.username || '' }; } catch (e) { return null; }
}
async function ensureUser(u) {
  await B.batch([['INSERT INTO users(id,name,username,created,last_seen) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, username=excluded.username, last_seen=excluded.last_seen', [u.id, u.name, u.username, now(), now()]]]);
  return (await B.batch([['SELECT * FROM users WHERE id=?', [u.id]]]))[0].rows[0];
}
const isAdminReq = req => ADMIN_KEY && eq(String(req.headers['x-admin-key'] || ''), ADMIN_KEY);

/* ---------- уведомления ---------- */
async function say(chat, text, markup) {
  if (DEV || !chat) return;
  try { await tg('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup }); } catch (e) { console.error('say:', e.message); }
}
const notifyAdmins = text => Promise.all(ADMIN_IDS.map(id => say(id, text)));
const shortId = id => id.slice(-6).toUpperCase();

/* ---------- заказы ---------- */
const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
async function createOrder(u, b) {
  const stars = Math.floor(+b.stars);
  if (!(stars >= MIN_STARS)) return { error: 'Минимум — ' + MIN_STARS + ' ⭐' };
  if (stars > MAX_STARS) return { error: 'Максимум за раз — ' + MAX_STARS + ' ⭐' };
  let rec = String(b.recipient || '').trim().replace(/^@/, '');
  if (!rec || b.self) rec = u.username;
  if (!rec) return { error: 'У тебя нет @username в Telegram — укажи получателя вручную' };
  if (!USERNAME_RE.test(rec)) return { error: 'Некорректный @username получателя' };
  const user = await ensureUser(u); if (user.banned) return { banned: true };
  const open = (await B.batch([["SELECT COUNT(*) c FROM orders WHERE user=? AND status='new' AND created>?", [u.id, now() - TTL * 1000]]]))[0].rows[0].c;
  if (open >= 4) return { error: 'Слишком много неоплаченных счетов — оплати или подожди' };
  const ton = calcTon(stars, await getPer());
  const method = b.method === 'card' ? 'card' : 'crypto';
  const cards = await getCards();
  if (method === 'card' && !cards.length) return { error: 'Оплата картой сейчас недоступна' };
  const bank = method === 'card' ? (cards.find(c => c.bank === String(b.bank || '')) || cards[0]).bank : null;
  const uah = method === 'card' ? calcUah(ton, await getGramUah()) : null;
  const id = 'O' + crypto.randomBytes(8).toString('hex');
  await B.batch([["INSERT INTO orders(id,user,stars,recipient,usd,ton,status,created,method,uah,bank) VALUES(?,?,?,?,0,?,'new',?,?,?,?)", [id, u.id, stars, rec, ton, now(), method, uah, bank]]]);
  if (method === 'card') return { ok: true, id, method, uah, ton, stars, recipient: rec, bank };
  try {
    let url, ext = null;
    if (CB_TOKEN) {
      const j = (await jpost(CB_URL + '/api/createInvoice', { 'Crypto-Pay-API-Token': CB_TOKEN }, Object.assign({
        currency_type: 'crypto', asset: 'TON', amount: String(ton),
        description: stars + ' Telegram Stars → @' + rec, payload: id, expires_in: TTL,
      }, BOT_USERNAME ? { paid_btn_name: 'openBot', paid_btn_url: 'https://t.me/' + BOT_USERNAME } : {}))).json;
      if (!j || !j.ok) throw new Error('cryptobot: ' + JSON.stringify(j && j.error || j));
      url = j.result.bot_invoice_url || j.result.pay_url; ext = j.result.invoice_id;
    } else if (DEV) url = '#dev';
    else throw new Error('нет способа оплаты (CRYPTOBOT_TOKEN)');
    await B.batch([['UPDATE orders SET pay_url=?, invoice_id=? WHERE id=?', [url, ext != null ? String(ext) : null, id]]]);
    return { ok: true, id, url, ton, stars, recipient: rec };
  } catch (e) {
    console.error('order create:', e.message);
    await B.batch([["UPDATE orders SET status='failed' WHERE id=?", [id]]]);
    return { error: 'Не удалось создать счёт, попробуй позже' };
  }
}
async function settle(id, ext, minUsd) {
  const row = (await B.batch([['SELECT * FROM orders WHERE id=?', [id]]]))[0].rows[0]; if (!row) return false;
  if (ext && row.invoice_id && String(ext) !== String(row.invoice_id)) return false;
  const up = (await B.batch([["UPDATE orders SET status='paid', paid_at=? WHERE id=? AND status IN ('new','expired','review')", [now(), id]]]))[0];
  if (up.changes !== 1) return false;
  await audit('system', 'order-paid', id, { ton: row.ton });
  await say(row.user, '✅ <b>Оплата получена!</b>\n' + row.stars + ' ⭐ → @' + esc(row.recipient) + '\nЗаказ №' + shortId(id) + ' в обработке, обычно это занимает несколько минут.');
  await notifyAdmins('💰 <b>Новый оплаченный заказ №' + shortId(id) + '</b>\n' + row.stars + ' ⭐ → @' + esc(row.recipient) + '\nСумма: ' + (row.method === 'card' ? row.uah + ' ₴' : (row.ton != null ? row.ton + ' TON' : '$' + money(row.usd))) + '\nОткрой админку и выдай звёзды.');
  return true;
}
async function pollInvoices() {
  try {
    if (CB_TOKEN) {
      const rows = (await B.batch([["SELECT id,invoice_id FROM orders WHERE status IN ('new','expired') AND invoice_id IS NOT NULL AND created>? ORDER BY created DESC LIMIT 50", [now() - 3 * 3600e3]]]))[0].rows;
      if (rows.length) {
        const j = (await jfetch(CB_URL + '/api/getInvoices?invoice_ids=' + rows.map(r => r.invoice_id).join(',') + '&status=paid', { headers: { 'Crypto-Pay-API-Token': CB_TOKEN } })).json;
        for (const inv of (j && j.ok && j.result && j.result.items) || []) if (inv.status === 'paid' && inv.payload) await settle(String(inv.payload), inv.invoice_id);
      }
    }
    await B.batch([["UPDATE orders SET status='expired' WHERE status='new' AND ((method='card' AND created<?) OR (method!='card' AND created<?))", [now() - CARD_TTL * 1000, now() - TTL * 1000]]]);
  } catch (e) { console.error('poll:', e.message); }
}

/* ---------- бот ---------- */
const appUrl = () => PUBLIC_URL || '';
async function onBot(u) {
  const m = u.message; if (!m || !m.chat || m.chat.type !== 'private') return;
  const text = String(m.text || '');
  const kb = appUrl() ? { inline_keyboard: [[{ text: '⭐ Купить Stars', web_app: { url: appUrl() } }]] } : undefined;
  if (/^\/start/.test(text)) await say(m.chat.id, '🌙 <b>MoonGem Shop</b>\n\n⭐ Telegram Stars от ' + MIN_STARS + ' штук\n🎁 Себе или другу на любой @username\n💳 Крипта, monobank, ПриватБанк\n⏱ Выдаём вручную после оплаты\n\nЖми кнопку ниже 👇', kb);
  else if (/^\/(orders|заказы)/.test(text)) {
    const list = (await B.batch([['SELECT * FROM orders WHERE user=? ORDER BY created DESC LIMIT 5', [String(m.chat.id)]]]))[0].rows;
    await say(m.chat.id, list.length ? '<b>Твои заказы</b>\n' + list.map(o => '№' + shortId(o.id) + ' · ' + o.stars + ' ⭐ → @' + esc(o.recipient) + ' · ' + statusRu(o.status)).join('\n') : 'Заказов пока нет.', kb);
  } else if (/^\/help/.test(text)) await say(m.chat.id, 'Нужна помощь? Напиши администратору: ' + (E.SUPPORT || 'через этот бот'), kb);
  else if (ADMIN_IDS.includes(String(m.chat.id)) && /^\/admin/.test(text)) await say(m.chat.id, 'Админка: ' + (appUrl() ? appUrl() + '/admin' : '/admin'));
}
const statusRu = s => ({ review: '🔎 проверяем оплату',  new: '⏳ ждёт оплаты', paid: '🔄 в обработке', done: '✅ выдано', cancelled: '❌ отменён', refunded: '↩️ возврат', expired: '⌛ истёк', failed: '⚠️ ошибка' }[s] || s);
/* оформление бота: имя, описания и аватар (картинку описания Telegram даёт менять только в BotFather) */
async function setupProfile() {
  const name = 'MoonGem Shop ⭐ Telegram Stars';
  const about = '⭐ Telegram Stars от 50 штук. Себе или в подарок. Крипта или карта.';
  const desc = '🌙 MoonGem Shop: покупай Telegram Stars просто.\n\n⭐ От 50 звёзд\n🎁 Себе или другу\n💳 Крипта, monobank, ПриватБанк\n⏱ Выдаём вручную после оплаты\n\nЖми «Старт» 👇';
  const log = (what, r) => { if (!r.json || !r.json.ok) console.log('Профиль бота, ' + what + ':', (r.json && r.json.description) || r.status); return !!(r.json && r.json.ok); };
  /* меняем только то, что отличается: Telegram ограничивает частоту таких запросов */
  for (const [get, set, key, field, val] of [['getMyName', 'setMyName', 'name', 'name', name], ['getMyShortDescription', 'setMyShortDescription', 'short_description', 'short_description', about], ['getMyDescription', 'setMyDescription', 'description', 'description', desc]]) {
    const cur = await tg(get, {});
    if (!(cur.json && cur.json.ok && cur.json.result[field] === val)) log(key, await tg(set, { [key]: val }));
  }
  const img = fs.readFileSync(path.join(__dirname, 'botavatar.jpg'));
  const mark = crypto.createHash('sha256').update(img).digest('hex').slice(0, 16);
  if ((await cfgGet('bot_avatar', '')) === mark) return;
  const form = new FormData();
  form.append('photo', JSON.stringify({ type: 'static', photo: 'attach://file' }));
  form.append('file', new Blob([img], { type: 'image/jpeg' }), 'avatar.jpg');
  if (log('аватар', await jfetch(TG_API + '/bot' + BOT_TOKEN + '/setMyProfilePhoto', { method: 'POST', body: form })))
    await cfgSet('bot_avatar', mark);
}
async function setupBot() {
  if (!BOT_TOKEN || !PUBLIC_URL) return console.log('Вебхук бота не ставится: нужны BOT_TOKEN и PUBLIC_URL');
  const r = await tg('setWebhook', { url: PUBLIC_URL + '/hook/tg/' + SECRET, allowed_updates: ['message'], secret_token: TG_SECRET });
  console.log('Вебхук бота:', r.json && r.json.ok ? 'ok' : JSON.stringify(r.json));
  await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Купить Stars', web_app: { url: PUBLIC_URL } } });
  await tg('setMyCommands', { commands: [{ command: 'start', description: 'Открыть магазин' }, { command: 'orders', description: 'Мои заказы' }, { command: 'help', description: 'Помощь' }] });
  await setupProfile();
}

/* ---------- цены с Fragment (раз в сутки) ----------
   У Fragment нет открытого API: берём страницу покупки, достаём адрес их внутреннего API и спрашиваем цену 100 звёзд.
   Если формат ответа изменился или Fragment закрылся защитой — цена остаётся прежней, тебе приходит сообщение. */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
function parsePageTon100(html) { /* на странице покупки в списке пакетов: «100 Stars  1.50 (USD)  1.9678 (TON)» */
  const txt = String(html).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const m = /(?:^|[^\d.,])100 Stars ([\d.,]+) ([\d.,]+)/i.exec(txt);
  return m ? parseFloat(m[2].replace(/,/g, '')) : 0;
}
async function fetchFragmentTon100() {
  const page = await jfetch(FRAGMENT + '/stars/buy', { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' } });
  if (page.status !== 200) throw new Error('страница Fragment недоступна (код ' + page.status + ')');
  const direct = parsePageTon100(page.text); if (direct > 0) return Math.round(direct * 1000) / 1000;
  const m = /"apiUrl"\s*:\s*"([^"]+)"/.exec(page.text || '');
  if (!m) throw new Error('на странице Fragment не нашёлся список цен (возможно, защита от ботов). Начало ответа: ' + String(page.text).replace(/\s+/g, ' ').slice(0, 120));
  const api = new URL(m[1].replace(/\\\//g, '/'), FRAGMENT).href;
  const r = await jfetch(api, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', 'x-requested-with': 'XMLHttpRequest', 'user-agent': UA, referer: FRAGMENT + '/stars/buy' }, body: 'quantity=100&method=updateStarsPrices' });
  const j = r.json; if (!j) throw new Error('Fragment ответил не JSON (код ' + r.status + ')');
  let v = +(j.cur_price || j.price || 0);
  if (!(v > 0)) { const mm = /icon-ton[^>]*>\s*([\d.,]+)/.exec(String(r.text).replace(/\\"/g, '"')); if (mm) v = parseFloat(mm[1].replace(/,/g, '')); }
  if (!(v > 0)) throw new Error('в ответе Fragment не нашлась цена. Ответ: ' + String(r.text).replace(/\s+/g, ' ').slice(0, 160));
  return Math.round(v * 1000) / 1000;
}
async function updateFragment(force) {
  const auto = (await cfgGet('frag_auto', '1')) === '1';
  if (!force && !auto) return { ok: false, skipped: true };
  try {
    const v = await fetchFragmentTon100(), cur = await getTon100();
    if (!(v >= cur * 0.4 && v <= cur * 2.5)) throw new Error('цена с Fragment (' + v + ' TON за 100 ⭐) сильно отличается от текущей (' + cur + ') — не применяю, проверь вручную');
    await cfgSet('ton100', v); await cfgSet('frag_at', now()); await cfgSet('frag_try', now());
    await cfgSet('frag_status', 'ок: 100 ⭐ = ' + v + ' TON (' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC)');
    await audit('system', 'fragment', '', { v });
    return { ok: true, ton100: v };
  } catch (e) {
    await cfgSet('frag_try', now()); await cfgSet('frag_status', 'ошибка: ' + e.message);
    const last = +(await cfgGet('frag_warned', 0));
    if (!force && now() - last > 24 * 3600e3) { await cfgSet('frag_warned', now()); await notifyAdmins('⚠️ Не удалось обновить цену звёзд с Fragment: ' + esc(e.message) + '\nПока действует прежняя цена. Её можно задать вручную в админке.'); }
    return { ok: false, error: e.message };
  }
}
async function fragmentTick() {
  try {
    if ((await cfgGet('frag_auto', '1')) !== '1') return;
    const at = +(await cfgGet('frag_at', 0)), tried = +(await cfgGet('frag_try', 0));
    if (now() - at > 24 * 3600e3 && now() - tried > 3600e3) await updateFragment(false);
  } catch (e) { console.error('fragment:', e.message); }
}

/* ---------- HTTP ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon' };
function serveStatic(res, p) {
  const f = p === '/' ? '/index.html' : p === '/admin' ? '/admin.html' : p;
  const full = path.join(PUB, path.normalize(f).replace(/^(\.\.[/\\])+/, ''));
  if (!full.startsWith(PUB) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end('Not found'); return; }
  const ext = path.extname(full);
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
  res.end(fs.readFileSync(full));
}
const pubOrder = o => ({ id: o.id, no: shortId(o.id), stars: o.stars, recipient: o.recipient, ton: o.ton, usd: o.usd, method: o.method || 'crypto', uah: o.uah, bank: o.bank, status: o.status, url: o.status === 'new' && o.method !== 'card' ? o.pay_url : null, created: o.created, paid_at: o.paid_at, done_at: o.done_at });

async function route(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname, ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (p === '/health') return send(res, 200, { ok: true });
  let m;
  /* вебхуки */
  if (req.method === 'POST' && (m = /^\/hook\/(cryptobot|tg)\/([a-f0-9]{8,64})$/.exec(p))) {
    if (!eq(m[2], SECRET)) return send(res, 404, { error: 'no' });
    const raw = await readRaw(req, 100 * 1024);
    if (m[1] === 'cryptobot') {
      if (!CB_TOKEN) return send(res, 404, { error: 'off' });
      const sig = crypto.createHmac('sha256', crypto.createHash('sha256').update(CB_TOKEN).digest()).update(raw).digest('hex');
      if (!eq(sig, String(req.headers['crypto-pay-api-signature'] || ''))) return send(res, 401, { error: 'sig' });
      const u = JSON.parse(raw || '{}');
      if (u.update_type === 'invoice_paid' && u.payload && u.payload.status === 'paid' && u.payload.payload) await settle(String(u.payload.payload), u.payload.invoice_id);
      return send(res, 200, { ok: true });
    }
    if (!eq(String(req.headers['x-telegram-bot-api-secret-token'] || ''), TG_SECRET)) return send(res, 401, { error: 'sig' });
    try { await onBot(JSON.parse(raw || '{}')); } catch (e) { console.error('bot:', e.message); }
    return send(res, 200, { ok: true });
  }
  /* API игрока */
  if (p === '/api/shop' && req.method === 'GET') {
    if (limited(ip, 300)) return send(res, 429, { error: 'rate' });
    const u = authUser(req); if (!u) return send(res, 401, { error: 'auth' });
    const user = await ensureUser(u), per = await getPer(), rate = await getGramUah(), cards = await getCards();
    const orders = (await B.batch([['SELECT * FROM orders WHERE user=? AND status!=? ORDER BY created DESC LIMIT 30', [u.id, 'failed']]]))[0].rows;
    return send(res, 200, { me: { id: u.id, name: u.name, username: u.username, banned: !!user.banned }, per, min: MIN_STARS, max: MAX_STARS, packs: PACKS.map(s => ({ stars: s, ton: calcTon(s, per) })), pay: !!CB_TOKEN || DEV, gramUah: rate, cards: cards.length ? cards : null, cardTtl: CARD_TTL / 60, dev: DEV, support: E.SUPPORT || '', orders: orders.map(pubOrder) });
  }
  if (p === '/api/quote' && req.method === 'GET') {
    const u = authUser(req); if (!u) return send(res, 401, { error: 'auth' });
    const s = Math.floor(+url.searchParams.get('stars'));
    if (!(s >= MIN_STARS && s <= MAX_STARS)) return send(res, 400, { error: 'range' });
    { const per = await getPer(), ton = calcTon(s, per); return send(res, 200, { stars: s, ton, uah: calcUah(ton, await getGramUah()) }); }
  }
  if (p === '/api/order' && req.method === 'POST') {
    if (limited(ip, 40)) return send(res, 429, { error: 'rate' });
    const u = authUser(req); if (!u) return send(res, 401, { error: 'auth' });
    const r = await createOrder(u, await readBody(req, 1024));
    return send(res, r.banned ? 403 : r.error ? 400 : 200, r);
  }
  if (p === '/api/order/check' && req.method === 'POST') { /* кнопка «Я оплатил» — проверка вне очереди */
    if (limited(ip, 40)) return send(res, 429, { error: 'rate' });
    const u = authUser(req); if (!u) return send(res, 401, { error: 'auth' });
    await pollInvoices();
    const o = (await B.batch([['SELECT * FROM orders WHERE id=? AND user=?', [String((await readBody(req, 256)).id || ''), u.id]]]))[0].rows[0];
    return o ? send(res, 200, pubOrder(o)) : send(res, 404, { error: 'нет' });
  }
  if (p === '/api/order/paid' && req.method === 'POST') { /* «Я оплатил» для перевода на карту */
    if (limited(ip, 30)) return send(res, 429, { error: 'rate' });
    const u = authUser(req); if (!u) return send(res, 401, { error: 'auth' });
    const b = await readBody(req, 512), sender = String(b.sender || '').trim().slice(0, 60);
    const o = (await B.batch([["SELECT * FROM orders WHERE id=? AND user=? AND method='card'", [String(b.id || ''), u.id]]]))[0].rows[0];
    if (!o) return send(res, 404, { error: 'Заказ не найден' });
    const up = (await B.batch([["UPDATE orders SET status='review', sender=? WHERE id=? AND status IN ('new','expired')", [sender || null, o.id]]]))[0];
    if (up.changes !== 1) return send(res, 409, { error: 'Заказ уже в обработке' });
    await notifyAdmins('🔎 <b>Проверь перевод по заказу №' + shortId(o.id) + '</b>\nСумма: <b>' + o.uah + ' ₴</b> на карту ' + esc(o.bank || '') + '\n' + o.stars + ' ⭐ → @' + esc(o.recipient) + (sender ? '\nОтправитель: ' + esc(sender) : '') + '\nЕсли деньги пришли — подтверди в админке.');
    return send(res, 200, { ok: true });
  }
  if (p === '/api/dev/pay' && req.method === 'POST' && DEV) { /* только локальная проверка без бота */
    const u = authUser(req); if (!u) return send(res, 401, { error: 'auth' });
    return send(res, 200, { ok: await settle(String((await readBody(req, 256)).id || '')) });
  }
  /* админка */
  if (p.startsWith('/api/admin/')) {
    if (limited(ip, 240)) return send(res, 429, { error: 'rate' });
    if (!isAdminReq(req)) return send(res, 401, { error: 'auth' });
    if (p === '/api/admin/overview') {
      const st = (await B.batch([
        ["SELECT status, COUNT(*) c, COALESCE(SUM(ton),0) ton, COALESCE(SUM(stars),0) stars FROM orders GROUP BY status", []],
        ['SELECT COUNT(*) c FROM users', []],
        ['SELECT o.*, u.name uname, u.username uuser FROM orders o LEFT JOIN users u ON u.id=o.user WHERE o.status!=? ORDER BY (o.status IN (?,?)) DESC, o.created DESC LIMIT 120', ['failed', 'paid', 'review']],
      ]));
      return send(res, 200, { stats: st[0].rows, users: st[1].rows[0].c, orders: st[2].rows, ton100: await getTon100(), markup: await getMarkup(), gramUah: await getGramUah(), auto: (await cfgGet('frag_auto', '1')) === '1', fragStatus: await cfgGet('frag_status', 'ещё не обновлялось'), fragAt: +(await cfgGet('frag_at', 0)), cards: await getCards(), cb: !!CB_TOKEN, hook: PUBLIC_URL ? PUBLIC_URL + '/hook/cryptobot/' + SECRET : '(задай PUBLIC_URL)', bot: !!BOT_TOKEN });
    }
    if (p === '/api/admin/order' && req.method === 'POST') {
      const b = await readBody(req, 1024), o = (await B.batch([['SELECT * FROM orders WHERE id=?', [String(b.id || '')]]]))[0].rows[0];
      if (!o) return send(res, 404, { error: 'нет такого заказа' });
      const act = String(b.action || ''), note = String(b.note || '').slice(0, 300);
      if (act === 'paid') { /* подтверждение перевода на карту */
        if (o.method !== 'card' || !['new', 'review', 'expired'].includes(o.status)) return send(res, 400, { error: 'Подтвердить можно только перевод на карту, который ещё не оплачен' });
        const ok = await settle(o.id, null, null); await audit('admin', 'order-paid-card', o.id, { note }); return send(res, ok ? 200 : 409, ok ? { ok: true } : { error: 'Статус уже изменился, обнови список' });
      }
      if (act === 'cancel' && !['new', 'review', 'expired'].includes(o.status)) return send(res, 400, { error: 'Отменить можно только неоплаченный заказ (для оплаченного — возврат)' });
      const next = { done: 'done', cancel: 'cancelled', refund: 'refunded' }[act];
      if (!next) return send(res, 400, { error: 'action' });
      if (act === 'done' && o.status !== 'paid') return send(res, 400, { error: 'Выдать можно только оплаченный заказ' });
      if ((act === 'refund') && o.status !== 'paid') return send(res, 400, { error: 'Возврат — только для оплаченного заказа' });
      const up = (await B.batch([['UPDATE orders SET status=?, done_at=?, note=? WHERE id=? AND status=?', [next, now(), note || null, o.id, o.status]]]))[0];
      if (up.changes !== 1) return send(res, 409, { error: 'Статус уже изменился, обнови список' });
      await audit('admin', 'order-' + act, o.id, { note });
      if (act === 'done') await say(o.user, '🎉 <b>Звёзды отправлены!</b>\n' + o.stars + ' ⭐ → @' + esc(o.recipient) + '\nЗаказ №' + shortId(o.id) + '. Спасибо за покупку!');
      else if (act === 'refund') await say(o.user, '↩️ По заказу №' + shortId(o.id) + ' оформлен возврат. ' + (note ? esc(note) : 'Напиши в поддержку, если остались вопросы.'));
      else await say(o.user, '❌ Заказ №' + shortId(o.id) + ' отменён.' + (note ? '\n' + esc(note) : ''));
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/settings' && req.method === 'POST') {
      const b = await readBody(req, 1024);
      if (b.gram_uah != null) { const v = +b.gram_uah; if (!(v >= 5 && v <= 500)) return send(res, 400, { error: 'Курс: от 5 до 500 ₴ за 1 TON' }); await cfgSet('gram_uah', v); }
      if (b.ton100 != null) { const v = +b.ton100; if (!(v >= 0.05 && v <= 500)) return send(res, 400, { error: '100 звёзд = от 0.05 до 500 TON' }); await cfgSet('ton100', v); }
      if (b.markup != null) { const v = +b.markup; if (!(v >= 0 && v <= 100)) return send(res, 400, { error: 'Наценка: от 0 до 100 %' }); await cfgSet('markup', v); }
      if (b.auto != null) await cfgSet('frag_auto', b.auto ? '1' : '0');
      if (Array.isArray(b.cards)) {
        const l = b.cards.map(c => ({ bank: String(c.bank || '').trim().slice(0, 30), number: String(c.number || '').replace(/\s+/g, ''), holder: String(c.holder || '').trim().slice(0, 60) })).filter(c => c.number || c.bank);
        for (const c of l) if (!c.bank || !/^\d{16}$/.test(c.number)) return send(res, 400, { error: 'У каждой карты нужны название банка и номер из 16 цифр' });
        if (l.length > 4) return send(res, 400, { error: 'Не больше 4 карт' });
        await cfgSet('cards', JSON.stringify(l));
      }
      await audit('admin', 'settings', '', { keys: Object.keys(b) }); return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/fragment' && req.method === 'POST') {
      const r = await updateFragment(true); return send(res, r.ok ? 200 : 400, r);
    }
    if (p === '/api/admin/ban' && req.method === 'POST') {
      const b = await readBody(req, 256); await B.batch([['UPDATE users SET banned=? WHERE id=?', [b.banned ? 1 : 0, String(b.id || '')]]]); await audit('admin', 'ban', b.id, { banned: !!b.banned }); return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/broadcast' && req.method === 'POST') {
      const text = String((await readBody(req, 4000)).text || '').trim().slice(0, 3500); if (!text) return send(res, 400, { error: 'Пустой текст' });
      const ids = (await B.batch([['SELECT id FROM users WHERE banned=0', []]]))[0].rows; let n = 0;
      (async () => { for (const r of ids) { await say(r.id, esc(text)); n++; await new Promise(r2 => setTimeout(r2, 60)); } console.log('Рассылка завершена:', n); })();
      await audit('admin', 'broadcast', '', { n: ids.length }); return send(res, 200, { ok: true, users: ids.length });
    }
    return send(res, 404, { error: 'no' });
  }
  if (req.method === 'GET') return serveStatic(res, p);
  res.writeHead(404); res.end('Not found');
}

(async () => {
  B = await store.open({ TURSO_URL: E.TURSO_URL, TURSO_TOKEN: E.TURSO_TOKEN, DATA_DIR });
  http.createServer((req, res) => { route(req, res).catch(e => { console.error('route:', e.message); if (!res.headersSent) send(res, 500, { error: 'server' }); }); }).listen(PORT, () => console.log('StarShop на порту ' + PORT + (DEV ? ' (DEV: без BOT_TOKEN, вход по x-dev-user)' : '')));
  setInterval(pollInvoices, 30000).unref();
  setTimeout(fragmentTick, 15000).unref(); setInterval(fragmentTick, 15 * 60e3).unref();
  setupBot().catch(e => console.error('Бот:', e.message));
  if (CB_TOKEN && !PUBLIC_URL) console.log('PUBLIC_URL не задан: вебхук CryptoBot не принимается, работает проверка раз в 30 секунд');
})();
