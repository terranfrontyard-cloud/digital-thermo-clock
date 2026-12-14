-- =====================================================================
--  디지털 온습도 시계 - Supabase 스키마
--  Supabase 대시보드 > SQL Editor 에 전체를 붙여 넣고 RUN 하면 됩니다.
--  여러 번 실행해도 안전하도록 작성했습니다.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 테이블
-- ---------------------------------------------------------------------

-- 장치 설정 (웹 대시보드에서 바꾸고, NodeMCU가 읽어 감)
create table if not exists public.device_settings (
  device_id          text primary key,
  alarm_enabled      boolean     not null default true,
  alarm_temp         real        not null default 30.0
                     check (alarm_temp between 0 and 50),
  alarm_interval_sec integer     not null default 60
                     check (alarm_interval_sec between 10 and 3600),
  lcd_message        text        not null default ''
                     check (char_length(lcd_message) <= 16),
  updated_at         timestamptz not null default now()
);

-- 장치의 최신 상태 (NodeMCU가 5초마다 갱신)
create table if not exists public.device_status (
  device_id    text primary key,
  temperature  real,
  humidity     real,
  alarm_active boolean     not null default false,
  ip           text,
  rssi         integer,
  uptime_sec   bigint,
  updated_at   timestamptz not null default now()
);

-- 온습도 기록 (30초에 한 번 저장)
create table if not exists public.readings (
  id          bigint generated always as identity primary key,
  device_id   text        not null,
  temperature real        not null,
  humidity    real        not null,
  created_at  timestamptz not null default now()
);
create index if not exists readings_device_time_idx
  on public.readings (device_id, created_at desc);

-- 원격 명령 (웹 → NodeMCU)
create table if not exists public.commands (
  id          bigint generated always as identity primary key,
  device_id   text        not null,
  command     text        not null check (command in ('beep', 'reboot')),
  payload     integer     not null default 0,
  status      text        not null default 'pending'
              check (status in ('pending', 'done')),
  created_at  timestamptz not null default now(),
  executed_at timestamptz
);
create index if not exists commands_pending_idx
  on public.commands (device_id, status, created_at);

-- 이벤트 기록 (부팅, 경보, 명령 실행)
create table if not exists public.events (
  id          bigint generated always as identity primary key,
  device_id   text        not null,
  type        text        not null,      -- boot | alarm | command
  message     text        not null default '',
  temperature real,
  created_at  timestamptz not null default now()
);
create index if not exists events_device_time_idx
  on public.events (device_id, created_at desc);

-- 기본 장치 한 대 등록
insert into public.device_settings (device_id)
values ('clock-01')
on conflict (device_id) do nothing;

-- ---------------------------------------------------------------------
-- 2. 함수
-- ---------------------------------------------------------------------

-- 서버 시간 (웹 대시보드의 디지털 시계를 서버 시각에 맞출 때 사용)
create or replace function public.server_time()
returns double precision
language sql
stable
as $$
  select (extract(epoch from now()) * 1000)::double precision;   -- 밀리초
$$;

