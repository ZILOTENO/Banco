-- =====================================================================
-- Banco : base de données Supabase
-- À coller tel quel dans Supabase > SQL Editor > New query > Run.
-- Peut être relancé sans risque : tout est en "if not exists" / "or replace".
--
-- Principes de sécurité
-- * L'app n'utilise que la clé publique (anon). Toutes les tables ont la RLS
--   activée et AUCUNE écriture directe n'est autorisée : on passe uniquement
--   par les fonctions ci-dessous, qui vérifient tout côté serveur.
-- * Données personnelles minimales : e-mail (géré par Supabase Auth) et pseudo.
--   Aucune trace GPS n'est stockée : un check-in garde le banc, l'heure et la
--   distance calculée, jamais la position du joueur.
-- * Anti-triche : distance ≤ 50 m calculée par le serveur, précision GPS exigée,
--   vitesse de déplacement plausible, 1 passage par banc et par jour, plafonds
--   journaliers. Un banc n'est marqué disparu qu'après 2 signalements.
-- * Pas de stockage de photos sur le serveur pour l'instant (évite de devoir
--   modérer des images envoyées par des inconnus).
-- * Chaque joueur peut supprimer son compte et toutes ses données.
-- =====================================================================

-- ---------------------------------------------------------------- Tables
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  pseudo text unique check (pseudo ~ '^[A-Za-z0-9_.\-]{3,20}$'),
  xp integer not null default 0 check (xp >= 0),
  created_at timestamptz not null default now()
);

create table if not exists public.benches (
  id text primary key check (id ~ '^((node|way|relation)/[0-9]{1,15}|u/[0-9a-f-]{36})$'),
  lat double precision not null check (lat between -90 and 90),
  lon double precision not null check (lon between -180 and 180),
  name text check (char_length(name) <= 80),
  type text check (type in ('bois', 'pierre', 'metal', 'beton', 'tronc', 'design', 'balancoire')),
  view smallint not null default 3 check (view between 1 and 5),
  access smallint not null default 3 check (access between 1 and 5),
  extreme boolean not null default false,
  missing boolean not null default false,
  described boolean not null default false,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists benches_lat_lon on public.benches (lat, lon);
-- Pas de lien ni d'adresse dans un nom de banc (anti-pub, anti-arnaque).
alter table public.benches drop constraint if exists benches_name_no_link;
alter table public.benches add constraint benches_name_no_link
  check (name is null or name !~* '(https?:|www\.|\.(com|net|org|io|ru|xyz|fr|au)\M|@|<|>)') not valid;

create table if not exists public.checkins (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  bench_id text not null references public.benches (id) on delete cascade,
  created_at timestamptz not null default now(),
  distance_m real not null,
  xp integer not null
);
create index if not exists checkins_user_time on public.checkins (user_id, created_at desc);
create index if not exists checkins_user_bench on public.checkins (user_id, bench_id);

create table if not exists public.ratings (
  user_id uuid not null references auth.users (id) on delete cascade,
  bench_id text not null references public.benches (id) on delete cascade,
  stars smallint not null check (stars between 1 and 5),
  updated_at timestamptz not null default now(),
  primary key (user_id, bench_id)
);

create table if not exists public.reports (
  user_id uuid not null references auth.users (id) on delete cascade,
  bench_id text not null references public.benches (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, bench_id)
);

create table if not exists public.user_badges (
  user_id uuid not null references auth.users (id) on delete cascade,
  badge_id text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, badge_id)
);

-- Journal des actions limitées (plafonds anti-abus), purgé après 2 jours.
create table if not exists public.action_log (
  user_id uuid not null references auth.users (id) on delete cascade,
  action text not null,
  created_at timestamptz not null default now()
);
create index if not exists action_log_user on public.action_log (user_id, action, created_at desc);

-- ---------------------------------------------------------------- RLS
alter table public.profiles enable row level security;
alter table public.benches enable row level security;
alter table public.checkins enable row level security;
alter table public.ratings enable row level security;
alter table public.reports enable row level security;
alter table public.user_badges enable row level security;
alter table public.action_log enable row level security;

-- Lecture seule, et seulement ce qui est utile. Aucune politique d'écriture :
-- insert/update/delete directs sont refusés à tout le monde sauf aux fonctions.
drop policy if exists "bancs lisibles" on public.benches;
create policy "bancs lisibles" on public.benches for select to anon, authenticated using (true);
-- Profils : pas de lecture directe ; le classement (pseudo + XP) passe par leaderboard().
drop policy if exists "profils lisibles" on public.profiles;
drop policy if exists "mes check-ins" on public.checkins;
create policy "mes check-ins" on public.checkins for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "mes notes" on public.ratings;
create policy "mes notes" on public.ratings for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "mes signalements" on public.reports;
create policy "mes signalements" on public.reports for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "mes badges" on public.user_badges;
create policy "mes badges" on public.user_badges for select to authenticated using (user_id = (select auth.uid()));

