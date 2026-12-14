/*
  =====================================================================
   디지털 온습도 시계 - NodeMCU (ESP8266) 제어 소스
  =====================================================================
   기능
    - LCD 1602 첫 줄: 날짜와 시간 (NTP, 실패 시 Supabase 서버 시간)
    - LCD 1602 둘째 줄: DHT11 온도/습도 (웹에서 보낸 메시지와 번갈아 표시)
    - 온도가 경보 기준(기본 30°C) 이상이면 경보 간격(기본 60초)마다 부저
    - 5초마다 Supabase에 상태를 올리고, 웹 대시보드의 설정/명령을 받아 옴

   배선
    LCD 백팩(PCF8574T, 0x27) : GND-G, VCC-VIN, SDA-D2, SCL-D1
    DHT11 모듈               : GND-G, DATA-D4, VCC-3V
    능동형 부저              : +(긴 다리)-D0, -(짧은 다리)-G

   필요한 라이브러리 (라이브러리 매니저에서 설치)
    - DHT sensor library (Adafruit) + Adafruit Unified Sensor
    - LiquidCrystal I2C (Frank de Brabander)
   보드: NodeMCU 1.0 (ESP-12E Module), esp8266 코어 3.x
  =====================================================================
*/

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecureBearSSL.h>
#include <time.h>
#include <sys/time.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <DHT.h>

// ======================= 설정 =======================
const char* WIFI_SSID = "403CLASS";
const char* WIFI_PASS = "403CLASS";

// Supabase 프로젝트 > Project Settings > API 에서 복사
const char* SUPABASE_URL = "https://tbcspglkeucnpprwktiq.supabase.co";
const char* SUPABASE_KEY = "sb_publishable_GaUlcqr2sB99gLN4rVqstg_vddPoP26";
const char* DEVICE_ID    = "clock-01";   // 웹 대시보드 config.js 와 같아야 함

#define WIFI_TX_POWER    10.0   // dBm. 재부팅이 반복되면 낮추고, 연결이 약하면 올리기
#define SYNC_INTERVAL_MS 5000   // Supabase 동기화 간격
#define BUZZER_ACTIVE    true   // 능동형 부저 true, 수동형 false
// ===================================================

// 핀
#define DHTPIN   D4
#define DHTTYPE  DHT11
#define BUZZER   D0
#define I2C_SDA  D2
#define I2C_SCL  D1
#define LCD_ADDR 0x27

DHT dht(DHTPIN, DHTTYPE);
LiquidCrystal_I2C lcd(LCD_ADDR, 16, 2);
BearSSL::WiFiClientSecure tls;
HTTPClient http;

// 경보 설정 (웹에서 바뀜. Supabase에 연결되지 않아도 이 기본값으로 동작)
bool          alarmEnabled    = true;
float         alarmTemp       = 30.0;
unsigned long alarmIntervalMs = 60000;
String        lcdMessage      = "";

// 상태
bool  lcdOk = false, timeOk = false, cloudOk = false, bootReported = false;
float lastT = NAN, lastH = NAN;
int   dhtFails = 0;
int   alarmCount = 0;          // 지난 동기화 이후 울린 경보 횟수
bool  rebootPending = false;
unsigned long tClock = 0, tDht = 0, tAlarm = 0, tWifi = 0, tSync = 0, tStatus = 0, tLcd = 0;
wl_status_t lastWifi = WL_IDLE_STATUS;

// ---------------------------------------------------------------------
// 도우미
// ---------------------------------------------------------------------
void beep(int ms) {
  ms = constrain(ms, 20, 3000);
  if (BUZZER_ACTIVE) {
    digitalWrite(BUZZER, HIGH); delay(ms); digitalWrite(BUZZER, LOW);
  } else {
    tone(BUZZER, 2000, ms); delay(ms);
  }
}

bool timeValid() { return time(nullptr) > 1700000000; }

