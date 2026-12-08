// Общий слой интеграций. Любой адаптер умеет одно и то же:
//   getCatalog()                                   → { business, services, staff }
//   findDays({ serviceId, staffId?, from?, days? }) → [{ date, count }]
//   findSlots({ serviceId, staffId?, date })        → [{ time, staffIds }]
//   createBooking({ serviceId, staffId?, date, time, name, phone, comment?, source? }) → Booking
//   cancelBooking(ref) / rescheduleBooking(ref, { date, time }) → Booking
// Booking = { ref, date, time, service, staff, price, status }

import { ClickTakAdapter } from './clicktak.js';
import { YClientsAdapter } from './yclients.js';

export { AdapterError } from './errors.js';

export function createAdapter(cfg) {
  switch (cfg?.type) {
    case 'clicktak': return new ClickTakAdapter(cfg);
    case 'yclients': return new YClientsAdapter(cfg);
    default: throw new Error(`Неизвестная система записи: ${cfg?.type}`);
  }
}
