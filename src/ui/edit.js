/* ---------------------------------------------------------------------
   edit.js — правка данных прямо в разметке.

   Поле с атрибутами data-edit и data-key само знает, какую строку какой
   таблицы оно меняет, поэтому вкладкам не нужны свои обработчики:

     <input data-edit="income|periods|income_net" data-key='{"id":"2027-01-1"}' data-type="money">
     <button data-add="expenses|expense_categories" data-row='{"title":"Новая"}'>
     <button data-del="expenses|expense_categories" data-key='{"id":"cat-life"}' data-confirm="Удалить категорию?">

   data-type: money, number, int, text, date, monthday, bool, json.
     monthday — одно поле даты пишет день и месяц строки (и год, если праздник разовый). Пустое число — null.
   data-remove-when="0" удаляет строку, когда в поле вписали это значение
   (так работают ручные правки: вернули плановую сумму — правка исчезла).

   Удаление уносит зависимые строки: у категории — её статьи и правки, у цели —
   этапы, циклы, движения и ручные суммы, у года плана — его график и выплаты.
   Иначе база отклонит патч: там те же связи описаны внешними ключами.

   Своя сумма вместо расчёта: вписали отпускные руками — отпуск помечается
   pay_manual, и вернуть расчёт можно ссылкой «подставить по формуле».

   Правка этапа или траты, созданных шаблоном, ставит им user_edited: с этого
   момента повторяющееся накопление и праздники их не перезаписывают.

   Перевод между целями — это пара движений с общим ключом transfer:… . Правка
   даты, суммы или названия одной стороны переносится на вторую, удаление одной
   удаляет обе.
--------------------------------------------------------------------- */

import { rebuildFuture } from '../engine/debts.js';
import { revealAddedRow } from './navigation.js';
import {attachDateFields} from './date-field.js';

const DEPENDENTS = {
  'expenses|expense_categories': [
    ['expenses', 'expense_items', 'category_id'],
    ['expenses', 'expense_period_overrides', 'category_id'],
    ['facts', 'expense_facts', 'category_id'],
  ],
  'income|periods': [
    ['expenses', 'expense_period_overrides', 'period_id'],
    ['savings', 'savings_period_overrides', 'period_id'],
    ['debts', 'credit_payment_overrides', 'period_id'],
    ['debts', 'installment_period_overrides', 'period_id'],
  ],
  'income|plan_years': [['income', 'payout_slots', 'year']],   // выплаты года уносятся отдельно, вместе с их ручными суммами
  'income|tax_scales': [['income', 'tax_brackets', 'scale_id']],
  'debts|credit_cards': [
    ['debts', 'credit_card_ops', 'card_id'],
    ['debts', 'credit_payment_overrides', 'card_id'],
  ],
  'debts|installments': [['debts', 'installment_payments', 'installment_id'], ['debts', 'installment_period_overrides', 'installment_id']],
  'savings|goals': [
    ['savings', 'goal_milestones', 'goal_id'],
    ['savings', 'goal_cycles', 'goal_id'],
    ['savings', 'goal_transactions', 'goal_id'],
    ['savings', 'savings_period_overrides', 'goal_id'],
    ['gifts', 'gift_events', 'goal_id'],
  ],
  'savings|goal_cycles': [
    ['savings', 'goal_cycle_skips', 'cycle_id'],
    ['savings', 'goal_milestones', 'source_ref'],
    ['savings', 'goal_transactions', 'source_ref'],
  ],
  'gifts|gift_events': [
    ['gifts', 'gift_event_amounts', 'event_id'],
    ['savings', 'goal_milestones', 'source_ref'],
    ['savings', 'goal_transactions', 'source_ref'],
  ],
};

