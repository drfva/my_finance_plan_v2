import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createConfig } from '../src/core/config.js';
import { changesBetween, reverseChanges } from '../src/core/plan-history.js';
import { simulate, freezePeriods } from '../src/engine/allocation.js';
import { render as credits } from '../src/ui/credits.js';
import { render as installments } from '../src/ui/installments.js';
import { attachEditing, deleteRow } from '../src/ui/edit.js';

const sample = JSON.parse(readFileSync(new URL('../tools/preview/state.json',import.meta.url)));
const card = {id:'c', title:'Кредитка', grace_days:60, currency_code:'RUB'};
const op = (id, op_date, amount, kind='spend') => ({id, title:id, card_id:'c', kind, op_date, amount});
const purchase = (id, total) => ({id, title:id, total, parts:1, every_n:1, period_unit:'month'});
const part = (id, installment_id, pay_date, amount) => ({id, installment_id, pay_date, amount});
function context(debts, periods = []) {
  const state = structuredClone(sample);
  Object.assign(state, {debts, savings:{goals:[]}, expenses:{}, gifts:{}, facts:{}});
  state.settings = {account_settings:{},allocation_rules:['credits','installments'].map((stage_code,i) =>
    ({stage_code, priority:i+1, enabled:true, params:{early_repayment:false}}))};
  state.income = {periods:periods.map(([id,pay_date,income_net]) => ({
    id, pay_date, year:2027, window_start:pay_date, window_end:pay_date, income_net, calc_mode:'manual', taxable:false,
  }))};
  const cfg = createConfig(state);
  const ctx = {state, cfg, fmt:cfg.formatter(), today:'2027-03-05', canEdit:true, ui:{open:new Set(['card:c'])}};
  ctx.refresh = () => {ctx.sim = simulate(state,cfg,{today:ctx.today});};
  ctx.store = {state, updates:0, update(domain, change){ change(state[domain]); this.updates++; ctx.refresh(); }};
  ctx.refresh();
  return ctx;
}

test('кредитка скрывает закрытый период и оставляет будущую покупку даже при нулевом долге', () => {
  const ctx = context({credit_cards:[card],credit_card_ops:[
    op('Прошлая','2027-01-01',200),op('Возврат','2027-01-05',200,'payment'),
    op('Плановая','2027-04-01',500),op('Новая','2027-03-05',0),
  ]},[['p','2027-04-20',500]]);
  const before = structuredClone(ctx.state);
  const html = credits(ctx);
  assert.doesNotMatch(html,/Прошлая|Возврат|01\.01\.2027/);
  assert.match(html,/Плановая/);
  assert.match(html,/Новая/);
  assert.match(html,/Архив \(2\)/);
  assert.match(html,/Удалить покупку/);
  ctx.ui.open.add('archive:credit:c');
  assert.match(credits(ctx),/Прошлая/);
  assert.match(credits(ctx),/Возврат/);
  assert.deepEqual(ctx.state,before);
  assert.doesNotMatch(credits({...ctx,canEdit:false}),/data-del=/);
});

test('кредитка при частичном погашении закрывает старые траты первыми, будущие платежи не засчитывает', () => {
  const ctx = context({credit_cards:[card],credit_card_ops:[
    op('Вторая','2027-02-02',400),op('Первая','2027-02-01',100),op('Часть','2027-02-04',50,'payment'),
  ],credit_payment_overrides:[{card_id:'c',period_id:'now',amount:100}]},
  [['now','2027-03-05',100],['later','2027-03-20',500]]);
  assert.doesNotMatch(credits(ctx),/Первая/);
  assert.match(credits(ctx),/Вторая/);
  assert.equal(ctx.sim.rows[1].debtPayments.c,350);
  ctx.today='2027-03-20';
  assert.doesNotMatch(credits(ctx),/Вторая|Часть/);
  assert.match(credits(ctx),/Архив \(3\)/);
});

