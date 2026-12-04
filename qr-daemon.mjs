/**
 * IMA 扫码登录常驻服务。
 *
 * 为什么必须是独立进程：
 * `magpie plugin login` 是命令行进程，authorize() 在它里面跑。如果二维码 HTTP
 * 服务起在那里，命令一结束服务就跟着没了 —— 用户打开页面只会看到「会话已失效」。
 * 所以这里做成 detached 常驻进程，插件只负责「叫醒它 + 读结果」。
 *
 * 状态落盘：/config/magpie/ima-qr-state.json
 *   { sessions: {sid: {...}}, last: {cookie, uid, at} }
 * 插件读到 `last` 就是登录成功。
 *
 * 启动：bun qr-daemon.mjs
 */

import { createServer } from "node:http"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"

const WX_APPID = "wx0d63f5de059f1d52"
const WX_REDIRECT = "https://ima.qq.com/wikis"
const IMA_HOST = process.env.IMA_HOST || "https://ima.qq.com"
const PORT = Number(process.env.IMA_QR_PORT || 4391)
const STATE = process.env.IMA_QR_STATE || join(homedir(), ".config", "magpie", "ima-qr-state.json")
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36"
const TTL = 300000

const timed = (ms) => AbortSignal.timeout(ms)

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE, "utf8"))
  } catch {
    return { sessions: {}, last: null }
  }
}
function saveState(s) {
  try {
    mkdirSync(dirname(STATE), { recursive: true })
    writeFileSync(STATE, JSON.stringify(s, null, 2), { mode: 0o600 })
  } catch {}
}

const state = loadState()
if (!state.sessions) state.sessions = {}

// 启动时瘦身：已完成/已报错的会话不再需要 base64 二维码；过期太久的整条删掉。
{
  const now = Date.now()
  let dirty = false
  for (const [sid, s] of Object.entries(state.sessions)) {
    if (!s) continue
    const stale = Number(s.expiresAt) + 1800000 < now
    if ((s.done || s.error) && stale) {
      delete state.sessions[sid]
      dirty = true
    } else if (s.done && s.qr) {
      delete s.qr
      dirty = true
    }
  }
  if (dirty) saveState(state)
}

function qimei() {
  let s = ""
  for (let i = 0; i < 32; i++) s += "0123456789abcdef"[Math.floor(Math.random() * 16)]
  return s
}

async function startQr() {
  const u = new URL("https://open.weixin.qq.com/connect/qrconnect")
  u.search = new URLSearchParams({
    appid: WX_APPID,
    redirect_uri: WX_REDIRECT,
    response_type: "code",
    scope: "snsapi_login",
    state: randomUUID(),
  }).toString()
  const res = await fetch(u, {
    headers: { "User-Agent": UA, Referer: IMA_HOST + "/", Accept: "*/*" },
    signal: timed(15000),
  })
  if (!res.ok) throw new Error(`获取微信二维码失败 HTTP ${res.status}`)
  const html = await res.text()
  const uuid = /(?:uuid=|connect\/qrcode\/)([A-Za-z0-9_-]+)/.exec(html)?.[1]
  if (!uuid) throw new Error("微信没返回可用二维码")
  const img = await fetch(`https://open.weixin.qq.com/connect/qrcode/${uuid}`, {
    headers: { "User-Agent": UA, Referer: IMA_HOST + "/" },
    signal: timed(15000),
  })
  const ct = img.headers.get("content-type") || ""
  if (!img.ok || !ct.startsWith("image/")) throw new Error("二维码图片加载失败")
  const qr = `data:${ct};base64,${Buffer.from(await img.arrayBuffer()).toString("base64")}`
  return { uuid, qr, qimei: qimei(), expiresAt: Date.now() + TTL, phase: "waiting", busy: false }
}

async function pollQr(uuid) {
  try {
    const res = await fetch(
      `https://long.open.weixin.qq.com/connect/l/qrconnect?uuid=${uuid}&_=${Date.now()}`,
      { headers: { "User-Agent": UA, Referer: IMA_HOST + "/", Accept: "text/plain" }, signal: timed(35000) },
    )
    const body = await res.text()
    const errcode = Number(/wx_errcode=(\d+)/.exec(body)?.[1] ?? 0)
    const code = /wx_code='([^']*)'/.exec(body)?.[1] ?? ""
    if (errcode === 405 && code) return { status: "success", code }
    if (errcode === 404) return { status: "scanned" }
    if (errcode === 403) return { status: "cancelled" }
    if (errcode === 402) return { status: "expired" }
    return { status: "waiting" }
  } catch {
    return { status: "waiting" }
  }
}