revoke all on all tables in schema public from anon, authenticated;
grant select (id, lat, lon, name, type, view, access, extreme, missing, described, created_at, updated_at)
  on public.benches to anon, authenticated; -- jamais created_by
grant select on public.checkins, public.ratings, public.reports, public.user_badges to authenticated;

-- ---------------------------------------------------------------- Outils internes
create or replace function public._dist_m(lat1 double precision, lon1 double precision, lat2 double precision, lon2 double precision)
returns double precision language sql immutable set search_path = '' as $$
  select 2 * 6371000 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lon2 - lon1) / 2), 2)));
$$;

create or replace function public._rarity_xp(b public.benches)
returns integer language sql immutable set search_path = '' as $$
  select case
    when b.missing then 0
    when b.view >= 4 and b.extreme then 150
    when b.access <= 2 and b.view >= 4 then 60
    when b.view >= 4 then 30
    when b.access <= 2 then 25
    else 1 end;
$$;

-- Lève une erreur si l'utilisateur a déjà fait trop de fois cette action récemment.
create or replace function public._limit(p_action text, p_max integer, p_window interval)
returns void language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  select count(*) into n from public.action_log
   where user_id = auth.uid() and action = p_action and created_at > now() - p_window;
  if n >= p_max then raise exception 'rate_limited' using errcode = 'P0001'; end if;
  insert into public.action_log (user_id, action) values (auth.uid(), p_action);
  delete from public.action_log where created_at < now() - interval '2 days';
end $$;

create or replace function public._me()
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not_signed_in' using errcode = 'P0001'; end if;
  insert into public.profiles (id) values (uid) on conflict (id) do nothing;
  return uid;
end $$;

-- Position fournie par le téléphone : on exige une précision correcte et une
-- vitesse plausible depuis la dernière action localisée (anti téléportation).
create or replace function public._check_position(p_lat double precision, p_lon double precision, p_acc double precision)
returns void language plpgsql security definer set search_path = '' as $$
declare last record; secs double precision; d double precision;
begin
  if p_lat is null or p_lon is null or p_lat not between -90 and 90 or p_lon not between -180 and 180 then
    raise exception 'bad_position' using errcode = 'P0001';
  end if;
  if p_acc is null or p_acc > 60 then raise exception 'gps_inaccurate' using errcode = 'P0001'; end if;
  select b.lat, b.lon, c.created_at into last
    from public.checkins c join public.benches b on b.id = c.bench_id
   where c.user_id = auth.uid() order by c.created_at desc limit 1;
  if found then
    secs := greatest(extract(epoch from now() - last.created_at), 1);
    d := public._dist_m(last.lat, last.lon, p_lat, p_lon);
    -- 1 000 km/h : un avion passe, une téléportation non.
    if d > 2000 and d / secs > 278 then raise exception 'too_fast' using errcode = 'P0001'; end if;
  end if;
end $$;

