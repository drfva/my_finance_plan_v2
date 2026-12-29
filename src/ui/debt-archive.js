import { esc } from './dom.js';

// Архив — фильтр экрана. Исходные операции и снимки выплат остаются в плане.
export function archiveToggle(key, open, count) {
  if (!count) return '';
  return `<button class="ghost small debt-archive" data-toggle="${esc(key)}" aria-expanded="${open}">${open ? 'Скрыть архив' : 'Архив'} (${count})</button>`;
}

export function installmentStatus(payments, schedule, today) {
  let paid = 0, remaining = 0, sum = 0;
  for (const payment of payments) {
    const entry = schedule.get(payment.id);
    const amount = Number(payment.amount) || 0;
    // Для платежа до начала плана единственная известная дата — дата части.
    const covered = entry?.target
      ? entry.allocations.reduce((s, a) => s + (a.pay_date <= today ? a.amount : 0), 0)
      : payment.pay_date && payment.pay_date <= today ? amount : 0;
    sum += amount;
    remaining += Math.max(0, amount - covered);
    if (amount > 0 && covered >= amount - 0.000001) paid++;
  }
  return { paid, remaining, sum };
}

// У карты общий долг. Для показа считаем старшие покупки погашенными
// первыми, поэтому остаток на сегодня распределяем с конца списка трат.
export function partitionCardOps(operations, state, today) {
  const sorted = [...operations].sort((a, b) =>
    (a.op_date || '').localeCompare(b.op_date || '') ||
    (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id.localeCompare(b.id));
  const archived = new Set();
  let debt = state.debt;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const op = sorted[i];
    const amount = Math.abs(Number(op.amount) || 0);
    if (!op.op_date || op.op_date > today || !amount) continue;
    if (!state.cycleStart || op.op_date < state.cycleStart) archived.add(op);
    else if (op.kind === 'spend') {
      if (debt <= 0.000001) archived.add(op);
      debt -= amount;
    }
  }
  return {
    active: sorted.filter(op => !archived.has(op)),
    archived: sorted.filter(op => archived.has(op)),
  };
}
