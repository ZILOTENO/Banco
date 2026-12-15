-- =====================================================================
-- Banco : correctif de sécurité n°1 (15/12)
-- À coller dans Supabase > SQL Editor > New query > Run. Peut être relancé.
-- 1. Cache l'identifiant du joueur qui a ajouté un banc (avant : lisible par tous).
-- 2. Refuse les liens et adresses dans les noms de bancs (anti-pub, anti-arnaque).
-- =====================================================================

-- 1. Lecture des bancs : toutes les colonnes sauf created_by.
revoke select on public.benches from anon, authenticated;
grant select (id, lat, lon, name, type, view, access, extreme, missing, described, created_at, updated_at)
  on public.benches to anon, authenticated;

drop function if exists public.benches_in_bbox(double precision, double precision, double precision, double precision);
create function public.benches_in_bbox(s double precision, w double precision, n double precision, e double precision)
returns table (id text, lat double precision, lon double precision, name text, type text, view smallint, access smallint,
               extreme boolean, missing boolean, described boolean)
language sql stable security definer set search_path = '' as $$
  select b.id, b.lat, b.lon, b.name, b.type, b.view, b.access, b.extreme, b.missing, b.described
    from public.benches b
   where b.lat between s and n and b.lon between w and e
     and (b.described or b.missing or b.id like 'u/%')
     and n - s <= 1 and e - w <= 1
   limit 2000;
$$;
revoke execute on function public.benches_in_bbox(double precision, double precision, double precision, double precision) from public;
grant execute on function public.benches_in_bbox(double precision, double precision, double precision, double precision) to anon, authenticated;

-- 2. Pas de lien ni d'adresse dans un nom de banc.
alter table public.benches drop constraint if exists benches_name_no_link;
alter table public.benches add constraint benches_name_no_link
  check (name is null or name !~* '(https?:|www\.|\.(com|net|org|io|ru|xyz|fr|au)\M|@|<|>)') not valid;
