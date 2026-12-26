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
const CLIENT_CANCEL_REASONS = [
  { key: 'plans', label: 'Изменились планы' },
  { key: 'cant_time', label: 'Не получается прийти в назначенное время' },
  { key: 'sick', label: 'Заболел' },
  { key: 'other_time', label: 'Выбрал другое время' },
  { key: 'not_relevant', label: 'Услуга больше не актуальна' },
  { key: 'other', label: 'Другая причина' },
];
const PASSWORD_MIN = 8;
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
function tokenHashOf(token) { return createHash('sha256').update(String(token || '')).digest('hex'); }
const digitsOnly = (v) => String(v || '').replace(/\D/g, '');
function phoneKey(v) {
  let d = digitsOnly(v);
  if (d.length === 11 && d.charAt(0) === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return d;
}
const emailKey = (v) => String(v || '').trim().toLowerCase();
function ensureClientRec(rec) {
  if (!Array.isArray(rec.sessions)) rec.sessions = [];
  if (!Array.isArray(rec.loginHistory)) rec.loginHistory = [];
  if (!rec.notifySettings || typeof rec.notifySettings !== 'object') rec.notifySettings = { inApp: true, email: true, push: true, telegram: true, remind24h: true, remind2h: true, marketing: false, channel: 'push' };
  if (!rec.verifyCodes || typeof rec.verifyCodes !== 'object') rec.verifyCodes = {};
  if (rec.sessionToken && !rec.sessions.some((s) => s.tokenHash === tokenHashOf(rec.sessionToken))) {
    rec.sessions.push({ id: uid('ses'), tokenHash: tokenHashOf(rec.sessionToken), createdAt: rec.createdAt || new Date().toISOString(), lastSeenAt: new Date().toISOString(), label: 'Ранее вошедшее устройство', legacy: true });
  }
  if (rec.sessions.length) rec.sessionToken = ''; // токен живёт только как хеш в сессии, легаси-поле больше не воскрешает отозванные
  return rec;
}
function clientProfile(rec) {
  ensureClientRec(rec);
  return {
    name: rec.name || '', firstName: rec.firstName || '', lastName: rec.lastName || '', phone: rec.phone || '', pendingPhone: rec.pendingPhone || '',
    email: rec.email || '', telegram: rec.telegram || '', birthDate: rec.birthDate || '', avatarDataUrl: rec.avatarDataUrl || '',
    emailVerified: !!rec.emailVerifiedAt, phoneVerified: !!rec.phoneVerifiedAt,
    emailVerifiedAt: rec.emailVerifiedAt || null, phoneVerifiedAt: rec.phoneVerifiedAt || null,
    notify: rec.notifySettings || {}, createdAt: rec.createdAt || null,
    oauth: { vk: !!(rec.oauth && rec.oauth.vk), yandex: !!(rec.oauth && rec.oauth.yandex) },
  };
}
function findClientByIdentifier(state, identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return null;
  if (raw.includes('@')) { const em = emailKey(raw); return state.clientAuth[em] || Object.values(state.clientAuth || {}).find((r) => emailKey(r.email) === em) || null; }
  const ph = phoneKey(raw);
  if (ph.length < 10) return null;
  return Object.values(state.clientAuth || {}).find((r) => phoneKey(r.phone) === ph) || null;
}
function createClientSession(state, rec, body) {
  ensureClientRec(rec);
  const token = randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  const session = {
    id: uid('ses'), tokenHash: tokenHashOf(token), createdAt: now, lastSeenAt: now,
    label: String((body && (body.sessionLabel || body.userAgent)) || 'Это устройство').slice(0, 90),
  };
  rec.sessions.push(session);
  if (rec.sessions.length > 12) rec.sessions = rec.sessions.slice(-12);
  rec.sessionToken = token; // совместимость со старым полем до полного отказа от него
  rec.lastLoginAt = now;
  rec.loginHistory = [{ at: now, result: 'ok', label: session.label }, ...(rec.loginHistory || [])].slice(0, 20);
  return { token, sessionId: session.id };
}
function clientSessionByToken(state, token) {
  if (!token) return null;
  const wanted = tokenHashOf(token);
  for (const rec of Object.values(state.clientAuth || {})) {
    ensureClientRec(rec);
    const session = (rec.sessions || []).find((s) => s.tokenHash === wanted);
    if (session) { session.lastSeenAt = new Date().toISOString(); return { rec, session }; }
  }
  return null;
}
function findClientByToken(state, token) {
  const found = clientSessionByToken(state, token);
  return found ? found.rec : null;
}
function touchRevision(state) { state.revision = (Number(state.revision) || 0) + 1; return state.revision; }
function addNotification(state, recOrEmail, type, title, body, bookingId, data) {
  if (!Array.isArray(state.notifications)) state.notifications = [];
  const email = typeof recOrEmail === 'string' ? emailKey(recOrEmail) : emailKey(recOrEmail && recOrEmail.email);
  if (!email) return null;
  const n = { id: uid('ntf'), email, type, title: String(title || '').slice(0, 120), body: String(body || '').slice(0, 600), bookingId: bookingId || null, read: false, createdAt: new Date().toISOString(), data: data || {} };
  state.notifications.unshift(n);
  state.notifications = state.notifications.slice(0, 1000);
  return n;
}
function bookingBelongsToClient(b, rec) {
  if (!b || !rec) return false;
  if (b.clientEmail && emailKey(b.clientEmail) === emailKey(rec.email)) return true;
  if (b.email && emailKey(b.email) === emailKey(rec.email)) return true;
  const bp = phoneKey(b.phone), rp = phoneKey(rec.phone);
  return !!(bp && rp && bp === rp);
}
function clientBookingsFor(state, rec) {
  return (state.bookings || []).filter((b) => bookingBelongsToClient(b, rec)).sort((a, b2) => new Date(a.startsAt) - new Date(b2.startsAt));
}
function publicBookingForClient(b) {
  const copy = { ...b };
  delete copy.pushSub;
  return copy;
}
function appendBookingHistory(b, event) {
  if (!Array.isArray(b.history)) b.history = [];
  b.history.push({ id: uid('hist'), at: new Date().toISOString(), ...event });
  return b.history;
}
function clientChangeLeadMs(state) {
  const h = Number(state.settings && state.settings.cancelMinHours);
  return (Number.isFinite(h) && h >= 0 ? h : 3) * 3600000;
}
function clientChangeCheck(state, b) {
  if (!['new', 'confirmed'].includes(b.status)) return { ok: false, error: 'Запись уже нельзя изменить: текущий статус — ' + (b.status || '') + '.' };
  const leadH = clientChangeLeadMs(state) / 3600000;
  if (new Date(b.startsAt).getTime() - Date.now() < clientChangeLeadMs(state)) {
    const phone = (state.settings && state.settings.phone) || '';
    return { ok: false, error: 'Изменение доступно не позже чем за ' + leadH + ' ч до визита. Позвоните в студию' + (phone ? ' по телефону ' + phone : '') + ' — администратор подскажет, что можно сделать.', code: 'too_late' };
  }
  return { ok: true };
}
function loginGuardFor(state, key) {
  if (!state.loginGuards || typeof state.loginGuards !== 'object') state.loginGuards = {};
  const k = String(key || '').toLowerCase();
  if (!state.loginGuards[k]) state.loginGuards[k] = { fails: [], lockedUntil: 0 };
  return state.loginGuards[k];
}
function syncClientCrm(state, rec) {
  if (!Array.isArray(state.clients)) state.clients = [];
  const email = emailKey(rec.email), ph = phoneKey(rec.phone);
  let c = state.clients.find((x) => email && emailKey(x.email) === email) || state.clients.find((x) => ph && phoneKey(x.phone) === ph);
  if (!c) { c = { id: uid('cl'), createdAt: new Date().toISOString() }; state.clients.push(c); }
  c.name = rec.name || c.name || ''; c.phone = rec.phone || c.phone || ''; c.email = rec.email || ''; c.telegram = rec.telegram || '';
  c.birthDate = rec.birthDate || ''; c.accountEmail = rec.email || ''; c.updatedAt = new Date().toISOString();
  return c;
}
function oauthProviders() {
  const check = (pairs) => { const missing = pairs.filter((p) => !process.env[p]).map((p) => p); return { configured: !missing.length, missing, env: pairs }; };
  return {
    vk: { id: 'vk', title: 'VK ID', ...check(['VK_APP_ID', 'VK_APP_SECRET', 'VK_REDIRECT_URI']), redirectUri: process.env.VK_REDIRECT_URI || '' },
    yandex: { id: 'yandex', title: 'Яндекс ID', ...check(['YANDEX_CLIENT_ID', 'YANDEX_CLIENT_SECRET', 'YANDEX_REDIRECT_URI']), redirectUri: process.env.YANDEX_REDIRECT_URI || '' },
  };
}
function authCodeHash(purpose, identifier, code) { return createHash('sha256').update(purpose + ':' + String(identifier || '').toLowerCase() + ':' + String(code || '')).digest('hex'); }
function makeAuthCode() { return String(100000 + (randomBytes(4).readUInt32BE(0) % 900000)); }
async function deliverAuthCode(destination, channel, code, purposeLabel) {
  const text = 'Код для кабинета «Дух Красоты»: ' + code + '. ' + purposeLabel + ' Никому не сообщайте этот код.';
  try {
    if (channel === 'email' && process.env.RESEND_API_KEY && process.env.CLIENT_AUTH_FROM_EMAIL) {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.CLIENT_AUTH_FROM_EMAIL, to: [destination], subject: 'Дух Красоты — код для кабинета', text }),
      });
      if (r.ok) return { delivered: true, via: 'resend' };
    }
    if (process.env.CLIENT_AUTH_WEBHOOK_URL) {
      const headers = { 'Content-Type': 'application/json' };
      if (process.env.CLIENT_AUTH_WEBHOOK_SECRET) headers['X-Client-Auth-Secret'] = process.env.CLIENT_AUTH_WEBHOOK_SECRET;
      const r = await fetch(process.env.CLIENT_AUTH_WEBHOOK_URL, { method: 'POST', headers, body: JSON.stringify({ channel, destination, code, purpose: purposeLabel, text }) });
      if (r.ok) return { delivered: true, via: 'webhook' };
    }
  } catch (e) { return { delivered: false, error: (e && e.message) || 'ошибка доставки кода' }; }
  return { delivered: false, error: 'Сервис доставки кодов не настроен (нужны RESEND_API_KEY и CLIENT_AUTH_FROM_EMAIL или CLIENT_AUTH_WEBHOOK_URL)' };
}
function authDeliveryInfo(delivered) {
  const out = { delivered: !!delivered.delivered, via: delivered.via || null, error: delivered.error || null };
  if (process.env.CLIENT_AUTH_DEMO_CODES === '1') out.demoCodesEnabled = true;
  return out;
}
async function notifyAdmins(state, title, body, type, bookingId) {
  const targets = (state.pushSubs || []).filter((s) => s.active !== false && s.role === 'admin').map((s) => ({ subscription: s, label: 'админ: ' + (s.label || '') }));
  if (targets.length) await deliver(state, targets, { title, body, url: '/admin', tag: type + '-' + (bookingId || Date.now()) }, type);
  const adminChats = String(process.env.TELEGRAM_ADMIN_CHAT_IDS || state.settings.telegramAdminChatId || '').split(',').map((x) => x.trim()).filter(Boolean);
  for (const cid of adminChats) { const rr = await sendTelegramChat(cid, title + '\n' + body); logTelegram(state, 'telegram_' + type, 'админ Telegram', title + '\n' + body, rr); }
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
  st.notifications = Array.isArray(st.notifications) ? st.notifications : [];
  st.loginGuards = st.loginGuards && typeof st.loginGuards === 'object' ? st.loginGuards : {};
  st.oauthStates = st.oauthStates && typeof st.oauthStates === 'object' ? st.oauthStates : {};
  st.revision = Number(st.revision) || 0;
  Object.values(st.clientAuth).forEach(ensureClientRec);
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
    oauth: oauthProviders(),
    auth: { passwordMin: PASSWORD_MIN, cancelMinHours: clientChangeLeadMs(s) / 3600000, cancelReasons: CLIENT_CANCEL_REASONS },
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
      const clientToken = body.clientToken || body.token || b.clientToken;
      delete b.clientToken;
      let clientRec = null;
      if (clientToken) {
        const auth = clientSessionByToken(state, clientToken);
        if (!auth || auth.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите в кабинет снова.' });
        clientRec = auth.rec;
        b.clientEmail = emailKey(clientRec.email);
        if (!b.email) b.email = clientRec.email;
      } else {
        clientRec = findClientByIdentifier(state, b.email) || findClientByIdentifier(state, b.phone);
        if (clientRec && !clientRec.deletedAt) b.clientEmail = emailKey(clientRec.email);
      }
      b.masterId = 'oksana'; b.masterName = 'Оксана'; // персональная студия: единственный специалист
      if (!b.masterId || !b.serviceTitle || !b.startsAt || !b.clientName) return send(res, 400, { ok: false, error: 'booking requires serviceTitle, masterId, startsAt, clientName' });
      if (Number.isNaN(new Date(b.startsAt).getTime())) return send(res, 400, { ok: false, error: 'invalid startsAt' });
      if (new Date(b.startsAt).getTime() < Date.now() - 60000) return send(res, 400, { ok: false, error: 'Дата записи должна быть в будущем.' });
      b.id = b.id || uid('bk');
      const existingBooking = state.bookings.find((x) => x.id === b.id);
      if (existingBooking) return send(res, 200, { ok: true, booking: { id: existingBooking.id, code: existingBooking.code, status: existingBooking.status, startsAt: existingBooking.startsAt }, duplicate: true });
      if (bookingConflict(state, b)) return send(res, 409, { ok: false, error: 'Этот слот уже занят. Выберите другое время.' });
      b.code = b.code || ('ДК-' + String(Math.floor(1000 + Math.random() * 9000)));
      while (state.bookings.some((x) => x.code === b.code)) b.code = 'ДК-' + String(Math.floor(1000 + Math.random() * 9000));
      b.status = 'new';
      b.createdAt = b.createdAt || new Date().toISOString();
      b.updatedAt = b.createdAt;
      b.rev = 1;
      appendBookingHistory(b, { type: 'created', actor: clientRec ? 'client' : 'guest', byEmail: b.clientEmail || emailKey(b.email) || '', to: { startsAt: b.startsAt, status: b.status } });
      state.bookings.push(b);
      if (clientRec) addNotification(state, clientRec, 'booking_created', 'Запись создана', b.serviceTitle + ' · ' + fmtWhen(b.startsAt) + ' · код ' + b.code + '. Студия подтвердит запись сообщением.', b.id, { code: b.code });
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
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true, booking: { id: b.id, code: b.code, status: b.status, startsAt: b.startsAt, clientEmail: b.clientEmail || '' } });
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

    const applyClientCancel = async (state, rec, b, reasonDef, comment, idempotencyKey) => {
      const nowIso = new Date().toISOString();
      const previous = { startsAt: b.startsAt, status: b.status };
      b.status = 'cancelled';
      b.cancelledAt = nowIso;
      b.cancelReason = { key: reasonDef.key, label: reasonDef.label, comment: String(comment || '').slice(0, 500), by: 'client', byEmail: rec ? emailKey(rec.email) : (b.clientEmail || ''), at: nowIso };
      if (idempotencyKey) b.cancelRequestKey = String(idempotencyKey).slice(0, 120);
      b.updatedAt = nowIso;
      b.rev = (Number(b.rev) || 0) + 1;
      appendBookingHistory(b, { type: 'cancelled', actor: 'client', byEmail: b.cancelReason.byEmail, from: previous, to: { status: 'cancelled' }, reason: b.cancelReason });
      const owner = rec || findClientByIdentifier(state, b.clientEmail) || findClientByIdentifier(state, b.email) || findClientByIdentifier(state, b.phone);
      if (owner) addNotification(state, owner, 'booking_cancelled', 'Запись отменена', b.serviceTitle + ' · ' + fmtWhen(b.startsAt) + '. Причина: ' + reasonDef.label.toLowerCase() + '. Слот освобождён.', b.id, { reason: reasonDef.key });
      await notifyAdmins(state, 'Клиент отменил запись ' + (b.code || ''), b.serviceTitle + ' · ' + fmtWhen(b.startsAt) + '\nПричина: ' + reasonDef.label + (comment ? '\nКомментарий: ' + String(comment).slice(0, 300) : ''), 'client_cancelled', b.id);
      touchRevision(state);
    };
    const applyClientReschedule = async (state, rec, b, startsAt) => {
      const nowIso = new Date().toISOString();
      const previous = { startsAt: b.startsAt, status: b.status };
      b.startsAt = startsAt;
      b.updatedAt = nowIso;
      b.rev = (Number(b.rev) || 0) + 1;
      appendBookingHistory(b, { type: 'rescheduled', actor: 'client', byEmail: rec ? emailKey(rec.email) : (b.clientEmail || ''), from: previous, to: { startsAt } });
      const owner = rec || findClientByIdentifier(state, b.clientEmail) || findClientByIdentifier(state, b.email) || findClientByIdentifier(state, b.phone);
      if (owner) addNotification(state, owner, 'booking_rescheduled', 'Запись перенесена', b.serviceTitle + ': было ' + fmtWhen(previous.startsAt) + ', стало ' + fmtWhen(startsAt) + '.', b.id, {});
      await notifyAdmins(state, 'Клиент перенёс запись ' + (b.code || ''), b.serviceTitle + '\nБыло: ' + fmtWhen(previous.startsAt) + '\nСтало: ' + fmtWhen(startsAt), 'client_rescheduled', b.id);
      touchRevision(state);
    };

    if (action === 'clientUpdate') {
      const state = ensureState(await loadState());
      const b = state.bookings.find((x) => x.id === body.id);
      if (!b) return send(res, 404, { ok: false, error: 'booking not found' });
      let rec = null;
      if (body.token) {
        const auth = clientSessionByToken(state, body.token);
        if (!auth || auth.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
        rec = auth.rec;
        if (!bookingBelongsToClient(b, rec)) return send(res, 403, { ok: false, error: 'Эта запись принадлежит другому клиенту.' });
      } else {
        const norm = (v) => String(v || '').replace(/\D/g, '');
        if (!norm(body.phone) || norm(body.phone) !== norm(b.phone)) return send(res, 403, { ok: false, error: 'phone mismatch' });
      }
      const patch = body.patch || {};
      const chk = clientChangeCheck(state, b);
      if (!chk.ok) return send(res, 409, { ok: false, error: chk.error });
      if (patch.startsAt) {
        const candidate = { ...b, startsAt: patch.startsAt, durationMin: patch.durationMin || b.durationMin };
        if (Number.isNaN(new Date(candidate.startsAt).getTime())) return send(res, 400, { ok: false, error: 'invalid startsAt' });
        if (new Date(candidate.startsAt).getTime() < Date.now()) return send(res, 400, { ok: false, error: 'Новое время должно быть в будущем.' });
        if (bookingConflict(state, candidate)) return send(res, 409, { ok: false, error: 'Этот слот уже занят. Выберите другое время.' });
        await applyClientReschedule(state, rec, b, patch.startsAt);
      }
      if (patch.status === 'cancelled') {
        const reasonInput = (body.reason && (body.reason.key || body.reason)) || (patch.cancelReason && (patch.cancelReason.key || patch.cancelReason.label)) || 'plans';
        const reasonDef = CLIENT_CANCEL_REASONS.find((r) => r.key === reasonInput || r.label === reasonInput) || CLIENT_CANCEL_REASONS[0];
        await applyClientCancel(state, rec, b, reasonDef, (body.reason && body.reason.comment) || patch.cancelReasonComment || '', body.idempotencyKey || '');
      }
      await saveState(state);
      return send(res, 200, { ok: true, booking: { id: b.id, code: b.code, status: b.status, startsAt: b.startsAt } });
    }

    if (action === 'clientRegister') {
      const email = emailKey(body.email);
      const password = String(body.password || '');
      const name = String(body.name || '').trim().slice(0, 120);
      const phone = String(body.phone || '').trim().slice(0, 40);
      if (body.consentPrivacy !== true) return send(res, 400, { ok: false, error: 'Для регистрации нужно согласие с политикой обработки персональных данных.' });
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return send(res, 400, { ok: false, error: 'Некорректный email.' });
      if (name.length < 2) return send(res, 400, { ok: false, error: 'Укажите имя и фамилию.' });
      if (phoneKey(phone).length < 10) return send(res, 400, { ok: false, error: 'Укажите телефон полностью (10 цифр).' });
      if (password.length < PASSWORD_MIN) return send(res, 400, { ok: false, error: 'Пароль должен быть не короче ' + PASSWORD_MIN + ' символов.' });
      const state = ensureState(await loadState());
      const dup = findClientByIdentifier(state, email) || findClientByIdentifier(state, phone);
      if (dup && !dup.deletedAt) return send(res, 409, { ok: false, error: 'Аккаунт с таким email или телефоном уже есть. Войдите.' });
      const salt = randomBytes(16).toString('hex');
      const nowIso = new Date().toISOString();
      const parts = name.split(/\s+/).filter(Boolean);
      const rec = {
        email, name, firstName: String(body.firstName || parts[0] || '').slice(0, 60), lastName: String(body.lastName || parts.slice(1).join(' ') || '').slice(0, 80),
        phone, telegram: String(body.telegram || '').slice(0, 60), birthDate: /^\d{4}-\d{2}-\d{2}$/.test(body.birthDate || '') ? body.birthDate : '',
        salt, passHash: passHashOf(salt, password), sessionToken: '', sessions: [], loginHistory: [],
        notifySettings: { inApp: true, email: true, push: true, telegram: true, remind24h: true, remind2h: true, marketing: false, channel: 'push' },
        emailVerifiedAt: null, phoneVerifiedAt: null, pendingPhone: '', verifyCodes: {}, resetCode: null, oauth: {},
        consentPrivacyAt: nowIso, createdAt: nowIso,
      };
      state.clientAuth[email] = rec;
      syncClientCrm(state, rec);
      const sess = createClientSession(state, rec, body);
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true, token: sess.token, sessionId: sess.sessionId, profile: clientProfile(rec) });
    }

    if (action === 'clientLogin') {
      const identifier = String(body.identifier || body.email || body.phone || '').trim();
      const password = String(body.password || '');
      const key = identifier.includes('@') ? emailKey(identifier) : phoneKey(identifier);
      const state = ensureState(await loadState());
      const guard = loginGuardFor(state, key);
      const now = Date.now();
      if (guard.lockedUntil && guard.lockedUntil > now) {
        return send(res, 429, { ok: false, error: 'Слишком много неудачных попыток входа. Попробуйте через несколько минут.', retryAfterSec: Math.ceil((guard.lockedUntil - now) / 1000) });
      }
      const rec = findClientByIdentifier(state, identifier);
      const failLogin = async () => {
        guard.fails = (guard.fails || []).filter((t) => now - t < 15 * 60000);
        guard.fails.push(now);
        if (guard.fails.length >= 5) { guard.lockedUntil = now + 15 * 60000; guard.fails = []; }
        if (rec && !rec.deletedAt) {
          ensureClientRec(rec);
          rec.loginHistory = [{ at: new Date(now).toISOString(), result: 'fail', label: String(body.sessionLabel || body.userAgent || 'Это устройство').slice(0, 90) }, ...(rec.loginHistory || [])].slice(0, 20);
        }
        touchRevision(state);
        await saveState(state);
      };
      if (!identifier || !rec || rec.deletedAt || !rec.passHash || rec.passHash !== passHashOf(rec.salt, password)) {
        await failLogin();
        return send(res, 401, { ok: false, error: 'Неверный email/телефон или пароль.' });
      }
      guard.fails = []; guard.lockedUntil = 0;
      const sess = createClientSession(state, rec, body);
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true, token: sess.token, sessionId: sess.sessionId, profile: clientProfile(rec) });
    }

    if (action === 'clientLogout') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (found) {
        ensureClientRec(found.rec);
        if (body.all) { found.rec.sessions = []; found.rec.sessionToken = ''; }
        else {
          const sid = found.session && found.session.id;
          found.rec.sessions = (found.rec.sessions || []).filter((x) => x.id !== sid);
          if (!sid || found.rec.sessionToken === body.token) found.rec.sessionToken = '';
        }
        touchRevision(state);
        await saveState(state);
      }
      return send(res, 200, { ok: true });
    }

    if (action === 'clientUpdateProfile') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      const rec = found.rec;
      const p = body.patch || {};
      if (p.name !== undefined && String(p.name).trim().length >= 2) {
        rec.name = String(p.name).trim().slice(0, 120);
        const parts = rec.name.split(/\s+/).filter(Boolean);
        rec.firstName = parts[0] || rec.firstName || ''; rec.lastName = parts.slice(1).join(' ') || rec.lastName || '';
      }
      if (p.firstName !== undefined) rec.firstName = String(p.firstName || '').slice(0, 60);
      if (p.lastName !== undefined) rec.lastName = String(p.lastName || '').slice(0, 80);
      if (p.telegram !== undefined) rec.telegram = String(p.telegram || '').slice(0, 60);
      if (p.birthDate !== undefined) rec.birthDate = /^\d{4}-\d{2}-\d{2}$/.test(p.birthDate || '') ? p.birthDate : '';
      if (p.avatarDataUrl !== undefined) {
        const av = String(p.avatarDataUrl || '');
        if (av && (!av.startsWith('data:image/') || av.length > 300000)) return send(res, 400, { ok: false, error: 'Фото слишком большое или неподдерживаемый формат.' });
        rec.avatarDataUrl = av;
      }
      const notifyIn = p.notify || p.notifySettings;
      if (notifyIn && typeof notifyIn === 'object') {
        const allowedChannels = ['push', 'email', 'telegram', 'inapp'];
        rec.notifySettings = {
          ...(rec.notifySettings || {}),
          inApp: notifyIn.inApp !== undefined ? !!notifyIn.inApp : true,
          email: notifyIn.email !== undefined ? !!notifyIn.email : true,
          push: notifyIn.push !== undefined ? !!notifyIn.push : true,
          telegram: notifyIn.telegram !== undefined ? !!notifyIn.telegram : true,
          remind24h: notifyIn.remind24h !== undefined ? !!notifyIn.remind24h : true,
          remind2h: notifyIn.remind2h !== undefined ? !!notifyIn.remind2h : true,
          marketing: !!notifyIn.marketing,
          channel: allowedChannels.includes(notifyIn.channel) ? notifyIn.channel : 'push',
        };
      }
      if (p.phone !== undefined && String(p.phone).trim()) {
        const np = String(p.phone).trim().slice(0, 40);
        if (phoneKey(np).length < 10) return send(res, 400, { ok: false, error: 'Укажите телефон полностью (10 цифр).' });
        const dup = findClientByIdentifier(state, np);
        if (dup && dup !== rec && !dup.deletedAt) return send(res, 409, { ok: false, error: 'Этот телефон уже привязан к другому аккаунту.' });
        if (phoneKey(np) !== phoneKey(rec.phone)) { rec.pendingPhone = np; rec.phoneVerifiedAt = null; }
      }
      syncClientCrm(state, rec);
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true, profile: clientProfile(rec) });
    }

    if (action === 'clientCabinet') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      const rec = found.rec;
      ensureClientRec(rec);
      const notifications = (state.notifications || []).filter((n) => emailKey(n.email) === emailKey(rec.email)).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 200);
      const sessions = (rec.sessions || []).map((s) => ({ id: s.id, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, label: s.label || 'Это устройство', current: !!(found.session && s.id === found.session.id) }));
      touchRevision(state);
      await saveState(state);
      return send(res, 200, {
        ok: true, profile: clientProfile(rec),
        bookings: clientBookingsFor(state, rec).map(publicBookingForClient),
        notifications, sessions, loginHistory: (rec.loginHistory || []).slice(0, 20),
        cancelReasons: CLIENT_CANCEL_REASONS, cancelMinHours: clientChangeLeadMs(state) / 3600000, oauth: oauthProviders(),
      });
    }

    if (action === 'clientMarkNotification') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      let changed = 0;
      (state.notifications || []).forEach((n) => {
        if (emailKey(n.email) !== emailKey(found.rec.email)) return;
        if (body.all || n.id === body.id) { if (!n.read) { n.read = true; changed++; } }
      });
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true, changed });
    }

    if (action === 'clientCancelBooking') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      const b = state.bookings.find((x) => x.id === body.id);
      if (!b) return send(res, 404, { ok: false, error: 'Запись не найдена.' });
      if (!bookingBelongsToClient(b, found.rec)) return send(res, 403, { ok: false, error: 'Эта запись принадлежит другому клиенту.' });
      const reasonKey = (body.reason && (body.reason.key || body.reason)) || body.reasonKey || '';
      const reasonDef = CLIENT_CANCEL_REASONS.find((r) => r.key === reasonKey);
      if (!reasonDef) return send(res, 400, { ok: false, error: 'Выберите причину отмены.' });
      const comment = String((body.reason && body.reason.comment) || body.comment || '').trim().slice(0, 500);
      if (reasonDef.key === 'other' && comment.length < 3) return send(res, 400, { ok: false, error: 'Для причины «Другая» напишите короткий комментарий.' });
      if (b.cancelRequestKey && body.idempotencyKey && b.cancelRequestKey === String(body.idempotencyKey).slice(0, 120)) {
        return send(res, 200, { ok: true, duplicate: true, booking: publicBookingForClient(b) });
      }
      const chk = clientChangeCheck(state, b);
      if (!chk.ok) return send(res, 409, { ok: false, error: chk.error, code: chk.code || 'not_cancellable' });
      await applyClientCancel(state, found.rec, b, reasonDef, comment, body.idempotencyKey || '');
      await saveState(state);
      return send(res, 200, { ok: true, booking: publicBookingForClient(b) });
    }

    if (action === 'clientRescheduleBooking') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      const b = state.bookings.find((x) => x.id === body.id);
      if (!b) return send(res, 404, { ok: false, error: 'Запись не найдена.' });
      if (!bookingBelongsToClient(b, found.rec)) return send(res, 403, { ok: false, error: 'Эта запись принадлежит другому клиенту.' });
      const startsAt = body.startsAt || body.newStartsAt || '';
      if (!startsAt || Number.isNaN(new Date(startsAt).getTime())) return send(res, 400, { ok: false, error: 'Некорректная дата и время.' });
      if (new Date(startsAt).getTime() < Date.now()) return send(res, 400, { ok: false, error: 'Новое время должно быть в будущем.' });
      const chk = clientChangeCheck(state, b);
      if (!chk.ok) return send(res, 409, { ok: false, error: chk.error, code: chk.code || 'not_reschedulable' });
      const candidate = { ...b, startsAt, durationMin: b.durationMin };
      if (bookingConflict(state, candidate)) return send(res, 409, { ok: false, error: 'Этот слот уже занят. Выберите другое время.' });
      await applyClientReschedule(state, found.rec, b, startsAt);
      await saveState(state);
      return send(res, 200, { ok: true, booking: publicBookingForClient(b) });
    }

    if (action === 'clientChangePassword') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      const rec = found.rec;
      const newPass = String(body.newPassword || '');
      if (newPass.length < PASSWORD_MIN) return send(res, 400, { ok: false, error: 'Новый пароль должен быть не короче ' + PASSWORD_MIN + ' символов.' });
      if (!rec.passHash || rec.passHash !== passHashOf(rec.salt, String(body.currentPassword || ''))) return send(res, 401, { ok: false, error: 'Текущий пароль введён неверно.' });
      rec.salt = randomBytes(16).toString('hex');
      rec.passHash = passHashOf(rec.salt, newPass);
      rec.resetCode = null;
      const currentId = found.session && found.session.id;
      rec.sessions = (rec.sessions || []).filter((s) => s.id === currentId);
      addNotification(state, rec, 'security', 'Пароль изменён', 'Пароль кабинета был изменён. Все остальные устройства выведены из аккаунта.', null, {});
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true, profile: clientProfile(rec) });
    }

    if (action === 'clientRevokeSession') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      found.rec.sessions = (found.rec.sessions || []).filter((s) => s.id !== body.sessionId);
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true, sessionsLeft: found.rec.sessions.length });
    }

    if (action === 'clientPasswordResetRequest') {
      const identifier = String(body.identifier || body.email || body.phone || '').trim();
      const state = ensureState(await loadState());
      const rec = identifier ? findClientByIdentifier(state, identifier) : null;
      let delivery = { delivered: false, error: 'не указан адрес' };
      let code = '';
      if (rec && !rec.deletedAt) {
        ensureClientRec(rec);
        code = makeAuthCode();
        rec.resetCode = { codeHash: authCodeHash('reset', rec.email, code), expiresAt: new Date(Date.now() + 15 * 60000).toISOString(), attempts: 0, requestedAt: new Date().toISOString() };
        delivery = await deliverAuthCode(rec.email, 'email', code, 'Код действует 15 минут для восстановления пароля.');
        if (delivery.delivered) rec.resetCode.deliveredAt = new Date().toISOString();
      }
      touchRevision(state);
      await saveState(state);
      const demo = process.env.CLIENT_AUTH_DEMO_CODES === '1';
      return send(res, 200, { ok: true, message: 'Если аккаунт с таким email или телефоном существует, код восстановления отправлен на email аккаунта.', delivery: authDeliveryInfo(delivery), ...(demo && code ? { demoCode: code, code } : {}) });
    }

    if (action === 'clientPasswordResetConfirm') {
      const identifier = String(body.identifier || body.email || body.phone || '').trim();
      const code = String(body.code || '').trim();
      const newPass = String(body.newPassword || '');
      if (newPass.length < PASSWORD_MIN) return send(res, 400, { ok: false, error: 'Новый пароль должен быть не короче ' + PASSWORD_MIN + ' символов.' });
      const state = ensureState(await loadState());
      const rec = identifier ? findClientByIdentifier(state, identifier) : null;
      if (!rec || rec.deletedAt || !rec.resetCode) return send(res, 400, { ok: false, error: 'Сначала запросите код восстановления.' });
      if (new Date(rec.resetCode.expiresAt).getTime() < Date.now()) { rec.resetCode = null; touchRevision(state); await saveState(state); return send(res, 400, { ok: false, error: 'Код истёк. Запросите новый.' }); }
      if (Number(rec.resetCode.attempts || 0) >= 5) return send(res, 429, { ok: false, error: 'Слишком много неверных попыток. Запросите новый код.' });
      if (rec.resetCode.codeHash !== authCodeHash('reset', rec.email, code)) {
        rec.resetCode.attempts = Number(rec.resetCode.attempts || 0) + 1;
        touchRevision(state); await saveState(state);
        return send(res, 400, { ok: false, error: 'Неверный код восстановления.' });
      }
      rec.salt = randomBytes(16).toString('hex');
      rec.passHash = passHashOf(rec.salt, newPass);
      rec.resetCode = null;
      rec.sessions = []; rec.sessionToken = '';
      ['email', 'phone'].forEach((kind) => { const g = loginGuardFor(state, kind === 'email' ? rec.email : rec.phone); g.fails = []; g.lockedUntil = 0; });
      addNotification(state, rec, 'security', 'Пароль восстановлен', 'Пароль кабинета был сброшен по коду из письма. Все устройства выведены из аккаунта.', null, {});
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true });
    }

    if (action === 'clientVerifyRequest') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      const rec = found.rec;
      const channel = body.channel === 'phone' ? 'phone' : 'email';
      const value = channel === 'email' ? rec.email : (rec.pendingPhone || rec.phone);
      if (!value) return send(res, 400, { ok: false, error: channel === 'email' ? 'В аккаунте нет email.' : 'Сначала укажите телефон в профиле.' });
      ensureClientRec(rec);
      const code = makeAuthCode();
      rec.verifyCodes[channel] = { codeHash: authCodeHash('verify:' + channel, rec.email, code), expiresAt: new Date(Date.now() + 15 * 60000).toISOString(), attempts: 0, value };
      const delivery = await deliverAuthCode(value, channel, code, channel === 'email' ? 'Код подтверждает email аккаунта. Действует 15 минут.' : 'Код подтверждает телефон. Действует 15 минут.');
      touchRevision(state);
      await saveState(state);
      const demo = process.env.CLIENT_AUTH_DEMO_CODES === '1';
      return send(res, 200, { ok: true, delivery: authDeliveryInfo(delivery), ...(demo ? { demoCode: code, code } : {}) });
    }

    if (action === 'clientVerifyConfirm') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      const rec = found.rec;
      const channel = body.channel === 'phone' ? 'phone' : 'email';
      const entry = rec.verifyCodes && rec.verifyCodes[channel];
      if (!entry) return send(res, 400, { ok: false, error: 'Сначала запросите код подтверждения.' });
      if (new Date(entry.expiresAt).getTime() < Date.now()) { delete rec.verifyCodes[channel]; touchRevision(state); await saveState(state); return send(res, 400, { ok: false, error: 'Код истёк. Запросите новый.' }); }
      if (Number(entry.attempts || 0) >= 5) return send(res, 429, { ok: false, error: 'Слишком много неверных попыток. Запросите новый код.' });
      if (entry.codeHash !== authCodeHash('verify:' + channel, rec.email, String(body.code || '').trim())) {
        entry.attempts = Number(entry.attempts || 0) + 1;
        touchRevision(state); await saveState(state);
        return send(res, 400, { ok: false, error: 'Неверный код подтверждения.' });
      }
      const nowIso = new Date().toISOString();
      if (channel === 'email') rec.emailVerifiedAt = nowIso;
      else { rec.phone = entry.value; rec.pendingPhone = ''; rec.phoneVerifiedAt = nowIso; syncClientCrm(state, rec); }
      delete rec.verifyCodes[channel];
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true, profile: clientProfile(rec) });
    }

    if (action === 'clientDeleteAccount') {
      const state = ensureState(await loadState());
      const found = clientSessionByToken(state, body.token);
      if (!found || found.rec.deletedAt) return send(res, 401, { ok: false, error: 'Сессия истекла. Войдите снова.' });
      const rec = found.rec;
      if (!rec.passHash || rec.passHash !== passHashOf(rec.salt, String(body.password || ''))) return send(res, 401, { ok: false, error: 'Пароль введён неверно. Удаление отменено.' });
      const recEmail = emailKey(rec.email), recPhone = phoneKey(rec.phone);
      const nowIso = new Date().toISOString();
      clientBookingsFor(state, rec).forEach((b) => {
        const wasEmail = b.clientEmail;
        if (ACTIVE_BOOKING_STATUSES.includes(b.status) && new Date(b.startsAt).getTime() > Date.now()) {
          b.status = 'cancelled'; b.cancelledAt = nowIso;
          b.cancelReason = { key: 'account_deleted', label: 'Аккаунт удалён клиентом', comment: '', by: 'client', byEmail: recEmail, at: nowIso };
          appendBookingHistory(b, { type: 'cancelled', actor: 'client', byEmail: recEmail, reason: b.cancelReason });
        }
        b.clientName = 'Удалённый клиент'; b.phone = ''; b.email = ''; b.telegram = ''; b.comment = ''; b.clientEmail = '';
        b.updatedAt = nowIso; b.rev = (Number(b.rev) || 0) + 1;
        void wasEmail;
      });
      state.notifications = (state.notifications || []).filter((n) => emailKey(n.email) !== recEmail);
      state.clients = (state.clients || []).filter((c) => !(recEmail && emailKey(c.email) === recEmail) && !(recPhone && phoneKey(c.phone) === recPhone));
      rec.deletedAt = nowIso; rec.name = 'Удалённый клиент'; rec.firstName = ''; rec.lastName = ''; rec.phone = ''; rec.pendingPhone = '';
      rec.telegram = ''; rec.birthDate = ''; rec.avatarDataUrl = ''; rec.salt = ''; rec.passHash = ''; rec.sessions = []; rec.sessionToken = '';
      rec.verifyCodes = {}; rec.resetCode = null; rec.oauth = {}; rec.emailVerifiedAt = null; rec.phoneVerifiedAt = null;
      touchRevision(state);
      await saveState(state);
      return send(res, 200, { ok: true });
    }

    if (action === 'oauthProviders') {
      return send(res, 200, { ok: true, providers: oauthProviders() });
    }
    if (action === 'oauthStart') {
      return send(res, 501, { ok: false, error: 'OAuth пока не подключён: не заданы ключи провайдера или endpoint не развёрнут. См. CABINET.md.', providers: oauthProviders() });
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
      const currentRaw = await loadState();
      const current = currentRaw ? ensureState(currentRaw) : null;
      const incoming = ensureState(body.state);
      const conflicts = [];
      const statusName = (s) => ({ new: 'Новая', confirmed: 'Подтверждена', arrived: 'Гость прибыл', in_progress: 'Идёт визит', done: 'Завершена', cancelled: 'Отменена', no_show: 'Не пришёл' }[s] || s);
      if (current) {
        // Клиентские аккаунты и уведомления не теряются от устаревшего снимка админки.
        const notifById = new Map();
        (current.notifications || []).forEach((n) => notifById.set(n.id, n));
        (incoming.notifications || []).forEach((n) => { if (!notifById.has(n.id)) notifById.set(n.id, n); });
        incoming.notifications = [...notifById.values()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 1000);
        Object.entries(current.clientAuth || {}).forEach(([email, rec]) => { incoming.clientAuth[email] = rec; });
        // Новой ручной записи админа нельзя встать поверх клиентской брони, созданной после загрузки админки.
        const currentIds = new Set((current.bookings || []).map((b) => b.id));
        for (const b of incoming.bookings || []) {
          if (!currentIds.has(b.id) && bookingConflict(current, b)) {
            return send(res, 409, { ok: false, error: 'Одна из ручных записей конфликтует со слотом, который уже заняли клиенты: ' + (b.code || b.serviceTitle || '') + '. Обновите данные и проверьте расписание.' });
          }
        }
        const incomingById = new Map((incoming.bookings || []).map((b) => [b.id, b]));
        const mergedBookings = [];
        const seen = new Set();
        for (const cur of current.bookings || []) {
          seen.add(cur.id);
          const inc = incomingById.get(cur.id);
          if (!inc) { mergedBookings.push(cur); continue; }
          const curRev = Number(cur.rev) || 0, incRev = Number(inc.rev) || 0;
          if (curRev > incRev) {
            mergedBookings.push(cur);
            if (cur.status !== inc.status || cur.startsAt !== inc.startsAt) conflicts.push(cur.code || cur.id);
            continue;
          }
          if (cur.status !== inc.status || cur.startsAt !== inc.startsAt) {
            if (inc.startsAt !== cur.startsAt && bookingConflict(current, { ...inc, id: inc.id })) {
              return send(res, 409, { ok: false, error: 'Перенос записи ' + (inc.code || '') + ' конфликтует с уже занятым слотом. Обновите данные.' });
            }
            const prev = { startsAt: cur.startsAt, status: cur.status };
            inc.rev = curRev + 1;
            inc.updatedAt = new Date().toISOString();
            appendBookingHistory(inc, { type: inc.startsAt !== prev.startsAt ? 'rescheduled' : 'status_changed', actor: 'admin', from: prev, to: { startsAt: inc.startsAt, status: inc.status } });
            const owner = findClientByIdentifier(incoming, inc.clientEmail) || findClientByIdentifier(incoming, inc.email) || findClientByIdentifier(incoming, inc.phone);
            if (owner) {
              if (inc.status === 'cancelled') addNotification(incoming, owner, 'booking_cancelled', 'Запись отменена студией', inc.serviceTitle + ' · ' + fmtWhen(inc.startsAt) + '. Слот освобождён.', inc.id, { by: 'admin' });
              else if (inc.startsAt !== prev.startsAt) addNotification(incoming, owner, 'booking_rescheduled', 'Запись перенесена студией', inc.serviceTitle + ': было ' + fmtWhen(prev.startsAt) + ', стало ' + fmtWhen(inc.startsAt) + '.', inc.id, { by: 'admin' });
              else addNotification(incoming, owner, 'booking_status', 'Статус записи: ' + statusName(inc.status), inc.serviceTitle + ' · ' + fmtWhen(inc.startsAt) + '.', inc.id, { status: inc.status });
            }
          }
          mergedBookings.push(inc);
        }
        for (const b of incoming.bookings || []) {
          if (seen.has(b.id)) continue;
          if (!b.rev) b.rev = 1;
          if (!Array.isArray(b.history) || !b.history.length) appendBookingHistory(b, { type: 'created', actor: 'admin', byEmail: b.clientEmail || emailKey(b.email) || '', to: { startsAt: b.startsAt, status: b.status } });
          const owner = findClientByIdentifier(incoming, b.clientEmail) || findClientByIdentifier(incoming, b.email) || findClientByIdentifier(incoming, b.phone);
          if (owner) addNotification(incoming, owner, 'booking_created', 'Новая запись', b.serviceTitle + ' · ' + fmtWhen(b.startsAt) + ' · код ' + (b.code || '') + '.', b.id, { by: 'admin' });
          mergedBookings.push(b);
        }
        incoming.bookings = mergedBookings;
      }
      incoming.revision = (Number(current && current.revision) || Number(incoming.revision) || 0) + 1;
      await saveState(incoming);
      return send(res, 200, { ok: true, revision: incoming.revision, conflicts });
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
