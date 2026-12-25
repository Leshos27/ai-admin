// Уведомление живому администратору салона, когда бот передаёт разговор (call_human) или ломается.
// Куда слать — в config/tenants.json, блок "handoff":
//   "vkUserIds": [123]   — ID страниц ВКонтакте администраторов. Сообщение придёт от сообщества салона,
//                          поэтому администратор должен один раз написать сообществу (или разрешить сообщения).
//   "maxChatId": 0       — чат MAX, куда добавлен бот салона (например, общий чат администраторов);
//   "maxUserIds": []     — или личные сообщения администраторам в MAX (они должны сначала нажать «Начать» у бота).
// Всё остальное пишется в лог. Данные клиента уходят только в VK и MAX (российские сервисы), не в Telegram.

import { vkApi, randomId } from './channels/vk.js';
import { maxSender } from './channels/max.js';

const COOLDOWN = 10 * 60_000; // одному клиенту — не чаще раза в 10 минут, чтобы не засыпать администратора

const SOURCE = { vk: 'ВКонтакте', max: 'MAX', console: 'консоль', phone: 'телефон' };

export function handoffText(e, { vkGroupId } = {}) {
  const [, id] = String(e.userId || '').split(':');
  const lines = [
    e.urgent ? `СРОЧНО. ${e.reason}` : `Нужен администратор: ${e.reason}`,
    `Клиент: ${[e.client?.name, e.client?.phone].filter(Boolean).join(', ') || 'имя и телефон ещё не называл'}`,
    `Канал: ${SOURCE[e.source] || e.source}`,
  ];
  if (e.lastMessage) lines.push(`Последнее сообщение: «${e.lastMessage.slice(0, e.urgent ? 1000 : 300)}»`);
  if (e.source === 'vk' && vkGroupId && id) lines.push(`Открыть диалог: https://vk.ru/gim${vkGroupId}?sel=${id}`);
  if (e.source === 'vk') lines.push('Как только вы ответите клиенту в диалоге сообщества, бот замолчит в этом чате на 2 часа.');
  return lines.join('\n');
}

/**
 * @returns {(e: object) => Promise<void>} обработчик onHandoff для Agent
 */
export function createNotifier(tenant, { log = console, fetch: f = fetch, now = () => Date.now() } = {}) {
  const h = tenant.handoff || {};
  const last = new Map();
  const vk = tenant.vk?.token ? vkApi(tenant.vk.token, { fetch: f }) : null;
  const max = tenant.max?.token ? maxSender(tenant.max.token, { fetch: f }) : null;

  return async (e) => {
    log.warn?.(`НУЖЕН АДМИНИСТРАТОР: ${e.reason} (${e.userId || e.source}, ${e.client?.name || ''} ${e.client?.phone || ''})`);
    const key = e.userId || e.source;
    // Срочное (острая ситуация) уходит всегда, без паузы в 10 минут
    if (!e.urgent && last.has(key) && now() - last.get(key) < COOLDOWN) return;
    last.set(key, now());

    const text = handoffText(e, { vkGroupId: tenant.vk?.groupId });
    const jobs = [];
    if (vk) for (const id of h.vkUserIds || []) {
      jobs.push(vk('messages.send', { peer_id: String(id), message: text, random_id: randomId() })
        .catch((err) => log.error?.(`Уведомление в VK администратору ${id}: ${err.message}`)));
    }
    if (max && h.maxChatId) {
      jobs.push(max(h.maxChatId, null, text).catch((err) => log.error?.(`Уведомление в чат MAX: ${err.message}`)));
    }
    if (max) for (const id of h.maxUserIds || []) {
      jobs.push(max(null, id, text).catch((err) => log.error?.(`Уведомление в MAX администратору ${id}: ${err.message}`)));
    }
    await Promise.all(jobs);
  };
}
