import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTracker, milestonesOf } from '../src/engine/savings.js';
import { handle as handleGoals } from '../src/ui/goals.js';
import { handle, render } from '../src/ui/ledger.js';

const today = '2027-01-01';
const goal = (id, fields = {}) => ({
  id, title: id, kind_code: 'bucket', target_amount: 1000, starting_balance: 0, ...fields,
});
const closed = date => ({
  completed: true, completion_snapshot: { date, progress: 0, phase: { idx: 0, saved: 0 }, milestones: [] },
});
const tx = (date, title) => ({ date, title, goal_id: 'trip', kind: 'deposit', amount: 10 });
const click = (selector, dataset) => ({ target: { closest: s => s === selector ? { dataset } : null } });

function context(goals, transactions = [], stages = []) {
  const tracker = createTracker({ goals, milestones: stages, today });
  for (const t of transactions) tracker.apply(t);
  return {
    today,
    state: { savings: { goals, goal_transactions: transactions, goal_milestones: stages } },
    ui: { tab: 'ledger', goal: 'trip', open: new Set() },
    sim: { rows: [], ledgerOf: tracker.ledger, milestonesOf: g => milestonesOf(g, stages) },
    fmt: { date: d => d, money: n => `${n} ₽` },
  };
}

test('история баланса: архив по дате закрытия, накопленная открытая цель остаётся в списке', () => {
  const ctx = context([
    goal('trip', { starting_balance: 1000 }),
    goal('today', closed(today)),
    goal('earlier', closed('2026-12-26')),
    goal('legacy', { completed: true }),
    goal('archived', { completed: true, archived: true }),
    goal('future', closed('2027-01-02')),
  ]);
  const original = structuredClone(ctx.state);
  const html = render(ctx);
  assert.match(html, /Архив \(4\)/);
  assert.match(html, /data-ledger-goal="trip" aria-pressed="true"/);
  assert.match(html, /data-ledger-goal="future"/);
  assert.doesNotMatch(html, /data-ledger-goal="(today|earlier|legacy|archived)"/);
  ctx.ui.open.add('ledger-archive');
  const expanded = render(ctx);
  assert.equal((expanded.match(/data-ledger-goal=/g) ?? []).length, 6);
  assert.match(expanded, /id="ledger-closed">Закрытые цели/);
  assert.deepEqual(ctx.state, original);
});

test('история баланса: из меню нижней карточки переходим к началу истории выбранной цели', () => {
  const ctx = context([goal('trip'), goal('next')]);
  ctx.ui.tab = 'goals';
  ctx.ui.open.add('goal-menu:next');
  assert.equal(handleGoals(click('[data-ledger-open]', { ledgerOpen: 'next' }), ctx), true);
  assert.equal(ctx.ui.tab, 'ledger');
  assert.equal(ctx.ui.open.size, 0);
  assert.deepEqual(ctx.ui.scrollTarget, { section: 'ledger' });
  assert.match(render(ctx), /data-section="ledger"[\s\S]*История баланса: next/);
});

test('история баланса: при выборе подушки в архиве прошлые движения снова скрыты, возврат открывает её раздел', () => {
  const ctx = context([
    goal('trip'), goal('reserve', { kind_code: 'reserve', archived: true, completed: true, starting_balance: 50 }),
  ]);
  ctx.ui.open.add('ledger-archive');
  ctx.ui.open.add('past');
  assert.equal(handle(click('[data-ledger-goal]', { ledgerGoal: 'reserve' }), ctx), true);
  assert.equal(ctx.ui.open.has('past'), false);
  assert.match(render(ctx), /data-ledger-goal="reserve" aria-pressed="true"/);
  ctx.ui.open.delete('ledger-archive');
  const direct = render(ctx);
  assert.match(direct, /История баланса: reserve/);
  assert.match(direct, /class="active small" data-toggle="ledger-archive"/);
  assert.match(direct, /data-ledger-back="reserves"/);
  assert.equal(handle(click('[data-ledger-back]', { ledgerBack: 'reserves' }), ctx), true);
  assert.equal(ctx.ui.tab, 'reserves');
  assert.equal(ctx.ui.open.has('goal-archive:reserve'), true);
});

test('история баланса: первая доступная открытая цель имеет приоритет, доступен и полностью закрытый список', () => {
  const done = goal('closed', { completed: true });
  assert.match(render(context([done, goal('active')])), /История баланса: active/);
  assert.match(render(context([done])), /История баланса: closed/);
  assert.match(render(context([])), /Целей пока нет/);
});

test('история баланса: с сегодняшнего дня видны все движения по порядку, раскрытие фокусирует последнее прошлое', () => {
  const ctx = context([goal('trip', { starting_balance: 20 })], [
    tx('2026-12-30', 'Раньше'), tx('2026-12-31', 'Вчера'),
    tx(today, 'Утро'), tx(today, 'Вечер'), tx('2027-01-02', 'Завтра'),
  ]);
  const html = render(ctx);
  assert.match(html, /Показать прошедшие движения \(3\)/);
  assert.doesNotMatch(html, /Начальный остаток|Раньше|Вчера|data-past-anchor/);
  assert.match(html, /Утро[\s\S]*50 ₽[\s\S]*Вечер[\s\S]*60 ₽[\s\S]*Завтра[\s\S]*70 ₽/);
  ctx.ui.open.add('past');
  const expanded = render(ctx);
  assert.match(expanded, /Скрыть прошедшие движения/);
  assert.match(expanded, /Начальный остаток[\s\S]*Раньше[\s\S]*data-past-anchor tabindex="-1">[\s\S]*Вчера[\s\S]*Утро/);
  assert.equal(expanded.match(/data-past-anchor/g).length, 1);
});

test('история баланса: только прошлые, только будущие и отсутствие движений', () => {
  const trip = goal('trip');
  const onlyPast = context([trip], [tx('2026-12-31', 'Вчера')]);
  const html = render(onlyPast);
  assert.match(html, /Показать прошедшие движения \(1\)/);
  assert.match(html, /На сегодня и следующие дни движений нет/);
  assert.doesNotMatch(html, /Вчера|<table>/);
  onlyPast.ui.open.add('past');
  assert.match(render(onlyPast), /Вчера/);
  const future = render(context([trip], [tx('2027-02-01', 'Через месяц')]));
  assert.match(future, /Через месяц/);
  assert.doesNotMatch(future, /data-toggle="past"|data-past-anchor|data-toggle="ledger-archive"/);
  assert.match(render(context([trip])), /пока нет движений/);
  assert.match(render(context([goal('empty', { target_amount: 0 })])), /пока нет движений/);
});

test('история баланса: скрытый расход резерва не дублируется в первом видимом движении', () => {
  const ctx = context([goal('trip', { starting_balance: 10 })], [
    { ...tx('2026-12-30', 'Оплата'), kind: 'spend' },
    tx(today, 'Снова копим'),
  ], [
    { id: 'first', goal_id: 'trip', title: 'Первый', target: 10, deadline: '2026-12-20' },
    { id: 'next', goal_id: 'trip', title: 'Второй', target: 100, deadline: '2027-03-01' },
  ]);
  assert.doesNotMatch(render(ctx), /резерв «1\. Первый» потрачен/);
  ctx.ui.open.add('past');
  assert.equal(render(ctx).match(/резерв «1\. Первый» потрачен/g).length, 1);
});
