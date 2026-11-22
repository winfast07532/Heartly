-- Same-field edits from two devices are reconciled instead of raising SAVE_CONFLICT.
-- Lists combine by id, counters add, streaks/dates keep the higher value, anything else keeps the saving device's value.
-- Mirrors js/state-merge.js. The only remaining SAVE_CONFLICT is "points already spent on another device" in heartly_save_state.
-- No gameplay data is read, changed or deleted by this migration.
create or replace function public.heartly_keyed(a jsonb)
returns table(ord bigint,k text,value jsonb) language sql immutable security invoker set search_path='' as $$
  select x.ord,x.kb||'#'||row_number() over (partition by x.kb order by x.ord),x.value from (
    select t.ord,case when jsonb_typeof(t.value)='object' and t.value ? 'id' then 'id:'||(t.value->>'id') else 'v:'||t.value::text end as kb,t.value
    from jsonb_array_elements(case when jsonb_typeof(a)='array' then a else '[]'::jsonb end) with ordinality as t(value,ord)
  ) x
$$;
create or replace function public.heartly_merge_array(b jsonb,l jsonb,r jsonb)
returns jsonb language sql immutable security invoker set search_path='' as $$
  with bk as (select * from public.heartly_keyed(b)),
       lk as (select * from public.heartly_keyed(l)),
       rk as (select * from public.heartly_keyed(r)),
       kept as (
         select rk.ord as o,case when lk.k is not null and lk.value is distinct from bk.value then lk.value else rk.value end as v
         from rk left join lk on lk.k=rk.k left join bk on bk.k=rk.k
         where not (bk.k is not null and lk.k is null)
       ),
       added as (
         select 1000000000+lk.ord as o,lk.value as v
         from lk left join rk on rk.k=lk.k left join bk on bk.k=lk.k
         where rk.k is null and (bk.k is null or lk.value is distinct from bk.value)
       )
  select coalesce(jsonb_agg(v order by o),'[]'::jsonb) from (select o,v from kept union all select o,v from added) t
$$;
create or replace function public.heartly_merge_json(b jsonb,l jsonb,r jsonb,p text default '')
returns jsonb language plpgsql security invoker set search_path='' as $$
declare k text; v jsonb; out jsonb:='{}'; last_key text; was numeric;
begin
  if l is not distinct from b then return r; end if;
  if r is not distinct from b or l is not distinct from r then return l; end if;
  if p in ('txLog','ptsLog') and jsonb_typeof(l)='array' and jsonb_typeof(r)='array' then
    select coalesce(jsonb_agg(x order by (x->>'ts')::numeric desc),'[]') into out from
      (select distinct on(coalesce(value->>'id',value::text)) value as x from jsonb_array_elements(r||l) order by coalesce(value->>'id',value::text)) t;
    if p='txLog' then select coalesce(jsonb_agg(value),'[]') into out from(select value from jsonb_array_elements(out) limit 100)t;
    else select coalesce(jsonb_agg(value),'[]') into out from jsonb_array_elements(out) where (value->>'ts')::numeric>=extract(epoch from now()-interval '30 days')*1000; end if;
    return out;
  end if;
  if jsonb_typeof(l)='object' and jsonb_typeof(r)='object' and (b is null or jsonb_typeof(b)='object') then
    for k in select jsonb_object_keys(coalesce(b,'{}')||l||r) loop
      v:=public.heartly_merge_json(b->k,l->k,r->k,case when p='' then k else p||'.'||k end);
      if v is not null then out:=out||jsonb_build_object(k,v); end if;
    end loop;
    return out;
  end if;
  if jsonb_typeof(l)='array' and jsonb_typeof(r)='array' then return public.heartly_merge_array(b,l,r); end if;
  if jsonb_typeof(l)='number' and jsonb_typeof(r)='number' and (b is null or jsonb_typeof(b)='number') then
    last_key:=regexp_replace(p,'^.*\.','');
    was:=case when jsonb_typeof(b)='number' then (b#>>'{}')::numeric else 0 end;
    if last_key ~ '^(ptsVal|totalPtsEarned|total[A-Z].*|.*GamesPlayed|.*LifetimeScore)$' then
      return to_jsonb(was+((l#>>'{}')::numeric-was)+((r#>>'{}')::numeric-was));
    end if;
    if last_key ~ '^(.*Streak|.*BestScore|lastOpenDate)$' then
      return to_jsonb(greatest((l#>>'{}')::numeric,(r#>>'{}')::numeric));
    end if;
  end if;
  return l;
end $$;
