// Бот в сообщениях сообщества ВКонтакте через Bots Long Poll API.
// Сервер с публичным адресом не нужен. В настройках сообщества:
// «Работа с API» → ключ доступа (права: сообщения сообщества, управление сообществом) →
// Long Poll API: включить, версия 5.199, события «Входящее сообщение» и «Исходящее сообщение».
// Подробно — docs/SETUP.md.

// VK переехал на домен vk.ru (документация dev.vk.ru); старый api.vk.com можно вернуть через VK_API_URL
const API = process.env.VK_API_URL || 'https://api.vk.ru/method';
export const VK_VERSION = '5.199';
const TEXT_ONLY = 'Пока я понимаю только текст. Напишите, пожалуйста, словами, чем помочь.';

/** Вызов метода VK API от имени сообщества */
export function vkApi(token, { fetch: f = fetch, signal } = {}) {
  return async (method, params = {}) => {
    const body = new URLSearchParams({ ...params, access_token: token, v: VK_VERSION });
    const res = await f(`${API}/${method}`, { method: 'POST', body, signal });
    const data = await res.json();
    if (data.error) throw Object.assign(new Error(`VK ${method}: ${data.error.error_msg}`), { code: data.error.error_code });
    return data.response;
  };
}

export const randomId = () => String(Math.floor(Math.random() * 2 ** 31));

export function startVk({ token, groupId, agent, log = console, fetch: f = fetch, signal }) {
  const call = vkApi(token, { fetch: f, signal });
  // Что отправил сам бот: по этому отличаем свои сообщения от ответов живого администратора
  const ours = new Set();

  const send = async (peerId, text) => {
    const rid = randomId();
    ours.add(rid);
    const id = await call('messages.send', { peer_id: String(peerId), message: text, random_id: rid });
    ours.add(String(id));
    if (ours.size > 5000) ours.clear();
  };

  const typing = (peerId) => call('messages.setActivity', { peer_id: String(peerId), type: 'typing', group_id: String(groupId) }).catch(() => {});

  const loop = async () => {
    let server;
    while (!signal?.aborted) {
      try {
        server ||= await call('groups.getLongPollServer', { group_id: String(groupId) });
        const url = `${server.server}?act=a_check&key=${server.key}&ts=${server.ts}&wait=25`;
        const data = await (await f(url, { signal })).json();
        if (data.failed === 1) { server.ts = data.ts; continue; }
        if (data.failed) { server = null; continue; }
        server.ts = data.ts;
        for (const u of data.updates || []) {
          if (u.type === 'message_reply') { onReply(u.object); continue; }
          if (u.type !== 'message_new') continue;
          const m = u.object?.message;
          if (!m || m.from_id <= 0 || m.out) continue;
          // Отвечаем каждому клиенту по очереди, но разных клиентов — параллельно
          handle(m).catch((e) => log.error?.(`VK: ${e.message}`));
        }
      } catch (e) {
        if (signal?.aborted) return;
        log.error?.(`VK long poll: ${e.message}`);
        server = null;
        await sleep(3000);
      }
    }
  };

  // Исходящее сообщение, которое отправил не бот, — значит, в диалог вошёл администратор сообщества.
  // Бот замолкает в этом чате (по умолчанию на 2 часа), чтобы не перебивать человека.
  const onReply = (m) => {
    if (!m || m.peer_id <= 0) return;
    if (ours.has(String(m.random_id)) || ours.has(String(m.id))) return;
    if (agent.isPaused?.('vk', String(m.peer_id))) return;
    agent.pause?.('vk', String(m.peer_id));
    log.info?.(`VK: администратор ответил клиенту ${m.peer_id}, бот молчит в этом чате`);
  };

  const queues = new Map();
  const handle = (m) => {
    const prev = queues.get(m.peer_id) || Promise.resolve();
    const next = prev.then(async () => {
      const text = m.text?.trim();
      if (!text) {
        if (!agent.isPaused?.('vk', String(m.from_id))) await send(m.peer_id, TEXT_ONLY);
        return;
      }
      typing(m.peer_id);
      const keepTyping = setInterval(() => typing(m.peer_id), 5000);
      let answer;
      try {
        answer = await agent.reply('vk', String(m.from_id), text);
      } finally {
        clearInterval(keepTyping);
      }
      if (answer) await send(m.peer_id, answer);
    });
    const tail = next.catch(() => {});
    queues.set(m.peer_id, tail);
    tail.then(() => { if (queues.get(m.peer_id) === tail) queues.delete(m.peer_id); });
    return next;
  };

  log.info?.(`VK: бот сообщества ${groupId} запущен`);
  return loop();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