-- ---------------------------------------------------------------- Fonctions publiques
-- Bancs décrits ou modifiés dans une zone (les bancs OSM bruts viennent d'OSM).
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

-- Check-in « Je m'assois ici ». Pour un banc OSM encore inconnu de la base,
-- l'app envoie ses coordonnées OSM ; elles sont figées à la première visite.
create or replace function public.check_in(p_bench text, p_lat double precision, p_lon double precision, p_acc double precision,
                                           p_bench_lat double precision default null, p_bench_lon double precision default null)
returns json language plpgsql security definer set search_path = '' as $$
declare uid uuid := public._me(); b public.benches; d double precision; first boolean; gained integer;
begin
  perform public._check_position(p_lat, p_lon, p_acc);
  select * into b from public.benches where id = p_bench;
  if not found then
    if p_bench !~ '^(node|way|relation)/[0-9]{1,15}$' or p_bench_lat is null or p_bench_lon is null then
      raise exception 'unknown_bench' using errcode = 'P0001';
    end if;
    insert into public.benches (id, lat, lon) values (p_bench, p_bench_lat, p_bench_lon)
      on conflict (id) do nothing;
    select * into b from public.benches where id = p_bench;
  end if;
  if b.missing then raise exception 'bench_missing' using errcode = 'P0001'; end if;
  d := public._dist_m(b.lat, b.lon, p_lat, p_lon);
  if d > 50 then raise exception 'too_far' using errcode = 'P0001'; end if;
  if exists (select 1 from public.checkins where user_id = uid and bench_id = b.id and created_at > now() - interval '20 hours') then
    raise exception 'already_today' using errcode = 'P0001';
  end if;
  perform public._limit('checkin', 60, interval '1 day');
  first := not exists (select 1 from public.checkins where user_id = uid and bench_id = b.id);
  gained := case when first then public._rarity_xp(b) else 1 end;
  insert into public.checkins (user_id, bench_id, distance_m, xp) values (uid, b.id, d, gained);
  update public.profiles set xp = xp + gained where id = uid;
  return json_build_object('xp', gained, 'first', first, 'total', (select xp from public.profiles where id = uid));
end $$;

-- Ajouter un banc à sa position (il ne doit pas déjà y en avoir un à 8 m).
create or replace function public.add_bench(p_lat double precision, p_lon double precision, p_acc double precision,
                                            p_name text, p_type text, p_view smallint, p_access smallint, p_extreme boolean)
returns json language plpgsql security definer set search_path = '' as $$
declare uid uuid := public._me(); new_id text := 'u/' || gen_random_uuid();
begin
  perform public._check_position(p_lat, p_lon, p_acc);
  perform public._limit('add', 20, interval '1 day');
  if exists (select 1 from public.benches
              where lat between p_lat - 0.0002 and p_lat + 0.0002 and lon between p_lon - 0.0003 and p_lon + 0.0003
                and public._dist_m(lat, lon, p_lat, p_lon) < 8) then
    raise exception 'bench_exists' using errcode = 'P0001';
  end if;
  insert into public.benches (id, lat, lon, name, type, view, access, extreme, described, created_by)
  values (new_id, p_lat, p_lon, nullif(left(btrim(p_name), 80), ''), p_type, p_view, p_access, coalesce(p_extreme, false), true, uid);
  insert into public.checkins (user_id, bench_id, distance_m, xp) values (uid, new_id, 0, 50);
  update public.profiles set xp = xp + 50 where id = uid;
  return json_build_object('id', new_id, 'xp', 50, 'total', (select xp from public.profiles where id = uid));
end $$;

-- Décrire un banc (après s'y être assis) : sa rareté change pour tout le monde.
create or replace function public.describe_bench(p_bench text, p_name text, p_type text, p_view smallint, p_access smallint, p_extreme boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := public._me();
begin
  if not exists (select 1 from public.checkins where user_id = uid and bench_id = p_bench) then
    raise exception 'sit_first' using errcode = 'P0001';
  end if;
  perform public._limit('describe', 50, interval '1 day');
  update public.benches set name = nullif(left(btrim(p_name), 80), ''), type = p_type, view = p_view, access = p_access,
         extreme = coalesce(p_extreme, false), described = true, updated_at = now()
   where id = p_bench;
end $$;

-- Noter un banc (après s'y être assis) : 5 XP la première fois.
create or replace function public.rate_bench(p_bench text, p_stars smallint)
returns json language plpgsql security definer set search_path = '' as $$
declare uid uuid := public._me(); first boolean;
begin
  if not exists (select 1 from public.checkins where user_id = uid and bench_id = p_bench) then
    raise exception 'sit_first' using errcode = 'P0001';
  end if;
  perform public._limit('rate', 100, interval '1 day');
  first := not exists (select 1 from public.ratings where user_id = uid and bench_id = p_bench);
  insert into public.ratings (user_id, bench_id, stars) values (uid, p_bench, p_stars)
    on conflict (user_id, bench_id) do update set stars = excluded.stars, updated_at = now();
  if first then update public.profiles set xp = xp + 5 where id = uid; end if;
  return json_build_object('xp', case when first then 5 else 0 end);
end $$;

-- Signaler un banc disparu, sur place. Il passe « disparu » au 2e signalement.
create or replace function public.report_missing(p_bench text, p_lat double precision, p_lon double precision, p_acc double precision)
returns json language plpgsql security definer set search_path = '' as $$
declare uid uuid := public._me(); b public.benches; n integer;
begin
  perform public._check_position(p_lat, p_lon, p_acc);
  select * into b from public.benches where id = p_bench;
  if not found then raise exception 'unknown_bench' using errcode = 'P0001'; end if;
  if public._dist_m(b.lat, b.lon, p_lat, p_lon) > 50 then raise exception 'too_far' using errcode = 'P0001'; end if;
  perform public._limit('report', 10, interval '1 day');
  insert into public.reports (user_id, bench_id) values (uid, p_bench) on conflict do nothing;
  if not found then return json_build_object('xp', 0); end if;
  select count(*) into n from public.reports where bench_id = p_bench;
  if n >= 2 then update public.benches set missing = true, updated_at = now() where id = p_bench; end if;
  update public.profiles set xp = xp + 5 where id = uid;
  return json_build_object('xp', 5, 'missing', n >= 2);
end $$;

-- Badges : l'XP de chaque palier est fixée ici, pas par l'app.
create or replace function public.claim_badge(p_badge text)
returns json language plpgsql security definer set search_path = '' as $$
declare uid uuid := public._me(); tier text; gained integer;
begin
  tier := case
    when p_badge in ('legende-banc','platinium3','iso500','grand-froid','fournaise','alt4000','monde','serie30') then 'legende'
    when p_badge in ('collectionneur','maitre','expedition5','platinium','materiaux','geometre','iso50','orage','alt2500','sous-mer','hemispheres','ultra') then 'or'
    when p_badge in ('pilier','centurion','galere10','panorama10','expedition','batisseur','enqueteur','guide','reporter','iso5','gel','canicule','neige','brouillard','vent','alt1000','globe','marathon','serie7','habitue','noel','nouvel-an','valentin','halloween') then 'argent'
    when p_badge in ('premier','flaneur','galere','panorama','type-bois','type-pierre','type-metal','type-beton','type-tronc','type-design','type-balancoire','cartographe','detective','critique','photographe','descripteur','iso1','frais','chaleur','pluie','voyageur','serie3','matinal','noctambule','dejeuner') then 'bronze'
  end;
  if tier is null then raise exception 'unknown_badge' using errcode = 'P0001'; end if;
  perform public._limit('badge', 30, interval '1 day');
  insert into public.user_badges (user_id, badge_id) values (uid, p_badge) on conflict do nothing;
  if not found then return json_build_object('xp', 0); end if;
  gained := case tier when 'legende' then 300 when 'or' then 75 when 'argent' then 25 else 10 end;
  update public.profiles set xp = xp + gained where id = uid;
  return json_build_object('xp', gained);
end $$;

create or replace function public.set_pseudo(p_pseudo text)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := public._me();
begin
  if p_pseudo !~ '^[A-Za-z0-9_.\-]{3,20}$' then raise exception 'bad_pseudo' using errcode = 'P0001'; end if;
  perform public._limit('pseudo', 5, interval '1 day');
  update public.profiles set pseudo = p_pseudo where id = uid;
exception when unique_violation then
  raise exception 'pseudo_taken' using errcode = 'P0001';
end $$;

create or replace function public.my_profile()
returns json language plpgsql security definer set search_path = '' as $$
declare uid uuid := public._me();
begin
  return (select json_build_object('pseudo', p.pseudo, 'xp', p.xp,
    'badges', coalesce((select json_agg(badge_id) from public.user_badges where user_id = uid), '[]'::json))
    from public.profiles p where p.id = uid);
end $$;

create or replace function public.leaderboard()
returns table (pseudo text, xp integer) language sql stable security definer set search_path = '' as $$
  select pseudo, xp from public.profiles where pseudo is not null order by xp desc, created_at limit 50;
$$;

-- Supprimer définitivement son compte et toutes ses données (droit à l'effacement).
create or replace function public.delete_my_account()
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not_signed_in' using errcode = 'P0001'; end if;
  update public.benches set created_by = null where created_by = uid;
  delete from auth.users where id = uid; -- le reste suit par "on delete cascade"
end $$;

-- Seules ces fonctions sont appelables depuis l'app ; les outils internes ne le sont pas.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.benches_in_bbox(double precision, double precision, double precision, double precision) to anon, authenticated;
grant execute on function public.check_in(text, double precision, double precision, double precision, double precision, double precision) to authenticated;
grant execute on function public.add_bench(double precision, double precision, double precision, text, text, smallint, smallint, boolean) to authenticated;
grant execute on function public.describe_bench(text, text, text, smallint, smallint, boolean) to authenticated;
grant execute on function public.rate_bench(text, smallint) to authenticated;
grant execute on function public.report_missing(text, double precision, double precision, double precision) to authenticated;
grant execute on function public.claim_badge(text) to authenticated;
grant execute on function public.set_pseudo(text) to authenticated;
grant execute on function public.my_profile() to authenticated;
grant execute on function public.leaderboard() to authenticated;
grant execute on function public.delete_my_account() to authenticated;
