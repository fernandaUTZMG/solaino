-- El estado del proyecto sigue a las piezas.
-- Si todavía hay alguna en programación, sigue «En programación».
-- Cuando todas salen, pasa a perfilado, maquinado, detallado o armado.

do $$
begin
  if exists (select 1 from pg_constraint where conname = 'bodega_projects_status_check') then
    alter table public.bodega_projects drop constraint bodega_projects_status_check;
  end if;
end $$;

alter table public.bodega_projects
  add constraint bodega_projects_status_check
  check (
    status in (
      'pendiente',
      'en_diseno',
      'revision_diseno',
      'modificacion_diseno',
      'diseno_parcial',
      'diseno_aprobado',
      'en_programacion',
      'revision_programacion',
      'en_perfilado',
      'en_maquinado',
      'en_detallado',
      'en_armado',
      'en_foto',
      'terminado'
    )
  );

create or replace function public.bodega_sync_project_shop_status(p_project_id uuid)
returns text
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_status text;
  v_finalized timestamptz;
  v_next text;
begin
  select p.status, p.project_finalized_at
  into v_status, v_finalized
  from public.bodega_projects p
  where p.id = p_project_id;

  if not found or v_finalized is not null then
    return v_status;
  end if;

  if v_status not in (
    'en_programacion',
    'revision_programacion',
    'en_perfilado',
    'en_maquinado',
    'en_detallado',
    'en_armado'
  ) then
    return v_status;
  end if;

  if not exists (
    select 1 from public.bodega_project_pieces p where p.project_id = p_project_id
  ) then
    return v_status;
  end if;

  if exists (
    select 1
    from public.bodega_project_pieces p
    where p.project_id = p_project_id
      and (
        p.programmer_bucket is null
        or (
          p.programmer_bucket = 'cnc'
          and p.programming_finished_at is null
        )
        or (
          p.perfilado_completed_at is not null
          and p.post_perfilado_programming_bucket in ('cnc', 'torno')
          and (
            p.programming_finished_at is null
            or p.programming_exit_kind = 'a_perfilado'
          )
        )
      )
  ) then
    v_next := case
      when v_status = 'revision_programacion' then 'revision_programacion'
      else 'en_programacion'
    end;
  elsif exists (
    select 1
    from public.bodega_project_pieces p
    where p.project_id = p_project_id
      and p.perfilado_completed_at is null
      and (
        (
          p.programming_exit_kind = 'a_perfilado'
          and p.programming_finished_at is not null
          and p.post_perfilado_programming_bucket is null
        )
        or p.programmer_bucket = 'perfilado'
      )
  ) then
    v_next := 'en_perfilado';
  elsif exists (
    select 1
    from public.bodega_project_pieces p
    where p.project_id = p_project_id
      and p.programmer_bucket = 'cnc'
      and p.programming_exit_kind = 'archivo_adjunto'
      and p.programming_finished_at is not null
      and p.maquinado_completed_at is null
  ) then
    v_next := 'en_maquinado';
  elsif exists (
    select 1
    from public.bodega_project_pieces p
    where p.project_id = p_project_id
      and p.detallado_completed_at is null
      and p.programmer_bucket is not null
      and p.programmer_bucket not in ('accesorios', 'torno', 'perfilado')
      and not (
        p.perfilado_completed_at is not null
        and p.post_perfilado_programming_bucket in ('cnc', 'torno')
        and (
          p.programming_finished_at is null
          or p.programming_exit_kind = 'a_perfilado'
        )
      )
      and (
        (
          p.perfilado_completed_at is not null
          and p.post_perfilado_programming_bucket is null
          and p.programming_exit_kind = 'a_perfilado'
        )
        or (
          p.maquinado_completed_at is not null
          and p.post_maquinado_route = 'detallado'
          and p.armado_completed_at is null
        )
      )
  ) then
    v_next := 'en_detallado';
  elsif exists (
    select 1
    from public.bodega_project_pieces p
    where p.project_id = p_project_id
      and p.armado_completed_at is null
      and p.programmer_bucket is not null
      and p.programmer_bucket not in ('accesorios', 'torno', 'perfilado')
      and (
        (
          p.maquinado_completed_at is not null
          and (p.post_maquinado_route = 'armado' or p.post_maquinado_route is null)
          and p.detallado_completed_at is null
          and p.programmer_bucket = 'cnc'
          and p.programming_exit_kind = 'archivo_adjunto'
        )
        or (
          p.detallado_completed_at is not null
          and (
            (
              p.perfilado_completed_at is not null
              and p.post_perfilado_programming_bucket is null
              and p.programming_exit_kind = 'a_perfilado'
            )
            or (
              p.maquinado_completed_at is not null
              and p.post_maquinado_route = 'detallado'
            )
          )
        )
      )
  ) then
    v_next := 'en_armado';
  else
    v_next := 'en_armado';
  end if;

  if v_next is distinct from v_status then
    update public.bodega_projects
    set status = v_next
    where id = p_project_id
      and project_finalized_at is null;

    if auth.uid() is not null then
      insert into public.project_activity(project_id, actor_id, type, payload)
      values (
        p_project_id,
        auth.uid(),
        'status_changed',
        jsonb_build_object(
          'status', v_next,
          'status_anterior', v_status,
          'origen', 'piezas'
        )
      );
    end if;
  end if;

  return v_next;
