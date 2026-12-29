/* ---------------------------------------------------------------------
   savings.js — цели, этапы, циклы, подарки, прогресс.

   Этапы цели (goal_milestones) — ПРИРОСТЫ: каждый этап набирается с нуля после
   закрытия предыдущего, общая сумма цели = сумма этапов. Этапы идут по сроку,
   без срока — в конце. У цели без этапов один этап: target_amount к deadline.
   Закрытый этап засчитан навсегда, даже если деньги потом потрачены.

   Деньги копилки лежат одной суммой: пополнения (deposit, transfer_in) её
   увеличивают, траты и переводы (spend, transfer_out) уменьшают — на свою дату.
   Этап закрыт, если на его срок денег в копилке хватало; закрытый этап держит
   свою сумму в резерве, остальное идёт в прогресс следующего этапа.
   Прошедший этап — тот, чей срок позади (на дату движения или просто на сегодня).
   Он накоплен, заново не открывается, и отложенное на него — доступный резерв.
   Отток денег берёт по порядку: накопленное на прошедшие этапы — с самого
   раннего; потом прогресс текущего этапа; и только потом откатывает закрытые
   этапы, чей срок ещё впереди — к ним мы ещё идём, и на их дату денег уже не
   хватит. Вид оттока (трата или перевод) роли не играет.

   У вручную закрытой цели completion_snapshot хранит прогресс на дату закрытия.
   После этой даты движения меняют баланс и остатки резервов, но не этот прогресс.

   Для открытой цели: баланс копилки = сумма резервов закрытых этапов + прогресс
   текущего (в минусе резервы и прогресс нулевые, а минус — это долг, который
   закрывает первое же пополнение).

   Циклы (goal_cycles) и праздники (gift_events) — шаблоны: syncGenerated
   разворачивает их в этапы и траты с source = 'cycle' / 'gift'. Строку, которую
   пользователь изменил (user_edited), генератор больше не трогает; удалённые
   вхождения цикла лежат в goal_cycle_skips и не возвращаются.

   Суммы целей — в валюте цели. В базовую валюту их переводит allocation.js.
--------------------------------------------------------------------- */

import { addDays, addMonths, parts, clampDay, daysInclusive } from './dates.js';
import {purposeTracker} from './goal-purpose.js';

const byDeadline = (a, b) => {
  const ka = a.deadline || '9999-99-99';
  const kb = b.deadline || '9999-99-99';
  return ka < kb ? -1 : ka > kb ? 1 : (a.sort_order ?? 0) - (b.sort_order ?? 0);
};

/* Закрытые цели не занимают места в очереди. Порядок остальных сохраняется. */
export function normalizeGoalPriorities(goals) {
  const priorities = new Map();
  const kinds = new Set(goals.map(g => g.kind_code));
  for (const kind of kinds) {
    goals.filter(g => g.kind_code === kind && !g.completed && !g.archived)
      .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
      .forEach((g, i) => priorities.set(g.id, i + 1));
  }
  return goals.map(g => ({ ...g, priority: priorities.get(g.id) ?? null }));
}

/* Этапы цели по порядку набора */
export function milestonesOf(goal, milestones) {
  const own = milestones.filter(m => m.goal_id === goal.id).sort(byDeadline);
  if (own.length) return own.map(m => ({ ...m, target: Number(m.target) || 0 }));
  return [{ id: '_main', goal_id: goal.id, title: goal.title, target: Number(goal.target_amount) || 0, deadline: goal.deadline || null }];
}

export const goalTotal = (goal, milestones) => milestonesOf(goal, milestones).reduce((s, m) => s + m.target, 0);

const isOutflow = kind => kind === 'spend' || kind === 'transfer_out';

/* ------------------------------------------------------------------ учёт этапов */

export function createTracker({ goals, milestones=[], today = '' }) {
  return purposeTracker({goals,milestones,today},createCashTracker,new Map(goals.map(g=>[g.id,milestonesOf(g,milestones)])));
}

