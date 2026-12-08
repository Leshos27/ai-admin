// Бот в сообщениях сообщества ВКонтакте через Bots Long Poll API.
// Сервер с публичным адресом не нужен. В настройках сообщества:
// «Работа с API» → ключ доступа (права: сообщения) → Long Poll API: включить, событие «Входящее сообщение».

const API = 'https://api.vk.com/method';
const V = '5.199';

export function startVk({ token, groupId, agent, log = console, fetch: f = fetch, signal }) {
  const call = async (method, params) => {
    const body = new URLSearchParams({ ...params, access_token: token, v: V });
    const res = await f(`${API}/${method}`, { method: 'POST', body, signal });
    const data = await res.json();
    if (data.error) throw new Error(`VK ${method}: ${data.error.error_msg}`);
    return data.response;
  };

  const send = (peerId, text) => call('messages.send', {
    peer_id: String(peerId), message: text, random_id: String(Math.floor(Math.random() * 2 ** 31)),
  });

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
          if (u.type !== 'message_new') continue;
          const m = u.object?.message;
          if (!m?.text || m.from_id <= 0 || m.out) continue;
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

  const queues = new Map();
  const handle = (m) => {
    const prev = queues.get(m.peer_id) || Promise.resolve();
    const next = prev.then(async () => {
      const answer = await agent.reply('vk', String(m.from_id), m.text);
      await send(m.peer_id, answer);
    });
    queues.set(m.peer_id, next.catch(() => {}));
    return next;
  };

  log.info?.(`VK: бот сообщества ${groupId} запущен`);
  return loop();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
