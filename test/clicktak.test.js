// Проверка на настоящем ClickTak. Запустите его (npm run seed && npm start в репозитории ClickTak)
// и задайте адрес:  CLICKTAK_URL=http://localhost:3000 npm test
// Без CLICKTAK_URL тест пропускается.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClickTakAdapter } from '../src/adapters/clicktak.js';
import { Agent } from '../src/agent/agent.js';
import { scriptedLlm, call, say, lastTool, silent } from './helpers.js';

const url = process.env.CLICKTAK_URL;

test('ClickTak: демо-салон «Локон» — каталог, свободное время, запись, перенос, отмена', { skip: !url && 'нет CLICKTAK_URL' }, async () => {
  const adapter = new ClickTakAdapter({ baseUrl: url, slug: 'lokon', integrationKey: process.env.CLICKTAK_KEY });
  const cat = await adapter.getCatalog();
  assert.equal(cat.business.name, 'Салон красоты «Локон»');
  const haircut = cat.services.find((s) => s.name === 'Мужская стрижка');
  assert.ok(haircut);

  let chosen;
  let booking;
  const llm = scriptedLlm([
    call('list_services', {}),
    (m) => {
      assert.ok(lastTool(m).services.some((s) => s.id === haircut.id));
      return call('find_free_time', { service_id: haircut.id });
    },
    (m) => {
      const day = lastTool(m).free.find((d) => d.times.length >= 2);
      chosen = { date: day.date, time: day.times[0].slice(0, 5) };
      return say(`Могу записать ${chosen.date} в ${chosen.time}.`);
    },
    () => call('create_booking', { service_id: haircut.id, ...chosen, client_name: 'Тест Бота', client_phone: '+7 900 000-00-01', consent: true }),
    (m) => {
      const r = lastTool(m);
      assert.equal(r.ok, true, JSON.stringify(r));
      booking = r.booking;
      return say('Записал.');
    },
    () => call('find_free_time', { service_id: haircut.id, date: chosen.date }),
    (m) => {
      const other = lastTool(m).free[0].times.map((t) => t.slice(0, 5)).find((t) => t !== chosen.time);
      return call('reschedule_booking', { booking_ref: booking.ref, date: chosen.date, time: other });
    },
    (m) => {
      assert.equal(lastTool(m).ok, true, JSON.stringify(lastTool(m)));
      return call('cancel_booking', { booking_ref: booking.ref });
    },
    (m) => {
      assert.equal(lastTool(m).booking.status, 'cancelled');
      return say('Отменил.');
    },
  ]);
  const agent = new Agent({ adapter, llm, log: process.env.DEBUG ? console : silent });
  await agent.reply('console', 't', 'Хочу мужскую стрижку');
  await agent.reply('console', 't', 'Да, Тест Бота, +79000000001, согласен');
  assert.equal(booking.service, 'Мужская стрижка');
  assert.equal(await agent.reply('console', 't', 'Перенесите, а потом отмените'), 'Отменил.');
});
