// Дверь в комнаты «Козыря» и «Жучьего Роя» для сетей, где адреса Cloudflare без VPN не открываются.
// Живёт на Render (render.yaml в корне сайта). Ничего не хранит: передаёт запросы и WebSocket на наши серверы.
import http from "node:http";
import { WebSocket, WebSocketServer } from "ws";
const KOZYR = process.env.KOZYR || "https://kozyr-online.ddelvenelder.workers.dev", ROY = process.env.ROY || "https://zhuchiy-roy.ddelvenelder.workers.dev";
const target = (p) => (/^\/(room\/|rooms$|version\.json$)/.test(p) ? ROY : /^\/(api\/|ws$|link(\/|$)|qr\.svg$)/.test(p) ? KOZYR : null);
const SITE = "https://zhuikoavi.github.io/kozyr-web/", MAX = 1 << 20, cors = { "access-control-allow-origin": "*", "cache-control": "no-store" };
const bye = (s, code, why) => { try { s.close(code === 1000 || (code >= 3000 && code < 5000) ? code : 4005, String(why || "").slice(0, 100)); } catch {} };

const srv = http.createServer(async (q, a) => {
  const u = new URL(q.url, "http://x"), t = target(u.pathname);
  const end = (code, text, h = {}) => { a.writeHead(code, { ...cors, "content-type": "text/plain; charset=utf-8", ...h }); a.end(text); };
  if (u.pathname === "/health") return end(200, "ok");
  if (u.pathname === "/") return end(302, "", { location: SITE + (u.searchParams.get("room") ? "?online=" + encodeURIComponent("https://" + q.headers.host) + "&room=" + encodeURIComponent(u.searchParams.get("room")) : "") });
  if (!t) return end(404, "404");
  if (!/^(GET|POST)$/.test(q.method)) return end(405, "405");
  try {
    const parts = []; let n = 0;
    for await (const x of q) { if ((n += x.length) > MAX) return end(413, "слишком много"); parts.push(x); }
    const r = await fetch(t + q.url, { method: q.method, redirect: "manual", signal: AbortSignal.timeout(20e3), body: q.method === "POST" ? Buffer.concat(parts) : undefined });
    const b = Buffer.from(await r.arrayBuffer());
    end(r.status, b, { "content-type": r.headers.get("content-type") || "text/plain" });
  } catch { if (!a.headersSent) end(502, "сервер не отвечает"); }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX, perMessageDeflate: false });
srv.on("upgrade", (q, sock, head) => {
  sock.on("error", () => {});
  const u = new URL(q.url, "http://x"), t = target(u.pathname);
  const no = (code) => sock.end(`HTTP/1.1 ${code} x\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  if (!t || wss.clients.size > 200) return no(t ? 503 : 404);
  // сначала связь с сервером: если комнаты нет, игрок увидит настоящий ответ
  const s = new WebSocket(t.replace("http", "ws") + q.url, { handshakeTimeout: 8000, perMessageDeflate: false, maxPayload: MAX }), early = [];
  let c = null, dead = false;
  s.on("message", (d, bin) => { if (!c) return early.push([d, bin]); if (c.bufferedAmount > 4 * MAX) { bye(c, 4005, "slow"); s.terminate(); } else c.send(d, { binary: bin }); });
  s.on("unexpected-response", (_, r) => { dead = true; no(r.statusCode); s.terminate(); });
  s.on("error", () => { if (c) bye(c, 4005, "нет связи с сервером"); else if (!dead) { dead = true; no(502); } });
  s.on("close", (code, why) => { if (c) bye(c, code, why); });
  sock.on("close", () => { if (!c) s.terminate(); });
  s.on("open", () => wss.handleUpgrade(q, sock, head, (w) => {
    c = w; w.alive = true; for (const [d, bin] of early.splice(0)) w.send(d, { binary: bin });
    w.on("message", (d, bin) => { w.alive = true; if (s.readyState === 1) s.send(d, { binary: bin }); });
    w.on("pong", () => (w.alive = true));
    w.on("close", (code) => bye(s, code)); w.on("error", () => s.terminate());
    if (s.readyState > 1) bye(w, 4005, "сервер закрыл связь");
  }));
});
setInterval(() => { for (const w of wss.clients) if (!w.alive) w.terminate(); else { w.alive = false; w.ping(); } }, 30e3);
srv.listen(process.env.PORT || 8080, () => console.log("готово"));
