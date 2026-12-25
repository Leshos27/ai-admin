// ИИ-администратор: принимает сообщение клиента, ведёт диалог с LLM и вызывает инструменты записи.

import { TOOL_DEFS, runTool, lastUserText } from './tools.js';
import { nowIn, addDays, weekday, maskPhones } from './time.js';
import { isCrisis, crisisReply, CRISIS_FOLLOWUP, CRISIS_MASK, CRISIS_PROMPT, SENSITIVE_PROMPT, SENSITIVE_NOTICE, maskSensitive } from './safety.js';

const MAX_STEPS = 6;          // сколько раз подряд модель может вызвать инструменты
const MAX_HISTORY = 30;       // сколько сообщений диалога помнить
const CATALOG_TTL = 5 * 60_000;
const SESSION_TTL = 24 * 60 * 60_000;
const PAUSE_TTL = 2 * 60 * 60_000;
const CRISIS_TTL = 24 * 60 * 60_000;  // после острого сообщения бот сутки не отправляет переписку в модель    // сколько бот молчит, после того как в чат написал живой администратор

export const FALLBACK = 'Извините, у меня сейчас техническая заминка. Передал ваш вопрос администратору — вам ответят в ближайшее время.';

export class Agent {
  /**
   * @param {object} opts
   * @param {object} opts.adapter   адаптер системы записи
   * @param {object} opts.llm       { chat(messages, tools) }
   * @param {object} [opts.tenant]  настройки бизнеса: botName, privacyUrl, extraPrompt
   * @param {(e: object) => void} [opts.onHandoff]
   * @param {() => Date} [opts.clock]
   */
  constructor({ adapter, llm, tenant = {}, onHandoff, clock = () => new Date(), log = console, store }) {
    this.adapter = adapter;
    this.llm = llm;
    this.tenant = tenant;
    this.onHandoff = onHandoff;
    this.clock = clock;
    this.log = log;
    this.store = store;
    this.sessions = store?.load() || new Map();
    this.catalogCache = null;
  }

  /**
   * Администратор сам пишет клиенту: бот молчит в этом чате ms миллисекунд
   * (сообщения клиента всё равно попадают в историю, чтобы потом продолжить разговор).
   */
  pause(source, userId, ms = PAUSE_TTL) {
    const s = this.session(`${source}:${userId}`);
    s.pausedUntil = Date.now() + ms;
    this.store?.save(this.sessions);
  }

  isPaused(source, userId) {
    const s = this.sessions.get(`${source}:${userId}`);
    return !!s?.pausedUntil && s.pausedUntil > Date.now();
  }

  catalog = async () => {
    const now = Date.now();
    if (!this.catalogCache || now - this.catalogCache.at > CATALOG_TTL) {
      this.catalogCache = { at: now, data: await this.adapter.getCatalog() };
    }
    return this.catalogCache.data;
  };

  session(key) {
    const now = Date.now();
    let s = this.sessions.get(key);
    if (!s || now - s.lastAt > SESSION_TTL) {
      s = { userId: key, history: [], bookings: s?.bookings || [], client: s?.client || {}, pausedUntil: s?.pausedUntil, lastAt: now };
      this.sessions.set(key, s);
    }
    s.lastAt = now;
    return s;
  }

  /**
   * Ответ на сообщение клиента.
   * @param {string} source  канал: vk, max, phone, console
   * @param {string} userId  ID клиента в канале
   * @param {string} text
   * @returns {Promise<string|null>} ответ; null — бот молчит, потому что чат ведёт администратор
   */
  async reply(source, userId, text) {
    const session = this.session(`${source}:${userId}`);
    const raw = String(text).slice(0, 2000);
    // Телефон клиента остаётся у нас, модели — только пометка, что он получен
    const masked = maskPhones(raw);
    if (masked.phone) session.phone = masked.phone;

    // Острая ситуация: без нейросети, готовый ответ с номерами помощи и срочное уведомление специалисту
    const crisis = isCrisis(raw);
    if (crisis || session.crisisUntil > Date.now()) {
      return this.#crisis(session, source, raw, masked.text, crisis);
    }

    // Строгий режим (психологи): предложения о здоровье и личной ситуации в модель не уходят
    const content = this.tenant.sensitive ? maskSensitive(masked.text).text : masked.text;
    session.history.push({ role: 'user', content });
    if (session.pausedUntil > Date.now()) {
      trim(session);
      this.store?.save(this.sessions);
      return null;
    }
    try {
      return await this.#answer(session, source, userId);
    } finally {
      this.store?.save(this.sessions);
    }
  }

