// Клиент для любого OpenAI-совместимого API чата. По умолчанию — Yandex AI Studio:
// https://llm.api.cloud.yandex.net/v1, API-ключ сервисного аккаунта + ID каталога.
// Документация: https://aistudio.yandex.ru/docs/ru/ai-studio/concepts/openai-compatibility

export const YANDEX_BASE_URL = 'https://llm.api.cloud.yandex.net/v1';
export const DEFAULT_MODEL = 'yandexgpt-5.1';

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * Полный URI модели. Короткое имя из AI Studio («yandexgpt-5.1», «aliceai-llm», «qwen3.6-35b-a3b»)
 * превращается в gpt://<каталог>/<имя>. Полный URI (gpt://...) и имена других провайдеров не трогаем.
 */
export function modelUri(model, folderId, baseUrl = YANDEX_BASE_URL) {
  const name = model || DEFAULT_MODEL;
  if (name.includes('://')) return name;
  if (!isYandex(baseUrl)) return name;
  if (!folderId) throw new Error('Не задан YANDEX_FOLDER_ID (ID каталога Yandex Cloud)');
  return `gpt://${folderId}/${name}`;
}

const isYandex = (url) => /\.yandex\.net|yandex\.cloud|aistudio\.yandex/.test(url);

export function createLlm({
  apiKey = process.env.LLM_API_KEY,
  folderId = process.env.YANDEX_FOLDER_ID,
  baseUrl = process.env.LLM_BASE_URL || YANDEX_BASE_URL,
  model = process.env.LLM_MODEL,
  // По умолчанию AI Studio сохраняет содержимое запросов. В переписке есть персональные данные клиентов,
  // поэтому сохранение выключаем (x-data-logging-enabled: false). Включить для разбора с поддержкой Яндекса: LLM_DATA_LOGGING=true
  dataLogging = process.env.LLM_DATA_LOGGING === 'true',
  temperature = Number(process.env.LLM_TEMPERATURE ?? 0.2),
  maxTokens = Number(process.env.LLM_MAX_TOKENS ?? 800),
  timeoutMs = 60_000,
  retries = 2,
  fetch: f = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!apiKey) throw new Error('Не задан LLM_API_KEY (API-ключ сервисного аккаунта Yandex Cloud)');
  const uri = modelUri(model, folderId, baseUrl);
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
  if (folderId) headers['openai-project'] = folderId;
  if (isYandex(baseUrl) && !dataLogging) headers['x-data-logging-enabled'] = 'false';
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

  return {
    model: uri,
    /**
     * @param {Array} messages сообщения в формате OpenAI
     * @param {Array} [tools]  описания инструментов
     * @returns {Promise<{content: string|null, tool_calls?: Array}>}
     */
    async chat(messages, tools) {
      const body = JSON.stringify({
        model: uri, messages, temperature, max_tokens: maxTokens,
        ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
      });
      for (let attempt = 0; ; attempt++) {
        let res;
        try {
          res = await f(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
        } catch (e) {
          if (attempt < retries) { await sleep(1000 * 2 ** attempt); continue; }
          throw new Error(`LLM недоступна: ${e.message}`);
        }
        const data = await res.json().catch(() => ({}));
        if (res.ok) return normalize(data.choices?.[0]?.message);
        if (RETRY_STATUSES.has(res.status) && attempt < retries) { await sleep(1000 * 2 ** attempt); continue; }
        throw new Error(`LLM ответила ${res.status}${hint(res.status, uri)}: ${JSON.stringify(data).slice(0, 300)}`);
      }
    },
  };
}

// Аргументы инструментов приходят строкой JSON, но некоторые модели присылают объект — приводим к строке,
// а пустой id заменяем своим, чтобы ответ инструмента можно было связать с вызовом.
function normalize(msg) {
  if (!msg) return { content: '' };
  const calls = (msg.tool_calls || []).map((c, i) => ({
    id: c.id || `call_${Date.now().toString(36)}_${i}`,
    type: 'function',
    function: {
      name: c.function?.name,
      arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments || {}),
    },
  }));
  return { content: msg.content ?? '', ...(calls.length ? { tool_calls: calls } : {}) };
}

function hint(status, uri) {
  if (status === 401) return ' (неверный LLM_API_KEY: нужен API-ключ сервисного аккаунта)';
  if (status === 403) return ' (у сервисного аккаунта нет роли ai.languageModels.user в этом каталоге, или каталог не тот)';
  if (status === 400 || status === 404) return ` (проверьте модель ${uri}: имя из списка моделей AI Studio)`;
  if (status === 429) return ' (превышена квота AI Studio, попробуйте позже или увеличьте квоту)';
  return '';
}
