import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMax } from '../src/channels/max.js';
import { startVk } from '../src/channels/vk.js';
import { silent } from './helpers.js';

const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
const echoAgent = { reply: async (src, user, text) => `${src}:${user}:${text}` };

test('MAX: читает message_created, отвечает в тот же чат, приветствует при bot_started', async () => {
  const ac = new AbortController();
  const sent = [];
  let polls = 0;
  const f = async (url, opts = {}) => {
    assert.equal(opts.headers.authorization, 'TOKEN');
    if (url.includes('/updates')) {
      if (polls++ > 0) { ac.abort(); throw new Error('aborted'); }
      return json({ marker: 5, updates: [
        { update_type: 'bot_started', chat_id: 10, user: { user_id: 99 } },
        { update_type: 'message_created', message: { sender: { user_id: 99 }, recipient: { chat_id: 10 }, body: { text: 'привет' } } },
        { update_type: 'message_created', message: { sender: { user_id: 1, is_bot: true }, recipient: { chat_id: 10 }, body: { text: 'я бот' } } },
      ] });
    }
    sent.push({ url, body: JSON.parse(opts.body) });
    return json({});
  };
  await startMax({ token: 'TOKEN', agent: echoAgent, greeting: 'Здравствуйте!', log: silent, fetch: f, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sent.map((s) => [s.url.split('?')[1], s.body.text]), [
    ['chat_id=10', 'Здравствуйте!'],
    ['chat_id=10', 'max:99:привет'],
  ]);
});

test('VK: long poll message_new → messages.send', async () => {
  const ac = new AbortController();
  const sent = [];
  let polls = 0;
  const f = async (url, opts = {}) => {
    if (url.endsWith('groups.getLongPollServer')) return json({ response: { server: 'https://lp.vk.test', key: 'k', ts: '1' } });
    if (url.startsWith('https://lp.vk.test')) {
      if (polls++ > 0) { ac.abort(); throw new Error('aborted'); }
      return json({ ts: '2', updates: [{ type: 'message_new', object: { message: { from_id: 42, peer_id: 42, text: 'запись' } } }] });
    }
    if (url.endsWith('messages.send')) { sent.push(Object.fromEntries(opts.body)); return json({ response: 1 }); }
    throw new Error(url);
  };
  await startVk({ token: 'T', groupId: 1, agent: echoAgent, log: silent, fetch: f, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].peer_id, '42');
  assert.equal(sent[0].message, 'vk:42:запись');
});

test('VK: ответ администратора в диалоге ставит бота на паузу, свои сообщения — нет; голосовое — просьба написать текстом', async () => {
  const ac = new AbortController();
  const sent = [];
  const paused = [];
  let polls = 0;
  const agent = { ...echoAgent, pause: (src, id) => paused.push(`${src}:${id}`), isPaused: () => false };
  const f = async (url, opts = {}) => {
    if (url.endsWith('groups.getLongPollServer')) return json({ response: { server: 'https://lp.vk.test', key: 'k', ts: '1' } });
    if (url.endsWith('messages.setActivity')) return json({ response: 1 });
    if (url.endsWith('messages.send')) { const b = Object.fromEntries(opts.body); sent.push(b); return json({ response: 500 + sent.length }); }
    if (url.startsWith('https://lp.vk.test')) {
      polls++;
      if (polls === 1) return json({ ts: '2', updates: [{ type: 'message_new', object: { message: { from_id: 42, peer_id: 42, text: '', attachments: [{ type: 'audio_message' }] } } }] });
      if (polls === 2) {
        await new Promise((r) => setTimeout(r, 10));
        return json({ ts: '3', updates: [
          { type: 'message_reply', object: { id: 501, peer_id: 42, from_id: -1, random_id: Number(sent[0].random_id) } },
          { type: 'message_reply', object: { id: 777, peer_id: 43, from_id: -1, admin_author_id: 5, random_id: 0 } },
        ] });
      }
      ac.abort(); throw new Error('aborted');
    }
    throw new Error(url);
  };
  await startVk({ token: 'T', groupId: 1, agent, log: silent, fetch: f, signal: ac.signal });
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /только текст/);
  assert.deepEqual(paused, ['vk:43'], 'пауза только там, где писал человек');
});