function createCashTracker({ goals, milestones, today = '' }) {
  const completions = new Map(goals.filter(g => g.completed && g.completion_snapshot)
    .map(g => [g.id, g.completion_snapshot]));
  const ms = new Map();
  const balance = new Map();
  const idx = new Map();
  const phaseSaved = new Map();
  const dates = new Map();       // goal → [дата закрытия этапа | 'pre' | null]
  const pool = new Map();        // деньги закрытых этапов, ещё не потраченные
  const log = [];                // все движения по копилкам, по порядку

  function close(gid, i, date) {
    dates.get(gid)[i] = date;
    pool.get(gid).push({ idx: i, deadline: ms.get(gid)[i].deadline || '', left: ms.get(gid)[i].target });
  }

  function advance(gid, date) {
    const list = ms.get(gid);
    while (idx.get(gid) < list.length && balance.get(gid) >= -1e-9 && phaseSaved.get(gid) >= list[idx.get(gid)].target - 1e-9) {
      phaseSaved.set(gid, phaseSaved.get(gid) - list[idx.get(gid)].target);
      close(gid, idx.get(gid), date);
      idx.set(gid, idx.get(gid) + 1);
    }
  }

  /* Запись движения: сколько стало в копилке и что при этом случилось с этапами */
  function entry(gid, date, delta, before, note) {
    const frozen = completionAt(gid, date);
    const after = frozen ? milestoneDates(gid) : dates.get(gid);
    const closed = [], reopened = [];
    after.forEach((v, i) => {
      if (v && !before[i]) closed.push(i);
      if (!v && before[i]) reopened.push(i);
    });
    const funded = (i) => {
      if (frozen) {
        const reservedBefore = ms.get(gid).slice(0, i)
          .reduce((sum, m, n) => sum + (after[n] ? m.target : 0), 0);
        return Math.min(ms.get(gid)[i].target, Math.max(0, balance.get(gid) - reservedBefore));
      }
      const c = (pool.get(gid) ?? []).findLast(x => x.idx === i);
      return c ? Math.max(0, c.left) : 0;
    };
    return {
      goal_id: gid, date, delta,
      balance: balance.get(gid),
      phase: { ...phase(gid, date || '') },
      closed: frozen ? [] : closed,
      reopened: frozen ? [] : reopened,
      drained: after.map((v, i) => (v && funded(i) <= 0.0001 ? i : -1)).filter(i => i >= 0),
      note,
    };
  }
  const completionAt = (gid, date) => {
    const snapshot = completions.get(gid);
    return snapshot && date >= snapshot.date ? snapshot : null;
  };
  const phase = (gid, date = '9999-12-31') => completionAt(gid, date)?.phase
    ?? { idx: idx.get(gid) ?? 0, saved: phaseSaved.get(gid) ?? 0 };
  const milestoneDates = gid => {
    const snapshot = completions.get(gid);
    if (!snapshot) return [...dates.get(gid)];
    const frozen = new Map(snapshot.milestones.map(m => [m.id, m.date]));
    return ms.get(gid).map(m => frozen.get(m.id) ?? null);
  };

  for (const g of goals) {
    const list = milestonesOf(g, milestones);
    const start = Number(g.starting_balance) || 0;
    ms.set(g.id, list);
    balance.set(g.id, start);
    idx.set(g.id, 0);
    phaseSaved.set(g.id, start);
    dates.set(g.id, list.map(() => null));
    pool.set(g.id, []);
    const before = [...dates.get(g.id)];
    advance(g.id, 'pre');
    log.push(entry(g.id, null, start, before, { source: 'start' }));
  }


  /* Прошедший этап: его срок позади — на дату движения или просто на сегодня.
     Такой этап — история: он был накоплен к сроку, заново не открывается, а
     накопленное на него лежит в копилке и тратится в первую очередь. */
  const passed = (deadline, date) => !!deadline && (date >= deadline || (!!today && deadline < today));

  function deposit(gid, amount, date, note = null) {
    if (!amount || !ms.has(gid)) return;
    const before = [...dates.get(gid)];
    balance.set(gid, balance.get(gid) + amount);
    // если копилка была в минусе, пополнение сначала закрывает этот минус
    const credited = Math.min(amount, Math.max(0, balance.get(gid)));
    phaseSaved.set(gid, phaseSaved.get(gid) + credited);
    advance(gid, date);
    log.push(entry(gid, date, amount, before, note));
  }

  function withdraw(gid, amount, date, note = null) {
    if (!ms.has(gid)) return;
    const before = [...dates.get(gid)];
    balance.set(gid, balance.get(gid) - amount);
    const list = ms.get(gid);
    const closed = pool.get(gid);
    let left = amount;
    // 1. накопленное на прошедшие этапы — с самого раннего: их сроки позади,
    //    эти деньги уже отложены и тратятся первыми
    for (const c of closed) {
      if (left <= 0.0001) break;
      if (c.left <= 0.0001 || !passed(c.deadline, date)) continue;
      const take = Math.min(left, c.left);
      c.left -= take;
      left -= take;
    }
    // 2. прогресс текущего этапа
    const take = Math.min(left, phaseSaved.get(gid));
    phaseSaved.set(gid, phaseSaved.get(gid) - take);
    left -= take;
    // 3. этапы, чей срок ещё впереди, — откатываем с последнего
    while (left > 0.0001 && idx.get(gid) > 0) {
      const prevIdx = idx.get(gid) - 1;
      const prev = list[prevIdx];
      const at = closed.findLastIndex(c => c.idx === prevIdx);
      const funded = at >= 0 ? closed[at].left : 0;
      // Уже оплаченная покупка может обнулить денежную потребность этапа.
      // Пропускаем такой пустой резерв, чтобы проверить деньги предыдущего.
      if(prev.target<=.0001&&!passed(prev.deadline,date)){
        idx.set(gid,prevIdx);dates.get(gid)[prevIdx]=null;if(at>=0)closed.splice(at,1);continue;
      }
      if (funded <= 0.0001) break;      // резерв этапа уже израсходован
      if (passed(prev.deadline, date)) break;
      // срок ещё впереди: на его дату денег не хватит — открываем этап заново
      idx.set(gid, prevIdx);
      dates.get(gid)[prevIdx] = null;
      closed.splice(at, 1);
      const back = Math.min(left, funded);
      phaseSaved.set(gid, Math.max(0, funded - back));
      left -= back;
    }
    // 4. если в копилке всё равно не хватило — добираем из того, что осталось
    for (let i = closed.length - 1; i >= 0 && left > 0.0001; i--) {
      const drain = Math.min(left, closed[i].left);
      closed[i].left -= drain;
      left -= drain;
    }
    log.push(entry(gid, date, -amount, before, note));
  }

  function apply(tx) {
    const amount = Math.abs(Number(tx.amount) || 0);
    const note = { source: 'tx', kind: tx.kind, title: tx.title || '', id: tx.id,
      counterparty_id: tx.counterparty_id || null, milestone_id: tx.milestone_id || null, purpose:tx.purpose||'other' };
    if (isOutflow(tx.kind)) withdraw(tx.goal_id, amount, tx.date, note);
    else deposit(tx.goal_id, amount, tx.date, note);
  }

  /* Стоимость меняется в дату покупки, без пересчёта прошлых движений. */
  function purchase(tx, credit) {
    const gid = tx.goal_id, list = ms.get(gid);
    const index = list?.findIndex(m => m.id === (tx.milestone_id || '_main')) ?? -1;
    if (index < 0) return apply(tx);
    const before = [...dates.get(gid)];
    apply(tx);
    const raw = log.pop();
    list[index].target = Math.max(0, list[index].target - credit);
    const reserve = pool.get(gid).find(c => c.idx === index);
    if (reserve) {
      // Если трата затронула другой этап, освобождённая стоимость выбранного
      // этапа возвращает деньги в текущий прогресс.
      const released = Math.max(0, reserve.left - list[index].target);
      reserve.left -= released;
      phaseSaved.set(gid, phaseSaved.get(gid) + released);
    }
    advance(gid, tx.date);
    log.push(entry(gid, tx.date, raw.delta, before, raw.note));
  }

  return {
    milestones: gid => ms.get(gid) ?? [],
    phase,
    /* Все движения по копилке по порядку: пополнения плана, траты и переводы */
    ledger: gid => log.filter(e => e.goal_id === gid),
    balance: gid => balance.get(gid) ?? 0,
    reserves: gid => (pool.get(gid) ?? []).map(c => ({ ...c })), purchase,
    deposit, withdraw, apply,
    snapshot(date = '9999-12-31') {
      const out = { balances: {}, phase: {} };
      for (const gid of ms.keys()) {
        out.balances[gid] = balance.get(gid);
        out.phase[gid] = { ...phase(gid, date) };
      }
      return out;
    },
    milestoneDates: () => Object.fromEntries([...dates.keys()].map(gid => [gid, milestoneDates(gid)])),
    /* Сколько денег закрытого этапа ещё лежит в копилке: null — этап не закрыт,
       0 — было накоплено к сроку и потрачено. */
    milestoneFunded: () => Object.fromEntries([...dates].map(([gid, v]) => {
      if (completions.has(gid)) {
        let available = Math.max(0, balance.get(gid));
        return [gid, milestoneDates(gid).map((date, i) => {
          if (!date) return null;
          const funded = Math.min(available, ms.get(gid)[i].target);
          available -= funded;
          return funded;
        })];
      }
      return [gid, v.map((d, i) => {
        if (!d) return null;
        const c = (pool.get(gid) ?? []).findLast(x => x.idx === i);
        return c ? Math.max(0, c.left) : 0;
      })];
    })),
  };
}

