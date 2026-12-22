-- 과학구리 DM·빠른 로그인용 Supabase 스키마
--
-- Supabase SQL Editor에서 이 파일 전체를 한 번 실행하세요.
-- 이전 버전의 schema.sql을 이미 실행한 프로젝트에서도, 여러 번 다시 실행해도 안전합니다.
--
-- 구조
--   회원·로그인의 원본은 계속 Google Sheets(Apps Script)입니다.
--   Apps Script가 로그인된 회원을 확인하면 Edge Function(dm-bridge)이 그 회원의
--   Supabase 세션을 만들어 주고, 이후 DM은 브라우저/앱이 Supabase와 직접 통신합니다.
--   새 메시지는 트리거가 받는 사람과 보낸 사람의 개인 채널(dm:<user id>)로 방송합니다.

-- ── 1. 테이블 ────────────────────────────────────────────────────────

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null check (char_length(btrim(username)) between 2 and 30),
  student_id text,
  role text not null default 'user',
  profile_image_url text,
  created_at timestamptz not null default now()
);

-- managed: dm-bridge가 만든 회원만 true. 이 값이 true인 회원만 DM을 쓸 수 있습니다.
alter table public.profiles add column if not exists managed boolean not null default false;
alter table public.profiles add column if not exists muted boolean not null default false;
alter table public.profiles add column if not exists upload_cloud text;
alter table public.profiles add column if not exists upload_folder text;

-- 학번·권한은 시트의 사본이라 시트와 다른 규칙으로 막지 않습니다. (중복 검사는 Apps Script가 합니다.)
drop index if exists public.profiles_student_id_uidx;
alter table public.profiles drop constraint if exists profiles_student_id_check;

-- 빠른 로그인용 비밀번호 해시(bcrypt)와 시도 횟수. 웹·앱에서는 읽거나 쓸 수 없습니다.
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.member_credentials (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  password_hash text not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.login_attempts (
  key text primary key,
  window_start timestamptz not null default now(),
  failures integer not null default 0
);

create unique index if not exists profiles_username_lower_uidx
  on public.profiles (lower(username));

create table if not exists public.dm_conversations (
  id uuid primary key default gen_random_uuid(),
  user_a uuid not null references public.profiles (id) on delete cascade,
  user_b uuid not null references public.profiles (id) on delete cascade,
  last_message_at timestamptz,
  last_message_preview text,
  created_at timestamptz not null default now(),
  constraint dm_conversations_distinct_users check (user_a < user_b),
  constraint dm_conversations_unique_pair unique (user_a, user_b)
);

alter table public.dm_conversations add column if not exists last_sender_id uuid;

create index if not exists dm_conversations_user_a_recent_idx
  on public.dm_conversations (user_a, last_message_at desc);
create index if not exists dm_conversations_user_b_recent_idx
  on public.dm_conversations (user_b, last_message_at desc);

create table if not exists public.dm_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null
    references public.dm_conversations (id) on delete cascade,
  sender_id uuid not null references public.profiles (id) on delete cascade,
  content text not null default '' check (char_length(content) <= 2000),
  file_url text check (
    file_url is null or (
      char_length(file_url) <= 2048
      and file_url ~ '^https://res\.cloudinary\.com/[A-Za-z0-9_-]+/'
    )
  ),
  file_name text check (file_name is null or char_length(file_name) <= 255),
  created_at timestamptz not null default now(),
  constraint dm_messages_content_or_file
    check (char_length(btrim(content)) > 0 or file_url is not null),
  constraint dm_messages_file_pair
    check ((file_url is null) = (file_name is null))
);

create index if not exists dm_messages_conversation_recent_idx
  on public.dm_messages (conversation_id, created_at desc, id desc);
create index if not exists dm_messages_sender_recent_idx
  on public.dm_messages (sender_id, created_at desc);

-- ── 2. 이전 초안 정리 ────────────────────────────────────────────────
-- 예전 트리거는 가입자가 직접 적은 username을 그대로 믿었기 때문에, 공개 키만으로
-- 남의 이름을 가진 계정을 만들 수 있었습니다. 회원은 이제 dm-bridge만 만듭니다.

