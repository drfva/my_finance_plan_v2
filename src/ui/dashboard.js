/* ---------------------------------------------------------------------
   dashboard.js — Обзор года.

   Четыре плитки сверху — переключатели: доход, расходы и отложенное в цели
   показывают разный разбор года ниже. «Свободный остаток» только считается.
--------------------------------------------------------------------- */

import { esc, card, table, pill } from './dom.js';
import { goalBalanceAt, goalProgressAt, forecastBeyondPlan } from '../engine/allocation.js';
import { goalTotal } from '../engine/savings.js';
import { savingsMovementsByYear } from '../engine/savings-report.js';
import { giftPlanTable } from './gifts.js';
import { renderIncomeReport } from './income-report.js';
import { buildIncomeReport } from '../engine/income-report.js';
import {categoryItemAmounts} from '../engine/expenses.js';
import { expenseFactRows } from './expense-facts.js';

export const code = 'dashboard';
export const title = () => 'Обзор';
export const hasYears = true;

// Пополнение может быть в году, в котором ещё нет выплат.
export function yearOptions({ state, years }) {
  const extra = (state.savings?.goal_transactions ?? [])
    .filter(t => t.date && ['deposit', 'transfer_in', 'transfer_out'].includes(t.kind))
    .map(t => Number(t.date.slice(0, 4))).filter(Number.isFinite);
  return [...new Set([...years, ...extra])].sort((a, b) => a - b);
}

const VIEWS = ['income', 'expenses', 'saved'];
const sumOf = obj => Object.values(obj ?? {}).reduce((s, x) => s + x, 0);

/* ------------------------------------------------------ расходы за год */

