import { createFx } from './fx.js';

const group = goal => goal.kind_code === 'reserve' ? 'reserve'
  : goal.kind_code === 'gifts' ? 'gifts' : 'buckets';

// Отчисления из выплат учитываются отдельно. У каждой цели своя валюта,
// а у годовой плитки и сравнения планов — базовая валюта плана.
export function savingsMovementsByYear(state, sim, today) {
  const years = new Map();
  const goals = new Map((state.savings?.goals ?? []).map(g => [g.id, g]));
  const transactions = state.savings?.goal_transactions ?? [];
  const incoming = new Map(transactions
    .filter(t => t.kind === 'transfer_in' && t.occurrence_key)
    .map(t => [t.occurrence_key, t]));
  let historicalFx;
  function toBase(amount, goal, date) {
    if (goal.currency_code === sim.savingsFx.base) return amount;
    if (date >= today) return sim.savingsFx.toBase(amount, goal.currency_code, date);
    historicalFx ??= createFx([
      ...(state.settings?.fx_rates ?? []), ...(state.current_fx?.rates ?? []),
    ].filter(r => r.rate_date <= today), sim.savingsFx.base);
    return historicalFx.toBase(amount, goal.currency_code, date);
  }

  for (const t of transactions) {
    const goal = goals.get(t.goal_id);
    if (!goal || !t.date || !['deposit', 'transfer_in', 'transfer_out'].includes(t.kind)) continue;
    const year = Number(t.date.slice(0, 4));
    if (!years.has(year)) years.set(year, {
      byGoal: new Map(), byKind: { reserve: 0, gifts: 0, buckets: 0 },
      deposits: 0, missingRates: new Set(),
    });
    const totals = years.get(year);
    const amount = Math.abs(Number(t.amount) || 0);
    const delta = t.kind === 'transfer_out' ? -amount : amount;
    totals.byGoal.set(goal.id, (totals.byGoal.get(goal.id) ?? 0) + delta);

    if (t.kind === 'deposit') {
      const value = toBase(amount, goal, t.date);
      if (value === null) totals.missingRates.add(goal.currency_code);
      else {
        totals.deposits += value;
        totals.byKind[group(goal)] += value;
      }
    } else if (t.kind === 'transfer_out') {
      // Перевод не создаёт новых денег. В сравнении разделов обе стороны
      // оцениваем одинаково, даже если курсы с даты перевода изменились.
      const other = goals.get(t.counterparty_id);
      if (!other || group(other) === group(goal)) continue;
      const pair = incoming.get(t.occurrence_key);
      const value = pair && other.currency_code === sim.savingsFx.base
        ? Math.abs(Number(pair.amount)) : toBase(amount, goal, t.date);
      if (value !== null) {
        totals.byKind[group(goal)] -= value;
        totals.byKind[group(other)] += value;
      }
    }
  }
  return years;
}
