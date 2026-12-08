// Модель-«актёр»: отдаёт заранее написанные ответы и запоминает, что ей прислали.
export function scriptedLlm(steps) {
  const seen = [];
  let i = 0;
  return {
    seen,
    async chat(messages, tools) {
      seen.push({ messages: structuredClone(messages), tools });
      const step = steps[i++];
      if (!step) throw new Error('Сценарий закончился');
      return typeof step === 'function' ? step(messages) : step;
    },
  };
}

export const call = (name, args, id = `c${Math.random().toString(36).slice(2, 8)}`) => ({
  content: '',
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

export const say = (content) => ({ content });

export const lastTool = (messages) => JSON.parse(messages.filter((m) => m.role === 'tool').at(-1).content);

export const silent = { info() {}, warn() {}, error() {} };
