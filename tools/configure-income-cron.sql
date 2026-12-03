-- Журнал и зачисления на счета отключены. Повторный запуск удаляет старую задачу.
do $$
declare task record;
begin
  if to_regclass('cron.job') is not null then
    for task in execute 'select jobid from cron.job where jobname=''finance-income-hourly''' loop
      execute 'select cron.unschedule($1)' using task.jobid;
    end loop;
  end if;
end $$;
