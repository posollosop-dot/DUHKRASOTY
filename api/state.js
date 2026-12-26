// Дух Красоты — единый API студии (Vercel serverless + Neon).
// GET  /api/state                  -> публичный срез состояния (каталог, мастера, занятость слотов)
// POST /api/state {action:'init'}  -> первая инициализация состояния из сида фронтенда
// POST /api/state {action:'book'}  -> создать запись (+ проверка конфликтов слотов, push админу/клиенту)
// POST /api/state {action:'pushSubscribe'|'pushUnsubscribe'}
// POST /api/state {action:'adminAuth', email, password} -> {ok, token} по ADMIN_EMAIL/ADMIN_PASSWORD
// POST /api/state {action:'adminState'|'saveState'|'pushSend', adminToken} -> только с ADMIN_TOKEN
// GET  /api/state?action=reminders -> cron: напоминания 24ч/2ч (CRON_SECRET)
import { createHash, randomBytes } from 'node:crypto';
import { hasDb, loadState, saveState } from '../lib/store.js';
import { sendPush, publicPushConfig } from '../lib/push.js';

export const config = { api: { bodyParser: false } };

const ACTIVE_BOOKING_STATUSES = ['new', 'confirmed', 'arrived', 'in_progress'];
const uid = (p) => p + '_' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36);

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 2_000_000) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}
function passHashOf(salt, pass) { return createHash('sha256').update(String(salt) + ':' + String(pass)).digest('hex'); }
function clientProfile(rec) { return { name: rec.name || '', phone: rec.phone || '', email: rec.email || '', telegram: rec.telegram || '' }; }
function findClientByToken(state, token) {
  if (!token) return null;
  return Object.values(state.clientAuth || {}).find((r) => r.sessionToken && r.sessionToken === token) || null;
}
function isAdmin(req, body) {
  const token = process.env.ADMIN_TOKEN;
  if (!token) return false;
  return (body && body.adminToken === token) || req.headers['x-admin-token'] === token;
}
function ensureState(s) {
  const st = s && typeof s === 'object' ? s : {};
  st.settings = st.settings && typeof st.settings === 'object' ? st.settings : {};
  st.services = Array.isArray(st.services) ? st.services : [];
  st.masters = Array.isArray(st.masters) ? st.masters : [];
  st.bookings = Array.isArray(st.bookings) ? st.bookings : [];
  st.pushSubs = Array.isArray(st.pushSubs) ? st.pushSubs : [];
  st.pushLog = Array.isArray(st.pushLog) ? st.pushLog : [];
  st.news = Array.isArray(st.news) ? st.news : [];
  st.clients = Array.isArray(st.clients) ? st.clients : [];
  st.clientAuth = st.clientAuth && typeof st.clientAuth === 'object' ? st.clientAuth : {};
  st.telegramBindings = st.telegramBindings && typeof st.telegramBindings === 'object' ? st.telegramBindings : {};
  return st;
}
function publicSlice(st) {
  const s = ensureState(st);
  return {
    settings: {
      studioName: s.settings.studioName, address: s.settings.address, metro: s.settings.metro,
      city: s.settings.city, about: s.settings.about, hours: s.settings.hours, schedule: s.settings.schedule,
      bookingRules: s.settings.bookingRules, phone: s.settings.phone, telegram: s.settings.telegram, telegramBotUrl: s.settings.telegramBotUrl,
    },
    services: s.services.filter((x) => x.active !== false),
    masters: s.masters.filter((m) => m.active !== false).map((m) => ({ id: m.id, name: m.name, spec: m.spec, directions: m.directions || [] })),
    slots: s.bookings
      .filter((b) => ACTIVE_BOOKING_STATUSES.includes(b.status))
      .map((b) => ({ masterId: b.masterId, startsAt: b.startsAt, durationMin: b.durationMin || 60, status: b.status })),
    news: s.news.filter((n) => n.active !== false),
    push: publicPushConfig(),
  };
}
function bookingConflict(state, candidate) {
  const start = new Date(candidate.startsAt).getTime();
  const end = start + (Number(candidate.durationMin) || 60) * 60000;
  return state.bookings.some((b) => {
    if (b.id === candidate.id || b.masterId !== candidate.masterId) return false;
    if (!ACTIVE_BOOKING_STATUSES.includes(b.status)) return false;
    const bs = new Date(b.startsAt).getTime();
    const be = bs + (Number(b.durationMin) || 60) * 60000;
    return start < be && bs < end;
  });
}
async function deliver(state, targets, payload, type) {
  const added = [];
  for (const t of targets) {
    const sub = t.subscription;
    const res = await sendPush(sub, payload);
    const entry = {
      id: uid('log'), at: new Date().toISOString(), type,
      toLabel: t.label || 'получатель', endpoint: sub && sub.endpoint ? String(sub.endpoint).slice(0, 80) + '…' : '',
      title: payload.title || '', body: payload.body || '',
      status: res.status, error: res.error || '', attempts: res.attempts || 0,
    };
    if (res.status === 'invalid' && sub && sub.endpoint) {
      const stored = state.pushSubs.find((x) => x.endpoint === sub.endpoint);
      if (stored) stored.active = false;
    }
    state.pushLog.unshift(entry);
    added.push(entry);
  }
  state.pushLog = state.pushLog.slice(0, 300);
  return added;
}
const normTg = (v) => String(v || '').trim().replace(/^@/, '').toLowerCase();
async function sendTelegramChat(chatId, text) {
  const token = process.env.TELEGRAM_STUDIO_BOT_TOKEN;
  if (!token) return { status: 'skipped', error: 'TELEGRAM_STUDIO_BOT_TOKEN не настроен на сервере' };
  if (!chatId) return { status: 'skipped', error: 'нет chat_id' };
  try {
    const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: String(chatId), text: String(text).slice(0, 4000), disable_web_page_preview: true }),
    });
    if (!r.ok) return { status: 'failed', error: 'Telegram HTTP ' + r.status };
    return { status: 'sent' };
  } catch (e) { return { status: 'failed', error: (e && e.message) || 'ошибка Telegram' }; }
}
function logTelegram(state, type, label, text, res) {
  state.pushLog.unshift({ id: uid('log'), at: new Date().toISOString(), type, toLabel: label, title: 'Telegram', body: String(text).slice(0, 500), status: res.status, error: res.error || '', attempts: res.status === 'skipped' ? 0 : 1 });
}
function fmtWhen(iso) {
  try {
    return new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: 'long', hour: '2-digit', minute: '2-digit' });
  } catch { return iso; }
}
async function runReminders(state) {
  const now = Date.now();
  const h24 = Number(state.settings.remindHours24 || 24) * 3600000;
  const h2 = Number(state.settings.remindHours2 || 2) * 3600000;
  let sent = 0;
  for (const b of state.bookings) {
    if (!ACTIVE_BOOKING_STATUSES.includes(b.status)) continue;
    const start = new Date(b.startsAt).getTime();
    const created = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    const until = start - now;
    const due = [];
    if (state.settings.remind24h !== false && !b.reminded24 && until > 0 && until <= h24 && created <= start - h24) due.push('24');
    if (state.settings.remind2h !== false && !b.reminded2 && until > 0 && until <= h2 && created <= start - h2) due.push('2');
    if (!due.length || !b.pushSub || !b.pushSub.endpoint) continue;
    for (const kind of due) {
      const payload = {
        title: 'Дух Красоты — напоминание',
        body: (kind === '24' ? 'Завтра' : 'Сегодня через 2 часа') + ': ' + (b.serviceTitle || 'ваша запись') + ', ' + fmtWhen(b.startsAt) + '. Ждём вас на Пятилеток 17/2.',
        url: '/', tag: 'booking-' + b.id + '-' + kind,
      };
      const added = await deliver(state, [{ subscription: b.pushSub, label: b.clientName || 'клиент' }], payload, 'reminder' + kind);
      added.forEach((e) => { if (e.status === 'sent') sent++; });
      if (kind === '24') b.reminded24 = true;
      if (kind === '2') b.reminded2 = true;
    }
  }
  return sent;
}
async function maybeRunReminders(state) {
  const now = Date.now();
  const last = Number(state.lastReminderRunAt || 0);
  if (last && now - last < 10 * 60000) return 0;
  state.lastReminderRunAt = now;
  return runReminders(state);
}
function cronAuthorized(req, url) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true;
  return req.headers.authorization === 'Bearer ' + secret || url.searchParams.get('secret') === secret;
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (!hasDb()) return send(res, 503, { ok: false, demo: true, error: 'DATABASE_URL не настроен: серверное хранение отключено, работает демо-режим браузера' });

    if (req.method === 'GET' && url.searchParams.get('action') === 'reminders') {
      if (!cronAuthorized(req, url)) return send(res, 401, { ok: false, error: 'bad cron secret' });
      const state = ensureState(await loadState());
      if (!state) return send(res, 200, { ok: true, sent: 0, note: 'state is empty' });
      const sent = await runReminders(state);
      await saveState(state);
      return send(res, 200, { ok: true, sent });
    }

    if (req.method === 'GET') {
      const state = await loadState();
      if (!state) return send(res, 200, { ok: true, exists: false, push: publicPushConfig() });
      return send(res, 200, { ok: true, exists: true, state: publicSlice(state) });
    }

    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' });
    const raw = await readBody(req);
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { return send(res, 400, { ok: false, error: 'invalid JSON' }); }
    const action = body.action || url.searchParams.get('action');

    if (action === 'init') {
      const existing = await loadState();
      if (existing) return send(res, 200, { ok: true, exists: true, state: publicSlice(existing) });
      const state = ensureState(body.state);
      if (!state.services.length || !state.settings.studioName) return send(res, 400, { ok: false, error: 'state must include settings.studioName and services' });
      await saveState(state);
      return send(res, 200, { ok: true, exists: true, state: publicSlice(state) });
    }

    if (action === 'pushSubscribe' || action === 'pushUnsubscribe') {
      const state = ensureState(await loadState());
      const sub = body.subscription || {};
      if (!sub.endpoint) return send(res, 400, { ok: false, error: 'subscription.endpoint is required' });
      if (action === 'pushSubscribe') {
        const rec = {
          endpoint: sub.endpoint, keys: sub.keys || {},
          role: body.role === 'admin' ? 'admin' : 'client',
          label: String(body.label || 'клиент').slice(0, 80),
          marketing: !!body.marketing, active: true, updatedAt: new Date().toISOString(),
        };
        const i = state.pushSubs.findIndex((x) => x.endpoint === rec.endpoint);
        if (i >= 0) state.pushSubs[i] = rec; else state.pushSubs.push(rec);
      } else {
        state.pushSubs = state.pushSubs.filter((x) => x.endpoint !== sub.endpoint);
        state.bookings.forEach((b) => { if (b.pushSub && b.pushSub.endpoint === sub.endpoint) delete b.pushSub; });
      }
      await saveState(state);
      return send(res, 200, { ok: true });
    }

    if (action === 'book') {
      const state = ensureState(await loadState());
      const b = body.booking || {};
      b.masterId = 'oksana'; b.masterName = 'Оксана'; // персональная студия: единственный специалист
      if (!b.masterId || !b.serviceTitle || !b.startsAt || !b.clientName) return send(res, 400, { ok: false, error: 'booking requires serviceTitle, masterId, startsAt, clientName' });
      if (Number.isNaN(new Date(b.startsAt).getTime())) return send(res, 400, { ok: false, error: 'invalid startsAt' });
      if (bookingConflict(state, b)) return send(res, 409, { ok: false, error: 'Этот слот уже занят. Выберите другое время.' });
      b.id = b.id || uid('bk');
      b.code = b.code || ('ДК-' + String(Math.floor(1000 + Math.random() * 9000)));
      b.status = 'new';
      b.createdAt = b.createdAt || new Date().toISOString();
      state.bookings.push(b);
      const targets = state.pushSubs.filter((s) => s.active !== false && s.role === 'admin')
        .map((s) => ({ subscription: s, label: 'админ: ' + (s.label || '') }));
      await deliver(state, targets, {
        title: 'Новая заявка — Дух Красоты',
        body: (b.serviceTitle) + ' · ' + fmtWhen(b.startsAt) + ' · ' + b.clientName,
        url: '/admin', tag: 'new-booking-' + b.id,
      }, 'new_booking_admin');
      if (b.pushSub && b.pushSub.endpoint) {
        await deliver(state, [{ subscription: b.pushSub, label: b.clientName }], {
          title: 'Дух Красоты — заявка получена',
          body: 'Заявка ' + b.code + ': ' + b.serviceTitle + ', ' + fmtWhen(b.startsAt) + '. Подтвердим запись сообщением.',
          url: '/', tag: 'booking-' + b.id,
        }, 'booking_received_client');
      }
      const tgText = 'Новая заявка ' + b.code + '\n' + b.serviceTitle + '\n' + fmtWhen(b.startsAt) + ' · ' + (b.format || '') + '\nКлиент: ' + b.clientName + ' · ' + b.phone;
      const adminChats = String(process.env.TELEGRAM_ADMIN_CHAT_IDS || state.settings.telegramAdminChatId || '').split(',').map((x) => x.trim()).filter(Boolean);
      for (const cid of adminChats) { const rr = await sendTelegramChat(cid, tgText); logTelegram(state, 'telegram_new_booking_admin', 'админ Telegram', tgText, rr); }
      const uname = normTg(b.telegram);
      const bind = uname && state.telegramBindings ? state.telegramBindings[uname] : null;
      if (bind && bind.status === 'bound' && bind.notify !== false && bind.chatId) {
        const clientText = 'Дух Красоты: заявка ' + b.code + ' принята.\n' + b.serviceTitle + '\n' + fmtWhen(b.startsAt) + ' · ' + (b.masterName || '') + '\nПодтвердим запись сообщением.';
        const rr = await sendTelegramChat(bind.chatId, clientText); logTelegram(state, 'telegram_booking_client', b.clientName, clientText, rr);
      }
      state.pushLog = state.pushLog.slice(0, 300);
      await maybeRunReminders(state);
      await saveState(state);
      return send(res, 200, { ok: true, booking: { id: b.id, code: b.code, status: b.status } });
    }

    if (action === 'telegramBindRequest') {
      const state = ensureState(await loadState());
      const username = normTg(body.username);
      if (!/^[a-z0-9_]{3,32}$/.test(username)) return send(res, 400, { ok: false, error: 'invalid telegram username' });
      const code = String(Math.floor(100000 + Math.random() * 900000));
      state.telegramBindings[username] = { username, code, status: 'pending', chatId: null, notify: true, createdAt: new Date().toISOString() };
      await saveState(state);
      return send(res, 200, { ok: true, code });
    }
    if (action === 'telegramBindCheck') {
      const state = ensureState(await loadState());
      const username = normTg(body.username);
      const bind = state.telegramBindings[username];
      if (bind && String(bind.code) === String(body.code || '') && bind.status === 'bound') return send(res, 200, { ok: true, bound: true, chatId: bind.chatId || null });
      return send(res, 200, { ok: true, bound: false, status: bind ? bind.status : 'none' });
    }
    if (action === 'telegramBindSetNotify') {
      const state = ensureState(await loadState());
      const bind = state.telegramBindings[normTg(body.username)];
      if (bind && bind.status === 'bound') { bind.notify = !!body.notify; await saveState(state); }
      return send(res, 200, { ok: true });
    }
    if (action === 'telegramUnbind') {
      const state = ensureState(await loadState());
      delete state.telegramBindings[normTg(body.username)];
      await saveState(state);
      return send(res, 200, { ok: true });
    }

    if (action === 'clientUpdate') {
      const state = ensureState(await loadState());
      const b = state.bookings.find((x) => x.id === body.id);
      if (!b) return send(res, 404, { ok: false, error: 'booking not found' });
      const norm = (v) => String(v || '').replace(/\D/g, '');
      if (!norm(body.phone) || norm(body.phone) !== norm(b.phone)) return send(res, 403, { ok: false, error: 'phone mismatch' });
      const patch = body.patch || {};
      if (patch.startsAt) {
        const candidate = { ...b, startsAt: patch.startsAt, durationMin: patch.durationMin || b.durationMin };
        if (Number.isNaN(new Date(candidate.startsAt).getTime())) return send(res, 400, { ok: false, error: 'invalid startsAt' });
        if (bookingConflict(state, candidate)) return send(res, 409, { ok: false, error: 'Этот слот уже занят. Выберите другое время.' });
        b.startsAt = patch.startsAt;
        if (patch.durationMin) b.durationMin = patch.durationMin;
      }
      if (patch.status === 'cancelled') b.status = 'cancelled';
      b.updatedAt = new Date().toISOString();
      const targets = state.pushSubs.filter((s) => s.active !== false && s.role === 'admin')
        .map((s) => ({ subscription: s, label: 'админ: ' + (s.label || '') }));
      await deliver(state, targets, {
        title: 'Изменение записи ' + (b.code || ''),
        body: (b.serviceTitle || '') + ' · ' + fmtWhen(b.startsAt) + ' · ' + (patch.status === 'cancelled' ? 'клиент отменил запись' : 'клиент перенёс запись'),
        url: '/admin', tag: 'client-update-' + b.id + '-' + Date.now(),
      }, patch.status === 'cancelled' ? 'client_cancelled' : 'client_rescheduled');
      await saveState(state);
      return send(res, 200, { ok: true, booking: { id: b.id, code: b.code, status: b.status, startsAt: b.startsAt } });
    }

    if (action === 'clientRegister') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return send(res, 400, { ok: false, error: 'Некорректный email.' });
      if (password.length < 6) return send(res, 400, { ok: false, error: 'Пароль должен быть не короче 6 символов.' });
      const state = ensureState(await loadState());
      if (state.clientAuth[email]) return send(res, 409, { ok: false, error: 'Аккаунт с таким email уже есть. Войдите.' });
      const salt = randomBytes(16).toString('hex');
      const token = randomBytes(24).toString('hex');
      state.clientAuth[email] = { email, name: String(body.name || '').slice(0, 80), phone: String(body.phone || '').slice(0, 40), telegram: String(body.telegram || '').slice(0, 60), salt, passHash: passHashOf(salt, password), sessionToken: token, createdAt: new Date().toISOString() };
      await saveState(state);
      return send(res, 200, { ok: true, token, profile: clientProfile(state.clientAuth[email]) });
    }

    if (action === 'clientLogin') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const state = ensureState(await loadState());
      const rec = state.clientAuth[email];
      if (!rec || rec.passHash !== passHashOf(rec.salt, password)) return send(res, 401, { ok: false, error: 'Неверный email или пароль.' });
      rec.sessionToken = randomBytes(24).toString('hex');
      await saveState(state);
      return send(res, 200, { ok: true, token: rec.sessionToken, profile: clientProfile(rec) });
    }

    if (action === 'clientLogout') {
      const state = ensureState(await loadState());
      const rec = findClientByToken(state, body.token);
      if (rec) { rec.sessionToken = ''; await saveState(state); }
      return send(res, 200, { ok: true });
    }

    if (action === 'clientUpdateProfile') {
      const state = ensureState(await loadState());
      const rec = findClientByToken(state, body.token);
      if (!rec) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      const p = body.patch || {};
      if (p.name) rec.name = String(p.name).slice(0, 80);
      if (p.phone) rec.phone = String(p.phone).slice(0, 40);
      if (p.telegram !== undefined) rec.telegram = String(p.telegram).slice(0, 60);
      await saveState(state);
      return send(res, 200, { ok: true, profile: clientProfile(rec) });
    }

    if (action === 'adminAuth') {
      const email = String((body && body.email) || '').trim().toLowerCase();
      const pass = String((body && body.password) || '');
      const aEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
      const aPass = String(process.env.ADMIN_PASSWORD || '');
      const token = String(process.env.ADMIN_TOKEN || '');
      const ok = token && aEmail && aPass ? (email === aEmail && pass === aPass) : (token && pass === token);
      if (!ok) return send(res, 401, { ok: false, error: 'invalid credentials' });
      return send(res, 200, { ok: true, token });
    }

    if (action === 'adminState') {
      if (!isAdmin(req, body)) return send(res, 401, { ok: false, error: 'unauthorized' });
      const state = ensureState(await loadState());
      return send(res, 200, { ok: true, state });
    }

    if (action === 'saveState') {
      if (!isAdmin(req, body)) return send(res, 401, { ok: false, error: 'unauthorized' });
      await saveState(ensureState(body.state));
      return send(res, 200, { ok: true });
    }

    if (action === 'pushSend') {
      if (!isAdmin(req, body)) return send(res, 401, { ok: false, error: 'unauthorized' });
      const state = ensureState(await loadState());
      const audience = body.audience || 'admin';
      let targets = state.pushSubs.filter((s) => s.active !== false);
      if (audience === 'admin') targets = targets.filter((s) => s.role === 'admin');
      if (audience === 'clients') targets = targets.filter((s) => s.role === 'client' && s.marketing);
      if (audience === 'one' && body.endpoint) targets = targets.filter((s) => s.endpoint === body.endpoint);
      const payload = {
        title: String(body.title || 'Дух Красоты').slice(0, 100),
        body: String(body.body || '').slice(0, 500),
        url: body.url || '/', tag: body.tag || uid('push'),
      };
      const added = await deliver(state, targets.map((s) => ({ subscription: s, label: (s.role === 'admin' ? 'админ: ' : '') + (s.label || s.role) })), payload, body.kind || 'manual');
      await saveState(state);
      return send(res, 200, { ok: true, sent: added.filter((x) => x.status === 'sent').length, total: added.length, log: added });
    }

    if (action === 'reminders') {
      if (!cronAuthorized(req, url) && !isAdmin(req, body)) return send(res, 401, { ok: false, error: 'unauthorized' });
      const state = ensureState(await loadState());
      const sent = await runReminders(state);
      await saveState(state);
      return send(res, 200, { ok: true, sent });
    }

    return send(res, 400, { ok: false, error: 'unknown action: ' + action });
  } catch (err) {
    const status = err && err.code === 'NO_DB' ? 503 : 500;
    return send(res, status, { ok: false, demo: status === 503, error: (err && err.message) || 'internal error' });
  }
}
