/* ---------------------------------------------------------------------
   ledger.js — отдельная вкладка «История баланса копилки».

   Открывается кнопкой из карточки цели (ui.goal — какая именно), показывает
   все движения по копилке по порядку: начальный остаток, отчисления из выплат
   плана, траты, пополнения и переводы между целями — с остатком после каждого
   движения и тем, что при этом стало с этапами.
--------------------------------------------------------------------- */

import { esc, card, table, num, cell, button, pill } from './dom.js';
import { goalTabForKind } from './goal-navigation.js';
import { goalBalanceAt, goalProgressAt } from '../engine/allocation.js';
import { goalTotal } from '../engine/savings.js';

export const code = 'ledger';
export const title = () => 'История баланса';

const KIND_TITLES = { bucket: 'копилка', reserve: 'подушка', gifts: 'подарки' };
const ARCHIVE = 'ledger-archive';

const goalsOf = ctx => (ctx.state.savings?.goals ?? [])
  .slice().sort((a, b) => (a.kind_code < b.kind_code ? -1 : a.kind_code > b.kind_code ? 1 : (a.priority ?? 0) - (b.priority ?? 0)));

// В истории закрытые цели группируются сразу, независимо от ручного архива в списке целей.
function inArchive(goal, today) {
  const closed = goal.completion_snapshot?.date;
  return goal.archived || (goal.completed && (!closed || closed <= today));
}

function goalPicker(ui, selected, active, archived) {
  const open = ui.open.has(ARCHIVE);
  const isClosed = archived.includes(selected);
  const goalButton = goal => `<button class="${goal === selected ? 'active' : 'ghost'} small"
    data-ledger-goal="${esc(goal.id)}" aria-pressed="${goal === selected}"
    title="${esc(KIND_TITLES[goal.kind_code] ?? goal.kind_code)}">${esc(goal.title)}</button>`;
  return `<div class="month-tabs" role="group" aria-label="Выбор цели">
    ${active.map(goalButton).join('')}
    ${archived.length ? `<button class="${isClosed && !open ? 'active ' : ''}small" data-toggle="${ARCHIVE}" aria-expanded="${open}">
      ${open ? 'Скрыть архив' : 'Архив'} (${archived.length})</button>` : ''}
  </div>
  ${archived.length && open ? `<div class="month-tabs" role="group" aria-labelledby="ledger-closed">
    <span class="small-note" id="ledger-closed">Закрытые цели</span>
    ${archived.map(goalButton).join('')}</div>` : ''}`;
}

/* История баланса копилки: отчисления из выплат, траты и переводы по порядку,
   с остатком после каждого движения и тем, что при этом стало с этапами. */