end;
$$;

create or replace function public.bodega_tr_sync_project_shop_status()
returns trigger
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
  if tg_op = 'DELETE' then
    perform public.bodega_sync_project_shop_status(old.project_id);
    return old;
  end if;

  perform public.bodega_sync_project_shop_status(new.project_id);
  if tg_op = 'UPDATE' and new.project_id is distinct from old.project_id then
    perform public.bodega_sync_project_shop_status(old.project_id);
  end if;
  return new;
end;
$$;

drop trigger if exists bodega_tr_sync_project_shop_status on public.bodega_project_pieces;
create trigger bodega_tr_sync_project_shop_status
after insert or update or delete on public.bodega_project_pieces
for each row
execute function public.bodega_tr_sync_project_shop_status();

create or replace function public.bodega_programadora_solicita_cierre(p_project_id uuid)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  r text := public.my_role();
  st text;
begin
  if r not in ('admin', 'programadora_maquinaria') then
    raise exception 'Solo programadora o admin puede solicitar revisión de cierre';
  end if;

  select p.status into st from public.bodega_projects p where p.id = p_project_id;
  if not found then raise exception 'Proyecto no encontrado'; end if;

  if st not in (
    'en_programacion',
    'revision_programacion',
    'en_perfilado',
    'en_maquinado',
    'en_detallado',
    'en_armado',
    'diseno_aprobado'
  ) then
    raise exception 'El proyecto debe estar en diseño aprobado o en el taller para solicitar cierre';
  end if;

  if not public.bodega_project_all_pieces_detallado_complete(p_project_id) then
    raise exception 'Faltan piezas CNC por terminar (programación, maquinado, detallado y armado). Torno, perfilado y accesorios no bloquean el cierre';
  end if;

  update public.bodega_projects
    set status = 'revision_programacion'
  where id = p_project_id;

  insert into public.project_activity(project_id, actor_id, type, payload)
  values (
    p_project_id,
    auth.uid(),
    'closure_review_requested',
    jsonb_build_object('from_status', st)
  );
end;
$$;

grant execute on function public.bodega_sync_project_shop_status(uuid) to authenticated;
grant execute on function public.bodega_programadora_solicita_cierre(uuid) to authenticated;

-- Los que ya salieron de programación quedan en la etapa real.
select public.bodega_sync_project_shop_status(p.id)
from public.bodega_projects p
where p.project_finalized_at is null
  and p.status in (
    'en_programacion',
    'revision_programacion',
    'en_perfilado',
    'en_maquinado',
    'en_detallado',
    'en_armado'
  );

notify pgrst, 'reload schema';