function expensesView(ctx, rows) {
  const { fmt, state, year } = ctx;
  const cats = state.expenses?.expense_categories ?? [];
  const yearFilter = f => String(f.ym).startsWith(String(year));
  const {totals,details} = expenseFactRows(ctx,state.facts?.expense_facts);
  const facts = totals.filter(yearFilter);
  const detailFacts = details.filter(yearFilter);
  const overrides = new Set((ctx.tracking?.fact_overrides ?? []).filter(f=>!f.item_id && f.month.startsWith(String(year))).map(f=>f.category_id));

  const plan = new Map();
  for (const r of rows) for (const c of r.expenses.categories) plan.set(c.category_id, (plan.get(c.category_id) ?? 0) + c.amount);
  const fact = new Map();
  for (const f of facts) fact.set(f.category_id, (fact.get(f.category_id) ?? 0) + (Number(f.amount) || 0));
  const items=state.expenses?.expense_items??[],itemPlans=new Map();
  for(const r of rows)for(const c of r.expenses.categories){
    const category=cats.find(x=>x.id===c.category_id);if(!category)continue;
    for(const [id,amount] of categoryItemAmounts(category,items,r.period.pay_date,c.amount,fmt.round))itemPlans.set(id,(itemPlans.get(id)||0)+amount);
  }

  const installments = rows.reduce((s, r) => s + r.installmentsTotal, 0);
  const cards = rows.reduce((s, r) => s + sumOf(r.debtPayments), 0);
  const family = rows.reduce((s, r) => s + (r.familyContribution?.amount ?? 0), 0);
  const catPlan = [...plan.values()].reduce((s, x) => s + x, 0);
  const catFact = [...fact.values()].reduce((s, x) => s + x, 0);

  const spends = new Map();
  for (const t of state.savings?.goal_transactions ?? []) {
    if (t.kind !== 'spend' || !String(t.date ?? '').startsWith(String(year))) continue;
    spends.set(t.goal_id, (spends.get(t.goal_id) ?? 0) + (Number(t.amount) || 0));
  }
  const goalsById = new Map((state.savings?.goals ?? []).map(g => [g.id, g]));
  const goalSpend = [...spends.values()].reduce((s, x) => s + x, 0);

  const grand = catPlan + installments + cards + family + goalSpend;
  const share = v => (!grand ? '' : v / grand < 0.005 ? '< 1%' : fmt.percent(v / grand * 100, 0));

  const catRows = cats.slice().sort((a, b) => (plan.get(b.id) ?? 0) - (plan.get(a.id) ?? 0)).map(c => {
    const p = plan.get(c.id) ?? 0;
    const f = fact.get(c.id) ?? 0;
    if (!p && !f) return '';
    const diff = f - p;
    const children=items.filter(i=>i.category_id===c.id);
    const childLine=(title,plan,fact)=>`<tr class="fact-item"><td>${esc(title)}</td><td class="num muted">${esc(share(plan))}</td><td class="num">${esc(fmt.money(plan))}</td><td class="num">${esc(fmt.money(fact))}</td><td class="num">${fact?esc(fmt.money(fact-plan,undefined,{sign:true})):''}</td><td class="num">${esc(fmt.money(plan/12))}</td><td class="num">${esc(fmt.money(fact/12))}</td></tr>`;
    const sub=children.map(i=>childLine(i.title,itemPlans.get(i.id)||0,detailFacts.filter(x=>x.category_id===c.id&&x.item_key===i.id).reduce((s,x)=>s+Number(x.amount||0),0)));
    const known=new Set(children.map(i=>i.id));
    for(const key of new Set(detailFacts.filter(x=>x.category_id===c.id&&x.item_key&&!known.has(x.item_key)).map(x=>x.item_key)))sub.push(childLine('Удалённая подкатегория',0,detailFacts.filter(x=>x.category_id===c.id&&x.item_key===key).reduce((s,x)=>s+Number(x.amount||0),0)));
    const unassigned=detailFacts.filter(x=>x.category_id===c.id&&!x.item_key).reduce((s,x)=>s+Number(x.amount||0),0);
    const unassignedPlan=Math.max(0,p-children.reduce((s,i)=>s+(itemPlans.get(i.id)||0),0));
    if(sub.length&&(unassigned||unassignedPlan>.5))sub.push(childLine('Без подкатегории',unassignedPlan,unassigned));
    return `<tr class="annual-expense-category">
      <td>${esc(c.title)}${overrides.has(c.id)?' <span class="small-note">есть ручной итог</span>':''}</td><td class="num muted">${esc(share(p))}</td>
      <td class="num">${esc(fmt.money(p))}</td><td class="num">${esc(fmt.money(f))}</td>
      <td class="num" style="${diff > 0 ? 'color:var(--danger);' : diff < 0 ? 'color:var(--good);' : ''}">${f ? esc(fmt.money(diff, undefined, { sign: true })) : ''}</td>
      <td class="num">${esc(fmt.money(p/12))}</td><td class="num">${esc(fmt.money(f/12))}</td>
    </tr>${sub.join('')}`;
  }).filter(Boolean);

  const debtLine = (name, v) => `<tr><td>${esc(name)}</td><td class="num muted">${esc(share(v))}</td><td class="num">${esc(fmt.money(v))}</td></tr>`;
  const debtRows = [
    installments > 0.5 ? debtLine('Рассрочки', installments) : '',
    cards > 0.5 ? debtLine('Кредитки', cards) : '',
  ].filter(Boolean);

  const goalRows = [...spends.entries()].sort((a, b) => b[1] - a[1])
    .map(([id, v]) => `<tr><td>${esc(goalsById.get(id)?.title ?? id)}</td><td class="num muted">${esc(share(v))}</td><td class="num">${esc(fmt.money(v))}</td></tr>`);

  /* Долги и траты из копилок: «что — доля — сумма» */
  const section = (heading, note, unit, body_, totalValue) => (body_.length ? `
    <h3 style="margin:18px 0 6px;font-size:15px;">${esc(heading)}</h3>
    ${note ? `<div class="small-note" style="margin-bottom:8px;">${esc(note)}</div>` : ''}
    ${table({
      head: [unit, { title: 'Доля', cls: 'num' }, { title: 'За год', cls: 'num' }],
      rows: body_,
      foot: `<tr><td><b>Итого</b></td><td class="num muted">${esc(share(totalValue))}</td>
        <td class="num"><b>${esc(fmt.money(totalValue))}</b></td></tr>`,
    })}` : '');

  return card({
    title: `Расходы за ${year} год`,
    body: `<div class="info-box" style="margin-bottom:6px;">В плитке «Расходы за год» учтены категории, платежи по рассрочкам
        и погашение кредиток${family ? ', взносы в семейный план' : ''} — всё, что уходит из выплат. Траты из копилок показаны отдельно: это деньги,
        отложенные в прошлых выплатах, поэтому в плитку они не входят.</div>
      ${catRows.length ? `<h3 style="margin:18px 0 6px;font-size:15px;">Категории</h3>
        ${table({ cls: 'annual-expenses', head: ['Категория', { title: 'Доля', cls: 'num' }, { title: 'План за год', cls: 'num' },
          { title: 'Факт за год', cls: 'num' }, { title: 'Разница', cls: 'num' },{title:'План в среднем за месяц',cls:'num'},{title:'Факт в среднем за месяц',cls:'num'}],
          rows: catRows,
          foot: `<tr><td><b>Итого</b></td><td class="num muted">${esc(share(catPlan))}</td>
            <td class="num"><b>${esc(fmt.money(catPlan))}</b></td><td class="num"><b>${esc(fmt.money(catFact))}</b></td>
            <td class="num">${catFact ? esc(fmt.money(catFact - catPlan, undefined, { sign: true })) : ''}</td><td class="num">${esc(fmt.money(catPlan/12))}</td><td class="num">${esc(fmt.money(catFact/12))}</td></tr>` })}` : ''}
      ${section('Долги', '', 'Что', debtRows, installments + cards)}
      ${family ? section('Семейный план', '', 'Что', [`<tr><td>Семейные взносы</td><td class="num">${esc(share(family))}</td><td class="num">${esc(fmt.money(family))}</td></tr>`], family) : ''}
      ${section('Траты из копилок', 'Деньги, которые вы взяли из целей: переводы между копилками здесь не считаются.',
        'Копилка', goalRows, goalSpend)}
      <div class="row between" style="margin-top:18px;padding-top:14px;border-top:1px solid var(--line);">
        <b>Всего расходов и трат за год, включая копилки</b><b>${esc(fmt.money(grand))}</b></div>`,
  });
}