bool supabaseConfigured() {
  return strstr(SUPABASE_URL, "YOUR-PROJECT") == nullptr &&
         strstr(SUPABASE_KEY, "YOUR-") == nullptr;
}

bool alarmActive() {
  return alarmEnabled && !isnan(lastT) && lastT >= alarmTemp;
}

const char* wifiText(wl_status_t s) {
  switch (s) {
    case WL_CONNECTED:       return "연결됨";
    case WL_NO_SSID_AVAIL:   return "공유기 못 찾음 (이름, 2.4GHz 확인)";
    case WL_WRONG_PASSWORD:  return "비밀번호 틀림";
    case WL_CONNECT_FAILED:  return "연결 실패";
    case WL_CONNECTION_LOST: return "연결 끊김";
    case WL_DISCONNECTED:    return "끊김 / 연결 시도 중";
    case WL_IDLE_STATUS:     return "대기";
    default:                 return "알 수 없음";
  }
}

// LCD 한 줄 쓰기 (16칸을 채워서 이전 글자를 지움)
void lcdLine(int row, const char* s) {
  if (!lcdOk) return;
  char buf[17];
  snprintf(buf, sizeof(buf), "%-16s", s);
  lcd.setCursor(0, row);
  lcd.print(buf);
}

bool startLcd() {
  Wire.begin(I2C_SDA, I2C_SCL);
  Wire.beginTransmission(LCD_ADDR);
  byte r = Wire.endTransmission();
  if (r != 0) {
    Serial.printf("[LCD] 0x27 응답 없음 (코드 %d) -> D2-SDA, D1-SCL 확인\n", r);
    return false;
  }
  lcd.init();
  lcd.backlight();
  lcd.clear();
  Serial.println("[LCD] 0x27 연결 OK");
  return true;
}

// 'key=value;key=value' 문자열에서 값 꺼내기
String field(const String& s, const char* key) {
  String k = String(key) + "=";
  int from = 0;
  while (true) {
    int idx = s.indexOf(k, from);
    if (idx < 0) return "";
    if (idx == 0 || s[idx - 1] == ';') {
      int end = s.indexOf(';', idx);
      return s.substring(idx + k.length(), end < 0 ? s.length() : end);
    }
    from = idx + 1;
  }
}

// 원격 명령 실행 ("beep:300,reboot:0")
void runCommands(const String& list) {
  int start = 0;
  while (start < (int)list.length()) {
    int comma = list.indexOf(',', start);
    String item = list.substring(start, comma < 0 ? list.length() : comma);
    start = comma < 0 ? list.length() : comma + 1;

    int colon = item.indexOf(':');
    String name = colon < 0 ? item : item.substring(0, colon);
    int value = colon < 0 ? 0 : item.substring(colon + 1).toInt();

    if (name == "beep") {
      Serial.printf("[명령] 부저 테스트 %d ms\n", value);
      beep(value > 0 ? value : 300);
    } else if (name == "reboot") {
      Serial.println("[명령] 재부팅");
      rebootPending = true;
    }
  }
}