-- NodeMCU 동기화 (요청 한 번으로 상태 저장 + 설정/명령 받기)
--
-- 반환값은 NodeMCU에서 JSON 라이브러리 없이 읽을 수 있도록
-- 'key=value;key=value' 형식의 문자열입니다.
--   t=서버시각(유닉스 초);en=경보사용(0/1);th=경보온도;iv=경보간격(초);
--   msg=LCD메시지;cmd=beep:300,reboot:0
create or replace function public.device_sync(
  p_device_id   text,
  p_temperature real    default null,
  p_humidity    real    default null,
  p_alarm_count integer default 0,
  p_boot        boolean default false,
  p_ip          text    default null,
  p_rssi        integer default null,
  p_uptime_sec  bigint  default null
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  s            public.device_settings;
  last_reading timestamptz;
  cmd_list     text;
  is_alarm     boolean;
begin
  -- 처음 보는 장치면 기본 설정 만들기
  insert into public.device_settings (device_id)
  values (p_device_id)
  on conflict (device_id) do nothing;

  select * into s from public.device_settings where device_id = p_device_id;

  is_alarm := s.alarm_enabled
              and p_temperature is not null
              and p_temperature >= s.alarm_temp;

  -- 최신 상태 갱신
  insert into public.device_status as d
    (device_id, temperature, humidity, alarm_active, ip, rssi, uptime_sec, updated_at)
  values
    (p_device_id, p_temperature, p_humidity, is_alarm, p_ip, p_rssi, p_uptime_sec, now())
  on conflict (device_id) do update set
    temperature  = excluded.temperature,
    humidity     = excluded.humidity,
    alarm_active = excluded.alarm_active,
    ip           = excluded.ip,
    rssi         = excluded.rssi,
    uptime_sec   = excluded.uptime_sec,
    updated_at   = excluded.updated_at;

  -- 30초에 한 번만 기록 테이블에 저장
  if p_temperature is not null and p_humidity is not null then
    select max(created_at) into last_reading
    from public.readings
    where device_id = p_device_id;

    if last_reading is null or now() - last_reading >= interval '30 seconds' then
      insert into public.readings (device_id, temperature, humidity)
      values (p_device_id, p_temperature, p_humidity);
    end if;
  end if;

  -- 이벤트 기록
  if p_boot then
    insert into public.events (device_id, type, message, temperature)
    values (p_device_id, 'boot', '장치가 켜졌습니다', p_temperature);
  end if;

  if coalesce(p_alarm_count, 0) > 0 then
    insert into public.events (device_id, type, message, temperature)
    values (p_device_id, 'alarm',
            format('온도 %s°C, 경보 기준 %s°C 이상 - 부저 %s회',
                   round(p_temperature::numeric, 1),
                   round(s.alarm_temp::numeric, 1),
                   p_alarm_count),
            p_temperature);
  end if;

  -- 대기 중인 명령을 가져오면서 '완료'로 표시
  with picked as (
    update public.commands
       set status = 'done', executed_at = now()
     where device_id = p_device_id
       and status = 'pending'
       and created_at > now() - interval '5 minutes'   -- 오래된 명령은 무시
    returning command, payload, created_at
  ),
  logged as (
    insert into public.events (device_id, type, message, temperature)
    select p_device_id, 'command',
           case command
             when 'beep'   then format('원격 부저 테스트 (%s ms)', payload)
             when 'reboot' then '원격 재부팅'
           end,
           p_temperature
    from picked
  )
  select string_agg(command || ':' || payload, ',' order by created_at)
    into cmd_list
  from picked;

  -- 5분 넘게 실행되지 않은 명령은 정리
  update public.commands
     set status = 'done', executed_at = now()
   where device_id = p_device_id
     and status = 'pending'
     and created_at <= now() - interval '5 minutes';

  return format('t=%s;en=%s;th=%s;iv=%s;msg=%s;cmd=%s',
                floor(extract(epoch from now()))::bigint,
                case when s.alarm_enabled then 1 else 0 end,
                round(s.alarm_temp::numeric, 1),
                s.alarm_interval_sec,
                regexp_replace(s.lcd_message, '[^ -~]|[;=]', '', 'g'),  -- LCD에 찍을 수 있는 영문/숫자만
                coalesce(cmd_list, ''));
end;
$$;

-- ---------------------------------------------------------------------
-- 3. 권한 (RLS)
--    수업 과제용이라 anon 키로 읽기와 제어를 허용합니다.
--    실제 서비스라면 로그인(auth)을 붙여 제어 권한을 제한해야 합니다.
-- ---------------------------------------------------------------------
alter table public.device_settings enable row level security;
alter table public.device_status   enable row level security;
alter table public.readings        enable row level security;
alter table public.commands        enable row level security;
alter table public.events          enable row level security;

drop policy if exists "read settings"   on public.device_settings;
drop policy if exists "update settings" on public.device_settings;
drop policy if exists "read status"     on public.device_status;
drop policy if exists "read readings"   on public.readings;
drop policy if exists "read commands"   on public.commands;
drop policy if exists "insert commands" on public.commands;
drop policy if exists "read events"     on public.events;

create policy "read settings"   on public.device_settings for select to anon, authenticated using (true);
create policy "update settings" on public.device_settings for update to anon, authenticated using (true) with check (true);
create policy "read status"     on public.device_status   for select to anon, authenticated using (true);
create policy "read readings"   on public.readings        for select to anon, authenticated using (true);
create policy "read commands"   on public.commands        for select to anon, authenticated using (true);
create policy "insert commands" on public.commands        for insert to anon, authenticated
  with check (status = 'pending');
create policy "read events"     on public.events          for select to anon, authenticated using (true);

grant select, update on public.device_settings to anon, authenticated;
grant select         on public.device_status   to anon, authenticated;
grant select         on public.readings        to anon, authenticated;
grant select, insert on public.commands        to anon, authenticated;
grant select         on public.events          to anon, authenticated;

grant execute on function public.server_time() to anon, authenticated;
grant execute on function public.device_sync(text, real, real, integer, boolean, text, integer, bigint)
  to anon, authenticated;

-- ---------------------------------------------------------------------
-- 4. 실시간(Realtime) - 웹 화면이 새로고침 없이 바로 바뀌도록
-- ---------------------------------------------------------------------
do $$
begin
  begin
    alter publication supabase_realtime add table public.device_status;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.events;
  exception when duplicate_object then null;
  end;
end $$;

-- ---------------------------------------------------------------------
-- 5. (선택) 오래된 기록 정리 - 7일 지난 기록 삭제
--    SQL Editor에서 필요할 때 직접 실행하세요.
-- ---------------------------------------------------------------------
-- delete from public.readings where created_at < now() - interval '7 days';
-- delete from public.events   where created_at < now() - interval '7 days';
