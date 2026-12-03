import { esc } from './dom.js';

export function retainedFact(tracking, month) {
  const start = tracking.settings.started_on.slice(0, 7);
  return month < start || month === start && tracking.settings.fact_mode === 'add';
}

// Archived purchases remain a read-only source of historical monthly facts.
export function baseExpenseFacts(ctx, manual, family = false) {
  if (!ctx.tracking?.enabled) return manual;
  const tracking = ctx.tracking;
  const monthKey = family ? 'month' : 'ym';
  const rows = new Map();
  const keyOf = row => JSON.stringify([row[monthKey], row.category_id, row.item_key ?? '']);
  for (const row of manual) {
    if (retainedFact(tracking, row[monthKey])) rows.set(keyOf(row), { ...row });
  }
  for (const purchase of tracking.purchases) {
    const row = { [monthKey]: purchase.occurred_on.slice(0, 7), amount: 0,
      category_id: family ? purchase.item_id || purchase.category_id : purchase.category_id };
    if (!family) Object.assign(row, {
      item_key: purchase.item_id, item_title: purchase.item_title, category_title: purchase.category_title,
    });
    const key = keyOf(row);
    if (!rows.has(key)) rows.set(key, row);
    if (!purchase.included_in_fact) rows.get(key).amount = Number(rows.get(key).amount) + Number(purchase.total);
  }
  return [...rows.values()];
}

export function expenseFactRows(ctx, manual, family = false) {
  const facts = baseExpenseFacts(ctx,manual ?? [],family);
  const overrides = ctx.tracking?.fact_overrides ?? [];
  if (!overrides.length) return {details:facts, totals:facts};
  const monthKey = family ? 'month' : 'ym';
  const key = f => JSON.stringify([f[monthKey],f.category_id,f.item_key || '']);
  const detailRows = new Map(facts.map(f=>[key(f),f]));
  const categoryTotals = new Map();
  const parents = family ? new Map((ctx.tracking.purchases ?? []).filter(p=>p.item_id).map(p=>[p.item_id,p.category_id])) : null;
  if (parents) for (const c of ctx.state?.family?.categories ?? []) if (c.parent_id) parents.set(c.id,c.parent_id);
  for (const f of overrides) {
    const row = {[monthKey]:f.month,category_id:f.category_id,category_title:f.category_title,amount:f.amount};
    if (!f.item_id) {
      categoryTotals.set(JSON.stringify([f.month,f.category_id]),row);
      continue;
    }
    if (parents) {
      row.category_id = f.item_id;
      parents.set(f.item_id,f.category_id);
    } else Object.assign(row,{item_key:f.item_id,item_title:f.item_title});
    detailRows.set(key(row),row);
  }
  const details = [...detailRows.values()];
  const totals = details.filter(f=>!categoryTotals.has(JSON.stringify([f[monthKey],parents?.get(f.category_id) || f.category_id])));
  return {details,totals:totals.concat([...categoryTotals.values()])};
}

export function trackedFacts(ctx, manual, family = false) {
  return expenseFactRows(ctx,manual,family).totals;
}

export function manualCategoryFact(ctx, month, category, item = '') {
  return ctx.tracking?.fact_overrides?.find(f=>f.month===month && f.category_id===category && (f.item_id || '')===item);
}

export function categoryFactCell(ctx, month, category, amount, item) {
  const manual = manualCategoryFact(ctx,month,category.id,item?.id);
  const title = `Факт · ${item ? `${category.title} / ${item.title}` : category.title}`;
  if (!ctx.canEdit) return `<span${manual?' title="Итог задан вручную"':''}>${esc(ctx.fmt.money(amount))}</span>`;
  return `<div class="tracking-fact-cell"><input type="text" inputmode="decimal" class="tracking-fact-amount${manual?' own':''}"
    data-fact-editor data-id="${esc(category.id)}" data-item="${esc(item?.id ?? '')}" data-month="${esc(month)}" value="${esc(manual?.amount ?? '')}"
    placeholder="${esc(manual?'':ctx.fmt.money(amount))}" aria-label="${esc(title)}" title="${manual?'Введено вручную. Очистите поле, чтобы вернуть расчёт.':'Введите итог вручную'}">
    <small class="danger-text" data-fact-error role="alert" hidden></small></div>`;
}

