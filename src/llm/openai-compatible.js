// Клиент для любого OpenAI-совместимого API чата. По умолчанию — Yandex AI Studio:
// https://llm.api.cloud.yandex.net/v1, ключ сервисного аккаунта + ID каталога.

export function createLlm({
  apiKey = process.env.LLM_API_KEY,
  folderId = process.env.YANDEX_FOLDER_ID,
  baseUrl = process.env.LLM_BASE_URL || 'https://llm.api.cloud.yandex.net/v1',
  model = process.env.LLM_MODEL || (folderId ? `gpt://${folderId}/yandexgpt/latest` : ''),
  temperature = 0.2,
  fetch: f = fetch,
} = {}) {
  if (!apiKey) throw new Error('Не задан LLM_API_KEY (ключ Yandex AI Studio)');
  if (!model) throw new Error('Не задан YANDEX_FOLDER_ID или LLM_MODEL');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
  if (folderId) headers['openai-project'] = folderId;

  return {
    /**
     * @param {Array} messages сообщения в формате OpenAI
     * @param {Array} tools    описания инструментов
     * @returns {Promise<{content: string|null, tool_calls?: Array}>}
     */
    async chat(messages, tools) {
      const res = await f(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`LLM ответила ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
      return data.choices?.[0]?.message || { content: '' };
    },
  };
}
