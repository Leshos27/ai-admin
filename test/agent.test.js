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
      if (b.phone === '+79990000000') throw new AdapterError('Онлайн-запись для вас недоступна. Пожалуйста, позвоните нам: +70000000000', 403);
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
    call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', consent: true }),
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
    call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', consent: false }),
    (m) => { results.push(lastTool(m)); return call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', consent: true }); },
    (m) => { results.push(lastTool(m)); return say('Уточните, пожалуйста, телефон.'); },
  ]);
  const agent = new Agent({ adapter, llm, clock, log: silent });
  await agent.reply('max', '2', 'запишите, мой номер 12345');
  assert.match(results[0].error, /согласие/);
  assert.match(results[1].error, /Телефон/);
  assert.equal(adapter.created.length, 0);
});

test('ошибка системы записи уходит модели понятным текстом', async () => {
  const llm = scriptedLlm([
    call('create_booking', { service_id: 1, date: '2026-12-09', time: '23:00', client_name: 'Ольга', consent: true }),
    (m) => { assert.match(lastTool(m).error, /только что заняли/); return say('Это время заняли, есть 11:00.'); },
  ]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent });
  assert.match(await agent.reply('vk', '3', 'на 23:00, +79001234567'), /11:00/);
});

test('отменить можно только свою запись', async () => {
  const llm = scriptedLlm([
    call('cancel_booking', { booking_ref: 'chuzhaya' }),
    (m) => { assert.match(lastTool(m).error, /этом чате/); return say('Не нашла такую запись.'); },
    call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', consent: true }),
    say('Готово.'),
    call('cancel_booking', { booking_ref: 'tok1' }),
    (m) => { assert.equal(lastTool(m).booking.status, 'cancelled'); return say('Отменила.'); },
  ]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent });
  await agent.reply('vk', '4', 'отмените запись');
  await agent.reply('vk', '4', 'запишите, 89001234567');
  assert.equal(await agent.reply('vk', '4', 'отмените'), 'Отменила.');
});

test('сбой модели → вежливый ответ и вызов администратора', async () => {
  const handoffs = [];
  const llm = { async chat() { throw new Error('503'); } };
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent, onHandoff: (e) => handoffs.push(e) });
  assert.equal(await agent.reply('vk', '5', 'привет'), FALLBACK, 'без пометки о нейросети');
  assert.equal(handoffs.length, 1);
});

test('call_human передаёт разговор администратору', async () => {
  const handoffs = [];
  const llm = scriptedLlm([call('call_human', { reason: 'жалоба на мастера' }), say('Передала администратору.')]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent, onHandoff: (e) => handoffs.push(e) });
  await agent.reply('max', '6', 'Мне испортили стрижку!');
  assert.equal(handoffs[0].reason, 'жалоба на мастера');
  assert.equal(handoffs[0].source, 'max');
  assert.equal(handoffs[0].userId, 'max:6');
  assert.equal(handoffs[0].lastMessage, 'Мне испортили стрижку!');
});

test('чёрный список (403): модель получает do_not_retry и просьбу позвонить', async () => {
  const llm = scriptedLlm([
    call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Иван', consent: true }),
    (m) => {
      const r = lastTool(m);
      assert.equal(r.do_not_retry, true);
      assert.match(r.error, /позвоните/);
      return say('К сожалению, онлайн-запись недоступна, позвоните нам: +70000000000.');
    },
  ]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent });
  assert.match(await agent.reply('vk', '7', 'да, 8 999 000-00-00'), /позвоните/);
  assert.match(llm.seen[0].messages[0].content, /do_not_retry/);
});

test('администратор ответил сам → бот молчит, но помнит сообщения клиента', async () => {
  const llm = scriptedLlm([say('Здравствуйте!'), say('Снова я.')]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent });
  await agent.reply('vk', '8', 'привет');
  agent.pause('vk', '8', 60_000);
  assert.equal(agent.isPaused('vk', '8'), true);
  assert.equal(await agent.reply('vk', '8', 'спасибо, администратор'), null);
  assert.equal(llm.seen.length, 1, 'модель не вызывалась');
  agent.sessions.get('vk:8').pausedUntil = Date.now() - 1;
  assert.equal(await agent.reply('vk', '8', 'а запишите ещё'), 'Снова я.');
  const users = llm.seen[1].messages.filter((m) => m.role === 'user').map((m) => m.content);
  assert.deepEqual(users, ['привет', 'спасибо, администратор', 'а запишите ещё']);
});