export function createExpenseFacts(client) {
  let generation = 0;
  let current = null;
  let requestedPlan = null;
  const runningCommands = new Map();
  return {
    get(plan) { return current?.plan === plan ? current.data : null; },
    async load(plan, forConflict = false) {
      if (!client || !plan || runningCommands.has(plan) && !forConflict) return false;
      requestedPlan = plan;
      const request = ++generation;
      const { data, error } = await client.rpc('expense_tracking_get', { p_plan: plan });
      if (request !== generation) return false;
      if (error && error.code !== 'PGRST202') throw new Error(error.message);
      const next = data ?? { unavailable: true };
      const changed = current?.plan !== plan || current?.data.enabled !== next.enabled
        || current?.data.unavailable !== next.unavailable || current?.data.settings?.revision !== next.settings?.revision
        || current?.data.fact_items_supported !== next.fact_items_supported
        || JSON.stringify(current?.data.fact_overrides) !== JSON.stringify(next.fact_overrides);
      current = { plan, data: next };
      return changed;
    },
    async command(plan, action, payload) {
      const request = requestedPlan && requestedPlan !== plan ? null : ++generation;
      runningCommands.set(plan,(runningCommands.get(plan) ?? 0) + 1);
      try {
        if (action !== 'category_fact') throw new Error('Журнал покупок отключён');
        const rpc = 'expense_tracking_set_category_fact';
        const args = { p_plan:plan, p_month:payload.month, p_category:payload.category, p_amount:payload.amount, p_previous:payload.previous };
        if (payload.item) args.p_item = payload.item;
        const { data, error } = await client.rpc(rpc,args);
        if (error) {
          if (error.code === 'PT409' && request === generation) await this.load(plan,true);
          throw Object.assign(new Error(error.message),{code:error.code});
        }
        if (request === generation) current = { plan, data };
      } finally {
        const remaining = runningCommands.get(plan) - 1;
        if (remaining) runningCommands.set(plan,remaining);
        else runningCommands.delete(plan);
      }
    },
  };
}

export function attachExpenseFacts(root, getCtx, render, api, renderReport = render) {
  let factWrites = Promise.resolve();
  let pendingFacts = 0;
  let changedFactPlan = null;
  let redrawingFacts = false;

  function redrawFacts() {
    if (pendingFacts || !changedFactPlan) return;
    const ctx = getCtx();
    if (ctx.state.account?.id !== changedFactPlan) { changedFactPlan = null; return; }
    if (!['facts','dashboard'].includes(ctx.ui.tab)) return;
    const active = root.ownerDocument.activeElement;
    const factFocused = active?.matches('[data-fact-editor]');
    if (!factFocused && active?.matches('input,select,textarea')) return;
    const draft = factFocused && active.value !== active.defaultValue ? active.value : null;
    changedFactPlan = null;
    redrawingFacts = true;
    try { renderReport(); } finally { redrawingFacts = false; }
    if (factFocused) {
      const next = [...root.querySelectorAll('[data-fact-editor]')]
        .find(input=>input.dataset.id===active.dataset.id && input.dataset.item===active.dataset.item && input.dataset.month===active.dataset.month);
      if (next) {
        if (draft !== null) next.value = draft;
        next.focus({preventScroll:true});
        if (draft !== null) next.setSelectionRange(active.selectionStart,active.selectionEnd);
      }
    }
  }

  function factError(input, message = '') {
    input.classList.toggle('bad-value',Boolean(message));
    if (message) input.setAttribute('aria-invalid','true');
    else input.removeAttribute('aria-invalid');
    const error = input.nextElementSibling;
    error.hidden = !message;
    error.textContent = message;
  }

  root.addEventListener('focusout', ({target:input}) => {
    if (redrawingFacts) return;
    if (changedFactPlan) queueMicrotask(redrawFacts);
    if (!input.matches('[data-fact-editor]') || input.disabled) return;
    if (input.value === input.defaultValue && !input.hasAttribute('aria-invalid')) return;
    const ctx = getCtx();
    if (!ctx.canEdit) return;
    const value = input.value.trim();
    const amount = value ? ctx.fmt.parseNumber(value) : null;
    if (value && (amount === null || amount < 0)) {
      factError(input,'Введите неотрицательную сумму');
      return;
    }
    const {id:category,item,month} = input.dataset;
    const previous = input.defaultValue === '' ? null : Number(input.defaultValue);
    factError(input);
    if (amount === previous) { input.value = input.defaultValue; return; }
    const plan = ctx.state.account.id;
    pendingFacts++;
    ctx.ui.trackingFactsSaving = true;
    input.disabled = true;
    factWrites = factWrites.then(async () => {
      try {
        if (getCtx().state.account?.id === plan) {
          await ctx.store.flush();
          if (ctx.store.status() === 'error') throw new Error('Сначала сохраните изменения плана');
        }
        await api.command(plan,'category_fact',{category,item,month,amount,previous});
        if (root.contains(input)) {
          input.defaultValue = input.value = amount ?? '';
          input.classList.toggle('own',amount !== null);
        }
        changedFactPlan = plan;
      } catch (error) {
        if (!root.contains(input)) return;
        if (error.code === 'PT409') {
          const current = manualCategoryFact(getCtx(),month,category,item);
          input.defaultValue = current?.amount ?? '';
          input.classList.toggle('own',Boolean(current));
        }
        factError(input,error.message);
      } finally {
        input.disabled = false;
        pendingFacts--;
        ctx.ui.trackingFactsSaving = pendingFacts > 0;
        redrawFacts();
      }
    });
  });
}
