/* Кредиты: карты, операции и погашение по плану */

import { esc, card, table, input, select, addButton, delButton, pill } from './dom.js';
import { uid } from './edit.js';
import { cardForecast } from '../engine/allocation.js';
import { cycleStatus } from '../engine/debts.js';
import { archiveToggle, partitionCardOps } from './debt-archive.js';

export const code = 'credits';
export const title = () => 'Кредиты';

const STATUS = { on_time: ['в срок', 'ok'], late: ['позже срока', 'danger'], beyond_plan: ['срок за пределами плана', 'warn'], unpaid: ['не погашен к сроку', 'danger'] };

/* Прогресс погашения: сколько из набранного в текущем льготном периоде уже отдано */
function repayment(card_, ops, fcState, today) {
  if (!fcState.cycleStart || fcState.debt <= 0.5) return { pct: 100, spent: 0, paid: 0 };
  const spent = ops
    .filter(o => o.card_id === card_.id && o.kind === 'spend' && o.op_date >= fcState.cycleStart && o.op_date <= today)
    .reduce((s, o) => s + Math.abs(Number(o.amount) || 0), 0);
  const paid = Math.max(0, spent - fcState.debt);
  return { pct: spent > 0 ? Math.round(paid / spent * 100) : 0, spent, paid };
}

