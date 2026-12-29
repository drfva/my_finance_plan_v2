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
  const info = (m, kind, entry, index) => {
    const b = entry ?? m[kind];
    const label = entry ? fmt.date(entry.date) : m.month === 'year' ? `${year} год` : fmt.month(m.month);
    const name = entry ? entryTitle(entry) : kind === 'automatic' ? 'Автоматические выплаты' : 'Разовые выплаты';
    const id = `income-info-${year}-${m.month}-${kind}${entry ? `-${index}` : ''}`;
    return `<button class="ghost small income-info" popovertarget="${id}" title="Расшифровка дохода"
      aria-label="${esc(`Расшифровка: ${name}, ${label}`)}">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>
        </svg></button>
      <div class="income-popover" id="${id}" popover>
        <b>${esc(label)} · ${esc(name)}</b>${taxBreakdown(b)}
        ${entry?.kind && entry.title ? `<p class="small-note">${esc(entry.title)}</p>` : ''}
        ${b.manualTax ? '<p class="small-note">Часть сумм на руки подтверждена вручную; фактический налог учтён в итоге.</p>' : ''}
        ${kind === 'automatic' ? `<p class="small-note">Отдельно по датам поступления ${m.month === 'year' ? 'в этом году' : 'в этом месяце'}. Эти суммы уже учтены в выплатах по расчётным периодам и повторно к доходу не прибавляются.</p>
          <dl><dt>Отпускные на руки</dt><dd>${esc(fmt.money(m.vacation.net))}</dd>
          <dt>Больничный на руки</dt><dd>${esc(fmt.money(m.sick.net))}</dd></dl>
          ${m.missingSickDates > 0 ? `<p class="small-note">Для распределённых сумм больничного ${esc(fmt.money(m.missingSickDates))} не указана дата поступления. Они не включены в справку по фактическим датам.</p>` : ''}` : ''}
      </div>`;
  };
  const oneOff = m => {
    const entries = m.oneOffEntries;
    if (m.month === 'year' || !entries.length) {
      return `<span class="income-value">${money(m.oneOff.net)}${m.oneOff.tax > 0 ? info(m, 'oneOff') : ''}</span>`;
    }
    return `<div class="income-one-offs">${entries.map((entry, i) => `<div class="income-one-off">
      <span class="income-one-off-name" title="${esc([fmt.date(entry.date), entry.title].filter(Boolean).join(' · '))}">${esc(entryTitle(entry))}</span>
      <span class="income-value">${money(entry.net)}${entry.tax > 0 ? info(m, 'oneOff', entry, i) : ''}</span>
    </div>`).join('')}${entries.length > 1 ? `<b>Итого ${money(m.oneOff.net)}</b>` : ''}</div>`;
  };
  const cells = m => `${report.slots.map(s => `<td class="num">${money(m.slots.get(s.key) ?? 0)}</td>`).join('')}
    <td class="num"><span class="income-value">${money(m.automatic.net)}${info(m, 'automatic')}</span></td>
    <td class="num">${oneOff(m)}</td>
    <td class="num"><b>${money(m.automatic.net + m.oneOff.net)}</b></td>`;
  return card({ title: `Доход по месяцам ${year}`,
    note: 'Автоматические выплаты показаны по расчётным месяцам, на руки, с распределёнными отпускными и больничным. '
      + 'Разовые показаны отдельно по дате поступления. Кнопка информации раскрывает начисления и НДФЛ конкретной выплаты или итога за год.',
    body: report.months.length ? table({
      head: ['Месяц', ...report.slots.map(s => ({ title: s.title, cls: 'num' })),
        { title: 'Всего', cls: 'num' }, { title: 'Разовые выплаты', cls: 'num' }, { title: 'Общий доход', cls: 'num' }],
      rows: report.months.map(m => `<tr data-income-month="${m.month}"><td><b>${esc(fmt.month(m.month, { withYear: false }))}</b></td>${cells(m)}</tr>`),
      foot: `<tr><td><b>Итого за год</b></td>${cells(report.totals)}</tr>`,
    }) : '<div class="muted">Выплат в этом году нет.</div>',
  });
}
