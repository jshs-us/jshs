-- 과학구리 Supabase 스키마 (회원·로그인·DM·게시판·탐활서·이스터에그)
--
-- Supabase SQL Editor에서 이 파일 전체를 한 번 실행하세요.
-- 이전 버전의 schema.sql을 이미 실행한 프로젝트에서도, 여러 번 다시 실행해도 안전합니다.
--
-- 구조
--   회원·비밀번호·DM·게시판·탐활서의 원본은 모두 여기입니다. 가입·로그인·회원 관리는 Edge Function(member)이,
--   DM·게시판·탐활서는 브라우저/앱이 아래 DB 함수로 직접 처리합니다.
--   Google Apps Script는 인증 메일 발송, 오래된 DM 보관, 회원 명단 백업만 맡습니다.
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

-- managed: member 함수가 만든 회원만 true. 이 값이 true인 회원만 DM을 쓸 수 있습니다.
alter table public.profiles add column if not exists managed boolean not null default false;
alter table public.profiles add column if not exists muted boolean not null default false;
alter table public.profiles add column if not exists upload_cloud text;
alter table public.profiles add column if not exists upload_folder text;
alter table public.profiles add column if not exists board_cloud text;
alter table public.profiles add column if not exists founder boolean not null default false;
-- 권한: user 일반, leader 반장(일반 + 우리 반 시간표 수정), manager 매니저, teacher 선생님, admin 관리자
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in ('user', 'leader', 'manager', 'admin', 'teacher')) not valid;

-- 반장이 학번을 바꿔 다른 반이 되면 일반으로 돌아갑니다. 그러지 않으면 학번만 바꿔서 다른 반 시간표를 고칠 수 있습니다.
create or replace function public.leader_class_changed()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.role = 'leader' and new.role = 'leader'
    and substring(coalesce(new.student_id, '') from 6 for 3) is distinct from substring(coalesce(old.student_id, '') from 6 for 3) then
    new.role := 'user';
  end if;
  return new;
end;
$$;
drop trigger if exists leader_class_changed on public.profiles;
create trigger leader_class_changed before update of student_id on public.profiles
  for each row execute function public.leader_class_changed();

-- 학번 중복은 아래 회원 함수에서 검사합니다. (옮겨 온 회원 중에 이미 겹치는 학번이 있을 수 있어 표에서는 막지 않습니다.)
drop index if exists public.profiles_student_id_uidx;
alter table public.profiles drop constraint if exists profiles_student_id_check;

-- 빠른 로그인용 비밀번호 해시(bcrypt)와 시도 횟수. 웹·앱에서는 읽거나 쓸 수 없습니다.
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.member_credentials (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  password_hash text not null,
  updated_at timestamptz not null default now()
);

-- 값이 있으면 구글 시트에서 옮겨 온 해시입니다. 처음 로그인할 때 새 형식으로 바뀌고 null이 됩니다.
alter table public.member_credentials add column if not exists legacy_salt text;

-- 서버 전용 설정. 비밀값은 Edge Function이 암호화한 상태로만 저장합니다.
create table if not exists public.server_settings (
  key text primary key,
  value text not null
);

create table if not exists public.login_attempts (
  key text primary key,
  window_start timestamptz not null default now(),
  failures integer not null default 0
);

-- 다른 회원에게 보이면 안 되는 회원 정보. 웹·앱에서는 직접 읽을 수 없습니다.
create table if not exists public.member_details (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  email text,
  joined_at timestamptz not null default now(),
  last_login_at timestamptz not null default now(),
  notice3_at timestamptz,                 -- 3개월·5개월 미접속 안내 메일을 보낸 시각
  notice5_at timestamptz,
  tokens_after bigint not null default 0  -- 이 시각(밀리초)까지 발급된 로그인 토큰은 쓸 수 없습니다.
);

-- 이메일 인증번호. 인증에 성공하면 proof를 한 번 쓸 수 있습니다.
create table if not exists public.email_codes (
  email text not null,
  purpose text not null check (purpose in ('signup', 'update')),
  user_id uuid references public.profiles (id) on delete cascade,
  code_hash text not null,
  tries integer not null default 0,
  proof uuid,
  expires_at timestamptz not null,
  primary key (email, purpose)
);

create table if not exists public.egg_scores (
  user_id uuid not null references public.profiles (id) on delete cascade,
  egg_id text not null,
  best integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, egg_id)
);

alter table public.egg_scores drop constraint if exists egg_scores_egg_id_check;
alter table public.egg_scores add constraint egg_scores_egg_id_check check (egg_id ~ '^[a-z]{2,20}$');
alter table public.egg_scores add column if not exists week date;
alter table public.egg_scores add column if not exists week_best integer not null default 0;
-- 총점: 끝낸 판의 점수를 모두 더한 값. 이 칸이 생기기 전의 판은 남아 있지 않아서 최고 점수에서 시작합니다.
alter table public.egg_scores add column if not exists total bigint;
alter table public.egg_scores add column if not exists week_total bigint;
alter table public.egg_scores add column if not exists last_key text; -- 마지막으로 받은 판. 같은 판이 다시 와도 한 번만 더합니다.
-- 요일 맞추기는 예전에 맞힌 개수(최대 8)만 저장했습니다. 지금 점수(문제당 100점)에 맞춥니다.
update public.egg_scores set best = best * 100 where egg_id = 'calendar' and best between 1 and 8;
update public.egg_scores set total = best, week_total = week_best where total is null;
alter table public.egg_scores alter column total set default 0, alter column total set not null,
  alter column week_total set default 0, alter column week_total set not null;
-- 별 지갑: 판을 끝낼 때마다 받은 별(stars)과 아이템을 사는 데 쓴 별(spent). 지금 가진 별은 stars - spent입니다.
alter table public.egg_scores add column if not exists stars integer;
alter table public.egg_scores add column if not exists spent integer not null default 0;
-- 지갑이 생기기 전의 판은 몇 판이었는지 남아 있지 않아서, 총점으로 어림해 한 번만 넣어 줍니다. (게임마다 최대 30개)
update public.egg_scores e
set stars = greatest((e.best >= g.one)::integer + (e.best >= g.two)::integer + (e.best >= g.three)::integer, least(30, e.total * 3 / g.three))
from (values ('home', 150, 350, 700), ('homework', 300, 600, 850), ('timetable', 500, 1200, 2200), ('calendar', 700, 1200, 1700),
  ('meal', 120, 300, 600), ('board', 200, 450, 750), ('activities', 1000, 3500, 8000), ('school', 300, 650, 1000)) as g(id, one, two, three)
where e.egg_id = g.id and e.stars is null;
update public.egg_scores set stars = 0 where stars is null;
alter table public.egg_scores alter column stars set default 0, alter column stars set not null;

-- 별로 산 이스터에그 아이템. 이름과 값은 member 함수의 ITEMS에 있습니다.
create table if not exists public.egg_items (
  user_id uuid not null references public.profiles (id) on delete cascade,
  item_id text not null check (item_id ~ '^[a-z]{2,20}-[a-z]{2,20}$'),
  count integer not null default 0 check (count between 0 and 99),
  last_buy text, -- 마지막 구매와 사용. 연결이 끊겨 같은 요청이 다시 와도 한 번만 처리합니다.
  last_use text,
  primary key (user_id, item_id)
);
-- 지금까지 산 수. 써도 줄지 않고, 상점 칭호의 조건이 됩니다.
alter table public.egg_items add column if not exists bought integer not null default 0;

