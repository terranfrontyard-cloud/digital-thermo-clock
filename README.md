# 디지털 온습도 시계 (C언어활용 기말 프로젝트)

NodeMCU(ESP8266)로 현재 시각과 온습도를 LCD에 표시하고, 온도가 30°C 이상이면 1분마다 부저로 알리는 디지털 시계입니다.
Supabase를 백엔드로 연결해 웹 대시보드에서 실시간 모니터링과 원격 제어를 할 수 있습니다.

- **과목**: C언어활용 (08D10130_B2) · 15주차 기말 프로젝트 (디지털 시계)
- **제출자**: 202108036 박관호
- **웹 대시보드 바로 열기**: https://terranfrontyard-cloud.github.io/digital-thermo-clock/
- **기능 설명 동영상**: https://www.youtube.com/watch?v=-EBu9a1wpiw

| 제출물 | 위치 |
|---|---|
| 디지털 시계 보고서 (MS Word) | [`report/디지털시계_보고서.docx`](report/) |
| ESP8266 제어 소스 (SSID/Password: `403CLASS`) | [`firmware/digital_clock/digital_clock.ino`](firmware/digital_clock/digital_clock.ino) |
| 제어 대시보드 웹사이트 (사용 설명서 포함) | **https://terranfrontyard-cloud.github.io/digital-thermo-clock/** · 소스 [`dashboard/`](dashboard/) |
| Supabase 데이터베이스 설정 | [`supabase/schema.sql`](supabase/schema.sql) |
| 기능 설명 동영상 (YouTube) | **https://www.youtube.com/watch?v=-EBu9a1wpiw** |

## 주요 기능

- **디지털 시계**: NTP로 한국 시간을 맞춰 LCD 첫 줄에 `월/일 시:분:초` 표시 (NTP 실패 시 Supabase 서버 시간 사용)
- **온습도 표시**: DHT11을 2초마다 읽어 LCD 둘째 줄에 표시
- **온도 경보**: 30°C 이상이 되면 바로 한 번, 이후 **1분마다 한 번** 부저가 울림 (기준 온도·간격은 웹에서 변경)
- **웹 대시보드**: Supabase 서버 시간 기준 디지털 시계, 실시간 온습도, 경보 상태, 1·6·24시간 기록 그래프, 이벤트 기록
- **원격 제어**: 경보 켜기/끄기, 기준 온도, 반복 간격, LCD 메시지, 부저 테스트, 재부팅

## 부품과 배선

| 부품 | 부품 핀 | NodeMCU 핀 |
|---|---|---|
| LCD1602 + I2C 백팩 (PCF8574T, 0x27) | GND / VCC / SDA / SCL | G / VIN / D2 / D1 |
| DHT11 모듈 | VCC / DATA / GND | 3V / D4 / G |
| 능동형 부저 | + (긴 다리) / - | D0 / G |

## 시스템 구조

```
 ┌────────────┐  5초마다 device_sync()   ┌──────────────┐   Realtime / REST   ┌──────────────┐
 │  NodeMCU   │ ───────────────────────▶ │   Supabase   │ ◀─────────────────▶ │ 웹 대시보드  │
 │ LCD·DHT11  │ ◀─────────────────────── │  PostgreSQL  │                     │ (GitHub      │
 │ 부저       │   설정 + 원격 명령       │  + 함수      │                     │  Pages)      │
 └────────────┘                          └──────────────┘                     └──────────────┘
```

- `device_settings` 경보 설정 · `device_status` 최신 상태 · `readings` 30초 간격 기록
- `commands` 원격 명령 · `events` 부팅/경보/명령 기록
- `server_time()` 서버 시각 · `device_sync()` 장치 동기화 (상태 저장 + 설정/명령 반환을 요청 한 번으로)

## 설치 방법

> 이 저장소의 코드에는 Supabase 프로젝트 주소와 publishable 키가 이미 들어 있습니다.
> 아래 1번과 각 단계의 "키 넣기"는 새 Supabase 프로젝트로 옮길 때만 필요합니다.

### 1. Supabase
1. [supabase.com](https://supabase.com)에서 새 프로젝트를 만듭니다.
2. **SQL Editor**에 [`supabase/schema.sql`](supabase/schema.sql) 전체를 붙여 넣고 **Run**을 누릅니다.
3. **Project Settings → API**에서 `Project URL`과 `anon`(또는 `publishable`) 키를 복사합니다.

### 2. NodeMCU
1. Arduino IDE에 esp8266 보드 패키지와 라이브러리를 설치합니다.
   - DHT sensor library (Adafruit) + Adafruit Unified Sensor
   - LiquidCrystal I2C (Frank de Brabander)
2. `digital_clock.ino` 맨 위 설정에 `SUPABASE_URL`, `SUPABASE_KEY`를 넣습니다. (Wi-Fi는 `403CLASS` / `403CLASS`)
3. 보드 **NodeMCU 1.0 (ESP-12E Module)**을 고르고 업로드합니다.
4. 시리얼 모니터(115200)에서 `[Supabase] 연결됨`이 나오면 성공입니다.

> Supabase를 설정하지 않아도 시계·온습도·30°C 경보는 단독으로 동작합니다.

### 3. 웹 대시보드
1. [`dashboard/config.js`](dashboard/config.js)에 같은 `SUPABASE_URL`, `SUPABASE_KEY`를 넣습니다.
2. `dashboard/` 폴더가 바뀌어 `main`에 올라가면 `.github/workflows/pages.yml`이 GitHub Pages로 자동 배포합니다.
3. Supabase 값을 넣지 않으면 가상 데이터로 동작하는 **데모 모드**로 열립니다. 주소 끝에 `?demo`를 붙여도 데모 모드가 됩니다.

## 사용 방법

웹 대시보드 맨 아래 **사용 설명서**에 기능, 경보 동작 방식, 설정 방법, 표시 의미, 문제 해결이 정리되어 있습니다.

- 경보 시험: 경보 기준 온도를 현재 실내 온도보다 낮게(예: 20°C) 저장하면 5초 안에 부저가 울리고, 이후 1분마다 울립니다.
- LCD는 한글을 표시할 수 없으므로 LCD 메시지는 영문·숫자만 16자까지 쓸 수 있습니다.

## 보안 참고

수업 과제용으로 anon 키만으로 읽기와 제어가 가능하도록 설정했습니다(`schema.sql`의 RLS 정책).
anon 키는 웹 페이지에 공개되는 키이므로, 실제 서비스라면 Supabase Auth 로그인을 붙여 제어 권한을 제한해야 합니다.
**service_role 키는 절대 코드나 웹에 넣지 마세요.**

## 폴더 구조

```
digital-thermo-clock/
├── firmware/digital_clock/digital_clock.ino   NodeMCU 소스
├── dashboard/                                 웹 대시보드 (HTML/CSS/JS)
│   ├── index.html
│   ├── app.js
│   ├── style.css
│   └── config.js                              Supabase 주소/키
├── supabase/schema.sql                        DB 테이블·함수·권한
├── report/디지털시계_보고서.docx               보고서
└── .github/workflows/pages.yml                웹 대시보드 자동 배포
```
