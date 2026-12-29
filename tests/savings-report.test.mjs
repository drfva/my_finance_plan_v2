import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createConfig } from '../src/core/config.js';
import { simulate, snapshotGoalCompletion } from '../src/engine/allocation.js';
import { summarizePlan, historyComparison, forecastChanges } from '../src/engine/plan-compare.js';
import { savingsMovementsByYear } from '../src/engine/savings-report.js';
import { render as dashboard, yearOptions } from '../src/ui/dashboard.js';
import { render as buckets } from '../src/ui/goals.js';
import { render as reserves } from '../src/ui/reserves.js';
import { goalOperationRows } from '../src/ui/goal-operations.js';

const sample = JSON.parse(readFileSync(new URL('../tools/preview/state.json', import.meta.url), 'utf8'));
const today = '2027-03-01';

function context() {
  const state = structuredClone(sample);
  state.income = { periods: [] };
  Object.assign(state, { expenses: {}, debts: {}, gifts: {}, facts: {} });
  state.settings.fx_rates = [];
  state.savings = {
    goals: [
      { id: 'trip', title: 'Поездка', kind_code: 'bucket', currency_code: 'RUB', target_amount: 10000, starting_balance: 5000 },
      { id: 'fund', title: 'Резерв', kind_code: 'reserve', currency_code: 'RUB', target_amount: 15000, starting_balance: 0 },
    ],
    goal_milestones: [], goal_transactions: [],
  };
  const cfg = createConfig(state);
  return { state, cfg, fmt: cfg.formatter(), year: 2027, today, canEdit: true,
    ui: { open: new Set(), draft: { dashboard: { view: 'saved' } } },
    sim: simulate(state, cfg, { today }) };
}

function apply(ctx, ...drafts) {
  for (const draft of drafts) {
    const { rows } = goalOperationRows(ctx, { goal_id: 'trip', date: today, ...draft });
    ctx.state.savings.goal_transactions.push(...rows);
  }
  ctx.sim = simulate(ctx.state, ctx.cfg, { today });
}

function savedTile(ctx) {
  return dashboard(ctx).match(/data-ov="saved">\s*<div class="v">([^<]+)</)?.[1];
}

test('Обзор и история учитывают обе стороны перевода и только одно новое пополнение', () => {
  const ctx = context(), { fmt } = ctx;
  const before = summarizePlan(ctx);
  apply(ctx, { kind: 'transfer', to: 'fund', amount: 1500 }, { kind: 'deposit', amount: 300 });
  const html = dashboard(ctx);
  assert.equal(savedTile(ctx), fmt.money(300));
  assert.ok(html.includes(`${fmt.money(3800)} / ${fmt.money(10000)} (38%)`));
  assert.ok(html.includes(`${fmt.money(1500)} / ${fmt.money(15000)} (10%)`));
  assert.ok(html.includes(`за год ${fmt.money(-1200)}`));
  assert.ok(html.includes(`за год +${fmt.money(1500)}`));
  const comparison = historyComparison(before, summarizePlan(ctx));
  const changes = forecastChanges(comparison, ctx.year).filter(c => c.kind === 'money');
  assert.deepEqual(Object.fromEntries(changes.map(c => [c.title, c.delta])), {
    'В копилки': -1200, 'В подушки': 1500,
  });
});

test('перевод внутри Копилок не меняет итог раздела, трата не вычитается из отчислений', () => {
  const ctx = context();
  ctx.state.savings.goals[1].kind_code = 'bucket';
  ctx.state.income.periods = [{ id: 'pay', pay_date: today, year: 2027, locked: true, calc_mode: 'manual', income_net: 2000 }];
  ctx.state.savings.savings_period_overrides = [{ goal_id: 'trip', period_id: 'pay', amount: 600 }];
  apply(ctx, { kind: 'deposit', amount: 250 }, { kind: 'transfer', to: 'fund', amount: 400 },
    { kind: 'spend', amount: 100, purpose: 'goal' });
  assert.equal(savedTile(ctx), ctx.fmt.money(850));
  assert.equal(summarizePlan(ctx).years[2027].buckets, 850);
  const html = dashboard(ctx);
  assert.ok(html.includes(`за год +${ctx.fmt.money(450)}`));
  assert.ok(html.includes(`за год +${ctx.fmt.money(400)}`));
});

test('пополнения без выплат открывают свои годы в Обзоре, будущие деньги не входят в текущий прогресс', () => {
  const ctx = context();
  apply(ctx, { kind: 'deposit', amount: 500, date: '2026-12-31' },
    { kind: 'deposit', amount: 250, date: '2028-01-01' });
  assert.deepEqual(yearOptions({ state: ctx.state, years: [2027] }), [2026, 2027, 2028]);
  assert.equal(savedTile(ctx), ctx.fmt.money(0));
  assert.equal(savedTile({ ...ctx, year: 2028 }), ctx.fmt.money(250));
  assert.ok(buckets(ctx).includes(`aria-valuetext="${ctx.fmt.money(5500)} из ${ctx.fmt.money(10000)}"`));
});