/* --------------------------------------------------- отложено в цели */

/* Год, к которому относится этап: срок, а если его нет — прогноз накопления.
   Этап без прогноза (не достигается в плане) в обзор не попадает вовсе. */
function milestoneYear(m, done, planStartYear) {
  if (m.deadline) return Number(m.deadline.slice(0, 4));
  if (done === 'pre') return planStartYear;
  if (done) return Number(String(done).slice(0, 4));
  return null;
}

/* Карточка цели в разрезе года: что было на начало, сколько отложим, что выйдет */
function yearGoalCard(ctx, g, allocated, { withStages, extra = '' }) {
  const { fmt, state, sim, year } = ctx;
  const txs = state.savings?.goal_transactions ?? [];
  const planStartYear = sim.rows.length ? Number(sim.rows[0].period.pay_date.slice(0, 4)) : year;

  const list = sim.milestonesOf(g);
  const dates = sim.milestoneDates[g.id] ?? [];
  /* В обзор года идут только этапы, которые в этом году закрываются по сроку
     или по прогнозу. Недостижимые в плане и уже прошедшие сроки не показываем
     и в сумму года не берём. */
  /* прогноз этапа: внутри плана — дата закрытия, иначе продлённый темп пополнения */
  const withForecast = list.map((m, i) => {
    const done = dates[i];
    if (done) return { m, done, beyondPlan: false };
    const far = forecastBeyondPlan(sim, g, i);
    return far ? { m, done: far.date, beyondPlan: true } : { m, done: null, beyondPlan: false };
  });
  const inYear = x => x.done && x.done !== 'pre'
    && milestoneYear(x.m, x.done, planStartYear) === year
    && !(x.m.deadline && x.m.deadline < ctx.today);
  const mine = withStages ? withForecast.filter(inYear) : [];

  /* Шкала прогресса. Если в этом году что-то закрывается — меряем целью года.
     Если нет, но впереди есть срок — меряем ближайшей целью, о которой и говорит прогноз.
     У подушек этапов не показываем: там всегда общая сумма. */
  const whole = goalTotal(g, state.savings?.goal_milestones ?? []) || (Number(g.target_amount) || 0);
  const yearTarget = mine.reduce((acc, x) => acc + (Number(x.m.target) || 0), 0);
  const upcoming = withStages ? (withForecast.find(x => x.done && x.done !== 'pre' && !inYear(x)) ?? null) : null;
  const total = g.completed ? whole : yearTarget || (upcoming ? (Number(upcoming.m.target) || 0) : whole);
  const basis = g.completed ? 'общая сумма' : yearTarget ? 'цель года' : (upcoming ? 'до ближайшей цели' : (withStages ? 'до общей суммы' : 'общая сумма'));

  const base = goalBalanceAt(sim, g, txs, `${year - 1}-12-31`);
  const added = allocated.get(g.id) ?? 0;
  const end = g.completed ? goalProgressAt(sim, g, ctx.today) : base + added;
  const pct = v => (total > 0 ? Math.max(0, Math.min(100, Math.round(v / total * 100))) : 0);
  const done = total > 0 && end >= total - 0.5;

  const stages = mine.map(({ m, done: at, beyondPlan }) => {
    const label = m.deadline ? (at <= m.deadline ? `в графике (к ${fmt.date(at)})` : `позже срока (к ${fmt.date(at)})`)
      : `прогноз: к ${fmt.date(at)}${beyondPlan ? ', за пределами плана' : ''}`;
    const cls = (!m.deadline || at <= m.deadline) ? 'ok' : 'warn';
    return `<div class="row between" style="gap:8px;">
      <span>${esc(m.title || 'Этап')} · ${esc(fmt.money(m.target, g.currency_code))}</span>${pill(label, cls)}</div>`;
  }).join('');

  /* Метка в шапке: как идут дела в этом году или когда цель наберётся */
  const next = withForecast.find(x => x.done && x.done !== 'pre') ?? null;
  const far = next ? (next.beyondPlan ? { date: next.done } : null) : forecastBeyondPlan(sim, g);
  const late = mine.some(({ m, done: at }) => m.deadline && at > m.deadline);
  const head = g.completed ? pill('закрыта', 'ok')
    : mine.length ? pill(late ? 'позже срока' : 'в графике', late ? 'warn' : 'ok')
    : done ? pill('накоплена', 'ok')
    : far ? pill(`прогноз: ${fmt.date(far.date)}`)
    : next ? pill(`прогноз: ${fmt.date(next.done)}`) : '';

  return `<div class="card goal-card">
    <div class="row between" style="gap:10px;"><h3>${esc(g.title)}</h3>
      <div class="row" style="gap:8px;">${head}</div></div>
    ${total > 0
      ? `<div class="progress${end > total + 0.5 ? ' over' : ''}">
           <i class="year-start" style="width:${pct(base)}%"></i><i style="width:${pct(end)}%"></i></div>
         <div class="row between wrap" style="gap:8px;">
           <span class="small-note" style="margin:0;">${esc(fmt.money(end, g.currency_code))} / ${esc(fmt.money(total, g.currency_code))} (${pct(end)}%)</span>
           <span class="small-note" style="margin:0;">${esc(basis)}</span>
         </div>
         <div class="small-note">на начало ${year}: ${esc(fmt.money(base, g.currency_code))} ·
           за год ${added > 0.5 ? '+' : ''}${esc(fmt.money(added, g.currency_code))} ·
           на счету сейчас: <b>${esc(fmt.money(goalBalanceAt(sim, g, txs, ctx.today), g.currency_code))}</b></div>`
      : `<div class="small-note">на начало ${year}: ${esc(fmt.money(base, g.currency_code))} ·
           за год ${added > 0.5 ? '+' : ''}${esc(fmt.money(added, g.currency_code))} ·
           на счету сейчас: <b>${esc(fmt.money(goalBalanceAt(sim, g, txs, ctx.today), g.currency_code))}</b>. Сумма цели не задана.</div>`}
    ${stages ? `<div style="margin-top:10px;display:grid;gap:6px;">${stages}</div>` : ''}
    ${!stages && withStages && !done
      ? `<div class="small-note" style="margin-top:10px;">В ${year} году ничего не закрывается — копим дальше.</div>` : ''}
    ${extra ? `<div style="margin-top:12px;">${extra}</div>` : ''}
  </div>`;
}

