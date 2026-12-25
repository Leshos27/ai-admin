import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLlm, modelUri } from '../src/llm/openai-compatible.js';

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const noSleep = async () => {};

test('URI модели: короткое имя AI Studio → gpt://каталог/имя, по умолчанию YandexGPT 5.1 Pro', () => {
  assert.equal(modelUri(undefined, 'b1g'), 'gpt://b1g/yandexgpt-5.1');
  assert.equal(modelUri('aliceai-llm', 'b1g'), 'gpt://b1g/aliceai-llm');
  assert.equal(modelUri('gpt://b1g/yandexgpt/latest', 'b1g'), 'gpt://b1g/yandexgpt/latest');
  assert.equal(modelUri('some-model', undefined, 'https://llm.example.ru/v1'), 'some-model', 'чужой провайдер — имя как есть');
  assert.throws(() => modelUri('yandexgpt-5.1', ''), /YANDEX_FOLDER_ID/);
});

test('запрос в AI Studio: ключ, каталог, модель, инструменты', async () => {
  let req;
  const llm = createLlm({
    apiKey: 'KEY', folderId: 'b1g', model: undefined, sleep: noSleep,
    fetch: async (url, opts) => { req = { url, opts, body: JSON.parse(opts.body) }; return json({ choices: [{ message: { content: 'Да' } }] }); },
  });
  assert.deepEqual(await llm.chat([{ role: 'user', content: 'Привет' }]), { content: 'Да' });
  assert.equal(req.url, 'https://llm.api.cloud.yandex.net/v1/chat/completions');
  assert.equal(req.opts.headers.authorization, 'Bearer KEY');
  assert.equal(req.opts.headers['openai-project'], 'b1g');
  assert.equal(req.opts.headers['x-data-logging-enabled'], 'false', 'AI Studio не сохраняет переписку');
  assert.equal(req.body.model, 'gpt://b1g/yandexgpt-5.1');
  assert.equal(req.body.tool_choice, undefined, 'без инструментов tool_choice не шлём');

  await llm.chat([{ role: 'user', content: 'Привет' }], [{ type: 'function', function: { name: 'x', parameters: {} } }]);
  assert.equal(req.body.tool_choice, 'auto');
  assert.equal(req.body.tools.length, 1);
});

test('вызов инструмента с аргументами-объектом и без id приводится к формату OpenAI', async () => {
  const llm = createLlm({
    apiKey: 'K', folderId: 'b1g', sleep: noSleep,
    fetch: async () => json({ choices: [{ message: { content: null, tool_calls: [{ function: { name: 'list_services', arguments: { a: 1 } } }] } }] }),
  });
  const msg = await llm.chat([], []);
  assert.equal(msg.content, '');
  assert.equal(msg.tool_calls[0].function.arguments, '{"a":1}');
  assert.ok(msg.tool_calls[0].id);
});

test('429 и 503 повторяются, 403 — сразу понятная ошибка', async () => {
  const answers = [json({}, 429), json({}, 503), json({ choices: [{ message: { content: 'ок' } }] })];
  const llm = createLlm({ apiKey: 'K', folderId: 'b1g', sleep: noSleep, fetch: async () => answers.shift() });
  assert.equal((await llm.chat([])).content, 'ок');

  const denied = createLlm({ apiKey: 'K', folderId: 'b1g', sleep: noSleep, fetch: async () => json({ error: 'denied' }, 403) });
  await assert.rejects(denied.chat([]), /ai\.languageModels\.user/);
});

test('без ключа — понятная ошибка при запуске', () => {
  assert.throws(() => createLlm({ apiKey: '', folderId: 'b1g' }), /LLM_API_KEY/);
});
