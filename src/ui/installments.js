/* Рассрочки: покупки, график платежей и их привязка к выплатам */

import { esc, card, table, input, select, addButton, delButton, button, pill, field } from './dom.js';
import { uid } from './edit.js';
import { buildInstallmentSchedule } from '../engine/debts.js';
import { archiveToggle, installmentStatus } from './debt-archive.js';

export const code = 'installments';
export const title = () => 'Рассрочки';

export function render(ctx) {
  const { state, fmt, canEdit, sim, ui } = ctx;
  const list = (state.debts?.installments ?? []).slice().sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
  const payments = state.debts?.installment_payments ?? [];
  const units = ctx.cfg.list('period_units').map(u => ({ value: u.code, label: u.title }));
  const entries = new Map((sim.installmentSchedule ?? []).map(p => [p.id,p]));
  const byPurchase = new Map(list.map(i => [i.id, []]));
  for (const p of payments) byPurchase.get(p.installment_id)?.push(p);
  const receivedById = new Map();
  for (const r of sim.rows) if (r.period.pay_date <= ctx.today) {
    for (const p of r.installmentDetails ?? []) {
      receivedById.set(p.installment_id, (receivedById.get(p.installment_id) ?? 0) + p.amount);
    }
  }
  const active = [], archived = [];
  const archiveKey = 'archive:installments';
  const showArchive = ui.open.has(archiveKey);
  for (const i of list) {
    const own = byPurchase.get(i.id);
    const status = installmentStatus(own, entries, ctx.today);
    // Черновик, пустой график или расхождение сумм требуют внимания.
    const done = status.sum > 0 && status.paid === own.length && Math.abs(status.sum - Number(i.total)) <= 0.5;
    (done ? archived : active).push({ i, own, ...status });
  }

  function purchaseCard({ i, own, paid, remaining, sum }) {
    const received = receivedById.get(i.id) ?? 0;
    const open = ui.open.has(`inst:${i.id}`);
    const rows = open ? own.sort((a, b) => (a.pay_date || '').localeCompare(b.pay_date || '')).map(p => {
      const allocations = entries.get(p.id)?.allocations ?? [];
      const early = allocations.filter(a => a.early).reduce((s,a) => s+a.amount,0);
      const due = Math.max(0,(Number(p.amount)||0)-early);
      const when = allocations.filter(a => !a.early).map(a => fmt.date(a.pay_date));
      return `<div class="item-row ip-row" style="grid-template-columns:1fr 1fr auto auto;align-items:center;">
      ${input({ edit: 'debts|installment_payments|pay_date', key: { id: p.id }, value: p.pay_date, type: 'date', disabled: !canEdit, cls: p.manual_fields?.includes('pay_date') ? 'own' : '' })}
      ${input({ edit: 'debts|installment_payments|amount', key: { id: p.id }, value: p.amount, type: 'money', disabled: !canEdit, cls: p.manual_fields?.includes('amount') ? 'own' : '' })}
      <span class="small-note">${esc(early > 0 ? `Досрочно ${fmt.money(early)} · к дате части ${fmt.money(due)}` : when.length ? 'из выплаты ' + when.join(', ') : 'вне плана')}</span>
      ${canEdit ? delButton({ domain: 'debts', table: 'installment_payments', key: { id: p.id },
        label: 'Удалить платёж', cls: 'ghost small danger-text',
        confirm: `Удалить только платёж на ${fmt.money(p.amount)} по рассрочке «${i.title}»? Сумма покупки останется прежней.` }) : ''}
    </div>`; }).join('') : '';
    return card({
      body: `
        <div class="installment-fields">
          ${field('Покупка', input({ edit: 'debts|installments|title', key: { id: i.id }, value: i.title, disabled: !canEdit }))}
          ${field('Сумма', input({ edit: 'debts|installments|total', key: { id: i.id }, value: i.total, type: 'money', disabled: !canEdit }))}
          ${field('Частей', input({ edit: 'debts|installments|parts', key: { id: i.id }, value: i.parts, type: 'int', disabled: !canEdit }))}
          ${field('Каждые', input({ edit: 'debts|installments|every_n', key: { id: i.id }, value: i.every_n, type: 'int', disabled: !canEdit }))}
          ${field('Единица', select({ edit: 'debts|installments|period_unit', key: { id: i.id }, value: i.period_unit, options: units, disabled: !canEdit }))}
          ${field('Первый платёж', input({ edit: 'debts|installments|first_date', key: { id: i.id }, value: i.first_date, type: 'date', disabled: !canEdit }))}
        </div>
        <div class="small-note" style="margin-top:8px;">
          Меняете сумму, число частей или периодичность — график пересобирается на будущие даты, прошедшие платежи остаются.
        </div>
        <div class="small-note" style="margin-top:4px;">
          Оплачено частей ${paid} из ${own.length}, осталось ${esc(fmt.money(remaining))}${received > 0 ? ` · из выплат уже направлено ${esc(fmt.money(received))}` : ''}
          ${Math.abs(sum - (Number(i.total) || 0)) > 0.5 ? ` · <b style="color:var(--warn);">сумма платежей ${esc(fmt.money(sum))} ≠ сумме покупки</b>` : ''}
        </div>
        <div class="row wrap debt-operation-actions">
          <button class="ghost small" data-toggle="inst:${esc(i.id)}">${open ? 'свернуть' : 'график платежей'}</button>
          ${canEdit ? button({ action: 'rebuild', value: i.id, label: 'Пересоздать график с нуля', title: 'Все платежи, включая прошедшие, будут созданы заново' }) : ''}
          ${canEdit ? delButton({ domain: 'debts', table: 'installments', key: { id: i.id },
            label: 'Удалить покупку', cls: 'ghost small danger-text debt-delete',
            confirm: `Удалить покупку «${i.title}» на ${fmt.money(i.total)} вместе с графиком и ручными суммами? План пересчитается.` }) : ''}
        </div>
        ${open ? `${rows}${canEdit ? addButton({ domain: 'debts', table: 'installment_payments', label: '+ платёж',
          row: { id: uid('ip'), installment_id: i.id, pay_date: ctx.today, amount: 0, paid: false, sort_order: own.length + 1, manual_fields: ['amount', 'pay_date'] } }) : ''}` : ''}`,
    });
  }

  const names = new Map(list.map(i => [i.id, i.title]));
  const hidden = new Set(showArchive ? [] : archived.map(({i}) => i.id));
  const schedule = [];
  for (const r of sim.rows) {
    const details = (r.installmentDetails ?? []).filter(d => !hidden.has(d.installment_id));
    if (!details.length) continue;
    schedule.push(`<tr>
      <td>${esc(fmt.date(r.period.pay_date))}</td>
      <td>${details.map(d => `${esc(names.get(d.installment_id) ?? 'Платёж')} · ${esc(fmt.date(d.date))} — ${esc(fmt.money(d.amount))}${d.early ? ' · досрочно' : ''}`).join('<br>')}</td>
      <td class="num">${esc(fmt.money(details.reduce((s,d) => s + d.amount, 0)))}</td></tr>`);
  }

  return `
    <div class="row between wrap" style="gap:8px;">
      ${pill('Платёж оплачивается из последней выплаты не позже его даты')}
      ${canEdit ? addButton({ domain: 'debts', table: 'installments', cls: 'primary small', label: '+ покупка в рассрочку',
        row: { id: uid('inst'), title: 'Новая покупка', total: 0, parts: 4, every_n: 2, period_unit: 'week', first_date: ctx.today, sort_order: list.length + 1 } }) : ''}
    </div>
    ${active.map(purchaseCard).join('') || `<div class="card muted">${archived.length ? 'Все рассрочки погашены.' : 'Рассрочек пока нет.'}</div>`}
    ${archiveToggle(archiveKey, showArchive, archived.length)}
    ${showArchive && archived.length ? `<h3>Погашенные рассрочки</h3>${archived.map(purchaseCard).join('')}` : ''}
    ${schedule.length ? card({ title: 'Общий график по выплатам', body: table({ head: ['Выплата', 'Платежи', { title: 'Итого', cls: 'num' }], rows: schedule }) }) : ''}`;
}

export function handle(ev, ctx) {
  const btn = ev.target.closest('[data-rebuild]');
  if (!btn) return false;
  const id = btn.dataset.rebuild;
  const inst = ctx.state.debts.installments.find(i => i.id === id);
  if (!window.confirm('Пересоздать график? Ручные правки платежей будут потеряны.')) return false;
  const rows = buildInstallmentSchedule(inst, ctx.cfg.list('period_units'));
  ctx.store.update('debts', d => {
    d.installment_payments = [...(d.installment_payments ?? []).filter(p => p.installment_id !== id), ...rows];
  });
  return true;
}