function savedView(ctx, rows, movements) {
  const { state, sim, year } = ctx;
  const allocated = new Map(movements?.byGoal);
  for (const r of rows) for (const [id, v] of Object.entries(r.goalAllocations ?? r.allocations ?? {})) allocated.set(id, (allocated.get(id) ?? 0) + v);

  const all = (state.savings?.goals ?? []).slice().sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
  // Глазик дополняет годовой отбор. Архив сам по себе видимость не меняет.
  const alive = g => {
    const list = sim.milestonesOf(g);
    const dates = sim.milestoneDates[g.id] ?? [];
    const endYears = list.flatMap((m, i) => [m.deadline, dates[i]])
      .filter(d => d && d !== 'pre').map(d => Number(String(d).slice(0, 4)));
    if (g.completed) {
      const closed = g.completion_snapshot?.date;
      const lastYear = closed ? Number(closed.slice(0, 4)) : Math.max(...endYears);
      // У старой закрытой цели без дат невозможно восстановить год закрытия.
      return !Number.isFinite(lastYear) || year <= lastYear;
    }
    if (g.kind_code === 'reserve' || allocated.has(g.id)) return true;
    if (list.some((m, i) => !dates[i])) return true;
    const planStartYear = sim.rows.length ? Number(sim.rows[0].period.pay_date.slice(0, 4)) : year;
    return year <= Math.max(planStartYear, ...endYears);
  };
  const of = kind => all.filter(g => g.kind_code === kind && !g.hidden_overview && (kind === 'gifts' || alive(g)));

  const section = (heading, list, opts) => (list.length ? `
    <h3 style="margin:22px 0 0;font-size:16px;">${esc(heading)}</h3>
    <div class="grid cols-2">${list.map(g => yearGoalCard(ctx, g, allocated, opts)).join('')}</div>` : '');

  if (!all.length) return card({ title: 'Цели', body: '<div class="muted">Целей пока нет — заведите их на вкладке «Копилки».</div>' });

  const gifts = of('gifts').map(g => `<div class="card goal-card">
    <div class="row between" style="margin-bottom:12px;"><h3>${esc(g.title)}</h3></div>
    ${giftPlanTable(ctx, g, { savedThisYear: allocated.get(g.id) ?? 0 })}
  </div>`).join('');

  return `
    ${section('Копилки', of('bucket'), { withStages: true })}
    ${section('Подушки', of('reserve'), { withStages: false })}
    ${gifts}`;
}