let seq = 0;
export function uid(prefix = 'row') {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

const matches = (row, key) => Object.entries(key).every(([k, v]) => String(row[k]) === String(v));

export function findRow(state, domain, table, key) {
  return (state[domain]?.[table] ?? []).find(r => matches(r, key)) ?? null;
}

export function readValue(el, fmt) {
  const type = el.dataset.type || 'text';
  if (type === 'bool') return el.checked;
  const raw = el.value;
  if (type === 'money' || type === 'number' || type === 'int') {
    if (String(raw).trim() === '') return el.dataset.empty === 'null' ? null : 0;
    const n = type === 'money' ? fmt.parseMoney(raw) : fmt.parseNumber(raw);
    if (n === null) return undefined;                 // не число — значение не меняем
    return type === 'int' ? Math.round(n) : n;
  }
  if (type === 'json') { try { return JSON.parse(raw); } catch { return undefined; } }
  if (type === 'date' || type === 'monthday') return raw || null;
  if (type === 'ref') return raw || null;   // ссылка на строку: пусто — это null, а не ''
  return raw;
}

/* true — изменено, null — осталось прежним, false — невалидное поле. */
export function applyEdit(store, el, fmt) {
  if (el.disabled || el.validity?.badInput) return false;
  const [domain, table, column] = el.dataset.edit.split('|');
  const key = JSON.parse(el.dataset.key || '{}');
  const defaults = JSON.parse(el.dataset.defaults || '{}');
  const value = readValue(el, fmt);
  if (value === undefined) return false;
  const existing = findRow(store.state, domain, table, key);
  const remove = el.dataset.removeWhen !== undefined && String(value) === el.dataset.removeWhen;
  if (!existing && remove) return null;
  if (el.dataset.type === 'monthday') {
    if (!value) return null;
    const [y, m, day] = String(value).split('-').map(Number);
    if (existing && Number(existing.day) === day && Number(existing.month) === m
      && (existing.repeat_kind !== 'once' || Number(existing.base_year) === y)) return null;
  } else if (existing && !remove) {
    const previous = readValue({ dataset: el.dataset, value: existing[column] ?? '', checked: Boolean(existing[column]) }, fmt);
    if (JSON.stringify(previous) === JSON.stringify(value)) return null;
  } else if (!existing && typeof el.defaultValue === 'string') {
    const initial = readValue({ dataset: el.dataset, value: el.defaultValue, checked: el.defaultChecked }, fmt);
    if (JSON.stringify(initial) === JSON.stringify(value)) return null;
  }
  if (domain === 'expenses' && ['expense_categories', 'expense_items'].includes(table) && column === 'percent_value'
    && (!Number.isFinite(value) || value < 0 || value > 100)) {
    throw new Error('Процент от выплаты должен быть от 0 до 100');
  }
  if (domain === 'debts' && ['installment_period_overrides','credit_payment_overrides'].includes(table)
    && (!Number.isFinite(value)||value<0)) throw new Error('Введите неотрицательную сумму погашения');

  store.update(domain, d => {
    const rows = d[table] ?? (d[table] = []);
    let row = rows.find(r => matches(r, key));
    if (!row) {
      if (el.dataset.removeWhen !== undefined && String(value) === el.dataset.removeWhen) return;
      row = { ...key, ...defaults };
      rows.push(row);
    }
    // одно поле даты вместо дня и месяца: у разового праздника запоминаем и год
    if (el.dataset.type === 'monthday') {
      if (!value) return;
      const [y, m, dd] = String(value).split('-').map(Number);
      row.day = dd;
      row.month = m;
      if (row.repeat_kind === 'once') row.base_year = y;
      return;
    }
    row[column] = value;
    if (domain === 'income' && table === 'periods' && column === 'income_net') row.income_manual = true;
    if (domain === 'income' && table === 'vacations' && column === 'pay_amount') row.pay_manual = true;
    if (domain === 'debts' && table === 'installment_payments' && ['amount', 'pay_date'].includes(column)) {
      row.manual_fields = [...new Set([...(row.manual_fields ?? []), column])];
    }
    /* Этап или трату, созданные шаблоном, правка закрепляет: с этого момента
       повторяющееся накопление и праздники это вхождение не перезаписывают. */
    if (domain === 'savings' && (table === 'goal_milestones' || table === 'goal_transactions')
      && row.source && row.source !== 'manual') {
      row.user_edited = true;
    }
    if (el.dataset.removeWhen !== undefined && String(value) === el.dataset.removeWhen) {
      rows.splice(rows.indexOf(row), 1);
    }
  });
  return true;
}

export function addRow(store, domain, table, row) {
  store.update(domain, d => {
    const rows = d[table] ?? (d[table] = []);
    rows.push(row);
  });
  return row;
}

/* Обе стороны перевода: пара движений с одинаковым occurrence_key */
function transferPair(state, tx) {
  const key = tx?.occurrence_key;
  if (!key || !String(key).startsWith('transfer:')) return [];
  return (state.savings?.goal_transactions ?? []).filter(t => t.occurrence_key === key);
}

/* Поправили одну сторону перевода — вторая должна совпасть */
export function syncTransfer(store, tx) {
  const pair = transferPair(store.state, tx);
  if (pair.length < 2) return;
  store.update('savings', d => {
    for (const other of d.goal_transactions.filter(t => t.occurrence_key === tx.occurrence_key && t.id !== tx.id)) {
      other.date = tx.date;
      other.amount = tx.amount;
      other.title = tx.title;
    }
  });
}

export function deleteRow(store, domain, table, key) {
  const state = store.state;
  const row = findRow(state, domain, table, key);
  if(domain==='savings'&&['goal_milestones','goal_cycles'].includes(table)){
    const ids=new Set(table==='goal_milestones'?[row?.id]:(state.savings.goal_milestones??[]).filter(m=>m.source_ref===row?.id).map(m=>m.id));
    if((state.savings.goal_transactions??[]).some(t=>t.purpose==='goal'&&ids.has(t.milestone_id)))
      throw new Error('К этапу привязаны покупки. Сначала перенесите их на другой этап или измените назначение траты.');
  }
  if (domain === 'income' && table === 'sick_leaves') {
    if (!row) return;
    const ids = new Set((state.income?.periods ?? []).filter(p => p.sick_leave_id === row?.id).map(p => p.id));
    store.update('income', d => {
      d.sick_leaves = (d.sick_leaves ?? []).filter(s => !matches(s, key));
      d.periods = (d.periods ?? []).filter(p => !ids.has(p.id));
    });
    for (const [depDomain, depTable] of [['expenses', 'expense_period_overrides'], ['savings', 'savings_period_overrides'], ['debts', 'credit_payment_overrides'], ['debts','installment_period_overrides']]) {
      if ((state[depDomain]?.[depTable] ?? []).some(r => ids.has(r.period_id))) {
        store.update(depDomain, d => { d[depTable] = d[depTable].filter(r => !ids.has(r.period_id)); });
      }
    }
    return;
  }

  // перевод удаляется парой
  if (domain === 'savings' && table === 'goal_transactions') {
    const pair = transferPair(state, row);
    if (pair.length > 1) {
      const ids = new Set(pair.map(t => t.id));
      store.update('savings', d => { d.goal_transactions = d.goal_transactions.filter(t => !ids.has(t.id)); });
      return;
    }
  }

  // год плана уносит и свои выплаты со всеми их ручными суммами
  if (domain === 'income' && table === 'plan_years') {
    const year = Number(row?.year ?? key.year);
    if ((state.income?.sick_leaves ?? []).some(s => ['employer_pay_date', 'sfr_pay_date'].some(c => Number(s[c]?.slice(0, 4)) === year))) {
      store.update('income', d => {
        for (const s of d.sick_leaves ?? []) for (const c of ['employer_pay_date', 'sfr_pay_date']) {
          if (Number(s[c]?.slice(0, 4)) === year) s[c] = null;
        }
      });
    }
    for (const p of (state.income?.periods ?? []).filter(x => Number(x.year) === year)) {
      deleteRow(store, 'income', 'periods', { id: p.id });
    }
  }
  const dependents = DEPENDENTS[`${domain}|${table}`] ?? [];
  const value = row?.[Object.keys(key)[0]] ?? Object.values(key)[0];
  function removeRelated(d, depTable, depColumn) {
    if (d[depTable]) d[depTable] = d[depTable].filter(r => String(r[depColumn]) !== String(value));
  }
  for (const [depDomain, depTable, depColumn] of dependents) {
    if (depDomain === domain) continue;
    store.update(depDomain, d => {
      removeRelated(d, depTable, depColumn);
    });
  }
  store.update(domain, d => {
    if (!d[table]) return;
    // Покупка, график и ручные суммы должны исчезнуть за один пересчёт.
    for (const [depDomain, depTable, depColumn] of dependents) {
      if (depDomain === domain) removeRelated(d, depTable, depColumn);
    }
    if (domain === 'income' && table === 'periods' && row?.sick_leave_id) {
      const s = d.sick_leaves?.find(s => s.id === row.sick_leave_id);
      if (s) s[`${row.sick_payer}_pay_date`] = null;
    }
    d[table] = d[table].filter(r => !matches(r, key));
  });
}

/* Параметры покупки поменялись — график будущих платежей пересобирается */
const SCHEDULE_FIELDS = new Set(['total', 'parts', 'every_n', 'period_unit', 'first_date']);

/* Обработчики на контейнере: одна установка на всё приложение */
export function attachEditing(container, store, getCtx, onError) {
  const run = fn => { try { fn(); } catch (e) { onError(e); } };
  attachDateFields(container,el=>run(()=>applyEdit(store,el,getCtx().fmt)));
  container.addEventListener('focusin', ev => {
    const el = ev.target.closest('[data-edit],[data-setting],[data-account-title]');
    if (el && !el.disabled) store.beginEditing?.(el.dataset.edit?.split('|')[0] ?? 'settings');
  });
  container.addEventListener('focusout', ev => {
    if (ev.target.closest('[data-edit],[data-setting],[data-account-title]')) store.endEditing?.();
  });

  container.addEventListener('change', ev => {
    const el = ev.target.closest('[data-edit]');
    if (!el) return;
    run(() => {
      const ctx = getCtx();
      const changed = applyEdit(store, el, ctx.fmt);
      if (changed === false) { el.classList.add('bad-value'); return; }
      el.classList.remove('bad-value');
      if (changed !== true) return;
      const [domain, table, column] = el.dataset.edit.split('|');
      const key = JSON.parse(el.dataset.key || '{}');

      if (domain === 'savings' && table === 'goal_transactions') {
        const tx = findRow(store.state, domain, table, key);
        if (tx) syncTransfer(store, tx);
      }
      if (domain === 'debts' && table === 'installments' && SCHEDULE_FIELDS.has(column)) {
        const inst = findRow(store.state, domain, table, key);
        if (inst) {
          const units = ctx.cfg.list('period_units');
          store.update('debts', d => {
            const others = (d.installment_payments ?? []).filter(p => p.installment_id !== inst.id);
            d.installment_payments = [...others, ...rebuildFuture(inst, d.installment_payments ?? [], ctx.today, units)];
          });
        }
      }
    });
  });

  container.addEventListener('click', ev => {
    const add = ev.target.closest('[data-add]');
    if (add) {
      const [domain, table] = add.dataset.add.split('|');
      const row = JSON.parse(add.dataset.row || '{}');
      run(() => {
        revealAddedRow(getCtx(), domain, table, row);
        addRow(store, domain, table, row);
      });
      return;
    }
    const del = ev.target.closest('[data-del]');
    if (del) {
      const [domain, table] = del.dataset.del.split('|');
      const text = del.dataset.confirm;
      if (text && !window.confirm(text)) return;
      run(() => deleteRow(store, domain, table, JSON.parse(del.dataset.key || '{}')));
    }
  });

  container.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && ev.target.matches('input:not([type=checkbox]):not([type=date])')) ev.target.blur();
  });
}