// ---------------------------------------------------------------------
// Supabase 동기화: 상태 올리기 + 설정/명령 받기 (요청 1번)
// ---------------------------------------------------------------------
bool syncSupabase() {
  if (!supabaseConfigured() || WiFi.status() != WL_CONNECTED) return false;

  char tBuf[12], hBuf[12];
  if (isnan(lastT)) strcpy(tBuf, "null"); else dtostrf(lastT, 0, 1, tBuf);
  if (isnan(lastH)) strcpy(hBuf, "null"); else dtostrf(lastH, 0, 0, hBuf);

  char body[320];
  snprintf(body, sizeof(body),
           "{\"p_device_id\":\"%s\",\"p_temperature\":%s,\"p_humidity\":%s,"
           "\"p_alarm_count\":%d,\"p_boot\":%s,\"p_ip\":\"%s\",\"p_rssi\":%d,"
           "\"p_uptime_sec\":%lu}",
           DEVICE_ID, tBuf, hBuf, alarmCount, bootReported ? "false" : "true",
           WiFi.localIP().toString().c_str(), WiFi.RSSI(), millis() / 1000);

  String url = String(SUPABASE_URL) + "/rest/v1/rpc/device_sync";
  if (!http.begin(tls, url)) {
    Serial.println("[Supabase] 주소가 잘못됨 (SUPABASE_URL 확인)");
    return false;
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("apikey", SUPABASE_KEY);
  // 예전 anon 키(JWT, eyJ...)만 Authorization 헤더에 넣는다. 새 publishable 키는 apikey만 사용.
  if (strncmp(SUPABASE_KEY, "eyJ", 3) == 0)
    http.addHeader("Authorization", String("Bearer ") + SUPABASE_KEY);

  int code = http.POST((uint8_t*)body, strlen(body));
  String resp = code > 0 ? http.getString() : http.errorToString(code);
  http.end();

  if (code != 200) {
    Serial.printf("[Supabase] 동기화 실패 (%d): %s\n", code, resp.c_str());
    return false;
  }

  // 응답은 JSON 문자열 "t=...;en=..." 이므로 따옴표를 벗긴다
  resp.trim();
  if (resp.startsWith("\"")) resp = resp.substring(1, resp.length() - 1);

  bootReported = true;
  alarmCount = 0;

  String v;
  v = field(resp, "en");  if (v.length()) alarmEnabled = (v == "1");
  v = field(resp, "th");  if (v.length()) alarmTemp = v.toFloat();
  v = field(resp, "iv");  if (v.length()) alarmIntervalMs = (unsigned long)v.toInt() * 1000UL;
  lcdMessage = field(resp, "msg");

  // NTP가 아직 안 됐으면 Supabase 서버 시간으로 시계를 맞춘다
  v = field(resp, "t");
  if (!timeValid() && v.length()) {
    timeval tv = { (time_t)v.toInt(), 0 };
    settimeofday(&tv, nullptr);
    Serial.println("[시간] Supabase 서버 시간으로 맞춤");
  }

  runCommands(field(resp, "cmd"));
  return true;
}

// ---------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------
void setup() {
  pinMode(BUZZER, OUTPUT);
  digitalWrite(BUZZER, LOW);

  Serial.begin(115200);
  delay(300);
  Serial.println();
  Serial.println("=== 디지털 온습도 시계 시작 ===");
  Serial.printf("[리셋 원인] %s\n", ESP.getResetReason().c_str());

  lcdOk = startLcd();
  lcdLine(0, "Digital Clock");
  lcdLine(1, "Starting...");

  dht.begin();

  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setOutputPower(WIFI_TX_POWER);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.printf("[WiFi] '%s'에 연결 시도\n", WIFI_SSID);

  // 한국 시간 (UTC+9)
  configTime(9 * 3600, 0, "pool.ntp.org", "time.google.com", "time.windows.com");

  // HTTPS: 인증서 검증 생략 (수업 과제용), 연결 재사용으로 속도 향상
  tls.setInsecure();
  http.setReuse(true);
  http.setTimeout(5000);

  if (!supabaseConfigured())
    Serial.println("[Supabase] URL/KEY 미설정 -> 시계와 경보만 단독으로 동작");

  beep(100);
}

// ---------------------------------------------------------------------
// loop
// ---------------------------------------------------------------------
void loop() {
  unsigned long now = millis();
  wl_status_t ws = WiFi.status();

  // Wi-Fi 상태가 바뀌면 출력
  if (ws != lastWifi) {
    lastWifi = ws;
    Serial.printf("[WiFi] %s\n", wifiText(ws));
    if (ws == WL_CONNECTED)
      Serial.printf("[WiFi] IP %s\n", WiFi.localIP().toString().c_str());
  }

  // 1초마다: 시계 (LCD 첫 줄)
  if (now - tClock >= 1000) {
    tClock = now;
    char line[17];
    if (timeValid()) {
      if (!timeOk) { timeOk = true; Serial.println("[시간] 동기화 완료"); }
      time_t t = time(nullptr);
      struct tm* tm = localtime(&t);
      snprintf(line, sizeof(line), "%02d/%02d %02d:%02d:%02d",
               tm->tm_mon + 1, tm->tm_mday, tm->tm_hour, tm->tm_min, tm->tm_sec);
    } else if (ws == WL_CONNECTED) {
      strcpy(line, "Time sync...");
    } else {
      strcpy(line, "WiFi waiting...");
    }
    lcdLine(0, line);

    // 둘째 줄: 온습도, 웹 메시지가 있으면 4초마다 번갈아 표시
    if (lcdMessage.length() > 0 && (now / 4000) % 2 == 1) {
      lcdLine(1, lcdMessage.c_str());
    } else if (isnan(lastT)) {
      lcdLine(1, "DHT read fail");
    } else {
      snprintf(line, sizeof(line), "%4.1f%cC %3.0f%%%s",
               lastT, (char)223, lastH, alarmActive() ? " ALM" : "");
      lcdLine(1, line);
    }
  }

  // 2초마다: 온습도 읽기 (3번 연속 실패해야 '실패'로 표시)
  if (now - tDht >= 2000) {
    tDht = now;
    float h = dht.readHumidity();
    float t = dht.readTemperature();
    if (isnan(h) || isnan(t)) {
      if (++dhtFails >= 3) { lastT = NAN; lastH = NAN; }
    } else {
      dhtFails = 0;
      lastT = t;
      lastH = h;
    }
  }

  // 온도 경보: 기준 이상이면 바로 한 번, 이후 경보 간격마다 한 번
  if (alarmActive()) {
    if (tAlarm == 0 || now - tAlarm >= alarmIntervalMs) {
      tAlarm = now == 0 ? 1 : now;
      Serial.printf("[경보] %.1f°C >= %.1f°C, 부저 울림\n", lastT, alarmTemp);
      beep(500);
      alarmCount++;
    }
  } else {
    tAlarm = 0;   // 기준 아래로 내려가면 초기화 -> 다시 넘으면 바로 울림
  }

  // 5초마다: Supabase 동기화
  if (now - tSync >= SYNC_INTERVAL_MS) {
    tSync = now;
    bool ok = syncSupabase();
    if (ok != cloudOk) {
      cloudOk = ok;
      Serial.println(ok ? "[Supabase] 연결됨" : "[Supabase] 연결 안 됨");
    }
    if (rebootPending) {
      lcdLine(0, "Rebooting...");
      delay(500);
      ESP.restart();
    }
  }

  // LCD를 못 찾았으면 5초마다 다시 시도
  if (!lcdOk && now - tLcd >= 5000) {
    tLcd = now;
    lcdOk = startLcd();
  }

  // 30초마다 Wi-Fi 재시도
  if (ws != WL_CONNECTED && now - tWifi >= 30000) {
    tWifi = now;
    Serial.println("[WiFi] 다시 연결 시도");
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASS);
  }

  // 10초마다 상태 요약
  if (now - tStatus >= 10000) {
    tStatus = now;
    char dhtTxt[24];
    if (isnan(lastT)) strcpy(dhtTxt, "실패");
    else snprintf(dhtTxt, sizeof(dhtTxt), "%.1fC %.0f%%", lastT, lastH);
    Serial.printf("[상태] WiFi:%s | LCD:%s | 시간:%s | DHT:%s | 경보:%s(%.1fC/%lus) | Supabase:%s\n",
                  ws == WL_CONNECTED ? "OK" : "X",
                  lcdOk ? "OK" : "X",
                  timeOk ? "OK" : "대기",
                  dhtTxt,
                  alarmEnabled ? "켜짐" : "꺼짐", alarmTemp, alarmIntervalMs / 1000,
                  !supabaseConfigured() ? "미설정" : (cloudOk ? "OK" : "X"));
  }
}
