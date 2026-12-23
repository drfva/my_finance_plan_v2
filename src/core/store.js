/* ---------------------------------------------------------------------
   store.js — состояние плана, изменения по доменам и автосохранение.

   Загрузка:   await store.load()          → bootstrap_user: создаст план, если его нет
               await store.switchAccount(id) → открыть другой доступный план
   Чтение:     store.state.income.periods  → строки таблиц как в базе (snake_case)
               store.config()              → настройки и справочники (core/config.js)
   Изменение:  store.update('income', income => { income.periods.push({...}); })
               store.setSetting('rounding', 10)      // null — вернуть умолчание
               store.setAccountTitle('Наш план')
   События:    store.subscribe(ev => ...)  → 'loaded' | 'change' | 'status' | 'conflict' | 'error'

   Как сохраняется. После изменения домен ждёт debounceMs (по умолчанию 500 мс),
   чтобы частые правки подряд ушли одним запросом. В state_save уходят только те
   таблицы домена, которые отличаются от последней сохранённой версии, и только
   изменившиеся ключи настроек. Сохранения одного домена идут строго по очереди,
   разные домены — независимо.

   После сохранения база возвращает записанные таблицы целиком, и они заменяют
   локальные: у новых строк появляются значения по умолчанию (note: '', locked:
   false и т. д.), порядок строк — по ключу. Порядок для показа задаёт sort_order.

   Конфликт. С каждым сохранением отправляется номер версии домена. Если домен
   уже изменили в другой вкладке или другой участник, база отвечает 409. Тогда
   домен перечитывается из базы, несохранённые правки этого домена отбрасываются,
   а подписчики получают событие 'conflict' — интерфейс должен сказать об этом.
--------------------------------------------------------------------- */

import { createConfig } from './config.js';
import { changesBetween, changeLabel, reverseChanges, localPlanData, copy } from './plan-history.js';
import { createPlanCache } from './plan-cache.js';
import { summarizePlan, historyComparison } from '../engine/plan-compare.js';

export const DOMAINS = ['settings', 'income', 'expenses', 'debts', 'savings', 'gifts', 'facts'];

const KV_KEYS = ['account_settings', 'user_settings'];

const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isEmpty = obj => Object.keys(obj).length === 0;

/* Разница двух объектов «ключ → значение»: изменённые ключи со значением,
   удалённые — с null (в базе null означает «вернуть умолчание») */
function kvDiff(saved, current) {
  const out = {};
  for (const [k, v] of Object.entries(current ?? {})) {
    if (JSON.stringify(v) !== JSON.stringify(saved?.[k])) out[k] = v;
  }
  for (const k of Object.keys(saved ?? {})) {
    if (!(k in (current ?? {}))) out[k] = null;
  }
  return out;
}

function isConflict(error, status) {
  return status === 409 || error?.code === 'PT409';
}

