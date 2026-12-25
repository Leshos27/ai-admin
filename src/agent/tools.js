// Инструменты, которые LLM может вызывать. Вся проверка данных — здесь, в коде,
// а не в промпте: модель может ошибиться, код — нет.

import { AdapterError } from '../adapters/index.js';
import { isDate, isTime, nowIn, weekday } from './time.js';

export const TOOL_DEFS = [
  fn('list_services', 'Список услуг с ценами и длительностью, и мастера, которые их делают.', {}),
  fn('find_free_time', 'Свободное время для записи на услугу. Без date — ближайшие дни со свободным временем.', {
    service_id: { type: 'integer', description: 'ID услуги из list_services' },
    staff_id: { type: 'integer', description: 'ID мастера, если клиент хочет конкретного' },
    date: { type: 'string', description: 'Дата YYYY-MM-DD, если клиент назвал день' },
  }, ['service_id']),
  fn('create_booking', 'Записать клиента. Вызывать только после того, как клиент подтвердил услугу, дату, время, имя и телефон и согласился на обработку персональных данных.', {
    service_id: { type: 'integer' },
    staff_id: { type: 'integer', description: 'ID мастера; не указывать, если клиенту всё равно' },
    date: { type: 'string', description: 'YYYY-MM-DD' },
    time: { type: 'string', description: 'HH:MM' },
    client_name: { type: 'string' },
    consent: { type: 'boolean', description: 'Клиент явно согласился на обработку персональных данных' },
    comment: { type: 'string' },
  }, ['service_id', 'date', 'time', 'client_name', 'consent']),
  fn('my_bookings', 'Записи, которые клиент сделал в этом чате.', {}),
  fn('cancel_booking', 'Отменить запись клиента из этого чата.', {
    booking_ref: { type: 'string', description: 'ref из my_bookings' },
  }, ['booking_ref']),
  fn('reschedule_booking', 'Перенести запись клиента на другое свободное время.', {
    booking_ref: { type: 'string' },
    date: { type: 'string', description: 'YYYY-MM-DD' },
    time: { type: 'string', description: 'HH:MM' },
  }, ['booking_ref', 'date', 'time']),
  fn('call_human', 'Передать разговор живому администратору: жалоба, сложный вопрос, клиент просит человека, ошибка записи. urgent=true — угроза жизни, мысли о суициде, самоповреждение, насилие.', {
    reason: { type: 'string' },
    urgent: { type: 'boolean', description: 'Острая ситуация: специалист получит срочное уведомление' },
  }, ['reason']),
];

