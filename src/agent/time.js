// Дата и время в часовом поясе бизнеса.

const WEEKDAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

export function nowIn(timezone, at = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(at).map((p) => [p.type, p.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, time: `${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`, weekday: weekday(date) };
}

export function weekday(date) {
  return WEEKDAYS[new Date(date + 'T00:00:00Z').getUTCDay()];
}

export function addDays(date, n) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
export const isTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s || ''));

/** Телефон РФ → +7XXXXXXXXXX или null */
export function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
  if (d.length === 10 && d.startsWith('9')) d = '7' + d;
  return d.length === 11 && d.startsWith('7') ? `+${d}` : null;
}

const PHONE_LIKE = /\+?\d[\d\s\-()]{8,16}\d/g;
export const PHONE_MASK = '[телефон клиента получен]';
export const BAD_PHONE_MASK = '[номер телефона неполный или не российский]';

/**
 * Номера телефонов в тексте клиента заменяются пометкой: сам номер в модель не уходит.
 * @returns {{ text: string, phone: string|null, bad: boolean }} phone — последний правильный номер в формате +7XXXXXXXXXX
 */
export function maskPhones(text) {
  let phone = null;
  let bad = false;
  const masked = String(text).replace(PHONE_LIKE, (m) => {
    const digits = m.replace(/\D/g, '').length;
    if (digits < 10 || digits > 12) return m; // это не телефон: цена, дата, номер заказа
    const p = normalizePhone(m);
    if (p) { phone = p; return PHONE_MASK; }
    bad = true;
    return BAD_PHONE_MASK;
  });
  return { text: masked, phone, bad };
}
