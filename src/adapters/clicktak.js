// Адаптер ClickTak: работает через публичное API записи (то же, что страница записи клиента).
// Документация API: docs/API.md в репозитории ClickTak.

import { AdapterError } from './errors.js';

export class ClickTakAdapter {
  /**
   * @param {object} cfg
   * @param {string} cfg.baseUrl         адрес установки ClickTak, например https://clicktak.ru
   * @param {string} cfg.slug            адрес бизнеса: /b/<slug>
   * @param {string} [cfg.integrationKey] ключ интеграции (когда появится в ClickTak — снимает лимит по IP)
   * @param {typeof fetch} [cfg.fetch]
   */
  constructor({ baseUrl, slug, integrationKey, fetch: f = fetch }) {
    if (!baseUrl || !slug) throw new Error('ClickTak: нужны baseUrl и slug');
    this.kind = 'clicktak';
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.slug = slug;
    this.integrationKey = integrationKey;
    this.fetch = f;
  }

  async #call(method, path, body) {
    const headers = { accept: 'application/json' };
    if (body) headers['content-type'] = 'application/json';
    if (this.integrationKey) headers['x-integration-key'] = this.integrationKey;
    const res = await this.fetch(`${this.baseUrl}/api/public${path}`, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new AdapterError(data.error || `ClickTak ответил ${res.status}`, res.status);
    return data;
  }

  #biz(path = '') {
    return `/businesses/${encodeURIComponent(this.slug)}${path}`;
  }

  async getCatalog() {
    const { business: b, services, staff, group_services: groups = [] } = await this.#call('GET', this.#biz());
    return {
      business: {
        name: b.name, phone: b.phone, address: b.address, timezone: b.timezone || 'Europe/Moscow',
        about: b.description || '', schedule: b.schedule || null, bookingOpen: b.booking_open !== false,
        staffLabel: b.settings?.staff_label || 'Мастер', staffChoice: b.settings?.staff_choice !== false,
        cancelHours: b.settings?.cancel_hours ?? null,
        bookingUrl: `${this.baseUrl}/b/${encodeURIComponent(this.slug)}`,
      },
      // Групповые занятия бот пока не записывает (нужен /sessions и sessionId) — только называет и даёт ссылку
      groupServices: groups.map((s) => ({ name: s.name, price: s.price, priceFrom: !!s.price_from })),
      services: services.map((s) => ({
        id: s.id, name: s.name, category: s.category || '', price: s.price, priceFrom: !!s.price_from, duration: s.duration,
      })),
      // service_ids пустой = мастер делает все услуги
      staff: staff.map((s) => ({ id: s.id, name: s.name, position: s.position || '', serviceIds: s.service_ids?.length ? s.service_ids : null })),
    };
  }

  async findDays({ serviceId, staffId, from, days = 14 }) {
    const q = new URLSearchParams({ serviceId: String(serviceId), days: String(days) });
    if (staffId) q.set('staffId', String(staffId));
    if (from) q.set('from', from);
    const { days: list } = await this.#call('GET', this.#biz(`/days?${q}`));
    return list.map((d) => ({ date: d.date, count: d.count }));
  }

  async findSlots({ serviceId, staffId, date }) {
    const q = new URLSearchParams({ serviceId: String(serviceId), date });
    if (staffId) q.set('staffId', String(staffId));
    const { slots } = await this.#call('GET', this.#biz(`/slots?${q}`));
    return slots.map((s) => ({ time: s.time, staffIds: s.staffIds || [] }));
  }

  async createBooking({ serviceId, staffId, date, time, name, phone, comment, source }) {
    const { booking } = await this.#call('POST', this.#biz('/bookings'), {
      serviceId, staffId: staffId || undefined, date, time, name, phone, comment, consent: true, source,
    });
    return view(booking);
  }

  async cancelBooking(ref) {
    const { booking } = await this.#call('POST', `/bookings/${encodeURIComponent(ref)}/cancel`);
    return view(booking);
  }

  async rescheduleBooking(ref, { date, time }) {
    const { booking } = await this.#call('POST', `/bookings/${encodeURIComponent(ref)}/reschedule`, { date, time });
    return view(booking);
  }
}

const view = (b) => ({
  ref: b.token,
  date: b.date,
  time: b.time,
  service: b.service?.name || '',
  staff: b.staff?.name || null,
  price: b.price ?? null,
  status: b.status,
});
