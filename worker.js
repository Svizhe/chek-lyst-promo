// «Бот пробігу» — Cloudflare Worker (бот svizhe_probih_bot) + база D1 (binding DB)
// Секрети: BOT_TOKEN, SYNC_KEY (лише літери й цифри), ADMIN_KEY (лише літери й цифри)
// Крон: * * * * *   Адреси: /tg (вебхук Telegram), /setup?key=ADMIN_KEY (разова ініціалізація), /sync/* (для Apps Script)

const BRANCHES = ["Приладний", "Лісова", "Черкаси", "Пирятин", "Іванівка", "Коростишів", "Умань", "ТТ Київ", "ТТ Черкаси", "Виробництво П"];
const SPECIAL = { F: "ФЕРМА", M: "Переміщення", B: "По справам ФІЛІЇ", S: "СТО" };
const ICON = { F: "🐄", M: "🔄", B: "🏢", S: "🔧" };
const DEF = {
  "БОТ": "svizhe_probih_bot",
  "ЧАС_РАНОК": "07:00", "ЧАС_ВЕЧІР_1": "18:00", "ЧАС_ВЕЧІР_2": "18:45",
  "ЧАС_КЕРІВНИК_РАНОК": "10:00", "ЧАС_КЕРІВНИК_ВЕЧІР": "19:30",
  "КНОПКА_ЗАПРАВКИ": "ТАК", "ЗАПРАВКИ_В_ЖУРНАЛ": "НІ", "СВЯТА_ДОДАТКОВО": "", "ФОТО_ОБОВЯЗКОВЕ": "ТАК"
};
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS users(tg_id INTEGER PRIMARY KEY, name TEXT DEFAULT '', branch TEXT DEFAULT '', role TEXT DEFAULT 'driver', active INTEGER DEFAULT 1, blocked INTEGER DEFAULT 0, created TEXT)",
  "CREATE TABLE IF NOT EXISTS cars(plate TEXT, branch TEXT, hist TEXT, PRIMARY KEY(plate, branch))",
  "CREATE TABLE IF NOT EXISTS routes(name TEXT PRIMARY KEY)",
  "CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT)",
  "CREATE TABLE IF NOT EXISTS state(tg_id INTEGER PRIMARY KEY, step TEXT, data TEXT, upd INTEGER DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS trips(id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, plate TEXT, tg_id INTEGER, driver TEXT, branch TEXT, route TEXT, morn INTEGER, morn_photo TEXT DEFAULT '', morn_at TEXT, eve INTEGER, eve_photo TEXT DEFAULT '', eve_at TEXT, note TEXT DEFAULT '', rev INTEGER DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS i_trips_plate ON trips(day, plate)",
  "CREATE TABLE IF NOT EXISTS skips(tg_id INTEGER, day TEXT, PRIMARY KEY(tg_id, day))",
  "CREATE TABLE IF NOT EXISTS refuels(id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, plate TEXT, tg_id INTEGER, driver TEXT, branch TEXT, litres REAL, pay TEXT, at TEXT)",
  "CREATE TABLE IF NOT EXISTS mail(id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER, kind TEXT, day TEXT, sent INTEGER DEFAULT 0, UNIQUE(tg_id, kind, day))",
  "CREATE TABLE IF NOT EXISTS bcast(id INTEGER PRIMARY KEY AUTOINCREMENT, sender INTEGER, body TEXT, n INTEGER DEFAULT 0, done INTEGER DEFAULT 0, created TEXT)",
  "CREATE TABLE IF NOT EXISTS bqueue(id INTEGER PRIMARY KEY AUTOINCREMENT, bc_id INTEGER, tg_id INTEGER, sent INTEGER DEFAULT 0, ok INTEGER DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS flags(id INTEGER PRIMARY KEY AUTOINCREMENT, trip_id INTEGER, day TEXT, branch TEXT, plate TEXT, driver TEXT, kind TEXT, info TEXT, status TEXT DEFAULT 'new', rev INTEGER DEFAULT 0, created TEXT, UNIQUE(trip_id, kind))",
  "CREATE INDEX IF NOT EXISTS i_flags_rev ON flags(rev)",
  "CREATE INDEX IF NOT EXISTS i_trips_rev ON trips(rev)",
  "CREATE INDEX IF NOT EXISTS i_trips_day ON trips(day)"
];

/* ============================ ДОПОМІЖНІ ============================ */
const esc = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const B = (text, data) => ({ text, callback_data: data });
const fmt = n => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
const KEY = ["0️⃣", "1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣"];
const kc = n => String(n).split("").map(d => KEY[+d]).join("");
const DOW = ["нд", "пн", "вт", "ср", "чт", "пт", "сб"];

const q = (env, sql, ...a) => env.DB.prepare(sql).bind(...a);
const all = async (env, sql, ...a) => (await q(env, sql, ...a).all()).results || [];
const one = (env, sql, ...a) => q(env, sql, ...a).first();
const run = (env, sql, ...a) => q(env, sql, ...a).run();
const REV = "(SELECT COALESCE(MAX(rev),0)+1 FROM trips)";
const FREV = "(SELECT COALESCE(MAX(rev),0)+1 FROM flags)";
let FLOK = false;
async function ensureFlags(env) {
  if (FLOK) return;
  for (const s of SCHEMA.filter(x => /flags|bcast|bqueue/.test(x))) await run(env, s);
  // старий формат: «одне авто — одна поїздка на день» (UNIQUE) → перебудовуємо таблицю, щоб було можна кілька поїздок
  try {
    const t = await one(env, "SELECT sql FROM sqlite_master WHERE type='table' AND name='trips'");
    if (t && /UNIQUE\s*\(\s*day\s*,\s*plate\s*\)/i.test(t.sql)) {
      const cols = "id,day,plate,tg_id,driver,branch,route,morn,morn_photo,morn_at,eve,eve_photo,eve_at,note,rev";
      await env.DB.batch([
        "DROP TABLE IF EXISTS trips_new",
        "CREATE TABLE trips_new(id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, plate TEXT, tg_id INTEGER, driver TEXT, branch TEXT, route TEXT, morn INTEGER, morn_photo TEXT DEFAULT '', morn_at TEXT, eve INTEGER, eve_photo TEXT DEFAULT '', eve_at TEXT, note TEXT DEFAULT '', rev INTEGER DEFAULT 0)",
        "INSERT INTO trips_new(" + cols + ") SELECT " + cols + " FROM trips",
        "DROP TABLE trips",
        "ALTER TABLE trips_new RENAME TO trips",
        "CREATE INDEX IF NOT EXISTS i_trips_rev ON trips(rev)",
        "CREATE INDEX IF NOT EXISTS i_trips_day ON trips(day)",
        "CREATE INDEX IF NOT EXISTS i_trips_plate ON trips(day, plate)"
      ].map(x => env.DB.prepare(x)));
    }
  } catch (e) { console.log("MIGRATE", e && e.message); }
  FLOK = true;
}
const FLABEL = { gap: "Розрив із вчорашнім вечором", rev: "Вечір менший за ранок", nm: "Без фото (ранок)", ne: "Без фото (вечір)", mg: "Внесено керівником", tk: "Авто прийняв наступний водій" };
const dmy = x => x.slice(8, 10) + "." + x.slice(5, 7);

function kyiv(now) {
  now = now || new Date();
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const g = t => p.find(x => x.type === t).value;
  return { day: g("year") + "-" + g("month") + "-" + g("day"), hm: g("hour") + ":" + g("minute"), y: +g("year") };
}
const iso = d => d.toISOString().slice(0, 10);
const mins = hm => { const [h, m] = String(hm).split(":").map(Number); return h * 60 + (m || 0); };
const isDrv = u => !!u && (u.role === "driver" || u.role === "tech");
function shiftDay(day, n) { const [y, m, d] = day.split("-").map(Number); return iso(new Date(Date.UTC(y, m - 1, d + n))); }
function dayLabel(day) { const [y, m, d] = day.split("-").map(Number); return DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] + " " + String(d).padStart(2, "0") + "." + String(m).padStart(2, "0"); }
const due = (hm, t, win) => { const a = mins(hm), b = mins(t); return a >= b && a < b + (win || 40); };

// Великдень (православний, юліанський стиль + 13 днів) — для 1900–2099
function easter(y) {
  const a = y % 4, b = y % 7, c = y % 19, d = (19 * c + 15) % 30, e = (2 * a + 4 * b - d + 34) % 7;
  const m = Math.floor((d + e + 114) / 31), dd = ((d + e + 114) % 31) + 1;
  return iso(new Date(Date.UTC(y, m - 1, dd + 13)));
}
function holidays(y, S) {
  const e = easter(y);
  const list = [y + "-12-31", y + "-01-01", y + "-01-02", e, shiftDay(e, 1)];
  String((S && S["СВЯТА_ДОДАТКОВО"]) || "").split(/[,;\s]+/).filter(Boolean).forEach(t => {
    const m = t.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?$/);
    if (m) list.push((m[3] || y) + "-" + m[2].padStart(2, "0") + "-" + m[1].padStart(2, "0"));
  });
  return list;
}
const isHoliday = (day, S) => holidays(+day.slice(0, 4), S).includes(day);

async function settings(env) {
  const S = Object.assign({}, DEF);
  (await all(env, "SELECT k,v FROM settings")).forEach(r => { if (r.k in DEF) S[r.k] = r.v === "" && r.k !== "СВЯТА_ДОДАТКОВО" ? DEF[r.k] : r.v; });
  return S;
}

