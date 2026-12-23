import { simulate, forecastBeyondPlan } from './allocation.js';
import { savingsMovementsByYear } from './savings-report.js';
import { createConfig } from '../core/config.js';

export function planMetrics(state, today) {
  const cfg = createConfig(state), sim = simulate(state, cfg, { today, round: cfg.formatter().round });
  return summarizePlan({state, today, cfg, sim});
}

export function summarizePlan({state, today, cfg, sim}) {
  const types = new Map((state.savings?.goals ?? []).map(g => [g.id, g.kind_code]));
  const years = {};
  const totals = year => years[year] ??= { income:0, expenses:0, reserve:0, gifts:0, buckets:0, free:0 };
  for (const r of sim.rows) {
    const y = totals(r.period.year);
    y.income += r.totalIncome;
    y.expenses += r.categoriesTotal + r.installmentsTotal + Object.values(r.debtPayments).reduce((a,b)=>a+b,0) + (r.familyContribution?.amount ?? 0);
    y.free += r.unallocated;
    for (const [id,amount] of Object.entries(r.allocations)) y[types.get(id)==='reserve'?'reserve':types.get(id)==='gifts'?'gifts':'buckets'] += amount;
  }
  for (const [year, {byKind}] of savingsMovementsByYear(state, sim, today)) {
    const y = totals(year);
    for (const key of ['reserve', 'gifts', 'buckets']) y[key] += byKind[key];
  }
  const goals = (state.savings?.goals ?? []).filter(g => !g.completed && !g.archived).map(g => {
    const milestones = sim.milestonesOf(g);
    return { id:g.id, title:g.title, currency:g.currency_code, kind:g.kind_code,
      saved:sim.finalPhase.balances[g.id] ?? 0,
      stages:milestones.map((m,i) => ({ id:m.id ?? `${g.id}:${i}`, title:m.title || g.title, deadline:m.deadline || '',
        date:sim.milestoneDates[g.id]?.[i] || forecastBeyondPlan(sim,g,i)?.date || null })) };
  });
  return { years, goals, warnings:sim.warnings.map(w=>w.code), base:cfg.get('base_currency'), end:sim.planEnd };
}

export function comparePlans(before, after, today) {
  const left = planMetrics(before,today), right = planMetrics(after,today);
  return { before:left, after:right };
}

function changedDates(before, after) {
  const result = [];
  const previousGoals = new Map(before.goals.map(g => [g.id, g]));
  for (const goal of after.goals) {
    const previous = previousGoals.get(goal.id);
    if (!previous) continue;
    const previousStages = new Map(previous.stages.map(s => [s.id, s]));
    for (const stage of goal.stages) {
      const old = previousStages.get(stage.id);
      if (old && old.date !== stage.date) result.push({kind:'date', title:stage.title,
        before:old.date, after:stage.date, deadline:stage.deadline});
    }
  }
  return result;
}

/* В 50 записях храним только итоги годов и реально поменявшиеся даты.
   Старый формат с двумя полными наборами целей по-прежнему читается. */
export function historyComparison(before, after) {
  if (!before || !after) return null;
  return {before:{years:before.years}, after:{years:after.years, base:after.base},
    dates:changedDates(before, after)};
}

export function forecastChanges(comparison, year) {
  if (!comparison) return [];
  const a=comparison.before.years[year]??{}, b=comparison.after.years[year]??{};
  const names={income:'Доходы',expenses:'Расходы и обязательные платежи',reserve:'В подушки',gifts:'На подарки',buckets:'В копилки',free:'Свободный остаток'};
  const result=Object.entries(names).flatMap(([key,title])=>Math.abs((b[key]??0)-(a[key]??0))>0.5
    ?[{kind:'money',title,before:a[key]??0,after:b[key]??0,delta:(b[key]??0)-(a[key]??0),currency:comparison.after.base}]:[]);
  return result.concat(comparison.dates ?? changedDates(comparison.before, comparison.after));
}
