// Хранение диалогов в JSON-файле: после перезапуска бот помнит историю, имя и телефон клиента
// и записи, сделанные в чате (без них клиент не смог бы отменить или перенести запись).
// Файл лежит на нашем сервере в РФ. Когда салонов станет много — переедем в базу, интерфейс тот же: load() и save().

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

const KEEP_DAYS = 90; // после 90 дней тишины диалог удаляется целиком

export function createFileStore(path, { delayMs = 1000, log = console } = {}) {
  let timer = null;
  let pending = null;

  const flush = () => {
    if (!pending) return;
    const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
    const data = Object.fromEntries([...pending].filter(([, s]) => s.lastAt > cutoff));
    pending = null;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify(data));
      renameSync(`${path}.tmp`, path);
    } catch (e) {
      log.error?.(`Не удалось сохранить диалоги в ${path}: ${e.message}`);
    }
  };

  return {
    load() {
      if (!existsSync(path)) return new Map();
      try {
        return new Map(Object.entries(JSON.parse(readFileSync(path, 'utf8'))));
      } catch (e) {
        log.error?.(`Файл диалогов ${path} повреждён, начинаем с пустого: ${e.message}`);
        return new Map();
      }
    },
    /** Записать на диск не сразу, а через delayMs: при частых сообщениях файл пишется раз в секунду */
    save(sessions) {
      pending = sessions;
      if (!timer) timer = setTimeout(() => { timer = null; flush(); }, delayMs);
    },
    /** Записать немедленно — при остановке процесса */
    flush() {
      clearTimeout(timer);
      timer = null;
      flush();
    },
  };
}
