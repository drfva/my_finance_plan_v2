import { esc, card, table } from './dom.js';
import { buildIncomeReport } from '../engine/income-report.js';
import { manualIncomeTitle } from './income-kinds.js';

export function renderIncomeReport(ctx, report = buildIncomeReport({ state: ctx.state, income: ctx.income ?? ctx.sim.income, year: ctx.year })) {
  const { fmt, year } = ctx;
  const money = n => esc(fmt.money(n));
  const entryTitle = entry => entry.kind ? manualIncomeTitle(entry.kind) : entry.title || manualIncomeTitle();
  const taxBreakdown = b => {
    const rates = b.rates ? [...b.rates] : (b.parts ?? []).map(p => [p.rate, p.amount]);
    const lines = rates.filter(([, amount]) => amount > 0).sort(([a], [b]) => a - b);
    const rateText = lines.length ? lines.map(([rate, amount]) => `${fmt.percent(rate, 2)} — ${fmt.money(amount)}`).join(', ') : b.tax > 0 ? 'по подтверждённой сумме' : 'не удерживается';
    return `<dl><dt>Начислено до НДФЛ</dt><dd>${money(b.gross)}</dd>
      <dt>Ставки НДФЛ${b.manualTax ? ' по расчёту' : ''}</dt><dd>${esc(rateText)}</dd>
      <dt>НДФЛ, всего</dt><dd>${money(b.tax)}</dd><dt>На руки</dt><dd>${money(b.net)}</dd></dl>`;
  };
  const oneOffDetails = entries => `<ul class="income-breakdown" aria-label="Разовые выплаты по датам">${entries.map(entry => `<li>
    <b>${esc(entryTitle(entry))} · ${esc(fmt.date(entry.date))}</b>
    ${entry.kind && entry.title ? `<div class="small-note">${esc(entry.title)}</div>` : ''}
    ${taxBreakdown(entry)}
  </li>`).join('')}</ul>`;
  const info = (m, kind) => {
    const b = m[kind];
    const automatic = kind === 'automatic';
    const annual = m.month === 'year';
    const label = annual ? `${year} год` : fmt.month(m.month);
    const name = automatic ? 'Автоматические выплаты' : 'Разовые выплаты';
    const id = `income-info-${year}-${m.month}-${kind}`;
    return `<button class="ghost small income-info" popovertarget="${id}" title="Расшифровка дохода"
      aria-label="${esc(`Расшифровка: ${name}, ${label}`)}">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9"/>${automatic ? '<path d="M12 11v6M12 7h.01"/>' : '<path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 2-2.5 2-2.5 4M12 16.5h.01"/>'}
        </svg></button>
      <div class="income-popover" id="${id}" popover>
        <b>${esc(label)} · ${esc(name)}</b>${taxBreakdown(b)}
        ${b.manualTax ? '<p class="small-note">Часть сумм на руки подтверждена вручную; фактический налог учтён в итоге.</p>' : ''}
        ${automatic ? `<p class="small-note">Отдельно по датам поступления ${annual ? 'в этом году' : 'в этом месяце'}. Эти суммы уже учтены в выплатах по расчётным периодам и повторно к доходу не прибавляются.</p>
          <dl><dt>Отпускные на руки</dt><dd>${esc(fmt.money(m.vacation.net))}</dd>
          <dt>Больничный на руки</dt><dd>${esc(fmt.money(m.sick.net))}</dd></dl>
          ${m.missingSickDates > 0 ? `<p class="small-note">Для распределённых сумм больничного ${esc(fmt.money(m.missingSickDates))} не указана дата поступления. Они не включены в справку по фактическим датам.</p>` : ''}` : oneOffDetails(m.oneOffEntries)}
      </div>`;
  };
  const cells = m => `${report.slots.map(s => `<td class="num">${money(m.slots.get(s.key) ?? 0)}</td>`).join('')}
    <td class="num"><div class="income-value">${money(m.automatic.net)}${info(m, 'automatic')}</div></td>
    <td class="num"><div class="income-value">${money(m.oneOff.net)}${m.oneOffEntries.length ? info(m, 'oneOff') : ''}</div></td>
    <td class="num"><b>${money(m.automatic.net + m.oneOff.net)}</b></td>`;
  return card({ title: `Доход по месяцам ${year}`,
    note: 'Автоматические выплаты показаны по расчётным месяцам, на руки, с распределёнными отпускными и больничным. '
      + 'Разовые входят в месяц поступления. Нажмите «?», чтобы увидеть состав суммы и НДФЛ.',
    body: report.months.length ? table({
      head: ['Месяц', ...report.slots.map(s => ({ title: s.title, cls: 'num' })),
        { title: 'Всего', cls: 'num' }, { title: 'Разовые выплаты', cls: 'num' }, { title: 'Общий доход', cls: 'num' }],
      rows: report.months.map(m => `<tr data-income-month="${m.month}"><td><b>${esc(fmt.month(m.month, { withYear: false }))}</b></td>${cells(m)}</tr>`),
      foot: `<tr><td><b>Итого за год</b></td>${cells(report.totals)}</tr>`,
    }) : '<div class="muted">Выплат в этом году нет.</div>',
  });
}
