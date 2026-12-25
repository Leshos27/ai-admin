// Настройки: config/tenants.json — список бизнесов (по одному на клиента агентства).
// Секреты можно не писать в файл, а указать как "env:ИМЯ_ПЕРЕМЕННОЙ".

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export function loadTenants(path = process.env.TENANTS_FILE || `${ROOT}config/tenants.json`) {
  if (!existsSync(path)) throw new Error(`Нет файла ${path}. Скопируйте config/tenants.example.json в config/tenants.json`);
  // Блокнот Windows может сохранить файл с BOM — убираем его, иначе JSON не читается
  return resolveEnv(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))).tenants;
}

function resolveEnv(v) {
  if (typeof v === 'string' && v.startsWith('env:')) return process.env[v.slice(4)] || '';
  if (Array.isArray(v)) return v.map(resolveEnv);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveEnv(x)]));
  return v;
}

/** Простая загрузка .env без зависимостей */
export function loadDotEnv(path = `${ROOT}.env`) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').replace(/^\uFEFF/, '').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