  #crisis(session, source, raw, maskedText, fresh) {
    const first = !(session.crisisUntil > Date.now());
    session.crisisUntil = Date.now() + CRISIS_TTL;
    session.history.push({ role: 'user', content: fresh ? CRISIS_MASK : maskedText });
    trim(session);
    this.onHandoff?.({
      urgent: true,
      reason: first ? 'клиент пишет о тяжёлой ситуации (угроза жизни, самоповреждение или насилие). Бот дал номера помощи' : 'новое сообщение от клиента в тяжёлой ситуации',
      source, userId: session.userId, lastMessage: raw,
      client: { ...session.client, phone: session.client?.phone || session.phone },
    });
    this.store?.save(this.sessions);
    // Администратор уже ведёт чат — бот молчит, но уведомление всё равно ушло
    if (session.pausedUntil > Date.now()) return null;
    session.noticeShown = true;
    return first ? crisisReply(this.tenant) : CRISIS_FOLLOWUP;
  }

  async #answer(session, source, userId) {
    try {
      const system = await this.systemPrompt(session);
      const ctx = { adapter: this.adapter, catalog: this.catalog, session, source, onHandoff: this.onHandoff };
      for (let step = 0; step < MAX_STEPS; step++) {
        const msg = await this.llm.chat([{ role: 'system', content: system }, ...session.history], TOOL_DEFS);
        const calls = msg.tool_calls || [];
        session.history.push({ role: 'assistant', content: msg.content || '', ...(calls.length ? { tool_calls: calls } : {}) });
        if (!calls.length) {
          trim(session);
          const answer = msg.content?.trim();
          if (!answer) return FALLBACK;
          return this.#withNotice(session, answer);
        }
        for (const call of calls) {
          const args = parseArgs(call.function?.arguments);
          const result = await runTool(call.function?.name, args, ctx);
          this.log.info?.(`[${source}:${userId}] ${call.function?.name}(${JSON.stringify(args)}) → ${JSON.stringify(result).slice(0, 200)}`);
          session.history.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
        }
      }
      throw new Error('Слишком много шагов без ответа');
    } catch (e) {
      this.log.error?.(`[${source}:${userId}] ошибка: ${e.message}`);
      // Сбрасываем незавершённые вызовы, чтобы следующая реплика начиналась с чистого места
      session.history = session.history.filter((m) => m.role === 'user' || (m.role === 'assistant' && !m.tool_calls));
      this.onHandoff?.({ reason: `Ошибка бота: ${e.message}`, source, client: { ...session.client, phone: session.client?.phone || session.phone }, userId: session.userId, lastMessage: lastUserText(session) });
      return FALLBACK;
    }
  }

  // В первом ответе клиенту — что он говорит с нейросетью и где политика обработки данных
  #withNotice(session, answer) {
    if (session.noticeShown || this.tenant.aiNotice === false) return answer;
    session.noticeShown = true;
    const name = this.catalogCache?.data?.business?.name;
    const notice = this.tenant.aiNotice || [
      `Я виртуальный помощник${name ? ` «${name}»` : ''}, отвечаю с помощью нейросети YandexGPT.`,
      this.tenant.sensitive ? SENSITIVE_NOTICE : '',
      this.tenant.privacyUrl ? `Как обрабатываются ваши данные: ${this.tenant.privacyUrl}` : '',
    ].filter(Boolean).join(' ');
    return `${answer}\n\n${notice}`;
  }

  async systemPrompt(session) {
    const c = await this.catalog();
    const b = c.business;
    const now = nowIn(b.timezone, this.clock());
    const week = Array.from({ length: 7 }, (_, i) => {
      const d = addDays(now.date, i);
      return `${d} — ${weekday(d)}`;
    }).join('; ');
    const t = this.tenant;
    return [
      `Ты — ${t.botName || 'администратор'} в «${b.name}». Общаешься с клиентами в мессенджере, вежливо и коротко, по-русски, на «вы». Не используй markdown.`,
      `Сейчас ${now.date} (${now.weekday}), ${now.time}, часовой пояс ${b.timezone}. Ближайшие дни: ${week}.`,
      b.address ? `Адрес: ${b.address}.` : '',
      b.phone ? `Телефон: ${b.phone}.` : '',
      b.schedule ? `Часы работы: ${formatSchedule(b.schedule)}.` : '',
      b.about ? `О нас: ${b.about}` : '',
      '',
      'Как записывать:',
      '1. Узнай услугу. Названия, цены и ID бери только из list_services, ничего не придумывай.',
      '2. Найди свободное время через find_free_time и предложи 2–4 варианта. Время, которого нет в ответе инструмента, не предлагай.',
      `3. Спроси имя и номер телефона${session.client?.name ? ` (или уточни, записать ли снова на ${session.client.name} с тем же номером)` : ''}. Номер в переписке ты видишь как пометку «[телефон клиента получен]» — это нормально, номер передаётся в запись автоматически. Не проси повторить его и не пиши номер сам. Если видишь «[номер телефона неполный или не российский]» — попроси написать номер ещё раз.`,
      `4. Перед записью коротко повтори: услуга, мастер, дата, время, цена — и спроси подтверждение и согласие на обработку персональных данных${t.privacyUrl ? ` (политика: ${t.privacyUrl})` : ''}.`,
      '5. Только после «да» вызови create_booking с consent=true. После записи сообщи дату, время и адрес.',
      'Если инструмент вернул error — объясни клиенту простыми словами и предложи другой вариант.',
      'Если в ответе инструмента есть do_not_retry — не пытайся записать снова, передай клиенту текст ошибки (там просьба позвонить).',
      'Отмена и перенос — через my_bookings, cancel_booking, reschedule_booking. Чужие записи найти нельзя: тогда call_human.',
      'Медицинских, юридических советов не даёшь. На жалобы, споры о цене, вопросы вне записи и просьбу позвать человека — call_human.',
      CRISIS_PROMPT,
      t.sensitive ? SENSITIVE_PROMPT : '',
      c.groupServices?.length
        ? `Групповые занятия (${c.groupServices.map((g) => `${g.name} — ${g.priceFrom ? 'от ' : ''}${g.price} ₽`).join('; ')}) ты пока не записываешь: дай ссылку ${b.bookingUrl || 'на страницу записи'} или вызови call_human.`
        : '',
      t.extraPrompt || '',
    ].filter((l) => l !== '').join('\n');
  }
}

function parseArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function trim(session) {
  if (session.history.length <= MAX_HISTORY) return;
  let cut = session.history.length - MAX_HISTORY;
  // Не начинаем историю с ответа инструмента без вызова
  while (cut < session.history.length && session.history[cut].role !== 'user') cut++;
  session.history = session.history.slice(cut);
}

const DAY_NAMES = { mon: 'пн', tue: 'вт', wed: 'ср', thu: 'чт', fri: 'пт', sat: 'сб', sun: 'вс' };
function formatSchedule(schedule) {
  return Object.entries(DAY_NAMES)
    .map(([k, label]) => `${label} ${schedule[k]?.length ? schedule[k].map(([a, z]) => `${a}–${z}`).join(', ') : 'выходной'}`)
    .join('; ');
}
