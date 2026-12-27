/*
 * Whot! rules engine — 2 players.
 *
 * Transcribed from the vatarverse.com game engine (recon/live/2b9k2d53urjs7.js,
 * modules 73152 / 2b9k2d53urjs7): deck, legality, power-card turn retention,
 * point scoring (stars count double), market-end and 300-move comparisons.
 *
 * Pure functions, no DOM. Exposes global WhotEngine.
 */
(function (root) {
  "use strict";

  var SHAPES = ["circle", "triangle", "cross", "square", "star"];
  var SHAPE_NAME = { circle: "Circle", triangle: "Triangle", cross: "Cross",
                     square: "Square", star: "Star", whot: "Whot" };
  var PLURAL = { circle: "circles", triangle: "triangles", cross: "crosses",
                 square: "squares", star: "stars" };

  // 54-card deck (12+12+9+9+7+5), index-stable like the original.
  var C = [1, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13, 14];
  var X = [1, 2, 3, 5, 7, 10, 11, 13, 14];
  var S = [1, 2, 3, 4, 5, 7, 8];
  var DECK = [];
  C.forEach(function (n) { DECK.push({ s: "circle", n: n }); });
  C.forEach(function (n) { DECK.push({ s: "triangle", n: n }); });
  X.forEach(function (n) { DECK.push({ s: "cross", n: n }); });
  X.forEach(function (n) { DECK.push({ s: "square", n: n }); });
  S.forEach(function (n) { DECK.push({ s: "star", n: n }); });
  for (var w = 0; w < 5; w++) DECK.push({ s: "whot", n: 20 });

  var POWER = { 1: 1, 2: 1, 5: 1, 8: 1, 14: 1, 20: 1 };  // numbers never allowed as the opening pile card
  var GIVE = { 2: 2, 5: 3, 14: 1 };                       // cards dumped on the next player

  // Table rules the room creator picks. Defaults match the original engine:
  // both picks on, stacking off.
  function normalizeRules(r) {
    r = r || {};
    return { pick2: r.pick2 !== false, pick3: r.pick3 !== false, stacking: r.stacking === true };
  }

  function shuffle(arr, rng) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(rng() * (i + 1));
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }

  // Advance `steps` living seats past `seat` (mirrors o(e,t,a)).
  function nextSeat(st, seat, steps) {
    var s = seat;
    steps = steps || 1;
    for (var i = 0; i < steps; i++) {
      var guard = 0;
      do { s = (s + 1) % st.n; guard++; } while (st.out[s] && guard <= st.n);
    }
    return s;
  }

  function alive(st) {
    var a = [];
    for (var i = 0; i < st.n; i++) if (!st.out[i]) a.push(i);
    return a;
  }

  // Point total: face value, stars count double (mirrors c(e)).
  function score(hand) {
    var t = 0;
    for (var i = 0; i < hand.length; i++) {
      var c = DECK[hand[i]];
      t += c.s === "star" ? 2 * c.n : c.n;
    }
    return t;
  }

  // Lowest point total wins; a tie means no winner (mirrors u(e,t)).
  function pointsEnd(st, why) {
    var living = alive(st);
    var min = Infinity, i;
    for (i = 0; i < living.length; i++) min = Math.min(min, score(st.hands[living[i]]));
    var winners = living.filter(function (p) { return score(st.hands[p]) === min; });
    return { winner: winners.length === 1 ? winners[0] : null, why: why };
  }

  // Draw up to `count` cards for `seat`; returns how many actually came (mirrors d(e,t,a)).
  function drawFromMarket(st, seat, count) {
    var drawn = 0;
    while (drawn < count) {
      var c = st.market.pop();
      if (c === undefined) break;
      st.hands[seat].push(c);
      drawn++;
    }
    return drawn;
  }

  // Legality of holding card index `idx` against the current pile/need (mirrors r(e,t)).
  // While a stack is pending only the matching counter card is playable.
  function legalCard(st, idx) {
    var c = DECK[idx];
    if (!c) return false;
    if (st.pending) return c.n === st.pending.type;
    if (c.s === "whot") return true;
    if (st.need) return c.s === st.need;
    var top = DECK[st.pile[st.pile.length - 1]];
    return !!top && (c.s === top.s || c.n === top.n);
  }

  // Card indices `seat` may play right now (mirrors whotPlayable).
  function playable(st, seat) {
    if (st.over || st.out[seat] || st.turn !== seat) return [];
    return st.hands[seat].filter(function (idx) { return legalCard(st, idx); });
  }

  function clone(st) {
    return {
      n: st.n,
      hands: st.hands.map(function (h) { return h.slice(); }),
      market: st.market.slice(),
      pile: st.pile.slice(),
      need: st.need,
      turn: st.turn,
      out: st.out.slice(),
      moves: st.moves,
      last: st.last ? Object.assign({}, st.last) : null,
      over: st.over ? Object.assign({}, st.over) : null,
      rules: normalizeRules(st.rules),
      pending: st.pending ? { type: st.pending.type, amount: st.pending.amount } : null
    };
  }

  // Fresh 2-player game: 5 cards each, a non-power card opens the pile (mirrors whotInit).
  function newGame(rules, rng) {
    rng = rng || Math.random;
    var order = shuffle(DECK.map(function (_, i) { return i; }), rng);
    var hands = [[], []];
    for (var round = 0; round < 5; round++) {
      hands[0].push(order.pop());
      hands[1].push(order.pop());
    }
    var market = order;
    var top = market.pop();
    for (var guard = 0; guard < 60 && POWER[DECK[top].n]; guard++) {
      market.unshift(top);
      top = market.pop();
    }
    return {
      n: 2,
      hands: hands,
      market: market,
      pile: [top],
      need: null,
      turn: Math.floor(rng() * 2),
      out: [false, false],
      moves: 0,
      last: null,
      over: null,
      rules: normalizeRules(rules),
      pending: null
    };
  }

  // One move. mv = {draw:true} or {play:idx, call:shape}.
  // Returns {ok:true, st} on success (fresh state), {ok:false, why} on rejection.
  function apply(prev, seat, mv) {
    if (prev.over) return { ok: false, why: "Game is over" };
    if (prev.out[seat]) return { ok: false, why: "You're out of this game" };
    if (prev.turn !== seat) return { ok: false, why: "It's not your turn" };

    var st = clone(prev);
    st.moves++;
    var over = function () {
      if (st.market.length) return st.moves >= 300 ? pointsEnd(st, "whot-long") : null;
      return pointsEnd(st, "market");
    };

    if (mv && mv.draw === true) {
      var amount = st.pending ? st.pending.amount : 1;
      var wasStack = !!st.pending;
      var drawn = drawFromMarket(st, seat, amount);
      st.pending = null;
      st.last = { seat: seat, kind: "draw", n: drawn,
        note: wasStack
          ? "Picked " + drawn + (drawn < amount ? " (market ran dry, stack was " + amount + ")" : " \u2014 stack of " + amount)
          : "Went to market" };
      if (drawn > 0) {
        st.turn = nextSeat(st, seat);
        st.over = over();
        return { ok: true, st: st };
      }
      st.over = pointsEnd(st, "market");
      return { ok: true, st: st };
    }

    var rawPlay = mv && mv.play;
    if (typeof rawPlay !== "number" || !isFinite(rawPlay) || Math.floor(rawPlay) !== rawPlay) {
      return { ok: false, why: "Play a card or go to market" };
    }
    var idx = rawPlay;
    if (idx < 0 || idx >= DECK.length) return { ok: false, why: "Play a card or go to market" };
    var at = st.hands[seat].indexOf(idx);
    if (at < 0) return { ok: false, why: "That card isn't in your hand" };
    if (!legalCard(st, idx)) {
      return { ok: false, why: st.pending
        ? "Pick " + st.pending.amount + " first: counter with a " + st.pending.type + " or go to market"
        : st.need
        ? SHAPE_NAME[st.need] + " was called: play a " + SHAPE_NAME[st.need].toLowerCase() + " or a Whot"
        : "Match the shape or the number" };
    }

    var card = DECK[idx];
    var call = (mv.call && SHAPES.indexOf(mv.call) >= 0) ? mv.call : null;
    if (card.s === "whot" && !call) return { ok: false, why: "Call a shape for your Whot" };

    st.hands[seat].splice(at, 1);
    st.pile.push(idx);
    st.need = null;

    var left = st.hands[seat].length;
    if (!left) {
      st.last = { seat: seat, kind: "play", card: idx, note: "Check up! \u{1F389}" };
      st.over = { winner: seat, why: "check" };
      return { ok: true, st: st };
    }

    var turn = nextSeat(st, seat);
    var note = "";
    var pk = null, gm = null;
    var isPick2 = card.n === 2 && st.rules.pick2;
    var isPick3 = card.n === 5 && st.rules.pick3;

    if (card.s === "whot") {
      st.need = call;
      note = "Whot! I need " + PLURAL[call];
    } else if (card.n === 1) {
      turn = seat;
      note = "Hold on! Playing again";
    } else if (isPick2 || isPick3) {
      var add = GIVE[card.n];
      if (st.rules.stacking) {
        var stacking = !!st.pending;
        st.pending = { type: card.n,
          amount: (stacking && st.pending.type === card.n ? st.pending.amount : 0) + add };
        turn = nextSeat(st, seat);
        note = stacking
          ? "Stacked! Pick " + st.pending.amount + " on the table"
          : (card.n === 2 ? "Pick two! Stack it or pick " : "Pick three! Stack it or pick ") + st.pending.amount;
      } else {
        var want = add;
        var victim = nextSeat(st, seat);
        var got = drawFromMarket(st, victim, want);
        turn = nextSeat(st, victim);
        pk = { seat: victim, n: got };
        note = (card.n === 2 ? "Pick two! " : "Pick three! ") +
          (got === want ? got + " for the next player" : "the market ran dry after " + got);
      }
    } else if (card.n === 8) {
      turn = nextSeat(st, seat, 2);
      note = "Suspension! \u270B";
    } else if (card.n === 14) {
      gm = [];
      alive(st).forEach(function (p) {
        if (p !== seat) gm.push({ seat: p, n: drawFromMarket(st, p, 1) });
      });
      turn = seat;
      note = "General market! \u{1F6D2}";
    }

    st.turn = turn;
    st.last = {
      seat: seat, kind: "play", card: idx,
      note: note + (left === 2 ? " \u00B7 Semi-last card" : left === 1 ? " \u00B7 Last card! \u{1F4E3}" : ""),
      call: card.s === "whot" ? call : undefined,
      gm: gm || undefined,
      pk: pk || undefined
    };
    st.over = over();
    return { ok: true, st: st };
  }

  // Give up: your hand returns to the market, the other player wins (mirrors whotDrop).
  function resign(prev, seat) {
    if (prev.over) return { ok: false, why: "Game is over" };
    if (prev.out[seat]) return { ok: false, why: "You're already out of this game" };
    var st = clone(prev);
    st.hands[seat].forEach(function (c) { st.market.push(c); });
    st.hands[seat] = [];
    st.out[seat] = true;
    st.pending = null;
    st.last = { seat: seat, kind: "out", note: "Got up from the table" };
    var living = alive(st);
    if (living.length === 1) {
      st.over = { winner: living[0], why: "resign" };
    } else if (st.turn === seat) {
      st.turn = nextSeat(st, seat);
    }
    return { ok: true, st: st };
  }

  // Per-seat projection for the UI (mirrors whotView, plus points/playable).
  // Opponent points and hands remain hidden until the game is over.
  function view(st, seat) {
    return {
      seat: seat,
      n: st.n,
      hand: st.hands[seat] ? st.hands[seat].slice() : null,
      allHands: st.over ? st.hands.map(function (h) { return h.slice(); }) : null,
      counts: st.hands.map(function (h) { return h.length; }),
      points: st.hands.map(function (h, i) { return (st.over || i === seat) ? score(h) : null; }),
      marketN: st.market.length,
      pile: st.pile.slice(-4),
      pileN: st.pile.length,
      need: st.need,
      turn: st.turn,
      out: st.out.slice(),
      moves: st.moves,
      last: st.last ? Object.assign({}, st.last) : null,
      over: st.over ? Object.assign({}, st.over) : null,
      pending: st.pending ? { type: st.pending.type, amount: st.pending.amount } : null,
      rules: normalizeRules(st.rules),
      playable: playable(st, seat)
    };
  }

  root.WhotEngine = {
    SHAPES: SHAPES,
    SHAPE_NAME: SHAPE_NAME,
    DECK: DECK,
    newGame: newGame,
    apply: apply,
    resign: resign,
    legalCard: legalCard,
    playable: playable,
    score: score,
    view: view,
    nextSeat: nextSeat
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