export function ledgerTable(ctx, g) {
  const { fmt, sim, state } = ctx;
  const list = sim.milestonesOf(g);
  const entries = (sim.ledgerOf?.(g.id) ?? []).filter(e => e.note?.source !== 'start' || Math.abs(e.delta) > 0.0001);
  if (!entries.length) return '<div class="muted">По этой цели пока нет движений.</div>';

  // В журнале уже соблюдён порядок операций, в том числе внутри дня.
  // Стартовый остаток относится к прошлому, все движения за сегодня видны сразу.
  const upcoming = entries.findIndex(e => e.date && e.date >= ctx.today);
  const pastCount = upcoming < 0 ? entries.length : upcoming;
  const expanded = ctx.ui.open.has('past');
  const from = expanded ? 0 : pastCount;
  const toggle = pastCount ? `<p><button class="past-toggle" data-toggle="past" aria-expanded="${expanded}">
    ${expanded ? 'Скрыть прошедшие движения' : `Показать прошедшие движения (${pastCount})`}</button></p>` : '';

  const goalTitle = id => (state.savings?.goals ?? []).find(x => x.id === id)?.title ?? '—';
  const msName = i => `${i + 1}. ${list[i]?.title || 'этап'}`;
  const what = e => {
    const n = e.note ?? {};
    if (n.source === 'start') return ['Начальный остаток', ''];
    if (n.source === 'plan') {
      const r = sim.byId?.get(n.period_id);
      return ['Отчисление из выплаты', r ? `${esc(r.period.title || 'выплата')} ${esc(fmt.date(r.period.pay_date))}` : ''];
    }
    const mi = n.milestone_id ? list.findIndex(m => m.id === n.milestone_id) : -1;
    const forMs = mi >= 0 ? `<span class="small-note" style="margin:0;display:block;">за этап ${esc(msName(mi))}</span>` : '';
    const title = (n.title ? esc(n.title) : '') + forMs;
    if (n.kind === 'transfer_out') return [`Перевод в «${esc(goalTitle(n.counterparty_id))}»`, title];
    if (n.kind === 'transfer_in') return [`Перевод из «${esc(goalTitle(n.counterparty_id))}»`, title];
    return [n.kind === 'spend' ? (n.purpose==='goal'?'Покупка для цели':'Трата на другое') : 'Пополнение', title];
  };

  const rows = entries.slice(from).map((e, n) => {
    const [head, note] = what(e);
    const cur = list[e.phase.idx];
    const was = entries[from + n - 1]?.drained ?? [];
    const marks = [
      ...e.closed.map(i => pill(`закрыт ${msName(i)}`, 'ok')),
      ...e.reopened.map(i => pill(`снова открыт ${msName(i)}`, 'warn')),
      ...e.drained.filter(i => !was.includes(i) && !e.closed.includes(i))
        .map(i => pill(`резерв «${msName(i)}» потрачен`, '')),
    ].join(' ');
    const anchor = from + n === pastCount - 1 ? ' data-scroll-row="ledger-past" data-past-anchor tabindex="-1"' : '';
    const cells = [
      cell(`<b>${e.date ? esc(fmt.date(e.date)) : 'старт плана'}</b>`),
      cell(`<div>${head}${note ? `<div class="small-note" style="margin:0;">${note}</div>` : ''}</div>`),
      num(`<span class="${e.delta < 0 ? 'neg' : ''}">${e.note?.source === 'start' ? '' : (e.delta > 0 ? '+' : '−')}${esc(fmt.money(Math.abs(e.delta), g.currency_code))}</span>`),
      num(`<b>${esc(fmt.money(e.balance, g.currency_code))}</b>`),
      cell(`<div>${marks}${cur ? `<span class="small-note" style="margin:0;display:block;">${esc(msName(e.phase.idx))}: ${esc(fmt.money(e.phase.saved+(e.phase.paid?.[e.phase.idx]??0)-(e.phase.purchaseDebt?.[e.phase.idx]??0), g.currency_code))} из ${esc(fmt.money(cur.target, g.currency_code))}</span>`
        : '<span class="small-note" style="margin:0;display:block;">все этапы закрыты</span>'}</div>`),
    ];
    return `<tr${anchor}>${cells.join('')}</tr>`;
  });

  if (!rows.length) return `${toggle}<p class="muted">На сегодня и следующие дни движений нет.</p>`;
  return `<p class="small-note">Каждая строка показывает состояние цели после движения. Отчисления плана учитываются в дату выплаты,
    траты, пополнения и переводы — в свою дату. Покупка для цели засчитывается в её стоимость. Если денег на неё не хватило,
    этап остаётся открытым до покрытия недобора.</p>
    ${toggle}
    ${table({ head: ['Дата', 'Движение', { title: 'Сумма', cls: 'num' }, { title: 'В копилке', cls: 'num' }, 'Этапы'], rows })}`;
}

export function render(ctx) {
  const { fmt, ui, state } = ctx;
  const all = goalsOf(ctx);
  if (!all.length) return card({ title: 'История баланса', body: '<div class="muted">Целей пока нет.</div>' });
  const active = [], archived = [];
  for (const goal of all) (inArchive(goal, ctx.today) ? archived : active).push(goal);
  const g = all.find(x => x.id === ui.goal) ?? active[0] ?? archived[0];
  const txs = state.savings?.goal_transactions ?? [];
  const balance = goalBalanceAt(ctx.sim, g, txs, ctx.today);
  const total = goalTotal(g, state.savings?.goal_milestones ?? []);
  const progress = goalProgressAt(ctx.sim, g, ctx.today);

  const content = card({
    title: `История баланса: ${g.title}`,
    actions: button({ action: 'ledger-back', value: goalTabForKind(g.kind_code), label: '← назад', cls: 'ghost small' }),
    body: `
      ${goalPicker(ui, g, active, archived)}
      <div class="row wrap" style="gap:8px;margin-top:12px;">
        ${pill(`на счету сейчас (${fmt.date(ctx.today)}): ${fmt.money(balance, g.currency_code)}`)}
        ${total > 0 ? pill(`засчитано ${fmt.money(progress, g.currency_code)} из ${fmt.money(total, g.currency_code)}`) : ''}
      </div>
      <div style="margin-top:14px;">${ledgerTable(ctx, g)}</div>`,
  });
  return `<div data-section="ledger" style="min-width:0;overflow-wrap:anywhere;">${content}</div>`;
}

export function handle(ev, ctx) {
  const back = ev.target.closest('[data-ledger-back]');
  if (back) {
    ctx.ui.tab = back.dataset.ledgerBack;
    ctx.ui.open.delete('past');
    ctx.ui.open.delete(ARCHIVE);
    const goal = ctx.state.savings.goals.find(g => g.id === ctx.ui.goal);
    if (goal?.archived) ctx.ui.open.add(`goal-archive:${goal.kind_code}`);
    return true;
  }
  const sel = ev.target.closest('[data-ledger-goal]');
  if (sel) {
    if (ctx.ui.goal !== sel.dataset.ledgerGoal) ctx.ui.open.delete('past');
    ctx.ui.goal = sel.dataset.ledgerGoal;
    return true;
  }
  return false;
}
