/*
 * «Козырь» в браузере без Android-хоста (iPhone и любые телефоны).
 * Подключается после основного скрипта index.html и подменяет сеть:
 *  • хозяин — стол (GameHost из Kotlin, собран в kozyr-core.js) крутится прямо на этой странице;
 *  • гости соединяются с хозяином напрямую (WebRTC, без интернета и без сервера);
 *    есть интернет — гость сканирует один QR стола, телефоны договариваются через сервер (kozyr-cloud, /api/signal);
 *    нет интернета — обмен кодами: хозяин показывает код → гость сканирует → гость показывает ответ → хозяин сканирует.
 *  Гость, у которого пропала связь (iPhone свернул Safari, погас экран, страница перезагрузилась), сам возвращается на своё место.
 * Сообщения — тот же JSON, что у Android-хоста по WebSocket, поэтому весь интерфейс игры общий.
 */
"use strict";
(function () {
  var VERSION = "1.39";
  var mode = null;          // null | "host" | "guest"
  var hostObj = null, localLink = null, peers = [], pending = null;
  var guestPc = null, guestDc = null;
  var camGranted = false, scanStream = null, scanTimer = 0;
  var room = null, pollT = 0, pollFails = 0;            // хозяин: код стола для подключения через сервер
  var guestRoom = null, guestKey = "", guestTry = 0, guestT = 0, lastRx = 0, leaving = false;
  function rid(n) { var a = "abcdefghijkmnpqrstuvwxyz23456789", s = ""; for (var i = 0; i < n; i++) s += a[Math.floor(Math.random() * a.length)]; return s }
  function sig(q, body) {
    return fetch(CLOUD + "/api/signal" + (q || ""), body ? { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(body) } : {})
      .then(function (r) { if (!r.ok) throw new Error("сервер " + r.status); return r.json() });
  }

  function core() {
    var g = window.kozyrCore;
    if (!g) throw new Error("kozyr-core.js не загрузился");
    var w = (g.ru && g.ru.kozyr && g.ru.kozyr.web) || g;
    return w;
  }
  function log() { try { console.log.apply(console, ["[kz]"].concat([].slice.call(arguments))) } catch (e) {} }

  // ---------------------------------------------------------------- QR
  function qrImg(text, px) {
    var q = qrcode(0, "L"); q.addData(text); q.make();
    var n = q.getModuleCount(), cell = Math.max(2, Math.floor((px || 260) / (n + 8)));
    return '<img alt="QR" style="background:#fff;border-radius:10px;padding:6px;max-width:100%;image-rendering:pixelated" src="' + q.createDataURL(cell, 4) + '">';
  }

  /** Камера + распознавание QR (jsQR). cb(text) — один раз. Можно вставить код вручную. */
  function scan(title, hint, cb) {
    stopScan();
    overlay('<h2>' + title + '</h2><div class="dim" style="margin-bottom:6px">' + hint + '</div>' +
      '<div style="position:relative;width:min(78vw,320px);margin:0 auto"><video id="kzv" playsinline muted autoplay style="width:100%;border-radius:12px;background:#000;display:block"></video>' +
      '<div style="position:absolute;inset:18%;border:3px solid var(--gold);border-radius:12px"></div></div>' +
      '<div id="kzscanmsg" class="dim" style="margin:6px 0">Включаю камеру…</div>' +
      '<details style="margin:6px 0;text-align:left"><summary class="dim">Камера не работает? Вставить код</summary><div class="row" style="margin-top:6px"><input id="kzcode" placeholder="код"><button onclick="kzPaste()">OK</button></div></details>' +
      '<button class="sec" onclick="kzCancel()">Отмена</button>');
    var done = false;
    function finish(t) { if (done) return; done = true; stopScan(); cb(t) }
    window.kzPaste = function () { var t = ($("kzcode").value || "").trim(); if (t) finish(t) };
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { $("kzscanmsg").textContent = "Камера недоступна — вставьте код вручную"; return }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false }).then(function (stream) {
      camGranted = true;
      if (done || !$("kzv")) { stream.getTracks().forEach(function (t) { t.stop() }); return }
      scanStream = stream;
      var v = $("kzv"); v.srcObject = stream; v.setAttribute("playsinline", ""); try { v.play() } catch (e) {}
      $("kzscanmsg").textContent = "Наведите камеру на QR-код";
      var c = document.createElement("canvas"), ctx = c.getContext("2d", { willReadFrequently: true });
      (function tick() {
        if (done || !scanStream) return;
        if (v.readyState >= 2 && v.videoWidth) {
          var w = Math.min(720, v.videoWidth), h = Math.round(v.videoHeight * w / v.videoWidth);
          c.width = w; c.height = h; ctx.drawImage(v, 0, 0, w, h);
          var r = null; try { r = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: "dontInvert" }) } catch (e) {}
          if (r && r.data) { try { navigator.vibrate && navigator.vibrate(40) } catch (e) {} finish(r.data); return }
        }
        scanTimer = setTimeout(tick, 120);
      })();
    }).catch(function (e) {
      log("camera", e);
      if ($("kzscanmsg")) $("kzscanmsg").textContent = "Нет доступа к камере. Разрешите камеру (Настройки → Safari → Камера) или вставьте код вручную.";
    });
  }
  function stopScan() {
    clearTimeout(scanTimer);
    if (scanStream) { scanStream.getTracks().forEach(function (t) { t.stop() }); scanStream = null }
  }
  window.kzCancel = function () {
    stopScan(); overlay("");
    if (pending && pending.pc && !pending.link) { try { pending.pc.close() } catch (e) {} pending = null }
    if (mode == "guest" && (!guestDc || guestDc.readyState != "open")) dropGuest();
  };

  /** Safari и Chrome показывают настоящий адрес телефона в сети только после разрешения камеры. */
  function warmCamera() {
    if (camGranted || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.resolve();
    return navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false })
      .then(function (s) { camGranted = true; s.getTracks().forEach(function (t) { t.stop() }) })
      .catch(function () {});
  }

  // ---------------------------------------------------------------- WebRTC и коды
  function newPc() {
    // с интернетом STUN подсказывает внешний адрес (помогает, если телефоны в разных подсетях); без него — только локальная сеть
    return new RTCPeerConnection({ iceServers: navigator.onLine ? [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun.cloudflare.com:3478" }] : [] });
  }

  function gathered(pc) {
    return new Promise(function (res) {
      if (pc.iceGatheringState == "complete") return res();
      var t = setTimeout(res, 4000);
      pc.addEventListener("icegatheringstatechange", function () { if (pc.iceGatheringState == "complete") { clearTimeout(t); res() } });
    });
  }

  function hexToB64(hex) { var s = ""; hex.split(":").forEach(function (h) { s += String.fromCharCode(parseInt(h, 16)) }); return btoa(s) }
  function b64ToHex(b) { var s = atob(b), o = []; for (var i = 0; i < s.length; i++) { var h = s.charCodeAt(i).toString(16).toUpperCase(); o.push(h.length < 2 ? "0" + h : h) } return o.join(":") }

  /** SDP → короткий код: «K1,o|a,ufrag,pwd,отпечаток,setup,адрес/порт;…». */
  function pack(sdp, role) {
    function m(re) { var x = sdp.match(re); return x ? x[1].trim() : "" }
    var cands = [], seen = {};
    sdp.split(/\r?\n/).forEach(function (l) {
      var x = l.match(/^a=candidate:\S+ (\d+) udp \d+ (\S+) (\d+) typ (host|srflx)/i);
      if (x && x[1] == "1") { var k = x[2] + "/" + x[3]; if (!seen[k]) { seen[k] = 1; cands.push(k) } }
    });
    return ["K1", role, m(/a=ice-ufrag:(.*)/), m(/a=ice-pwd:(.*)/), hexToB64(m(/a=fingerprint:sha-256 (.*)/i)), m(/a=setup:(.*)/), cands.join(";")].join(",");
  }
  function unpack(text) {
    text = String(text || "").trim();
    var i = text.indexOf("#j="); if (i >= 0) text = text.slice(i + 3);
    try { text = decodeURIComponent(text) } catch (e) {}
    var p = text.split(",");
    if (p.length < 7 || p[0] != "K1") return null;
    return { r: p[1], u: p[2], p: p[3], f: b64ToHex(p[4]), s: p[5], c: p[6] ? p[6].split(";").map(function (c) { var q = c.split("/"); return { ip: q[0], port: q[1] } }) : [] };
  }
  function toSdp(d) {
    var l = ["v=0", "o=- " + Date.now() + " 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0", "a=msid-semantic: WMS",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0",
      "a=ice-ufrag:" + d.u, "a=ice-pwd:" + d.p, "a=ice-options:trickle", "a=fingerprint:sha-256 " + d.f,
      "a=setup:" + d.s, "a=mid:0", "a=sctp-port:5000", "a=max-message-size:262144"];
    d.c.forEach(function (c, i) { l.push("a=candidate:" + (i + 1) + " 1 udp " + (2113937151 - i) + " " + c.ip + " " + c.port + " typ host generation 0") });
    l.push("a=end-of-candidates");
    return l.join("\r\n") + "\r\n";
  }
  function joinUrl(code) { return location.href.split("#")[0].split("?")[0] + "#j=" + code }
  function noNet(code) { return !unpack(code).c.length }

  function codeBox(code, url) {
    return qrImg(url || code, 270) +
      '<div class="row" style="justify-content:center;margin-top:6px">' +
      '<button class="sec" style="padding:8px 10px;font-size:13px" onclick="kzCopy(\'' + (url || code).replace(/'/g, "") + '\')">📋 Копировать код</button></div>';
  }
  window.kzCopy = function (t) {
    try { navigator.clipboard.writeText(t).then(function () { toast("Скопировано") }, function () { prompt("Скопируйте код:", t) }) }
    catch (e) { prompt("Скопируйте код:", t) }
  };
  var NONET = '<div class="banner" style="text-align:left">Телефон не в сети. Включите Wi‑Fi (интернет не нужен) или подключитесь к точке доступа другого телефона — и попробуйте снова.</div>';

  // ---------------------------------------------------------------- хозяин
  window.kzHost = function () {
    if (!me.name) { show("setup"); return }
    try {
      var C = core();
      hostObj = new C.WebHost("Стол " + me.name, me.id);
    } catch (e) { alert("Не удалось создать стол: " + e.message); return }
    mode = "host"; peers = []; pending = null;
    localLink = hostObj.join(function (t) { var m; try { m = JSON.parse(t) } catch (e) { return } window.onMsg(m) }, function () {});
    room = rid(6); pollFails = 0; poll();
    hello();
    keepAwake();
    warmCamera();
  };

  /** Новый гость (или вернувшийся): соединение готово — сажаем его за стол. */
  function attach(peer) {
    var pc = peer.pc, dc = peer.dc;
    dc.onopen = function () {
      peer.link = hostObj.join(function (t) { if (dc.readyState == "open") { try { dc.send(t) } catch (e) {} } },
        function () { setTimeout(function () { try { pc.close() } catch (e) {} }, 800) });
      peers.push(peer); if (pending === peer) pending = null;
      if (peer.manual) overlay("");
      sfx("win");
    };
    dc.onmessage = function (e) { if (peer.link) peer.link.receive(e.data) };
    dc.onclose = function () { if (peer.link) peer.link.disconnect(); peer.link = null; peers = peers.filter(function (p) { return p !== peer }) };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState == "failed" || pc.connectionState == "closed") { if (peer.link) { peer.link.disconnect(); peer.link = null } peers = peers.filter(function (p) { return p !== peer }) }
    };
  }

  /** Хозяин ждёт гостей через сервер: гость кладёт предложение (offer), хозяин отвечает (answer). */
  function poll() {
    clearTimeout(pollT);
    if (mode != "host" || !room) return;
    sig("?room=" + room + "&to=host").then(function (d) {
      pollFails = 0;
      (d.messages || []).forEach(function (m) { if (m.body && m.body.offer) answerGuest(m.from, m.body.offer) });
    }).catch(function () { pollFails++ }).then(function () {
      pollT = setTimeout(poll, pollFails ? Math.min(15000, 3000 * pollFails) : 2000);
    });
  }
  function answerGuest(from, offer) {
    var pc = newPc(), peer = { pc: pc, dc: null, link: null };
    pc.ondatachannel = function (e) { peer.dc = e.channel; attach(peer) };
    pc.setRemoteDescription({ type: "offer", sdp: offer }).then(function () { return pc.createAnswer() })
      .then(function (a) { return pc.setLocalDescription(a) }).then(function () { return gathered(pc) })
      .then(function () { return sig("", { room: room, to: from, from: "host", body: { answer: pc.localDescription.sdp } }) })
      .catch(function (e) { log("answer", e); try { pc.close() } catch (x) {} });
    setTimeout(function () { if (!peer.link) { try { pc.close() } catch (e) {} } }, 40000);
  }

  function roomUrl(r) { return location.href.split("#")[0].split("?")[0] + "#r=" + r }

  /** Пригласить: QR стола (гость наводит камеру — и он за столом). Без интернета — обмен кодами. */
  window.kzInvite = function () {
    var r = mode == "host" ? room : guestRoom;
    if (!r) return;
    var u = roomUrl(r);
    overlay('<h2>📱 Позвать за стол</h2>' +
      '<div class="dim" style="margin-bottom:6px">Друг наводит камеру iPhone на код (или в «Жучьем Козыре» → «Присоединиться»). Нужен интернет на обоих телефонах. Вылетевший игрок по этому же коду вернётся на своё место.</div>' +
      codeBox(u, u) +
      '<div class="dim" style="margin-top:6px">Код стола: <b style="color:var(--gold);font-size:16px">' + r.toUpperCase() + '</b></div>' +
      (mode == "host" ? (pollFails ? '<div class="banner" style="margin-top:8px;text-align:left">Нет связи с сервером — без интернета приглашайте обменом кодами ниже.</div>' : '') +
        '<details style="margin-top:8px;text-align:left"><summary class="dim">Нет интернета? Обмен кодами по Wi‑Fi</summary><br><button class="sec" style="width:100%" onclick="kzInviteManual()">🔁 Обменяться кодами</button></details>' : '') +
      '<br><button class="sec" onclick="overlay(\'\')">Закрыть</button>');
    sticky();
  };

  /** Запасной путь без интернета: хозяин показывает код, гость отвечает своим. */
  window.kzInviteManual = function () {
    if (mode != "host") return;
    if (pending && pending.pc && !pending.link) { try { pending.pc.close() } catch (e) {} }
    var pc = newPc(), dc = pc.createDataChannel("kz", { ordered: true });
    var peer = { pc: pc, dc: dc, link: null, manual: true };
    pending = peer;
    overlay('<h2>Приглашение</h2><div class="dim">Готовлю код…</div>'); sticky();
    attach(peer);
    var fail = pc.onconnectionstatechange;
    pc.onconnectionstatechange = function () {
      fail();
      if (pc.connectionState == "failed" && pending === peer) { overlay('<h2>Не соединилось</h2><div class="dim">Проверьте, что оба телефона в одной Wi‑Fi сети или на одной точке доступа, и пригласите ещё раз.</div><br><button onclick="kzInviteManual()">Пригласить ещё раз</button> <button class="sec" onclick="overlay(\'\')">Закрыть</button>'); sticky() }
    };
    warmCamera().then(function () { return pc.createOffer() }).then(function (o) { return pc.setLocalDescription(o) })
      .then(function () { return gathered(pc) }).then(function () {
        if (pending !== peer) return;
        var code = pack(pc.localDescription.sdp, "o");
        overlay('<h2>🔁 Обмен кодами</h2>' + (noNet(code) ? NONET : "") +
          '<div class="dim" style="margin-bottom:6px"><b>1.</b> Гость открывает «Жучий Козырь» → «Присоединиться» и наводит камеру на этот код.</div>' +
          codeBox(code, joinUrl(code)) +
          '<div class="dim" style="margin:10px 0 6px"><b>2.</b> Гость покажет свой код — отсканируйте его:</div>' +
          '<button style="width:100%" onclick="kzScanAnswer()">📷 Сканировать ответ гостя</button><br><br>' +
          '<button class="sec" onclick="kzCancel()">Отмена</button>'); sticky();
      }).catch(function (e) { overlay('<h2>Ошибка</h2><div class="dim">' + esc(e.message || e) + '</div><br><button class="sec" onclick="overlay(\'\')">Закрыть</button>') });
  };

  window.kzScanAnswer = function () {
    var peer = pending;
    if (!peer) return;
    scan("Ответ гостя", "Наведите камеру на код на экране гостя", function (t) {
      var d = unpack(t);
      if (!d || d.r != "a") { toast("Это не ответ гостя — отсканируйте код с его экрана"); kzScanAnswer(); return }
      overlay('<h2>Соединяю…</h2><div class="dim">Секунду</div>');
      peer.pc.setRemoteDescription({ type: "answer", sdp: toSdp(d) }).catch(function (e) {
        overlay('<h2>Не получилось</h2><div class="dim">' + esc(e.message || e) + '</div><br><button onclick="kzInviteManual()">Пригласить ещё раз</button>');
      });
      setTimeout(function () {
        if (!peer.link && pending === peer) overlay('<h2>Не соединилось</h2><div class="dim">Телефоны не видят друг друга. Оба должны быть в одной Wi‑Fi сети или на точке доступа одного из телефонов. Иногда помогает выключить и включить Wi‑Fi.</div><br><button onclick="kzInviteManual()">Пригласить ещё раз</button> <button class="sec" onclick="overlay(\'\')">Закрыть</button>');
      }, 15000);
    });
  };

  function closeHost() {
    clearTimeout(pollT); room = null;
    try { hostObj && hostObj.close() } catch (e) {}
    peers.forEach(function (p) { try { p.pc.close() } catch (e) {} });
    if (pending) { try { pending.pc.close() } catch (e) {} }
    hostObj = null; localLink = null; peers = []; pending = null;
  }

  // ---------------------------------------------------------------- гость
  window.kzJoin = function (codeFromLink) {
    if (!me.name) { pendingJoin = codeFromLink || ""; show("setup"); return }
    if (codeFromLink) { joinWith(codeFromLink); return }
    scan("Присоединиться", "Наведите камеру на QR-код на экране хозяина стола", joinWith);
  };

  function joinWith(text) {
    text = String(text || "").trim();
    var rm = text.match(/#r=([a-z0-9]{4,10})/i) || (/^[a-z0-9]{6}$/i.test(text) ? [0, text] : null);
    if (rm) { joinRoom(rm[1].toLowerCase()); return }
    var d = unpack(text);
    if (!d || d.r != "o") {
      if (/^https?:\/\/\d+\.\d+\.\d+\.\d+/.test(text)) { location.href = text; return }   // QR из Android-приложения
      toast("Это не код стола"); return;
    }
    joinManual(d);
  }

  /** Гость через сервер: предложение хозяину, ждём ответ. Связь пропала — повторяем сами. */
  function joinRoom(r) {
    dropGuest(); leaving = false;
    mode = "guest"; guestRoom = r; guestTry = 0;
    store.set("kz_last", JSON.stringify({ rtc: r, t: Date.now() }));
    overlay('<h2>Подключаюсь…</h2><div class="dim">Стол ' + r.toUpperCase() + '</div><br><button class="sec" onclick="kzExit()">Отмена</button>'); sticky();
    guestConnect();
  }
  function guestConnect() {
    clearTimeout(guestT);
    if (mode != "guest" || !guestRoom || leaving) return;
    if (guestPc) { try { guestPc.close() } catch (e) {} }
    guestTry++;
    var pc = newPc(), dc = pc.createDataChannel("kz", { ordered: true }), key = "g" + rid(8), r = guestRoom, done = false;
    guestPc = pc; guestDc = null; guestKey = key;
    function again(why) {
      if (done || guestPc !== pc || mode != "guest" || leaving) return;
      done = true; try { pc.close() } catch (e) {}
      if (window.connInd) connInd(2);
      if (guestTry == 3) toast(why || "Хозяин стола не отвечает — пробую ещё…");
      if (guestTry >= 2 && !camGranted) warmCamera();   // Safari показывает адрес телефона в сети только после разрешения камеры
      guestT = setTimeout(guestConnect, Math.min(6000, 1500 * guestTry));
    }
    dc.onopen = function () {
      guestDc = dc; guestTry = 0; lastRx = Date.now(); overlay(""); if (window.connInd) connInd(1);
      store.set("kz_last", JSON.stringify({ rtc: r, t: Date.now() }));
      hello();
    };
    dc.onmessage = function (ev) { lastRx = Date.now(); var m; try { m = JSON.parse(ev.data) } catch (x) { return } window.onMsg(m) };
    dc.onclose = function () { if (guestDc === dc) guestDc = null; again("Связь со столом прервалась — переподключаюсь…") };
    pc.onconnectionstatechange = function () { if (pc.connectionState == "failed") again() };
    pc.createOffer().then(function (o) { return pc.setLocalDescription(o) }).then(function () { return gathered(pc) })
      .then(function () { return sig("", { room: r, to: "host", from: key, body: { offer: pc.localDescription.sdp } }) })
      .then(function () {
        var t0 = Date.now();
        (function wait() {
          if (done || guestPc !== pc) return;
          if (Date.now() - t0 > 20000) { again(); return }
          sig("?room=" + r + "&to=" + key).then(function (d) {
            var m = (d.messages || []).filter(function (x) { return x.body && x.body.answer })[0];
            if (m) pc.setRemoteDescription({ type: "answer", sdp: m.body.answer }).catch(function () { again() });
            else setTimeout(wait, 1000);
          }).catch(function () { setTimeout(wait, 2500) });
        })();
        setTimeout(function () { if (!guestDc && !done && guestPc === pc) again() }, 35000);
      }).catch(function () { again("Нет интернета — жду связь…") });
  }
  // тишина больше 12 с (хозяин пингует раз в 4 с) — связь мертва, переподключаемся
  setInterval(function () {
    if (mode == "guest" && guestDc && guestDc.readyState == "open" && Date.now() - lastRx > 12000) { try { guestDc.close() } catch (e) {} }
  }, 3000);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState != "visible" || mode != "guest" || !guestRoom) return;
    if (!guestDc || guestDc.readyState != "open" || Date.now() - lastRx > 6000) { guestTry = 0; guestConnect() }
  });

  /** Без интернета: ответ на код хозяина. */
  function joinManual(d) {
    dropGuest();
    mode = "guest";
    var pc = newPc(); guestPc = pc;
    overlay('<h2>Подключаюсь…</h2><div class="dim">Готовлю ответ для хозяина</div>');
    pc.ondatachannel = function (e) {
      var dc = e.channel; guestDc = dc;
      dc.onopen = function () { overlay(""); lastRx = Date.now(); hello() };
      dc.onmessage = function (ev) { lastRx = Date.now(); var m; try { m = JSON.parse(ev.data) } catch (x) { return } window.onMsg(m) };
      dc.onclose = function () {
        if (mode != "guest" || guestDc !== dc) return;
        guestDc = null;
        overlay('<h2>Связь с хозяином потеряна</h2><div class="dim">Попросите хозяина нажать «📱» и отсканируйте его код ещё раз — вы вернётесь на своё место.</div><br>' +
          '<button onclick="kzJoin()">📷 Сканировать код хозяина</button> <button class="sec" onclick="kzExit()">Выйти</button>');
      };
    };
    warmCamera().then(function () { return pc.setRemoteDescription({ type: "offer", sdp: toSdp(d) }) })
      .then(function () { return pc.createAnswer() }).then(function (a) { return pc.setLocalDescription(a) })
      .then(function () { return gathered(pc) }).then(function () {
        if (guestPc !== pc || (guestDc && guestDc.readyState == "open")) return;
        var code = pack(pc.localDescription.sdp, "a");
        overlay('<h2>Покажите хозяину</h2>' + (noNet(code) ? NONET : "") +
          '<div class="dim" style="margin-bottom:6px">Хозяин нажимает «Сканировать ответ гостя» и наводит камеру на этот код.</div>' +
          codeBox(code) + '<div class="dim" style="margin-top:8px">Как только хозяин отсканирует — вы за столом.</div><br>' +
          '<button class="sec" onclick="kzCancel()">Отмена</button>');
      }).catch(function (e) {
        overlay('<h2>Не получилось</h2><div class="dim">' + esc(e.message || e) + '</div><br><button onclick="kzJoin()">Ещё раз</button> <button class="sec" onclick="kzCancel()">Закрыть</button>');
      });
  }

  function dropGuest() {
    clearTimeout(guestT);
    var pc = guestPc, dc = guestDc;
    guestDc = null; guestPc = null;
    if (dc) { try { dc.close() } catch (e) {} }
    if (pc) { try { pc.close() } catch (e) {} }
    if (mode == "guest") mode = null;
  }
  function forgetGuest() { leaving = true; guestRoom = null; store.set("kz_last", ""); if (window.connInd) connInd(0) }
  window.kzExit = function () { overlay(""); forgetGuest(); dropGuest(); mode = null; lobby = null; st = null; show("rooms") };

  // ---------------------------------------------------------------- подмена сети index.html
  function hello() { window.send(helloMsg()) }

  // онлайн-комнаты (index.html: onlineRoom/ONLINE) идут обычным WebSocket — как у страницы Android-хоста
  var origSend = window.send, origConnect = window.connect, origLeave = window.leave;
  function online() { return !!window.onlineRoom }
  window.send = function (o) {
    if (online()) return origSend(o);
    var t = JSON.stringify(o);
    if (mode == "host" && localLink) localLink.receive(t);
    else if (mode == "guest" && guestDc && guestDc.readyState == "open") { try { guestDc.send(t) } catch (e) {} }
  };
  window.connect = function () { if (online()) { dropGuest(); if (mode == "host") closeHost(); mode = null; origConnect() } };
  window.loadRooms = function () {};
  window.leave = function () {
    if (online()) return origLeave();
    if (mode == "host") {
      if (!confirm("Закрыть стол? Все гости отключатся.")) return;
      closeHost();
    } else if (mode == "guest") {
      window.send({ t: "leave" });
      forgetGuest();
      setTimeout(dropGuest, 300);
    }
    mode = null; lobby = null; st = null; overlay(""); show("rooms");
  };
  var origOnMsg = window.onMsg;
  window.onMsg = function (m) {
    if (m.t == "closed") {
      if (mode == "guest") { forgetGuest(); dropGuest() }
      if (mode == "host") closeHost();
      mode = null;
    }
    origOnMsg(m);
  };

  // лобби: вместо адреса стола — приглашение по QR
  var origRenderLobby = window.renderLobby;
  window.renderLobby = function () {
    origRenderLobby();
    if (online()) { var kb = $("kzInv"); if (kb) kb.innerHTML = ""; var ip = $("inviteQr"); if (ip) ip.parentNode.style.display = ""; $("inviteUrl").style.display = ""; return }
    var img = $("inviteQr"); if (img) { img.removeAttribute("src"); img.style.display = "none" }
    var url = $("inviteUrl"); if (url) url.style.display = "none";
    var box = $("kzInv");
    if (!box && img) { box = document.createElement("div"); box.id = "kzInv"; img.parentNode.appendChild(box) }
    if (!box) return;
    var panel = box.parentNode;
    if (mode == "host") {
      panel.style.display = "";
      box.innerHTML = '<button style="width:100%" onclick="kzInvite()">📱 Пригласить игроков (QR)</button>' +
        '<div class="dim" style="margin-top:6px">Гости наводят камеру на QR — и они за столом. Код стола: <b style="color:var(--gold)">' + (room || "").toUpperCase() + '</b>.<br>' +
        '⚠️ Стол живёт на этом телефоне: не закрывайте и не сворачивайте Safari, пока идёт игра — иначе у всех пропадёт связь.</div>';
    } else if (mode == "guest" && guestRoom) {
      panel.style.display = "";
      box.innerHTML = '<button class="sec" style="width:100%" onclick="kzInvite()">📱 Позвать ещё друга (QR стола)</button>';
    } else panel.style.display = "none";
  };
  var origRender = window.render;
  window.render = function () {
    origRender();
    var b = $("qrBtn"); if (b) b.style.display = online() || mode == "host" || (mode == "guest" && guestRoom) ? "flex" : "none";
  };

  // ---------------------------------------------------------------- главный экран
  var pendingJoin = null;
  function buildHome() {
    $("rooms").innerHTML =
      '<div class="top"><div class="ib" onclick="show(\'setup\')">👤</div><div class="t">♠ Жучий Козырь</div><div id="coinsTop" style="color:var(--gold);font-weight:700"></div></div>' +
      '<div class="scroll">' +
      '<div id="installHint" class="banner" style="display:none">📲 Добавьте «Жучий Козырь» на экран «Домой»: кнопка «Поделиться» <b>⬆︎</b> внизу Safari → «На экран „Домой“». Тогда игра откроется и без интернета.</div>' +
      '<button style="width:100%;margin:6px 0 10px;padding:16px" onclick="kzHost()">🃏 Создать стол</button>' +
      '<button class="blue" style="width:100%;padding:16px" onclick="kzJoin()">📷 Присоединиться к столу</button>' +
      '<button class="sec" style="width:100%;margin-top:10px;padding:16px" onclick="show(\'online\')">🌐 Играть онлайн (через интернет)</button>' +
      '<div class="panel" style="margin-top:14px"><h2>Как играть вместе</h2><div class="dim" style="font-size:14px;line-height:1.45">' +
      '1. Один жмёт «Создать стол», в лобби — «📱 Пригласить игроков» и показывает QR-код.<br>' +
      '2. Гость наводит камеру на код (или «Присоединиться к столу») — и он за столом. Нужен интернет (хватит мобильного).<br>' +
      '3. Вылетел или свернул игру — «Жучий Козырь» сам вернёт вас на ваше место.<br>' +
      'Без интернета: все в одной Wi‑Fi сети, приглашение — «Обмен кодами».<br>' +
      '4. С ботами можно играть и одному: «Создать стол» → «+ Бот» → «Начать игру».<br><br>' +
      'Если стол создал Android с приложением «Жучий Козырь» — просто наведите камеру iPhone на QR-код в его лобби.</div></div>' +
      '<div class="dim" style="text-align:center;font-size:11px">Веб-версия ' + VERSION + '</div>' +
      '</div>';
  }
  var origShowInvite = window.showInvite;
  window.showInvite = function () { if (online()) origShowInvite(); else window.kzInvite() };
  var origShow = window.show;
  window.show = function (id) {
    origShow(id);
    if (id == "rooms" && pendingJoin !== null && me.name) { var c = pendingJoin; pendingJoin = null; window.kzJoin(c || undefined) }
  };

  function start() {
    buildHome();
    var h = location.hash;
    if (h.indexOf("#j=") == 0 || h.indexOf("#r=") == 0) { pendingJoin = h; try { history.replaceState({ kz: 0 }, "", location.pathname) } catch (e) {} }
    if (!me.name) show("setup"); else show("rooms");
    // вылетели из-за стола (страницу выгрузили, перезапустили) — возвращаемся сами
    if (pendingJoin === null && me.name) {
      var l = null; try { l = JSON.parse(store.get("kz_last")) } catch (e) {}
      if (l && Date.now() - l.t < 3 * 3600e3) { if (l.rtc) joinRoom(l.rtc); else if (l.room) resumeTable() }
    }
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(function (e) { log("sw", e) });
  }
  start();
})();