test('удаление покупки с кредитки требует подтверждения и оставляет карту и другие операции', t => {
  const ctx = context({credit_cards:[card],credit_card_ops:[op('Одна','2027-04-01',100),op('Другая','2027-04-02',200)]},
    [['next','2027-04-20',1000]]);
  const listeners = [];
  attachEditing({addEventListener(type,fn){ if (type === 'click') listeners.push(fn); }},ctx.store,()=>ctx,e=>{throw e;});
  let accepted = false;
  const old = globalThis.window;
  t.after(()=>{ if (old === undefined) delete globalThis.window; else globalThis.window = old; });
  globalThis.window = {confirm:()=>accepted};
  const del = {dataset:{del:'debts|credit_card_ops',key:JSON.stringify({id:'Одна'}),confirm:'Удалить покупку?'}};
  const click = () => listeners.forEach(fn=>fn({target:{closest:s=>s==='[data-del]'?del:null}}));
  assert.match(credits(ctx),/data-confirm="Удалить покупку «Одна»/);
  click();
  assert.equal(ctx.store.updates,0);
  accepted = true;
  click();
  assert.equal(ctx.state.debts.credit_cards.length,1);
  assert.deepEqual(ctx.state.debts.credit_card_ops.map(o=>o.id),['Другая']);
  assert.equal(ctx.sim.rows[0].debtPayments.c,200);
});

test('рассрочки скрывают только полностью погашенные покупки, в общей выплате остаётся правильная сумма', () => {
  const ctx = context({installments:[purchase('Закрытая',300),purchase('Текущая',500),purchase('Черновик',0)],
    installment_payments:[part('a','Закрытая','2027-03-06',300),part('b','Текущая','2027-03-06',100),part('c','Текущая','2027-04-06',400)]},
  [['now','2027-03-05',500],['next','2027-04-05',500]]);
  const html = installments(ctx);
  assert.doesNotMatch(html,/Закрытая/);
  assert.match(html,/Архив \(1\)/);
  assert.match(html,/Текущая/);
  assert.match(html,/Черновик/);
  assert.ok(html.includes(`<td class="num">${ctx.fmt.money(100)}</td>`));
  assert.equal(ctx.sim.rows[0].installmentsTotal,400);
  ctx.ui.open.add('archive:installments');
  assert.match(installments(ctx),/Закрытая/);
  assert.ok(installments(ctx).includes(`<td class="num">${ctx.fmt.money(400)}</td>`));
  assert.doesNotMatch(installments({...ctx,canEdit:false}),/data-del=/);
});

test('рассрочки учитывают досрочное погашение, ручной перенос и платёж вне плана', () => {
  const ctx = context({installments:[purchase('Досрочная',500),purchase('Перенос',500),purchase('До плана',100)],
    installment_payments:[part('a','Досрочная','2027-04-06',500),part('b','Перенос','2027-03-02',500),part('c','До плана','2026-03-06',100)],
    installment_period_overrides:[{period_id:'p',installment_id:'Досрочная',amount:500},{period_id:'p',installment_id:'Перенос',amount:0}]},
  [['p','2027-03-01',500],['next','2027-04-05',500]]);
  const html = installments(ctx);
  assert.doesNotMatch(html,/Досрочная|До плана/);
  assert.match(html,/Перенос/);
  assert.match(html,/Архив \(2\)/);
});

test('удаление будущей рассрочки за один пересчёт убирает её график и правки, отмена восстанавливает их вместе', () => {
  const ctx = context({installments:[purchase('Новая',500),purchase('Старая',300)],
    installment_payments:[part('a','Новая','2027-04-06',500),part('b','Старая','2027-03-02',300)],
    installment_period_overrides:[{period_id:'next',installment_id:'Новая',amount:400}]},
  [['old','2027-03-01',300],['next','2027-04-05',500],['later','2027-04-20',500]]);
  ctx.state.income.periods=freezePeriods(ctx.state,ctx.sim,['old']).periods;
  ctx.refresh();
  const before = structuredClone(ctx.state);
  assert.match(installments(ctx), /data-confirm="Удалить покупку «Новая»/);
  assert.deepEqual(ctx.sim.rows.map(r=>r.installmentsTotal),[300,400,100]);
  deleteRow(ctx.store,'debts','installments',{id:'Новая'});
  assert.equal(ctx.store.updates,1);
  assert.deepEqual(ctx.sim.rows.map(r=>r.installmentsTotal),[300,0,0]);
  assert.deepEqual(ctx.state.debts.installment_period_overrides,[]);
  assert.deepEqual(ctx.state.income,before.income);
  const restored = reverseChanges(ctx.state,{changes:changesBetween(before,ctx.state)}).state;
  assert.deepEqual(simulate(restored,createConfig(restored)).rows.map(r=>r.installmentsTotal),[300,400,100]);
});