export function createStore({ client, debounceMs = 500, setTimer = setTimeout, clearTimer = clearTimeout,
  historyStorage, calculatePlan = createPlanCache() } = {}) {
  if (!client?.rpc) throw new Error('createStore: нужен клиент Supabase');

  let state = null;
  let config = null;
  const saved = {};          // domain → { tables: {name: json}, kv: {...}, title }
  const timers = {};         // domain → таймер отложенного сохранения
  const inflight = {};       // domain → промис идущего сохранения
  const again = {};          // domain → за время сохранения появились новые правки
  const errors = {};         // domain → последняя ошибка сохранения
  const deferred = new Set(); // изменения ждут завершения редактирования поля
  let editingDomain = null;
  const listeners = new Set();
  const familyOperations = [];
  let familyTail = Promise.resolve();
  let familyRunning = false;
  let familyNeedsRefresh = false;
  let familyRefreshTimer = null;
  let pendingForecast = null;
  let historyRequest = 0;
  let accountRequest = 0;
  let historyEntries=[], historyKey='', historyMuted=0, pendingHistory=null, undoRunning=false, undoConflict=false, historyPersistent=true;

  function currentConfig() {
    requireState();
    return config ?? (config = createConfig(state));
  }

  function plan() {
    return calculatePlan(state, currentConfig());
  }

  // Снимаем показатели до первой правки, пока исходные строки ещё не изменены.
  // Итог предыдущей правки обычно становится началом следующей.
  const summaries = new WeakMap();
  function forecastSnapshot() {
    try {
      const result = plan();
      if (!summaries.has(result)) summaries.set(result, summarizePlan(result));
      return summaries.get(result);
    } catch {
      return null; // неполный прогноз не мешает отмене действия
    }
  }

  function persistHistory(){historyPersistent=localPlanData(state,'history',historyStorage).write(historyEntries);}
  function finishHistory(){
    const pending=pendingHistory;pendingHistory=null;
    if(!pending||pending.account!==state?.account?.id)return;
    const changes=changesBetween(pending.before,state);
    if(!changes.length)return;
    const comparison = historyComparison(pending.forecast, forecastSnapshot());
    historyEntries.unshift({id:globalThis.crypto.randomUUID(),at:new Date().toISOString(),label:changeLabel(changes),changes,comparison});
    historyEntries=historyEntries.slice(0,50);persistHistory();emit('history',{entry:historyEntries[0]});
  }
  function beginHistory(){
    if(historyMuted||pendingHistory||!state?.account?.can_edit||state.account.plan_kind==='family')return;
    pendingHistory={before:copy(state),account:state.account.id,forecast:forecastSnapshot()};queueMicrotask(finishHistory);
  }
  function withoutHistory(fn){historyMuted++;try{return fn();}finally{historyMuted--;}}
  function history({includePending=true}={}){
    if (includePending) finishHistory();
    return copy(historyEntries);
  }
  async function undoHistory(id){
    if(undoRunning)throw new Error('Дождитесь завершения отмены');
    finishHistory();
    const entry=historyEntries[0];
    if(!state.account.can_edit||state.account.plan_kind==='family')throw new Error('Отмена доступна редактору личного плана');
    if(!entry||entry.id!==id)throw new Error('Сначала отмените более позднее действие');
    const account=state.account.id,market=state.current_fx;
    undoRunning=true;undoConflict=false;emit('history');
    try{
      endEditing();await flush();
      if(status()==='error')throw new Error('Сначала устраните ошибку сохранения');
      const {data,error}=await client.rpc('state_get',{p_account:account});
      if(error)throw toError(error,'Не удалось проверить свежие данные');
      if(state.account.id!==account||data?.account?.id!==account)throw new Error('План изменился. Повторите отмену');
      if(!data.account.can_edit)throw new Error('Доступ на редактирование плана больше недоступен');
      const reversed=reverseChanges(data,entry);
      applyLoaded(data);state.current_fx=market;
      withoutHistory(()=>{
        for(const domain of reversed.domains)state[domain]=reversed.state[domain];
        Object.assign(state.account,{title:reversed.state.account.title,base_currency:reversed.state.account.base_currency,calendar_code:reversed.state.account.calendar_code});
        for(const key of ['base_currency','calendar_code'])state.account[key]=state.settings.account_settings?.[key]??state.ref.setting_defaults.find(d=>d.key===key)?.value??state.account[key];
        for(const item of state.accounts??[])if(item.id===account)item.title=state.account.title;
        config=null;for(const domain of reversed.domains)schedule(domain);emit('change',{domain:null});
      });
      await flush();
      if(undoConflict)throw new Error('Во время отмены данные изменились в другой вкладке. Проверьте план и повторите отмену');
      if(status()==='error')throw new Error('Не удалось сохранить отмену. Проверьте связь и повторите её');
      historyEntries=historyEntries.filter(item=>item.id!==id);persistHistory();
    }finally{undoRunning=false;emit('history');}
  }

  function emit(type, payload = {}) {
    for (const fn of listeners) {
      try { fn({ type, ...payload }); } catch (e) { console.error(e); }
    }
  }

  function requireState() {
    if (!state) throw new Error('Состояние ещё не загружено');
  }

  function requireDomain(domain) {
    if (!DOMAINS.includes(domain)) throw new Error(`Неизвестный домен: ${domain}`);
  }

  /* ------------------------------------------------ снимки сохранённого */

  function snapshotDomain(domain) {
    const tables = {};
    for (const [name, rows] of Object.entries(state[domain] ?? {})) {
      if (Array.isArray(rows)) tables[name] = JSON.stringify(rows);
    }
    const snap = { tables };
    if (domain === 'settings') {
      snap.kv = {
        account_settings: clone(state.settings?.account_settings ?? {}),
        user_settings: clone(state.user?.settings ?? {}),
      };
      snap.title = state.account?.title ?? null;
    }
    saved[domain] = snap;
  }

  function kvCurrent(key) {
    return key === 'user_settings' ? state.user?.settings : state.settings?.account_settings;
  }

  /* Патч домена: только то, что отличается от сохранённого.
     sent — что пометить сохранённым, если запрос пройдёт. */
  function buildPatch(domain) {
    const patch = {};
    const sent = { tables: {}, kv: {}, title: undefined };
    const snap = saved[domain] ?? { tables: {} };

    for (const [name, rows] of Object.entries(state[domain] ?? {})) {
      if (!Array.isArray(rows)) continue;
      const json = JSON.stringify(rows);
      if (json !== snap.tables[name]) {
        patch[name] = JSON.parse(json);
        sent.tables[name] = json;
      }
    }

    if (domain === 'settings') {
      for (const key of KV_KEYS) {
        const cur = kvCurrent(key) ?? {};
        const diff = kvDiff(snap.kv?.[key], cur);
        if (!isEmpty(diff)) {
          patch[key] = diff;
          sent.kv[key] = clone(cur);
        }
      }
      const title = state.account?.title ?? null;
      if (title !== snap.title && title) {
        patch.account = { title };
        sent.title = title;
      }
    }
    return { patch, sent };
  }

  function markSent(domain, sent) {
    const snap = saved[domain] ?? (saved[domain] = { tables: {} });
    Object.assign(snap.tables, sent.tables);
    if (domain === 'settings') {
      snap.kv = { ...(snap.kv ?? {}), ...sent.kv };
      if (sent.title !== undefined) snap.title = sent.title;
    }
  }

  /* База возвращает записанные таблицы целиком, со значениями по умолчанию для
     колонок, которых не было в патче. Подставляем их в состояние, чтобы движок
     видел то же, что лежит в базе. Если за время запроса таблицу снова изменили,
     оставляем локальную версию: она уйдёт следующим сохранением. */
  function acceptServerTables(domain, sent, tables) {
    if (!tables) return;
    let replaced = false;
    for (const [name, rows] of Object.entries(tables)) {
      if (!Array.isArray(rows) || !(name in sent.tables)) continue;
      const local = JSON.stringify(state[domain]?.[name] ?? null);
      if (local !== sent.tables[name]) continue;
      const json = JSON.stringify(rows);
      saved[domain].tables[name] = json;
      if (json !== local) {
        state[domain][name] = rows;
        replaced = true;
      }
    }
    if (replaced) {
      config = null;
      emit('change', { domain, fromServer: true });
    }
  }

  /* ------------------------------------------------ статус */

  function status() {
    if (DOMAINS.some(d => errors[d]) || familyOperations.some(o => o.error)) return 'error';
    if (DOMAINS.some(d => inflight[d]) || familyRunning) return 'saving';
    if (DOMAINS.some(d => timers[d]) || deferred.size || familyNeedsRefresh) return 'pending';
    return 'saved';
  }

  function emitStatus() {
    emit('status', { status: status(), errors: { ...errors } });
  }

  /* ------------------------------------------------ загрузка */

  function applyLoaded(data) {
    if (!data || typeof data !== 'object') throw new Error('База вернула пустое состояние');
    // Без справочников приложение работать не может: настройки, валюты, этапы — всё там
    const empty = ['setting_defaults', 'currencies', 'allocation_stages'].filter(n => !data.ref?.[n]?.length);
    if (empty.length) {
      throw new Error(`База вернула пустые справочники (${empty.map(n => 'ref_' + n).join(', ')}). `
        + 'Обычно это значит, что у таблиц включён RLS без политики чтения: выполните 002_api.sql заново.');
    }
    state = data;
    const nextHistoryKey=`${state.user?.id??''}:${state.account?.id??''}`;
    if(nextHistoryKey!==historyKey){
      historyKey=nextHistoryKey;pendingHistory=null;
      const stored=state.account?localPlanData(state,'history',historyStorage).read():[];
      historyEntries=stored.filter(entry=>!entry.undone);
      if(historyEntries.length!==stored.length)persistHistory();
    }
    editingDomain = null;
    deferred.clear();
    for (const d of DOMAINS) {
      state[d] = state[d] ?? {};
      snapshotDomain(d);
    }
    config = null;
  }

  async function load({ title } = {}) {
    // параметр передаём всегда: PostgREST ищет функцию по именам аргументов, и вызов
    // без параметров он у bootstrap_user(p_title) не находит — «not found in the schema cache»
    const { data, error } = await client.rpc('bootstrap_user', { p_title: title || 'Мой план' });
    if (error) throw toError(error, 'Не удалось загрузить план');
    applyLoaded(data);
    emit('loaded', { state });
    return state;
  }

  /* Перечитать всё из базы. Несохранённые правки теряются, поэтому сначала flush. */
  async function reload() {
    await flush();
    const { data, error } = await client.rpc('state_get', { p_account: state?.account?.id ?? null });
    if (error) throw toError(error, 'Не удалось перечитать план');
    applyLoaded(data);
    emit('change', { domain: null });
    return state;
  }

  /* Открыть другой план, к которому есть доступ. Несохранённое сначала уходит в базу. */
  async function switchAccount(accountId) {
    if(undoRunning)throw new Error('Дождитесь завершения отмены');
    if (!accountId) return state;
    const request = ++accountRequest;
    // Нажатие на текущий план отменяет ещё не завершившийся переход в другой.
    if (accountId === state?.account?.id) return state;
    try {
      await flush();
      if (request !== accountRequest) return state;
      let response;
      for (let attempt = 0; attempt < 2; attempt++) {
        try { response = await client.rpc('state_get', { p_account: accountId }); }
        catch (error) { response = { error }; }
        if (request !== accountRequest) return state;
        const error = response.error;
        const networkFailure = /load failed|failed to fetch|networkerror|network request failed|fetch failed/i.test(error?.message ?? '');
        if (!networkFailure) break;
        if (attempt === 1) {
          const unavailable = new Error('Не удалось загрузить план. Проверьте подключение и выберите план ещё раз.');
          unavailable.code = 'NETWORK_ERROR';
          unavailable.cause = error;
          throw unavailable;
        }
      }
      if (response.error) throw toError(response.error, 'Не удалось открыть план');
      if (response.data?.account?.id !== accountId) throw new Error('Не удалось открыть выбранный план. Попробуйте ещё раз.');
      applyLoaded(response.data);
    } catch (error) {
      if (request !== accountRequest) return state;
      throw error;
    }
    emit('loaded', { state });
    emit('change', { domain: null });
    return state;
  }

  /* Перечитать один домен после конфликта */
  async function reloadDomain(domain) {
    const { data, error } = await client.rpc('state_get', { p_account: state.account.id });
    if (error) throw toError(error, 'Не удалось перечитать план');
    state[domain] = data[domain] ?? {};
    state.versions = { ...(state.versions ?? {}), [domain]: data.versions?.[domain] ?? 0 };
    if (domain === 'settings') {
      state.account = data.account;
      state.accounts = data.accounts;
    }
    config = null;
    snapshotDomain(domain);
  }

  /* ------------------------------------------------ сохранение */

  function schedule(domain) {
    if (timers[domain]) clearTimer(timers[domain]);
    timers[domain] = null;
    if (editingDomain === domain) {
      deferred.add(domain);
      emitStatus();
      return;
    }
    deferred.delete(domain);
    timers[domain] = setTimer(() => { timers[domain] = null; save(domain); }, debounceMs);
    emitStatus();
  }

  async function save(domain) {
    deferred.delete(domain);
    if (timers[domain]) { clearTimer(timers[domain]); timers[domain] = null; }
    if (inflight[domain]) { again[domain] = true; return inflight[domain]; }

    const { patch, sent } = buildPatch(domain);
    if (isEmpty(patch)) {
      errors[domain] = null;
      emitStatus();
      return;
    }

    inflight[domain] = (async () => {
      const { data, error, status: http } = await client.rpc('state_save', {
        p_domain: domain,
        p_patch: patch,
        p_account: state.account.id,
        p_version: state.versions?.[domain] ?? null,
      });

      if (!error) {
        errors[domain] = null;
        markSent(domain, sent);
        if (data?.version != null) state.versions = { ...(state.versions ?? {}), [domain]: data.version };
        acceptServerTables(domain, sent, data?.tables);
        const member = state.family_private?.membership;
        if (domain !== 'facts' && state.account.can_edit && (state.family_source_connected || member?.active && member.source_account_id === state.account.id) && client.functions?.invoke) {
          familyNeedsRefresh = true;
          scheduleFamilyForecast();
        }
        return;
      }

      if (isConflict(error, http)) {
        if(undoRunning)undoConflict=true;
        again[domain] = false;
        errors[domain] = null;
        try {
          await reloadDomain(domain);
          emit('conflict', { domain });
          emit('change', { domain });
        } catch (e) {
          errors[domain] = toError(e, 'Не удалось перечитать план');
          emit('error', { domain, error: errors[domain] });
        }
        return;
      }

      errors[domain] = toError(error, 'Не удалось сохранить');
      emit('error', { domain, error: errors[domain] });
    })();
    emitStatus();

    try {
      await inflight[domain];
    } finally {
      inflight[domain] = null;
      if (again[domain]) {
        again[domain] = false;
        await save(domain);
      } else {
        emitStatus();
      }
    }
  }

  /* Отправить всё, что ждёт, и дождаться ответа (перед уходом со страницы, перед reload) */
  async function flushDomains() {
    await Promise.all(DOMAINS.map(d => (timers[d] || deferred.has(d) || inflight[d] || errors[d]) ? save(d) : null));
  }

  async function flush() {
    finishHistory();
    await flushDomains();
    if (familyNeedsRefresh && !DOMAINS.some(d => errors[d])) await refreshFamilyForecast();
    await familyTail.catch(() => {});
    for (const operation of [...familyOperations]) if (operation.error) await enqueueFamily(operation);
  }

  function hasPending() {
    return DOMAINS.some(d => timers[d] || inflight[d] || errors[d]) || deferred.size > 0 || familyOperations.length > 0 || familyNeedsRefresh;
  }

  /* ------------------------------------------------ изменения */

  function beginEditing(domain) {
    requireDomain(domain);
    if (editingDomain === domain) return;
    endEditing();
    editingDomain = domain;
    if (timers[domain]) {
      clearTimer(timers[domain]);
      timers[domain] = null;
      deferred.add(domain);
    }
  }

  function endEditing() {
    const domain = editingDomain;
    editingDomain = null;
    if (domain && deferred.has(domain)) schedule(domain);
    if (familyNeedsRefresh) scheduleFamilyForecast();
  }

  function update(domain, mutate, options = {}) {
    requireState();
    requireDomain(domain);
    if(undoRunning&&!historyMuted&&options.history!==false)throw new Error('Дождитесь завершения отмены');
    if (domain !== 'settings' && !state.account?.can_edit) {
      throw new Error('У вас доступ только на просмотр этого плана');
    }
    const before = JSON.stringify(state[domain]);
    if(options.history!==false)beginHistory();
    mutate(state[domain], state);
    if (JSON.stringify(state[domain]) === before) return false;
    config = null;
    emit('change', { domain });
    schedule(domain);
    return true;
  }

  /* Настройка по ключу. Область (план или пользователь) берётся из справочника.
     null или undefined — удалить своё значение и вернуться к умолчанию. */
  function setSetting(key, value) {
    if(undoRunning&&!historyMuted)throw new Error('Дождитесь завершения отмены');
    requireState();
    const def = (state.ref?.setting_defaults ?? []).find(d => d.key === key);
    if (!def) throw new Error(`Неизвестная настройка: ${key}`);
    if (def.scope === 'account' && !state.account?.can_edit) {
      throw new Error('У вас доступ только на просмотр этого плана');
    }
    const target = def.scope === 'user'
      ? (state.user.settings = state.user.settings ?? {})
      : (state.settings.account_settings = state.settings.account_settings ?? {});
    if (value === null || value === undefined) {
      if (!Object.hasOwn(target, key)) return false;
    } else if (JSON.stringify(target[key]) === JSON.stringify(value)) return false;
    beginHistory();
    if (value === null || value === undefined) delete target[key];
    else target[key] = value;
    if (def.scope === 'account' && (key === 'base_currency' || key === 'calendar_code')) {
      state.account[key] = value ?? def.value;
    }
    config = null;
    emit('change', { domain: 'settings' });
    schedule('settings');
  }

  function setAccountTitle(title) {
    if(undoRunning&&!historyMuted)throw new Error('Дождитесь завершения отмены');
    requireState();
    const t = String(title ?? '').trim();
    if (!t) return;
    if (!state.account?.can_edit) throw new Error('У вас доступ только на просмотр этого плана');
    if (t === state.account.title) return false;
    beginHistory();
    state.account.title = t;
    const row = state.accounts?.find(a => a.id === state.account.id);
    if (row) row.title = t;
    emit('change', { domain: 'settings' });
    schedule('settings');
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // Публичные курсы доступны читателю без записи в БД и изменения прав плана.
  function setCurrentFx(value) {
    requireState();
    state.current_fx = value;
    config = null;
    emit('change', { domain: null, fromServer: true });
  }

  function enqueueFamily(operation) {
    if (operation.queued) return operation.promise;
    operation.queued = true;
    const removeOperation = () => {
      const index = familyOperations.indexOf(operation);
      if (index >= 0) familyOperations.splice(index, 1);
    };
    const task = familyTail.catch(() => {}).then(async () => {
      familyRunning = true;
      operation.error = null;
      emitStatus();
      try {
        await flushDomains();
        if (DOMAINS.some(d => timers[d] || inflight[d] || errors[d])) throw new Error('Сначала сохраните изменения личного плана');
        let result;
        if (operation.forecast) {
          familyNeedsRefresh = false;
          if (familyRefreshTimer) { clearTimer(familyRefreshTimer); familyRefreshTimer = null; }
          if (!client.functions?.invoke) throw new Error('Серверный расчёт семьи недоступен');
          const { data, error } = await client.functions.invoke('family-worker', { body: {source_account_id:operation.sourceId} });
          if (error || data?.errors?.length) throw toError(error, 'Не удалось обновить семейный прогноз');
          result = data;
        } else {
          operation.version ??= state.family?.id === operation.familyId ? state.family.version : null;
          const { data, error } = await client.rpc('family_command', { p_action: operation.action, p_family: operation.familyId,
            p_payload: operation.payload, p_version: operation.version, p_request: operation.requestId });
          if (error) throw toError(error, 'Не удалось сохранить семейный план');
          result = data;
          if (['rule','override','invite'].includes(operation.action) && client.functions?.invoke) {
            try {
              const refreshed = await client.functions.invoke('family-worker', { body:{source_account_id:operation.payload.source_account_id??null} });
              if (refreshed.error || refreshed.data?.errors?.length) result.warning = 'Изменения сохранены. Не удалось обновить прогноз — повторите обновление позже.';
            } catch { result.warning = 'Изменения сохранены. Прогноз пока не обновился.'; }
          }
        }
        const targetAccount = result?.return_account_id ?? operation.accountId;
        const { data, error } = await client.rpc('state_get', { p_account: targetAccount });
        if (error) throw toError(error, 'Изменения отправлены, но не удалось перечитать план. Повторите сохранение');
        if (state.account.id === operation.accountId) {
          // Фоновый прогноз не должен подменять ещё не отправленные правки
          // или уничтожать текст в поле, которое сейчас редактируют.
          if (operation.background && (editingDomain || deferred.size || DOMAINS.some(d => timers[d] || inflight[d] || errors[d]))) {
            familyNeedsRefresh = true;
          } else {
            applyLoaded(data);
            emit(targetAccount !== operation.accountId ? 'loaded' : 'change', { domain: null, fromServer: Boolean(operation.background) });
          }
        }
        removeOperation();
        return result;
      } catch (e) {
        if (operation.forecast || /^(PT4|PGRST|[0-9A-Z]{5}$)/.test(e.code ?? '')) {
          removeOperation();
          if (e.code === 'PT409') {
            const { data, error } = await client.rpc('state_get', { p_account: operation.accountId });
            if (!error && state.account.id === operation.accountId) { applyLoaded(data); emit('change', { domain: null }); }
          }
        } else operation.error = e;
        throw e;
      } finally {
        familyRunning = false; operation.queued = false;
        if (operation === pendingForecast) pendingForecast = null;
        if (familyNeedsRefresh) scheduleFamilyForecast();
        emitStatus();
      }
    });
    familyTail = task;
    operation.promise = task;
    return task;
  }

  function familyCommand(action, payload = {}, { familyId = state?.family_connection?.id ?? state?.family?.id ?? null,
    version, requestId = crypto.randomUUID() } = {}) {
    requireState();
    const operation = { action, payload: clone(payload), familyId, version, requestId, accountId: state.account.id };
    familyOperations.push(operation);
    return enqueueFamily(operation);
  }

  function refreshFamilyForecast({ background = false } = {}) {
    requireState();
    if (pendingForecast) return pendingForecast.promise;
    const operation = { forecast: true, background, accountId: state.account.id,
      sourceId: state.account.plan_kind==='personal'&&state.family_source_connected?state.account.id:null };
    pendingForecast = operation;
    familyOperations.push(operation);
    return enqueueFamily(operation);
  }

  function scheduleFamilyForecast() {
    if (editingDomain || familyRefreshTimer || pendingForecast || DOMAINS.some(d => errors[d])) return;
    familyRefreshTimer = setTimer(() => {
      familyRefreshTimer = null;
      if (editingDomain) return;
      refreshFamilyForecast({ background: true }).catch(error => emit('error', { domain:'family', error }));
    },500);
  }

  async function familyHistory(page = 1, { refresh = false } = {}) {
    const family = state.family;
    if (!family) return;
    const request = ++historyRequest;
    family.history_loading = true;
    emit('change', { domain: null });
    try {
      const { data, error } = await client.rpc('family_history_page', { p_family: family.id,
        p_page: page, p_anchor: refresh ? null : family.audit_anchor ?? null });
      if (error) throw toError(error, 'Не удалось загрузить историю');
      if (state.family !== family || request !== historyRequest) return;
      Object.assign(family, { audit: data.items, audit_page: data.page, audit_pages: data.pages,
        audit_total: data.total, audit_anchor: data.anchor });
    } finally {
      if (state.family === family && request === historyRequest) {
        family.history_loading = false;
        emit('change', { domain: null });
      }
    }
  }

  return {
    get state() { return state; },
    get historyBusy(){return undoRunning;},
    get historyPersistent(){return historyPersistent;},
    history,undoHistory,withoutHistory,
    lastHistory(){return historyEntries[0]??null;},
    config: currentConfig, plan,
    status,
    load, reload, switchAccount, update, setSetting, setAccountTitle, setCurrentFx,
    save, flush, hasPending, subscribe, beginEditing, endEditing, familyCommand, refreshFamilyForecast, familyHistory,
  };
}

/* Ошибка Supabase → Error с понятным текстом; исходная — в cause */
export function toError(err, fallback) {
  if (err instanceof Error) return err;
  let msg = err?.message || fallback || 'Ошибка';
  // частая причина на новой базе: SQL выполнен, но PostgREST ещё не перечитал схему
  if (/schema cache/i.test(msg)) {
    msg += '. Похоже, в этой базе не выполнен 002_api.sql — либо PostgREST не перечитал схему.'
      + ' Выполните в SQL Editor: notify pgrst, \'reload schema\';';
  }
  const e = new Error(msg);
  e.code = err?.code;
  e.details = err?.details;
  e.cause = err;
  return e;
}
