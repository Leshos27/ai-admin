// Запуск: для каждого бизнеса из config/tenants.json поднимает бота в VK и/или MAX.

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, loadTenants } from './config.js';
import { createAdapter } from './adapters/index.js';
import { createLlm } from './llm/openai-compatible.js';
import { Agent } from './agent/agent.js';
import { startVk } from './channels/vk.js';
import { startMax } from './channels/max.js';
import { createNotifier } from './notify.js';
import { createFileStore } from './store.js';

loadDotEnv();
const llm = createLlm();
const tenants = loadTenants();
const dataDir = process.env.DATA_DIR || fileURLToPath(new URL('../data', import.meta.url));
const runs = [];
const stores = [];
console.log(`Модель: ${llm.model}`);

for (const t of tenants) {
  const log = prefixed(t.id);
  const adapter = createAdapter(t.booking);
  const onHandoff = createNotifier(t, { log });
  const store = createFileStore(join(dataDir, `sessions-${t.id}.json`), { log });
  stores.push(store);
  const agent = new Agent({ adapter, llm, tenant: t, onHandoff, log, store });
  await agent.catalog()
    .then((c) => log.info(`система записи: ${adapter.kind}, «${c.business.name}», услуг: ${c.services.length}`))
    .catch((e) => log.error(`система записи ${adapter.kind} недоступна: ${e.message}. Бот запустится и попробует снова при первом сообщении`));
  if (t.vk?.token) runs.push(startVk({ token: t.vk.token, groupId: t.vk.groupId, agent, log }));
  if (t.max?.token) runs.push(startMax({ token: t.max.token, agent, greeting: t.max.greeting, log }));
}

// Перед остановкой сохраняем диалоги, чтобы клиент мог отменить или перенести запись после перезапуска
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { stores.forEach((s) => s.flush()); process.exit(0); });

if (!runs.length) console.warn('Ни один канал не настроен: укажите vk.token или max.token в config/tenants.json');
await Promise.all(runs);

function prefixed(id) {
  const p = `[${id}]`;
  return { info: (m) => console.log(p, m), warn: (m) => console.warn(p, m), error: (m) => console.error(p, m) };
}