-- cascade가 auth.users에 걸린 옛 트리거(on_auth_user_created)까지 함께 지웁니다.
drop function if exists public.handle_new_auth_user() cascade;
drop function if exists public.lookup_auth_email_by_username(text);
drop function if exists public.get_or_create_dm_conversation(uuid);
drop policy if exists "Authenticated users can view profiles" on public.profiles;
drop policy if exists "Users can update their own editable profile fields" on public.profiles;
drop policy if exists "Participants can send messages as themselves" on public.dm_messages;

-- 실시간은 Broadcast로 보내므로 postgres_changes 발행은 필요 없습니다.
do $$
begin
  if exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'dm_messages'
  ) then
    alter publication supabase_realtime drop table public.dm_messages;
  end if;
end;
$$;

-- ── 3. 접근 권한 (RLS) ───────────────────────────────────────────────

create or replace function public.dm_is_member()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p where p.id = auth.uid() and p.managed
  )
$$;

alter table public.profiles enable row level security;
alter table public.dm_conversations enable row level security;
alter table public.dm_messages enable row level security;
alter table public.member_credentials enable row level security; -- 정책이 없으므로 아무도 직접 읽지 못합니다.
alter table public.login_attempts enable row level security;
revoke all on table public.member_credentials, public.login_attempts from public, anon, authenticated;

drop policy if exists "Members can view member profiles" on public.profiles;
create policy "Members can view member profiles"
  on public.profiles for select to authenticated
  using (managed and (select public.dm_is_member()));

drop policy if exists "Conversation participants can view conversations" on public.dm_conversations;
create policy "Conversation participants can view conversations"
  on public.dm_conversations for select to authenticated
  using (
    (user_a = (select auth.uid()) or user_b = (select auth.uid()))
    and (select public.dm_is_member())
  );

drop policy if exists "Conversation participants can view messages" on public.dm_messages;
create policy "Conversation participants can view messages"
  on public.dm_messages for select to authenticated
  using (
    exists (
      select 1 from public.dm_conversations c
      where c.id = conversation_id
        and (c.user_a = (select auth.uid()) or c.user_b = (select auth.uid()))
    )
  );

-- 읽기만 직접 허용합니다. 쓰기는 아래 dm_send 함수로만 가능합니다.
revoke all on table public.profiles from public, anon, authenticated;
revoke all (student_id, profile_image_url) on table public.profiles from public, anon, authenticated;
grant select (id, username, profile_image_url, managed) on table public.profiles to authenticated;

revoke all on table public.dm_conversations from public, anon, authenticated;
grant select on table public.dm_conversations to authenticated;

revoke all on table public.dm_messages from public, anon, authenticated;
revoke all (conversation_id, sender_id, content, file_url, file_name)
  on table public.dm_messages from public, anon, authenticated;
grant select on table public.dm_messages to authenticated;

grant select, insert, update, delete
  on table public.profiles, public.dm_conversations, public.dm_messages to service_role;

-- 실시간 채널: 자기 개인 채널만 들을 수 있고, 클라이언트는 아무 채널에도 직접 보낼 수 없습니다.
drop policy if exists "DM inbox owner can receive" on realtime.messages;
create policy "DM inbox owner can receive"
  on realtime.messages for select to authenticated
  using (
    extension = 'broadcast'
    and (select realtime.topic()) = 'dm:' || (select auth.uid())::text
    and (select public.dm_is_member())
  );

-- ── 4. 새 메시지 처리: 대화 목록 갱신 + 실시간 방송 ─────────────────

create or replace function public.update_dm_conversation_preview()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  conversation public.dm_conversations;
  sender_name text;
  recipient_name text;
  payload jsonb;