export function render(ctx) {
  const { state, fmt, canEdit, sim, ui } = ctx;
  const cards = (state.debts?.credit_cards ?? []).slice().sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
  const ops = state.debts?.credit_card_ops ?? [];
  const currencies = [ctx.cfg.get('base_currency'), ...(ctx.cfg.get('extra_currencies') ?? [])].map(c => ({ value: c, label: c }));

  const body = cards.map(c => {
    const fc = cardForecast(sim, c, ops, ctx.today);
    const status = fc.state.debt <= 0.5
      ? pill('долга нет', 'ok')
      : fc.cycle?.closed
        ? pill(`закроется ${fmt.date(fc.cycle.closed)} — ${fc.cycle.closed <= fc.cycle.deadline ? 'в срок' : 'позже срока'}`, fc.cycle.closed <= fc.cycle.deadline ? 'ok' : 'danger')
        : pill(`не успевает закрыться до ${fmt.date(fc.state.deadline)}`, 'danger');
    const open = ui.open.has(`card:${c.id}`);
    const archiveKey = `archive:credit:${c.id}`;
    const showArchive = ui.open.has(archiveKey);
    const own = ops.filter(o => o.card_id === c.id);
    const {active, archived} = partitionCardOps(own, fc.state, ctx.today);
    const opRow = o => `<div class="item-row op-row">
      ${input({ edit: 'debts|credit_card_ops|op_date', key: { id: o.id }, value: o.op_date, type: 'date', disabled: !canEdit })}
      ${input({ edit: 'debts|credit_card_ops|title', key: { id: o.id }, value: o.title, placeholder: 'Название операции', disabled: !canEdit })}
      ${select({ edit: 'debts|credit_card_ops|kind', key: { id: o.id }, value: o.kind, disabled: !canEdit,
        options: [{ value: 'spend', label: 'трата' }, { value: 'payment', label: 'погашение вне плана' }] })}
      ${input({ edit: 'debts|credit_card_ops|amount', key: { id: o.id }, value: o.amount, type: 'money', disabled: !canEdit })}
      ${canEdit ? delButton({ domain: 'debts', table: 'credit_card_ops', key: { id: o.id },
        label: o.kind === 'spend' ? 'Удалить покупку' : 'Удалить погашение', cls: 'ghost small danger-text',
        confirm: `Удалить ${o.kind === 'spend' ? 'покупку' : 'погашение'}${o.title ? ` «${o.title}»` : ''} от ${fmt.date(o.op_date)} на ${fmt.money(o.amount, c.currency_code)}? План погашения карты пересчитается.` }) : ''}
    </div>`;

    const payRows = open ? sim.rows.filter(r => (r.debtPayments[c.id] ?? 0) > 0.5
      && (showArchive || r.period.pay_date > ctx.today || (fc.state.cycleStart && r.period.pay_date >= fc.state.cycleStart))).map(r => `<tr>
      <td>${esc(fmt.date(r.period.pay_date))}</td>
      <td class="num">${esc(fmt.money(r.cardBefore[c.id]?.debt ?? 0, c.currency_code))}</td>
      <td class="num">${esc(fmt.money(r.debtPayments[c.id]))}</td>
      <td>${esc(r.cardBefore[c.id]?.deadline ? fmt.date(r.cardBefore[c.id].deadline) : '')}</td></tr>`) : [];

    const cycles = (sim.cardCycles[c.id] ?? []).filter(cy => open && (showArchive || !cy.closed || cy.closed > ctx.today)).map(cy => {
      const [label, cls] = STATUS[cycleStatus(cy, sim.planEnd)];
      return `<tr><td>${esc(fmt.date(cy.start))}</td><td>${esc(fmt.date(cy.deadline))}</td>
        <td>${cy.closed ? esc(fmt.date(cy.closed)) : '—'}</td><td>${pill(label, cls)}</td></tr>`;
    });

    const rep = repayment(c, ops, fc.state, ctx.today);
    return card({
      body: `
        <div class="row between wrap" style="gap:10px;">
          <div style="flex:2;min-width:180px;">${input({ edit: 'debts|credit_cards|title', key: { id: c.id }, value: c.title, placeholder: 'Название карты', disabled: !canEdit })}</div>
          <div style="width:150px;">${input({ edit: 'debts|credit_cards|credit_limit', key: { id: c.id }, value: c.credit_limit, type: 'money', placeholder: 'Лимит', disabled: !canEdit })}</div>
          <div style="width:170px;">${input({ edit: 'debts|credit_cards|grace_days', key: { id: c.id }, value: c.grace_days, type: 'int', placeholder: 'Льготный период, дней', disabled: !canEdit })}</div>
          <div style="width:110px;">${select({ edit: 'debts|credit_cards|currency_code', key: { id: c.id }, value: c.currency_code, options: currencies, disabled: !canEdit })}</div>
          ${canEdit ? delButton({ domain: 'debts', table: 'credit_cards', key: { id: c.id }, label: 'Удалить карту', cls: 'ghost small danger-text', confirm: `Удалить карту «${c.title}» с операциями и погашениями?` }) : ''}
        </div>
        <div class="debt-stats row wrap" style="margin-top:10px;">
          <div><div class="v num">${esc(fmt.money(fc.state.debt, c.currency_code))}</div><div class="l">долг сегодня</div></div>
          <div><div class="v num">${esc(fmt.money(Math.max(0, (Number(c.credit_limit) || 0) - fc.state.debt), c.currency_code))}</div><div class="l">доступно</div></div>
          <div><div class="v">${fc.state.deadline ? esc(fmt.date(fc.state.deadline)) : '—'}</div><div class="l">погасить до</div></div>
        </div>
        <div class="progress"><i style="width:${Math.max(0, Math.min(100, rep.pct))}%"></i></div>
        <div class="small-note">${fc.state.debt > 0.5
          ? `Погашено ${esc(fmt.money(rep.paid, c.currency_code))} из ${esc(fmt.money(rep.spent, c.currency_code))} долга текущего периода`
          : 'Долг закрыт'}</div>
        <div class="row wrap" style="gap:8px;margin-top:8px;">${status}
          <button class="ghost small" data-toggle="card:${esc(c.id)}" aria-expanded="${open}">${open ? 'Свернуть' : `Операции и график${active.length ? ` (${active.length})` : ''}`}</button></div>
        ${open ? `
          <h3 class="debt-heading">Текущие и будущие операции</h3>
          ${active.map(opRow).join('') || '<p class="small-note">Нет открытых покупок и будущих операций.</p>'}
          <div class="row wrap between debt-operation-actions">
            ${canEdit ? addButton({ domain: 'debts', table: 'credit_card_ops', label: '+ операция', row: { id: uid('op'), card_id: c.id, op_date: ctx.today, amount: 0, kind: 'spend', title: '', sort_order: own.length + 1 } }) : ''}
            ${archiveToggle(archiveKey, showArchive, archived.length)}
          </div>
          ${showArchive && archived.length ? `<h3 class="debt-heading">Погашенные покупки и прошлые погашения</h3>
            <p class="small-note">Для списка покупок считаем, что первыми погашаются самые ранние траты.</p>
            ${archived.map(opRow).join('')}` : ''}
          ${payRows.length ? table({ head: ['Выплата', { title: 'Долг до', cls: 'num' }, { title: 'Погашение', cls: 'num' }, 'Срок'], rows: payRows }) : '<div class="small-note">Погашений по плану нет.</div>'}
          ${cycles.length ? table({ head: ['Период с', 'Срок', 'Закрыт', 'Статус'], rows: cycles }) : ''}
        ` : ''}`,
    });
  }).join('');

  return `
    <div class="row between wrap" style="gap:8px;">
      ${pill('Гасим так, чтобы уложиться в льготный период')}
      ${canEdit ? addButton({ domain: 'debts', table: 'credit_cards', cls: 'primary small', label: '+ карта',
        row: { id: uid('card'), title: 'Новая карта', credit_limit: 0, grace_days: 60, currency_code: ctx.cfg.get('base_currency'), sort_order: cards.length + 1 } }) : ''}
    </div>
    ${body || '<div class="card muted">Карт пока нет.</div>'}`;
}
