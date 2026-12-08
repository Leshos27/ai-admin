// Адаптер YClients: публичное API онлайн-записи (book_*).
// Нужны партнёрский токен (бесплатный аккаунт разработчика в маркетплейсе YClients)
// и токен пользователя салона. ВНИМАНИЕ: пути и поля взяты из документации YClients
// и ещё не проверены на живом филиале — проверить на демо-филиале перед первым клиентом.

import { AdapterError } from './errors.js';

export class YClientsAdapter {
  /**
   * @param {object} cfg
   * @param {number|string} cfg.companyId  ID филиала
   * @param {string} cfg.partnerToken
   * @param {string} [cfg.userToken]
   * @param {string} [cfg.baseUrl]
   * @param {typeof fetch} [cfg.fetch]
   */
  constructor({ companyId, partnerToken, userToken, baseUrl = 'https://api.yclients.com/api/v1', fetch: f = fetch }) {
    if (!companyId || !partnerToken) throw new Error('YClients: нужны companyId и partnerToken');
    this.kind = 'yclients';
    this.companyId = companyId;
    this.auth = userToken ? `Bearer ${partnerToken}, User ${userToken}` : `Bearer ${partnerToken}`;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetch = f;
    this.timezone = 'Europe/Moscow';
  }

  async #call(method, path, body) {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.yclients.v2+json',
        'content-type': 'application/json',
        authorization: this.auth,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      const msg = data.meta?.message || data.errors?.message || `YClients ответил ${res.status}`;
      throw new AdapterError(msg, res.status);
    }
    return data.data;
  }

  async getCatalog() {
    const c = this.companyId;
    const [company, svc, staff] = await Promise.all([
      this.#call('GET', `/company/${c}`),
      this.#call('GET', `/book_services/${c}`),
      this.#call('GET', `/book_staff/${c}`),
    ]);
    this.timezone = company.timezone_name || this.timezone;
    return {
      business: {
        name: company.title, phone: company.phone || '', address: company.address || '', timezone: this.timezone,
        about: company.description || '', schedule: company.schedule || null, bookingOpen: true,
        staffLabel: 'Мастер', staffChoice: true, cancelHours: null,
      },
      services: (svc.services || []).map((s) => ({
        id: s.id, name: s.title, category: '', price: s.price_min, priceFrom: s.price_max > s.price_min,
        duration: Math.round((s.seance_length || 0) / 60),
      })),
      staff: (staff || []).filter((s) => s.bookable !== false).map((s) => ({
        id: s.id, name: s.name, position: s.specialization || '', serviceIds: null,
      })),
    };
  }

  async findDays({ serviceId, staffId, from, days = 14 }) {
    const q = new URLSearchParams();
    q.append('service_ids[]', String(serviceId));
    if (staffId) q.set('staff_id', String(staffId));
    const data = await this.#call('GET', `/book_dates/${this.companyId}?${q}`);
    const start = from || new Date().toISOString().slice(0, 10);
    const end = addDays(start, days - 1);
    // YClients не говорит, сколько слотов в дне, — только что день доступен
    return (data.booking_dates || []).filter((d) => d >= start && d <= end).map((date) => ({ date, count: null }));
  }

  async findSlots({ serviceId, staffId, date }) {
    const q = new URLSearchParams();
    q.append('service_ids[]', String(serviceId));
    // staff_id = 0 — «любой мастер»
    const data = await this.#call('GET', `/book_times/${this.companyId}/${staffId || 0}/${date}?${q}`);
    return (data || []).map((t) => ({ time: t.time, staffIds: staffId ? [staffId] : [] }));
  }

  async createBooking({ serviceId, staffId, date, time, name, phone, comment }) {
    const data = await this.#call('POST', `/book_record/${this.companyId}`, {
      phone: phone.replace(/\D/g, ''),
      fullname: name,
      email: '',
      comment: comment || '',
      appointments: [{ id: 1, services: [serviceId], staff_id: staffId || 0, datetime: `${date}T${time}:00` }],
    });
    const rec = Array.isArray(data) ? data[0] : data;
    return { ref: `${rec.record_id}:${rec.record_hash}`, date, time, service: '', staff: null, price: null, status: 'confirmed' };
  }

  async cancelBooking(ref) {
    const [id, hash] = ref.split(':');
    await this.#call('DELETE', `/user/records/${id}/${hash}`);
    return { ref, status: 'cancelled' };
  }

  async rescheduleBooking(ref, { date, time }) {
    const [id, hash] = ref.split(':');
    await this.#call('PUT', `/book_record/${this.companyId}/${id}/${hash}`, { datetime: `${date}T${time}:00` });
    return { ref, date, time, status: 'confirmed' };
  }
}

function addDays(date, n) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
