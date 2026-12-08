// Чат с ботом в терминале — для проверки без VK и MAX.
//   npm run chat                 — первый бизнес из config/tenants.json
//   npm run chat -- lokon        — бизнес по id
// Если config/tenants.json нет — демо-салон «Локон» на локальном ClickTak (http://localhost:3000).

import { createInterface } from 'node:readline/promises';
import { existsSync } from 'node:fs';
import { loadDotEnv, loadTenants } from '../config.js';
import { createAdapter } from '../adapters/index.js';
import { createLlm } from '../llm/openai-compatible.js';
import { Agent } from '../agent/agent.js';

loadDotEnv();
const id = process.argv[2];
const tenants = existsSync(new URL('../../config/tenants.json', import.meta.url))
  ? loadTenants()
  : [{ id: 'lokon', booking: { type: 'clicktak', baseUrl: process.env.CLICKTAK_URL || 'http://localhost:3000', slug: 'lokon' } }];
const tenant = id ? tenants.find((t) => t.id === id) : tenants[0];
if (!tenant) throw new Error(`Нет бизнеса ${id}`);

const quiet = { info() {}, warn: console.warn, error: console.error };
const agent = new Agent({
  adapter: createAdapter(tenant.booking), llm: createLlm(), tenant,
  onHandoff: (e) => console.log(`\n[администратору: ${e.reason}]`), log: process.env.DEBUG ? console : quiet,
});
const c = await agent.catalog();
console.log(`Чат с ИИ-администратором «${c.business.name}». Пустая строка — выход.\n`);

const rl = createInterface({ input: process.stdin, output: process.stdout });
for (;;) {
  const text = (await rl.question('Вы: ')).trim();
  if (!text) break;
  console.log(`Бот: ${await agent.reply('console', 'local', text)}\n`);
}
rl.close();