async function tg(env, method, body) {
  try {
    const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return await r.json();
  } catch (e) { return { ok: false, error_code: 0, description: String(e) }; }
}
async function send(env, chat, text, kb) {
  const j = await tg(env, "sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true, ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}) });
  if (!j.ok && j.error_code === 403) await run(env, "UPDATE users SET blocked=1 WHERE tg_id=?", chat);
  return j;
}
async function sendLong(env, chat, lines, kb) {
  let cur = "";
  for (const l of lines) {
    if ((cur + "\n" + l).length > 3500) { await send(env, chat, cur); cur = l; } else cur = cur ? cur + "\n" + l : l;
  }
  if (cur) await send(env, chat, cur, kb);
}

const CMDS = {
  driver: [{ command: "menu", description: "Меню" }, { command: "month", description: "Мої поїздки за місяць" }],
  manager: [{ command: "menu", description: "Меню" }, { command: "today", description: "Стан за сьогодні" }, { command: "flags", description: "Розбіжності" }],
  admin: [{ command: "menu", description: "Меню" }, { command: "today", description: "Усі філії за сьогодні" }, { command: "flags", description: "Розбіжності" }]
};
async function ensureCmds(env, user) {
  const role = user.role === "tech" ? "driver" : user.role, key = "cmd" + user.tg_id;
  const cur = await one(env, "SELECT v FROM settings WHERE k=?", key);
  if (cur && cur.v === role) return;
  const j = await tg(env, "setMyCommands", { commands: CMDS[role] || CMDS.driver, scope: { type: "chat", chat_id: user.tg_id } });
  if (j.ok) await run(env, "INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", key, role);
}
async function getUser(env, id) { return one(env, "SELECT * FROM users WHERE tg_id=?", id); }
async function getState(env, id) {
  const r = await one(env, "SELECT step,data FROM state WHERE tg_id=?", id);
  if (!r) return { step: "", data: {} };
  let d = {}; try { d = JSON.parse(r.data || "{}"); } catch (e) {}
  return { step: r.step || "", data: d };
}
const setState = (env, id, step, data) => run(env, "INSERT INTO state(tg_id,step,data,upd) VALUES(?,?,?,?) ON CONFLICT(tg_id) DO UPDATE SET step=excluded.step,data=excluded.data,upd=excluded.upd", id, step, JSON.stringify(data || {}), Date.now());
const clearState = (env, id) => setState(env, id, "", {});

function parseOdo(text) {
  let t = String(text || "").trim().replace(/[.,]\d{1,2}$/, "");
  if (!/^[\d\s ]+$/.test(t)) return null;
  t = t.replace(/\D/g, "");
  return /^\d{4,7}$/.test(t) ? +t : null;
}
function twoCols(items) {
  const h = Math.ceil(items.length / 2), rows = [];
  for (let i = 0; i < h; i++) rows.push(items[i] + (items[i + h] ? "      " + items[i + h] : ""));
  return rows.join("\n");
}

/* ============================ ФОТО ОДОМЕТРА (камера через Mini App) ============================ */
let ORIGIN = "";
const PHOTO_TXT = "📷 <b>Сфотографуйте одометр.</b> Натисніть кнопку нижче, камера відкриється сама.\n\nЯкщо камера не відкрилась — надішліть фото через значок скріпки.";
async function photoKb(env) {
  const S = await settings(env);
  const kb = [[{ text: "📷 Зробити фото", web_app: { url: ORIGIN + "/cam" } }]];
  if (S["ФОТО_ОБОВЯЗКОВЕ"] !== "ТАК") kb.push([B("Без фото", "np")]);
  return kb;
}
const CAM_HTML = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>body{margin:0;font-family:Arial,sans-serif;background:#f4f9fb;color:#0f2a3a;text-align:center;padding:14px}
button{width:100%;padding:20px;font-size:20px;border:0;border-radius:14px;background:#1f4e63;color:#fff;margin-top:12px}
button.g{background:#8fb3c4;color:#0f2a3a;font-size:16px;padding:14px}button:disabled{opacity:.5}
img,video{width:100%;max-height:58vh;object-fit:contain;border-radius:12px;margin-top:10px;background:#000}#m{margin-top:12px;font-size:17px;min-height:24px}h3{margin:6px 0}</style></head><body>
<h3>📷 Фото одометра</h3>
<input id="f" type="file" accept="image/*" capture="environment" hidden>
<video id="v" autoplay playsinline muted></video>
<canvas id="c" hidden></canvas>
<img id="p" hidden>
<div id="m">Відкриваю камеру…</div>
<button id="b" hidden>📸 Сфотографувати</button>
<button id="u" class="g" hidden>↩️ Переробити</button>
<button id="g" class="g" hidden>Не працює камера? Обрати файл</button>
<script>
var W=window.Telegram&&window.Telegram.WebApp;if(W){W.ready();W.expand();}
var $=function(i){return document.getElementById(i)};
var f=$("f"),b=$("b"),p=$("p"),m=$("m"),v=$("v"),c=$("c"),g=$("g"),u=$("u"),blob=null,stream=null,live=false,timer=null;
function stop(){if(stream){stream.getTracks().forEach(function(t){t.stop();});stream=null;}live=false;}
function shrink(file){return new Promise(function(res,rej){var i=new Image();i.onload=function(){var k=Math.min(1,1600/Math.max(i.width,i.height));var cv=document.createElement("canvas");cv.width=Math.round(i.width*k);cv.height=Math.round(i.height*k);cv.getContext("2d").drawImage(i,0,0,cv.width,cv.height);cv.toBlob(function(x){x?res(x):rej();},"image/jpeg",0.82);};i.onerror=rej;i.src=URL.createObjectURL(file);});}
function dark(){try{var t=document.createElement("canvas");t.width=24;t.height=24;var x=t.getContext("2d");x.drawImage(v,0,0,24,24);var d=x.getImageData(0,0,24,24).data,s=0;for(var i=0;i<d.length;i+=4)s+=d[i]+d[i+1]+d[i+2];return s/(d.length/4*3)<4;}catch(e){return false;}}
function startCam(){
  clearInterval(timer);p.hidden=true;u.hidden=true;v.hidden=false;b.hidden=true;m.textContent="Відкриваю камеру…";
  if(!(navigator.mediaDevices&&navigator.mediaDevices.getUserMedia)){fail("Камера в цьому вікні недоступна.");return;}
  navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:"environment"},width:{ideal:1920},height:{ideal:1080}},audio:false}).then(function(st){
    stream=st;v.srcObject=st;var pl=v.play();if(pl&&pl.catch)pl.catch(function(){});
    live=true;b.hidden=false;m.textContent="Наведіть на одометр і натисніть «Сфотографувати» (або торкніться картинки).";
    setTimeout(function(){if(live&&dark())fail("Камера не показує зображення.");},1800);
  }).catch(function(e){fail("Не вдалося відкрити камеру ("+(e&&e.name||"помилка")+"). Дозвольте Telegram доступ до камери в налаштуваннях телефону.");});
}
function fail(why){m.textContent=why+" Оберіть файл кнопкою нижче або закрийте вікно й надішліть фото в чат: скріпка → Камера.";g.hidden=false;}
function shoot(){
  if(!live)return;var w=v.videoWidth,h=v.videoHeight;if(!w||!h){m.textContent="Камера ще не готова, зачекайте секунду.";return;}
  var k=Math.min(1,1600/Math.max(w,h));c.width=Math.round(w*k);c.height=Math.round(h*k);c.getContext("2d").drawImage(v,0,0,c.width,c.height);
  c.toBlob(function(x){if(!x){m.textContent="Не вдалося зробити знімок. Спробуйте ще раз.";return;}stop();preview(x);},"image/jpeg",0.85);
}
function preview(x){
  blob=x;p.src=URL.createObjectURL(x);p.hidden=false;v.hidden=true;b.hidden=true;g.hidden=true;u.hidden=false;
  var n=3;m.textContent="Надсилаю через "+n+"… Якщо цифри не видно — натисніть «Переробити».";
  clearInterval(timer);timer=setInterval(function(){n--;if(n<=0){clearInterval(timer);u.hidden=true;send();}else m.textContent="Надсилаю через "+n+"… Якщо цифри не видно — натисніть «Переробити».";},1000);
}
function send(){m.textContent="Надсилаю…";var fd=new FormData();fd.append("file",blob,"odo.jpg");
  fetch("/photo",{method:"POST",headers:{"x-init":W?W.initData:""},body:fd}).then(function(r){return r.json();}).then(function(j){if(j.ok){m.textContent="✅ Готово";setTimeout(function(){if(W)W.close();},500);}else{m.textContent="❌ "+(j.error||"Помилка");u.hidden=false;}}).catch(function(){m.textContent="❌ Немає звʼязку. Спробуйте ще раз.";u.hidden=false;});}
b.onclick=shoot;v.onclick=shoot;u.onclick=startCam;
g.onclick=function(){stop();f.click();};
f.onchange=function(){var file=f.files[0];if(!file)return;m.textContent="Обробка…";stop();shrink(file).catch(function(){return file;}).then(preview);};
startCam();
</script></body></html>`;

async function webAppUser(env, initData) {
  if (!initData) return null;
  const p = new URLSearchParams(initData), hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const dcs = Array.from(p.entries()).map(([k, v]) => k + "=" + v).sort().join("\n");
  const enc = new TextEncoder();
  const hm = async (key, msg) => crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(msg));
  const secret = await hm(enc.encode("WebAppData"), env.BOT_TOKEN);
  const sig = Array.from(new Uint8Array(await hm(secret, dcs))).map(x => x.toString(16).padStart(2, "0")).join("");
  if (sig !== hash) return null;
  if (Date.now() / 1000 - Number(p.get("auth_date") || 0) > 86400) return null;
  try { return JSON.parse(p.get("user")).id; } catch (e) { return null; }
}
async function onPhoto(req, env) {
  const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { "content-type": "application/json; charset=utf-8" } });
  const id = await webAppUser(env, req.headers.get("x-init") || "");
  if (!id) return J({ ok: false, error: "Відкрийте сторінку кнопкою у боті." }, 403);
  const user = await getUser(env, id);
  if (!user || !user.active) return J({ ok: false, error: "Немає доступу." }, 403);
  const st = await getState(env, id);
  if (st.step !== "ph_m" && st.step !== "ph_e" && st.step !== "ph_t") return J({ ok: false, error: "Фото зараз не потрібне. Натисніть /menu у боті." });
  const form = await req.formData(), file = form.get("file");
  if (!file || typeof file === "string" || file.size > 9000000) return J({ ok: false, error: "Файл не підходить." });
  const fd = new FormData();
  fd.append("chat_id", String(id)); fd.append("photo", file, "odo.jpg"); fd.append("caption", "📷 Фото одометра прийнято");
  let j;
  try { j = await (await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendPhoto", { method: "POST", body: fd })).json(); } catch (e) { j = { ok: false }; }
  if (!j.ok) return J({ ok: false, error: "Не вдалося зберегти фото. Спробуйте ще раз." });
  const fid = j.result.photo[j.result.photo.length - 1].file_id;
  await tg(env, "deleteMessage", { chat_id: id, message_id: j.result.message_id });   // водію фото назад у чат не залишаємо
  if (st.step === "ph_m") await createTrip(env, user, st.data, fid); else if (st.step === "ph_t") await takeOver(env, user, st.data, fid); else await closeTrip(env, user, st.data, fid);
  return J({ ok: true });
}

/* ============================ WORKER ============================ */
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    ORIGIN = url.origin;
    try {
      if (url.pathname === "/cam" && req.method === "GET") return new Response(CAM_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      if (url.pathname === "/photo" && req.method === "POST") return await onPhoto(req, env);
      if (url.pathname === "/tg" && req.method === "POST") {
        if (req.headers.get("x-telegram-bot-api-secret-token") !== env.SYNC_KEY) return new Response("no", { status: 403 });
        const u = await req.json();
        try { await onUpdate(env, u); } catch (e) { console.log("ERR", e && e.stack || e); }
        return new Response("ok");
      }
      if (url.pathname === "/setup") {
        if (url.searchParams.get("key") !== env.ADMIN_KEY) return new Response("no", { status: 403 });
        await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
        const hook = await tg(env, "setWebhook", { url: url.origin + "/tg", secret_token: env.SYNC_KEY, allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
        await tg(env, "setMyCommands", { commands: CMDS.driver });
        const S = await settings(env);
        const links = BRANCHES.map((b, i) => b + ": https://t.me/" + S["БОТ"] + "?start=b" + (i + 1));
        return new Response(JSON.stringify({ база: "готово", вебхук: hook, посилання: links, адмін: "https://t.me/" + S["БОТ"] + "?start=A" + env.ADMIN_KEY }, null, 2), { headers: { "content-type": "application/json; charset=utf-8" } });
      }
      if (url.pathname.startsWith("/sync/")) {
        if (req.headers.get("x-sync-key") !== env.SYNC_KEY) return new Response("no", { status: 403 });
        return await onSync(env, url, req);
      }
      return new Response("Бот пробігу працює");
    } catch (e) {
      return new Response("error: " + (e && e.message || e), { status: 500 });
    }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(tick(env)); }
};

/* ============================ СИНХРОНІЗАЦІЯ З ТАБЛИЦЕЮ ============================ */
async function bulk(env, table, cols, rows, mode) {
  const per = Math.max(1, Math.floor(90 / cols.length));
  for (let i = 0; i < rows.length; i += per) {
    const part = rows.slice(i, i + per);
    await env.DB.prepare("INSERT " + (mode || "OR REPLACE") + " INTO " + table + "(" + cols.join(",") + ") VALUES " + part.map(() => "(" + cols.map(() => "?").join(",") + ")").join(",")).bind(...part.flat()).run();
  }
}
async function onSync(env, url, req) {
  const json = o => new Response(JSON.stringify(o), { headers: { "content-type": "application/json; charset=utf-8" } });
  if (url.pathname === "/sync/dicts" && req.method === "POST") {
    const b = await req.json();
    if (Array.isArray(b.cars) && b.cars.length) {
      try { await run(env, "ALTER TABLE cars ADD COLUMN hist TEXT"); } catch (e) { /* колонка вже є */ }
      await run(env, "DELETE FROM cars");
      await bulk(env, "cars", ["plate", "branch", "hist"], b.cars.map(c => [String(c.plate), String(c.branch), Array.isArray(c.hist) && c.hist.length ? JSON.stringify(c.hist) : null]));
    }
    if (Array.isArray(b.routes)) {
      await run(env, "DELETE FROM routes");
      if (b.routes.length) await bulk(env, "routes", ["name"], b.routes.map(r => [String(r)]));
    }
    if (b.settings) {
      await run(env, "DELETE FROM settings");
      const rows = Object.keys(b.settings).map(k => [k, String(b.settings[k])]);
      if (rows.length) await bulk(env, "settings", ["k", "v"], rows);
    }
    if (Array.isArray(b.users)) {
      const st = b.users.filter(u => +u.tg_id).map(u => env.DB.prepare("INSERT INTO users(tg_id,name,branch,role,active,created) VALUES(?,?,?,?,?,?) ON CONFLICT(tg_id) DO UPDATE SET name=CASE WHEN excluded.name='' THEN users.name ELSE excluded.name END,branch=excluded.branch,role=excluded.role,active=excluded.active").bind(+u.tg_id, String(u.name || ""), String(u.branch || ""), String(u.role || "driver"), u.active === 0 || u.active === false ? 0 : 1, kyiv().day));
      for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
    }
    return json({ ok: true });
  }
  if (url.pathname === "/sync/pull") {
    const t = +url.searchParams.get("t") || 0, r = +url.searchParams.get("r") || 0;
    await ensureFlags(env);
    const S = await settings(env), y = kyiv().y;
    return json({
      trips: await all(env, "SELECT * FROM trips WHERE rev>? ORDER BY rev LIMIT 300", t),
      refuels: await all(env, "SELECT * FROM refuels WHERE id>? ORDER BY id LIMIT 300", r),
      flags: await all(env, "SELECT * FROM flags WHERE rev>? ORDER BY rev LIMIT 300", +url.searchParams.get("f") || 0),
      users: await all(env, "SELECT tg_id,name,branch,role,active,blocked,created FROM users ORDER BY branch,name"),
      holidays: holidays(y, S).sort(),
      now: kyiv()
    });
  }
  return new Response("not found", { status: 404 });
}

/* ============================ КРОН: РОЗСИЛКИ ============================ */
async function tick(env) {
  await ensureFlags(env);
  const k = kyiv(), S = await settings(env);
  if (!isHoliday(k.day, S)) {
    if (due(k.hm, S["ЧАС_РАНОК"])) await run(env, "INSERT OR IGNORE INTO mail(tg_id,kind,day) SELECT tg_id,'m',? FROM users WHERE role IN ('driver','tech') AND active=1 AND blocked=0 AND branch<>''", k.day);
    for (const [kind, key] of [["e1", "ЧАС_ВЕЧІР_1"], ["e2", "ЧАС_ВЕЧІР_2"]])
      if (due(k.hm, S[key])) await run(env, "INSERT OR IGNORE INTO mail(tg_id,kind,day) SELECT DISTINCT tg_id,?,? FROM trips WHERE day=? AND eve IS NULL AND tg_id IN (SELECT tg_id FROM users WHERE active=1 AND blocked=0)", kind, k.day, k.day);
    if (due(k.hm, S["ЧАС_КЕРІВНИК_РАНОК"])) await run(env, "INSERT OR IGNORE INTO mail(tg_id,kind,day) SELECT tg_id,'g1',? FROM users WHERE role='manager' AND active=1 AND blocked=0", k.day);
    if (due(k.hm, S["ЧАС_КЕРІВНИК_ВЕЧІР"])) await run(env, "INSERT OR IGNORE INTO mail(tg_id,kind,day) SELECT tg_id,'g2',? FROM users WHERE role='manager' AND active=1 AND blocked=0", k.day);
  }
  const jobs = await all(env, "SELECT id,tg_id,kind FROM mail WHERE day=? AND sent=0 ORDER BY id LIMIT 35", k.day);
  const ids = [];
  for (const j of jobs) {
    try { await sendMail(env, j, k.day); } catch (e) { console.log("MAIL", e && e.message); }
    ids.push(j.id);
  }
  if (ids.length) await run(env, "UPDATE mail SET sent=1 WHERE id IN (" + ids.map(() => "?").join(",") + ")", ...ids);
  if (jobs.length < 35) { try { await sendQueue(env, 35 - jobs.length); } catch (e) { console.log("BCAST", e && e.message); } }
}

async function sendMail(env, j, day) {
  const u = await getUser(env, j.tg_id);
  if (!u || !u.active || u.blocked) return;
  if (j.kind === "m") {
    if (needName(u)) return askName(env, u, "👋 Ми оновили бота.\n");
    const has = await one(env, "SELECT 1 x FROM trips WHERE tg_id=? AND day=?", u.tg_id, day);
    const sk = await one(env, "SELECT 1 x FROM skips WHERE tg_id=? AND day=?", u.tg_id, day);
    if (has || sk) return;
    return askCar(env, u, day, true);
  }
  if (j.kind === "e1" || j.kind === "e2") {
    const t = await one(env, "SELECT * FROM trips WHERE tg_id=? AND day=? AND eve IS NULL ORDER BY id LIMIT 1", u.tg_id, day);
    if (!t) return;
    const head = j.kind === "e2" ? "❗❗❗ПОВТОРНЕ НАГАДУВАННЯ❗❗❗\nНе забудьте внести показники\n\n" : "";
    return send(env, u.tg_id, head + "🌙 <b>" + esc(u.name) + "</b>, внесіть вечірній одометр\n🚗 " + esc(t.plate) + " · " + esc(t.route) + "\n🔢 Ранок: <b>" + fmt(t.morn) + " км</b>", [[B("🏁 Внести показник", "ye:" + t.id)]]);
  }
  if (j.kind === "g1") {
    const bi = BRANCHES.indexOf(u.branch);
    if (bi < 0) return;
    const k = kyiv();
    return send(env, u.tg_id, shortText(u.branch, await branchData(env, u.branch, day), day, k.hm), [[B("📄 Детальна інформація", "dt:" + bi)]]);
  }
  if (j.kind === "g2") {
    const open = await all(env, "SELECT id,plate,driver FROM trips WHERE day=? AND branch=? AND eve IS NULL ORDER BY plate", day, u.branch);
    if (!open.length) return;
    return send(env, u.tg_id, "🌙 <b>Не внесено вечір (" + esc(u.branch) + ")</b>\n" + open.map(t => "▫️ " + esc(t.plate) + " · " + esc(t.driver)).join("\n"));
  }
}

/* ============================ ОНОВЛЕННЯ TELEGRAM ============================ */
async function onUpdate(env, u) {
  await ensureFlags(env);
  if (u.callback_query) return onCallback(env, u.callback_query);
  const m = u.message;
  if (!m || !m.from || m.chat.type !== "private") return;
  const id = m.from.id, text = (m.text || "").trim();
  if (text.startsWith("/start")) return onStart(env, m, text.split(/\s+/)[1] || "");
  const user = await getUser(env, id);
  if (!user) return send(env, id, "👋 Щоб почати, відкрийте посилання від керівника філії.");
  if (!user.active) return send(env, id, "⛔ Ваш доступ вимкнено. Зверніться до керівника.");
  if (user.blocked) await run(env, "UPDATE users SET blocked=0 WHERE tg_id=?", id);
  try { await ensureCmds(env, user); } catch (e) { console.log("CMDS", e && e.message); }
  const st = await getState(env, id);
  if (needName(user)) { if (st.step === "reg_name") return regName(env, user, text); return askName(env, user); }
  if (text === "/menu") { await clearState(env, id); return showMenu(env, user); }
  if (text === "/month") return showMonth(env, user);
  if (text === "/today") return showToday(env, user);
  if (text === "/flags") return flagsMenu(env, user);
  if (text === "/admin") return showAdmin(env, user);
  const f = text.match(/^\/f(\d+)$/);
  if (f) return showPhotos(env, user, +f[1]);
  return onStep(env, user, st, m, text);
}

async function onStart(env, m, payload) {
  const id = m.from.id, S = await settings(env);
  let user = await getUser(env, id);
  let branch = "", role = "";
  const mb = payload.match(/^b(\d{1,2})$/);
  if (mb && BRANCHES[+mb[1] - 1]) { branch = BRANCHES[+mb[1] - 1]; role = "driver"; }
  else if (payload && payload === "A" + env.ADMIN_KEY) role = "admin";
  if (role) {
    if (!user) await run(env, "INSERT INTO users(tg_id,name,branch,role,active,created) VALUES(?,?,?,?,1,?)", id, "", branch, role, kyiv().day);
    else if (role === "admin") await run(env, "UPDATE users SET role='admin', active=1 WHERE tg_id=?", id);
    else if (isDrv(user)) await run(env, "UPDATE users SET branch=?, active=1 WHERE tg_id=?", branch, id);
    user = await getUser(env, id);
    if (needName(user)) {
      await setState(env, id, "reg_name", {});
      return send(env, id, "👋 <b>Вітаємо!</b>" + (branch ? "\n🏭 Філія: <b>" + branch + "</b>" : "") + "\n\n✍️ Напишіть ваше прізвище та імʼя.");
    }
    return showMenu(env, user, role === "admin" ? "✅ Вам надано права адміністратора." : "✅ Філію змінено: <b>" + branch + "</b>");
  }
  if (!user) return send(env, id, "👋 Щоб почати, відкрийте посилання від керівника філії.");
  if (needName(user)) return askName(env, user);
  await clearState(env, id);
  return showMenu(env, user);
}

const needName = u => !u.name || u.name.trim().split(/\s+/).length < 2;
async function askName(env, user, pre) {
  await setState(env, user.tg_id, "reg_name", {});
  return send(env, user.tg_id, (pre || "") + "✍️ Щоб користуватись ботом, напишіть ваше <b>прізвище та імʼя</b> (наприклад: Іваненко Петро).\n\nБез цього бот далі не працює.");
}

async function regName(env, user, text) {
  const name = text.replace(/\s+/g, " ").trim();
  const words = name.split(" ");
  if (name.length > 60 || words.length < 2 || !words.every(w => /^[A-Za-zА-Яа-яІіЇїЄєҐґ'’ʼ-]{2,}$/.test(w))) return send(env, user.tg_id, "✍️ Потрібно написати <b>і прізвище, і імʼя</b> літерами (наприклад: Іваненко Петро). Без цього бот не працює.");
  await run(env, "UPDATE users SET name=? WHERE tg_id=?", name, user.tg_id);
  await clearState(env, user.tg_id);
  user.name = name;
  const S = await settings(env);
  const extra = isDrv(user) ? "\n\n⏰ Щодня о <b>" + S["ЧАС_РАНОК"] + "</b> я надішлю вибір авто. Вечором нагадаю про повернення." : "";
  return showMenu(env, user, "✅ Готово, <b>" + esc(name) + "</b>!" + extra);
}

/* ============================ МЕНЮ ============================ */
async function showMenu(env, user, pre) {
  const id = user.tg_id, k = kyiv(), S = await settings(env);
  const head = pre ? pre + "\n\n" : "";
  if (user.role === "admin") return send(env, id, head + "🛠 <b>Адміністратор</b>", [[B("👥 Користувачі", "adm:users"), B("🔗 Посилання", "adm:links")], [B("📊 Сьогодні (всі філії)", "adm:today")], [B("📢 Повідомлення керівникам", "bc")], [B("✍️ Внести за водія", "pf")], [B("⚠️ Розбіжності", "fl:menu")]]);
  if (user.role === "manager") return send(env, id, head + "👔 <b>Керівник філії " + esc(user.branch) + "</b>\nПоказую виїзди та повернення за день.", [[B("📋 Сьогодні", "mg:today")], [B("📢 Повідомлення водіям", "bc")], [B("✍️ Внести за водія", "pf")], [B("⚠️ Розбіжності", "fl:menu")]]);
  const today = await all(env, "SELECT * FROM trips WHERE tg_id=? AND day=? ORDER BY id", id, k.day);
  const open = await all(env, "SELECT * FROM trips WHERE tg_id=? AND eve IS NULL AND day>=? ORDER BY day,id", id, shiftDay(k.day, -3));
  const skipped = await one(env, "SELECT 1 x FROM skips WHERE tg_id=? AND day=?", id, k.day);
  const rows = [];
  open.forEach(t => rows.push([B("🏁 Повернення · " + t.plate + (t.day !== k.day ? " (" + dayLabel(t.day) + ")" : ""), "ye:" + t.id)]));
  const openToday = open.some(t => t.day === k.day);
  if (!openToday) rows.push([B(today.length ? "🚗 Ще один виїзд" : (skipped ? "🚗 Все ж виїжджаю" : "🚗 Виїзд"), "dep")]);
  if (today.length && S["КНОПКА_ЗАПРАВКИ"] === "ТАК") rows.push([B("⛽ Заправка", "ref")]);
  rows.push([B("📋 Мої поїздки за місяць", "hist")]);
  const body = today.length ? "🚗 Сьогодні поїздок: <b>" + today.length + "</b> (остання: " + esc(today[today.length - 1].plate) + ")" : (skipped ? "🚫 Сьогодні ви не їдете." : "🚗 Сьогодні виїзд ще не внесено.");
  return send(env, id, head + body, rows);
}

async function showMonth(env, user) {
  const k = kyiv(), from = k.day.slice(0, 8) + "01";
  const t = await all(env, "SELECT * FROM trips WHERE tg_id=? AND day>=? ORDER BY day,id", user.tg_id, from);
  if (!t.length) return send(env, user.tg_id, "📋 У цьому місяці поїздок ще немає.");
  let sum = 0;
  const lines = t.map(x => {
    const km = x.eve != null ? x.eve - x.morn : null; if (km != null) sum += km;
    return "▫️ " + dayLabel(x.day) + " · " + esc(x.plate) + " · " + esc(x.route) + " — " + (km != null ? "<b>" + fmt(km) + " км</b>" : "в дорозі");
  });
  lines.push("", "🛣 Разом за місяць: <b>" + fmt(sum) + " км</b>");
  return sendLong(env, user.tg_id, lines);
}

const catOf = r => /^маршрут/i.test(r || "") ? "m" : r === SPECIAL.B ? "b" : "o";
const rshort = r => String(r || "").replace(/^Маршрут\s*/i, "");
const dmyy = x => dmy(x) + "." + x.slice(0, 4);
async function branchData(env, b, day) {
  const cars = (await all(env, "SELECT plate FROM cars WHERE branch=? ORDER BY plate", b)).map(r => r.plate);
  const trips = await all(env, "SELECT * FROM trips WHERE day=? AND branch=? ORDER BY id", day, b);
  const last = {}; trips.forEach(t => { last[t.plate] = t; });            // остання поїздка кожного авто за день
  const d = { m: [], b: [], o: [], base: cars.filter(p => !last[p]), left: Object.keys(last).length };
  Object.keys(last).sort().forEach(p => d[catOf(last[p].route)].push(last[p]));
  d.cars = cars.length + Object.keys(last).filter(p => !cars.includes(p)).length;
  d.nw = (await all(env, "SELECT name FROM users WHERE role IN ('driver','tech') AND active=1 AND branch=? AND tg_id NOT IN (SELECT tg_id FROM trips WHERE day=?) AND tg_id NOT IN (SELECT tg_id FROM skips WHERE day=?) ORDER BY name", b, day, day)).map(r => r.name);
  return d;
}
function shortText(b, d, day, hm) {
  return "🌅 <b>" + esc(b) + "</b> · " + dmyy(day) + "\nстаном на " + hm + "\n\n🚗 Авто у філії: <b>" + d.cars + "</b>\n✅ Виїхали, показник внесено: <b>" + d.left + "</b>\n🛣 На маршрутах: <b>" + d.m.length + "</b>\n🏢 По справах філії: <b>" + d.b.length + "</b>\n🔧 Інше (СТО, Ферма, Переміщення): <b>" + d.o.length + "</b>\n🅿️ Залишились на базі: <b>" + d.base.length + "</b>";
}
const tline = t => "▫️ " + esc(t.plate) + " · " + esc(t.driver) + " · " + esc(rshort(t.route)) + " · " + fmt(t.morn) + (t.eve != null ? " → " + fmt(t.eve) + " км ✅" : " км") + " /f" + t.id;
function detailLines(b, d, day) {
  const L = ["🏭 <b>" + esc(b) + "</b> · " + dmyy(day) + " · детально"];
  [["🛣 <b>На маршрутах", d.m], ["🏢 <b>По справах філії", d.b], ["🔧 <b>Інше (СТО, Ферма, Переміщення)", d.o]].forEach(([h, arr]) => {
    if (!arr.length) return;
    L.push("", h + " (" + arr.length + ")</b>"); arr.forEach(t => L.push(tline(t)));
  });
  L.push("", "🅿️ <b>На базі (" + d.base.length + ")</b>" + (d.base.length ? "\n" + d.base.map(esc).join(", ") : ""));
  if (d.nw.length) L.push("", "⏳ <b>Водії, які ще не вносили (" + d.nw.length + ")</b>\n" + d.nw.map(esc).join(", "));
  L.push("", "✅ — авто вже повернулось. /f… — фото одометра.");
  return L;
}
async function showToday(env, user) {
  if (user.role !== "manager" && user.role !== "admin") return;
  const k = kyiv(), day = k.day;
  if (user.role === "manager") {
    const bi = BRANCHES.indexOf(user.branch);
    return send(env, user.tg_id, shortText(user.branch, await branchData(env, user.branch, day), day, k.hm), bi >= 0 ? [[B("📄 Детальна інформація", "dt:" + bi)]] : undefined);
  }
  const lines = ["📊 <b>Усі філії · " + dmyy(day) + "</b>", "станом на " + k.hm, ""];
  let tc = 0, tl = 0, tb = 0;
  for (const b of BRANCHES) {
    const d = await branchData(env, b, day);
    if (!d.cars) continue;
    tc += d.cars; tl += d.left; tb += d.base.length;
    lines.push("🏭 <b>" + esc(b) + ":</b> виїхало " + d.left + " з " + d.cars + " · маршрути " + d.m.length + " · по справах " + d.b.length + (d.o.length ? " · інше " + d.o.length : "") + " · база " + d.base.length);
  }
  lines.push("", "<b>Разом:</b> виїхало " + tl + " з " + tc + " · база " + tb);
  return send(env, user.tg_id, lines.join("\n"), [[B("📄 Детальна інформація", "dt:all")]]);
}
async function showDetail(env, user, arg) {
  if (user.role !== "manager" && user.role !== "admin") return;
  const day = kyiv().day;
  if (arg === "all") {
    if (user.role !== "admin") return;
    for (const b of BRANCHES) {
      const d = await branchData(env, b, day);
      if (d.cars) await sendLong(env, user.tg_id, detailLines(b, d, day));
    }
    return;
  }
  const b = BRANCHES[+arg];
  if (!b || (user.role === "manager" && b !== user.branch)) return send(env, user.tg_id, "Запис не знайдено.");
  return sendLong(env, user.tg_id, detailLines(b, await branchData(env, b, day), day));
}

/* ============================ РОЗБІЖНОСТІ ============================ */
async function addFlags(env, tripId, items, silent) {
  const t = await one(env, "SELECT * FROM trips WHERE id=?", tripId);
  if (!t) return;
  for (const [kind, info] of items) {
    const r = await run(env, "INSERT OR IGNORE INTO flags(trip_id,day,branch,plate,driver,kind,info,status,rev,created) VALUES(?,?,?,?,?,?,?,'new'," + FREV + ",?)", t.id, t.day, t.branch, t.plate, t.driver, kind, info, kyiv().hm);
    if (!r.meta || r.meta.changes === 0) continue;
    const fid = r.meta.last_row_id || (await one(env, "SELECT id FROM flags WHERE trip_id=? AND kind=?", t.id, kind)).id;
    if (silent) continue;
    const mgrs = await all(env, "SELECT tg_id FROM users WHERE role='manager' AND active=1 AND blocked=0 AND branch=?", t.branch);
    for (const m of mgrs)
      await send(env, m.tg_id, "⚠️ <b>Розбіжність</b> · " + esc(t.branch) + "\n🚗 " + esc(t.plate) + " · " + esc(t.driver) + "\n" + FLABEL[kind] + ": " + esc(info) + "\nФото: /f" + t.id, [[B("✔️ Розібрано", "fx:" + fid)]]);
  }
}

async function flagsMenu(env, user) {
  if (user.role !== "manager" && user.role !== "admin") return;
  return send(env, user.tg_id, "⚠️ <b>Розбіжності" + (user.role === "manager" ? " · " + esc(user.branch) : " · всі філії") + "</b>\nЗа який період показати?", [[B("Сьогодні", "fl:t"), B("7 днів", "fl:w"), B("Цей місяць", "fl:m")]]);
}

async function showFlags(env, user, per) {
  if (user.role !== "manager" && user.role !== "admin") return;
  const k = kyiv(), from = per === "t" ? k.day : per === "w" ? shiftDay(k.day, -6) : k.day.slice(0, 8) + "01";
  const own = user.role === "manager";
  const rows = await all(env, "SELECT * FROM flags WHERE day>=?" + (own ? " AND branch=?" : "") + " ORDER BY branch, day DESC, id DESC LIMIT 60", ...(own ? [from, user.branch] : [from]));
  const title = per === "t" ? "сьогодні" : per === "w" ? "7 днів" : "цей місяць";
  if (!rows.length) return send(env, user.tg_id, "✅ Розбіжностей немає (" + title + ").");
  const lines = ["⚠️ <b>Розбіжності · " + title + "</b> (" + rows.length + ")"], btn = [];
  let br = null;
  rows.forEach(x => {
    if (!own && x.branch !== br) { br = x.branch; lines.push("", "🏭 <b>" + esc(br) + "</b>"); }
    lines.push((x.status === "done" ? "✔️ " : "⚠️ ") + dmy(x.day) + " · " + esc(x.plate) + " · " + esc(x.driver) + "\n    " + FLABEL[x.kind] + ": " + esc(x.info) + " /f" + x.trip_id);
    if (x.status !== "done" && btn.length < 10) btn.push([B("✔️ Розібрано · " + x.plate + " " + dmy(x.day), "fx:" + x.id)]);
  });
  lines.push("", "✔️ — розібрано, ⚠️ — нове. Фото: натисніть /f…");
  return sendLong(env, user.tg_id, lines, btn.length ? btn : undefined);
}

async function showPhotos(env, user, id) {
  if (user.role !== "manager" && user.role !== "admin") return;
  const t = await one(env, "SELECT * FROM trips WHERE id=?", id);
  if (!t || (user.role === "manager" && t.branch !== user.branch)) return send(env, user.tg_id, "Запис не знайдено.");
  const cap = e => esc(t.plate) + " · " + esc(t.driver) + " · " + e;
  for (const [ph, label, val] of [[t.morn_photo, "ранок", t.morn], [t.eve_photo, "вечір", t.eve]]) {
    if (ph && ph !== "skip") await tg(env, "sendPhoto", { chat_id: user.tg_id, photo: ph, caption: cap(label + " " + fmt(val) + " км") });
    else if (val != null) await send(env, user.tg_id, "📷 " + label + ": " + fmt(val) + " км — без фото");
  }
}

async function showAdmin(env, user) {
  if (user.role !== "admin") return;
  return showMenu(env, user);
}

/* ===================== ВНЕСЕННЯ КЕРІВНИКОМ ЗА ВОДІЯ ===================== */
async function pfCars(env, user, branch) {
  const cars = (await all(env, "SELECT plate FROM cars WHERE branch=? ORDER BY plate", branch)).map(r => r.plate);
  if (!cars.length) return send(env, user.tg_id, "🚗 Для філії «" + esc(branch) + "» немає списку авто.");
  const op = new Set((await all(env, "SELECT plate FROM trips WHERE branch=? AND eve IS NULL AND day>=?", branch, shiftDay(kyiv().day, -3))).map(r => r.plate));
  await setState(env, user.tg_id, "mcar", { branch, list: cars });
  const items = cars.map((p, i) => kc(i + 1) + " " + esc(p) + (op.has(p) ? " 🚚" : ""));
  return send(env, user.tg_id, "✍️ <b>Внести за водія · " + esc(branch) + "</b>\nНадішліть номер авто:\n\n" + twoCols(items) + "\n\n🚚 — в дорозі (буде внесено повернення)");
}

/* ============================ ВИЇЗД ============================ */
async function askCar(env, user, day, morning) {
  const cars = (await all(env, "SELECT plate FROM cars WHERE branch=? ORDER BY plate", user.branch)).map(r => r.plate);
  if (!cars.length) return send(env, user.tg_id, "🚗 Для вашої філії ще немає списку авто. Зверніться до керівника.");
  await setState(env, user.tg_id, "car", { day, list: cars });
  let warn = "";
  const old = await one(env, "SELECT id,plate,day FROM trips WHERE tg_id=? AND eve IS NULL AND day<? ORDER BY day DESC LIMIT 1", user.tg_id, day);
  if (old) warn = "\n\n⚠️ Не внесено вечірній одометр за " + dayLabel(old.day) + " (" + esc(old.plate) + ")";
  const items = cars.map((p, i) => kc(i + 1) + " " + esc(p));
  const kb = [[B("🚫 Сьогодні не їду", "skip")]];
  if (old) kb.unshift([B("🏁 Внести вчорашній вечір", "ye:" + old.id)]);
  return send(env, user.tg_id, (morning ? "☀️ <b>Доброго ранку, " + esc(user.name) + "!</b>\n" : "") + "🚗 Оберіть авто — надішліть його номер:\n\n" + twoCols(items) + warn, kb);
}

async function onStep(env, user, st, m, text) {
  const id = user.tg_id, d = st.data;
  const mgOk = (user.role === "manager" || user.role === "admin") && (st.step === "mcar" || st.step === "bc_t" || d.mg);
  if (!isDrv(user) && !mgOk) return showMenu(env, user);
  switch (st.step) {
    case "bc_t": {
      if (!text || text.startsWith("/") || text.length > 1000) return send(env, id, "✍️ Напишіть текст повідомлення до 1000 символів (без команд).");
      const n = (await rcpts(env, user)).length;
      await setState(env, id, "bc_p", { text });
      return send(env, id, "👀 <b>Перегляд</b>\nОтримувачів: <b>" + n + "</b>" + (user.role === "manager" ? " (водії та техніки філії " + esc(user.branch) + ")" : " (керівники)") + "\n\n" + bcBody(user, text), [[B("✅ Надіслати", "bs"), B("✏️ Змінити", "be")], [B("❌ Скасувати", "bx")]]);
    }
    case "mcar": {
      const n = parseInt(text, 10);
      if (!/^\d{1,3}$/.test(text) || !(n >= 1 && n <= d.list.length)) return send(env, id, "🔢 Надішліть номер зі списку (від 1 до " + d.list.length + ").");
      const plate = d.list[n - 1], day = kyiv().day;
      const op = await one(env, "SELECT * FROM trips WHERE plate=? AND eve IS NULL AND day>=? ORDER BY day DESC,id DESC LIMIT 1", plate, shiftDay(day, -3));
      if (op) {
        await setState(env, id, "odo_e", { tid: op.id, morn: op.morn, plate, day: op.day, mg: 1, branch: d.branch });
        return send(env, id, "🏁 <b>" + esc(plate) + "</b> · " + esc(op.driver) + " · " + dayLabel(op.day) + "\n🔢 Ранок: <b>" + fmt(op.morn) + " км</b>\n\nНадішліть вечірній показник одометра:");
      }
      await setState(env, id, "route", { day, plate, mg: 1, branch: d.branch });
      return askRoute(env, id, plate);
    }
    case "car": {
      const n = parseInt(text, 10);
      if (!/^\d{1,3}$/.test(text) || !(n >= 1 && n <= d.list.length)) return send(env, id, "🔢 Надішліть номер зі списку (від 1 до " + d.list.length + ").");
      const plate = d.list[n - 1], day = kyiv().day;
      const ex = await one(env, "SELECT * FROM trips WHERE day=? AND plate=? AND eve IS NULL", day, plate);
      if (ex) {
        if (ex.tg_id === id) { await clearState(env, id); return showMenu(env, user, "ℹ️ " + esc(plate) + " вже в дорозі. Спочатку внесіть повернення."); }
        await setState(env, id, "tk_ask", { day, plate, tid: ex.id, morn: ex.morn });
        return send(env, id, "⚠️ <b>" + esc(plate) + "</b> за записом ще в дорозі: " + esc(ex.driver) + " (ранок " + fmt(ex.morn) + " км). Схоже, повернення не внесено.\n\nЯкщо ви зараз приймаєте це авто, натисніть «Прийняти авто» і внесіть поточний показник одометра з фото. Цим показником буде закрито попередню поїздку, а керівник побачить позначку.", [[B("✅ Прийняти авто", "tk")], [B("↩️ Інше авто", "dep")]]);
      }
      await setState(env, id, "route", { day, plate });
      return askRoute(env, id, plate);
    }
    case "route": {
      // приймаємо 12,5 / 12.5 / 12 5 / №12,5 / «маршрут 34,5» — однаково
      const t = text.toLowerCase().replace(/маршрут/g, "").replace(/[№#]/g, "").replace(/[\s]+/g, "").replace(/[,.،·]/g, ".");
      if (!/^\d{1,3}(\.\d{1,2})?$/.test(t)) return send(env, id, "🛣 Надішліть лише цифру маршруту (наприклад 12 або 34,5) або оберіть один з варіантів нижче.", routeKb());
      const key = x => { const m = String(x).replace(/[,،·]/g, ".").match(/(\d+(?:\.\d+)?)\s*$/); return m ? String(parseFloat(m[1])) : ""; };
      const want = key(t), list = await all(env, "SELECT name FROM routes");
      let name = "Маршрут №" + t.replace(".", ",");
      if (list.length) {
        const hit = list.find(r => key(r.name) === want && /^маршрут/i.test(r.name));
        if (!hit) return send(env, id, "❌ Маршруту «" + esc(name) + "» немає у списку. Перевірте номер.", routeKb());
        name = hit.name;
      }
      return afterRoute(env, user, d, name);
    }
    case "tk_o": {
      const v = parseOdo(text);
      if (v == null) return send(env, id, "🔢 Надішліть показник одометра цифрами.");
      if (v < d.morn) return send(env, id, "⚠️ Показник менший за ранковий попереднього водія (" + fmt(d.morn) + " км). Перевірте і надішліть число ще раз.");
      await setState(env, id, "ph_t", { ...d, tkodo: v });
      return send(env, id, PHOTO_TXT, await photoKb(env));
    }
    case "odo_m": {
      const v = parseOdo(text);
      if (v == null) return send(env, id, "🔢 Надішліть показник одометра цифрами (наприклад 162607).");
      if (d.prev != null && v < d.prev && !d.force) {
        await setState(env, id, "odo_m", { ...d, pending: v });
        return send(env, id, "⚠️ <b>" + fmt(v) + " км</b> менше за вчорашній вечір (" + fmt(d.prev) + " км). Якщо все правильно — підтвердіть.", [[B("✅ Так, саме так", "force")]]);
      }
      return acceptMorn(env, user, d, v);
    }
    case "ph_m": case "ph_e": case "ph_t": {
      if (m.photo && m.photo.length) {
        const fid = m.photo[m.photo.length - 1].file_id;
        await tg(env, "deleteMessage", { chat_id: id, message_id: m.message_id });
        return st.step === "ph_m" ? createTrip(env, user, d, fid) : st.step === "ph_t" ? takeOver(env, user, d, fid) : closeTrip(env, user, d, fid);
      }
      return send(env, id, PHOTO_TXT, await photoKb(env));
    }
    case "odo_e": {
      const v = parseOdo(text);
      if (v == null) return send(env, id, "🔢 Надішліть показник одометра цифрами.");
      if (v < d.morn && !d.force) {
        await setState(env, id, "odo_e", { ...d, pending: v });
        return send(env, id, "⚠️ Вечірній показник <b>" + fmt(v) + " км</b> менший за ранковий (" + fmt(d.morn) + " км). Якщо все правильно — підтвердіть, керівник побачить цю розбіжність. Якщо помилились — надішліть число ще раз.", [[B("✅ Так, саме так", "force")]]);
      }
      if (v - d.morn > 1500 && !d.force) {
        await setState(env, id, "odo_e", { ...d, pending: v });
        return send(env, id, "⚠️ Пробіг <b>" + fmt(v - d.morn) + " км</b> за день — це багато. Якщо все правильно — підтвердіть.", [[B("✅ Так, саме так", "force")]]);
      }
      return acceptEve(env, user, d, v);
    }
    case "ref_l": {
      const l = parseFloat(text.replace(",", "."));
      if (!(l > 0 && l <= 300)) return send(env, id, "⛽ Надішліть кількість літрів числом (наприклад 45,5).");
      await setState(env, id, "ref_p", { ...d, litres: Math.round(l * 100) / 100 });
      return send(env, id, "⛽ <b>" + String(l).replace(".", ",") + " л</b>. Як оплачено?", [[B("⛽ АЗС", "pay:A"), B("💵 Готівка", "pay:C")]]);
    }
    default: {
      return showMenu(env, user);
    }
  }
}

const routeKb = () => [[B("🐄 ФЕРМА", "r:F"), B("🔄 Переміщення", "r:M")], [B("🏢 По справах філії", "r:B"), B("🔧 СТО", "r:S")]];
const askRoute = (env, id, plate) => send(env, id, "🚗 <b>" + esc(plate) + "</b>\n\n🛣 Введіть та відправте номер маршруту або один з варіантів нижче:", routeKb());

async function afterRoute(env, user, d, route) {
  // «Попередній» одометр = вечірній показник за найближчу дату ДО дня виїзду: з бота або з журналу «Автопарку» (що свіжіше)
  const prevRow = await one(env, "SELECT eve, day FROM trips WHERE plate=? AND eve IS NOT NULL AND day<=? ORDER BY day DESC,id DESC LIMIT 1", d.plate, d.day);
  let prev = prevRow ? prevRow.eve : null, prevDay = prevRow ? prevRow.day : null;
  const cr = await one(env, "SELECT hist FROM cars WHERE plate=? AND hist IS NOT NULL LIMIT 1", d.plate);
  if (cr) {
    try {
      const h = JSON.parse(cr.hist).filter(x => x[0] < d.day).sort((a, b) => (a[0] < b[0] ? 1 : -1))[0];
      if (h && (!prevDay || h[0] > prevDay)) { prev = h[1]; prevDay = h[0]; }
    } catch (e) { /* історія пошкоджена — просто без підказки */ }
  }
  await setState(env, user.tg_id, "odo_m", { ...d, route, prev, prevDay });
  const kb = prev != null ? [[B("✅ Пробіг вірний", "ok")]] : undefined;
  const dm = x => x.slice(8, 10) + "." + x.slice(5, 7);
  const hint = prev == null ? ": надішліть число."
    : (prevDay === d.day ? "\nОстаннє повернення сьогодні: <b>" + fmt(prev) + " км</b>"
    : prevDay === shiftDay(d.day, -1) ? "\nВчора ввечері: <b>" + fmt(prev) + " км</b>"
      : "\n⚠️ Вчорашнього запису немає. Останній запис — за <b>" + dm(prevDay) + "</b>: <b>" + fmt(prev) + " км</b>") + "\nЯкщо збігається — натисніть кнопку, інакше надішліть число.";
  return send(env, user.tg_id, "🚗 <b>" + esc(d.plate) + "</b> · " + esc(route) + "\n\n🔢 Одометр зранку" + hint, kb);
}

async function acceptMorn(env, user, d, v) {
  const note = d.prev != null && v !== d.prev ? "розрив " + (v - d.prev > 0 ? "+" : "") + (v - d.prev) + " км до вчорашнього вечора" : "";
  if (d.mg) return createTrip(env, user, { ...d, morn: v, note }, "skip");
  if (d.tk && v === d.tk.odo) return createTrip(env, user, { ...d, morn: v, note }, d.tk.photo);
  await setState(env, user.tg_id, "ph_m", { ...d, morn: v, note });
  return send(env, user.tg_id, PHOTO_TXT, await photoKb(env));
}

async function createTrip(env, user, d, photo) {
  const id = user.tg_id, k = kyiv();
  const r = await run(env, "INSERT INTO trips(day,plate,tg_id,driver,branch,route,morn,morn_photo,morn_at,note,rev) SELECT ?,?,?,?,?,?,?,?,?,?," + REV + " WHERE NOT EXISTS (SELECT 1 FROM trips WHERE day=? AND plate=? AND eve IS NULL)", d.day, d.plate, id, d.mg ? user.name + " (керівник)" : user.name, d.mg ? d.branch : user.branch, d.route, d.morn, photo, k.hm, d.mg ? ("виїзд внесено керівником " + user.name + (d.note ? "; " + d.note : "")) : (d.note || ""), d.day, d.plate);
  await clearState(env, id);
  if (!r.meta || r.meta.changes === 0) return send(env, id, "⚠️ Це авто вже в дорозі. Оберіть інше: /menu");
  const tripId = r.meta.last_row_id || (await one(env, "SELECT MAX(id) id FROM trips WHERE day=? AND plate=?", d.day, d.plate)).id;
  const fl = [];
  if (d.prev != null && d.morn !== d.prev) fl.push(["gap", "ранок " + fmt(d.morn) + " км, а " + (d.prevDay === d.day ? "після попередньої поїздки сьогодні" : d.prevDay === shiftDay(d.day, -1) ? "вчора ввечері" : "ввечері " + dmy(d.prevDay)) + " було " + fmt(d.prev) + " км (різниця " + (d.morn - d.prev > 0 ? "+" : "") + fmt(d.morn - d.prev) + " км)"]);
  if (d.mg) {
    if (fl.length) await addFlags(env, tripId, fl, true);
    return send(env, id, "✅ <b>Виїзд внесено за водія</b>\n🚗 " + esc(d.plate) + " · " + esc(d.route) + "\n🔢 Ранок: <b>" + fmt(d.morn) + " км</b>", [[B("✍️ Внести ще", "pf")]]);
  }
  if (photo === "skip") fl.push(["nm", "водій обрав «Без фото»"]);
  if (fl.length) await addFlags(env, tripId, fl);
  let txt = "🚚 <b>Щасливої дороги!</b>\n🚗 " + esc(d.plate) + " · " + esc(d.route) + "\n🔢 Ранок: <b>" + fmt(d.morn) + " км</b>";
  if (d.note) txt += "\n\n⚠️ Увага: " + esc(d.note) + ". Керівник це бачить.";
  txt += "\n\n🏁 Коли повернетесь (хоч через годину) — натисніть кнопку «Повернувся» і внесіть показник. Якщо забудете, бот нагадає ввечері.";
  const S = await settings(env);
  const kb = [[B("🏁 Повернувся: внести показник", "ye:" + tripId)]];
  if (S["КНОПКА_ЗАПРАВКИ"] === "ТАК") kb.push([B("⛽ Заправка", "ref")]);
  await send(env, id, txt, kb);
  if (d.route === SPECIAL.S) {
    // «Технік» = працівник складу з правами водія: це той самий водій, окремих сповіщень про СТО він не отримує
  }
}

/* ============================ ПОВІДОМЛЕННЯ (розсилка) ============================ */
async function rcpts(env, user) {
  if (user.role === "admin") return all(env, "SELECT tg_id FROM users WHERE role='manager' AND active=1 AND blocked=0");
  return all(env, "SELECT tg_id FROM users WHERE role IN ('driver','tech') AND active=1 AND blocked=0 AND branch=?", user.branch);
}
const bcBody = (user, text) => user.role === "admin"
  ? "📢 <b>Повідомлення від адміністрації</b>\n\n" + esc(text)
  : "📢 <b>Повідомлення від керівника · " + esc(user.branch) + "</b>\n\n" + esc(text) + "\n\n— " + esc(user.name);
async function bcStart(env, user) {
  if (user.role !== "manager" && user.role !== "admin") return;
  const n = (await rcpts(env, user)).length;
  await setState(env, user.tg_id, "bc_t", {});
  return send(env, user.tg_id, "✍️ Напишіть текст повідомлення для " + (user.role === "admin" ? "<b>керівників</b>" : "водіїв і техніків філії <b>" + esc(user.branch) + "</b>") + " (" + n + " осіб).\nДо 1000 символів, одним повідомленням.");
}
async function bcSend(env, user, text) {
  const list = await rcpts(env, user);
  if (!list.length) { await clearState(env, user.tg_id); return send(env, user.tg_id, "ℹ️ Немає кому надсилати."); }
  const body = bcBody(user, text);
  const r = await run(env, "INSERT INTO bcast(sender,body,n,done,created) VALUES(?,?,?,0,?)", user.tg_id, body, list.length, kyiv().day + " " + kyiv().hm);
  const bid = r.meta.last_row_id || (await one(env, "SELECT MAX(id) id FROM bcast")).id;
  if (user.role === "admin") await run(env, "INSERT INTO bqueue(bc_id,tg_id) SELECT ?,tg_id FROM users WHERE role='manager' AND active=1 AND blocked=0", bid);
  else await run(env, "INSERT INTO bqueue(bc_id,tg_id) SELECT ?,tg_id FROM users WHERE role IN ('driver','tech') AND active=1 AND blocked=0 AND branch=?", bid, user.branch);
  await clearState(env, user.tg_id);
  return send(env, user.tg_id, "✅ <b>Поставлено в чергу:</b> " + list.length + ". Доставка займає до кількох хвилин, підсумок пришлю сюди.");
}
// викликається кроном: відправляє чергу порціями (ліміт підзапитів Cloudflare)
async function sendQueue(env, limit) {
  const rows = await all(env, "SELECT q.id, q.tg_id, q.bc_id, b.body FROM bqueue q JOIN bcast b ON b.id=q.bc_id WHERE q.sent=0 ORDER BY q.id LIMIT ?", limit);
  if (!rows.length) return;
  const okIds = [], badIds = [], bcs = new Set();
  for (const x of rows) {
    const j = await tg(env, "sendMessage", { chat_id: x.tg_id, text: x.body, parse_mode: "HTML", disable_web_page_preview: true });
    (j.ok ? okIds : badIds).push(x.id); bcs.add(x.bc_id);
    if (!j.ok && j.error_code === 403) await run(env, "UPDATE users SET blocked=1 WHERE tg_id=?", x.tg_id);
  }
  if (okIds.length) await run(env, "UPDATE bqueue SET sent=1, ok=1 WHERE id IN (" + okIds.map(() => "?").join(",") + ")", ...okIds);
  if (badIds.length) await run(env, "UPDATE bqueue SET sent=1, ok=0 WHERE id IN (" + badIds.map(() => "?").join(",") + ")", ...badIds);
  for (const bid of bcs) {
    const st = await one(env, "SELECT COUNT(*) c, SUM(CASE WHEN sent=0 THEN 1 ELSE 0 END) rest, SUM(ok) ok FROM bqueue WHERE bc_id=?", bid);
    if (st && !st.rest) {
      const b = await one(env, "SELECT sender, done FROM bcast WHERE id=?", bid);
      if (b && !b.done) {
        await run(env, "UPDATE bcast SET done=1 WHERE id=?", bid);
        await send(env, b.sender, "📬 <b>Розсилку завершено.</b> Доставлено: <b>" + (st.ok || 0) + "</b> з " + st.c + "." + (st.c - (st.ok || 0) ? "\nНе доставлено: <b>" + (st.c - (st.ok || 0)) + "</b> (заблокували бота або не відкривали його)." : ""));
      }
    }
  }
}

/* ===================== ПРИЙНЯТТЯ АВТО (попередній водій не вніс повернення) ===================== */
async function takeOver(env, user, d, photo) {
  const id = user.tg_id, k = kyiv();
  const r = await run(env, "UPDATE trips SET eve=?, eve_photo=?, eve_at=?, rev=" + REV + " WHERE id=? AND eve IS NULL", d.tkodo, photo, k.hm, d.tid);
  if (!r.meta || r.meta.changes === 0) { await clearState(env, id); return showMenu(env, user, "ℹ️ Це авто вже здане. Натисніть «🚗 Виїзд» і оберіть його ще раз."); }
  const old = await one(env, "SELECT * FROM trips WHERE id=?", d.tid);
  const fl = [["tk", esc0(old.driver) + " не вніс повернення; авто прийняв " + user.name + ", показник " + fmt(d.tkodo) + " км (ранок " + fmt(d.morn) + " км)"]];
  if (photo === "skip") fl.push(["ne", "без фото при прийнятті авто"]);
  await addFlags(env, d.tid, fl);
  if (old.tg_id && old.tg_id !== id) await send(env, old.tg_id, "ℹ️ Повернення авто <b>" + esc(old.plate) + "</b> закрито за вас: водій " + esc(user.name) + " прийняв авто з показником <b>" + fmt(d.tkodo) + " км</b>. Якщо це помилка, повідомте керівника.");
  await setState(env, id, "route", { day: d.day, plate: d.plate, tk: { odo: d.tkodo, photo } });
  await send(env, id, "✅ Показник <b>" + fmt(d.tkodo) + " км</b> записано, попередню поїздку закрито.");
  return askRoute(env, id, d.plate);
}
const esc0 = x => String(x || "");

/* ============================ ПОВЕРНЕННЯ ============================ */
async function startEve(env, user, tid) {
  const t = await one(env, "SELECT * FROM trips WHERE id=?", tid);
  if (!t || t.tg_id !== user.tg_id) return send(env, user.tg_id, "Запис не знайдено.");
  if (t.eve != null) { await clearState(env, user.tg_id); return showMenu(env, user, "ℹ️ Повернення вже внесено."); }
  await setState(env, user.tg_id, "odo_e", { tid, morn: t.morn, plate: t.plate, day: t.day });
  return send(env, user.tg_id, "🏁 <b>" + esc(t.plate) + "</b> · " + dayLabel(t.day) + "\n🔢 Ранок: <b>" + fmt(t.morn) + " км</b>\n\nНадішліть показник одометра зараз:");
}
async function acceptEve(env, user, d, v) {
  if (d.mg) return closeTrip(env, user, { ...d, eve: v }, "skip");
  await setState(env, user.tg_id, "ph_e", { ...d, eve: v });
  return send(env, user.tg_id, PHOTO_TXT, await photoKb(env));
}
async function closeTrip(env, user, d, photo) {
  const id = user.tg_id, k = kyiv();
  const r = d.mg ? await run(env, "UPDATE trips SET eve=?, eve_photo=?, eve_at=?, rev=" + REV + " WHERE id=? AND eve IS NULL", d.eve, photo, k.hm, d.tid)
    : await run(env, "UPDATE trips SET eve=?, eve_photo=?, eve_at=?, rev=" + REV + " WHERE id=? AND eve IS NULL AND tg_id=?", d.eve, photo, k.hm, d.tid, id);
  await clearState(env, id);
  if (!r.meta || r.meta.changes === 0) return showMenu(env, user, "ℹ️ Повернення вже було внесено.");
  const fl = [];
  if (d.eve < d.morn) fl.push(["rev", fmt(d.morn) + " → " + fmt(d.eve) + " км"]);
  if (d.mg) {
    await run(env, "UPDATE trips SET note=TRIM(COALESCE(note,'') || CASE WHEN COALESCE(note,'')='' THEN '' ELSE '; ' END || ?), rev=" + REV + " WHERE id=?", "повернення внесено керівником " + user.name, d.tid);
    if (fl.length) await addFlags(env, d.tid, fl, true);
    return send(env, id, "✅ <b>Повернення внесено за водія</b>\n🚗 " + esc(d.plate) + "\n🛣 Пробіг за день: <b>" + fmt(d.eve - d.morn) + " км</b>", [[B("✍️ Внести ще", "pf")]]);
  }
  if (photo === "skip") fl.push(["ne", "водій обрав «Без фото»"]);
  if (fl.length) await addFlags(env, d.tid, fl);
  const m = await one(env, "SELECT COALESCE(SUM(eve-morn),0) s FROM trips WHERE tg_id=? AND eve IS NOT NULL AND day>=?", id, k.day.slice(0, 8) + "01");
  return send(env, id, "✅ <b>Записано!</b>\n🚗 " + esc(d.plate) + "\n🛣 Пробіг за день: <b>" + fmt(d.eve - d.morn) + " км</b>\n📅 За місяць: <b>" + fmt(m.s) + " км</b>\n\nДякуємо, " + (k.hm < "17:00" ? "гарного дня! ☀️" : "гарного вечора! 🌙"));
}

/* ============================ КНОПКИ ============================ */
async function onCallback(env, cq) {
  const id = cq.from.id, data = cq.data || "", msg = cq.message;
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  const user = await getUser(env, id);
  if (!user || !user.active) return;
  if (needName(user)) { if (msg) await tg(env, "editMessageReplyMarkup", { chat_id: id, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }); return askName(env, user); }
  if (msg && !data.startsWith("fx:")) await tg(env, "editMessageReplyMarkup", { chat_id: id, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } });
  const st = await getState(env, id), d = st.data, [a, arg] = data.split(":");
  const stale = () => send(env, id, "ℹ️ Ця кнопка вже неактуальна. Натисніть /menu");
  switch (a) {
    case "dep": return askCar(env, user, kyiv().day, false);
    case "skip": await run(env, "INSERT OR IGNORE INTO skips(tg_id,day) VALUES(?,?)", id, kyiv().day); await clearState(env, id); return send(env, id, "🚫 Добре, сьогодні без виїзду. Гарного дня!");
    case "r": if (st.step !== "route") return stale(); return afterRoute(env, user, d, SPECIAL[arg]);
    case "ok": if (st.step !== "odo_m") return stale(); return acceptMorn(env, user, d, d.prev);
    case "force":
      if (st.step === "odo_m" && d.pending) return acceptMorn(env, user, { ...d, force: true }, d.pending);
      if (st.step === "odo_e" && d.pending) return acceptEve(env, user, { ...d, force: true }, d.pending);
      return stale();
    case "np": if (st.step !== "ph_m" && st.step !== "ph_e" && st.step !== "ph_t") return stale(); if ((await settings(env))["ФОТО_ОБОВЯЗКОВЕ"] === "ТАК") return send(env, id, PHOTO_TXT, await photoKb(env)); if (st.step === "ph_m") return createTrip(env, user, d, "skip"); if (st.step === "ph_t") return takeOver(env, user, d, "skip"); if (st.step === "ph_e") return closeTrip(env, user, d, "skip"); return stale();
    case "tk":
      if (st.step !== "tk_ask") return stale();
      await setState(env, id, "tk_o", d);
      return send(env, id, "🔢 <b>" + esc(d.plate) + "</b>\nНадішліть поточний показник одометра (ранок попереднього водія: " + fmt(d.morn) + " км):");
    case "ye": return startEve(env, user, +arg);
    case "ref": {
      const t = await one(env, "SELECT * FROM trips WHERE tg_id=? AND day=? ORDER BY id DESC LIMIT 1", id, kyiv().day);
      if (!t) return send(env, id, "Спочатку внесіть виїзд: /menu");
      await setState(env, id, "ref_l", { plate: t.plate });
      return send(env, id, "⛽ <b>" + esc(t.plate) + "</b>\nСкільки літрів заправлено? Надішліть число.");
    }
    case "pay": {
      if (st.step !== "ref_p") return stale();
      const k = kyiv(), pay = arg === "A" ? "АЗС" : "Готівка";
      await run(env, "INSERT INTO refuels(day,plate,tg_id,driver,branch,litres,pay,at) VALUES(?,?,?,?,?,?,?,?)", k.day, d.plate, id, user.name, user.branch, d.litres, pay, k.hm);
      await clearState(env, id);
      return send(env, id, "✅ Заправку записано: <b>" + String(d.litres).replace(".", ",") + " л</b> (" + pay + ")");
    }
    case "pf": {
      if (user.role !== "manager" && user.role !== "admin") return;
      if (user.role === "manager") return pfCars(env, user, user.branch);
      return send(env, id, "✍️ <b>Внести за водія</b>\nОберіть філію:", BRANCHES.map((b, i) => [B(b, "pb:" + i)]));
    }
    case "pb": if (user.role !== "admin" || !BRANCHES[+arg]) return; return pfCars(env, user, BRANCHES[+arg]);
    case "hist": return showMonth(env, user);
    case "mg": return showToday(env, user);
    case "dt": return showDetail(env, user, arg);
    case "bc": return bcStart(env, user);
    case "be": if (st.step !== "bc_p") return stale(); return bcStart(env, user);
    case "bx": await clearState(env, id); return showMenu(env, user, "❌ Скасовано.");
    case "bs": if (st.step !== "bc_p" || (user.role !== "manager" && user.role !== "admin")) return stale(); return bcSend(env, user, d.text);
    case "fl": return arg === "menu" ? flagsMenu(env, user) : showFlags(env, user, arg);
    case "fx": {
      if (user.role !== "manager" && user.role !== "admin") return;
      const f = await one(env, "SELECT * FROM flags WHERE id=?", +arg);
      if (!f || (user.role === "manager" && f.branch !== user.branch)) return send(env, id, "Запис не знайдено.");
      await run(env, "UPDATE flags SET status='done', rev=" + FREV + " WHERE id=?", f.id);
      return send(env, id, "✔️ Розібрано: " + esc(f.plate) + " · " + dmy(f.day) + " · " + FLABEL[f.kind]);
    }
    case "adm": {
      if (user.role !== "admin") return;
      const S = await settings(env);
      if (arg === "today") return showToday(env, user);
      if (arg === "links") return send(env, id, "🔗 <b>Посилання для реєстрації водіїв</b>\n\n" + BRANCHES.map((b, i) => "▫️ " + b + "\nhttps://t.me/" + S["БОТ"] + "?start=b" + (i + 1)).join("\n\n"));
      const rows = await all(env, "SELECT branch, role, COUNT(*) c, SUM(blocked) bl FROM users WHERE active=1 GROUP BY branch, role ORDER BY branch");
      return send(env, id, "👥 <b>Користувачі</b>\n" + rows.map(r => "▫️ " + esc(r.branch || "—") + " · " + r.role + ": " + r.c + (r.bl ? " (заблокували бота: " + r.bl + ")" : "")).join("\n"));
    }
  }
}
