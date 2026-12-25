// Дух Красоты — Web Push (VAPID). Без настроенных ключей отправка честно
// помечается как skipped, а не имитируется.
import webPush from 'web-push';

export function pushConfigured() {
  return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

let configured = false;
function configure() {
  if (configured || !pushConfigured()) return;
  webPush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:studio@example.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  configured = true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Возвращает {status:'sent'|'failed'|'invalid'|'skipped', error?, attempts}
export async function sendPush(subscription, payload) {
  if (!subscription || !subscription.endpoint) return { status: 'skipped', error: 'нет подписки', attempts: 0 };
  if (!pushConfigured()) return { status: 'skipped', error: 'VAPID не настроен на сервере', attempts: 0 };
  configure();
  const body = JSON.stringify(payload);
  let attempts = 0;
  let lastErr = null;
  while (attempts < 2) {
    attempts++;
    try {
      await webPush.sendNotification(subscription, body, { TTL: 60 * 60 * 24, urgency: 'high' });
      return { status: 'sent', attempts };
    } catch (err) {
      lastErr = err;
      const code = err && err.statusCode;
      if (code === 404 || code === 410) return { status: 'invalid', error: 'подписка недействительна (' + code + ')', attempts };
      if (attempts === 1 && (code >= 500 || code === 429 || !code)) { await sleep(600); continue; }
      return { status: 'failed', error: (err && err.message) || String(code || 'ошибка отправки'), attempts };
    }
  }
  return { status: 'failed', error: (lastErr && lastErr.message) || 'ошибка отправки', attempts };
}

export function publicPushConfig() {
  return {
    configured: pushConfigured(),
    publicKey: process.env.VAPID_PUBLIC_KEY || '',
  };
}
