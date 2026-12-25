/*
 * Whot! client runtime — WebRTC P2P (PeerJS), reconnection, heartbeat,
 * skew-free turn clock, and cached DOM rendering.
 */
(function () {
  "use strict";

  var E = window.WhotEngine;
  var $ = function (id) { return document.getElementById(id); };

  if (!E) {
    $("lobbyHint").textContent = "game engine failed to load — please refresh";
    $("lobbyHint").className = "hint err";
    return;
  }

  /* ================= PeerJS loader with CDN fallback ================= */
  var PEER_FALLBACKS = [
    "https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js",
    "https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js"
  ];
  var peerLoadPromise = null;

  function ensurePeerJS() {
    if (typeof window.Peer !== "undefined") return Promise.resolve(window.Peer);
    if (peerLoadPromise) return peerLoadPromise;
    peerLoadPromise = new Promise(function (resolve, reject) {
      var idx = 0;
      function next() {
        if (typeof window.Peer !== "undefined") { resolve(window.Peer); return; }
        if (idx >= PEER_FALLBACKS.length) {
          peerLoadPromise = null;
          reject(new Error("networking library unavailable"));
          return;
        }
        var s = document.createElement("script");
        s.src = PEER_FALLBACKS[idx++];
        s.async = true;
        s.onload = function () {
          if (typeof window.Peer !== "undefined") resolve(window.Peer);
          else next();
        };
        s.onerror = next;
        document.head.appendChild(s);
      }
      next();
    });
    return peerLoadPromise;
  }

  /* ================= constants & ICE config ================= */
  var TURN_MS = 30000;
  var HEARTBEAT_MS = 4000;
  var DEAD_LINK_MS = 13000;
  var JOIN_TIMEOUT_MS = 22000;
  var P2P_FALLBACK_MS = 6500;
  var RELAY_JOIN_TIMEOUT_MS = 9000;
  var MOVE_INFLIGHT_TIMEOUT_MS = 4500;
  var MAX_RECONNECT_ATTEMPTS = 6;
  var RECONNECT_DELAYS = [1200, 2200, 3500, 5000, 7500, 10000];
  var SIG_BACKOFF = [1000, 2000, 4000, 8000, 15000];
  var CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  var RELAY_URL = "wss://broker.emqx.io:8084/mqtt";

  // Working STUN + PeerJS EU/US TURN relays (openrelay.metered.ca was retired to 192.0.2.1).
  var ICE = {
    iceCandidatePoolSize: 4,
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun.cloudflare.com:3478" },
      {
        urls: [
          "turn:eu-0.turn.peerjs.com:3478",
          "turn:us-0.turn.peerjs.com:3478",
          "turn:eu-0.turn.peerjs.com:3478?transport=tcp",
          "turn:us-0.turn.peerjs.com:3478?transport=tcp"
        ],
        username: "peerjs",
        credential: "peerjsp"
      }
    ]
  };

  /* ================= minimal MQTT 3.1.1 over WSS relay ================= */
  var _te = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  var _td = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;

  function mqttEncLen(n) {
    var out = [];
    do {
      var b = n % 128;
      n = Math.floor(n / 128);
      if (n > 0) b |= 128;
      out.push(b);
    } while (n > 0);
    return out;
  }
  function mqttEncStr(s) {
    var b = _te.encode(s);
    var out = new Uint8Array(2 + b.length);
    out[0] = (b.length >> 8) & 255;
    out[1] = b.length & 255;
    out.set(b, 2);
    return out;
  }
  function mqttConcat(parts) {
    var total = 0, i;
    for (i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total), off = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
    return out;
  }
  function mqttPktConnect(clientId) {
    var body = mqttConcat([new Uint8Array([0, 4, 77, 81, 84, 84, 4, 2, 0, 45]), mqttEncStr(clientId)]);
    return mqttConcat([new Uint8Array([0x10].concat(mqttEncLen(body.length))), body]);
  }
  function mqttPktSubscribe(pid, topic) {
    var body = mqttConcat([new Uint8Array([(pid >> 8) & 255, pid & 255]), mqttEncStr(topic), new Uint8Array([0])]);
    return mqttConcat([new Uint8Array([0x82].concat(mqttEncLen(body.length))), body]);
  }
  function mqttPktPublish(topic, text) {
    var body = mqttConcat([mqttEncStr(topic), _te.encode(text)]);
    return mqttConcat([new Uint8Array([0x30].concat(mqttEncLen(body.length))), body]);
  }

  function createMqttClient(url, subTopic, handlers) {
    if (typeof WebSocket === "undefined" || !_te || !_td) {
      setTimeout(function () { if (handlers.onError) handlers.onError("unsupported"); }, 0);
      return { publish: function () {}, close: function () {}, ready: false };
    }
    var ws = null;
    var buf = new Uint8Array(0);
    var pingTimer = null;
    var closed = false;
    var subscribed = false;
    var clientId = "lzw_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    var api = {
      ready: false,
      publish: function (topic, obj) {
        if (closed || !ws || ws.readyState !== 1) return false;
        try {
          ws.send(mqttPktPublish(topic, JSON.stringify(obj)));
          return true;
        } catch (e) {
          return false;
        }
      },
      close: function () {
        if (closed) return;
        closed = true;
        api.ready = false;
        clearInterval(pingTimer);
        if (ws) {
          try { if (ws.readyState === 1) ws.send(new Uint8Array([0xE0, 0x00])); } catch (e) {}
          try { ws.close(); } catch (e) {}
          ws = null;
        }
      }
    };

    function drain() {
      var off = 0;
      while (off + 2 <= buf.length) {
        var hdr = buf[off];
        var type = hdr >> 4;
        var mult = 1, rem = 0, i = off + 1, doneLen = false;
        while (i < buf.length) {
          var b = buf[i++];
          rem += (b & 127) * mult;
          mult *= 128;
          if ((b & 128) === 0) { doneLen = true; break; }
          if (mult > 2097152) { api.close(); return; }
        }
        if (!doneLen || i + rem > buf.length) break;
        var pStart = i, pEnd = i + rem;
        if (type === 2) { // CONNACK
          if (rem >= 2 && buf[pStart + 1] === 0) {
            try { ws.send(mqttPktSubscribe(1, subTopic)); } catch (e) {}
          } else {
            if (handlers.onError) handlers.onError("connack");
            api.close();
            return;
          }
        } else if (type === 9) { // SUBACK
          if (!subscribed) {
            subscribed = true;
            api.ready = true;
            pingTimer = setInterval(function () {
              if (!closed && ws && ws.readyState === 1) {
                try { ws.send(new Uint8Array([0xC0, 0x00])); } catch (e) {}
              }
            }, 25000);
            if (handlers.onReady) handlers.onReady();
          }
        } else if (type === 3) { // PUBLISH
          var qos = (hdr >> 1) & 3;
          var tLen = (buf[pStart] << 8) | buf[pStart + 1];
          var topic = _td.decode(buf.subarray(pStart + 2, pStart + 2 + tLen));
          var mStart = pStart + 2 + tLen + (qos > 0 ? 2 : 0);
          var raw = _td.decode(buf.subarray(mStart, pEnd));
          try {
            var parsed = JSON.parse(raw);
            if (handlers.onMessage) handlers.onMessage(topic, parsed);
          } catch (e) {}
        }
        off = pEnd;
      }
      buf = off > 0 ? buf.subarray(off) : buf;
    }

    try {
      ws = new WebSocket(url, "mqtt");
      ws.binaryType = "arraybuffer";
    } catch (e) {
      setTimeout(function () { if (handlers.onError) handlers.onError("ws-init"); }, 0);
      return api;
    }

    ws.onopen = function () {
      if (closed) return;
      try { ws.send(mqttPktConnect(clientId)); } catch (e) {}
    };
    ws.onmessage = function (ev) {
      if (closed || !(ev.data instanceof ArrayBuffer)) return;
      buf = mqttConcat([buf, new Uint8Array(ev.data)]);
      drain();
    };
    ws.onerror = function () {
      if (!closed && handlers.onError) handlers.onError("ws-err");
    };
    ws.onclose = function () {
      clearInterval(pingTimer);
      api.ready = false;
      if (!closed) {
        closed = true;
        if (handlers.onClose) handlers.onClose();
      }
    };
    return api;
  }

  // Adapter giving a WSS relay session the exact same interface as a PeerJS DataConnection.
  function createRelayConn(sendFn, closeFn) {
    var handlers = {};
    var rc = {
      open: true,
      transport: "relay",
      on: function (ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); return rc; },
      _emit: function (ev, arg) {
        var list = handlers[ev];
        if (!list) return;
        list.slice().forEach(function (fn) { fn(arg); });
      },
      send: function (msg) {
        if (!rc.open) throw new Error("relay closed");
        if (!sendFn(msg)) throw new Error("relay publish failed");
      },
      close: function () {
        if (!rc.open) return;
        rc.open = false;
        if (closeFn) try { closeFn(); } catch (e) {}
        rc._emit("close");
      }
    };
    return rc;
  }

  /* ================= session token & preferences ================= */
  function getSessionToken() {
    try {
      var t = sessionStorage.getItem("whot_token");
      if (t && t.length >= 8) return t;
      t = Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem("whot_token", t);
      return t;
    } catch (e) {
      return Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
  }
  var myToken = getSessionToken();

  var sortHand = false;
  try {
    $("nameIn").value = localStorage.getItem("whot_name") || "";
    sortHand = localStorage.getItem("whot_sort") === "1";
  } catch (e) {}

  function readName() {
    var n = ($("nameIn").value || "").trim().replace(/\s+/g, " ").slice(0, 16);
    return n || "Player";
  }
  function rememberName(n) { try { localStorage.setItem("whot_name", n); } catch (e) {} }

  function readRules() {
    var p2 = $("rulePick2").checked;
    var p3 = $("rulePick3").checked;
    var stack = (p2 || p3) && $("ruleStack").checked;
    return { pick2: p2, pick3: p3, stacking: stack };
  }
  function syncStackCheckbox() {
    var anyPick = $("rulePick2").checked || $("rulePick3").checked;
    var stackEl = $("ruleStack");
    stackEl.disabled = !anyPick;
    if (!anyPick) stackEl.checked = false;
    var label = stackEl.closest(".rs-item");
    if (label) label.classList.toggle("disabled", !anyPick);
  }
  function rulesText(rules) {
    if (!rules) return "";
    var p = [];
    if (rules.pick2) p.push("pick 2");
    if (rules.pick3) p.push("pick 3");
    if (rules.stacking && (rules.pick2 || rules.pick3)) p.push("stacking");
    return p.length ? p.join(" \u00B7 ") : "no picks";
  }

  /* ================= card art ================= */
  var SHAPE_ORDER = { circle: 0, triangle: 1, cross: 2, square: 3, star: 4, whot: 5 };
  var SHAPE_SVG = {
    circle: '<svg class="shape" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none"/></svg>',
    triangle: '<svg class="shape" viewBox="0 0 24 24" aria-hidden="true"><polygon points="12,4 20.5,19 3.5,19" fill="none"/></svg>',
    cross: '<svg class="shape" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5 L19 19 M19 5 L5 19" fill="none"/></svg>',
    square: '<svg class="shape" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="1.5" fill="none"/></svg>',
    star: '<svg class="shape" viewBox="0 0 24 24" aria-hidden="true"><polygon points="12,3 14.7,9.3 21.5,9.7 16.2,14 18,20.7 12,16.9 6,20.7 7.8,14 2.5,9.7 9.3,9.3" fill="none"/></svg>'
  };
  var PW_BADGE = { 1: "HOLD", 2: "+2", 5: "+3", 8: "SUS", 14: "MKT" };
  var PW_TITLE = {
    1: "Hold on \u2014 play again",
    2: "Pick two for the next player",
    5: "Pick three for the next player",
    8: "Suspension \u2014 skip the next player",
    14: "General market \u2014 everyone else draws 1"
  };

  function cardHTML(idx, cls, interactive) {
    var c = E.DECK[idx];
    var a11y = interactive
      ? ' role="button" tabindex="0" aria-label="Play ' + (c.s === "whot" ? "Whot 20" : c.s + " " + c.n) + '"'
      : "";
    if (c.s === "whot") {
      return '<div class="card whot ' + (cls || "") + '" data-idx="' + idx + '"' + a11y + ">" +
        '<span class="num">20</span><span class="whot-mark">WHOT!</span><span class="num bot">20</span></div>';
    }
    var pw = PW_BADGE[c.n] ? '<span class="pw" title="' + PW_TITLE[c.n] + '">' + PW_BADGE[c.n] + "</span>" : "";
    return '<div class="card ' + (cls || "") + '" data-idx="' + idx + '" title="' + c.s + " " + c.n + '"' + a11y + ">" +
      '<span class="num">' + c.n + "</span>" + SHAPE_SVG[c.s] + pw +
      '<span class="num bot">' + c.n + "</span></div>";
  }

  function backsHTML(n) {
    var out = "", i, m = Math.min(n, 12);
    for (i = 0; i < m; i++) out += '<div class="card back"></div>';
    return out;
  }

  function fallbackNote(l) {
    if (l.kind === "play" && l.card !== null && l.card !== undefined) {
      var c = E.DECK[l.card];
      return "played " + (c.s === "whot" ? "a Whot" : c.s + " " + c.n);
    }
    if (l.kind === "out") return "left the table";
    if (l.kind === "pick" || l.kind === "draw") return "went to market";
    return "\u2026";
  }

  /* ================= runtime state ================= */
  var role = null;             // "host" | "guest" | null
  var peer = null;
  var conn = null;
  var hostRelay = null;        // host: background WSS MQTT listener for relay fallback
  var hostRelayRetry = null;
  var guestRelay = null;       // guest: WSS MQTT client when using relay fallback
  var p2pFallbackTimer = null;
  var relayJoinTimer = null;
  var relayHelloTimer = null;
  var activeTransport = "p2p"; // "p2p" | "relay"
  var connState = "idle";      // "idle" | "connecting" | "connected" | "reconnecting" | "disconnected"
  var state = null;            // host: full engine state
  var view = null;             // guest: last view received
  var mySeat = 0;
  var myName = "Player";
  var myRules = null;
  var names = ["", ""];
  var score = { a: 0, b: 0, d: 0 };
  var scoredState = null;
  var sides = [0, 1];
  var roomCode = null;
  var guestToken = null;       // host: session token of seated guest
  var createTries = 0;
  var pendingWhot = null;
  var busyLobby = false;

  // timers & network health
  var turnEndsAt = 0;          // host: deadline epoch; guest: local skew-free deadline epoch
  var pausedTurnLeftMs = 0;    // host: saved ms while opponent temporarily disconnected
  var tickInterval = null;
  var heartbeatInterval = null;
  var joinTimer = null;
  var sigRetryTimer = null;
  var sigRetryCount = 0;
  var reconnectTimer = null;
  var reconnectAttempt = 0;
  var lastSeenAt = 0;
  var rttMs = null;

  // guest in-flight move & rematch guards
  var inFlightMoves = null;
  var inFlightTimer = null;
  var rematchPending = false;

  // render caches (prevent unnecessary DOM teardown)
  var cache = {
    oppCount: -1,
    pileSig: "",
    handSig: "",
    marketN: -1,
    rulesSig: "",
    timerSig: "",
    topCardIdx: -1
  };

  function resetRenderCache() {
    cache.oppCount = -1;
    cache.pileSig = "";
    cache.handSig = "";
    cache.marketN = -1;
    cache.rulesSig = "";
    cache.timerSig = "";
    cache.topCardIdx = -1;
  }

  function freshSides() { sides = Math.random() < 0.5 ? [0, 1] : [1, 0]; }

  function countFinishedGame() {
    if (role !== "host" || !state || !state.over || state === scoredState) return;
    scoredState = state;
    if (state.over.winner === null) score.d++;
    else if (state.over.winner === 0) score.a++;
    else score.b++;
  }

  function armTurnTimer(ms) {
    if (role !== "host") return;
    pausedTurnLeftMs = 0;
    turnEndsAt = (state && !state.over) ? (Date.now() + (ms > 0 ? ms : TURN_MS)) : 0;
  }

  function inject(v) {
    var isPaused = connState !== "connected";
    var leftMs = 0;
    if (state && !state.over) {
      leftMs = isPaused
        ? Math.max(0, pausedTurnLeftMs)
        : Math.max(0, turnEndsAt - Date.now());
    }
    v.names = [names[0], names[1]];
    v.score = { a: score.a, b: score.b, d: score.d };
    v.sides = sides.slice();
    v.turnLeftMs = leftMs;
    v.paused = isPaused;
    return v;
  }

  function currentView() {
    if (role === "host") {
      if (!state) return null;
      return inject(E.view(state, 0));
    }
    return view;
  }

  /* ================= UI helpers ================= */
  var toastTimer = null;
  var toastHideTimer = null;
  function toast(msg) {
    var t = $("toast");
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    t.textContent = msg;
    t.hidden = false;
    t.style.opacity = "1";
    toastTimer = setTimeout(function () {
      t.style.opacity = "0";
      toastHideTimer = setTimeout(function () { t.hidden = true; }, 260);
    }, 2600);
  }

  function setLobbyBusy(busy, label) {
    busyLobby = busy;
    $("btnCreate").disabled = busy;
    $("btnJoin").disabled = busy;
    $("nameIn").disabled = busy;
    $("codeIn").disabled = busy;
    if (label) {
      $("lobbyHint").className = "hint";
      $("lobbyHint").textContent = label;
    }
  }

  function show(section) {
    $("lobby").hidden = section !== "lobby";
    $("waiting").hidden = section !== "waiting";
    $("table").hidden = section !== "table";
    $("gameHead").hidden = section === "table";
    if (section === "table") startTickLoop();
    else stopTickLoop();
  }

  function setConnState(nextState, bannerMsg) {
    connState = nextState;
    var dot = $("connDot");
    if (dot) {
      dot.className = "conn-dot " + nextState;
      var modeLbl = activeTransport === "relay" ? "Relay" : "P2P";
      var tip = nextState === "connected"
        ? ("Connected \u00B7 " + modeLbl + (rttMs !== null ? " (" + rttMs + "ms)" : ""))
        : nextState === "reconnecting" ? "Reconnecting\u2026"
        : nextState === "disconnected" ? "Disconnected"
        : "Connecting\u2026";
      dot.title = tip;
      dot.setAttribute("aria-label", tip);
    }

    var banner = $("connBanner");
    if (!banner) return;
    var showBanner = !$("table").hidden && (nextState === "reconnecting" || nextState === "disconnected");
    banner.hidden = !showBanner;
    if (showBanner) {
      $("connBannerText").textContent = bannerMsg || (
        role === "host"
          ? "Opponent disconnected \u2014 waiting for them to reconnect\u2026"
          : "Connection dropped \u2014 reconnecting\u2026"
      );
      $("btnClaimWin").hidden = !(role === "host" && state && !state.over);
      $("btnRetryNow").hidden = role !== "guest";
    }
  }

  function updateSortBtn() {
    var btn = $("btnSort");
    if (!btn) return;
    btn.classList.toggle("active", sortHand);
    btn.setAttribute("aria-pressed", sortHand ? "true" : "false");
    btn.textContent = sortHand ? "Sorted" : "Sort";
  }

  function sortCards(list) {
    return list.slice().sort(function (a, b) {
      var ca = E.DECK[a], cb = E.DECK[b];
      var sa = SHAPE_ORDER[ca.s], sb = SHAPE_ORDER[cb.s];
      if (sa !== sb) return sa - sb;
      return ca.n - cb.n;
    });
  }

  function renderRulesPopover(rules) {
    var sig = rulesText(rules);
    if (sig === cache.rulesSig) return;
    cache.rulesSig = sig;
    var el = $("rulesActiveLine");
    if (!el || !rules) return;
    var parts = [];
    if (rules.pick2) parts.push("2 = Pick Two");
    if (rules.pick3) parts.push("5 = Pick Three");
    if (!rules.pick2 && !rules.pick3) parts.push("Pick Two & Pick Three are OFF");
    if (rules.stacking && (rules.pick2 || rules.pick3)) parts.push("Stacking ON (counter with same number)");
    el.textContent = "This room: " + parts.join(" \u00B7 ") + ".";
  }

  /* ================= rendering ================= */
  function render() {
    var v = currentView();
    if (!v || $("table").hidden) return;
    var opp = 1 - mySeat;
    var paused = !!v.paused || connState !== "connected";
    var myTurn = !v.over && !paused && v.turn === mySeat;
    var oppName = (v.names && v.names[opp]) || "Opponent";

    // Auto-close stale Whot shape picker if turn ended or card left hand
    if (pendingWhot !== null && (!myTurn || !v.hand || v.hand.indexOf(pendingWhot) < 0)) {
      pendingWhot = null;
      $("callOverlay").hidden = true;
    }

    // identity + score + rules line
    $("myNameLbl").textContent = myName;
    $("oppNameLbl").textContent = oppName;
    $("oppFanName").textContent = "\uD83D\uDC97 " + oppName;
    $("brandSub").textContent = "Room " + (roomCode || "-----") + " \u00B7 " + rulesText(v.rules || myRules);
    renderRulesPopover(v.rules || myRules);

    var sc = v.score || { a: 0, b: 0, d: 0 };
    $("scoreYou").textContent = mySeat === 0 ? sc.a : sc.b;
    $("scoreOpp").textContent = mySeat === 0 ? sc.b : sc.a;
    $("scoreDraws").textContent = sc.d ? " (+" + sc.d + " draws)" : "";

    // player bars — sides randomised each match; highlight follows the turn
    var row = $("playersRow");
    var youLeft = !v.sides || v.sides[0] === mySeat;
    if (youLeft) {
      if (row.firstElementChild !== $("youBar")) row.insertBefore($("youBar"), $("oppBar"));
    } else {
      if (row.firstElementChild !== $("oppBar")) row.insertBefore($("oppBar"), $("youBar"));
    }
    $("youBar").classList.toggle("on", !v.over && v.turn === mySeat);
    $("oppBar").classList.toggle("on", !v.over && v.turn === opp);
    $("myCount").textContent = v.counts[mySeat];
    $("oppCount").textContent = v.counts[opp];

    // felt: opponent fan (cached by count)
    if (cache.oppCount !== v.counts[opp]) {
      cache.oppCount = v.counts[opp];
      $("oppFan").innerHTML = backsHTML(v.counts[opp]);
      $("oppFanCount").textContent = v.counts[opp];
    }

    // felt: market stack visual depth (cached by marketN)
    if (cache.marketN !== v.marketN) {
      cache.marketN = v.marketN;
      $("marketCount").textContent = v.marketN;
      var ms = $("marketStack");
      ms.classList.toggle("empty", v.marketN === 0);
      var u2 = ms.querySelector(".under2");
      var u1 = ms.querySelector(".under1");
      var topBack = ms.querySelector(".top-back");
      if (u2) u2.hidden = v.marketN < 3;
      if (u1) u1.hidden = v.marketN < 2;
      if (topBack) topBack.hidden = v.marketN < 1;
    }
    var canAct = myTurn && inFlightMoves === null;
    $("marketBtn").disabled = !canAct;

    // felt: discard pile (cached by top 3 cards + need)
    var pile = v.pile;
    var n = pile.length;
    var top = pile[n - 1];
    var pileSig = pile.slice(-3).join(",") + "|" + (v.need || "") + "|" + v.pileN;
    if (pileSig !== cache.pileSig) {
      var animateDrop = cache.topCardIdx !== -1 && cache.topCardIdx !== top;
      cache.pileSig = pileSig;
      cache.topCardIdx = top;
      var ps = '<span class="need-badge' + (v.need ? " show" : "") + '" id="needBadge">' +
        (v.need ? "need " + v.need : "need") + "</span>";
      if (n >= 3) ps += cardHTML(pile[n - 3], "under2", false);
      if (n >= 2) ps += cardHTML(pile[n - 2], "under1", false);
      ps += cardHTML(top, animateDrop ? "card-enter" : "", false);
      $("pileStack").innerHTML = ps;
    }

    // turn strip + notes
    var tl;
    if (v.over) tl = "\u00A0";
    else if (paused) tl = "Paused \u2014 waiting for connection\u2026";
    else if (v.pending && myTurn) tl = "Stack it! Counter with a " + v.pending.type + " or pick " + v.pending.amount;
    else if (v.pending) tl = oppName + " must stack or pick " + v.pending.amount;
    else tl = myTurn ? "Your turn" : oppName + "'s turn";
    $("turnLabel").textContent = tl;
    $("turnLabel").className = "turn-strip" + (myTurn ? " mine" : "");

    if (v.last) {
      var actor = v.last.seat === mySeat ? "you: " : oppName + ": ";
      $("lastNote").textContent = actor + (v.last.note || fallbackNote(v.last));
      $("lastNote").style.display = "";
    } else {
      $("lastNote").style.display = "none";
    }
    $("moveCounter").textContent = "move " + v.moves;

    // bottom hint
    if (v.over) $("hintText").textContent = "";
    else if (paused) $("hintText").textContent = "Timer paused until reconnected";
    else if (inFlightMoves !== null) $("hintText").textContent = "Sending move\u2026";
    else if (v.pending && myTurn) $("hintText").textContent =
      "Take " + v.pending.amount + " or stack with a " + v.pending.type;
    else if (myTurn) $("hintText").textContent = (v.playable || []).length
      ? "Tap a lifted card to play it"
      : "No match \u2014 go to market";
    else $("hintText").textContent = "Waiting for " + oppName + "\u2026";

    // hand (cached by cards + playable + turn + sort + inflight)
    var displayHand = sortHand ? sortCards(v.hand || []) : (v.hand || []);
    var playableMap = {};
    (v.playable || []).forEach(function (i) { playableMap[i] = 1; });
    var handSig = displayHand.join(",") + "|" + (v.playable || []).join(",") + "|" +
      (canAct ? "1" : "0") + "|" + (v.pending ? "1" : "0") + "|" + (inFlightMoves !== null ? "1" : "0");
    if (handSig !== cache.handSig) {
      cache.handSig = handSig;
      $("hand").innerHTML = displayHand.map(function (idx) {
        if (canAct) {
          var isPlayable = !!playableMap[idx];
          var cls = isPlayable ? ("playable" + (v.pending ? " stackable" : "")) : "dim";
          return cardHTML(idx, cls, isPlayable);
        }
        return cardHTML(idx, inFlightMoves !== null ? "dim" : "", false);
      }).join("");
    }
    var myPts = v.points && v.points[mySeat] !== null ? v.points[mySeat] : 0;
    $("myPoints").textContent = myPts + " pts";
    updateSortBtn();

    // actions
    $("btnDraw").disabled = !canAct;
    $("btnDraw").textContent = (myTurn && v.pending) ? "Pick " + v.pending.amount : "Go to market";
    $("btnResign").hidden = !!v.over || paused;
    $("btnClose").hidden = false;

    renderOver(v, oppName);
    updateTimers(v);
  }

  function overReasonText(o, oppName) {
    if (o.why === "check") {
      return o.winner === mySeat
        ? "check up \u2014 your hand went empty"
        : oppName + " checked up \u2014 their hand went empty";
    }
    if (o.why === "resign") {
      return o.winner === mySeat
        ? oppName + " got up from the table"
        : "you resigned from the table";
    }
    if (o.why === "disconnect") {
      return o.winner === mySeat
        ? oppName + " disconnected"
        : "connection lost";
    }
    if (o.why === "market") return "market ran dry \u2014 lowest points takes it";
    if (o.why === "whot-long") return "300 moves \u2014 points decide";
    return o.why || "";
  }

  function renderOver(v, oppName) {
    var o = v.over;
    if (!o) {
      $("overOverlay").hidden = true;
      rematchPending = false;
      return;
    }
    var t = $("overTitle");
    if (o.winner === null) { t.textContent = "Draw"; t.className = ""; }
    else if (o.winner === mySeat) { t.textContent = "You win!"; t.className = "win"; }
    else { t.textContent = "You lose"; t.className = "lose"; }

    $("overReason").textContent = overReasonText(o, oppName);

    // XSS-safe scoreline DOM construction
    var os = $("overScore");
    os.textContent = "";
    var s1 = document.createElement("span");
    s1.appendChild(document.createTextNode("you "));
    var b1 = document.createElement("b");
    b1.textContent = String(v.points[mySeat] !== null ? v.points[mySeat] : 0);
    s1.appendChild(b1);
    s1.appendChild(document.createTextNode(" pts"));

    var s2 = document.createElement("span");
    s2.appendChild(document.createTextNode(oppName + " "));
    var b2 = document.createElement("b");
    b2.textContent = String(v.points[1 - mySeat] !== null ? v.points[1 - mySeat] : 0);
    s2.appendChild(b2);
    s2.appendChild(document.createTextNode(" pts"));

    os.appendChild(s1);
    os.appendChild(s2);

    var canRematch = connState === "connected" && conn && conn.open && !rematchPending;
    $("btnRematch").disabled = !canRematch;
    $("btnRematch").textContent = rematchPending
      ? "Waiting\u2026"
      : (connState !== "connected" ? "Offline" : "Rematch");

    $("overOverlay").hidden = false;
  }

  /* ================= skew-free turn clock ================= */
  function updateTimers(v) {
    var yt = $("youTimer"), ot = $("oppTimer");
    if (!v || v.over || $("table").hidden) {
      if (cache.timerSig !== "off") {
        cache.timerSig = "off";
        yt.hidden = true;
        ot.hidden = true;
      }
      return;
    }
    var paused = !!v.paused || connState !== "connected";
    var leftMs = 0;
    if (paused) {
      leftMs = role === "host" ? pausedTurnLeftMs : (v.turnLeftMs || 0);
    } else {
      leftMs = Math.max(0, turnEndsAt - Date.now());
    }
    if (!paused && turnEndsAt === 0) {
      if (cache.timerSig !== "off") {
        cache.timerSig = "off";
        yt.hidden = true;
        ot.hidden = true;
      }
      return;
    }
    var left = Math.max(0, Math.ceil(leftMs / 1000));
    var low = !paused && left <= 5;
    var sig = v.turn + "|" + left + "|" + (low ? "1" : "0") + "|" + (paused ? "p" : "r");
    if (sig === cache.timerSig) return;
    cache.timerSig = sig;

    var active = v.turn === mySeat ? yt : ot;
    var idle = v.turn === mySeat ? ot : yt;
    idle.hidden = true;
    active.hidden = false;
    active.textContent = paused ? "paused" : (left + "s");
    active.classList.toggle("low", low);
  }

  function startTickLoop() {
    if (tickInterval) return;
    tickInterval = setInterval(function () {
      if (role === "host" && state && !state.over && conn && conn.open && connState === "connected" && !$("table").hidden) {
        if (turnEndsAt > 0 && Date.now() >= turnEndsAt) {
          var seat = state.turn;
          var r = E.apply(state, seat, { draw: true });
          if (r.ok) {
            state = r.st;
            if (state.last) state.last.note = "Ran out of time \u2014 went to market";
          }
          armTurnTimer();
          sendState();
          return;
        }
      }
      updateTimers(currentView());
    }, 250);
  }

  function stopTickLoop() {
    if (tickInterval) { clearInterval(tickInterval); tickInterval = null; }
  }

  /* ================= heartbeat & liveness ================= */
  function startHeartbeat(activeConn) {
    stopHeartbeat();
    lastSeenAt = Date.now();
    rttMs = null;
    heartbeatInterval = setInterval(function () {
      if (conn !== activeConn || !activeConn || !activeConn.open) {
        stopHeartbeat();
        return;
      }
      if (Date.now() - lastSeenAt > DEAD_LINK_MS) {
        // Silent zombie DataChannel detected
        if (activeConn._forceDrop) activeConn._forceDrop("timeout");
        return;
      }
      try {
        activeConn.send({ t: "ping", ts: Date.now() });
      } catch (e) {
        if (activeConn._forceDrop) activeConn._forceDrop("send-err");
      }
    }, HEARTBEAT_MS);
  }

  function stopHeartbeat() {
    if (heartbeatInterval) { clearInterval(heartbeatInterval); heartbeatInterval = null; }
  }

  function clearInFlight() {
    inFlightMoves = null;
    if (inFlightTimer) { clearTimeout(inFlightTimer); inFlightTimer = null; }
  }

  /* ================= moves ================= */
  function doMove(mv) {
    if (role === "host") {
      if (!state || state.over || state.turn !== 0 || connState !== "connected") return;
      var r = E.apply(state, 0, mv);
      if (!r.ok) { toast(r.why); sendState(); return; }
      state = r.st;
      armTurnTimer();
      sendState();
    } else {
      if (!view || view.over || view.turn !== mySeat || !conn || !conn.open || connState !== "connected") return;
      if (inFlightMoves !== null) return;
      inFlightMoves = view.moves;
      render();
      try {
        conn.send({ t: "m", v: view.moves, mv: mv });
      } catch (e) {
        clearInFlight();
        toast("couldn't send move \u2014 reconnecting\u2026");
        if (conn && conn._forceDrop) conn._forceDrop("send-err");
        return;
      }
      clearTimeout(inFlightTimer);
      inFlightTimer = setTimeout(function () {
        if (inFlightMoves === null) return;
        clearInFlight();
        // Ask host to resync state if our move packet was somehow missed
        if (conn && conn.open) {
          try { conn.send({ t: "sync" }); } catch (e) {}
        }
        render();
      }, MOVE_INFLIGHT_TIMEOUT_MS);
    }
  }

  function sendState() {
    if (role === "host" && conn && conn.open && state) {
      try {
        conn.send({ t: "s", v: inject(E.view(state, 1)) });
      } catch (e) {}
    }
    render();
  }

  function askCall(idx) {
    pendingWhot = idx;
    $("callOverlay").hidden = false;
  }

  /* ================= host ================= */
  function newCode() {
    var s = "", i;
    for (i = 0; i < 5; i++) s += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    return s;
  }
  function peerId(code) { return "lzwhot" + code.toLowerCase(); }

  function startGame() {
    if (role !== "host" || !conn || !conn.open) return;
    countFinishedGame();
    freshSides();
    state = E.newGame(myRules);
    rematchPending = false;
    armTurnTimer();
    resetRenderCache();
    sendState();
  }

  function hostHandle(msg, c) {
    if (!msg || typeof msg !== "object") return;
    lastSeenAt = Date.now();

    if (msg.t === "ping") {
      try { c.send({ t: "pong", ts: msg.ts }); } catch (e) {}
      return;
    }
    if (msg.t === "pong") {
      if (typeof msg.ts === "number") rttMs = Math.max(0, Date.now() - msg.ts);
      setConnState("connected");
      return;
    }
    if (!state) return;

    if (msg.t === "hello") {
      var incomingToken = typeof msg.token === "string" ? msg.token.slice(0, 40) : null;
      if (!guestToken) guestToken = incomingToken;
      names[1] = String(msg.name || "").trim().replace(/\s+/g, " ").slice(0, 16) || "Opponent";
      // Resume if game was previously marked disconnect
      if (state.over && state.over.why === "disconnect") {
        state = Object.assign({}, state, { over: null });
      }
      if (pausedTurnLeftMs > 0) {
        armTurnTimer(pausedTurnLeftMs);
      } else if (turnEndsAt === 0 && !state.over) {
        armTurnTimer();
      }
      setConnState("connected");
      show("table");
      sendState();
      return;
    }
    if (msg.t === "sync") {
      sendState();
      return;
    }
    if (msg.t === "m") {
      if (state.moves !== msg.v) { sendState(); return; }
      var r = E.apply(state, 1, msg.mv);
      if (r.ok) {
        state = r.st;
        armTurnTimer();
      }
      sendState();
      return;
    }
    if (msg.t === "resign") {
      var rr = E.resign(state, 1);
      if (rr.ok) {
        state = rr.st;
        armTurnTimer();
      }
      sendState();
      return;
    }
    if (msg.t === "rematch") {
      if (state.over) startGame();
      else sendState();
    }
  }

  /* ================= connection wiring ================= */
  function attachIceMonitor(c, dropFn) {
    var pc = c && c.peerConnection;
    if (!pc || typeof pc.addEventListener !== "function") return;
    pc.addEventListener("iceconnectionstatechange", function () {
      if (conn !== c) return;
      var s = pc.iceConnectionState;
      if (s === "failed" || s === "closed") {
        dropFn("ice-" + s);
      } else if (s === "disconnected") {
        if (connState === "connected") {
          setConnState("reconnecting", "Network hiccup \u2014 stabilizing connection\u2026");
          try { c.send({ t: "ping", ts: Date.now() }); } catch (e) {}
        }
      } else if (s === "connected" || s === "completed") {
        if (c.open && connState === "reconnecting") {
          setConnState("connected");
          render();
        }
      }
    });
  }

  function wireConn(c, alreadyOpen) {
    var opened = !!alreadyOpen;
    var dropped = false;

    function drop(reason) {
      if (dropped) return;
      if (conn !== c) return;
      dropped = true;
      stopHeartbeat();
      clearTimeout(joinTimer);
      clearInFlight();
      try { c.close(); } catch (e) {}
      conn = null;

      if (!opened) {
        if (role === "host") {
          toast("opponent couldn't finish connecting \u2014 waiting for retry");
        } else if (guestRelay) {
          // WSS relay fallback is already in progress; let it complete
          return;
        } else if (!view && c.transport !== "relay") {
          // WebRTC P2P failed fast — immediately switch to WSS relay
          connectGuestRelay(false);
          return;
        } else if (!view) {
          setLobbyBusy(false);
          show("lobby");
          $("lobbyHint").className = "hint err";
          $("lobbyHint").textContent = "couldn't reach room " + (roomCode || "") + " \u2014 check the code and try again";
        } else {
          scheduleGuestReconnect();
        }
        return;
      }

      // Established connection dropped mid-session
      if (role === "host") {
        if (state && !state.over && turnEndsAt > 0) {
          pausedTurnLeftMs = Math.max(2000, turnEndsAt - Date.now());
        }
        setConnState("disconnected", "Opponent disconnected \u2014 waiting for them to reconnect\u2026");
        toast("opponent disconnected \u2014 game paused");
        render();
        // Ensure signaling server is alive so guest can reconnect to our peerId
        if (peer && peer.disconnected && !peer.destroyed) {
          try { peer.reconnect(); } catch (e) {}
        }
      } else {
        scheduleGuestReconnect();
      }
    }

    c._forceDrop = drop;

    if (alreadyOpen) {
      activeTransport = c.transport === "relay" ? "relay" : "p2p";
      clearTimeout(joinTimer);
      clearTimeout(p2pFallbackTimer);
      clearTimeout(relayJoinTimer);
      clearTimeout(relayHelloTimer);
      clearTimeout(reconnectTimer);
      reconnectAttempt = 0;
      startHeartbeat(c);
      attachIceMonitor(c, drop);
    }

    c.on("open", function () {
      if (conn !== c || dropped) return;
      opened = true;
      activeTransport = c.transport === "relay" ? "relay" : "p2p";
      clearTimeout(joinTimer);
      clearTimeout(p2pFallbackTimer);
      clearTimeout(relayJoinTimer);
      clearTimeout(relayHelloTimer);
      clearTimeout(reconnectTimer);
      if (activeTransport === "p2p" && guestRelay) {
        try { guestRelay.close(); } catch (e) {}
        guestRelay = null;
      }
      reconnectAttempt = 0;
      startHeartbeat(c);
      attachIceMonitor(c, drop);

      if (role === "host") {
        var wasReconnecting = !$("table").hidden;
        if (state && state.over && state.over.why === "disconnect") {
          state = Object.assign({}, state, { over: null });
        }
        if (pausedTurnLeftMs > 0) {
          armTurnTimer(pausedTurnLeftMs);
        } else if (turnEndsAt === 0 && state && !state.over) {
          armTurnTimer();
        }
        setConnState("connected");
        show("table");
        if (wasReconnecting) toast("opponent reconnected!");
        sendState();
      } else {
        setConnState("connected");
        $("lostOverlay").hidden = true;
        try {
          c.send({ t: "hello", name: myName, token: myToken });
        } catch (e) {
          drop("hello-err");
        }
      }
    });

    c.on("data", function (msg) {
      if (conn !== c || dropped) return;
      if (role === "host") hostHandle(msg, c);
      else guestHandle(msg, c);
    });

    c.on("close", function () { drop("close"); });
    c.on("error", function () { drop("error"); });
  }

  function scheduleSigReconnect(p) {
    if (!p || p.destroyed || peer !== p) return;
    clearTimeout(sigRetryTimer);
    var wait = SIG_BACKOFF[Math.min(sigRetryCount, SIG_BACKOFF.length - 1)];
    sigRetryCount++;
    sigRetryTimer = setTimeout(function () {
      if (peer !== p || p.destroyed || !p.disconnected) return;
      try { p.reconnect(); } catch (e) {}
    }, wait);
  }

  /* ================= host room creation ================= */
  function relayTopics(code) {
    var base = "lzwhot/v2/" + code.toUpperCase();
    return { c2h: base + "/c2h", h2c: base + "/h2c" };
  }

  function startHostRelay(code, onOpenedRoom) {
    clearTimeout(hostRelayRetry);
    if (hostRelay) { try { hostRelay.close(); } catch (e) {} hostRelay = null; }
    var topics = relayTopics(code);
    var client = null;
    client = createMqttClient(RELAY_URL, topics.c2h, {
      onReady: function () {
        if (hostRelay !== client || role !== "host" || roomCode !== code) {
          client.close();
          return;
        }
        if (onOpenedRoom) onOpenedRoom();
      },
      onMessage: function (topic, env) {
        if (hostRelay !== client || role !== "host" || roomCode !== code) return;
        if (!env || typeof env !== "object" || !env.m || !env.cid) return;
        var msg = env.m;
        var cid = String(env.cid).slice(0, 40);
        var tok = typeof env.tok === "string" ? env.tok.slice(0, 40) : null;

        // Route ongoing messages for an already-active relay connection
        if (conn && conn.transport === "relay" && conn._cid === cid) {
          conn._emit("data", msg);
          return;
        }

        // Only accept a new relay session on a "hello" handshake
        if (msg.t !== "hello") return;
        var activeHealthy = conn && conn.open && (Date.now() - lastSeenAt < DEAD_LINK_MS);
        if (activeHealthy && (!guestToken || tok !== guestToken)) {
          client.publish(topics.h2c, { to: cid, m: { t: "full" } });
          return;
        }

        // Accept (or seamlessly reclaim) seat via relay
        var old = conn;
        conn = null;
        if (old) { try { old.close(); } catch (e) {} }

        var rc = createRelayConn(
          function (payload) {
            return !!(hostRelay && hostRelay.ready && hostRelay.publish(topics.h2c, { to: cid, m: payload }));
          },
          null
        );
        rc._cid = cid;
        conn = rc;
        wireConn(rc, true);
        setConnState("connected");
        hostHandle(msg, rc);
      },
      onClose: function () {
        if (hostRelay !== client) return;
        hostRelay = null;
        if (conn && conn.transport === "relay" && conn._forceDrop) {
          conn._forceDrop("relay-close");
        }
        if (role === "host" && roomCode === code) {
          hostRelayRetry = setTimeout(function () {
            if (role === "host" && roomCode === code && !hostRelay) startHostRelay(code);
          }, 2500);
        }
      },
      onError: function () {}
    });
    hostRelay = client;
  }

  function finishHostRoomOpen() {
    if (role !== "host" || !roomCode) return;
    if (!$("waiting").hidden || !$("table").hidden) return;
    setLobbyBusy(false);
    $("lobbyHint").textContent = "";
    names = [myName, "Opponent"];
    score = { a: 0, b: 0, d: 0 };
    scoredState = null;
    freshSides();
    state = E.newGame(myRules);
    turnEndsAt = 0;
    pausedTurnLeftMs = 0;
    resetRenderCache();
    $("roomCode").textContent = roomCode;
    $("waitingRules").textContent = "rules \u00B7 " + rulesText(myRules);
    setConnState("connecting");
    show("waiting");
  }

  function createRoom() {
    if (busyLobby) return;
    role = "host";
    mySeat = 0;
    createTries = 0;
    guestToken = null;
    myName = readName();
    rememberName(myName);
    myRules = readRules();
    setLobbyBusy(true, "opening room\u2026");

    ensurePeerJS().then(function () {
      if (role !== "host") return;
      attemptCreate();
    }, function () {
      if (role !== "host") return;
      // PeerJS CDN unavailable — still open room over WSS relay!
      roomCode = newCode();
      startHostRelay(roomCode, finishHostRoomOpen);
      setTimeout(function () {
        if (role === "host" && $("waiting").hidden && $("table").hidden) {
          setLobbyBusy(false);
          $("lobbyHint").className = "hint err";
          $("lobbyHint").textContent = "couldn't reach networking servers \u2014 check your connection";
        }
      }, 9000);
    });
  }

  function attemptCreate() {
    roomCode = newCode();
    destroyPeerOnly();
    sigRetryCount = 0;
    var thisCode = roomCode;
    startHostRelay(thisCode);

    var p = new Peer(peerId(thisCode), { debug: 0, config: ICE });
    peer = p;

    p.on("disconnected", function () {
      if (peer !== p) return;
      scheduleSigReconnect(p);
    });

    p.on("open", function () {
      if (peer !== p) return;
      sigRetryCount = 0;
      createTries = 0;
      finishHostRoomOpen();
    });

    p.on("connection", function (c) {
      if (peer !== p) { try { c.close(); } catch (e) {} return; }

      // Protect active game against a 3rd party hijacking the room
      var activeHealthy = conn && conn.open && (Date.now() - lastSeenAt < DEAD_LINK_MS);
      if (activeHealthy) {
        c.on("open", function () {
          // Allow seamless takeover only if the same guest session reconnects
          var settled = false;
          var guardTimer = setTimeout(function () {
            if (settled) return;
            settled = true;
            try { c.send({ t: "full" }); } catch (e) {}
            setTimeout(function () { try { c.close(); } catch (e) {} }, 150);
          }, 2500);
          c.on("data", function (msg) {
            if (settled) return;
            if (msg && msg.t === "hello" && guestToken && msg.token === guestToken) {
              settled = true;
              clearTimeout(guardTimer);
              var old = conn;
              conn = c;
              if (old) { try { old.close(); } catch (e) {} }
              wireConn(c, true);
              setConnState("connected");
              hostHandle(msg, c);
            } else {
              settled = true;
              clearTimeout(guardTimer);
              try { c.send({ t: "full" }); } catch (e) {}
              setTimeout(function () { try { c.close(); } catch (e) {} }, 150);
            }
          });
        });
        return;
      }

      if (conn) {
        var prev = conn;
        conn = null;
        try { prev.close(); } catch (e) {}
      }
      conn = c;
      wireConn(c);
    });

    p.on("error", function (err) {
      if (peer !== p) return;
      var type = err && err.type;
      if (conn && conn.open) {
        toast("matchmaking server blip \u2014 your live game is unaffected");
        return;
      }
      if (type === "unavailable-id" && createTries < 5) {
        createTries++;
        attemptCreate();
        return;
      }
      // If WSS relay is ready, stay open on relay instead of failing!
      if (hostRelay && hostRelay.ready) {
        finishHostRoomOpen();
        return;
      }
      setLobbyBusy(false);
      show("lobby");
      $("lobbyHint").className = "hint err";
      if (type === "network" || type === "server-error" || type === "socket-error" || type === "socket-closed") {
        $("lobbyHint").textContent = "couldn't reach the matchmaking server \u2014 check your connection";
      } else {
        $("lobbyHint").textContent = "could not open a room (" + (type || "unknown") + ")";
      }
    });
  }

  /* ================= guest join & auto-reconnect ================= */
  function joinRoom(code) {
    if (busyLobby) return;
    role = "guest";
    mySeat = 1;
    roomCode = code;
    view = null;
    reconnectAttempt = 0;
    myName = readName();
    rememberName(myName);
    resetRenderCache();
    setLobbyBusy(true, "connecting to room " + code + "\u2026");

    ensurePeerJS().then(function () {
      if (role !== "guest") return;
      connectGuestPeer(false);
    }, function () {
      if (role !== "guest") return;
      connectGuestRelay(false);
    });
  }

  function connectGuestRelay(isReconnect) {
    if (role !== "guest" || !roomCode) return;
    if (conn && conn.open && connState === "connected") return;
    clearTimeout(p2pFallbackTimer);
    clearTimeout(relayJoinTimer);
    clearTimeout(relayHelloTimer);
    if (guestRelay) { try { guestRelay.close(); } catch (e) {} guestRelay = null; }

    var code = roomCode;
    var topics = relayTopics(code);
    var cid = "g_" + Math.random().toString(36).slice(2, 10);
    var client = null;
    var rc = null;
    var settled = false;

    if (!isReconnect && !view) {
      $("lobbyHint").className = "hint";
      $("lobbyHint").textContent = "connecting via relay to room " + code + "\u2026";
    }

    function sendHello() {
      if (!client || !client.ready) return;
      client.publish(topics.c2h, {
        cid: cid,
        tok: myToken,
        m: { t: "hello", name: myName, token: myToken }
      });
    }

    relayJoinTimer = setTimeout(function () {
      if (settled || role !== "guest" || roomCode !== code) return;
      settled = true;
      clearTimeout(relayHelloTimer);
      if (client) { try { client.close(); } catch (e) {} }
      if (guestRelay === client) guestRelay = null;
      if (conn && conn.open && connState === "connected") return;

      if (isReconnect || view) {
        scheduleGuestReconnect();
      } else {
        destroyPeerOnly();
        setLobbyBusy(false);
        show("lobby");
        $("lobbyHint").className = "hint err";
        $("lobbyHint").textContent = "no room found with code " + code + " \u2014 check the code or ask the host to create a new room";
      }
    }, RELAY_JOIN_TIMEOUT_MS);

    client = createMqttClient(RELAY_URL, topics.h2c, {
      onReady: function () {
        if (guestRelay !== client || settled) { client.close(); return; }
        sendHello();
        relayHelloTimer = setTimeout(function () {
          if (!settled && guestRelay === client) sendHello();
        }, 2400);
      },
      onMessage: function (topic, env) {
        if (guestRelay !== client || !env || env.to !== cid || !env.m) return;
        var msg = env.m;

        if (!settled) {
          settled = true;
          clearTimeout(relayJoinTimer);
          clearTimeout(relayHelloTimer);
          clearTimeout(joinTimer);
          clearTimeout(p2pFallbackTimer);

          if (msg.t === "full") {
            destroyPeerOnly();
            setLobbyBusy(false);
            show("lobby");
            $("lobbyHint").className = "hint err";
            $("lobbyHint").textContent = "room " + code + " already has two players";
            return;
          }

          // Relay won! Tear down any pending PeerJS connection cleanly.
          if (conn && conn.transport !== "relay") {
            var oldConn = conn;
            conn = null;
            try { oldConn.close(); } catch (e) {}
          }
          if (peer) {
            var oldPeer = peer;
            peer = null;
            try { oldPeer.destroy(); } catch (e) {}
          }

          rc = createRelayConn(
            function (payload) {
              return !!(guestRelay === client && client.ready && client.publish(topics.c2h, { cid: cid, tok: myToken, m: payload }));
            },
            function () {
              if (guestRelay === client) {
                guestRelay = null;
                client.close();
              }
            }
          );
          conn = rc;
          wireConn(rc, true);
          guestHandle(msg, rc);
          return;
        }

        if (rc && conn === rc) {
          rc._emit("data", msg);
        }
      },
      onClose: function () {
        if (guestRelay !== client) return;
        guestRelay = null;
        clearTimeout(relayHelloTimer);
        if (rc && conn === rc && rc._forceDrop) {
          rc._forceDrop("relay-close");
        }
      },
      onError: function () {
        if (guestRelay !== client || settled) return;
        settled = true;
        clearTimeout(relayJoinTimer);
        clearTimeout(relayHelloTimer);
        guestRelay = null;
        if (isReconnect || view) {
          scheduleGuestReconnect();
        } else if (!conn || !conn.open) {
          // Let P2P continue if still trying; otherwise report error
          if (!peer) {
            setLobbyBusy(false);
            show("lobby");
            $("lobbyHint").className = "hint err";
            $("lobbyHint").textContent = "couldn't reach the relay server \u2014 check your connection";
          }
        }
      }
    });
    guestRelay = client;
  }

  function connectGuestPeer(isReconnect) {
    if (role !== "guest" || !roomCode) return;
    clearTimeout(joinTimer);
    clearTimeout(p2pFallbackTimer);
    clearTimeout(relayJoinTimer);
    clearTimeout(relayHelloTimer);
    destroyPeerOnly();
    sigRetryCount = 0;

    var p = new Peer({ debug: 0, config: ICE });
    peer = p;

    p.on("disconnected", function () {
      if (peer !== p) return;
      scheduleSigReconnect(p);
    });

    p.on("open", function () {
      if (peer !== p) return;
      sigRetryCount = 0;
      var c = p.connect(peerId(roomCode), { reliable: true, serialization: "json" });
      conn = c;
      wireConn(c);

      // If WebRTC P2P/TURN hasn't opened within 6.5s, automatically race WSS relay!
      clearTimeout(p2pFallbackTimer);
      p2pFallbackTimer = setTimeout(function () {
        if (role !== "guest" || connState === "connected") return;
        if (conn === c && !c.open) {
          connectGuestRelay(isReconnect);
        }
      }, isReconnect ? 3500 : P2P_FALLBACK_MS);

      clearTimeout(joinTimer);
      joinTimer = setTimeout(function () {
        if (conn !== c) return;
        if (c.open && view && connState === "connected") return;
        if (guestRelay) return; // relay is already handling the join
        if (c._forceDrop) c._forceDrop("join-timeout");
        else {
          try { c.close(); } catch (e) {}
          conn = null;
        }
        if (!isReconnect && !view) {
          setLobbyBusy(false);
          show("lobby");
          $("lobbyHint").className = "hint err";
          $("lobbyHint").textContent = "couldn't reach room " + roomCode + " \u2014 check the code or try again";
        }
      }, isReconnect ? 9000 : JOIN_TIMEOUT_MS);
    });

    p.on("error", function (err) {
      if (peer !== p) return;
      var type = err && err.type;
      clearTimeout(joinTimer);
      clearTimeout(p2pFallbackTimer);

      // Before giving up on any PeerJS error, try WSS relay in case P2P/signaling is blocked
      if (!guestRelay && role === "guest" && roomCode) {
        connectGuestRelay(isReconnect);
        return;
      }

      if (isReconnect || view) {
        if (type === "peer-unavailable") {
          clearTimeout(reconnectTimer);
          setConnState("disconnected", "Room " + roomCode + " is no longer available");
          $("lostReason").textContent = "the host closed room " + roomCode + " or refreshed their page";
          $("lostOverlay").hidden = false;
        } else {
          scheduleGuestReconnect();
        }
        return;
      }

      setLobbyBusy(false);
      show("lobby");
      $("lobbyHint").className = "hint err";
      if (type === "peer-unavailable") {
        $("lobbyHint").textContent = "no room found with code " + roomCode + " \u2014 the host may have refreshed or closed their page";
      } else if (type === "network" || type === "server-error") {
        $("lobbyHint").textContent = "couldn't reach the matchmaking server";
      } else {
        $("lobbyHint").textContent = "join failed (" + (type || "unknown") + ")";
      }
    });
  }

  function scheduleGuestReconnect() {
    if (role !== "guest" || !roomCode || !view) return;
    clearTimeout(reconnectTimer);
    if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      setConnState("disconnected", "Could not reconnect to room " + roomCode);
      $("lostReason").textContent = "lost connection to room " + roomCode + " after " + MAX_RECONNECT_ATTEMPTS + " attempts";
      $("lostOverlay").hidden = false;
      render();
      return;
    }
    var delay = RECONNECT_DELAYS[Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)];
    reconnectAttempt++;
    setConnState("reconnecting", "Reconnecting to room " + roomCode + " (attempt " + reconnectAttempt + "/" + MAX_RECONNECT_ATTEMPTS + ")\u2026");
    render();
    reconnectTimer = setTimeout(function () {
      if (role !== "guest" || connState === "connected") return;
      if (activeTransport === "relay" || reconnectAttempt >= 2) connectGuestRelay(true);
      else connectGuestPeer(true);
    }, delay);
  }

  function guestHandle(msg, c) {
    if (!msg || typeof msg !== "object") return;
    lastSeenAt = Date.now();

    if (msg.t === "ping") {
      try { c.send({ t: "pong", ts: msg.ts }); } catch (e) {}
      return;
    }
    if (msg.t === "pong") {
      if (typeof msg.ts === "number") rttMs = Math.max(0, Date.now() - msg.ts);
      setConnState("connected");
      return;
    }
    if (msg.t === "full") {
      clearTimeout(joinTimer);
      clearTimeout(reconnectTimer);
      destroyPeerOnly();
      setLobbyBusy(false);
      show("lobby");
      $("lobbyHint").className = "hint err";
      $("lobbyHint").textContent = "room " + roomCode + " already has two players";
      return;
    }
    if (msg.t === "s" && msg.v) {
      var wasHidden = $("table").hidden;
      var wasReconnecting = !wasHidden && connState !== "connected";
      view = msg.v;
      // Skew-free local deadline from host's remaining ms
      turnEndsAt = (!view.over && !view.paused && view.turnLeftMs > 0)
        ? (Date.now() + view.turnLeftMs)
        : 0;
      clearInFlight();
      rematchPending = false;
      clearTimeout(joinTimer);
      clearTimeout(reconnectTimer);
      reconnectAttempt = 0;
      setLobbyBusy(false);
      $("lobbyHint").textContent = "";
      $("lostOverlay").hidden = true;
      setConnState("connected");
      show("table");
      if (wasReconnecting) toast("reconnected to table!");
      render();
    }
  }

  /* ================= teardown / clean lobby reset ================= */
  function destroyPeerOnly() {
    stopHeartbeat();
    clearTimeout(joinTimer);
    clearTimeout(p2pFallbackTimer);
    clearTimeout(relayJoinTimer);
    clearTimeout(relayHelloTimer);
    clearTimeout(sigRetryTimer);
    clearTimeout(hostRelayRetry);
    clearInFlight();
    if (conn) {
      var c = conn;
      conn = null;
      try { c.close(); } catch (e) {}
    }
    if (peer) {
      var p = peer;
      peer = null;
      try { p.destroy(); } catch (e) {}
    }
    if (guestRelay) {
      var gr = guestRelay;
      guestRelay = null;
      try { gr.close(); } catch (e) {}
    }
    if (hostRelay) {
      var hr = hostRelay;
      hostRelay = null;
      try { hr.close(); } catch (e) {}
    }
  }

  function resetToLobby(hintMsg, isErr) {
    clearTimeout(reconnectTimer);
    destroyPeerOnly();
    stopTickLoop();
    role = null;
    state = null;
    view = null;
    roomCode = null;
    guestToken = null;
    pendingWhot = null;
    rematchPending = false;
    turnEndsAt = 0;
    pausedTurnLeftMs = 0;
    reconnectAttempt = 0;
    rttMs = null;
    setConnState("idle");
    resetRenderCache();

    $("callOverlay").hidden = true;
    $("overOverlay").hidden = true;
    $("lostOverlay").hidden = true;
    $("connBanner").hidden = true;
    if ($("rulesBox")) $("rulesBox").open = false;

    setLobbyBusy(false);
    $("lobbyHint").className = isErr ? "hint err" : "hint";
    $("lobbyHint").textContent = hintMsg || "";
    show("lobby");
  }

  /* ================= browser visibility / online recovery ================= */
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible") return;
    if (peer && peer.disconnected && !peer.destroyed) {
      try { peer.reconnect(); } catch (e) {}
    }
    if (conn && conn.open) {
      try { conn.send({ t: "ping", ts: Date.now() }); } catch (e) {}
      if (role === "guest") {
        try { conn.send({ t: "sync" }); } catch (e) {}
      } else if (role === "host" && state) {
        sendState();
      }
    } else if (role === "guest" && view && connState !== "connected") {
      clearTimeout(reconnectTimer);
      connectGuestPeer(true);
    }
  });

  window.addEventListener("online", function () {
    if (peer && peer.disconnected && !peer.destroyed) {
      try { peer.reconnect(); } catch (e) {}
    }
    if (role === "guest" && view && connState !== "connected") {
      reconnectAttempt = 0;
      clearTimeout(reconnectTimer);
      connectGuestPeer(true);
    }
  });

  /* ================= lobby wiring ================= */
  $("rulePick2").addEventListener("change", syncStackCheckbox);
  $("rulePick3").addEventListener("change", syncStackCheckbox);
  syncStackCheckbox();

  $("btnCreate").addEventListener("click", function () {
    $("lobbyHint").textContent = "";
    $("lobbyHint").className = "hint";
    createRoom();
  });

  $("btnJoin").addEventListener("click", function () {
    var code = $("codeIn").value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
    if (code.length < 5) {
      $("lobbyHint").textContent = "enter the 5-character room code";
      $("lobbyHint").className = "hint err";
      return;
    }
    $("lobbyHint").textContent = "";
    $("lobbyHint").className = "hint";
    joinRoom(code);
  });

  $("codeIn").addEventListener("input", function () {
    this.value = this.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
  });
  $("codeIn").addEventListener("keydown", function (e) {
    if (e.key === "Enter") $("btnJoin").click();
  });
  $("nameIn").addEventListener("keydown", function (e) {
    if (e.key === "Enter") {
      if ($("codeIn").value.trim().length === 5) $("btnJoin").click();
      else $("btnCreate").click();
    }
  });

  function copyText(text, okMsg, fallbackMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { toast(okMsg); },
        function () { toast(fallbackMsg); }
      );
    } else {
      toast(fallbackMsg);
    }
  }

  $("btnCopy").addEventListener("click", function () {
    var code = roomCode || "";
    copyText(code, "code copied", "code is " + code);
  });

  if ($("btnCopyLink")) {
    $("btnCopyLink").addEventListener("click", function () {
      var code = roomCode || "";
      var url = location.origin + location.pathname + "?room=" + encodeURIComponent(code);
      copyText(url, "invite link copied", "share room code: " + code);
    });
  }

  $("btnCancel").addEventListener("click", function () { resetToLobby(); });

  /* ================= table wiring ================= */
  function handleHandActivation(el) {
    if (!el) return;
    var v = currentView();
    if (!v || v.over || v.turn !== mySeat || connState !== "connected" || inFlightMoves !== null) return;
    var idx = Number(el.getAttribute("data-idx"));
    var c = E.DECK[idx];
    if (!c) return;
    if (!v.playable || v.playable.indexOf(idx) < 0) {
      var top = E.DECK[v.pile[v.pile.length - 1]];
      toast(v.pending
        ? "pick " + v.pending.amount + " first \u2014 counter with a " + v.pending.type + " or go to market"
        : v.need
        ? E.SHAPE_NAME[v.need] + " was called \u2014 play a " + E.SHAPE_NAME[v.need].toLowerCase() + " or a Whot"
        : "match the " + top.s + " or the " + top.n);
      return;
    }
    if (c.s === "whot") askCall(idx);
    else doMove({ play: idx });
  }

  $("hand").addEventListener("click", function (e) {
    handleHandActivation(e.target.closest(".card"));
  });
  $("hand").addEventListener("keydown", function (e) {
    if (e.key === "Enter" || e.key === " ") {
      var card = e.target.closest(".card");
      if (card) {
        e.preventDefault();
        handleHandActivation(card);
      }
    }
  });

  if ($("btnSort")) {
    $("btnSort").addEventListener("click", function () {
      sortHand = !sortHand;
      try { localStorage.setItem("whot_sort", sortHand ? "1" : "0"); } catch (e) {}
      cache.handSig = "";
      render();
    });
  }

  $("shapePick").innerHTML = E.SHAPES.map(function (s) {
    return '<button type="button" data-shape="' + s + '">' + SHAPE_SVG[s] + "<span>" + s + "</span></button>";
  }).join("");
  $("shapePick").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-shape]");
    if (!b || pendingWhot === null) return;
    var mv = { play: pendingWhot, call: b.getAttribute("data-shape") };
    pendingWhot = null;
    $("callOverlay").hidden = true;
    doMove(mv);
  });
  $("btnCallCancel").addEventListener("click", function () {
    pendingWhot = null;
    $("callOverlay").hidden = true;
  });

  $("marketBtn").addEventListener("click", function () { doMove({ draw: true }); });
  $("btnDraw").addEventListener("click", function () { doMove({ draw: true }); });

  // Dismiss Rules popover when clicking outside or pressing Escape
  document.addEventListener("click", function (e) {
    var rb = $("rulesBox");
    if (rb && rb.open && !rb.contains(e.target)) rb.open = false;
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (!$("callOverlay").hidden) {
        pendingWhot = null;
        $("callOverlay").hidden = true;
      }
      if ($("rulesBox") && $("rulesBox").open) $("rulesBox").open = false;
    }
  });

  // hold-to-resign
  function doResign() {
    if (role === "host") {
      if (state && !state.over) {
        var r = E.resign(state, 0);
        if (r.ok) {
          state = r.st;
          armTurnTimer();
          sendState();
        }
      }
    } else if (conn && conn.open) {
      try { conn.send({ t: "resign" }); } catch (e) {}
    }
  }
  var holdTimer = null;
  function holdStart() {
    if (holdTimer || $("btnResign").hidden) return;
    $("btnResign").classList.add("holding");
    holdTimer = setTimeout(function () {
      holdTimer = null;
      $("btnResign").classList.remove("holding");
      doResign();
    }, 800);
  }
  function holdCancel() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    $("btnResign").classList.remove("holding");
  }
  $("btnResign").addEventListener("pointerdown", function (e) { e.preventDefault(); holdStart(); });
  ["pointerup", "pointerleave", "pointercancel"].forEach(function (ev) {
    $("btnResign").addEventListener(ev, holdCancel);
  });
  $("btnResign").addEventListener("keydown", function (e) {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); holdStart(); }
  });
  $("btnResign").addEventListener("keyup", holdCancel);
  $("btnResign").addEventListener("contextmenu", function (e) { e.preventDefault(); });

  // connection banner actions
  if ($("btnClaimWin")) {
    $("btnClaimWin").addEventListener("click", function () {
      if (role !== "host" || !state || state.over) return;
      state = Object.assign({}, state, { over: { winner: 0, why: "disconnect" } });
      render();
    });
  }
  if ($("btnRetryNow")) {
    $("btnRetryNow").addEventListener("click", function () {
      if (role !== "guest") return;
      reconnectAttempt = 0;
      clearTimeout(reconnectTimer);
      connectGuestRelay(true);
    });
  }

  // close / leave / rematch
  $("btnClose").addEventListener("click", function () {
    var v = currentView();
    if (v && !v.over && !confirm("Leave the table? If the game is on, your opponent wins.")) return;
    resetToLobby();
  });

  $("btnRematch").addEventListener("click", function () {
    if (connState !== "connected" || !conn || !conn.open) {
      toast("waiting for opponent to reconnect");
      return;
    }
    if (role === "host") {
      startGame();
    } else if (!rematchPending) {
      rematchPending = true;
      render();
      try { conn.send({ t: "rematch" }); } catch (e) { rematchPending = false; render(); }
    }
  });

  $("btnLeave").addEventListener("click", function () { resetToLobby(); });
  $("btnLostBack").addEventListener("click", function () { resetToLobby(); });
  if ($("btnLostRetry")) {
    $("btnLostRetry").addEventListener("click", function () {
      $("lostOverlay").hidden = true;
      reconnectAttempt = 0;
      connectGuestRelay(true);
    });
  }

  window.addEventListener("beforeunload", function () {
    destroyPeerOnly();
  });

  /* ================= initial URL ?room=CODE prefill ================= */
  try {
    var params = new URLSearchParams(location.search);
    var invite = (params.get("room") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
    if (invite.length === 5) {
      $("codeIn").value = invite;
      $("lobbyHint").textContent = "room " + invite + " prefilled \u2014 tap Join room";
    }
  } catch (e) {}

  show("lobby");
})();
