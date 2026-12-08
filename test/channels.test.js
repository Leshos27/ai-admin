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