async function exchange(code, q) {
  const res = await fetch(`${IMA_HOST}/cgi-bin/auth_login/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Accept: "application/json, text/plain, */*",
      "User-Agent": UA,
      Origin: IMA_HOST,
      Referer: IMA_HOST + "/",
      from_browser_ima: "1",
    },
    body: JSON.stringify({
      client_info: { platform: "H5", qimei36: q, client_type: 256053, web_version: "999.999.999" },
      account_type: 2,
      code,
      auth_appid: WX_APPID,
    }),
    signal: timed(30000),
  })
  const j = await res.json().catch(() => ({}))
  if (Number(j?.code) !== 0) throw new Error(`ima 拒绝登录 code=${j?.code} ${j?.msg ?? ""}`.trim())
  const d = j.data ?? j
  const token = String(d.token ?? "")
  const refresh = String(d.refresh_token ?? d.refreshToken ?? "")
  const uid = String(d.user_id ?? d.userId ?? "")
  if (!token || !uid) throw new Error("响应里没有 token/user_id")
  const tokenType = Number(d.token_type ?? d.tokenType ?? 14)
  const cookie = [
    "PLATFORM=H5",
    "CLIENT-TYPE=256053",
    "WEB-VERSION=999.999.999",
    `IMA-GUID=guid-${q}`,
    `IMA-Q36=${q}`,
    `IMA-IUA=${UA}`,
    `IMA-UID=${uid}`,
    `IMA-TOKEN=${token}`,
    `IMA-REFRESH-TOKEN=${refresh}`,
    "UID-TYPE=2",
    `TOKEN-TYPE=${tokenType}`,
  ].join("; ")
  return { cookie, uid, token, refresh }
}

async function advance(sid) {
  const s = state.sessions[sid]
  if (!s || s.busy || s.done || s.error) return
  s.busy = true
  // 只有 phase / last 真的变了才落盘。没有它，长轮询每轮都会重写整份
  // 状态文件（含 base64 二维码），在 NAS 上就是每秒几百 KB 的无效写入。
  let changed = false
  try {
    const r = await pollQr(s.uuid)
    if (r.status === "success") {
      s.phase = "exchanging"
      const out = await exchange(r.code, s.qimei)
      s.phase = "success"
      s.done = true
      state.last = { ...out, at: Date.now(), sid }
      // 登录已完成，页面此刻已显示「登录成功」并自行关闭；二维码图片
      // 有几百 KB，留着只会让状态文件越滚越大。
      delete s.qr
      saveState(state)
    } else if (r.status === "scanned") {
      if (s.phase !== "scanned") {
        s.phase = "scanned"
        changed = true
      }
    } else if (r.status === "expired") {
      if (s.phase !== "expired") {
        s.phase = "expired"
        changed = true
      }
    } else if (r.status === "cancelled") {
      if (s.phase !== "cancelled") {
        s.phase = "cancelled"
        changed = true
      }
    }
  } catch (e) {
    s.error = String(e?.message ?? e)
    s.phase = "error"
    changed = true
  } finally {
    s.busy = false
    if (changed && !s.done) saveState(state)
  }
}

function page(sid) {
  return `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ima 扫码登录</title>
<style>
 body{font:15px/1.6 system-ui,"Segoe UI",sans-serif;margin:0;padding:32px;
      background:#0f1115;color:#e6e8ee;display:flex;justify-content:center}
 .card{max-width:430px;text-align:center}
 h1{font-size:18px;margin:0 0 6px}
 p{color:#9aa3b2;margin:6px 0 16px;font-size:13px}
 img{width:270px;height:270px;background:#fff;border-radius:12px;padding:10px}
 .s{margin-top:16px;font-size:14px;min-height:22px}
 .ok{color:#4ade80}.bad{color:#f87171}.warn{color:#fbbf24}
 button{margin-top:14px;background:#2b6bf3;color:#fff;border:0;border-radius:8px;
        padding:9px 18px;font-size:14px;cursor:pointer}
</style>
<div class="card">
  <h1>用微信扫这个码登录 ima</h1>
  <p>扫完在手机上点「确认登录」，这个页面会自动完成</p>
  <img id="qr" alt="二维码">
  <div class="s" id="s">正在获取二维码…</div>
  <button id="re" style="display:none">换一张</button>
</div>
<script>
let sid=${JSON.stringify(sid)},done=false
const S=document.getElementById('s'),Q=document.getElementById('qr'),R=document.getElementById('re')
function show(t,c){S.textContent=t;S.className='s '+(c||'')}
async function load(){
  show('正在获取二维码…')
  const r=await fetch('/q/qr?sid='+sid).then(x=>x.json()).catch(()=>({}))
  if(r.qr){Q.src=r.qr;show('请用微信扫码','warn');done=false;tick()}
  else{show('二维码获取失败，点下面换一张','bad');R.style.display='inline-block'}
}
function tick(){
  if(done)return
  fetch('/q/poll?sid='+sid).then(x=>x.json()).then(r=>{
    if(r.status==='success'){done=true;show('✅ 登录成功，可以关掉这个页面了','ok');
      setTimeout(()=>window.close(),1500);return}
    if(r.status==='scanned'){show('已扫码，请在手机上确认','warn')}
    else if(r.status==='expired'){show('已过期，正在换新码…','warn');
      fetch('/q/refresh?sid='+sid,{method:'POST'}).then(load);return}
    else if(r.status==='cancelled'){show('手机上取消了，点下面换一张','bad');R.style.display='inline-block';return}
    else if(r.status==='error'){show(r.error||'登录失败','bad');R.style.display='inline-block';return}
    else if(r.status==='dead'){show('会话已失效，正在新建…','warn');location.reload();return}
    setTimeout(tick,1500)
  }).catch(()=>setTimeout(tick,2500))
}
R.onclick=()=>{R.style.display='none';fetch('/q/refresh?sid='+sid,{method:'POST'}).then(load)}
load()
</script>`
}

function dead() {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/q/new">
<body style="background:#0f1115;color:#e6e8ee;font:15px system-ui;padding:40px;text-align:center">
正在新建扫码会话…</body>`
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x")
  res.setHeader("Cache-Control", "no-store")
  const sid = u.searchParams.get("sid") || ""
  const s = sid ? state.sessions[sid] : null

  if (u.pathname === "/" || u.pathname === "/q" || u.pathname === "/q/") {
    if (!s) {
      res.writeHead(302, { location: "/q/new" })
      return res.end()
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    return res.end(page(sid))
  }
  if (u.pathname === "/q/new") {
    // 每次打开都建一个新会话，永不给「死码」
    try {
      const n = await startQr()
      const id = randomUUID()
      state.sessions[id] = n
      for (const [k, v] of Object.entries(state.sessions)) {
        if (!v.done && v.expiresAt + 900000 < Date.now()) delete state.sessions[k]
      }
      saveState(state)
      res.writeHead(302, { location: `/q?sid=${id}` })
      return res.end()
    } catch (e) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      return res.end(
        `<meta charset="utf-8"><body style="background:#0f1115;color:#f87171;font:15px system-ui;padding:40px;text-align:center">二维码生成失败：${String(e?.message ?? e)}</body>`,
      )
    }
  }
  if (u.pathname === "/q/qr") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    return res.end(JSON.stringify(s ? { qr: s.qr, expiresAt: s.expiresAt } : { dead: true }))
  }
  if (u.pathname === "/q/poll") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    if (!s) return res.end(JSON.stringify({ status: "dead" }))
    if (s.error) return res.end(JSON.stringify({ status: "error", error: s.error }))
    if (s.expiresAt <= Date.now() && s.phase !== "success") return res.end(JSON.stringify({ status: "expired" }))
    advance(sid).catch(() => {})
    return res.end(JSON.stringify({ status: s.phase || "waiting" }))
  }
  if (u.pathname === "/q/refresh" && req.method === "POST") {
    res.writeHead(200, { "content-type": "application/json" })
    try {
      if (s) Object.assign(s, await startQr())
      return res.end(JSON.stringify({ ok: true }))
    } catch (e) {
      return res.end(JSON.stringify({ ok: false, error: String(e?.message ?? e) }))
    }
  }
  if (u.pathname === "/q/result") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    return res.end(JSON.stringify(state.last ?? null))
  }
  res.writeHead(404)
  res.end()
})

// 后台推进器：页面关掉 / WebView 不跑 JS 时，也要能检测到扫码成功。
// 没有它，advance() 只能靠 /q/poll 驱动，扫码完成后 state.last 永远不更新，
// 插件的 waitQrDaemon() 就只会空等 285 秒然后超时。
setInterval(() => {
  const now = Date.now()
  for (const [sid, s] of Object.entries(state.sessions)) {
    if (!s || s.busy || s.done || s.error) continue
    if (Number(s.expiresAt) <= now) continue
    advance(sid).catch(() => {})
  }
  // 清掉已完成且过期的会话，避免 ima-qr-state.json 里堆满 base64 二维码
  let dirty = false
  for (const [sid, s] of Object.entries(state.sessions)) {
    if (!s) continue
    const stale = Number(s.expiresAt) + 1800000 < now
    if ((s.done || s.error) && stale) {
      delete state.sessions[sid]
      dirty = true
    }
  }
  if (dirty) saveState(state)
}, 2000).unref?.()

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[ima-qr] listening on 0.0.0.0:${PORT} state=${STATE}`)
})