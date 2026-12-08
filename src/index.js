// Запуск: для каждого бизнеса из config/tenants.json поднимает бота в VK и/или MAX.

import { loadDotEnv, loadTenants } from './config.js';
import { createAdapter } from './adapters/index.js';
import { createLlm } from './llm/openai-compatible.js';
import { Agent } from './agent/agent.js';
import { startVk } from './channels/vk.js';
import { startMax } from './channels/max.js';

loadDotEnv();
const llm = createLlm();
const tenants = loadTenants();
const runs = [];

for (const t of tenants) {
  const log = prefixed(t.id);
  const adapter = createAdapter(t.booking);
  const onHandoff = (e) => log.warn(`НУЖЕН АДМИНИСТРАТОР: ${e.reason} (${e.source}, ${e.client?.name || ''} ${e.client?.phone || ''})`);
  const agent = new Agent({ adapter, llm, tenant: t, onHandoff, log });
  await agent.catalog().then((c) => log.info(`система записи: ${adapter.kind}, «${c.business.name}», услуг: ${c.services.length}`));
  if (t.vk?.token) runs.push(startVk({ token: t.vk.token, groupId: t.vk.groupId, agent, log }));
  if (t.max?.token) runs.push(startMax({ token: t.max.token, agent, greeting: t.max.greeting, log }));
}

if (!runs.length) console.warn('Ни один канал не настроен: укажите vk.token или max.token в config/tenants.json');
await Promise.all(runs);

function prefixed(id) {
  const p = `[${id}]`;
  return { info: (m) => console.log(p, m), warn: (m) => console.warn(p, m), error: (m) => console.error(p, m) };
}