begin
  update public.dm_conversations c
  set last_message_at = new.created_at,
      last_message_preview = left(coalesce(nullif(btrim(new.content), ''), '📎 ' || new.file_name), 240),
      last_sender_id = new.sender_id
  where c.id = new.conversation_id
    and (c.last_message_at is null or c.last_message_at <= new.created_at);

  -- 예전 DM을 옮겨 오는 중에는 방송하지 않습니다.
  if current_setting('gwakuri.dm_import', true) = 'on' then
    return new;
  end if;

  select * into conversation from public.dm_conversations c where c.id = new.conversation_id;
  select p.username into sender_name from public.profiles p where p.id = new.sender_id;
  select p.username into recipient_name from public.profiles p
  where p.id = case when conversation.user_a = new.sender_id
                    then conversation.user_b else conversation.user_a end;

  payload := jsonb_build_object(
    'id', new.id,
    'sender', sender_name,
    'recipient', recipient_name,
    'content', new.content,
    'file_url', new.file_url,
    'file_name', new.file_name,
    'created_at', new.created_at
  );

  -- 방송에 실패해도 메시지 저장은 유지합니다. 화면은 재연결할 때 빠진 메시지를 다시 읽습니다.
  begin
    perform realtime.send(payload, 'message', 'dm:' || conversation.user_a::text, true);
    perform realtime.send(payload, 'message', 'dm:' || conversation.user_b::text, true);
  exception when others then
    raise warning 'DM broadcast failed: %', sqlerrm;
  end;

  return new;
end;
$$;

drop trigger if exists on_dm_message_created on public.dm_messages;
create trigger on_dm_message_created
  after insert on public.dm_messages
  for each row execute function public.update_dm_conversation_preview();

-- ── 5. 웹/앱이 호출하는 함수 ─────────────────────────────────────────

-- 메시지 보내기. p_id는 화면이 만든 고유 번호라서, 같은 메시지를 다시 보내도 중복되지 않습니다.
create or replace function public.dm_send(
  p_id uuid,
  p_peer text,
  p_content text,
  p_file_url text default null,
  p_file_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles;
  peer public.profiles;
  conversation uuid;
  saved public.dm_messages;
  body text := btrim(coalesce(p_content, ''));
  link text := nullif(btrim(coalesce(p_file_url, '')), '');
  label text := nullif(btrim(coalesce(p_file_name, '')), '');
begin
  select * into me from public.profiles p where p.id = auth.uid() and p.managed;
  if me.id is null then
    raise exception 'DM_NOT_MEMBER' using errcode = 'P0001';
  end if;
  if me.muted then
    raise exception '작성 금지 상태예요.' using errcode = 'P0001';
  end if;
  if p_id is null then
    raise exception '메시지 정보를 확인할 수 없어요.' using errcode = 'P0001';
  end if;

  select * into peer from public.profiles p
  where lower(p.username) = lower(btrim(coalesce(p_peer, ''))) and p.managed;
  if peer.id is null then
    raise exception 'DM_PEER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if peer.id = me.id then
    raise exception '자기 자신에게는 메시지를 보낼 수 없어요.' using errcode = 'P0001';
  end if;

  if body = '' and link is null then
    raise exception '메시지나 첨부파일을 입력해주세요.' using errcode = 'P0001';
  end if;
  if char_length(body) > 2000 then
    raise exception '메시지는 2,000자까지 보낼 수 있어요.' using errcode = 'P0001';
  end if;
  if (link is null) <> (label is null) or char_length(label) > 255 then
    raise exception '첨부파일 정보를 확인할 수 없어요.' using errcode = 'P0001';
  end if;
  -- 본인 DM 폴더에 올린 Cloudinary 파일만 첨부할 수 있습니다.
  if link is not null and (
    me.upload_cloud is null or me.upload_folder is null
    or char_length(link) > 1000
    or link !~ ('^https://res\.cloudinary\.com/' || me.upload_cloud
      || '/(image|video|raw)/upload/(v[0-9]+/)?' || me.upload_folder || '/[A-Za-z0-9_./%-]+$')
  ) then
    raise exception '허용되지 않은 첨부파일 주소예요.' using errcode = 'P0001';
  end if;

  -- 같은 사람의 동시 전송을 한 줄로 세워 전송 제한과 중복 검사를 정확하게 합니다.
  perform pg_advisory_xact_lock(hashtextextended('dm_send:' || me.id::text, 0));

  select * into saved from public.dm_messages m where m.id = p_id;
  if saved.id is null then
    if (select count(*) from public.dm_messages m
        where m.sender_id = me.id and m.created_at > now() - interval '1 minute') >= 30 then
      raise exception '메시지를 너무 빨리 보내고 있어요. 잠시 후 다시 시도해주세요.' using errcode = 'P0001';
    end if;

    insert into public.dm_conversations (user_a, user_b)
    values (least(me.id, peer.id), greatest(me.id, peer.id))
    on conflict (user_a, user_b) do nothing;
    select c.id into conversation from public.dm_conversations c
    where c.user_a = least(me.id, peer.id) and c.user_b = greatest(me.id, peer.id);

    insert into public.dm_messages (id, conversation_id, sender_id, content, file_url, file_name, created_at)
    values (p_id, conversation, me.id, body, link, label, clock_timestamp())
    returning * into saved;
  elsif saved.sender_id <> me.id then
    raise exception '메시지 정보를 확인할 수 없어요.' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'id', saved.id, 'sender', me.username, 'recipient', peer.username,
    'content', saved.content, 'file_url', saved.file_url, 'file_name', saved.file_name,
    'created_at', saved.created_at
  );