-- 순위와 모음 화면에서 이름 앞에 붙이는 칭호. 고른 순서대로 3개까지 담습니다. 조건은 member 함수가 확인합니다.
create table if not exists public.egg_titles (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  titles text[] not null default '{}' check (cardinality(titles) <= 3)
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
-- 각자 어느 메시지까지 읽었는지. (상대가 보낸 메시지의 시각)
alter table public.dm_conversations add column if not exists read_at_a timestamptz;
alter table public.dm_conversations add column if not exists read_at_b timestamptz;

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

-- 어느 메시지에 답장한 것인지. 원래 메시지가 지워지면 답장은 남고 연결만 사라집니다.
alter table public.dm_messages add column if not exists reply_to uuid references public.dm_messages (id) on delete set null;
-- 원래 메시지가 구글 시트로 옮겨 간 뒤에도 답장에 보여 줄 인용문. (s: a/b, c: 내용, n: 파일 이름)
alter table public.dm_messages add column if not exists reply_quote jsonb;
create index if not exists dm_messages_reply_idx on public.dm_messages (reply_to) where reply_to is not null;

-- 공감. 메시지 하나에 한 사람이 하나씩 남깁니다.
create table if not exists public.dm_reactions (
  message_id uuid not null references public.dm_messages (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  emoji text not null,
  created_at timestamptz not null default now(),
  primary key (message_id, user_id)
);

-- 알림을 받을 기기. kind: fcm(앱) / web(브라우저). token은 앱의 FCM 토큰이나 브라우저의 알림 주소입니다.
create table if not exists public.push_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  kind text not null check (kind in ('fcm', 'web')),
  token text not null unique,
  p256dh text,
  auth text,
  updated_at timestamptz not null default now(),
  last_result text
);
-- 1.9.7 beta에만 있던 시험 알림을 정리합니다.
alter table public.push_devices drop column if exists tested_at;
drop function if exists public.push_test(text);
drop function if exists public.push_result(text);
drop function if exists public.push_test_targets(uuid);
create index if not exists push_devices_user_idx on public.push_devices (user_id);

create index if not exists dm_messages_conversation_recent_idx
  on public.dm_messages (conversation_id, created_at desc, id desc);
create index if not exists dm_messages_sender_recent_idx
  on public.dm_messages (sender_id, created_at desc);

-- 지금 접속 중인 화면. 화면을 보고 있는 동안 30초마다 갱신되고, 75초 동안 소식이 없으면 나간 것으로 봅니다.
create table if not exists public.member_presence (
  user_id uuid not null references public.profiles (id) on delete cascade,
  client uuid not null,
  seen_at timestamptz not null default now(),
  primary key (user_id, client)
);

alter table public.member_presence add column if not exists dm boolean;

-- 구글 시트로 옮긴 DM 묶음의 위치. 내용은 대화마다 다른 열쇠로 암호화되어 있어, 대화가 지워지면
-- 열쇠도 함께 지워지고 시트에 남은 기록은 아무도 읽을 수 없게 됩니다.
create table if not exists public.dm_archive_keys (
  conversation_id uuid primary key references public.dm_conversations (id) on delete cascade,
  key text not null
);
create table if not exists public.dm_archives (
  id uuid primary key,
  conversation_id uuid not null references public.dm_conversations (id) on delete cascade,
  first_at timestamptz not null,
  last_at timestamptz not null,
  messages integer not null,
  file text not null,
  row_no integer not null
);
create index if not exists dm_archives_recent_idx on public.dm_archives (conversation_id, last_at desc);

-- 회원마다 오늘 저장한 양. 누가 일부러 많은 글자를 계속 보내 저장 공간을 채우는 것을 막습니다.
create table if not exists public.member_usage (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  day date not null,
  used integer not null default 0
);

-- 게시판. 글쓴이가 탈퇴해도 글은 남고, 같은 이름으로 새로 가입한 사람의 글이 되지 않습니다.
create table if not exists public.posts (
  id uuid primary key default gen_random_uuid(),
  author_id uuid references public.profiles (id) on delete set null,
  author text not null,
  title text not null,
  content text not null,
  file_url text,
  file_name text,
  likes integer not null default 0,
  views integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz,
  deleted boolean not null default false
);
create index if not exists posts_recent_idx on public.posts (created_at desc) where not deleted;
create index if not exists posts_author_idx on public.posts (author_id, created_at desc);

create table if not exists public.post_comments (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.posts (id) on delete cascade,
  author_id uuid references public.profiles (id) on delete set null,
  author text not null,
  content text not null,
  created_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists post_comments_post_idx on public.post_comments (post_id, created_at);
create index if not exists post_comments_author_idx on public.post_comments (author_id, created_at desc);

create table if not exists public.post_likes (
  post_id uuid not null references public.posts (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  primary key (post_id, user_id)
);
create index if not exists post_likes_user_idx on public.post_likes (user_id);

create table if not exists public.activities (
  id uuid primary key default gen_random_uuid(),
  held_on date,
  periods text[] not null default '{}',
  representative text not null,
  students text[] not null default '{}',
  teacher text not null default '',
  location text not null default '',
  notes text[] not null default '{}',
  created_by text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted boolean not null default false
);
create index if not exists activities_recent_idx on public.activities (held_on desc) where not deleted;

-- ── 2. 이전 초안 정리 ────────────────────────────────────────────────
-- 예전 트리거는 가입자가 직접 적은 username을 그대로 믿었기 때문에, 공개 키만으로
-- 남의 이름을 가진 계정을 만들 수 있었습니다. 회원은 이제 member 함수만 만듭니다.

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
alter table public.member_presence enable row level security;
alter table public.dm_reactions enable row level security;
alter table public.push_devices enable row level security;
alter table public.member_usage enable row level security;
alter table public.member_details enable row level security;
alter table public.email_codes enable row level security;
alter table public.egg_scores enable row level security;
alter table public.egg_items enable row level security;
alter table public.egg_titles enable row level security;
alter table public.dm_archive_keys enable row level security;
alter table public.dm_archives enable row level security;
alter table public.server_settings enable row level security;
alter table public.posts enable row level security;
alter table public.post_comments enable row level security;
alter table public.post_likes enable row level security;
alter table public.activities enable row level security;
-- 게시판과 탐활서도 표에 직접 접근할 수 없고, 권한을 검사하는 아래 함수로만 읽고 씁니다.
revoke all on table public.member_credentials, public.login_attempts, public.server_settings, public.member_presence,
  public.push_devices, public.dm_reactions, public.member_usage,
  public.member_details, public.email_codes, public.egg_scores, public.egg_items, public.egg_titles,
  public.dm_archive_keys, public.dm_archives,
  public.posts, public.post_comments, public.post_likes, public.activities
  from public, anon, authenticated;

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

drop policy if exists "Conversation participants can view reactions" on public.dm_reactions;
create policy "Conversation participants can view reactions"
  on public.dm_reactions for select to authenticated
  using (
    exists (
      select 1 from public.dm_messages m
      join public.dm_conversations c on c.id = m.conversation_id
      where m.id = message_id
        and (c.user_a = (select auth.uid()) or c.user_b = (select auth.uid()))
    )
  );
grant select on table public.dm_reactions to authenticated;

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

-- 오늘(한국 날짜) 쓴 양에 p_bytes를 더합니다. 하루 1MB(한글 약 33만 자)를 넘으면 더하지 않고 false를 돌려줍니다.
create or replace function public.usage_add(p_user uuid, p_bytes integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  today date := (now() at time zone 'Asia/Seoul')::date;
begin
  insert into public.member_usage as u (user_id, day, used) values (p_user, today, p_bytes)
  on conflict (user_id) do update
  set day = today, used = case when u.day = today then u.used else 0 end + p_bytes
  where case when u.day = today then u.used else 0 end + p_bytes <= 1000000;
  return found;
end;
$$;

-- 글을 저장하기 전에 부릅니다. 글자 말고도 기록 하나마다 드는 공간(약 500바이트)을 함께 셉니다.
create or replace function public.usage_check(p_user uuid, p_text text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.usage_add(p_user, octet_length(coalesce(p_text, '')) + 500) then
    raise exception '오늘 보낼 수 있는 양을 모두 썼어요. 내일 다시 이용해주세요.' using errcode = 'P0001';
  end if;
end;
$$;

-- ── 4. 새 메시지 처리: 대화 목록 갱신 + 실시간 방송 + 알림 ───────────

create or replace function public.dm_reactions_json(p_message uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('user', p.username, 'emoji', x.emoji) order by x.created_at), '[]'::jsonb)
  from public.dm_reactions x join public.profiles p on p.id = x.user_id
  where x.message_id = p_message
$$;

-- 알림 발송 함수(Edge Function push)를 부릅니다. 저장이 끝난 뒤 뒤에서 처리되므로 메시지 전송이 느려지지 않고,
-- 알림이 실패해도 메시지에는 영향이 없습니다.
create or replace function public.push_hook(p_body jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  push_url text;
  push_secret text;
begin
  select s.value into push_url from public.server_settings s where s.key = 'push_url';
  select s.value into push_secret from public.server_settings s where s.key = 'push_hook_secret';
  if push_url is null or push_secret is null then
    return;
  end if;
  perform net.http_post(
    url := push_url,
    body := p_body,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', push_secret),
    timeout_milliseconds := 10000
  );
exception when others then
  raise warning 'Push request failed: %', sqlerrm;
end;
$$;

-- 남겨 둔 인용문을 화면에 보내는 모양으로 바꿉니다.
create or replace function public.dm_quote_json(p_quote jsonb, p_user_a uuid, p_user_b uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('id', p_quote ->> 'i', 'sender', p.username,
    'content', coalesce(p_quote ->> 'c', ''), 'file_name', p_quote ->> 'n')
  from public.profiles p
  where p_quote is not null and p.id = case when p_quote ->> 's' = 'a' then p_user_a else p_user_b end
$$;

-- 답장이 인용한 메시지. 원본이 있으면 원본에서, 구글 시트로 옮겨 갔으면 남겨 둔 인용문에서 읽습니다.
create or replace function public.dm_quote(m public.dm_messages, p_user_a uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select jsonb_strip_nulls(jsonb_build_object(
      'i', o.id, 's', case when o.sender_id = p_user_a then 'a' else 'b' end,
      'c', nullif(left(o.content, 120), ''), 'n', o.file_name))
    from public.dm_messages o where o.id = m.reply_to
  ), m.reply_quote)
$$;

-- 화면에 보내는 메시지 모양 (서버 함수끼리만 씁니다)
create or replace function public.dm_message_json(m public.dm_messages)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', m.id,
    'sender', s.username,
    'recipient', r.username,
    'content', m.content,
    'file_url', m.file_url,
    'file_name', m.file_name,
    'created_at', m.created_at,
    'reply', coalesce((
      select jsonb_build_object('id', o.id, 'sender', p.username, 'content', left(o.content, 120), 'file_name', o.file_name)
      from public.dm_messages o join public.profiles p on p.id = o.sender_id
      where o.id = m.reply_to
    ), public.dm_quote_json(m.reply_quote, c.user_a, c.user_b)),
    'reactions', public.dm_reactions_json(m.id)
  )
  from public.dm_conversations c
  join public.profiles s on s.id = m.sender_id
  join public.profiles r on r.id = case when c.user_a = m.sender_id then c.user_b else c.user_a end
  where c.id = m.conversation_id
$$;

create or replace function public.update_dm_conversation_preview()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  conversation public.dm_conversations;
  payload jsonb;
  recipient uuid;
  recipient_read timestamptz;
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
  payload := public.dm_message_json(new);

  if conversation.user_a = new.sender_id then
    recipient := conversation.user_b;
    recipient_read := conversation.read_at_b;
  else
    recipient := conversation.user_a;
    recipient_read := conversation.read_at_a;
  end if;
  perform public.dm_broadcast(recipient, 1, 'message', payload);
  perform public.dm_broadcast(new.sender_id, 2, 'message', payload);

  -- 알림 함수도 월 50만 번 한도가 있습니다. 알림을 켠 기기가 없거나, 10초 안에 보낸 앞 메시지를
  -- 아직 안 읽었으면(이미 알렸으면) 부르지 않습니다.
  if exists (select 1 from public.push_devices d where d.user_id = recipient)
    and not exists (
      select 1 from public.dm_messages m
      where m.conversation_id = new.conversation_id and m.sender_id = new.sender_id and m.id <> new.id
        and m.created_at > new.created_at - interval '10 seconds'
        and m.created_at > coalesce(recipient_read, '-infinity')
    ) then
    perform public.push_hook(jsonb_build_object('type', 'dm', 'id', new.id));
  end if;

  return new;
end;
$$;

drop trigger if exists on_dm_message_created on public.dm_messages;
create trigger on_dm_message_created
  after insert on public.dm_messages
  for each row execute function public.update_dm_conversation_preview();

-- ── 5. 웹/앱이 호출하는 함수 ─────────────────────────────────────────

-- 메시지 보내기. p_id는 화면이 만든 고유 번호라서, 같은 메시지를 다시 보내도 중복되지 않습니다.
drop function if exists public.dm_send(uuid, text, text, text, text);

create or replace function public.dm_send(
  p_id uuid,
  p_peer text,
  p_content text,
  p_file_url text default null,
  p_file_name text default null,
  p_reply_to uuid default null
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

    perform public.usage_check(me.id, concat(body, link, label));

    insert into public.dm_conversations (user_a, user_b)
    values (least(me.id, peer.id), greatest(me.id, peer.id))
    on conflict (user_a, user_b) do nothing;
    select c.id into conversation from public.dm_conversations c
    where c.user_a = least(me.id, peer.id) and c.user_b = greatest(me.id, peer.id);

    -- 이 대화에 있는 메시지에만 답장으로 연결합니다. (그 사이 지워졌으면 일반 메시지로 보냅니다)
    insert into public.dm_messages (id, conversation_id, sender_id, content, file_url, file_name, reply_to, created_at)
    values (p_id, conversation, me.id, body, link, label,
      (select o.id from public.dm_messages o where o.id = p_reply_to and o.conversation_id = conversation),
      clock_timestamp())
    returning * into saved;
  elsif saved.sender_id <> me.id then
    raise exception '메시지 정보를 확인할 수 없어요.' using errcode = 'P0001';
  end if;

  return public.dm_message_json(saved);
end;
$$;

-- 상대가 보낸 메시지에 공감합니다. p_emoji가 null이면 취소합니다.
create or replace function public.dm_react(p_id uuid, p_emoji text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member(true);
  target public.dm_messages;
  peer_name text;
  result jsonb;
begin
  select m.* into target from public.dm_messages m
  join public.dm_conversations c on c.id = m.conversation_id
  where m.id = p_id and (c.user_a = me.id or c.user_b = me.id);
  if target.id is null then
    raise exception '메시지를 찾을 수 없어요.' using errcode = 'P0001';
  end if;
  if target.sender_id = me.id then
    raise exception '상대가 보낸 메시지에만 공감할 수 있어요.' using errcode = 'P0001';
  end if;
  perform public.usage_check(me.id, p_emoji);
  if p_emoji is null then
    delete from public.dm_reactions x where x.message_id = target.id and x.user_id = me.id;
  elsif p_emoji in ('❤️', '👍', '😂', '😮', '😢', '🙏') then
    insert into public.dm_reactions (message_id, user_id, emoji) values (target.id, me.id, p_emoji)
    on conflict (message_id, user_id) do update set emoji = excluded.emoji, created_at = now();
  else
    raise exception '사용할 수 없는 공감이에요.' using errcode = 'P0001';
  end if;

  select p.username into peer_name from public.profiles p where p.id = target.sender_id;
  result := public.dm_reactions_json(target.id);
  perform public.dm_broadcast(t.id, t.screens, 'reaction',
    jsonb_build_object('id', target.id, 'by', me.username, 'to', peer_name, 'reactions', result))
  from (values (me.id, 2), (target.sender_id, 1)) as t(id, screens);
  return result;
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
      'last_from_me', c.last_sender_id = auth.uid(),
      'my_read_at', case when c.user_a = auth.uid() then c.read_at_a else c.read_at_b end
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
  peer_read timestamptz;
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

  select c.id, case when c.user_a = peer_id then c.read_at_a else c.read_at_b end
  into conversation, peer_read from public.dm_conversations c
  where c.user_a = least(auth.uid(), peer_id) and c.user_b = greatest(auth.uid(), peer_id);

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id,
      'from_me', m.sender_id = auth.uid(),
      'content', m.content,
      'file_url', m.file_url,
      'file_name', m.file_name,
      'created_at', m.created_at,
      'reply', coalesce((
        select jsonb_build_object('id', o.id, 'sender', p.username, 'content', left(o.content, 120), 'file_name', o.file_name)
        from public.dm_messages o join public.profiles p on p.id = o.sender_id
        where o.id = m.reply_to
      ), public.dm_quote_json(m.reply_quote, least(auth.uid(), peer_id), greatest(auth.uid(), peer_id))),
      'reactions', coalesce((
        select jsonb_agg(jsonb_build_object('user', p.username, 'emoji', x.emoji) order by x.created_at)
        from public.dm_reactions x join public.profiles p on p.id = x.user_id
        where x.message_id = m.id
      ), '[]'::jsonb)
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
    'has_more', jsonb_array_length(rows) = page_size,
    'peer_read_at', peer_read,
    'archived', public.dm_has_archive(conversation)
  );
end;
$$;

-- p_at까지 온 상대의 메시지를 읽었다고 기록하고, 상대와 내 다른 기기에 알립니다.
create or replace function public.dm_read(p_peer text, p_at timestamptz)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
  peer public.profiles;
  conversation public.dm_conversations;
  read_to timestamptz;
  already timestamptz;
  payload jsonb;
begin
  select * into peer from public.profiles p
  where lower(p.username) = lower(btrim(coalesce(p_peer, ''))) and p.managed and p.id <> me.id;
  select * into conversation from public.dm_conversations c
  where c.user_a = least(me.id, peer.id) and c.user_b = greatest(me.id, peer.id)
  for update;
  if conversation.id is null then
    return;
  end if;

  -- 화면이 보낸 시각을 그대로 믿지 않고, 실제로 받은 메시지의 시각까지만 기록합니다.
  select max(m.created_at) into read_to from public.dm_messages m
  where m.conversation_id = conversation.id and m.sender_id = peer.id and m.created_at <= p_at;
  -- 안 읽은 채로 구글 시트로 옮겨 간 메시지도, 대화를 열면 읽은 것으로 합니다.
  if read_to is null then
    select max(a.last_at) into read_to from public.dm_archives a
    where a.conversation_id = conversation.id and a.last_at <= p_at;
  end if;
  already := case when conversation.user_a = me.id then conversation.read_at_a else conversation.read_at_b end;
  if read_to is null or read_to <= already then
    return;
  end if;

  update public.dm_conversations c
  set read_at_a = case when c.user_a = me.id then read_to else c.read_at_a end,
      read_at_b = case when c.user_b = me.id then read_to else c.read_at_b end
  where c.id = conversation.id;

  payload := jsonb_build_object('reader', me.username, 'peer', peer.username, 'at', read_to);
  perform public.dm_broadcast(peer.id, 1, 'read', payload);
  perform public.dm_broadcast(me.id, 2, 'read', payload);
end;
$$;

create or replace function public.member_online(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.member_presence s
    where s.user_id = p_user and s.seen_at > now() - interval '75 seconds'
  )
$$;

-- 이 사람이 지금 DM 화면을 몇 개 보고 있는지. (dm이 null이면 예전 앱이라 알 수 없어 보고 있는 것으로 셉니다)
create or replace function public.dm_watching(p_user uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer from public.member_presence s
  where s.user_id = p_user and s.seen_at > now() - interval '75 seconds' and s.dm is distinct from false
$$;

-- 실시간 전송은 무료 한도(월 200만 건)가 있고 보낼 때마다 DB에 기록이 남으므로, 받을 화면이 있을 때만 보냅니다.
-- p_screens: 이만큼 DM 화면이 열려 있어야 보냅니다. (본인에게는 다른 기기가 있을 때만 = 2)
create or replace function public.dm_broadcast(p_user uuid, p_screens integer, p_event text, p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.dm_watching(p_user) >= p_screens then
    perform realtime.send(p_payload, p_event, 'dm:' || p_user::text, true);
  end if;
exception when others then
  -- 방송에 실패해도 저장은 유지합니다. 화면은 주기적으로 빠진 내용을 다시 읽습니다.
  raise warning 'DM broadcast failed: %', sqlerrm;
end;
$$;

-- 이 화면을 보고 있는지(p_here), DM 화면인지(p_dm) 알립니다.
drop function if exists public.presence_ping(uuid, boolean);
create or replace function public.presence_ping(p_client uuid, p_here boolean, p_dm boolean default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
begin
  perform pg_advisory_xact_lock(hashtextextended('presence:' || me.id::text, 0));
  delete from public.member_presence s
  where s.user_id = me.id and (s.seen_at < now() - interval '5 minutes' or (s.client = p_client and not p_here));
  if not p_here then
    return;
  end if;
  perform public.member_seen(me.id);
  insert into public.member_presence (user_id, client, seen_at, dm) values (me.id, p_client, now(), p_dm)
  on conflict (user_id, client) do update set seen_at = excluded.seen_at, dm = excluded.dm;
  -- 한 사람이 동시에 켜 둘 수 있는 화면은 20개까지만 셉니다.
  delete from public.member_presence s
  where s.user_id = me.id and s.client not in (
    select k.client from public.member_presence k where k.user_id = me.id
    order by k.seen_at desc, k.client = p_client desc limit 20
  );
end;
$$;

-- 지금 접속 중인 사람의 이름. 나와 대화한 적이 있는 사람과, 지금 대화창을 연 상대(p_peer)만 알려 줍니다.
create or replace function public.dm_online(p_peer text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
begin
  return coalesce((
    select jsonb_agg(p.username)
    from public.profiles p
    where p.managed and p.id <> me.id and public.member_online(p.id)
      and (lower(p.username) = lower(btrim(coalesce(p_peer, '')))
        or exists (
          select 1 from public.dm_conversations c
          where c.user_a = least(me.id, p.id) and c.user_b = greatest(me.id, p.id)
            and c.last_message_at is not null
        ))
  ), '[]'::jsonb);
end;
$$;

-- ── 6. dm-bridge(서버)만 호출하는 함수 ──────────────────────────────

-- 접속 중인 사람과 내 마지막 메시지 시각을 한 번에 확인합니다. 화면은 이것으로 놓친 메시지가 있는지 압니다.
create or replace function public.dm_poll(p_peer text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return jsonb_build_object(
    'online', public.dm_online(p_peer),
    'last', (select max(c.last_message_at) from public.dm_conversations c
             where c.user_a = auth.uid() or c.user_b = auth.uid())
  );
end;
$$;

-- ── DM 기록 보관 ──
-- 오래된 메시지는 Edge Function dm-archive가 압축·암호화해 구글 시트로 옮기고 여기에서는 지웁니다.

-- 화면에는 최근 7일을 남깁니다. 저장 공간이 300MB를 넘으면 3일로 줄여 자리를 만듭니다.
create or replace function public.dm_keep_days()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select case when pg_database_size(current_database()) > 300 * 1024 * 1024 then 3 else 7 end
$$;

create or replace function public.dm_has_archive(p_conversation uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.dm_archives a join public.dm_conversations c on c.id = a.conversation_id
    where a.conversation_id = p_conversation and (c.user_a = auth.uid() or c.user_b = auth.uid())
  )
$$;

-- 옮길 대화. 남길 기간보다 3일 넘게 지난 메시지가 생기면, 남길 기간이 지난 것을 한꺼번에 묶습니다.
create or replace function public.dm_archive_next(p_limit integer default 20)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  keep interval := make_interval(days => public.dm_keep_days());
  chosen uuid[];
begin
  select array_agg(x.id) into chosen from (
    select c.id from public.dm_conversations c
    cross join lateral (
      select m.created_at from public.dm_messages m
      where m.conversation_id = c.id order by m.created_at limit 1
    ) first
    where first.created_at < now() - keep - interval '3 days'
    order by first.created_at limit greatest(1, least(p_limit, 50))
  ) x;
  if chosen is null then
    return '[]'::jsonb;
  end if;

  insert into public.dm_archive_keys (conversation_id, key)
  select id, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '') from unnest(chosen) id
  on conflict (conversation_id) do nothing;

  -- 이름이 바뀌어도 맞도록, 보낸 사람은 이름 대신 a/b로 적습니다.
  return (
    select jsonb_agg(jsonb_build_object('conversation', c.id, 'key', k.key, 'messages', (
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'i', m.id, 's', case when m.sender_id = c.user_a then 'a' else 'b' end, 't', m.created_at,
        'c', nullif(m.content, ''), 'u', m.file_url, 'n', m.file_name,
        'r', public.dm_quote(m, c.user_a),
        'e', (select jsonb_object_agg(case when x.user_id = c.user_a then 'a' else 'b' end, x.emoji)
              from public.dm_reactions x where x.message_id = m.id)
      )) order by m.created_at, m.id)
      from (
        select * from public.dm_messages o
        where o.conversation_id = c.id and o.created_at < now() - keep
        order by o.created_at, o.id limit 1000
      ) m
    )))
    from public.dm_conversations c join public.dm_archive_keys k on k.conversation_id = c.id
    where c.id = any (chosen)
  );
end;
$$;

-- 시트에 저장된 것을 확인한 뒤 부릅니다. 위치를 적고 메시지를 지웁니다. 하나라도 안 맞으면 모두 취소됩니다.
create or replace function public.dm_archive_done(
  p_id uuid, p_conversation uuid, p_file text, p_row integer, p_messages uuid[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  a_id uuid;
  removed integer;
begin
  select c.user_a into a_id from public.dm_conversations c where c.id = p_conversation for update;
  insert into public.dm_archives (id, conversation_id, first_at, last_at, messages, file, row_no)
  select p_id, p_conversation, min(m.created_at), max(m.created_at), count(*), p_file, p_row
  from public.dm_messages m where m.conversation_id = p_conversation and m.id = any (p_messages);

  -- 남는 메시지가 옮겨 간 메시지에 단 답장이면, 인용한 내용을 따로 남겨 둡니다.
  update public.dm_messages r set reply_quote = public.dm_quote(r, a_id)
  where r.reply_to = any (p_messages) and not r.id = any (p_messages);

  delete from public.dm_messages m where m.conversation_id = p_conversation and m.id = any (p_messages);
  get diagnostics removed = row_count;
  if removed <> cardinality(p_messages) then
    raise exception '옮기는 동안 메시지가 바뀌었습니다.';
  end if;
end;
$$;

-- p_user와 p_peer의 대화에서 p_before보다 오래된 기록 묶음. 로그인 확인은 Edge Function이 합니다.
create or replace function public.dm_archive_find(p_user uuid, p_peer text, p_before timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me public.profiles;
  peer public.profiles;
  conversation public.dm_conversations;
begin
  select * into me from public.profiles p where p.id = p_user and p.managed;
  select * into peer from public.profiles p
  where lower(p.username) = lower(btrim(coalesce(p_peer, ''))) and p.managed and p.id <> p_user;
  select * into conversation from public.dm_conversations c
  where c.user_a = least(me.id, peer.id) and c.user_b = greatest(me.id, peer.id);
  if conversation.id is null then
    return null;
  end if;
  return jsonb_build_object(
    'conversation', conversation.id,
    'key', (select k.key from public.dm_archive_keys k where k.conversation_id = conversation.id),
    'a', case when conversation.user_a = me.id then me.username else peer.username end,
    'b', case when conversation.user_a = me.id then peer.username else me.username end,
    'me', case when conversation.user_a = me.id then 'a' else 'b' end,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object('id', x.id, 'file', x.file, 'row', x.row_no) order by x.last_at desc)
      from (
        select * from public.dm_archives z
        where z.conversation_id = conversation.id and z.last_at <= coalesce(p_before, 'infinity')
          and z.first_at < coalesce(p_before, 'infinity')
        order by z.last_at desc limit 3
      ) x
    ), '[]'::jsonb),
    'more', (select count(*) > 3 from public.dm_archives z
             where z.conversation_id = conversation.id and z.last_at <= coalesce(p_before, 'infinity')
          and z.first_at < coalesce(p_before, 'infinity'))
  );
end;
$$;

-- 매시간: 이미 전달된 실시간 전송 기록을 지웁니다. 그냥 두면 3일 치가 쌓여 DM보다 자리를 많이 차지합니다.
create or replace function public.storage_cleanup()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    delete from realtime.messages where inserted_at < now() - interval '1 hour';
  exception when others then
    raise warning 'Realtime cleanup failed: %', sqlerrm;
  end;
  begin
    delete from cron.job_run_details where end_time < now() - interval '3 days';
  exception when others then
    raise warning 'Cron log cleanup failed: %', sqlerrm;
  end;
end;
$$;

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
drop function if exists public.dm_save_member(uuid, text, text, boolean, text, text, text, text);

-- 구글 시트에 있던 회원을 모두 옮겼는지. 옮기기 전에는 회원 정보를 바꾸는 기능을 잠급니다.
create or replace function public.members_moved()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select exists (select 1 from public.server_settings s where s.key = 'members_moved') $$;

drop function if exists public.member_save(uuid, jsonb);
create or replace function public.member_save(p_id uuid, p_member jsonb, p_fresh boolean default false)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  target uuid;
  name text := btrim(p_member ->> 'username');
begin
  perform pg_advisory_xact_lock(hashtextextended('member_write', 0));

  -- 회원을 옮긴 뒤에는 예전 연결 함수(dm-bridge)가 시트의 옛 내용으로 덮어쓰지 못하게 합니다.
  if public.members_moved() and not coalesce(p_fresh, false) then
    return public.dm_find_member(name);
  end if;

  -- 이 프로그램이 만들지 않은 옛 프로필이 이름을 차지하고 있으면 이름만 비켜 둡니다.
  update public.profiles p
  set username = 'legacy-' || left(replace(p.id::text, '-', ''), 20)
  where lower(p.username) = lower(name) and not p.managed and p.id <> p_id;

  select p.id into target from public.profiles p where lower(p.username) = lower(name) and p.managed;
  target := coalesce(target, p_id);

  insert into public.profiles as p
    (id, username, profile_image_url, muted, founder, role, student_id,
     upload_cloud, upload_folder, board_cloud, managed)
  values (
    target, name, nullif(p_member ->> 'image', ''),
    coalesce((p_member ->> 'muted')::boolean, false), coalesce((p_member ->> 'founder')::boolean, false),
    coalesce(nullif(p_member ->> 'role', ''), 'user'), nullif(p_member ->> 'student_id', ''),
    nullif(p_member ->> 'cloud', ''), nullif(p_member ->> 'folder', ''), nullif(p_member ->> 'board_cloud', ''), true
  )
  on conflict (id) do update
  set username = excluded.username, profile_image_url = excluded.profile_image_url,
      muted = excluded.muted, founder = excluded.founder, role = excluded.role, student_id = excluded.student_id,
      upload_cloud = excluded.upload_cloud, upload_folder = excluded.upload_folder,
      board_cloud = excluded.board_cloud, managed = true;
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
  -- 이미 구글 시트로 옮긴 기간의 메시지를 다시 넣지 않습니다.
  where not exists (
    select 1 from public.dm_archives a where a.conversation_id = c.id and i.created_at <= a.last_at
  )
  order by i.created_at
  on conflict (id) do nothing;
  get diagnostics inserted = row_count;

  return jsonb_build_object('matched', matched, 'inserted', inserted);
end;
$$;

-- 로그인 비밀번호를 저장하거나(p_secret) 지웁니다(null).
-- p_secret은 비밀번호 자체가 아니라, Edge Function이 비밀키로 한 번 변환한 값입니다.
drop function if exists public.member_set_credential(text, text);
create or replace function public.member_set_credential(p_username text, p_secret text, p_fresh boolean default false)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target uuid := public.dm_find_member(p_username);
begin
  if public.members_moved() and not coalesce(p_fresh, false) then
    raise exception '회원 정보가 새 서버로 옮겨졌어요. 페이지를 새로고침하거나 앱을 업데이트해주세요.' using errcode = 'P0001';
  end if;
  if p_secret is null then
    delete from public.member_credentials c where c.user_id = target;
  elsif target is null then
    raise exception 'member not found';
  else
    insert into public.member_credentials (user_id, password_hash, legacy_salt, updated_at)
    values (target, extensions.crypt(p_secret, extensions.gen_salt('bf', 10)), null, now())
    on conflict (user_id) do update
    set password_hash = excluded.password_hash, legacy_salt = null, updated_at = excluded.updated_at;
  end if;
end;
$$;

-- 시트에 있던 비밀번호 해시를 옮깁니다. 시트의 해시를 그대로 두지 않고 bcrypt로 한 번 더 감쌉니다.
-- 이미 새 형식으로 로그인한 회원은 건드리지 않습니다.
create or replace function public.member_import_credentials(p_items jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  imported integer;
begin
  insert into public.member_credentials as c (user_id, password_hash, legacy_salt)
  select p.id, extensions.crypt(i.hash, extensions.gen_salt('bf', 10)), i.salt
  from jsonb_to_recordset(p_items) as i(username text, salt text, hash text)
  join public.profiles p on lower(p.username) = lower(btrim(i.username)) and p.managed
  where i.salt <> '' and i.hash <> ''
    and not exists (
      select 1 from public.member_credentials e where e.user_id = p.id and e.legacy_salt is null
    )
  on conflict (user_id) do update
  set password_hash = excluded.password_hash, legacy_salt = excluded.legacy_salt, updated_at = now()
  where c.legacy_salt is not null;
  get diagnostics imported = row_count;
  return imported;
end;
$$;

create or replace function public.server_setting_get(p_key text)
returns text
language sql
stable
security definer
set search_path = ''
as $$ select s.value from public.server_settings s where s.key = p_key $$;

create or replace function public.server_setting_set(p_key text, p_value text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.server_settings (key, value) values (p_key, p_value)
  on conflict (key) do update set value = excluded.value
$$;

-- 비밀번호를 확인합니다. 맞으면 회원 정보를, 그 밖의 모든 경우에는 null을 돌려줍니다.
-- 5분에 아이디당 8번 틀리면 잠기고(locked), 접속 주소당 100번 틀리면 그 주소에서는 확인하지 않습니다. (학교는 여러 명이 한 주소를 씁니다.)
-- 시트에서 옮겨 온 해시를 쓰는 회원이면 먼저 {legacy_salt}를 돌려주고, Edge Function이 그 값으로
-- 계산한 p_legacy를 넣어 다시 부르면 확인한 뒤 새 형식으로 바꿉니다.
drop function if exists public.member_login(text, text, text);

create or replace function public.member_login(
  p_username text, p_secret text, p_address text, p_legacy text default null
)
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
  credential public.member_credentials;
begin
  if exists (
    select 1 from public.login_attempts a
    where a.key = address_key and a.failures >= 100 and a.window_start > now() - interval '5 minutes'
  ) then
    return null;
  end if;

  select p.* into member from public.profiles p
  where lower(p.username) = lower(btrim(p_username)) and p.managed;
  select c.* into credential from public.member_credentials c where c.user_id = member.id;
  if credential.legacy_salt is not null and p_legacy is null then
    return jsonb_build_object('legacy_salt', credential.legacy_salt);
  end if;

  -- 확인하기 전에 먼저 세어서, 동시에 많이 시도해도 제한을 넘을 수 없습니다.
  insert into public.login_attempts as a (key, window_start, failures)
  values (user_key, now(), 1)
  on conflict (key) do update
  set failures = case when a.window_start > now() - interval '5 minutes' then a.failures + 1 else 1 end,
      window_start = case when a.window_start > now() - interval '5 minutes' then a.window_start else now() end
  returning failures into attempts;
  if attempts > 8 then
    return jsonb_build_object('locked', true);
  end if;

  -- 없는 아이디도 같은 양의 계산을 해서, 응답 시간으로 가입 여부를 알 수 없게 합니다.
  if extensions.crypt(
    case when credential.legacy_salt is null then p_secret else p_legacy end,
    coalesce(credential.password_hash, extensions.gen_salt('bf', 10))
  ) = credential.password_hash then
    delete from public.login_attempts a where a.key = user_key;
    if credential.legacy_salt is not null then
      perform public.member_set_credential(member.username, p_secret, true);
    end if;
    perform public.member_seen(member.id);
    return jsonb_build_object(
      'username', member.username, 'role', member.role, 'muted', member.muted,
      'student_id', member.student_id, 'image', member.profile_image_url,
      'email', (select u.email from auth.users u where u.id = member.id)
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

-- ── 7. 회원 (Edge Function member만 호출) ───────────────────────────

-- p_seconds 동안 p_limit번까지만 true를 돌려줍니다.
create or replace function public.rate_hit(p_key text, p_limit integer, p_seconds integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  hits integer;
  since timestamptz := now() - make_interval(secs => p_seconds);
begin
  insert into public.login_attempts as a (key, window_start, failures) values ('r:' || p_key, now(), 1)
  on conflict (key) do update
  set failures = case when a.window_start > since then a.failures + 1 else 1 end,
      window_start = case when a.window_start > since then a.window_start else now() end
  returning failures into hits;
  return hits <= p_limit;
end;
$$;

-- 최근 접속을 적습니다. 오래 접속하지 않은 계정을 정리하는 기준이며, 6시간에 한 번만 저장합니다.
create or replace function public.member_seen(p_user uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.member_details d
    where d.user_id = p_user and d.last_login_at > now() - interval '6 hours' and d.notice3_at is null and d.notice5_at is null
  ) then
    return;
  end if;
  insert into public.member_details (user_id) values (p_user)
  on conflict (user_id) do update set last_login_at = now(), notice3_at = null, notice5_at = null;
end;
$$;

-- 로그인 토큰의 주인을 확인하고 요청 횟수를 셉니다. 탈퇴했거나 이미 끊긴 토큰이면 null입니다.
create or replace function public.member_auth(p_username text, p_issued bigint, p_action text, p_limit integer, p_seconds integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles;
  extra public.member_details;
begin
  select p.* into me from public.profiles p where lower(p.username) = lower(btrim(p_username)) and p.managed;
  select d.* into extra from public.member_details d where d.user_id = me.id;
  if me.id is null or p_issued <= coalesce(extra.tokens_after, 0) then
    return null;
  end if;
  if not public.rate_hit(p_action || ':' || me.id::text, p_limit, p_seconds) then
    return jsonb_build_object('limited', true);
  end if;
  perform public.member_seen(me.id);
  return jsonb_build_object(
    'id', me.id, 'username', me.username, 'role', me.role, 'muted', me.muted,
    'studentId', coalesce(me.student_id, ''), 'profileImageUrl', coalesce(me.profile_image_url, ''),
    'email', coalesce(extra.email, ''),
    'login', (select u.email from auth.users u where u.id = me.id)
  );
end;
$$;

-- 이 회원의 모든 로그인을 끊습니다. p_now보다 나중에 발급한 토큰만 쓸 수 있습니다.
create or replace function public.member_sign_out(p_user uuid, p_now bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.member_details as d (user_id, tokens_after) values (p_user, p_now)
  on conflict (user_id) do update set tokens_after = greatest(d.tokens_after, excluded.tokens_after);
  delete from auth.sessions s where s.user_id = p_user;
end;
$$;

create or replace function public.member_email_used(p_email text, p_except uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.member_details d where lower(d.email) = p_email and d.user_id is distinct from p_except
  )
$$;

create or replace function public.email_code_save(p_email text, p_purpose text, p_user uuid, p_hash text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.email_codes c where c.expires_at < now();
  insert into public.email_codes (email, purpose, user_id, code_hash, expires_at)
  values (p_email, p_purpose, p_user, p_hash, now() + interval '10 minutes')
  on conflict (email, purpose) do update
  set user_id = excluded.user_id, code_hash = excluded.code_hash, tries = 0, proof = null, expires_at = excluded.expires_at;
end;
$$;

-- 인증번호를 확인합니다. 맞으면 15분 동안 한 번 쓸 수 있는 proof를 줍니다. 5번 틀리면 새로 받아야 합니다.
create or replace function public.email_code_check(p_email text, p_purpose text, p_user uuid, p_hash text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  saved public.email_codes;
begin
  select c.* into saved from public.email_codes c
  where c.email = p_email and c.purpose = p_purpose and c.user_id is not distinct from p_user for update;
  if saved.email is null or saved.expires_at < now() or saved.proof is not null then
    return jsonb_build_object('error', 'expired');
  end if;
  if saved.tries >= 5 then
    return jsonb_build_object('error', 'tries');
  end if;
  if saved.code_hash <> p_hash then
    update public.email_codes c set tries = c.tries + 1 where c.email = p_email and c.purpose = p_purpose;
    return jsonb_build_object('error', 'wrong');
  end if;
  update public.email_codes c set proof = gen_random_uuid(), expires_at = now() + interval '15 minutes'
  where c.email = p_email and c.purpose = p_purpose returning * into saved;
  return jsonb_build_object('proof', saved.proof);
end;
$$;

create or replace function public.email_proof_use(p_email text, p_purpose text, p_user uuid, p_proof uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.email_codes c
  where c.email = p_email and c.purpose = p_purpose and c.user_id is not distinct from p_user
    and c.proof = p_proof and c.expires_at > now();
  if not found then
    raise exception '이메일 인증이 만료됐어요. 다시 인증해주세요.' using errcode = 'P0001';
  end if;
end;
$$;

-- 학번 형식과 중복을 확인합니다.
create or replace function public.student_id_check(p_student_id text, p_except uuid, p_by_admin boolean default false)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner_name text;
begin
  if coalesce(p_student_id, '') !~ '^[0-9]{4}-[1-3]-[1-4]-[0-9]{2}$' then
    raise exception '학번 형식은 2026-1-2-03처럼 입력해주세요. (1~3학년, 1~4반)' using errcode = 'P0001';
  end if;
  select p.username into owner_name from public.profiles p
  where p.student_id = p_student_id and p.managed and p.id is distinct from p_except limit 1;
  if owner_name is not null and p_by_admin then
    raise exception '이미 %님이 쓰고 있는 학번이에요. 그 회원의 학번을 먼저 고치거나 지워주세요.', owner_name using errcode = 'P0001';
  elsif owner_name is not null then
    raise exception '이미 등록된 학번이에요.' using errcode = 'P0001';
  end if;
end;
$$;

-- 가입. p_id는 방금 만든 Supabase 계정이고, 여기서 오류가 나면 Edge Function이 그 계정을 지웁니다.
create or replace function public.member_signup(p_id uuid, p_member jsonb, p_email text, p_secret text, p_proof uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('member_write', 0));
  if public.dm_find_member(p_member ->> 'username') is not null then
    raise exception '이미 사용 중인 아이디예요.' using errcode = 'P0001';
  end if;
  perform public.student_id_check(p_member ->> 'student_id', null);
  if public.member_email_used(p_email, null) then
    raise exception '이미 다른 계정에서 쓰는 이메일이에요.' using errcode = 'P0001';
  end if;
  perform public.email_proof_use(p_email, 'signup', null, p_proof);
  perform public.member_save(p_id, p_member, true);
  insert into public.member_details (user_id, email) values (p_id, p_email);
  perform public.member_set_credential(p_member ->> 'username', p_secret, true);
end;
$$;

create or replace function public.member_change_password(p_user uuid, p_old text, p_new text, p_now bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  saved public.member_credentials;
begin
  select c.* into saved from public.member_credentials c where c.user_id = p_user for update;
  if saved.legacy_salt is not null then
    raise exception '로그아웃한 뒤 다시 로그인해서 바꿔주세요.' using errcode = 'P0001';
  end if;
  if saved.user_id is null or extensions.crypt(p_old, saved.password_hash) <> saved.password_hash then
    raise exception '현재 비밀번호가 올바르지 않아요.' using errcode = 'P0001';
  end if;
  update public.member_credentials c
  set password_hash = extensions.crypt(p_new, extensions.gen_salt('bf', 10)), updated_at = now()
  where c.user_id = p_user;
  perform public.member_sign_out(p_user, p_now);
end;
$$;

-- 본인 정보 바꾸기. p_field: studentId / image / email(p_proof 필요)
create or replace function public.member_update(p_user uuid, p_field text, p_value text, p_proof uuid default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('member_write', 0));
  if p_field = 'studentId' then
    if exists (select 1 from public.profiles p where p.id = p_user and p.role = 'teacher') then
      raise exception '선생님 계정에는 학번을 등록할 수 없어요.' using errcode = 'P0001';
    end if;
    perform public.student_id_check(p_value, p_user);
    update public.profiles p set student_id = p_value where p.id = p_user;
  elsif p_field = 'image' then
    update public.profiles p set profile_image_url = nullif(p_value, '') where p.id = p_user;
  elsif p_field = 'email' then
    if public.member_email_used(p_value, p_user) then
      raise exception '이미 다른 계정에서 쓰는 이메일이에요.' using errcode = 'P0001';
    end if;
    perform public.email_proof_use(p_value, 'update', p_user, p_proof);
    insert into public.member_details (user_id, email) values (p_user, p_value)
    on conflict (user_id) do update set email = excluded.email;
  end if;
end;
$$;

-- 관리자의 회원 관리. 선생님은 학생을 반장으로 정하거나 해제하는 것만 할 수 있습니다. p_action: role / studentId / muted / password(p_secret) / kick(확인만 하고, 삭제는 Edge Function이 합니다)
create or replace function public.member_manage(
  p_actor uuid, p_action text, p_target text, p_value text default null, p_secret text default null, p_now bigint default 0
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_role text;
  target public.profiles;
begin
  perform pg_advisory_xact_lock(hashtextextended('member_write', 0));
  select p.role into actor_role from public.profiles p where p.id = p_actor and p.managed;
  if actor_role is distinct from 'admin' and not (actor_role is not distinct from 'teacher' and p_action = 'role') then
    raise exception '권한이 없어요.' using errcode = 'P0001';
  end if;
  select p.* into target from public.profiles p where lower(p.username) = lower(btrim(p_target)) and p.managed;
  if target.id is null then
    raise exception '회원을 찾을 수 없어요.' using errcode = 'P0001';
  elsif target.founder then
    raise exception '최초 관리자는 이 기능으로 변경할 수 없어요.' using errcode = 'P0001';
  elsif target.id = p_actor then
    raise exception '현재 로그인한 계정에는 이 작업을 할 수 없어요.' using errcode = 'P0001';
  elsif actor_role = 'teacher' and (target.role not in ('user', 'leader') or p_value is null or p_value not in ('user', 'leader')) then
    raise exception '선생님은 학생을 반장으로 정하거나 해제하는 것만 할 수 있어요.' using errcode = 'P0001';
  end if;

  if p_action = 'role' then
    if p_value is null or p_value not in ('user', 'leader', 'manager', 'admin', 'teacher') then
      raise exception '올바르지 않은 권한이에요.' using errcode = 'P0001';
    end if;
    if p_value = 'leader' and target.student_id is null then
      raise exception '학번을 등록한 학생만 반장이 될 수 있어요.' using errcode = 'P0001';
    end if;
    update public.profiles p set role = p_value where p.id = target.id;
  elsif p_action = 'studentId' then
    if target.role = 'teacher' then
      raise exception '선생님 계정에는 학번을 등록할 수 없어요.' using errcode = 'P0001';
    end if;
    if p_value <> '' then
      perform public.student_id_check(p_value, target.id, true);
    end if;
    update public.profiles p set student_id = nullif(p_value, '') where p.id = target.id;
  elsif p_action = 'muted' then
    update public.profiles p set muted = p_value = 'true' where p.id = target.id;
  elsif p_action = 'password' then
    perform public.member_set_credential(target.username, p_secret, true);
    perform public.member_sign_out(target.id, p_now);
  elsif p_action <> 'kick' then
    raise exception '지원하지 않는 요청이에요.' using errcode = 'P0001';
  end if;
  return target.id;
end;
$$;

-- ── 이스터에그 ──

-- 게임 목록과 별 기준(p_goals)은 member 함수의 EGGS에 있어서, 게임을 추가할 때 이 파일은 고치지 않아도 됩니다.
drop function if exists public.egg_submit(uuid, text, integer);
drop function if exists public.egg_leaderboard(integer);

-- 이번 주 순위는 월요일 0시(한국 시각)에 새로 시작합니다.
create or replace function public.egg_week()
returns date
language sql
stable
set search_path = ''
as $$ select date_trunc('week', now() at time zone 'Asia/Seoul')::date $$;

-- 점수를 저장합니다. 0점은 "찾았다"는 표시입니다. p_key는 판마다 다른 값으로, 연결이 끊겨 같은 판을 다시 보냈는지 구분합니다.
-- p_stars는 이 판에서 받은 별입니다.
drop function if exists public.egg_play(uuid, text, integer);
drop function if exists public.egg_play(uuid, text, integer, text);
create or replace function public.egg_play(p_user uuid, p_egg text, p_score integer, p_key text default null, p_stars integer default 0)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  before_best integer;
  saved public.egg_scores;
begin
  select e.best into before_best from public.egg_scores e where e.user_id = p_user and e.egg_id = p_egg for update;
  insert into public.egg_scores as e (user_id, egg_id, best, week, week_best, total, week_total, last_key, stars)
  values (p_user, p_egg, p_score, public.egg_week(), p_score, p_score, p_score, p_key, p_stars)
  on conflict (user_id, egg_id) do update
  set best = greatest(e.best, excluded.best),
      total = e.total + case when e.last_key = excluded.last_key then 0 else excluded.total end,
      week_total = case when e.week is distinct from excluded.week then excluded.week_total
        when e.last_key = excluded.last_key then e.week_total else e.week_total + excluded.week_total end,
      stars = e.stars + case when e.last_key = excluded.last_key then 0 else excluded.stars end,
      last_key = coalesce(excluded.last_key, e.last_key),
      week_best = case when e.week = excluded.week then greatest(e.week_best, excluded.week_best) else excluded.week_best end,
      week = excluded.week,
      updated_at = case when excluded.best > e.best then now() else e.updated_at end
  returning * into saved;
  return jsonb_build_object(
    'best', saved.best,
    'total', saved.total,
    'wallet', saved.stars - saved.spent,
    'record', p_score > coalesce(before_best, 0),
    'weekRank', (select count(*) + 1 from public.egg_scores e
      where e.egg_id = p_egg and e.week = saved.week and e.week_best > saved.week_best)
  );
end;
$$;

-- 그 게임에서 모은 별로 아이템을 하나 삽니다. 별이 모자라거나 99개가 넘으면 ok가 false입니다.
create or replace function public.egg_buy(p_user uuid, p_egg text, p_item text, p_cost integer, p_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  wallet integer;
  item public.egg_items;
  bought boolean := false;
begin
  select e.stars - e.spent into wallet from public.egg_scores e where e.user_id = p_user and e.egg_id = p_egg for update;
  insert into public.egg_items (user_id, item_id) values (p_user, p_item) on conflict do nothing;
  select * into item from public.egg_items i where i.user_id = p_user and i.item_id = p_item for update;
  if item.last_buy = p_key then
    bought := true; -- 이미 처리한 구매
  elsif coalesce(wallet, 0) >= p_cost and item.count < 99 then
    update public.egg_scores e set spent = e.spent + p_cost where e.user_id = p_user and e.egg_id = p_egg;
    update public.egg_items i set count = i.count + 1, bought = i.bought + 1, last_buy = p_key where i.user_id = p_user and i.item_id = p_item returning * into item;
    wallet := wallet - p_cost;
    bought := true;
  end if;
  return jsonb_build_object('ok', bought, 'wallet', coalesce(wallet, 0), 'count', item.count,
    'bought', (select sum(i.bought) from public.egg_items i where i.user_id = p_user));
end;
$$;

-- 게임에서 아이템 하나를 썼습니다.
create or replace function public.egg_use(p_user uuid, p_item text, p_key text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.egg_items i set count = greatest(i.count - 1, 0), last_use = p_key
  where i.user_id = p_user and i.item_id = p_item and i.last_use is distinct from p_key
$$;

-- 이름 앞에 붙일 칭호를 바꿉니다.
create or replace function public.egg_set_titles(p_user uuid, p_titles text[])
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.egg_titles (user_id, titles) values (p_user, p_titles)
  on conflict (user_id) do update set titles = excluded.titles
$$;

-- 게임마다 최고 점수(이름), 총점(이름.total), 가진 별(이름.stars)과 가진 아이템(이름.item), 지금까지 산 수(bought), 고른 칭호(titles)
create or replace function public.egg_progress(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_object_agg(e.egg_id, e.best) || jsonb_object_agg(e.egg_id || '.total', e.total)
    || jsonb_object_agg(e.egg_id || '.stars', e.stars - e.spent), '{}'::jsonb)
    || (select coalesce(jsonb_object_agg(i.item_id || '.item', i.count), '{}'::jsonb) || jsonb_build_object('bought', coalesce(sum(i.bought), 0))
      from public.egg_items i where i.user_id = p_user)
    || jsonb_build_object('titles', coalesce((select t.titles from public.egg_titles t where t.user_id = p_user), '{}'))
  from public.egg_scores e where e.user_id = p_user
$$;

-- 순위. p_egg가 있으면 그 게임의 최고 점수(p_total이면 총점), 없고 p_exp이면 경험치로 매깁니다.
-- 경험치는 게임마다 총점을 별 3개 기준으로 나눈 값(기준만큼 얻으면 100)의 합이고, exp로 늘 함께 보내 레벨을 보여 줍니다.
-- 둘 다 아니면 예전 앱(v2.4.0까지)이 쓰던 별(게임마다 최고 점수가 넘은 기준의 수) 순위입니다.
drop function if exists public.egg_ranking(uuid, text, boolean, jsonb, integer);
drop function if exists public.egg_ranking(uuid, text, boolean, jsonb, integer, boolean);
create or replace function public.egg_ranking(p_user uuid, p_egg text, p_week boolean, p_goals jsonb, p_limit integer,
  p_total boolean default false, p_exp boolean default false)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with plays as (
    select e.user_id, e.egg_id, e.updated_at,
      case when p_week and e.week is distinct from public.egg_week() then 0
        when p_exp and p_egg is null then (case when p_week then e.week_total else e.total end) * 100 / (p_goals -> e.egg_id ->> 2)::integer
        when p_total and p_egg is not null then case when p_week then e.week_total else e.total end
        when p_week then e.week_best else e.best end as score
    from public.egg_scores e
    where p_goals ? e.egg_id and (p_egg is null or e.egg_id = p_egg)
  ), totals as (
    select t.user_id, max(t.updated_at) as at, sum(case when p_egg is not null or p_exp then t.score else (
      select count(*) from jsonb_array_elements_text(p_goals -> t.egg_id) g where t.score >= g::integer
    ) end)::bigint as best
    from plays t group by t.user_id
  ), grades as (
    select e.user_id, count(*) as stars
    from public.egg_scores e cross join lateral jsonb_array_elements_text(p_goals -> e.egg_id) g
    where e.best >= g::integer group by e.user_id
  ), experience as (
    select e.user_id, sum(e.total * 100 / (p_goals -> e.egg_id ->> 2)::integer)::bigint as exp
    from public.egg_scores e where p_goals ? e.egg_id group by e.user_id
  ), ranked as (
    select p.id, p.username, t.best, rank() over (order by t.best desc) as place, t.at, coalesce(s.stars, 0) as stars, coalesce(x.exp, 0) as exp,
      coalesce(n.titles, '{}') as titles
    from totals t join public.profiles p on p.id = t.user_id and p.managed
    left join grades s on s.user_id = t.user_id
    left join experience x on x.user_id = t.user_id
    left join public.egg_titles n on n.user_id = t.user_id
    where t.best > 0
  )
  select jsonb_build_object(
    'list', (select coalesce(jsonb_agg(jsonb_build_object('username', r.username, 'best', r.best, 'rank', r.place, 'stars', r.stars, 'exp', r.exp, 'titles', r.titles) order by r.place, r.at), '[]'::jsonb)
      from (select * from ranked order by place, at limit p_limit) r),
    'me', (select jsonb_build_object('best', r.best, 'rank', r.place, 'stars', r.stars, 'exp', r.exp, 'titles', r.titles) from ranked r where r.id = p_user)
  )
$$;

-- ── 시트에서 옮기기와 매일 백업 ──

-- 회원의 이메일·가입일·최근 접속·이스터에그 기록을 넣습니다. 여러 번 실행해도 됩니다.
create or replace function public.member_import_details(p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  imported integer;
begin
  insert into public.member_details as d
    (user_id, email, joined_at, last_login_at, notice3_at, notice5_at, tokens_after)
  select p.id, nullif(lower(btrim(i.email)), ''), coalesce(i.joined_at, now()), coalesce(i.last_login_at, now()),
         i.notice3_at, i.notice5_at, coalesce(i.tokens_after, 0)
  from jsonb_to_recordset(p_rows) as i(
    username text, email text, joined_at timestamptz, last_login_at timestamptz,
    notice3_at timestamptz, notice5_at timestamptz, tokens_after bigint)
  join public.profiles p on lower(p.username) = lower(btrim(i.username)) and p.managed
  on conflict (user_id) do update
  set email = excluded.email, joined_at = excluded.joined_at,
      last_login_at = greatest(d.last_login_at, excluded.last_login_at),
      notice3_at = excluded.notice3_at, notice5_at = excluded.notice5_at,
      tokens_after = greatest(d.tokens_after, excluded.tokens_after);
  get diagnostics imported = row_count;

  insert into public.egg_scores as e (user_id, egg_id, best, total, stars)
  select p.id, split_part(x.key, '.', 1), coalesce(max(x.value::bigint) filter (where x.key !~ '[.]'), 0)::integer,
    coalesce(max(x.value::bigint) filter (where x.key !~ '[.]stars$'), 0), coalesce(max(x.value::bigint) filter (where x.key ~ '[.]stars$'), 0)::integer
  from jsonb_to_recordset(p_rows) as i(username text, eggs jsonb)
  join public.profiles p on lower(p.username) = lower(btrim(i.username)) and p.managed
  cross join lateral jsonb_each_text(coalesce(i.eggs, '{}'::jsonb)) x
  where x.key ~ '^[a-z]{2,20}([.]stars)?$' and x.value ~ '^[0-9]{1,8}$' or x.key ~ '^[a-z]{2,20}[.]total$' and x.value ~ '^[0-9]{1,15}$'
  group by p.id, split_part(x.key, '.', 1)
  on conflict (user_id, egg_id) do update set best = greatest(e.best, excluded.best), total = greatest(e.total, excluded.total);

  insert into public.egg_items (user_id, item_id, count, bought)
  select p.id, split_part(x.key, '.', 1), least(coalesce(max(x.value::integer) filter (where x.key ~ '[.]item$'), 0), 99),
    coalesce(max(x.value::integer) filter (where x.key ~ '[.]bought$'), 0)
  from jsonb_to_recordset(p_rows) as i(username text, eggs jsonb)
  join public.profiles p on lower(p.username) = lower(btrim(i.username)) and p.managed
  cross join lateral jsonb_each_text(coalesce(i.eggs, '{}'::jsonb)) x
  where x.key ~ '^[a-z]{2,20}-[a-z]{2,20}[.](item|bought)$' and x.value ~ '^[0-9]{1,6}$'
  group by p.id, split_part(x.key, '.', 1)
  on conflict do nothing;

  insert into public.egg_titles (user_id, titles)
  select p.id, string_to_array(i.eggs ->> 'titles', ',')
  from jsonb_to_recordset(p_rows) as i(username text, eggs jsonb)
  join public.profiles p on lower(p.username) = lower(btrim(i.username)) and p.managed
  where i.eggs ->> 'titles' ~ '^[a-z]+-[a-z0-9]+(,[a-z]+-[a-z0-9]+){0,2}$'
  on conflict do nothing;
  return imported;
end;
$$;

-- 백업에 적을 회원 목록. 비밀번호 해시는 Edge Function이 암호화한 뒤에만 밖으로 나갑니다.
create or replace function public.member_export()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'username', p.username, 'studentId', coalesce(p.student_id, ''), 'role', p.role, 'muted', p.muted,
    'founder', p.founder, 'image', coalesce(p.profile_image_url, ''), 'email', coalesce(d.email, ''),
    'joinedAt', d.joined_at, 'lastLoginAt', d.last_login_at,
    'eggs', (select coalesce(jsonb_object_agg(e.egg_id, e.best) || coalesce(jsonb_object_agg(e.egg_id || '.total', e.total) filter (where e.total > e.best), '{}'::jsonb)
        || coalesce(jsonb_object_agg(e.egg_id || '.stars', e.stars - e.spent) filter (where e.stars > e.spent), '{}'::jsonb), '{}'::jsonb)
        || (select coalesce(jsonb_object_agg(i.item_id || '.item', i.count) filter (where i.count > 0), '{}'::jsonb)
            || coalesce(jsonb_object_agg(i.item_id || '.bought', i.bought) filter (where i.bought > 0), '{}'::jsonb) from public.egg_items i where i.user_id = p.id)
        || (select coalesce(jsonb_object_agg('titles', array_to_string(t.titles, ',')), '{}'::jsonb) from public.egg_titles t where t.user_id = p.id and t.titles <> '{}')
      from public.egg_scores e where e.user_id = p.id),
    'hash', c.password_hash, 'salt', c.legacy_salt
  ) order by p.role, p.student_id, p.username), '[]'::jsonb)
  from public.profiles p
  left join public.member_details d on d.user_id = p.id
  left join public.member_credentials c on c.user_id = p.id
  where p.managed
$$;

-- 백업에서 되살릴 때 비밀번호 해시를 그대로 넣습니다. 이미 비밀번호가 있는 회원은 건드리지 않습니다.
create or replace function public.member_restore_credentials(p_rows jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.member_credentials (user_id, password_hash, legacy_salt)
  select p.id, i.hash, i.salt
  from jsonb_to_recordset(p_rows) as i(username text, hash text, salt text)
  join public.profiles p on lower(p.username) = lower(btrim(i.username)) and p.managed
  where i.hash is not null
  on conflict (user_id) do nothing
$$;

-- 오래 접속하지 않은 회원. 3개월·5개월에 메일로 알리고, 5개월 안내를 받은 지 20일이 지나고 6개월이 넘으면 지웁니다.
-- 최초 관리자와 마지막 관리자는 빼고, 이메일이 없어 알릴 수 없는 회원도 지우지 않습니다.
create or replace function public.member_inactive()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'username', t.username, 'email', t.email, 'stage', t.stage)), '[]'::jsonb)
  from (
    select p.id, p.username, d.email,
      case
        when now() >= d.last_login_at + interval '6 months' and d.notice5_at < now() - interval '20 days' then 6
        when now() >= d.last_login_at + interval '5 months' and d.notice5_at is null then 5
        when now() >= d.last_login_at + interval '3 months' and d.notice3_at is null and d.notice5_at is null then 3
      end as stage
    from public.profiles p join public.member_details d on d.user_id = p.id
    where p.managed and not p.founder and d.email is not null
      and (p.role <> 'admin' or (select count(*) from public.profiles a where a.managed and a.role = 'admin') > 1)
  ) t
  where t.stage is not null
$$;

create or replace function public.member_noticed(p_items jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.member_details d
  set notice3_at = case when i.stage = 3 then now() else d.notice3_at end,
      notice5_at = case when i.stage = 5 then now() else d.notice5_at end
  from jsonb_to_recordset(p_items) as i(id uuid, stage integer)
  where d.user_id = i.id
$$;

-- ── 8. 게시판·탐활서·명단 (웹/앱이 호출) ─────────────────────────────

-- 로그인한 회원을 확인합니다. p_writing이면 작성 금지 회원을 막습니다.
create or replace function public.require_member(p_writing boolean default false)
returns public.profiles
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me public.profiles;
begin
  select p.* into me from public.profiles p where p.id = auth.uid() and p.managed;
  if me.id is null then
    raise exception 'DM_NOT_MEMBER' using errcode = 'P0001';
  end if;
  if p_writing and me.muted then
    raise exception '작성 금지 상태예요.' using errcode = 'P0001';
  end if;
  return me;
end;
$$;

-- 본인 폴더에 올린 Cloudinary 파일 주소인지 확인합니다.
create or replace function public.checked_upload(p_url text, p_name text, p_cloud text, p_folder text)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_url is null and p_name is null then
    return;
  end if;
  if p_url is null or p_name is null or char_length(p_name) > 255 or char_length(p_url) > 1000
    or p_cloud is null or p_folder is null
    or p_url !~ ('^https://res\.cloudinary\.com/' || p_cloud
      || '/(image|video|raw)/upload/(v[0-9]+/)?' || p_folder || '/[A-Za-z0-9_./%-]+$') then
    raise exception '허용되지 않은 첨부파일이에요.' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function public.post_json(p public.posts, p_me uuid, p_full boolean)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p.id, 'title', p.title, 'author', p.author, 'mine', p.author_id is not distinct from p_me,
    'createdAt', p.created_at, 'updatedAt', p.updated_at, 'likes', p.likes, 'views', p.views,
    'fileUrl', coalesce(p.file_url, ''), 'fileName', coalesce(p.file_name, '')
  ) || case when p_full then jsonb_build_object('content', p.content) else '{}'::jsonb end
$$;

create or replace function public.board_list(p_limit integer default 500)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
begin
  return coalesce((
    select jsonb_agg(public.post_json(p, me.id, false) order by p.created_at desc)
    from (
      select * from public.posts where not deleted
      order by created_at desc limit least(greatest(coalesce(p_limit, 500), 1), 500)
    ) p
  ), '[]'::jsonb);
end;
$$;

create or replace function public.board_open(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
  post public.posts;
begin
  update public.posts set views = views + 1 where id = p_id and not deleted returning * into post;
  if post.id is null then
    raise exception '게시글을 찾을 수 없어요. 삭제됐을 수 있어요.' using errcode = 'P0001';
  end if;
  return jsonb_build_object(
    'post', public.post_json(post, me.id, true),
    'comments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.id, 'author', c.author, 'content', c.content, 'createdAt', c.created_at,
        'mine', c.author_id is not distinct from me.id
      ) order by c.created_at)
      from public.post_comments c where c.post_id = post.id and not c.deleted
    ), '[]'::jsonb)
  );
end;
$$;

-- 새 글을 올리거나 본인 글을 고칩니다. 새 글의 id는 화면이 만들기 때문에 두 번 보내도 하나만 생깁니다.
create or replace function public.board_save(
  p_id uuid, p_title text, p_content text, p_file_url text default null, p_file_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member(true);
  post public.posts;
  heading text := btrim(coalesce(p_title, ''));
  body text := btrim(coalesce(p_content, ''));
  link text := nullif(btrim(coalesce(p_file_url, '')), '');
  label text := nullif(btrim(coalesce(p_file_name, '')), '');
begin
  if p_id is null or heading = '' or body = '' then
    raise exception '제목과 내용을 모두 입력해주세요.' using errcode = 'P0001';
  end if;
  if char_length(heading) > 120 or char_length(body) > 12000 then
    raise exception '제목은 120자, 내용은 12,000자까지 쓸 수 있어요.' using errcode = 'P0001';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('board:' || me.id::text, 0));
  select * into post from public.posts where id = p_id;
  if post.id is not null then
    if post.deleted or post.author_id is distinct from me.id then
      raise exception '본인이 쓴 글만 수정할 수 있어요.' using errcode = 'P0001';
    end if;
    if post.title <> heading or post.content <> body then
      perform public.usage_check(me.id, heading || body);
      update public.posts p set title = heading, content = body, updated_at = now()
      where p.id = p_id returning * into post;
    end if;
    return public.post_json(post, me.id, true);
  end if;

  if (select count(*) from public.posts p
      where p.author_id = me.id and p.created_at > now() - interval '10 minutes') >= 10 then
    raise exception '글을 너무 자주 올리고 있어요. 잠시 후 다시 시도해주세요.' using errcode = 'P0001';
  end if;
  perform public.checked_upload(link, label, me.board_cloud,
    replace(me.upload_folder, 'gwakuri-dm/', 'gwakuri-board/'));
  perform public.usage_check(me.id, concat(heading, body, link, label));
  insert into public.posts (id, author_id, author, title, content, file_url, file_name)
  values (p_id, me.id, me.username, heading, body, link, label)
  returning * into post;
  return public.post_json(post, me.id, true);
end;
$$;

create or replace function public.board_delete(p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
begin
  update public.posts p set deleted = true
  where p.id = p_id and not p.deleted and (p.author_id = me.id or me.role in ('admin', 'manager'));
  if not found then
    raise exception '이미 삭제됐거나 삭제할 권한이 없는 글이에요.' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function public.board_like(p_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
  total integer;
begin
  select p.likes into total from public.posts p where p.id = p_id and not p.deleted for update;
  if total is null then
    raise exception '게시글을 찾을 수 없어요. 삭제됐을 수 있어요.' using errcode = 'P0001';
  end if;
  insert into public.post_likes (post_id, user_id) values (p_id, me.id) on conflict do nothing;
  if found then
    update public.posts p set likes = p.likes + 1 where p.id = p_id returning p.likes into total;
  end if;
  return total;
end;
$$;

create or replace function public.comment_add(p_id uuid, p_post uuid, p_content text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member(true);
  body text := btrim(coalesce(p_content, ''));
  saved public.post_comments;
begin
  if p_id is null or body = '' or char_length(body) > 2000 then
    raise exception '댓글은 1자 이상 2,000자 이하로 입력해주세요.' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.posts p where p.id = p_post and not p.deleted) then
    raise exception '게시글을 찾을 수 없어요. 삭제됐을 수 있어요.' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('board:' || me.id::text, 0));
  if (select count(*) from public.post_comments c
      where c.author_id = me.id and c.created_at > now() - interval '5 minutes') >= 20 then
    raise exception '댓글을 너무 자주 남기고 있어요. 잠시 후 다시 시도해주세요.' using errcode = 'P0001';
  end if;
  perform public.usage_check(me.id, body);
  insert into public.post_comments (id, post_id, author_id, author, content)
  values (p_id, p_post, me.id, me.username, body)
  returning * into saved;
  return jsonb_build_object('id', saved.id, 'author', saved.author, 'content', saved.content,
    'createdAt', saved.created_at, 'mine', true);
end;
$$;

create or replace function public.comment_delete(p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
begin
  update public.post_comments c set deleted = true
  where c.id = p_id and not c.deleted and (c.author_id = me.id or me.role in ('admin', 'manager'));
  if not found then
    raise exception '이미 삭제됐거나 삭제할 권한이 없는 댓글이에요.' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function public.activity_json(a public.activities)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', a.id, 'date', coalesce(to_char(a.held_on, 'YYYY-MM-DD'), ''), 'periods', a.periods,
    'representative', a.representative, 'students', a.students, 'teacher', a.teacher,
    'location', a.location, 'notes', a.notes, 'createdBy', a.created_by, 'createdAt', a.created_at
  )
$$;

create or replace function public.activity_list()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform public.require_member();
  return coalesce((
    select jsonb_agg(public.activity_json(a) order by a.held_on desc nulls last, a.created_at desc)
    from (
      select * from public.activities where not deleted
      order by held_on desc nulls last, created_at desc limit 500
    ) a
  ), '[]'::jsonb);
end;
$$;

-- 탐활서 발급·수정. 교사만 할 수 있고, 이름은 모두 실제 회원인지 확인합니다.
create or replace function public.activity_save(p_id uuid, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
  all_periods constant text[] := array['오후 1면학', '오후 2면학', '저녁 1면학', '저녁 2면학', '저녁 3면학'];
  device_note constant text := '3면학 전자기기 필요';
  requested text[];
  day date;
  chosen text[];
  lead text;
  names text[];
  teacher_name text;
  place text := btrim(regexp_replace(coalesce(p_data ->> 'location', ''), '\s+', ' ', 'g'));
  remarks text[];
  bad text;
  existing public.activities;
  saved public.activities;
begin
  if me.role <> 'teacher' then
    raise exception '탐활서는 선생님만 발급하고 수정할 수 있어요.' using errcode = 'P0001';
  end if;
  if p_id is null or jsonb_typeof(p_data -> 'periods') is distinct from 'array'
    or jsonb_typeof(p_data -> 'students') is distinct from 'array'
    or jsonb_typeof(p_data -> 'notes') is distinct from 'array' then
    raise exception '탐활 정보를 확인해주세요.' using errcode = 'P0001';
  end if;

  begin
    if coalesce(p_data ->> 'date', '') !~ '^\d{4}-\d{2}-\d{2}$' then
      raise exception 'invalid date';
    end if;
    day := (p_data ->> 'date')::date;
  exception when others then
    raise exception '탐활 날짜를 확인해주세요.' using errcode = 'P0001';
  end;

  requested := array(select jsonb_array_elements_text(p_data -> 'periods'));
  if cardinality(requested) = 0 or not requested <@ all_periods then
    raise exception '탐활 시간을 선택해주세요.' using errcode = 'P0001';
  end if;
  chosen := array(select x from unnest(all_periods) with ordinality t(x, n) where x = any (requested) order by n);

  select p.username into lead from public.profiles p
  where lower(p.username) = lower(btrim(coalesce(p_data ->> 'representative', ''))) and p.managed and p.role <> 'teacher';
  if lead is null then
    raise exception '대표 학생을 회원 목록에서 선택해주세요.' using errcode = 'P0001';
  end if;

  if jsonb_array_length(p_data -> 'students') > 100 then
    raise exception '인원은 100명까지 선택할 수 있어요.' using errcode = 'P0001';
  end if;
  select left(x, 30) into bad
  from jsonb_array_elements_text(p_data -> 'students') x
  where not exists (
    select 1 from public.profiles p
    where lower(p.username) = lower(btrim(x)) and p.managed and p.role <> 'teacher'
  ) limit 1;
  if bad is not null then
    raise exception '학생 회원이 아닌 이름이 있어요: %', bad using errcode = 'P0001';
  end if;
  names := array[lead] || array(
    select p.username
    from jsonb_array_elements_text(p_data -> 'students') with ordinality t(x, n)
    join public.profiles p on lower(p.username) = lower(btrim(x)) and p.managed
    where p.username <> lead
    group by p.username order by min(n)
  );
  if cardinality(names) > 100 then
    raise exception '인원은 대표를 포함해 100명까지 선택할 수 있어요.' using errcode = 'P0001';
  end if;

  select p.username into teacher_name from public.profiles p
  where lower(p.username) = lower(btrim(coalesce(p_data ->> 'teacher', ''))) and p.managed and p.role = 'teacher';
  if teacher_name is null then
    raise exception '담당교사는 교사 권한이 있는 회원만 선택할 수 있어요.' using errcode = 'P0001';
  end if;
  if place = '' or char_length(place) > 120 then
    raise exception '탐활 장소를 120자 이내로 입력해주세요.' using errcode = 'P0001';
  end if;

  remarks := array(
    select x from (
      select btrim(regexp_replace(v, '\s+', ' ', 'g')) x, min(n) n
      from jsonb_array_elements_text(p_data -> 'notes') with ordinality t(v, n) group by 1
    ) u where x <> '' order by n
  );
  if cardinality(remarks) > 10 or exists (select 1 from unnest(remarks) x where char_length(x) > 60) then
    raise exception '비고는 10개까지, 하나에 60자까지 쓸 수 있어요.' using errcode = 'P0001';
  end if;
  if device_note = any (remarks) and not '저녁 3면학' = any (chosen) then
    raise exception '‘3면학 전자기기 필요’는 저녁 3면학을 선택했을 때만 쓸 수 있어요.' using errcode = 'P0001';
  end if;

  select * into existing from public.activities a where a.id = p_id;
  if existing.deleted then
    raise exception '이미 삭제된 탐활서예요.' using errcode = 'P0001';
  end if;
  perform public.usage_check(me.id, p_data::text);
  insert into public.activities as a
    (id, held_on, periods, representative, students, teacher, location, notes, created_by)
  values (p_id, day, chosen, lead, names, teacher_name, place, remarks, me.username)
  on conflict (id) do update
  set held_on = excluded.held_on, periods = excluded.periods, representative = excluded.representative,
      students = excluded.students, teacher = excluded.teacher, location = excluded.location,
      notes = excluded.notes, updated_at = now()
  returning * into saved;
  return public.activity_json(saved);
end;
$$;

create or replace function public.activity_delete(p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
begin
  if me.role not in ('teacher', 'admin') then
    raise exception '탐활서를 삭제할 권한이 없어요.' using errcode = 'P0001';
  end if;
  update public.activities a set deleted = true, updated_at = now() where a.id = p_id and not a.deleted;
  if not found then
    raise exception '이미 삭제된 탐활서예요.' using errcode = 'P0001';
  end if;
end;
$$;

-- 학교 명단. 작성 금지와 최초 관리자 여부는 관리자에게만 보냅니다.
create or replace function public.school_roster()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'username', p.username, 'studentId', coalesce(p.student_id, ''), 'role', p.role,
      'profileImageUrl', coalesce(p.profile_image_url, '')
    ) || case when me.role = 'admin'
      then jsonb_build_object('muted', p.muted, 'isFounder', p.founder) else '{}'::jsonb end
    order by coalesce(p.student_id, ''), p.username)
    from public.profiles p where p.managed
  ), '[]'::jsonb);
end;
$$;

create or replace function public.my_profile()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
begin
  return jsonb_build_object(
    'username', me.username, 'studentId', coalesce(me.student_id, ''), 'role', me.role, 'muted', me.muted,
    'profileImageUrl', coalesce(me.profile_image_url, ''),
    'email', coalesce((select d.email from public.member_details d where d.user_id = me.id), ''),
    'postCount', (select count(*) from public.posts p where p.author_id = me.id and not p.deleted),
    'commentCount', (select count(*) from public.post_comments c where c.author_id = me.id and not c.deleted)
  );
end;
$$;

-- ── 9. 시트의 게시판·탐활서 옮기기 (dm-bridge만 호출) ─────────────────
-- 이미 있는 id는 건너뛰므로, 다시 실행해도 여기서 고치거나 지운 내용이 되돌아가지 않습니다.
create or replace function public.content_import(p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  post_count integer;
  comment_count integer;
  activity_count integer;
begin
  insert into public.posts
    (id, author_id, author, title, content, file_url, file_name, likes, views, created_at, updated_at)
  select i.id, p.id, i.author, i.title, i.content, nullif(i.file_url, ''), nullif(i.file_name, ''),
         coalesce(i.likes, 0), coalesce(i.views, 0), i.created_at, i.updated_at
  from jsonb_to_recordset(coalesce(p_data -> 'posts', '[]'::jsonb)) as i(
    id uuid, author text, title text, content text, file_url text, file_name text,
    likes integer, views integer, created_at timestamptz, updated_at timestamptz)
  left join public.profiles p on lower(p.username) = lower(btrim(i.author)) and p.managed
  on conflict (id) do nothing;
  get diagnostics post_count = row_count;

  insert into public.post_comments (id, post_id, author_id, author, content, created_at)
  select i.id, i.post_id, p.id, i.author, i.content, i.created_at
  from jsonb_to_recordset(coalesce(p_data -> 'comments', '[]'::jsonb)) as i(
    id uuid, post_id uuid, author text, content text, created_at timestamptz)
  join public.posts t on t.id = i.post_id
  left join public.profiles p on lower(p.username) = lower(btrim(i.author)) and p.managed
  on conflict (id) do nothing;
  get diagnostics comment_count = row_count;

  -- 좋아요 수는 글에 이미 들어 있으므로, 누가 눌렀는지만 옮깁니다.
  insert into public.post_likes (post_id, user_id)
  select i.post_id, p.id
  from jsonb_to_recordset(coalesce(p_data -> 'likes', '[]'::jsonb)) as i(post_id uuid, username text)
  join public.posts t on t.id = i.post_id
  join public.profiles p on lower(p.username) = lower(btrim(i.username)) and p.managed
  on conflict do nothing;

  insert into public.activities
    (id, held_on, periods, representative, students, teacher, location, notes, created_by, created_at, updated_at)
  select i.id, nullif(i.date, '')::date, i.periods, i.representative, i.students, i.teacher, i.location,
         i.notes, i.created_by, i.created_at, i.created_at
  from jsonb_to_recordset(coalesce(p_data -> 'activities', '[]'::jsonb)) as i(
    id uuid, date text, periods text[], representative text, students text[], teacher text,
    location text, notes text[], created_by text, created_at timestamptz)
  on conflict (id) do nothing;
  get diagnostics activity_count = row_count;

  return jsonb_build_object('posts', post_count, 'comments', comment_count, 'activities', activity_count);
end;
$$;

-- ── 10. 알림 (앱: FCM / 브라우저: Web Push) ───────────────────────────

-- 이 기기로 알림을 받습니다. 같은 기기를 다른 회원이 켜면 그 회원의 기기로 바뀝니다.
create or replace function public.push_register(p_kind text, p_token text, p_p256dh text default null, p_auth text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.profiles := public.require_member();
begin
  -- 브라우저 알림 주소는 서버가 직접 접속하는 주소이므로, 실제 브라우저 회사의 알림 서버만 받습니다.
  if p_token is null or char_length(p_token) > 2000
    or (p_kind = 'fcm' and p_token !~ '^[A-Za-z0-9_:-]{20,}$')
    or (p_kind = 'web' and (
      p_token !~ '^https://(fcm\.googleapis\.com|[a-z0-9.-]+\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)/'
      or coalesce(p_p256dh, '') !~ '^[A-Za-z0-9_-]{87}$' or coalesce(p_auth, '') !~ '^[A-Za-z0-9_-]{22}$'))
    or coalesce(p_kind, '') not in ('fcm', 'web') then
    raise exception '이 기기에서는 알림을 켤 수 없어요.' using errcode = 'P0001';
  end if;

  insert into public.push_devices as d (user_id, kind, token, p256dh, auth)
  values (me.id, p_kind, p_token, p_p256dh, p_auth)
  on conflict (token) do update
  set user_id = excluded.user_id, kind = excluded.kind, p256dh = excluded.p256dh, auth = excluded.auth,
      updated_at = now(), last_result = case when d.user_id = excluded.user_id then d.last_result end;

  delete from public.push_devices d
  where d.user_id = me.id and d.id not in (
    select k.id from public.push_devices k where k.user_id = me.id order by k.updated_at desc limit 10
  );
end;
$$;

-- 기기 주소를 아는 화면(그 기기 자신)만 끌 수 있습니다. 앞사람이 켜 둔 알림도 이 기기에서 끌 수 있습니다.
create or replace function public.push_unregister(p_token text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.require_member();
  delete from public.push_devices d where d.token = p_token;
end;
$$;

-- 아래는 Edge Function push만 부릅니다.

create or replace function public.push_device_json(d public.push_devices)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('id', d.id, 'kind', d.kind, 'token', d.token, 'p256dh', d.p256dh, 'auth', d.auth)
$$;

-- 새 DM을 알릴 기기. 이미 읽었으면 비어 있습니다.
-- 브라우저는 탭을 닫아도 알림이 남으므로, 2주 동안 다시 로그인하지 않은 곳에는 보내지 않습니다.
create or replace function public.push_dm_targets(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'sender', s.username,
    'preview', left(coalesce(nullif(btrim(m.content), ''), '📎 ' || m.file_name), 120),
    'devices', coalesce((
      select jsonb_agg(public.push_device_json(d))
      from public.push_devices d
      where d.user_id = case when c.user_a = m.sender_id then c.user_b else c.user_a end
        and (d.kind = 'fcm' or d.updated_at > now() - interval '14 days')
        and coalesce(case when c.user_a = m.sender_id then c.read_at_b else c.read_at_a end, '-infinity') < m.created_at
    ), '[]'::jsonb)
  )
  from public.dm_messages m
  join public.dm_conversations c on c.id = m.conversation_id
  join public.profiles s on s.id = m.sender_id
  where m.id = p_id
$$;

-- 급식 알림을 받을 앱. 하루에 한 번만 기기 목록을 돌려주고, 그날 다시 부르면 비어 있습니다.
create or replace function public.push_meal_targets(p_date text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.server_settings as s (key, value) values ('meal_push_date', p_date)
  on conflict (key) do update set value = excluded.value where s.value <> excluded.value;
  if not found then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(public.push_device_json(d)) from public.push_devices d where d.kind = 'fcm'
  ), '[]'::jsonb);
end;
$$;

-- 보낸 결과를 적고, 앱을 지웠거나 알림을 끈 기기는 정리합니다.
create or replace function public.push_report(p_results jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.push_devices d
  using jsonb_to_recordset(p_results) as r(id uuid, result text)
  where d.id = r.id and r.result = 'gone';
  update public.push_devices d set last_result = left(r.result, 300)
  from jsonb_to_recordset(p_results) as r(id uuid, result text)
  where d.id = r.id;
end;
$$;

-- 값이 없을 때만 저장하고, 저장되어 있는 값을 돌려줍니다.
create or replace function public.server_setting_init(p_key text, p_value text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.server_settings (key, value) values (p_key, p_value) on conflict (key) do nothing;
  return (select s.value from public.server_settings s where s.key = p_key);
end;
$$;

insert into public.server_settings (key, value) values
  ('push_url', 'https://mjmcmadmsqdirdqhtlks.supabase.co/functions/v1/push'),
  ('push_hook_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

-- 기록 보관 함수를 부릅니다. 주소와 비밀값은 알림 함수와 같은 것을 씁니다.
create or replace function public.archive_hook()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_url text;
  hook_secret text;
begin
  select regexp_replace(s.value, '/push$', '/dm-archive') into base_url from public.server_settings s where s.key = 'push_url';
  select s.value into hook_secret from public.server_settings s where s.key = 'push_hook_secret';
  perform net.http_post(
    url := base_url,
    body := '{"type":"run"}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', hook_secret),
    timeout_milliseconds := 10000
  );
exception when others then
  raise warning 'Archive request failed: %', sqlerrm;
end;
$$;

-- pg_net: DB에서 알림 함수를 부릅니다. / pg_cron: 매일 정해진 시각에 실행합니다.
do $$
begin
  create extension if not exists pg_net with schema extensions;
exception when others then
  raise warning 'pg_net: %', sqlerrm;
end;
$$;
do $$
begin
  create extension if not exists pg_cron with schema pg_catalog;
exception when others then
  raise warning 'pg_cron: %', sqlerrm;
end;
$$;

-- 평일 아침 7시(한국 시각 월~금 = UTC 일~목 22시). 공휴일은 push 함수가 거릅니다. 급식표를 못 읽은 날을 위해 7시 10분에 한 번 더 확인합니다.
do $$
begin
  perform cron.schedule('gwakuri-dm-archive', '41 * * * *', 'select public.archive_hook()');
  perform cron.schedule('gwakuri-cleanup', '23 * * * *', 'select public.storage_cleanup()');
  perform cron.schedule('gwakuri-meal-push', '0,10 22 * * 0-4', 'select public.push_hook(''{"type":"meal"}''::jsonb)');
exception when others then
  raise warning 'pg_cron schedule: %', sqlerrm;
end;
$$;

-- ── 11. 함수 실행 권한 ───────────────────────────────────────────────

revoke all on function public.update_dm_conversation_preview() from public, anon, authenticated;
revoke all on function public.dm_is_member() from public, anon;
revoke all on function public.dm_send(uuid, text, text, text, text, uuid) from public, anon;
revoke all on function public.dm_react(uuid, text) from public, anon;
revoke all on function public.dm_reactions_json(uuid) from public, anon, authenticated;
revoke all on function public.dm_message_json(public.dm_messages) from public, anon, authenticated;
revoke all on function public.push_hook(jsonb) from public, anon, authenticated;
revoke all on function public.push_register(text, text, text, text) from public, anon;
revoke all on function public.push_unregister(text) from public, anon;
revoke all on function public.push_device_json(public.push_devices) from public, anon, authenticated;
revoke all on function public.push_dm_targets(uuid) from public, anon, authenticated;
revoke all on function public.push_meal_targets(text) from public, anon, authenticated;
revoke all on function public.push_report(jsonb) from public, anon, authenticated;
revoke all on function public.server_setting_init(text, text) from public, anon, authenticated;
revoke all on function public.dm_threads() from public, anon;
revoke all on function public.dm_history(text, timestamptz, uuid, integer) from public, anon;
revoke all on function public.dm_read(text, timestamptz) from public, anon;
revoke all on function public.dm_online(text) from public, anon;
revoke all on function public.presence_ping(uuid, boolean, boolean) from public, anon;
revoke all on function public.dm_poll(text) from public, anon;
revoke all on function public.dm_has_archive(uuid) from public, anon;
revoke all on function public.dm_quote_json(jsonb, uuid, uuid) from public, anon;
revoke all on function public.dm_watching(uuid) from public, anon, authenticated;
revoke all on function public.dm_broadcast(uuid, integer, text, jsonb) from public, anon, authenticated;
revoke all on function public.dm_quote(public.dm_messages, uuid) from public, anon, authenticated;
revoke all on function public.dm_keep_days() from public, anon, authenticated;
revoke all on function public.dm_archive_next(integer) from public, anon, authenticated;
revoke all on function public.dm_archive_done(uuid, uuid, text, integer, uuid[]) from public, anon, authenticated;
revoke all on function public.dm_archive_find(uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function public.archive_hook() from public, anon, authenticated;
revoke all on function public.storage_cleanup() from public, anon, authenticated;
revoke all on function public.member_online(uuid) from public, anon, authenticated;
revoke all on function public.usage_add(uuid, integer) from public, anon, authenticated;
revoke all on function public.usage_check(uuid, text) from public, anon, authenticated;
revoke all on function public.dm_find_member(text) from public, anon, authenticated;
revoke all on function public.member_set_credential(text, text, boolean) from public, anon, authenticated;
revoke all on function public.member_login(text, text, text, text) from public, anon, authenticated;
revoke all on function public.member_save(uuid, jsonb, boolean) from public, anon, authenticated;
revoke all on function public.member_import_credentials(jsonb) from public, anon, authenticated;
revoke all on function public.server_setting_get(text) from public, anon, authenticated;
revoke all on function public.server_setting_set(text, text) from public, anon, authenticated;
revoke all on function public.content_import(jsonb) from public, anon, authenticated;
revoke all on function public.require_member(boolean) from public, anon, authenticated;
revoke all on function public.post_json(public.posts, uuid, boolean) from public, anon, authenticated;
revoke all on function public.activity_json(public.activities) from public, anon, authenticated;
revoke all on function public.checked_upload(text, text, text, text) from public, anon, authenticated;
revoke all on function public.board_list(integer) from public, anon;
revoke all on function public.board_open(uuid) from public, anon;
revoke all on function public.board_save(uuid, text, text, text, text) from public, anon;
revoke all on function public.board_delete(uuid) from public, anon;
revoke all on function public.board_like(uuid) from public, anon;
revoke all on function public.comment_add(uuid, uuid, text) from public, anon;
revoke all on function public.comment_delete(uuid) from public, anon;
revoke all on function public.activity_list() from public, anon;
revoke all on function public.activity_save(uuid, jsonb) from public, anon;
revoke all on function public.activity_delete(uuid) from public, anon;
revoke all on function public.school_roster() from public, anon;
revoke all on function public.my_profile() from public, anon;
revoke all on function public.dm_revoke_sessions(text) from public, anon, authenticated;
revoke all on function public.dm_import(jsonb) from public, anon, authenticated;

grant execute on function public.dm_is_member() to authenticated;
grant execute on function public.dm_send(uuid, text, text, text, text, uuid) to authenticated;
grant execute on function public.dm_react(uuid, text) to authenticated;
grant execute on function public.push_register(text, text, text, text) to authenticated;
grant execute on function public.push_unregister(text) to authenticated;
grant execute on function public.push_dm_targets(uuid) to service_role;
grant execute on function public.push_meal_targets(text) to service_role;
grant execute on function public.push_report(jsonb) to service_role;
grant execute on function public.server_setting_init(text, text) to service_role;
grant execute on function public.dm_threads() to authenticated;
grant execute on function public.dm_history(text, timestamptz, uuid, integer) to authenticated;
grant execute on function public.dm_read(text, timestamptz) to authenticated;
grant execute on function public.dm_online(text) to authenticated;
grant execute on function public.presence_ping(uuid, boolean, boolean) to authenticated;
grant execute on function public.dm_poll(text) to authenticated;
grant execute on function public.dm_has_archive(uuid) to authenticated;
grant execute on function public.dm_quote_json(jsonb, uuid, uuid) to authenticated;
grant execute on function public.dm_archive_next(integer) to service_role;
grant execute on function public.dm_archive_done(uuid, uuid, text, integer, uuid[]) to service_role;
grant execute on function public.dm_archive_find(uuid, text, timestamptz) to service_role;
grant execute on function public.dm_find_member(text) to service_role;
grant execute on function public.member_save(uuid, jsonb, boolean) to service_role;
grant execute on function public.member_import_credentials(jsonb) to service_role;
grant execute on function public.server_setting_get(text) to service_role;
grant execute on function public.server_setting_set(text, text) to service_role;
grant execute on function public.content_import(jsonb) to service_role;
grant execute on function public.board_list(integer) to authenticated;
grant execute on function public.board_open(uuid) to authenticated;
grant execute on function public.board_save(uuid, text, text, text, text) to authenticated;
grant execute on function public.board_delete(uuid) to authenticated;
grant execute on function public.board_like(uuid) to authenticated;
grant execute on function public.comment_add(uuid, uuid, text) to authenticated;
grant execute on function public.comment_delete(uuid) to authenticated;
grant execute on function public.activity_list() to authenticated;
grant execute on function public.activity_save(uuid, jsonb) to authenticated;
grant execute on function public.activity_delete(uuid) to authenticated;
grant execute on function public.school_roster() to authenticated;
grant execute on function public.my_profile() to authenticated;
grant execute on function public.member_set_credential(text, text, boolean) to service_role;
grant execute on function public.member_login(text, text, text, text) to service_role;
grant execute on function public.dm_revoke_sessions(text) to service_role;
grant execute on function public.dm_import(jsonb) to service_role;

-- 회원 함수는 서버(Edge Function)만 부를 수 있습니다.
revoke all on function public.members_moved() from public, anon, authenticated;
revoke all on function public.rate_hit(text, integer, integer) from public, anon, authenticated;
revoke all on function public.member_seen(uuid) from public, anon, authenticated;
revoke all on function public.member_auth(text, bigint, text, integer, integer) from public, anon, authenticated;
revoke all on function public.member_sign_out(uuid, bigint) from public, anon, authenticated;
revoke all on function public.member_email_used(text, uuid) from public, anon, authenticated;
revoke all on function public.email_code_save(text, text, uuid, text) from public, anon, authenticated;
revoke all on function public.email_code_check(text, text, uuid, text) from public, anon, authenticated;
revoke all on function public.email_proof_use(text, text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.student_id_check(text, uuid, boolean) from public, anon, authenticated;
revoke all on function public.member_signup(uuid, jsonb, text, text, uuid) from public, anon, authenticated;
revoke all on function public.member_change_password(uuid, text, text, bigint) from public, anon, authenticated;
revoke all on function public.member_update(uuid, text, text, uuid) from public, anon, authenticated;
revoke all on function public.leader_class_changed() from public, anon, authenticated;
revoke all on function public.member_manage(uuid, text, text, text, text, bigint) from public, anon, authenticated;
revoke all on function public.egg_play(uuid, text, integer, text, integer) from public, anon, authenticated;
revoke all on function public.egg_buy(uuid, text, text, integer, text) from public, anon, authenticated;
revoke all on function public.egg_use(uuid, text, text) from public, anon, authenticated;
revoke all on function public.egg_progress(uuid) from public, anon, authenticated;
revoke all on function public.egg_ranking(uuid, text, boolean, jsonb, integer, boolean, boolean) from public, anon, authenticated;
revoke all on function public.member_import_details(jsonb) from public, anon, authenticated;
revoke all on function public.member_export() from public, anon, authenticated;
revoke all on function public.member_restore_credentials(jsonb) from public, anon, authenticated;
revoke all on function public.member_inactive() from public, anon, authenticated;
revoke all on function public.member_noticed(jsonb) from public, anon, authenticated;
grant execute on function public.members_moved() to service_role;
grant execute on function public.rate_hit(text, integer, integer) to service_role;
grant execute on function public.member_auth(text, bigint, text, integer, integer) to service_role;
grant execute on function public.member_sign_out(uuid, bigint) to service_role;
grant execute on function public.member_email_used(text, uuid) to service_role;
grant execute on function public.email_code_save(text, text, uuid, text) to service_role;
grant execute on function public.email_code_check(text, text, uuid, text) to service_role;
grant execute on function public.member_signup(uuid, jsonb, text, text, uuid) to service_role;
grant execute on function public.member_change_password(uuid, text, text, bigint) to service_role;
grant execute on function public.member_update(uuid, text, text, uuid) to service_role;
grant execute on function public.member_manage(uuid, text, text, text, text, bigint) to service_role;
grant execute on function public.egg_play(uuid, text, integer, text, integer) to service_role;
grant execute on function public.egg_buy(uuid, text, text, integer, text) to service_role;
grant execute on function public.egg_use(uuid, text, text) to service_role;
grant execute on function public.egg_set_titles(uuid, text[]) to service_role;
grant execute on function public.egg_progress(uuid) to service_role;
grant execute on function public.egg_ranking(uuid, text, boolean, jsonb, integer, boolean, boolean) to service_role;
grant execute on function public.member_import_details(jsonb) to service_role;
grant execute on function public.member_export() to service_role;
grant execute on function public.member_restore_credentials(jsonb) to service_role;
grant execute on function public.member_inactive() to service_role;
grant execute on function public.member_noticed(jsonb) to service_role;

-- API가 새 함수를 바로 인식하게 합니다.
notify pgrst, 'reload schema';

-- 실행하면 앞의 두 칸이 '준비됨', 마지막 칸이 2.7.0으로 나와야 합니다.
select
  case when to_regnamespace('net') is not null then '준비됨' else '실패: Database > Extensions에서 pg_net을 켜고 다시 실행하세요' end as "DM 알림",
  case when to_regnamespace('cron') is not null then '준비됨' else '실패: Database > Extensions에서 pg_cron을 켜고 다시 실행하세요' end as "아침 7시 급식 알림",
  '2.7.0' as "버전";
