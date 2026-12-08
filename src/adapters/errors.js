// Ошибка системы записи. message — понятный человеку текст, который можно показать клиенту.
export class AdapterError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'AdapterError';
    this.status = status;
  }
}
