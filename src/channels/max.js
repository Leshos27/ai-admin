// Бот в мессенджере MAX через long polling (GET /updates). Сервер с публичным адресом не нужен.
// Токен — на платформе MAX для партнёров (business.max.ru) после верификации ИП/ООО/самозанятого.
// Поля событий сверены с открытыми клиентами MAX Bot API; проверить на живом боте при первом запуске.

export const MAX_API = 'https://platform-api.max.ru';
const API = MAX_API;

/** Отправка сообщения ботом MAX: в чат (chatId) или пользователю (userId) */
export function maxSender(token, { fetch: f = fetch, signal } = {}) {
  const headers = { authorization: token, 'content-type': 'application/json' };
  return async (chatId, userId, text) => {
    const q = chatId ? `chat_id=${chatId}` : `user_id=${userId}`;
    const res = await f(`${API}/messages?${q}`, { method: 'POST', headers, body: JSON.stringify({ text }), signal });
    if (!res.ok) throw new Error(`MAX send ${res.status}: ${(await res.text()).slice(0, 200)}`);
  };
}

export function startMax({ token, agent, greeting, log = console, fetch: f = fetch, signal }) {
  const headers = { authorization: token, 'content-type': 'application/json' };
  const send = maxSender(token, { fetch: f, signal });

  const queues = new Map();
  const handle = (chatId, userId, text) => {
    const key = chatId || userId;
    const prev = queues.get(key) || Promise.resolve();
    const next = prev.then(async () => {
      const answer = text === null ? greeting : await agent.reply('max', String(userId), text);
      if (answer) await send(chatId, userId, answer);
    });
    queues.set(key, next.catch(() => {}));
    return next;
  };

  const loop = async () => {
    let marker;
    while (!signal?.aborted) {
      try {
        const q = new URLSearchParams({ timeout: '30', types: 'message_created,bot_started' });
        if (marker) q.set('marker', String(marker));
        const res = await f(`${API}/updates?${q}`, { headers, signal });
        if (!res.ok) throw new Error(`updates ${res.status}`);
        const data = await res.json();
        if (data.marker) marker = data.marker;
        for (const u of data.updates || []) {
          if (u.update_type === 'bot_started') {
            handle(u.chat_id, u.user?.user_id, null).catch((e) => log.error?.(`MAX: ${e.message}`));
            continue;
          }
          if (u.update_type !== 'message_created') continue;
          const m = u.message;
          const text = m?.body?.text;
          if (!text || m.sender?.is_bot) continue;
          handle(m.recipient?.chat_id, m.sender?.user_id, text).catch((e) => log.error?.(`MAX: ${e.message}`));
        }
      } catch (e) {
        if (signal?.aborted) return;
        log.error?.(`MAX long poll: ${e.message}`);
        await sleep(3000);
      }
    }
  };

  log.info?.('MAX: бот запущен');
  return loop();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
