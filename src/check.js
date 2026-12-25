// Проверка настроек одной командой, без отправки сообщений клиентам:
//   npm run check             — все бизнесы из config/tenants.json
//   npm run check -- lokon    — один бизнес
// Проверяет ключ YandexGPT и вызов инструментов, систему записи, токены VK и MAX, куда придёт «нужен администратор».

import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadDotEnv, loadTenants } from './config.js';
import { createAdapter } from './adapters/index.js';
import { createLlm } from './llm/openai-compatible.js';
import { TOOL_DEFS } from './agent/tools.js';
import { vkApi } from './channels/vk.js';
import { MAX_API } from './channels/max.js';

export async function runChecks({ tenants, llmFactory = createLlm, fetch: f = fetch, out = console.log }) {
  let failed = 0;
  const ok = (m) => out(`  ✅ ${m}`);
  const warn = (m) => out(`  ⚠️  ${m}`);
  const bad = (m) => { failed++; out(`  ❌ ${m}`); };

  out('YandexGPT (Yandex AI Studio)');
  try {
    const llm = llmFactory({ fetch: f });
    ok(`модель ${llm.model}`);
    if (process.env.LLM_DATA_LOGGING === 'true') bad('LLM_DATA_LOGGING=true: Яндекс сохраняет переписку. С настоящими клиентами так нельзя — это противоречит согласию на обработку данных. Уберите строку из .env');
    const plain = await llm.chat([{ role: 'user', content: 'Ответь одним словом: работает?' }]);
    if (plain.content) ok(`отвечает: «${String(plain.content).trim().slice(0, 60)}»`);
    else bad('модель вернула пустой ответ');
    const withTools = await llm.chat([
      { role: 'system', content: 'Ты администратор салона красоты. Услуги и цены бери только из инструментов.' },
      { role: 'user', content: 'Сколько стоит стрижка?' },
    ], TOOL_DEFS);
    const names = (withTools.tool_calls || []).map((c) => c.function.name);
    if (names.length) ok(`вызывает инструменты: ${names.join(', ')}`);
    else warn(`модель не вызвала инструмент, а ответила текстом: «${String(withTools.content).slice(0, 80)}». Попробуйте другую модель в LLM_MODEL (например, aliceai-llm)`);
  } catch (e) {
    bad(e.message);
  }

  for (const t of tenants) {
    out(`\nБизнес «${t.id}»`);
    try {
      const c = await createAdapter({ ...t.booking, fetch: f }).getCatalog();
      ok(`${t.booking.type}: «${c.business.name}», услуг ${c.services.length}, мастеров ${c.staff.length}`);
      if (!c.services.length) warn('в системе записи нет услуг — боту нечего предложить');
    } catch (e) {
      bad(`система записи ${t.booking?.type}: ${e.message}${e.status === 401 ? ' (ключ интеграции неверный или отозван)' : ''}`);
    }
    if (!t.privacyUrl) warn('нет privacyUrl: клиенту не на что сослаться о согласии. Для ClickTak — https://clicktak.ru/b/<slug>/consent');
    if (t.booking?.type === 'clicktak' && !t.booking.integrationKey) {
      warn('нет ключа интеграции ClickTak: без него запись ограничена 10 запросами в минуту с одного IP');
    }

    if (t.vk?.token) {
      const vk = vkApi(t.vk.token, { fetch: f });
      try {
        const g = await vk('groups.getById', { group_id: String(t.vk.groupId) });
        const group = g.groups?.[0] || g[0];
        ok(`VK: сообщество «${group?.name}» (${t.vk.groupId})`);
        try {
          const lp = await vk('groups.getLongPollSettings', { group_id: String(t.vk.groupId) });
          if (!lp.is_enabled) bad('VK: Long Poll API выключен («Работа с API» → Long Poll API → Включён)');
          else ok(`VK: Long Poll включён, версия API ${lp.api_version}`);
          if (!lp.events?.message_new) bad('VK: не отмечено событие «Входящее сообщение» (Long Poll API → Типы событий)');
          if (!lp.events?.message_reply) warn('VK: не отмечено «Исходящее сообщение» — бот не узнает, что администратор ответил сам, и будет перебивать');
        } catch (e) {
          warn(`VK: не удалось прочитать настройки Long Poll (${e.message}). Дайте ключу право «Управление сообществом» или проверьте вручную`);
        }
      } catch (e) {
        bad(`VK: ${e.message}${e.code === 5 ? ' (неверный ключ доступа сообщества)' : ''}`);
      }
    } else {
      warn('VK не подключён (нет vk.token)');
    }

    if (t.max?.token) {
      try {
        const res = await f(`${MAX_API}/me`, { headers: { authorization: t.max.token } });
        const me = await res.json().catch(() => ({}));
        if (res.ok) ok(`MAX: бот «${me.name || me.username || me.user_id}»`);
        else bad(`MAX: ${res.status} ${JSON.stringify(me).slice(0, 120)}`);
      } catch (e) {
        bad(`MAX: ${e.message}`);
      }
    } else {
      warn('MAX не подключён (нет max.token)');
    }

    const h = t.handoff || {};
    if (!h.vkUserIds?.length && !h.maxChatId && !h.maxUserIds?.length) {
      if (t.sensitive) bad('строгий режим (психолог): некому отправить срочное уведомление об острой ситуации. Заполните handoff.vkUserIds или handoff.maxChatId');
      else warn('некому сообщать «нужен администратор»: заполните handoff.vkUserIds или handoff.maxChatId, иначе только в лог');
    } else {
      ok(`«нужен администратор» придёт: ${[
        h.vkUserIds?.length && `VK ${h.vkUserIds.join(', ')}`,
        h.maxChatId && `чат MAX ${h.maxChatId}`,
        h.maxUserIds?.length && `MAX ${h.maxUserIds.join(', ')}`,
      ].filter(Boolean).join('; ')}`);
    }
  }
  return failed;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadDotEnv();
  const id = process.argv[2];
  const hasConfig = existsSync(new URL('../config/tenants.json', import.meta.url));
  const all = hasConfig
    ? loadTenants()
    : [{ id: 'lokon', booking: { type: 'clicktak', baseUrl: process.env.CLICKTAK_URL || 'http://localhost:3000', slug: 'lokon', integrationKey: process.env.CLICKTAK_KEY } }];
  if (!hasConfig) console.log('config/tenants.json нет — проверяю демо-салон «Локон» на локальном ClickTak\n');
  const tenants = id ? all.filter((t) => t.id === id) : all;
  const failed = await runChecks({ tenants });
  console.log(failed ? `\nОшибок: ${failed}. Исправьте и запустите снова.` : '\nВсё готово: npm start');
  process.exitCode = failed ? 1 : 0;
}