test('диалоги и записи переживают перезапуск (файл)', async () => {
  const { createFileStore } = await import('../src/store.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'ai-admin-'));
  try {
    const path = join(dir, 'sessions.json');
    const store1 = createFileStore(path, { delayMs: 10_000, log: silent });
    const llm1 = scriptedLlm([
      call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', consent: true }),
      say('Записала.'),
    ]);
    await new Agent({ adapter: fakeAdapter(), llm: llm1, clock, log: silent, store: store1 }).reply('vk', '9', 'да, +7 900 123-45-67');
    store1.flush();

    const llm2 = scriptedLlm([call('cancel_booking', { booking_ref: 'tok1' }), (m) => { assert.equal(lastTool(m).ok, true); return say('Отменила.'); }]);
    const agent2 = new Agent({ adapter: fakeAdapter(), llm: llm2, clock, log: silent, store: createFileStore(path, { log: silent }) });
    assert.equal(await agent2.reply('vk', '9', 'отмените'), 'Отменила.');
    assert.match(llm2.seen[0].messages[0].content, /записать ли снова на Ольга с тем же номером/, 'бот помнит клиента');
    assert.doesNotMatch(JSON.stringify(llm2.seen), /900/, 'номер в модель не уходит');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('групповые занятия: бот называет их и даёт ссылку, но сам не записывает', async () => {
  const adapter = fakeAdapter();
  const base = adapter.getCatalog;
  adapter.getCatalog = async () => ({ ...(await base()), groupServices: [{ name: 'Йога', price: 600, priceFrom: false }] });
  const llm = scriptedLlm([say('Ок')]);
  const agent = new Agent({ adapter, llm, clock, log: silent });
  await agent.reply('vk', '10', 'есть йога?');
  assert.match(llm.seen[0].messages[0].content, /Групповые занятия \(Йога — 600 ₽\)/);
});

test('телефон клиента не уходит в модель, но попадает в запись', async () => {
  const adapter = fakeAdapter();
  const llm = scriptedLlm([
    (m) => {
      assert.match(m.at(-1).content, /Ольга, \[телефон клиента получен\], и в 10:00 за 1500 ₽/);
      return call('create_booking', { service_id: 1, date: '2026-12-09', time: '10:00', client_name: 'Ольга', consent: true });
    },
    say('Записала.'),
    (m) => { assert.match(m.at(-1).content, /\[номер телефона неполный или не российский\]/); return say('Напишите номер ещё раз.'); },
  ]);
  const agent = new Agent({ adapter, llm, clock, log: silent });
  await agent.reply('vk', '11', 'Ольга, +7 (900) 123-45-67, и в 10:00 за 1500 ₽');
  await agent.reply('vk', '11', 'а это номер мамы: +1 212 555 0100');
  assert.equal(adapter.created[0].phone, '+79001234567');
  assert.doesNotMatch(JSON.stringify(llm.seen), /123-45-67|79001234567/);
  assert.equal(agent.sessions.get('vk:11').client.phone, '+79001234567', 'номер для администратора остаётся у нас');
});

test('в первом ответе бот говорит, что он нейросеть, и даёт ссылку на политику', async () => {
  const llm = scriptedLlm([say('Здравствуйте!'), say('Конечно.')]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent, tenant: { privacyUrl: 'https://clicktak.ru/b/test/consent' } });
  const first = await agent.reply('vk', '12', 'привет');
  assert.match(first, /^Здравствуйте!\n\nЯ виртуальный помощник «Тест», отвечаю с помощью нейросети YandexGPT\. Как обрабатываются ваши данные: https:\/\/clicktak\.ru\/b\/test\/consent$/);
  assert.equal(await agent.reply('vk', '12', 'а ещё?'), 'Конечно.');
});

test('острое сообщение: без нейросети, номера помощи, срочно специалисту, текст не уходит в модель', async () => {
  const handoffs = [];
  const llm = scriptedLlm([say('Записала.')]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent, onHandoff: (e) => handoffs.push(e) });
  const answer = await agent.reply('vk', '20', 'Я больше не хочу жить, муж бьёт меня');
  assert.equal(llm.seen.length, 0, 'модель не вызывалась');
  assert.match(answer, /112/);
  assert.match(answer, /\+7 495 989-50-50/);
  assert.match(answer, /8-800-2000-122/);
  assert.match(answer, /увидит его, как только сможет/);
  assert.doesNotMatch(answer, /уже на связи|скоро свяжется|сейчас ответит/);
  assert.equal(handoffs[0].urgent, true);
  assert.equal(handoffs[0].lastMessage, 'Я больше не хочу жить, муж бьёт меня', 'специалист видит текст целиком');

  // Следующие сутки — короткий ответ без модели, каждое сообщение — специалисту
  const next = await agent.reply('vk', '20', 'спасибо, а запишите меня завтра');
  assert.match(next, /передал ваше сообщение/);
  assert.equal(llm.seen.length, 0);
  assert.equal(handoffs.length, 2);
  assert.doesNotMatch(JSON.stringify(agent.sessions.get('vk:20').history), /не хочу жить|бьёт/, 'в истории для модели только пометка');

  // Через сутки бот снова работает как обычно, без исходного текста
  agent.sessions.get('vk:20').crisisUntil = Date.now() - 1;
  assert.equal(await agent.reply('vk', '20', 'запишите на стрижку'), 'Записала.');
  assert.doesNotMatch(JSON.stringify(llm.seen), /не хочу жить|бьёт/);
});

test('острое сообщение, когда администратор уже в чате: бот молчит, но уведомление уходит', async () => {
  const handoffs = [];
  const agent = new Agent({ adapter: fakeAdapter(), llm: scriptedLlm([]), clock, log: silent, onHandoff: (e) => handoffs.push(e) });
  agent.pause('vk', '21', 60_000);
  assert.equal(await agent.reply('vk', '21', 'хочу умереть'), null);
  assert.equal(handoffs[0].urgent, true);
});

test('модель сама распознала острую ситуацию: call_human с urgent и дальше без модели', async () => {
  const handoffs = [];
  const llm = scriptedLlm([
    call('call_human', { reason: 'клиентке страшно возвращаться домой', urgent: true }),
    (m) => { assert.match(lastTool(m).note, /Не обещай/); return say('Мне очень жаль. Позвоните 112.'); },
  ]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent, onHandoff: (e) => handoffs.push(e) });
  await agent.reply('vk', '22', 'мне страшно идти домой');
  assert.equal(handoffs[0].urgent, true);
  assert.match(llm.seen[0].messages[0].content, /urgent=true/, 'инструкция для острых случаев есть у всех');
  assert.match(await agent.reply('vk', '22', 'что мне делать'), /112/);
  assert.equal(llm.seen.length, 2, 'после urgent модель больше не вызывается');
});

test('строгий режим: только запись, подробности о себе в модель не уходят, просьба не писать их', async () => {
  const llm = scriptedLlm([
    (m) => {
      assert.equal(m.at(-1).content, 'Хочу записаться на консультацию. [клиент рассказал о личной ситуации — подробности скрыты] Можно в пятницу?');
      assert.match(m[0].content, /Ты только записываешь на консультацию/);
      return say('Конечно, есть пятница 10:00.');
    },
  ]);
  const agent = new Agent({ adapter: fakeAdapter(), llm, clock, log: silent, tenant: { sensitive: true, privacyUrl: 'https://clicktak.ru/b/psy/consent' } });
  const answer = await agent.reply('vk', '23', 'Хочу записаться на консультацию. У меня депрессия после развода, панические атаки. Можно в пятницу?');
  assert.match(answer, /не пишите здесь подробности/);
  assert.doesNotMatch(JSON.stringify(llm.seen), /депресс|развод|паническ/);
});
