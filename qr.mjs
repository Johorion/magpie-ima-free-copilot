/**
 * IMA 微信扫码登录 —— 移植自 dsh 桌面端 JetHub 的 ima-qr-login.js
 *
 * 流程（三步，全部实测验证过）：
 *   ① open.weixin.qq.com/connect/qrconnect?appid=wx0d63f5de059f1d52
 *        &redirect_uri=https://ima.qq.com/wikis&scope=snsapi_login
 *      → 返回的 HTML 里能抠出 uuid
 *   ② open.weixin.qq.com/connect/qrcode/<uuid>     → 二维码图片
 *      long.open.weixin.qq.com/connect/l/qrconnect?uuid=<uuid>
 *        → window.wx_errcode=N;window.wx_code='...'
 *           408 等待 / 404 已扫 / 405 成功(带 code) / 403 取消 / 402 过期
 *   ③ POST /cgi-bin/auth_login/login
 *        { client_info, account_type: 2, code }
 *      → { token, refresh_token, user_id, token_valid_time }
 *
 * 拿到 token 之后拼出 ima 要的 x-ima-cookie 整个请求头。
 * 为什么必须自己拼：ima 的令牌是 HttpOnly，document.cookie 读不到；
 * 而它校验的是这个头里若干 cookie store 里没有的字段。
 */

import { randomUUID } from "node:crypto"
import { createServer } from "node:http"

const WX_APPID = "wx0d63f5de059f1d52"
const WX_REDIRECT = "https://ima.qq.com/wikis"
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36"

const timed = (ms) => AbortSignal.timeout(ms)

/** 生成一个 qimei36 形态的设备号（32 位十六进制）。 */
function makeQimei() {
  let s = ""
  for (let i = 0; i < 32; i++) s += "0123456789abcdef"[Math.floor(Math.random() * 16)]
  return s
}

/** ① 申请微信二维码，返回 uuid + data URI 图片。 */
export async function startQr(host = "https://ima.qq.com") {
  const state = randomUUID()
  const u = new URL("https://open.weixin.qq.com/connect/qrconnect")
  u.search = new URLSearchParams({
    appid: WX_APPID,
    redirect_uri: WX_REDIRECT,
    response_type: "code",
    scope: "snsapi_login",
    state,
  }).toString()

  const res = await fetch(u, {
    headers: { "User-Agent": BROWSER_UA, Referer: host + "/", Accept: "*/*" },
    signal: timed(15000),
  })
  if (!res.ok) throw new Error(`获取微信二维码失败（HTTP ${res.status}）`)
  const html = await res.text()
  const uuid = /(?:uuid=|connect\/qrcode\/)([A-Za-z0-9_-]+)/.exec(html)?.[1]
  if (!uuid) throw new Error("微信没返回可用二维码，请重试")

  const img = await fetch(`https://open.weixin.qq.com/connect/qrcode/${uuid}`, {
    headers: { "User-Agent": BROWSER_UA, Referer: host + "/", Accept: "*/*" },
    signal: timed(15000),
  })
  const ct = img.headers.get("content-type") || ""
  if (!img.ok || !ct.startsWith("image/")) throw new Error("二维码图片加载失败")
  const qr = `data:${ct};base64,${Buffer.from(await img.arrayBuffer()).toString("base64")}`

  return { uuid, qr, qimei: makeQimei(), expiresAt: Date.now() + 300000 }
}

/**
 * ② 轮询扫码状态。
 *
 * long.open 是长连接，一次请求会挂住最多 ~25 秒直到状态变化或超时，
 * 所以这里只发一次，由调用方循环。
 */
export async function pollQr(uuid, host = "https://ima.qq.com") {
  const url = `https://long.open.weixin.qq.com/connect/l/qrconnect?uuid=${uuid}&_=${Date.now()}`
  let body = ""
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": BROWSER_UA, Referer: host + "/", Accept: "text/plain" },
      signal: timed(35000),
    })
    body = await res.text()
  } catch {
    // 超时是正常的（没人扫），当等待处理
    return { status: "waiting" }
  }
  const errcode = Number(/wx_errcode=(\d+)/.exec(body)?.[1] ?? 0)
  const code = /wx_code='([^']*)'/.exec(body)?.[1] ?? ""
  if (errcode === 405 && code) return { status: "success", code }
  if (errcode === 404) return { status: "scanned" }
  if (errcode === 403) return { status: "cancelled" }
  if (errcode === 402) return { status: "expired" }
  return { status: "waiting" }
}