end;
$$;

-- 대화 목록 (최근 대화 순)
create or replace function public.dm_threads()
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if not public.dm_is_member() then
    raise exception 'DM_NOT_MEMBER' using errcode = 'P0001';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'peer', p.username,
      'image', p.profile_image_url,
      'preview', c.last_message_preview,
      'last_at', c.last_message_at,
      'last_from_me', c.last_sender_id = auth.uid()
    ) order by c.last_message_at desc)
    from public.dm_conversations c
    join public.profiles p
      on p.id = case when c.user_a = auth.uid() then c.user_b else c.user_a end
    where c.last_message_at is not null
      and (c.user_a = auth.uid() or c.user_b = auth.uid())
  ), '[]'::jsonb);
end;
$$;

-- 한 사람과의 대화. 최신 메시지부터 p_limit개, 이전 메시지는 p_before_* 기준으로 이어 읽습니다.
create or replace function public.dm_history(
  p_peer text,
  p_before_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 50
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  peer_id uuid;
  peer_name text;
  page_size integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  conversation uuid;
  rows jsonb;
begin
  if not public.dm_is_member() then
    raise exception 'DM_NOT_MEMBER' using errcode = 'P0001';
  end if;
  select p.id, p.username into peer_id, peer_name
  from public.profiles p
  where lower(p.username) = lower(btrim(coalesce(p_peer, ''))) and p.id <> auth.uid();
  if peer_id is null then
    raise exception 'DM_PEER_NOT_FOUND' using errcode = 'P0001';
  end if;

  select c.id into conversation from public.dm_conversations c
  where c.user_a = least(auth.uid(), peer_id) and c.user_b = greatest(auth.uid(), peer_id);

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id,
      'from_me', m.sender_id = auth.uid(),
      'content', m.content,
      'file_url', m.file_url,
      'file_name', m.file_name,
      'created_at', m.created_at
    ) order by m.created_at, m.id), '[]'::jsonb)
  into rows
  from (
    select * from public.dm_messages m
    where m.conversation_id = conversation
      and (p_before_at is null
        or (m.created_at, m.id) < (p_before_at, coalesce(p_before_id, '00000000-0000-0000-0000-000000000000'::uuid)))
    order by m.created_at desc, m.id desc
    limit page_size
  ) m;

  return jsonb_build_object(
    'peer', peer_name,
    'messages', rows,
    'has_more', jsonb_array_length(rows) = page_size
  );
end;
$$;

-- ── 6. dm-bridge(서버)만 호출하는 함수 ──────────────────────────────

