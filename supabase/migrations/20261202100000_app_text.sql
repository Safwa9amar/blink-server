-- App preferences: app text edited from the dashboard.
-- Spec: blink/docs/superpowers/specs/2026-12-02-app-preferences-translations-design.md
-- catalog   = the text built into the app (npm run i18n:catalog)
-- overrides = the working set (drafts + what is live)
-- releases  = append-only published snapshots; the highest version is live
-- RLS is enabled with NO policies: service role only. No release = no change in the app.

create table if not exists public.app_text_catalog (
  key text primary key,
  en text,
  ar text,
  fr text,
  ch text,
  removed_at timestamptz,
  synced_at timestamptz not null default now()
);

create table if not exists public.app_text_overrides (
  key text not null references public.app_text_catalog(key),
  lang text not null check (lang in ('en', 'ar', 'fr', 'ch')),
  value text not null check (char_length(value) <= 2000 and btrim(value) <> ''),
  base_value text not null,
  updated_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (key, lang)
);

create table if not exists public.app_text_releases (
  version bigint generated always as identity primary key,
  entries jsonb not null,
  note text check (note is null or char_length(note) <= 500),
  restored_from bigint references public.app_text_releases(version),
  published_by uuid references public.users(id) on delete set null,
  published_at timestamptz not null default now()
);

alter table public.app_text_catalog enable row level security;
alter table public.app_text_overrides enable row level security;
alter table public.app_text_releases enable row level security;

do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'app_text_overrides_updated_at') then
    create trigger app_text_overrides_updated_at before update on public.app_text_overrides
      for each row execute function update_updated_at();
  end if;
end $$;

-- Publish the working set as a new release. Serialized by an advisory lock;
-- raises app_text_stale when another release went out since the caller looked.
create or replace function public.app_text_publish(
  p_expected_version bigint,
  p_note text,
  p_actor uuid,
  p_restored_from bigint default null
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_live bigint;
  v_new bigint;
  v_entries jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('app_text_publish'));
  select coalesce(max(version), 0) into v_live from app_text_releases;
  if v_live <> p_expected_version then
    raise exception 'app_text_stale';
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object('key', o.key, 'lang', o.lang, 'value', o.value, 'base_value', o.base_value)
      order by o.key, o.lang
    ),
    '[]'::jsonb
  )
  into v_entries
  from app_text_overrides o
  join app_text_catalog c on c.key = o.key
  where c.removed_at is null;

  insert into app_text_releases (entries, note, restored_from, published_by)
  values (v_entries, p_note, p_restored_from, p_actor)
  returning version into v_new;
  return v_new;
end $$;

-- Replace the working set with an older release (keys no longer in the app are
-- skipped) and publish it. Unpublished drafts are discarded.
create or replace function public.app_text_restore(
  p_version bigint,
  p_expected_version bigint,
  p_actor uuid
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_live bigint;
begin
  perform pg_advisory_xact_lock(hashtext('app_text_publish'));
  select coalesce(max(version), 0) into v_live from app_text_releases;
  if v_live <> p_expected_version then
    raise exception 'app_text_stale';
  end if;
  if not exists (select 1 from app_text_releases where version = p_version) then
    raise exception 'app_text_release_not_found';
  end if;

  delete from app_text_overrides where true;
  insert into app_text_overrides (key, lang, value, base_value, updated_by)
  select e.key, e.lang, e.value, e.base_value, p_actor
  from app_text_releases r,
       jsonb_to_recordset(r.entries) as e(key text, lang text, value text, base_value text)
  join app_text_catalog c on c.key = e.key and c.removed_at is null
  where r.version = p_version;

  return app_text_publish(p_expected_version, null, p_actor, p_version);
end $$;

revoke execute on function public.app_text_publish(bigint, text, uuid, bigint) from public, anon, authenticated;
revoke execute on function public.app_text_restore(bigint, bigint, uuid) from public, anon, authenticated;
grant execute on function public.app_text_publish(bigint, text, uuid, bigint) to service_role;
grant execute on function public.app_text_restore(bigint, bigint, uuid) to service_role;