/* Сколько засчитано в цель по снимку этапов: закрытые этапы + прогресс текущего */
export function progressOf(list, phase) {
  let sum = 0;
  for (let i = 0; i < phase.idx && i < list.length; i++) sum += list[i].target;
  if (phase.idx < list.length) sum += phase.saved;
  for(let i=phase.idx;i<list.length;i++)sum+=Math.max(0,Math.min(list[i].target,phase.paid?.[i]??0)-(phase.purchaseDebt?.[i]??0));
  return sum;
}

/* ------------------------------------------------------------------ генераторы */

/* Даты вхождений цикла до даты until (включительно) */
export function cycleDates(cycle, until, units = []) {
  if (!cycle.start_date) return [];
  const every = Math.max(1, Number(cycle.every_n) || 1);
  const ref = units.find(u => u.code === cycle.period_unit);
  const limit = cycle.repeats ? Number(cycle.repeats) : Infinity;
  const out = [];
  for (let k = 0; k < limit && k < 1000; k++) {
    let d;
    if (cycle.period_unit === 'day' || cycle.period_unit === 'week' || ref?.days) {
      d = addDays(cycle.start_date, k * every * (ref?.days ?? (cycle.period_unit === 'week' ? 7 : 1)));
    } else {
      const { y, m, d: day } = parts(cycle.start_date);
      const t = addMonths(y, m, k * every * (cycle.period_unit === 'year' ? 12 : 1));
      d = clampDay(t.y, t.m, day);
    }
    if (until && d > until) break;
    out.push(d);
  }
  return out;
}