test('доллары учитываются в валюте цели, исторические взносы и прогноз переводятся по своим курсам', () => {
  const ctx = context();
  ctx.state.savings.goals[0].currency_code = 'USD';
  ctx.state.settings.fx_rates = [['2027-01-01', 90], [today, 100], ['2027-10-01', 150]]
    .map(([rate_date, rate]) => ({ base_code: 'RUB', quote_code: 'USD', rate_date, rate }));
  apply(ctx, { kind: 'deposit', amount: 10, date: '2027-02-01' },
    { kind: 'deposit', amount: 20, date: '2027-11-01' });
  apply(ctx, { kind: 'transfer', to: 'fund', amount: 5 });
  // Записанные 500 ₽ в паре перевода сохраняются после изменения курса.
  ctx.state.settings.fx_rates[1].rate = 110;
  apply(ctx);
  const year = savingsMovementsByYear(ctx.state, ctx.sim, today).get(2027);
  assert.deepEqual(year.byGoal, new Map([['trip', 25], ['fund', 500]]));
  assert.deepEqual(year.byKind, { reserve: 500, buckets: 2600, gifts: 0 });
  assert.equal(savedTile(ctx), ctx.fmt.money(3100));
  assert.ok(dashboard(ctx).includes(`за год +${ctx.fmt.money(25, 'USD')}`));
});

test('без курса пополнение видно в цели, в рублёвом итоге есть предупреждение', () => {
  const ctx = context();
  ctx.state.savings.goals[0].currency_code = 'USD';
  apply(ctx, { kind: 'deposit', amount: 10 }, { kind: 'deposit', goal_id: 'fund', amount: 350 });
  assert.equal(savedTile(ctx), ctx.fmt.money(350));
  const html = dashboard(ctx);
  assert.match(html, /пополнения без курса \(USD\)/);
  assert.ok(html.includes(`за год +${ctx.fmt.money(10, 'USD')}`));
});

test('закрытие фиксирует прогресс, перевод остатка меняет годовые движения и баланс', () => {
  const ctx = context(), [goal] = ctx.state.savings.goals;
  goal.completion_snapshot = snapshotGoalCompletion(ctx.sim, goal, '2027-02-15');
  goal.completed = true;
  apply(ctx, { kind: 'transfer', to: 'fund', amount: 2000 });
  const html = dashboard(ctx);
  assert.ok(html.includes(`${ctx.fmt.money(5000)} / ${ctx.fmt.money(10000)} (50%)`));
  assert.ok(html.includes(`за год ${ctx.fmt.money(-2000)}`));
  assert.ok(html.includes(`на счету сейчас: <b>${ctx.fmt.money(3000)}</b>`));
  assert.equal(savedTile(ctx), ctx.fmt.money(0));
});

for (const [label, kind, render] of [['Копилки', 'bucket', buckets], ['Подушки', 'reserve', reserves]]) {
  test(`${label} показывают ближайший ненакопленный этап с учётом покупки и переключаются после пополнения`, () => {
    const ctx = context(), [goal] = ctx.state.savings.goals;
    goal.kind_code = kind;
    ctx.state.savings.goals = [goal];
    ctx.state.savings.goal_milestones = [
      { id: 'third', goal_id: 'trip', title: 'Отель', deadline: '2027-06-01', target: 5000 },
      { id: 'first', goal_id: 'trip', title: 'Виза', deadline: '2027-04-01', target: 3000 },
      { id: 'second', goal_id: 'trip', title: 'Билеты', deadline: '2027-05-01', target: 8000 },
    ];
    apply(ctx, { kind: 'spend', purpose: 'goal', milestone_id: 'second', amount: 1000 });
    const html = render(ctx);
    assert.match(html, /aria-label="Этап «Билеты» на сегодня"\s+aria-valuenow="25"/);
    assert.ok(html.includes(`<b>Билеты</b> · ${ctx.fmt.money(2000)} из ${ctx.fmt.money(8000)}`));
    apply(ctx, { kind: 'deposit', amount: 6500 });
    const next = render(ctx);
    assert.match(next, /aria-label="Этап «Отель» на сегодня"\s+aria-valuenow="10"/);
    assert.ok(next.includes(`<b>Отель</b> · ${ctx.fmt.money(500)} из ${ctx.fmt.money(5000)}`));
  });
}