/** ③ 用微信 code 换 ima 的 token。 */
export async function exchangeLogin(code, qimei, host = "https://ima.qq.com") {
  const body = {
    client_info: {
      platform: "H5",
      qimei36: qimei,
      client_type: 256053,
      web_version: "999.999.999",
    },
    account_type: 2, // LoginCodeTypeWxOauth
    code,
    auth_appid: WX_APPID,
  }
  const res = await fetch(`${host}/cgi-bin/auth_login/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Accept: "application/json, text/plain, */*",
      "User-Agent": BROWSER_UA,
      Origin: host,
      Referer: host + "/",
      from_browser_ima: "1",
    },
    body: JSON.stringify(body),
    signal: timed(30000),
  })
  const j = await res.json().catch(() => ({}))
  if (Number(j?.code) !== 0) {
    throw new Error(`ima 不接受这次扫码登录：code=${j?.code} ${j?.msg ?? ""}`.trim())
  }
  const d = j.data ?? j
  const token = String(d.token ?? "")
  const refresh = String(d.refresh_token ?? d.refreshToken ?? "")
  const uid = String(d.user_id ?? d.userId ?? "")
  if (!token || !uid) throw new Error("ima 返回里没有 token/user_id")
  return { token, refresh, uid, tokenType: Number(d.token_type ?? d.tokenType ?? 14) }
}

/**
 * 拼出 ima 要的 x-ima-cookie 整个请求头。
 *
 * 字段来源对照（抓真实请求核对过）：
 *   IMA-GUID = "guid-" + qimei    IMA-Q36 = qimei（浏览器里等于 _qimei_h38）
 *   IMA-UID / IMA-TOKEN / IMA-REFRESH-TOKEN 来自 login 响应
 *   PLATFORM / CLIENT-TYPE / WEB-VERSION / UID-TYPE / TOKEN-TYPE 是固定值
 */
export function cookieFromLogin({ token, refresh, uid, tokenType = 14 }, qimei) {
  return [
    "PLATFORM=H5",
    "CLIENT-TYPE=256053",
    "WEB-VERSION=999.999.999",
    `IMA-GUID=guid-${qimei}`,
    `IMA-Q36=${qimei}`,
    `IMA-IUA=${BROWSER_UA}`,
    `IMA-UID=${uid}`,
    `IMA-TOKEN=${token}`,
    `IMA-REFRESH-TOKEN=${refresh}`,
    "UID-TYPE=2",
    `TOKEN-TYPE=${tokenType}`,
  ].join("; ")
}

// ---------------------------------------------------------------------------
// 二维码页面：magpie 只能展示一个 URL，所以自己起个小服务把二维码画出来，
// 扫完自动轮询并把结果交回 authorize() 的 callback。
// ---------------------------------------------------------------------------

const sessions = new Map()
let server = null
let serverPort = 0

/** 会话不存在时给的引导页 —— 不要摆一张扫了也没用的死码。 */
function deadHtml() {
  return `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ima 扫码登录</title>
<style>
 body{font:15px/1.7 system-ui,"Segoe UI",sans-serif;margin:0;padding:40px 24px;
      background:#0f1115;color:#e6e8ee;display:flex;justify-content:center;text-align:center}
 .c{max-width:400px}
 h1{font-size:18px;margin:0 0 10px;color:#fbbf24}
 p{color:#9aa3b2;font-size:14px;margin:8px 0}
 code{background:#1b1f27;padding:2px 6px;border-radius:4px;font-size:13px;color:#93c5fd}
</style>
<div class="c">
  <h1>这个二维码已经失效了</h1>
  <p>它属于上一次登录尝试，服务已经结束。</p>
  <p style="margin-top:18px">
    回到 <b>magpie → ima → 登录</b>，重新点一次
    <code>扫码登录（推荐）</code>，
    会给你一个新的二维码地址。
  </p>
  <p style="font-size:13px;color:#6b7280;margin-top:22px">
    原因：扫码会话只活在插件进程里，进程一结束它就没了，
    不会在服务器上留任何凭据。
  </p>
</div>`
}

function pageHtml(sid) {
  return `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ima 扫码登录</title>
<style>
 body{font:15px/1.6 system-ui,"Segoe UI",sans-serif;margin:0;padding:32px;
      background:#0f1115;color:#e6e8ee;display:flex;justify-content:center}
 .card{max-width:420px;text-align:center}
 h1{font-size:18px;margin:0 0 6px}
 p{color:#9aa3b2;margin:6px 0 18px;font-size:13px}
 img{width:260px;height:260px;background:#fff;border-radius:12px;padding:10px}
 .s{margin-top:16px;font-size:14px;min-height:22px}
 .ok{color:#4ade80}.bad{color:#f87171}.warn{color:#fbbf24}
 button{margin-top:14px;background:#2b6bf3;color:#fff;border:0;border-radius:8px;
        padding:9px 18px;font-size:14px;cursor:pointer}
</style>
<div class="card">
  <h1>用微信扫这个码登录 ima</h1>
  <p>扫完在手机上点「确认登录」，这个页面会自动完成</p>
  <img id="qr" src="" alt="二维码">
  <div class="s" id="s">正在获取二维码…</div>
  <button id="re" style="display:none">刷新二维码</button>
</div>
<script>
let sid=${JSON.stringify(sid)},done=false
const S=document.getElementById('s'),Q=document.getElementById('qr'),R=document.getElementById('re')
function show(t,c){S.textContent=t;S.className='s '+(c||'')}
async function load(){
  show('正在获取二维码…')
  const r=await fetch('/q/qr?sid='+encodeURIComponent(sid)).then(x=>x.json()).catch(()=>({}))
  if(r.qr){Q.src=r.qr;show('请用微信扫码','warn');tick()}
  else{show(r.error||'二维码获取失败','bad');R.style.display='inline-block'}
}
function tick(){
  if(done)return
  fetch('/q/poll?sid='+encodeURIComponent(sid)).then(x=>x.json()).then(r=>{
    if(r.status==='success'){done=true;show('✅ 登录成功，可以关掉这个页面了','ok');
      setTimeout(()=>window.close(),1200);return}
    if(r.status==='dead'){
      done=true
      show('这个二维码已失效，请回 magpie 重新点「扫码登录」','bad')
      R.style.display='inline-block'
      return
    }
    if(r.status==='scanned'){show('已扫码，请在手机上确认','warn')}
    else if(r.status==='expired'){
      // 自动换一张，省得用户回去重点
      show('二维码已过期，正在自动刷新…','warn')
      fetch('/q/refresh?sid='+encodeURIComponent(sid),{method:'POST'})
        .then(()=>{load();return}).catch(()=>{show('二维码已过期','bad');R.style.display='inline-block'})
      return
    }
    else if(r.status==='cancelled'){show('已取消，可以刷新重来','bad');R.style.display='inline-block';return}
    else if(r.status==='error'){show(r.error||'登录失败','bad');R.style.display='inline-block';return}
    setTimeout(tick,1500)
  }).catch(()=>setTimeout(tick,2500))
}
R.onclick=async()=>{R.style.display='none';done=false;
  await fetch('/q/refresh?sid='+encodeURIComponent(sid),{method:'POST'});load()}
load()
</script>`
}

/** 确保二维码页面服务在跑，返回对外地址。 */
export async function ensureQrServer(preferredPort) {
  if (server) return { port: serverPort }
  server = createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1")
    const sid = u.searchParams.get("sid") || ""
    const s = sessions.get(sid)
    res.setHeader("Cache-Control", "no-store")

    if (u.pathname === "/q" || u.pathname === "/q/") {
      if (!s) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(deadHtml())
        return
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(pageHtml(sid))
      return
    }
    if (u.pathname === "/q/qr") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify(s ? { qr: s.qr, expiresAt: s.expiresAt } : { dead: true }))
      return
    }
    if (u.pathname === "/q/poll") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      if (!s) return res.end(JSON.stringify({ status: "dead" }))
      if (s.result) return res.end(JSON.stringify({ status: "success" }))
      if (s.error) return res.end(JSON.stringify({ status: "error", error: s.error }))
      if (s.expiresAt <= Date.now()) return res.end(JSON.stringify({ status: "expired" }))
      if (s.cancelled) return res.end(JSON.stringify({ status: "cancelled" }))
      // 这里顺手推进一次轮询，页面和 authorize 共享同一个会话
      advance(sid).catch(() => {})
      return res.end(JSON.stringify({ status: s.phase || "waiting" }))
    }
    if (u.pathname === "/q/refresh" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" })
      if (s) {
        try {
          const n = await startQr(s.host)
          Object.assign(s, n, { phase: "waiting", result: null, error: null, cancelled: false })
          return res.end(JSON.stringify({ ok: true }))
        } catch (e) {
          return res.end(JSON.stringify({ ok: false, error: String(e?.message ?? e) }))
        }
      }
      return res.end(JSON.stringify({ ok: false, error: "会话已失效" }))
    }
    res.writeHead(404)
    res.end()
  })

  const ports = [preferredPort, 0].filter((x) => x !== undefined)
  for (const p of ports) {
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject)
        server.listen(p, "0.0.0.0", resolve)
      })
      serverPort = server.address().port
      break
    } catch {
      /* 换下一个 */
    }
  }
  if (!serverPort) throw new Error("二维码页面端口都占用，登录页没法打开")
  if (typeof server.unref === "function") server.unref()
  return { port: serverPort }
}

/** 推进一次轮询；成功就换 token。 */
async function advance(sid) {
  const s = sessions.get(sid)
  if (!s || s.busy || s.result || s.error) return
  s.busy = true
  try {
    const r = await pollQr(s.uuid, s.host)
    if (r.status === "success") {
      s.phase = "exchanging"
      const tok = await exchangeLogin(r.code, s.qimei, s.host)
      s.result = tok
      s.phase = "success"
    } else if (r.status === "scanned") {
      s.phase = "scanned"
    } else if (r.status === "expired") {
      s.phase = "expired"
    } else if (r.status === "cancelled") {
      s.phase = "cancelled"
    }
  } catch (e) {
    s.error = String(e?.message ?? e)
    s.phase = "error"
  } finally {
    s.busy = false
  }
}

/** 新建一个扫码会话。 */
export async function createQrSession(host = "https://ima.qq.com") {
  const start = await startQr(host)
  const sid = randomUUID()
  sessions.set(sid, { ...start, host, phase: "waiting", result: null, error: null, busy: false, cancelled: false })
  // 清掉过期的
  for (const [id, v] of sessions) {
    if (!v.result && v.expiresAt + 600000 < Date.now()) sessions.delete(id)
  }
  return { sid, expiresAt: start.expiresAt }
}

/** 等扫码结果，给 authorize() 的 callback 用。 */
export async function waitQrResult(sid, timeoutMs = 285000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const s = sessions.get(sid)
    if (!s) return { ok: false, error: "扫码会话已失效，请重新点登录" }
    if (s.result) return { ok: true, ...s.result, qimei: s.qimei }
    if (s.error) return { ok: false, error: s.error }
    if (s.phase === "expired") return { ok: false, error: "二维码已过期，请重新点登录" }
    if (s.phase === "cancelled") return { ok: false, error: "手机上取消了登录" }
    await advance(sid).catch(() => {})
    if (sessions.get(sid)?.result) continue
    await new Promise((r) => setTimeout(r, 800))
  }
  return { ok: false, error: "扫码超时，请重新点登录" }
}

export function cancelQrSession(sid) {
  const s = sessions.get(sid)
  if (s) {
    s.cancelled = true
    s.phase = "cancelled"
    sessions.delete(sid)
  }
}

export const _qr = { startQr, pollQr, exchangeLogin, cookieFromLogin, sessions, WX_APPID, WX_REDIRECT }