/* Сумма праздника на год: за этот год, иначе за ближайший прошлый, иначе за ближайший будущий */
export function giftAmountForYear(eventId, amounts, year) {
  const own = amounts.filter(a => a.event_id === eventId).sort((a, b) => a.year - b.year);
  let found = null;
  for (const a of own) { if (a.year <= year) found = a; }
  return Number((found ?? own[0])?.amount) || 0;
}

/* Развернуть циклы и праздники в этапы и траты.
   Возвращает новые goal_milestones и goal_transactions и признак changed. */
export function syncGenerated({ savings = {}, gifts = {}, until, years = [], units = [], goalKinds = {} }) {
  const goals = savings.goals ?? [];
  const goalIds = new Set(goals.map(g => g.id));
  const giftsGoal = goals.find(g => (goalKinds[g.kind_code] ?? g.kind_code) === 'gifts' || g.kind_code === 'gifts');
  const skips = new Set((savings.goal_cycle_skips ?? []).map(s => `${s.cycle_id}|${s.occurrence_key}`));
  const wantMs = [];
  const wantTx = [];
  // вхождение, которое пользователь правил (этап или его трату), генератор не трогает целиком:
  // ни этап, ни его трату — они остаются такими, какими их оставили руками
  const edited = new Set([
    ...(savings.goal_milestones ?? []).filter(m => m.user_edited).map(m => m.id),
    ...(savings.goal_transactions ?? []).filter(t => t.user_edited && t.milestone_id).map(t => t.milestone_id),
  ]);

  for (const c of savings.goal_cycles ?? []) {
    if (c.enabled === false || !goalIds.has(c.goal_id)) continue;
    const goal = goals.find(g => g.id === c.goal_id);
    for (const date of cycleDates(c, until, units)) {
      if (skips.has(`${c.id}|${date}`)) continue;
      const msId = `cyc:${c.id}:${date}`;
      if (edited.has(msId)) continue;
      wantMs.push({
        id: msId, goal_id: c.goal_id, title: c.title || goal.title, target: Number(c.amount) || 0, deadline: date,
        source: 'cycle', source_ref: c.id, occurrence_key: date, user_edited: false, sort_order: 0,
      });
      if (c.auto_spend !== false) {
        wantTx.push({
          id: `${msId}:spend`, goal_id: c.goal_id, date, amount: Number(c.amount) || 0, kind: 'spend',
          title: c.title || goal.title, counterparty_id: null, milestone_id: msId,
          source: 'cycle', occurrence_key: date, user_edited: false, purpose:'other',
        });
      }
    }
  }

  const amounts = gifts.gift_event_amounts ?? [];
  const existingGifts = new Set([
    ...(savings.goal_milestones ?? []).filter(m => m.source === 'gift').map(m => m.id),
    ...(savings.goal_transactions ?? []).filter(t => t.source === 'gift').map(t => t.milestone_id),
  ]);
  for (const e of gifts.gift_events ?? []) {
    const goalId = e.goal_id && goalIds.has(e.goal_id) ? e.goal_id : giftsGoal?.id;
    if (!goalId || !e.day || !e.month) continue;
    const ownAmounts = amounts.filter(a => a.event_id === e.id);
    const budgetYears = new Set(ownAmounts.map(a => Number(a.year)));
    const firstYear = Number(e.base_year) || Math.min(...budgetYears);
    const once = e.repeat_kind === 'once';
    const ys = once ? [Number(e.base_year)].filter(Boolean) : years;
    for (const y of ys) {
      const msId = `gift:${e.id}:${y}`;
      // Дата в прошлом остаётся в плане. Более ранний год требует записанного бюджета или этапа.
      if (!once && y < firstYear && !budgetYears.has(y) && !existingGifts.has(msId)) continue;
      if (edited.has(msId)) continue;
      const date = clampDay(y, e.month, e.day);
      const amount = giftAmountForYear(e.id, ownAmounts, y);
      const title = `${e.title || 'Праздник'} ${y}`;
      wantMs.push({
        id: msId, goal_id: goalId, title, target: amount, deadline: date,
        source: 'gift', source_ref: e.id, occurrence_key: String(y), user_edited: false, sort_order: 0,
      });
      wantTx.push({
        id: `${msId}:spend`, goal_id: goalId, date, amount, kind: 'spend', title, counterparty_id: null,
        milestone_id: msId, source: 'gift', occurrence_key: String(y), user_edited: false, purpose:'other',
      });
    }
  }

  /* Что остаётся из существующих строк: ручные, правленые руками и всё,
     что относится к закреплённому вхождению (его этап и его трата). */
  const pinned = occurrenceId => edited.has(occurrenceId);
  function merge(existing, wanted, occurrenceOf) {
    const keep = existing.filter(r => r.source === 'manual' || !r.source || r.user_edited || pinned(occurrenceOf(r)));
    const kept = new Set(keep.map(r => r.id));
    const out = [...keep, ...wanted.filter(r => !kept.has(r.id))];
    return out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
  const goal_milestones = merge(savings.goal_milestones ?? [], wantMs, r => r.id);
  const goal_transactions = merge(savings.goal_transactions ?? [], wantTx, r => r.milestone_id);
  // порядок ключей в строках из базы другой, поэтому сравниваем с отсортированными ключами
  const stable = r => JSON.stringify(Object.keys(r).sort().map(k => [k, r[k]]));
  const norm = list => [...list].map(stable).sort().join('\n');
  const changed = norm(goal_milestones) !== norm(savings.goal_milestones ?? [])
    || norm(goal_transactions) !== norm(savings.goal_transactions ?? []);
  return { goal_milestones, goal_transactions, changed };
}
