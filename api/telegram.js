// Дух Красоты — Telegram-бот студии: привязка аккаунта кодом с сайта.
// Настройка: создать бота в @BotFather, задать
//   TELEGRAM_STUDIO_BOT_TOKEN (токен бота)
//   TELEGRAM_WEBHOOK_SECRET   (необязательно, заголовок секрет-токена)
// и зарегистрировать webhook: POST https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://ВАШ-ДОМЕН/api/telegram
// Клиент на сайте получает 6-значный код и отправляет его боту (/start КОД или просто код).
// После подтверждения chat_id сюда приходят уведомления о записях.
import { hasDb, loadState, saveState } from '../lib/store.js';

export const config = { api: { bodyParser: false } };

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}
async function reply(chatId, text) {
  const token = process.env.TELEGRAM_STUDIO_BOT_TOKEN;
  if (!token || chatId == null) return;
  try {
    await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: String(chatId), text, disable_web_page_preview: true }),
    });
  } catch { /* ответ пользователю не должен ронять webhook */ }
}
const normTg = (v) => String(v || '').trim().replace(/^@/, '').toLowerCase();

async function confirmByCode(code, from) {
  if (!hasDb()) return { ok: false, reason: 'no-db' };
  const state = await loadState();
  if (!state) return { ok: false, reason: 'empty' };
  const bindings = state.telegramBindings && typeof state.telegramBindings === 'object' ? state.telegramBindings : {};
  const entry = Object.entries(bindings).find(([, b]) => String(b.code) === String(code));
  if (!entry) return { ok: false, reason: 'not-found' };
  const [username, bind] = entry;
  if (bind.status === 'bound') {
    return String(bind.chatId) === String(from.id)
      ? { ok: true, username, already: true }
      : { ok: false, reason: 'used' };
  }
  bind.status = 'bound';
  bind.chatId = String(from.id);
  bind.tgUsername = from.username || username;
  bind.boundAt = new Date().toISOString();
  state.telegramBindings = bindings;
  await saveState(state);
  return { ok: true, username };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 200, { ok: true, hint: 'Дух Красоты Telegram webhook. POST updates here.' });
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (secret && req.headers['x-telegram-bot-api-secret-token'] !== secret) {
    return send(res, 401, { ok: false, error: 'bad secret_token' });
  }
  let update;
  try { update = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 200, { ok: true }); }
  const msg = update.message || update.edited_message;
  if (!msg || !msg.text) return send(res, 200, { ok: true });
  const chatId = msg.chat && msg.chat.id;
  const from = msg.from || {};
  const text = String(msg.text).trim();
  const parts = text.split(/\s+/);
  const codeCandidate = parts[0].toLowerCase() === '/start' ? (parts[1] || '') : (/^\d{6}$/.test(text) ? text : '');

  if (codeCandidate) {
    let result = { ok: false, reason: 'error' };
    try { result = await confirmByCode(codeCandidate, from); } catch { result = { ok: false, reason: 'error' }; }
    if (result.ok && !result.already) {
      await reply(chatId, '✅ Telegram привязан к уведомлениям студии «Дух Красоты». Сюда будут приходить подтверждения записей, переносы, отмены и напоминания. На сайте код можно получить кнопкой «Привязать Telegram».');
    } else if (result.ok && result.already) {
      await reply(chatId, 'Этот Telegram уже привязан к уведомлениям студии «Дух Красоты». Всё работает — записи и напоминания придут сюда.');
    } else if (result.reason === 'not-found' || result.reason === 'used') {
      await reply(chatId, 'Код не найден или уже использован. Откройте «Привязать Telegram» на сайте студии, получите новый код и отправьте его сюда.');
    } else {
      await reply(chatId, 'Не получилось проверить код: сервер студии временно недоступен. Попробуйте ещё раз через минуту.');
    }
    return send(res, 200, { ok: true });
  }

  if (text.toLowerCase().startsWith('/start')) {
    await reply(chatId, 'Здравствуйте! Это бот студии «Дух Красоты» (метро Большевиков, Пятилеток 17/2).\n\nЧтобы получать подтверждения и напоминания о записях в Telegram, откройте привязку на сайте студии и отправьте сюда код из 6 цифр.');
  } else {
    await reply(chatId, 'Отправьте, пожалуйста, код привязки с сайта студии — 6 цифр. Получить код можно кнопкой «Привязать Telegram» на сайте.');
  }
  return send(res, 200, { ok: true });
}