create or replace function public.dm_find_member(p_username text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select p.id from public.profiles p
  where lower(p.username) = lower(btrim(p_username)) and p.managed
$$;

-- 회원 정보를 저장합니다. 같은 이름의 회원이 이미 있으면 그 회원의 id를 돌려줍니다.
drop function if exists public.dm_save_member(uuid, text, text, boolean, text, text);

create or replace function public.dm_save_member(
  p_id uuid,
  p_username text,
  p_image text,
  p_muted boolean,
  p_cloud text,
  p_folder text,
  p_role text,
  p_student_id text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  target uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('dm_member:' || lower(btrim(p_username)), 0));

  -- dm-bridge가 만들지 않은 옛 프로필이 이름을 차지하고 있으면 이름만 비켜 둡니다.
  update public.profiles p
  set username = 'legacy-' || left(replace(p.id::text, '-', ''), 20)
  where lower(p.username) = lower(btrim(p_username)) and not p.managed and p.id <> p_id;

  select p.id into target from public.profiles p
  where lower(p.username) = lower(btrim(p_username)) and p.managed;
  target := coalesce(target, p_id);

  insert into public.profiles as p
    (id, username, profile_image_url, muted, upload_cloud, upload_folder, role, student_id, managed)
  values
    (target, btrim(p_username), nullif(p_image, ''), coalesce(p_muted, false),
     nullif(p_cloud, ''), nullif(p_folder, ''), coalesce(nullif(p_role, ''), 'user'), nullif(p_student_id, ''), true)
  on conflict (id) do update
  set username = excluded.username,
      profile_image_url = excluded.profile_image_url,
      muted = excluded.muted,
      upload_cloud = excluded.upload_cloud,
      upload_folder = excluded.upload_folder,
      role = excluded.role,
      student_id = excluded.student_id,
      managed = true;
  return target;
end;
$$;

-- 해당 회원의 모든 Supabase 로그인을 끊습니다.
create or replace function public.dm_revoke_sessions(p_username text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from auth.sessions s
  using public.profiles p
  where p.id = s.user_id and p.managed and lower(p.username) = lower(btrim(p_username))
$$;

-- 예전 Google Sheets DM 옮기기. 같은 id는 건너뛰므로 여러 번 실행해도 됩니다.
create or replace function public.dm_import(p_messages jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  matched integer;
  inserted integer;
begin
  perform set_config('gwakuri.dm_import', 'on', true);

  create temporary table if not exists pg_temp.dm_import_rows (
    id uuid, sender_id uuid, recipient_id uuid,
    content text, file_url text, file_name text, created_at timestamptz
  ) on commit drop;
  truncate pg_temp.dm_import_rows;

  insert into pg_temp.dm_import_rows
  select r.id, s.id, t.id, coalesce(r.content, ''),
         nullif(r.file_url, ''), nullif(r.file_name, ''), r.created_at
  from jsonb_to_recordset(p_messages) as r(
    id uuid, sender text, recipient text, content text,
    file_url text, file_name text, created_at timestamptz
  )
  join public.profiles s on lower(s.username) = lower(btrim(r.sender)) and s.managed
  join public.profiles t on lower(t.username) = lower(btrim(r.recipient)) and t.managed
  where s.id <> t.id;
  get diagnostics matched = row_count;

  insert into public.dm_conversations (user_a, user_b)
  select distinct least(i.sender_id, i.recipient_id), greatest(i.sender_id, i.recipient_id)
  from pg_temp.dm_import_rows i
  on conflict (user_a, user_b) do nothing;

  insert into public.dm_messages (id, conversation_id, sender_id, content, file_url, file_name, created_at)
  select i.id, c.id, i.sender_id, i.content, i.file_url, i.file_name, i.created_at
  from pg_temp.dm_import_rows i
  join public.dm_conversations c
    on c.user_a = least(i.sender_id, i.recipient_id)
   and c.user_b = greatest(i.sender_id, i.recipient_id)
  order by i.created_at
  on conflict (id) do nothing;
  get diagnostics inserted = row_count;

  return jsonb_build_object('matched', matched, 'inserted', inserted);
end;
$$;

-- 로그인 비밀번호를 저장하거나(p_secret) 지웁니다(null).
-- p_secret은 비밀번호 자체가 아니라, Edge Function이 비밀키로 한 번 변환한 값입니다.
create or replace function public.member_set_credential(p_username text, p_secret text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target uuid := public.dm_find_member(p_username);
begin
  if p_secret is null then
    delete from public.member_credentials c where c.user_id = target;
  elsif target is null then
    raise exception 'member not found';
  else
    insert into public.member_credentials (user_id, password_hash, updated_at)
    values (target, extensions.crypt(p_secret, extensions.gen_salt('bf', 10)), now())
    on conflict (user_id) do update
    set password_hash = excluded.password_hash, updated_at = excluded.updated_at;
  end if;
end;
$$;

-- 비밀번호를 확인합니다. 맞으면 회원 정보를, 그 밖의 모든 경우에는 null을 돌려줍니다.
-- 5분에 아이디당 8번, 접속 주소당 100번 틀리면 잠깁니다. (학교는 여러 명이 한 주소를 씁니다.)
create or replace function public.member_login(p_username text, p_secret text, p_address text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  user_key text := 'u:' || lower(btrim(p_username));
  address_key text := 'a:' || left(coalesce(p_address, ''), 80);
  attempts integer;
  member public.profiles;
  stored text;
begin
  if exists (
    select 1 from public.login_attempts a
    where a.key = address_key and a.failures >= 100 and a.window_start > now() - interval '5 minutes'
  ) then
    return null;
  end if;

  -- 확인하기 전에 먼저 세어서, 동시에 많이 시도해도 제한을 넘을 수 없습니다.
  insert into public.login_attempts as a (key, window_start, failures)
  values (user_key, now(), 1)
  on conflict (key) do update
  set failures = case when a.window_start > now() - interval '5 minutes' then a.failures + 1 else 1 end,
      window_start = case when a.window_start > now() - interval '5 minutes' then a.window_start else now() end
  returning failures into attempts;
  if attempts > 8 then
    return null;
  end if;

  select p.* into member from public.profiles p
  where lower(p.username) = lower(btrim(p_username)) and p.managed;
  select c.password_hash into stored from public.member_credentials c where c.user_id = member.id;

  -- 없는 아이디도 같은 양의 계산을 해서, 응답 시간으로 가입 여부를 알 수 없게 합니다.
  if extensions.crypt(p_secret, coalesce(stored, extensions.gen_salt('bf', 10))) = stored then
    delete from public.login_attempts a where a.key = user_key;
    return jsonb_build_object(
      'username', member.username, 'role', member.role, 'muted', member.muted,
      'student_id', member.student_id, 'image', member.profile_image_url
    );
  end if;

  insert into public.login_attempts as a (key, window_start, failures)
  values (address_key, now(), 1)
  on conflict (key) do update
  set failures = case when a.window_start > now() - interval '5 minutes' then a.failures + 1 else 1 end,
      window_start = case when a.window_start > now() - interval '5 minutes' then a.window_start else now() end;
  if random() < 0.02 then
    delete from public.login_attempts a where a.window_start < now() - interval '1 day';
  end if;
  return null;
end;
$$;

-- ── 7. 함수 실행 권한 ────────────────────────────────────────────────

revoke all on function public.update_dm_conversation_preview() from public, anon, authenticated;
revoke all on function public.dm_is_member() from public, anon;
revoke all on function public.dm_send(uuid, text, text, text, text) from public, anon;
revoke all on function public.dm_threads() from public, anon;
revoke all on function public.dm_history(text, timestamptz, uuid, integer) from public, anon;
revoke all on function public.dm_find_member(text) from public, anon, authenticated;
revoke all on function public.member_set_credential(text, text) from public, anon, authenticated;
revoke all on function public.member_login(text, text, text) from public, anon, authenticated;
revoke all on function public.dm_save_member(uuid, text, text, boolean, text, text, text, text) from public, anon, authenticated;
revoke all on function public.dm_revoke_sessions(text) from public, anon, authenticated;
revoke all on function public.dm_import(jsonb) from public, anon, authenticated;

grant execute on function public.dm_is_member() to authenticated;
grant execute on function public.dm_send(uuid, text, text, text, text) to authenticated;
grant execute on function public.dm_threads() to authenticated;
grant execute on function public.dm_history(text, timestamptz, uuid, integer) to authenticated;
grant execute on function public.dm_find_member(text) to service_role;
grant execute on function public.dm_save_member(uuid, text, text, boolean, text, text, text, text) to service_role;
grant execute on function public.member_set_credential(text, text) to service_role;
grant execute on function public.member_login(text, text, text) to service_role;
grant execute on function public.dm_revoke_sessions(text) to service_role;
grant execute on function public.dm_import(jsonb) to service_role;

-- API가 새 함수를 바로 인식하게 합니다.
notify pgrst, 'reload schema';
