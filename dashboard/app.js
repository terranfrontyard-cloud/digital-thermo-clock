// =====================================================================
//  디지털 온습도 시계 - 제어 대시보드
//  백엔드: Supabase (테이블 + RPC + Realtime)
// =====================================================================
(() => {
  "use strict";

  const cfg = window.APP_CONFIG || {};
  const DEVICE = cfg.DEVICE_ID || "clock-01";
  const params = new URLSearchParams(location.search);
  const configured =
    typeof cfg.SUPABASE_URL === "string" && cfg.SUPABASE_URL.startsWith("https://") &&
    !cfg.SUPABASE_URL.includes("YOUR-") &&
    typeof cfg.SUPABASE_KEY === "string" && cfg.SUPABASE_KEY.length > 20 &&
    !cfg.SUPABASE_KEY.includes("YOUR-");
  const libLoaded = !!(window.supabase && window.supabase.createClient);
  const DEMO = params.has("demo") || !configured || !libLoaded;
  const ONLINE_MS = 20000; // 이 시간 안에 데이터가 오면 온라인

  // ---------------- 공통 도우미 ----------------
  const $ = (id) => document.getElementById(id);
  const TZ = "Asia/Seoul";
  const fmtParts = new Intl.DateTimeFormat("ko-KR", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  function parts(ms) {
    const o = {};
    for (const p of fmtParts.formatToParts(new Date(ms))) o[p.type] = p.value;
    return o;
  }
  function fmtTime(ms, withSec = true) {
    const p = parts(ms);
    return withSec ? `${p.hour}:${p.minute}:${p.second}` : `${p.hour}:${p.minute}`;
  }
  function fmtDateTime(ms) {
    const p = parts(ms);
    return `${p.month}/${p.day} ${p.hour}:${p.minute}:${p.second}`;
  }
  function ago(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return `${s}초 전`;
    if (s < 3600) return `${Math.floor(s / 60)}분 전`;
    if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
    return `${Math.floor(s / 86400)}일 전`;
  }
  function uptimeText(sec) {
    if (sec == null) return "-";
    const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
    return d ? `${d}일 ${h}시간` : h ? `${h}시간 ${m}분` : `${m}분 ${sec % 60}초`;
  }
  function rssiText(r) {
    if (r == null) return "-";
    const q = r >= -60 ? "강함" : r >= -72 ? "보통" : "약함";
    return `${r} dBm (${q})`;
  }
  function flash(el, text, ok = true) {
    el.textContent = text;
    el.style.color = ok ? "var(--good-text)" : "var(--critical)";
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.textContent = ""; }, 5000);
  }

  // =====================================================================
  //  데이터 계층: 실제(Supabase) / 데모(가상 데이터)
  // =====================================================================
  function realApi() {
    const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_KEY);
    const check = ({ data, error }) => { if (error) throw error; return data; };
    return {
      async serverTime() {
        const t0 = performance.now();
        const ms = check(await sb.rpc("server_time"));
        return { ms: Number(ms), rtt: performance.now() - t0 };
      },
      async status() {
        return check(await sb.from("device_status").select("*").eq("device_id", DEVICE).maybeSingle());
      },
      async settings() {
        return check(await sb.from("device_settings").select("*").eq("device_id", DEVICE).maybeSingle());
      },
      async saveSettings(patch) {
        return check(await sb.from("device_settings")
          .update({ ...patch, updated_at: new Date().toISOString() })
          .eq("device_id", DEVICE).select().single());
      },
      async readings(hours) {
        const since = new Date(Date.now() - hours * 3600e3).toISOString();
        const page = 1000; // Supabase 기본 최대 행 수
        let all = [];
        for (let from = 0; from < 10000; from += page) {
          const rows = check(await sb.from("readings")
            .select("temperature,humidity,created_at")
            .eq("device_id", DEVICE).gte("created_at", since)
            .order("created_at", { ascending: true })
            .range(from, from + page - 1));
          all = all.concat(rows);
          if (rows.length < page) break;
        }
        return all.map((r) => ({ t: Date.parse(r.created_at), temp: r.temperature, hum: r.humidity }));
      },
      async events(limit = 30) {
        return check(await sb.from("events").select("*").eq("device_id", DEVICE)
          .order("created_at", { ascending: false }).limit(limit));
      },
      async sendCommand(command, payload = 0) {
        return check(await sb.from("commands").insert({ device_id: DEVICE, command, payload }).select().single());
      },
      subscribe(onStatus, onEvent) {
        sb.channel("device-" + DEVICE)
          .on("postgres_changes",
            { event: "*", schema: "public", table: "device_status", filter: `device_id=eq.${DEVICE}` },
            (p) => p.new && onStatus(p.new))
          .on("postgres_changes",
            { event: "INSERT", schema: "public", table: "events", filter: `device_id=eq.${DEVICE}` },
            (p) => p.new && onEvent(p.new))
          .subscribe();
      },
    };
  }

  function demoApi() {
    // 하루 동안 26~32°C 사이를 오르내리는 가상 데이터
    const tempAt = (ms) => 28.6 + 2.6 * Math.sin(ms / 3.6e6 * 0.9) + 0.6 * Math.sin(ms / 4.1e5);
    const humAt = (ms) => 46 - 6 * Math.sin(ms / 3.6e6 * 0.9) + 2 * Math.sin(ms / 7e5);
    const r1 = (v) => Math.round(v * 10) / 10;
    const settings = { device_id: DEVICE, alarm_enabled: true, alarm_temp: 30, alarm_interval_sec: 60, lcd_message: "" };
    const bootAt = Date.now() - 3 * 3600e3 - 754e3;
    let lastAlarm = 0;
    const events = [{ id: 1, type: "boot", message: "장치가 켜졌습니다", created_at: new Date(bootAt).toISOString() }];
    let listeners = null;
    const now = () => Date.now();
    function status() {
      const t = now(), temp = r1(tempAt(t)), hum = Math.round(humAt(t));
      return {
        device_id: DEVICE, temperature: temp, humidity: hum,
        alarm_active: settings.alarm_enabled && temp >= settings.alarm_temp,
        ip: "192.168.0.23", rssi: -58, uptime_sec: Math.round((t - bootAt) / 1000),
        updated_at: new Date(t - 1200).toISOString(),
      };
    }
    function pushEvent(type, message, temperature = null) {
      const e = { id: events.length + 1, type, message, temperature, created_at: new Date().toISOString() };
      events.unshift(e);
      listeners && listeners.onEvent(e);
    }
    return {
      async serverTime() { return { ms: now(), rtt: 0 }; },
      async status() { return status(); },
      async settings() { return { ...settings }; },
      async saveSettings(patch) { Object.assign(settings, patch); return { ...settings }; },
      async readings(hours) {
        const out = [], end = now(), step = 30e3;
        for (let t = end - hours * 3600e3; t <= end; t += step) {
          out.push({ t, temp: r1(tempAt(t)), hum: Math.round(humAt(t)) });
        }
        return out;
      },
      async events() { return events.slice(0, 30); },
      async sendCommand(command, payload) {
        setTimeout(() => pushEvent("command",
          command === "beep" ? `원격 부저 테스트 (${payload} ms)` : "원격 재부팅"), 1500);
        return { id: Date.now(), command, payload };
      },
      subscribe(onStatus, onEvent) {
        listeners = { onStatus, onEvent };
        setInterval(() => {
          const s = status();
          if (s.alarm_active && now() - lastAlarm >= settings.alarm_interval_sec * 1000) {
            lastAlarm = now();
            pushEvent("alarm", `온도 ${s.temperature}°C, 경보 기준 ${settings.alarm_temp}°C 이상 - 부저 1회`, s.temperature);
          }
          if (!s.alarm_active) lastAlarm = 0;
          onStatus(s);
        }, 5000);
      },
    };
  }

  const api = DEMO ? demoApi() : realApi();

  // =====================================================================
  //  디지털 시계 (Supabase 서버 시간 기준)
  // =====================================================================
  let clockOffset = 0;      // 서버시각 - 브라우저시각 (ms)
  let clockSynced = false;
  async function syncClock() {
    try {
      const { ms, rtt } = await api.serverTime();
      clockOffset = ms + rtt / 2 - Date.now();
      clockSynced = true;
      $("clock-src").textContent = DEMO
        ? "데모 모드: 브라우저 시계 사용"
        : `Supabase 서버 시간 기준 · 이 컴퓨터와 ${Math.abs(clockOffset / 1000).toFixed(1)}초 차이 · 지연 ${Math.round(rtt)}ms`;
    } catch (e) {
      $("clock-src").textContent = "서버 시간 동기화 실패 · 브라우저 시계로 표시 중";
      console.warn("server_time 실패", e);
    }
  }
  function tickClock() {
    const ms = Date.now() + (clockSynced ? clockOffset : 0);
    const p = parts(ms);
    $("clock").textContent = `${p.hour}:${p.minute}:${p.second}`;
    $("date").textContent = `${p.year}년 ${p.month}월 ${p.day}일 (${p.weekday})`;
    setTimeout(tickClock, 1000 - (ms % 1000) + 5);
  }

  // =====================================================================
  //  모니터 & 경보
  // =====================================================================
  let settings = { alarm_enabled: true, alarm_temp: 30, alarm_interval_sec: 60, lcd_message: "" };
  let lastStatus = null;
  let lastWebBeep = 0;

  function renderStatus(s) {
    lastStatus = s;
    const online = s && s.updated_at && Date.now() - Date.parse(s.updated_at) < ONLINE_MS;
    const badge = $("device-badge");
    badge.className = "badge " + (online ? "badge-on" : "badge-off");
    $("device-text").textContent = !s ? "장치 기록 없음"
      : online ? "온라인" : `오프라인 · ${ago(Date.parse(s.updated_at))}`;

    const hasT = s && s.temperature != null;
    $("temp").textContent = hasT ? Number(s.temperature).toFixed(1) : "--.-";
    $("hum").textContent = s && s.humidity != null ? Math.round(s.humidity) : "--";
    $("updated").textContent = s ? `마지막 수신 ${ago(Date.parse(s.updated_at))}` : "아직 수신한 데이터 없음";
    $("dev-id").textContent = DEVICE;
    $("dev-ip").textContent = (s && s.ip) || "-";
    $("dev-rssi").textContent = rssiText(s && s.rssi);
    $("dev-uptime").textContent = uptimeText(s && s.uptime_sec);
    renderAlarm();
    webAlarm();
  }

  function renderAlarm() {
    const s = lastStatus;
    const hasT = s && s.temperature != null;
    const el = $("alarm-state");
    $("temp-note").textContent = `경보 기준 ${Number(settings.alarm_temp).toFixed(1)}°C`;
    if (!settings.alarm_enabled) {
      el.className = "state state-off";
      $("alarm-text").textContent = "경보 꺼짐";
      el.querySelector(".state-icon").textContent = "○";
      $("alarm-desc").textContent = "원격 제어에서 켤 수 있습니다";
    } else if (hasT && s.temperature >= settings.alarm_temp) {
      el.className = "state state-alarm";
      $("alarm-text").textContent = "경보 중";
      el.querySelector(".state-icon").textContent = "▲";
      $("alarm-desc").textContent = `${labelInterval(settings.alarm_interval_sec)} 부저가 울립니다`;
    } else {
      el.className = "state state-ok";
      $("alarm-text").textContent = "정상";
      el.querySelector(".state-icon").textContent = "✓";
      $("alarm-desc").textContent = hasT
        ? `기준까지 ${(settings.alarm_temp - s.temperature).toFixed(1)}°C 남음`
        : "온도 데이터를 기다리는 중";
    }
  }
  function labelInterval(sec) {
    return sec % 60 === 0 ? `${sec / 60}분마다` : `${sec}초마다`;
  }

  // 브라우저에서도 경보음 (장치와 같은 규칙: 기준 이상이면 간격마다 한 번)
  let audioCtx = null;
  function webBeep(ms = 400) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = "square"; o.frequency.value = 2000; g.gain.value = 0.05;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + ms / 1000);
    } catch (e) { /* 소리 재생 불가 */ }
  }
  function webAlarm() {
    const s = lastStatus;
    const active = settings.alarm_enabled && s && s.temperature != null && s.temperature >= settings.alarm_temp;
    if (!active) { lastWebBeep = 0; return; }
    if (!$("web-sound").checked) return;
    if (!lastWebBeep || Date.now() - lastWebBeep >= settings.alarm_interval_sec * 1000) {
      lastWebBeep = Date.now();
      webBeep();
    }
  }

  // =====================================================================
  //  원격 제어
  // =====================================================================
  function fillForm(s) {
    $("set-enabled").checked = !!s.alarm_enabled;
    $("set-temp").value = Number(s.alarm_temp);
    const sel = $("set-interval");
    if (![...sel.options].some((o) => Number(o.value) === s.alarm_interval_sec)) {
      sel.add(new Option(labelInterval(s.alarm_interval_sec), s.alarm_interval_sec));
    }
    sel.value = String(s.alarm_interval_sec);
    $("set-msg").value = s.lcd_message || "";
  }

  const asciiOnly = (v) => /^[ -~]*$/.test(v) && !/[;="\\]/.test(v);
  $("set-msg").addEventListener("input", (e) => {
    const ok = asciiOnly(e.target.value);
    $("msg-help").textContent = ok
      ? "영문·숫자만, 16자까지 · 둘째 줄에 온습도와 번갈아 표시"
      : "한글과 ; = \" \\ 는 LCD에 표시할 수 없습니다";
    $("msg-help").style.color = ok ? "" : "var(--critical)";
  });

  $("settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const temp = Number($("set-temp").value);
    const msg = $("set-msg").value;
    if (!(temp >= 0 && temp <= 50)) return flash($("save-result"), "경보 온도는 0~50°C 사이로 입력하세요", false);
    if (!asciiOnly(msg)) return flash($("save-result"), "LCD 메시지는 영문·숫자·기호만 쓸 수 있습니다", false);
    const btn = $("save-btn");
    btn.disabled = true;
    try {
      settings = await api.saveSettings({
        alarm_enabled: $("set-enabled").checked,
        alarm_temp: temp,
        alarm_interval_sec: Number($("set-interval").value),
        lcd_message: msg,
      });
      fillForm(settings);
      renderAlarm();
      drawCharts();
      flash($("save-result"), "저장됨 · 5초 안에 장치에 적용됩니다");
    } catch (err) {
      console.error(err);
      flash($("save-result"), "저장 실패: " + (err.message || err), false);
    } finally {
      btn.disabled = false;
    }
  });

  async function command(name, payload, okText) {
    try {
      await api.sendCommand(name, payload);
      flash($("cmd-result"), okText);
    } catch (err) {
      console.error(err);
      flash($("cmd-result"), "명령 전송 실패: " + (err.message || err), false);
    }
  }
  $("beep-btn").addEventListener("click", () => command("beep", 300, "부저 테스트 명령을 보냈습니다"));
  $("reboot-btn").addEventListener("click", () => {
    if (confirm("NodeMCU를 재부팅할까요? 약 10초 동안 오프라인이 됩니다.")) {
      command("reboot", 0, "재부팅 명령을 보냈습니다");
    }
  });
  $("web-sound").addEventListener("change", (e) => {
    if (e.target.checked) { webBeep(120); lastWebBeep = 0; webAlarm(); }
  });

  // =====================================================================
  //  기록 차트 (SVG, 단일 시리즈 2개 - 온도/습도 각각 한 축)
  // =====================================================================
  let hours = 1;
  let rows = [];
  let tableMode = false;

  async function loadHistory() {
    try {
      rows = await api.readings(hours);
      $("history-note").textContent = rows.length
        ? `${rows.length}개 기록 · 30초 간격 저장${DEMO ? " · 데모용 가상 데이터" : ""}`
        : "아직 기록이 없습니다. 장치가 연결되면 30초마다 쌓입니다.";
    } catch (err) {
      console.error(err);
      rows = [];
      $("history-note").textContent = "기록을 불러오지 못했습니다: " + (err.message || err);
    }
    drawCharts();
    if (tableMode) drawTable();
  }

  function niceRange(min, max, minSpan) {
    if (min === max) { min -= 1; max += 1; }
    const span = Math.max(max - min, minSpan);
    const mid = (min + max) / 2;
    min = mid - span / 2; max = mid + span / 2;
    const step = span <= 4 ? 1 : span <= 10 ? 2 : span <= 25 ? 5 : 10;
    return { lo: Math.floor(min / step) * step, hi: Math.ceil(max / step) * step, step };
  }

  function drawChart(el, key, unit, digits, threshold) {
    const W = el.clientWidth || 500, H = el.clientHeight || 220;
    const m = { l: 36, r: 12, t: 12, b: 24 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `${key === "temp" ? "온도" : "습도"} 최근 ${hours}시간 그래프`);
    const add = (tag, attrs, parent = svg) => {
      const n = document.createElementNS(ns, tag);
      for (const k in attrs) n.setAttribute(k, attrs[k]);
      parent.appendChild(n);
      return n;
    };
    el.replaceChildren(svg);

    const data = rows.filter((r) => r[key] != null);
    if (!data.length) {
      add("text", { x: W / 2, y: H / 2, "text-anchor": "middle", class: "empty" }).textContent = "표시할 기록이 없습니다";
      return;
    }

    const x0 = Date.now() - hours * 3600e3, x1 = Date.now();
    const vals = data.map((r) => r[key]);
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (threshold != null) { lo = Math.min(lo, threshold); hi = Math.max(hi, threshold); }
    const y = niceRange(lo, hi, key === "temp" ? 4 : 10);
    const sx = (t) => m.l + ((t - x0) / (x1 - x0)) * iw;
    const sy = (v) => m.t + ih - ((v - y.lo) / (y.hi - y.lo)) * ih;

    // 격자와 눈금 (흐리게)
    for (let v = y.lo; v <= y.hi + 1e-9; v += y.step) {
      add("line", { x1: m.l, x2: m.l + iw, y1: sy(v), y2: sy(v), class: v === y.lo ? "axis-line" : "grid-line" });
      add("text", { x: m.l - 6, y: sy(v) + 4, "text-anchor": "end", class: "tick" }).textContent = v;
    }
    const tickEvery = hours <= 1 ? 15 * 60e3 : hours <= 6 ? 3600e3 : 4 * 3600e3;
    for (let t = Math.ceil(x0 / tickEvery) * tickEvery; t <= x1; t += tickEvery) {
      add("text", { x: sx(t), y: H - 6, "text-anchor": "middle", class: "tick" }).textContent = fmtTime(t, false);
    }

    // 선 (2분 넘게 비면 끊어서 그림)
    let d = "", area = "", seg = [];
    const flush = () => {
      if (!seg.length) return;
      d += seg.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join("");
      area += `M${seg[0][0].toFixed(1)},${(m.t + ih).toFixed(1)}` +
        seg.map((p) => `L${p[0].toFixed(1)},${p[1].toFixed(1)}`).join("") +
        `L${seg[seg.length - 1][0].toFixed(1)},${(m.t + ih).toFixed(1)}Z`;
      seg = [];
    };
    data.forEach((r, i) => {
      if (i && r.t - data[i - 1].t > 120e3) flush();
      seg.push([sx(r.t), sy(r[key])]);
    });
    flush();
    add("path", { d: area, class: "area" });
    add("path", { d, class: "series" });

    // 경보 기준선
    if (threshold != null) {
      add("line", { x1: m.l, x2: m.l + iw, y1: sy(threshold), y2: sy(threshold), class: "threshold" });
      add("text", { x: m.l + iw, y: sy(threshold) - 5, "text-anchor": "end", class: "threshold-label" })
        .textContent = `경보 기준 ${threshold}${unit}`;
    }

    // 마우스 오버: 세로선 + 점 + 툴팁
    const cross = add("line", { y1: m.t, y2: m.t + ih, class: "cross", visibility: "hidden" });
    const dot = add("circle", { r: 4.5, class: "hover-dot", visibility: "hidden" });
    const hit = add("rect", { x: m.l, y: 0, width: iw, height: H, fill: "transparent" });
    const tip = $("chart-tip");
    const move = (ev) => {
      const box = svg.getBoundingClientRect();
      const px = ((ev.clientX - box.left) / box.width) * W;
      const t = x0 + ((px - m.l) / iw) * (x1 - x0);
      let best = data[0];
      for (const r of data) if (Math.abs(r.t - t) < Math.abs(best.t - t)) best = r;
      const cx = sx(best.t), cy = sy(best[key]);
      cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.setAttribute("visibility", "visible");
      dot.setAttribute("cx", cx); dot.setAttribute("cy", cy); dot.setAttribute("visibility", "visible");
      tip.hidden = false;
      tip.innerHTML = `${fmtDateTime(best.t)}<br><b>${Number(best[key]).toFixed(digits)}${unit}</b>`;
      const tx = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
      tip.style.left = tx + "px";
      tip.style.top = ev.clientY - tip.offsetHeight - 10 + "px";
    };
    const leave = () => {
      cross.setAttribute("visibility", "hidden");
      dot.setAttribute("visibility", "hidden");
      tip.hidden = true;
    };
    hit.addEventListener("mousemove", move);
    hit.addEventListener("mouseleave", leave);
    hit.addEventListener("touchmove", (e) => { move(e.touches[0]); e.preventDefault(); }, { passive: false });
    hit.addEventListener("touchend", leave);
  }

  function drawCharts() {
    if (tableMode) return;
    drawChart($("chart-temp"), "temp", "°C", 1, settings.alarm_enabled ? Number(settings.alarm_temp) : null);
    drawChart($("chart-hum"), "hum", "%", 0, null);
  }

  function drawTable() {
    const list = rows.slice().reverse();
    const body = list.map((r) =>
      `<tr><td>${fmtDateTime(r.t)}</td><td>${Number(r.temp).toFixed(1)}</td><td>${Math.round(r.hum)}</td></tr>`).join("");
    $("table-view").innerHTML = `<table class="data"><thead><tr><th>시각</th><th>온도 (°C)</th><th>습도 (%)</th></tr></thead>` +
      `<tbody>${body || '<tr><td colspan="3">기록 없음</td></tr>'}</tbody></table>`;
  }

  document.querySelectorAll(".segmented button").forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll(".segmented button").forEach((x) => x.classList.toggle("active", x === b));
      hours = Number(b.dataset.hours);
      loadHistory();
    }));
  $("table-toggle").addEventListener("click", () => {
    tableMode = !tableMode;
    $("charts").hidden = tableMode;
    $("table-view").hidden = !tableMode;
    $("table-toggle").textContent = tableMode ? "그래프로 보기" : "표로 보기";
    tableMode ? drawTable() : drawCharts();
  });
  let resizeT;
  window.addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(drawCharts, 150); });

  // =====================================================================
  //  이벤트 기록
  // =====================================================================
  let eventList = [];
  const TAG = { alarm: ["경보", "tag-alarm"], boot: ["부팅", "tag-boot"], command: ["명령", "tag-command"] };
  function renderEvents() {
    const ul = $("event-list");
    if (!eventList.length) { ul.innerHTML = '<li class="muted">아직 이벤트가 없습니다.</li>'; return; }
    ul.replaceChildren(...eventList.slice(0, 30).map((e) => {
      const li = document.createElement("li");
      const [name, cls] = TAG[e.type] || [e.type, ""];
      const time = document.createElement("time");
      time.textContent = fmtDateTime(Date.parse(e.created_at));
      const tag = document.createElement("span");
      tag.className = "tag " + cls;
      tag.textContent = name;
      const msg = document.createElement("span");
      msg.textContent = e.message;
      li.append(time, tag, msg);
      return li;
    }));
  }

  // =====================================================================
  //  시작
  // =====================================================================
  async function refreshStatus() {
    try { renderStatus(await api.status()); }
    catch (err) { console.error(err); $("device-text").textContent = "Supabase 연결 실패"; }
  }

  async function init() {
    if (DEMO) {
      $("demo-banner").hidden = false;
      $("demo-reason").textContent = params.has("demo") ? "(주소에 ?demo 가 붙어 있음)"
        : !libLoaded ? "(Supabase 라이브러리를 불러오지 못함)"
        : "(config.js 에 Supabase 주소와 키가 아직 없음)";
    }
    tickClock();
    syncClock();
    setInterval(syncClock, 10 * 60e3);

    try {
      const s = await api.settings();
      if (s) { settings = s; fillForm(s); }
    } catch (err) {
      console.error(err);
      flash($("save-result"), "설정을 불러오지 못했습니다: " + (err.message || err), false);
    }

    await refreshStatus();
    loadHistory();
    try { eventList = await api.events(); } catch (err) { console.error(err); }
    renderEvents();

    api.subscribe(
      (s) => renderStatus(s),
      (e) => { eventList.unshift(e); renderEvents(); },
    );
    // 실시간 연결이 막혀도 동작하도록 주기적으로 다시 읽기
    setInterval(refreshStatus, 5000);
    setInterval(async () => {
      try { eventList = await api.events(); renderEvents(); } catch (err) { /* 무시 */ }
    }, 15000);
    setInterval(loadHistory, 60000);
  }

  init();
})();