test('уведомление администратору: VK и чат MAX, со ссылкой на диалог, не чаще раза в 10 минут', async () => {
  const { createNotifier } = await import('../src/notify.js');
  const calls = [];
  let t = 0;
  const f = async (url, opts) => { calls.push({ url, body: opts.body }); return json(url.includes('vk.ru') ? { response: 1 } : {}); };
  const notify = createNotifier({
    vk: { token: 'V', groupId: 77 }, max: { token: 'M' }, handoff: { vkUserIds: [111], maxChatId: -900 },
  }, { log: silent, fetch: f, now: () => t });
  const e = { reason: 'жалоба', source: 'vk', userId: 'vk:42', client: { name: 'Ольга', phone: '+79001234567' }, lastMessage: 'Позовите человека' };
  await notify(e);
  assert.equal(calls.length, 2);
  const vk = Object.fromEntries(calls.find((c) => c.url.includes('vk.ru')).body);
  assert.equal(vk.peer_id, '111');
  assert.match(vk.message, /Нужен администратор: жалоба/);
  assert.match(vk.message, /Ольга, \+79001234567/);
  assert.match(vk.message, /https:\/\/vk\.ru\/gim77\?sel=42/);
  assert.match(calls.find((c) => c.url.includes('max.ru')).url, /chat_id=-900/);

  await notify(e);
  assert.equal(calls.length, 2, 'повтор в течение 10 минут не шлём');
  t = 11 * 60_000;
  await notify(e);
  assert.equal(calls.length, 4);
});

test('npm run check: проверяет модель, систему записи, VK и подсказывает, что не так', async () => {
  const { runChecks } = await import('../src/check.js');
  const lines = [];
  const llmFactory = () => ({
    model: 'gpt://b1g/yandexgpt-5.1',
    async chat(_, tools) { return tools ? { content: '', tool_calls: [{ function: { name: 'list_services' } }] } : { content: 'Работает' }; },
  });
  const f = async (url) => {
    if (url.includes('/api/public/businesses/lokon')) return json({ business: { name: 'Локон' }, services: [{ id: 1, name: 'Стрижка', price: 1 }], staff: [] });
    if (url.endsWith('groups.getById')) return json({ response: { groups: [{ name: 'Салон Локон' }] } });
    if (url.endsWith('groups.getLongPollSettings')) return json({ response: { is_enabled: true, api_version: '5.199', events: { message_new: 1, message_reply: 0 } } });
    throw new Error(url);
  };
  const failed = await runChecks({
    tenants: [{ id: 'lokon', booking: { type: 'clicktak', baseUrl: 'http://ct', slug: 'lokon', integrationKey: 'k' }, vk: { token: 'T', groupId: 1 } }],
    llmFactory, fetch: f, out: (l) => lines.push(l),
  });
  const text = lines.join('\n');
  assert.equal(failed, 0, text);
  assert.match(text, /вызывает инструменты: list_services/);
  assert.match(text, /«Локон», услуг 1/);
  assert.match(text, /сообщество «Салон Локон»/);
  assert.match(text, /Исходящее сообщение/);
  assert.match(text, /некому сообщать/);
});

test('срочное уведомление уходит всегда, без паузы в 10 минут, с пометкой СРОЧНО', async () => {
  const { createNotifier } = await import('../src/notify.js');
  const sent = [];
  const f = async (url, opts) => { sent.push(Object.fromEntries(opts.body)); return json({ response: 1 }); };
  const notify = createNotifier({ vk: { token: 'V', groupId: 77 }, handoff: { vkUserIds: [111] } }, { log: silent, fetch: f, now: () => 0 });
  const e = { urgent: true, reason: 'клиент пишет о тяжёлой ситуации', source: 'vk', userId: 'vk:42', client: {}, lastMessage: 'не хочу жить' };
  await notify(e);
  await notify(e);
  assert.equal(sent.length, 2);
  assert.match(sent[0].message, /^СРОЧНО\. клиент пишет о тяжёлой ситуации/);
  assert.match(sent[0].message, /не хочу жить/);
});