/* ------------------------------------------------------------------ экран */

export function render(ctx) {
  const { sim, fmt, year, state, ui } = ctx;
  const rows = sim.rows.filter(r => Number(r.period.year) === year);
  const sum = fn => rows.reduce((s, r) => s + fn(r), 0);
  const incomeReport = buildIncomeReport({ state, income: ctx.income ?? sim.income, year });
  const income = incomeReport.totals.automatic.net + incomeReport.totals.oneOff.net;
  const expenses = sum(r => r.categoriesTotal + r.installmentsTotal + sumOf(r.debtPayments) + (r.familyContribution?.amount ?? 0));
  const movements = savingsMovementsByYear(state, sim, ctx.today).get(year);
  const saved = sum(r => sumOf(r.allocations)) + (movements?.deposits ?? 0);
  const free = sum(r => Math.max(0, r.unallocated));
  const deficit = rows.filter(r => r.unallocated < -0.5).length;

  const view = VIEWS.includes(ui.draft.dashboard?.view) ? ui.draft.dashboard.view : 'income';
  const tile = (key, label, value) => (key
    ? `<button class="card stat switch${view === key ? ' active' : ''}" data-ov="${key}">
        <div class="v">${esc(value)}</div><div class="l">${esc(label)}</div></button>`
    : `<div class="card stat"><div class="v">${esc(value)}</div><div class="l">${esc(label)}</div></div>`);

  const checks = sim.monthChecks.filter(c => c.shortfall > 0.5 && String(c.month).startsWith(String(year)));
  const checkRows = checks.map(c => `<tr>
    <td>${esc(fmt.month(c.month))}</td>
    <td>${esc((state.expenses?.expense_categories ?? []).find(x => x.id === c.category_id)?.title ?? c.category_id)}</td>
    <td class="num">${esc(fmt.money(c.collected))}</td>
    <td class="num">${esc(fmt.money(c.plan))}</td>
    <td class="num">${esc(fmt.percent(c.missingPercent, 1))}</td></tr>`);

  const body = view === 'income' ? renderIncomeReport(ctx, incomeReport)
    : view === 'expenses' ? expensesView(ctx, rows)
    : savedView(ctx, rows, movements);

  return `
    <div class="row between wrap" style="gap:10px;align-items:baseline;">
      <h2 style="margin:0;">${year} год</h2>
      ${deficit ? pill(`${deficit} ${fmt.plural(deficit, { one: 'выплата', few: 'выплаты', many: 'выплат' })} с дефицитом`, 'danger') : ''}
    </div>
    <div class="grid cols-4">
      ${tile('income', 'Доход за год', fmt.money(income))}
      ${tile('expenses', 'Расходы за год', fmt.money(expenses))}
      ${tile('saved', 'Отложено в цели', fmt.money(saved))}
      ${tile(null, 'Свободный остаток', fmt.money(free))}
    </div>
    ${movements?.missingRates.size ? `<p class="small-note">В «Отложено в цели» не включены пополнения без курса (${esc([...movements.missingRates].join(', '))}). В самих целях они учтены.</p>` : ''}
    ${body}
    ${checks.length ? card({
      title: 'Процентные категории: недобор за месяц',
      note: 'За месяц процент должен покрыть план категории. Здесь — месяцы, где не покрыл.',
      body: table({ head: ['Месяц', 'Категория', { title: 'Собрано', cls: 'num' }, { title: 'План', cls: 'num' }, { title: 'Не хватает процента', cls: 'num' }], rows: checkRows }),
    }) : ''}
`;
}

export function handle(ev, ctx) {
  const btn = ev.target.closest('[data-ov]');
  if (!btn) return false;
  (ctx.ui.draft.dashboard ?? (ctx.ui.draft.dashboard = {})).view = btn.dataset.ov;
  return true;
}
