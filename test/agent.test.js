import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, FALLBACK } from '../src/agent/agent.js';
import { AdapterError } from '../src/adapters/index.js';
import { scriptedLlm, call, say, lastTool, silent } from './helpers.js';

function fakeAdapter() {
  const created = [];
  return {
    created,
    kind: 'fake',
    async getCatalog() {
      return {
        business: { name: 'Тест', timezone: 'Europe/Moscow', address: 'ул. Ленина, 1', phone: '+70000000000', schedule: null },
        services: [{ id: 1, name: 'Стрижка', price: 1000, priceFrom: false, duration: 60 }],
        staff: [{ id: 7, name: 'Анна', serviceIds: null }],
      };
    },
    async findDays() { return [{ date: '2026-12-09', count: 2 }, { date: '2026-12-10', count: 0 }]; },
    async findSlots() { return [{ time: '10:00', staffIds: [7] }, { time: '11:00', staffIds: [7] }]; },
    async createBooking(b) {
      if (b.time === '23:00') throw new AdapterError('Это время только что заняли. Пожалуйста, выберите другое.', 409);
      created.push(b);
      return { ref: 'tok1', date: b.date, time: b.time, service: 'Стрижка', staff: 'Анна', price: 1000, status: 'pending' };
    },
    async cancelBooking(ref) { return { ref, status: 'cancelled' }; },
    async rescheduleBooking(ref, { date, time }) { return { ref, date, time, status: 'pending' }; },
  };
}

const clock = () => new Date('2026-12-08T09:00:00Z');

test('полный сценарий: услуга → время → запись', async () => {
  const adapter = fakeAdapter();
  const llm = scriptedLlm([
    call('find_free_time', { service_id: 1 }),
    (m) => {
      const r = lastTool(m);
      assert.deepEqual(r.free[0].times, ['10:00 (Анна)', '11:00 (Анна)']);
      assert.equal(r.free.length, 1, 'дни без свободного времени пропускаются');
      return say('Есть 9 декабря в 10:00 и 11:00. Как вас зовут и какой телефон?');
    },
    call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', client_phone: '8 (900) 123-45-67', consent: true }),
    say('Записала вас на 9 декабря в 10:00.'),
  ]);
  const agent = new Agent({ adapter, llm, clock, log: silent });
  assert.match(await agent.reply('vk', '1', 'Хочу подстричься'), /10:00/);
  assert.match(await agent.reply('vk', '1', 'Ольга, 89001234567, да, согласна'), /Записала/);
  assert.deepEqual(adapter.created[0], {
    serviceId: 1, staffId: undefined, date: '2026-12-09', time: '10:00', name: 'Ольга', phone: '+79001234567', comment: undefined, source: 'vk',
  });
  const prompt = llm.seen[0].messages[0].content;
  assert.match(prompt, /2026-12-08 \(вторник\), 12:00/, 'дата и время в часовом поясе бизнеса');
  assert.match(prompt, /ул\. Ленина, 1/);
});

test('без согласия и с плохим телефоном запись не создаётся', async () => {
  const adapter = fakeAdapter();
  const results = [];
  const llm = scriptedLlm([
    call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', client_phone: '+79001234567', consent: false }),
    (m) => { results.push(lastTool(m)); return call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', client_phone: '12345', consent: true }); },
    (m) => { results.push(lastTool(m)); return say('Уточните, пожалуйста, телефон.'); },
  ]);
  const agent = new Agent({ adapter, llm, clock, log: silent });
  await agent.reply('max', '2', 'запишите');
  assert.match(results[0].error, /согласие/);
  assert.match(results[1].error, /Телефон/);
  assert.equal(adapter.created.length, 0);
});

test('ошибка системы записи уходит модели понятным текстом', async () => {
  const llm = scriptedLlm([
    call('create_booking', { service_id: 1, date: '2026-12-09', time: '23:00', client_name: 'Ольга', client_phone: '+79001234567', consent: true }),
    (m) => { assert.match(lastTool(m).error, /только что заняли/); return say('Это время заняли, есть 11:00.'); },
  ]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent });
  assert.match(await agent.reply('vk', '3', 'на 23:00'), /11:00/);
});

test('отменить можно только свою запись', async () => {
  const llm = scriptedLlm([
    call('cancel_booking', { booking_ref: 'chuzhaya' }),
    (m) => { assert.match(lastTool(m).error, /этом чате/); return say('Не нашла такую запись.'); },
    call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', client_phone: '+79001234567', consent: true }),
    say('Готово.'),
    call('cancel_booking', { booking_ref: 'tok1' }),
    (m) => { assert.equal(lastTool(m).booking.status, 'cancelled'); return say('Отменила.'); },
  ]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent });
  await agent.reply('vk', '4', 'отмените запись');
  await agent.reply('vk', '4', 'запишите');
  assert.equal(await agent.reply('vk', '4', 'отмените'), 'Отменила.');
});

test('сбой модели → вежливый ответ и вызов администратора', async () => {
  const handoffs = [];
  const llm = { async chat() { throw new Error('503'); } };
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent, onHandoff: (e) => handoffs.push(e) });
  assert.equal(await agent.reply('vk', '5', 'привет'), FALLBACK);
  assert.equal(handoffs.length, 1);
});

test('call_human передаёт разговор администратору', async () => {
  const handoffs = [];
  const llm = scriptedLlm([call('call_human', { reason: 'жалоба на мастера' }), say('Передала администратору.')]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent, onHandoff: (e) => handoffs.push(e) });
  await agent.reply('max', '6', 'Мне испортили стрижку!');
  assert.equal(handoffs[0].reason, 'жалоба на мастера');
  assert.equal(handoffs[0].source, 'max');
});