function fn(name, description, properties, required = []) {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

/**
 * @param {object} ctx
 * @param {object} ctx.adapter
 * @param {() => Promise<object>} ctx.catalog
 * @param {object} ctx.session    { bookings: [], client: {} }
 * @param {string} ctx.source     канал: vk, max, phone, console
 * @param {(e: object) => void} [ctx.onHandoff]
 */
export async function runTool(name, args, ctx) {
  try {
    const impl = TOOLS[name];
    if (!impl) return { error: `Нет такого инструмента: ${name}` };
    return await impl(args || {}, ctx);
  } catch (e) {
    // 403 — онлайн-запись для клиента закрыта (чёрный список, бизнес без оплаты): повторять бессмысленно
    if (e instanceof AdapterError) return e.status === 403 ? { error: e.message, do_not_retry: true } : { error: e.message };
    throw e;
  }
}

const TOOLS = {
  async list_services(_, { catalog }) {
    const c = await catalog();
    return {
      services: c.services.map((s) => ({
        id: s.id, name: s.name, category: s.category, price: `${s.priceFrom ? 'от ' : ''}${s.price} ₽`, minutes: s.duration,
        staff: c.staff.filter((m) => !m.serviceIds || m.serviceIds.includes(s.id)).map((m) => ({ id: m.id, name: m.name })),
      })),
    };
  },

  async find_free_time({ service_id, staff_id, date }, { adapter, catalog }) {
    const c = await catalog();
    const service = c.services.find((s) => s.id === Number(service_id));
    if (!service) return { error: 'Нет такой услуги, сначала вызови list_services' };
    const names = Object.fromEntries(c.staff.map((s) => [s.id, s.name]));
    const today = nowIn(c.business.timezone).date;
    let dates;
    if (date) {
      if (!isDate(date)) return { error: 'Дата должна быть в формате YYYY-MM-DD' };
      if (date < today) return { error: 'Эта дата уже прошла' };
      dates = [date];
    } else {
      const days = await adapter.findDays({ serviceId: service.id, staffId: staff_id, from: today, days: 14 });
      dates = days.filter((d) => d.count !== 0).slice(0, 3).map((d) => d.date);
    }
    const result = [];
    for (const d of dates) {
      const slots = await adapter.findSlots({ serviceId: service.id, staffId: staff_id, date: d });
      result.push({
        date: d,
        weekday: weekday(d),
        times: slots.map((s) => (s.staffIds.length ? `${s.time} (${s.staffIds.map((id) => names[id] || id).join(', ')})` : s.time)),
      });
    }
    if (!result.some((r) => r.times.length)) {
      return { service: service.name, free: [], note: date ? 'На этот день свободного времени нет' : 'В ближайшие 2 недели свободного времени нет' };
    }
    return { service: service.name, free: result, staff_ids: c.staff.map((s) => ({ id: s.id, name: s.name })) };
  },

  async create_booking(a, { adapter, session, source }) {
    if (a.consent !== true) return { error: 'Сначала спроси согласие на обработку персональных данных' };
    if (!isDate(a.date) || !isTime(a.time)) return { error: 'Нужны дата YYYY-MM-DD и время HH:MM' };
    // Номер берём из сообщений клиента (модель его не видит) или из прошлой записи в этом чате
    const phone = session.phone || session.client?.phone;
    if (!phone) return { error: 'Телефона клиента ещё нет. Попроси написать номер, например +7 900 123-45-67.' };
    const name = String(a.client_name || '').trim();
    if (name.length < 2) return { error: 'Спроси имя клиента' };
    const booking = await adapter.createBooking({
      serviceId: Number(a.service_id), staffId: a.staff_id ? Number(a.staff_id) : undefined,
      date: a.date, time: a.time, name, phone, comment: a.comment, source,
    });
    session.client = { name, phone };
    session.bookings.push(booking);
    return { ok: true, booking };
  },

  async my_bookings(_, { session }) {
    return { bookings: session.bookings.filter((b) => b.status !== 'cancelled') };
  },

  async cancel_booking({ booking_ref }, { adapter, session }) {
    const own = session.bookings.find((b) => b.ref === booking_ref);
    if (!own) return { error: 'Можно отменить только запись, сделанную в этом чате. Иначе — call_human.' };
    const b = await adapter.cancelBooking(booking_ref);
    Object.assign(own, b, { status: b.status || 'cancelled' });
    return { ok: true, booking: own };
  },

  async reschedule_booking({ booking_ref, date, time }, { adapter, session }) {
    const own = session.bookings.find((b) => b.ref === booking_ref);
    if (!own) return { error: 'Можно перенести только запись, сделанную в этом чате. Иначе — call_human.' };
    if (!isDate(date) || !isTime(time)) return { error: 'Нужны дата YYYY-MM-DD и время HH:MM' };
    const b = await adapter.rescheduleBooking(booking_ref, { date, time });
    Object.assign(own, b);
    return { ok: true, booking: own };
  },

  async call_human({ reason, urgent }, { session, onHandoff, source }) {
    session.handoff = true;
    if (urgent === true) session.crisisUntil = Date.now() + 24 * 60 * 60_000;
    onHandoff?.({ reason, urgent: urgent === true, source, client: { ...session.client, phone: session.client?.phone || session.phone }, userId: session.userId, lastMessage: lastUserText(session) });
    return { ok: true, note: 'Сообщение передано. Не обещай, что специалист уже на связи: он ответит, как только сможет' };
  },
};


export const lastUserText = (session) => session.history.filter((m) => m.role === 'user').at(-1)?.content || '';
