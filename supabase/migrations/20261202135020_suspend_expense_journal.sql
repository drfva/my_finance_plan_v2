-- Suspend the experiment without dropping financial history or monthly facts.
-- Existing purchases remain read-only inputs to the monthly/yearly statistics.
create or replace function public.expense_tracking_command(p_plan uuid,p_action text,p_payload jsonb,p_revision bigint default null)
returns jsonb language plpgsql security invoker set search_path='' as $$
begin
  raise sqlstate 'PT410' using message='Журнал покупок и счета отключены';
end $$;
create or replace function public.expense_tracking_set_income_account(p_plan uuid,p_period text,p_account uuid,p_revision bigint)
returns jsonb language plpgsql security invoker set search_path='' as $$
begin
  raise sqlstate 'PT410' using message='Учёт зачислений на счета отключён';
end $$;
revoke execute on function public.expense_tracking_command(uuid,text,jsonb,bigint),
  public.expense_tracking_set_income_account(uuid,text,uuid,bigint) from public,anon,authenticated;

-- No-op responses also protect projects still running the previous Edge Function.
create or replace function expense_tracking.due_income_plans()
returns setof uuid language sql stable security invoker set search_path='' as $$
  select null::uuid where false;
$$;
create or replace function public.expense_income_worker_read(p_plan uuid)
returns jsonb language sql stable security invoker set search_path='' as $$ select null::jsonb; $$;
create or replace function public.expense_income_worker_post(p_plan uuid,p_versions jsonb,p_rows jsonb)
returns integer language sql security invoker set search_path='' as $$ select 0; $$;
revoke execute on function public.expense_income_worker_read(uuid),
  public.expense_income_worker_post(uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.expense_income_worker_read(uuid),
  public.expense_income_worker_post(uuid,jsonb,jsonb) to service_role;

do $$
declare task record;
begin
  if to_regclass('cron.job') is not null then
    for task in execute 'select jobid from cron.job where jobname=''finance-income-hourly''' loop
      execute 'select cron.unschedule($1)' using task.jobid;
    end loop;
  end if;
end $$;
notify pgrst,'reload schema';
