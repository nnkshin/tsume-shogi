/*
 * engine.js — 将棋のルールと詰み探索（詰将棋ブラウザ版）
 *
 * 依存なしの UMD。ブラウザでは <script src="engine.js"> で self.Shogi に、
 * Node では require('./engine.js') で同じオブジェクトが得られる。
 * 仕様は SPEC.md を参照。
 *
 * 公開データ形式（SPEC.md）:
 *   マス sq = (y-1)*9 + (9-x)   （x=筋 1..9 画面右が1、y=段 1..9 画面上が1）
 *   局面 { board: Array(81) of null|{type, side}, hands: [{P,L,N,S,G,B,R}, {...}], turn: 0|1 }
 *   指し手 { from: sq|null, to: sq, piece: 'G'|'+R'|..., promote: bool, capture: 駒種|null }
 *
 * 内部表現（高速化用、外には出さない）:
 *   盤 Int8Array(81)。セル値 = 駒種番号 | (手番 << 4)、0 は空。
 *   駒種番号 P1 L2 N3 S4 B5 R6 G7 K8 / +P9 +L10 +N11 +S12 +B13 +R14（成り = +8）
 *   持駒 Int8Array(16)、添字 = 手番*8 + 駒種番号(1..7)
 *   内部の列 c = sq % 9 = 9 - x、行 r = floor(sq / 9) = y - 1。先手の前方は r が減る向き。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Shogi = api;
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 駒種
  // ---------------------------------------------------------------------------
  var P = 1, L = 2, N = 3, S = 4, B = 5, R = 6, G = 7, K = 8;
  var NAMES = [null, 'P', 'L', 'N', 'S', 'B', 'R', 'G', 'K', '+P', '+L', '+N', '+S', '+B', '+R'];
  var TYPE_INDEX = {};
  for (var ni = 1; ni < NAMES.length; ni++) TYPE_INDEX[NAMES[ni]] = ni;
  var HAND_KEYS = ['P', 'L', 'N', 'S', 'G', 'B', 'R'];
  // 1組の駒の総数（玉を除く、成駒は元の駒で数える）
  var TOTAL = { P: 18, L: 4, N: 4, S: 4, G: 4, B: 2, R: 2 };

  function baseType(t) { return t > K ? t - 8 : t; }

  // ---------------------------------------------------------------------------
  // 座標
  // ---------------------------------------------------------------------------
  function sq(x, y) { return (y - 1) * 9 + (9 - x); }
  function xy(s) { return { x: 9 - (s % 9), y: ((s / 9) | 0) + 1 }; }
  function onBoard(c, r) { return c >= 0 && c < 9 && r >= 0 && r < 9; }
  function inZone(side, s) { return side === 0 ? s < 27 : s >= 54; }
  // 行き所のない升か（P/L は最奥1段、N は最奥2段）
  function deadSquare(side, t, s) {
    var r = (s / 9) | 0;
    if (side === 0) {
      if (t === P || t === L) return r === 0;
      if (t === N) return r <= 1;
    } else {
      if (t === P || t === L) return r === 8;
      if (t === N) return r >= 7;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 駒の動き（先手から見た (dc, dr)、dr<0 が前）
  // ---------------------------------------------------------------------------
  var ORTH = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  var DIAG = [[1, -1], [1, 1], [-1, 1], [-1, -1]];
  var ALL8 = ORTH.concat(DIAG);
  var GOLD_STEPS = [[0, -1], [-1, -1], [1, -1], [-1, 0], [1, 0], [0, 1]];
  var DEFS = [];
  DEFS[P] = { s: [[0, -1]], r: [] };
  DEFS[L] = { s: [], r: [[0, -1]] };
  DEFS[N] = { s: [[-1, -2], [1, -2]], r: [] };
  DEFS[S] = { s: [[0, -1], [-1, -1], [1, -1], [-1, 1], [1, 1]], r: [] };
  DEFS[B] = { s: [], r: DIAG };
  DEFS[R] = { s: [], r: ORTH };
  DEFS[G] = { s: GOLD_STEPS, r: [] };
  DEFS[K] = { s: ALL8, r: [] };
  DEFS[9] = DEFS[10] = DEFS[11] = DEFS[12] = DEFS[G];
  DEFS[13] = { s: ORTH, r: DIAG }; // 馬
  DEFS[14] = { s: DIAG, r: ORTH }; // 龍

  // STEP[side][t][sq] = 1歩で行ける升の配列、RAYS[side][t][sq] = 走る方向ごとの升の配列
  var STEP = [[], []], RAYS = [[], []];
  // 利き判定用：8方向
  var DIRS8 = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
  var RAY8 = []; // RAY8[sq][d]
  var CAN_STEP = [[], []], CAN_SLIDE = [[], []]; // [side][t][d] 方向 d へ1歩 / 走り
  (function buildTables() {
    var side, t, s, i;
    for (side = 0; side < 2; side++) {
      var sgn = side === 0 ? 1 : -1;
      for (t = 1; t <= 14; t++) {
        STEP[side][t] = [];
        RAYS[side][t] = [];
        CAN_STEP[side][t] = [];
        CAN_SLIDE[side][t] = [];
        for (s = 0; s < 81; s++) {
          var c = s % 9, r = (s / 9) | 0;
          var steps = [];
          DEFS[t].s.forEach(function (d) {
            var cc = c + d[0], rr = r + d[1] * sgn;
            if (onBoard(cc, rr)) steps.push(rr * 9 + cc);
          });
          var rays = [];
          DEFS[t].r.forEach(function (d) {
            var list = [], cc = c + d[0], rr = r + d[1] * sgn;
            while (onBoard(cc, rr)) { list.push(rr * 9 + cc); cc += d[0]; rr += d[1] * sgn; }
            if (list.length) rays.push(list);
          });
          STEP[side][t][s] = steps;
          RAYS[side][t][s] = rays;
        }
        for (i = 0; i < 8; i++) {
          var dc = DIRS8[i][0], dr = DIRS8[i][1];
          CAN_STEP[side][t][i] = DEFS[t].s.some(function (d) { return d[0] === dc && d[1] * sgn === dr; });
          CAN_SLIDE[side][t][i] = DEFS[t].r.some(function (d) { return d[0] === dc && d[1] * sgn === dr; });
        }
      }
    }
    for (s = 0; s < 81; s++) {
      RAY8[s] = [];
      for (i = 0; i < 8; i++) {
        var list = [], cc = s % 9 + DIRS8[i][0], rr = ((s / 9) | 0) + DIRS8[i][1];
        while (onBoard(cc, rr)) { list.push(rr * 9 + cc); cc += DIRS8[i][0]; rr += DIRS8[i][1]; }
        RAY8[s][i] = list;
      }
    }
  })();

  // ---------------------------------------------------------------------------
  // Zobrist ハッシュ（32bit×2、乱数は固定シード）
  // ---------------------------------------------------------------------------
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) | 0;
    };
  }
  var rnd = mulberry32(20261219);
  var ZB1 = new Int32Array(81 * 32), ZB2 = new Int32Array(81 * 32);
  var ZH1 = new Int32Array(16 * 20), ZH2 = new Int32Array(16 * 20);
  for (var zi = 0; zi < ZB1.length; zi++) { ZB1[zi] = rnd(); ZB2[zi] = rnd(); }
  for (zi = 0; zi < ZH1.length; zi++) { ZH1[zi] = rnd(); ZH2[zi] = rnd(); }
  var ZT1 = rnd(), ZT2 = rnd();

  // ---------------------------------------------------------------------------
  // 内部局面
  // ---------------------------------------------------------------------------
  function fromPos(pos) {
    var st = { b: new Int8Array(81), h: new Int8Array(16), turn: pos.turn | 0, king: [-1, -1], h1: 0, h2: 0 };
    for (var s = 0; s < 81; s++) {
      var p = pos.board[s];
      if (!p) continue;
      var t = TYPE_INDEX[p.type];
      if (!t) throw new Error('unknown piece type: ' + p.type);
      st.b[s] = t | (p.side << 4);
      if (t === K) st.king[p.side] = s;
    }
    for (var side = 0; side < 2; side++) {
      var hand = (pos.hands && pos.hands[side]) || {};
      for (var k = 0; k < HAND_KEYS.length; k++) {
        var n = hand[HAND_KEYS[k]] | 0;
        st.h[side * 8 + TYPE_INDEX[HAND_KEYS[k]]] = n;
      }
    }
    computeHash(st);
    return st;
  }

  function computeHash(st) {
    var h1 = 0, h2 = 0, s, i;
    for (s = 0; s < 81; s++) {
      var c = st.b[s];
      if (c) { h1 ^= ZB1[s * 32 + c]; h2 ^= ZB2[s * 32 + c]; }
    }
    for (i = 0; i < 16; i++) { h1 ^= ZH1[i * 20 + st.h[i]]; h2 ^= ZH2[i * 20 + st.h[i]]; }
    if (st.turn) { h1 ^= ZT1; h2 ^= ZT2; }
    st.h1 = h1; st.h2 = h2;
  }

  function toPos(st) {
    var board = new Array(81);
    for (var s = 0; s < 81; s++) {
      var c = st.b[s];
      board[s] = c ? { type: NAMES[c & 15], side: c >> 4 } : null;
    }
    var hands = [{}, {}];
    for (var side = 0; side < 2; side++) {
      for (var k = 0; k < HAND_KEYS.length; k++) hands[side][HAND_KEYS[k]] = st.h[side * 8 + TYPE_INDEX[HAND_KEYS[k]]];
    }
    return { board: board, hands: hands, turn: st.turn };
  }

  // 内部の指し手 { from: -1|sq, to, t: 動かす(打つ)駒種番号, promote, cap: 取るセル値 }
  function mv(from, to, t, promote, cap) {
    return { from: from, to: to, t: t, promote: promote, cap: cap };
  }
  function moveCode(m) { return ((m.from + 1) * 81 + m.to) * 32 + m.t * 2 + (m.promote ? 1 : 0); }

  function make(st, m) {
    var side = st.turn, b = st.b, h1 = st.h1, h2 = st.h2, idx, n, cell;
    if (m.from < 0) {
      cell = m.t | (side << 4);
      b[m.to] = cell;
      idx = side * 8 + m.t;
      n = st.h[idx];
      st.h[idx] = n - 1;
      h1 ^= ZB1[m.to * 32 + cell] ^ ZH1[idx * 20 + n] ^ ZH1[idx * 20 + n - 1];
      h2 ^= ZB2[m.to * 32 + cell] ^ ZH2[idx * 20 + n] ^ ZH2[idx * 20 + n - 1];
    } else {
      cell = b[m.from];
      var nc = m.promote ? cell + 8 : cell;
      var cap = b[m.to];
      h1 ^= ZB1[m.from * 32 + cell] ^ ZB1[m.to * 32 + nc];
      h2 ^= ZB2[m.from * 32 + cell] ^ ZB2[m.to * 32 + nc];
      if (cap) {
        h1 ^= ZB1[m.to * 32 + cap];
        h2 ^= ZB2[m.to * 32 + cap];
        var ct = baseType(cap & 15);
        if (ct === K) st.king[side ^ 1] = -1;
        else {
          idx = side * 8 + ct;
          n = st.h[idx];
          st.h[idx] = n + 1;
          h1 ^= ZH1[idx * 20 + n] ^ ZH1[idx * 20 + n + 1];
          h2 ^= ZH2[idx * 20 + n] ^ ZH2[idx * 20 + n + 1];
        }
      }
      b[m.from] = 0;
      b[m.to] = nc;
      if ((cell & 15) === K) st.king[side] = m.to;
    }
    st.h1 = h1 ^ ZT1;
    st.h2 = h2 ^ ZT2;
    st.turn = side ^ 1;
  }

  function unmake(st, m, h1, h2) {
    var side = st.turn ^ 1, b = st.b;
    st.turn = side;
    if (m.from < 0) {
      b[m.to] = 0;
      st.h[side * 8 + m.t]++;
    } else {
      var cell = b[m.to];
      var orig = m.promote ? cell - 8 : cell;
      b[m.from] = orig;
      b[m.to] = m.cap;
      if (m.cap) {
        var ct = baseType(m.cap & 15);
        if (ct === K) st.king[side ^ 1] = m.to;
        else st.h[side * 8 + ct]--;
      }
      if ((orig & 15) === K) st.king[side] = m.from;
    }
    st.h1 = h1;
    st.h2 = h2;
  }

  // ---------------------------------------------------------------------------
  // 利き
  // ---------------------------------------------------------------------------
  // 升 s に手番 a の駒が利いているか
  function attacked(st, s, a) {
    var b = st.b, d, k, ray, c, t;
    for (d = 0; d < 8; d++) {
      ray = RAY8[s][d];
      var D = (d + 4) & 7; // 攻め駒から s への向き
      for (k = 0; k < ray.length; k++) {
        c = b[ray[k]];
        if (!c) continue;
        if ((c >> 4) === a) {
          t = c & 15;
          if (CAN_SLIDE[a][t][D] || (k === 0 && CAN_STEP[a][t][D])) return true;
        }
        break;
      }
    }
    var kn = STEP[a ^ 1][N][s], knight = N | (a << 4);
    for (k = 0; k < kn.length; k++) if (b[kn[k]] === knight) return true;
    return false;
  }

  // 升 s に利いている手番 a の駒の升の一覧
  function checkersOf(st, s, a) {
    var b = st.b, d, k, ray, c, t, out = [];
    for (d = 0; d < 8; d++) {
      ray = RAY8[s][d];
      var D = (d + 4) & 7;
      for (k = 0; k < ray.length; k++) {
        c = b[ray[k]];
        if (!c) continue;
        if ((c >> 4) === a) {
          t = c & 15;
          if (CAN_SLIDE[a][t][D] || (k === 0 && CAN_STEP[a][t][D])) out.push(ray[k]);
        }
        break;
      }
    }
    var kn = STEP[a ^ 1][N][s], knight = N | (a << 4);
    for (k = 0; k < kn.length; k++) if (b[kn[k]] === knight) out.push(kn[k]);
    return out;
  }

  // a と f の間の升（一直線上でなければ空）
  function betweenSquares(a, f) {
    var ac = a % 9, ar = (a / 9) | 0, fc = f % 9, fr = (f / 9) | 0;
    var dc = fc - ac, dr = fr - ar;
    if (!(dc === 0 || dr === 0 || Math.abs(dc) === Math.abs(dr))) return [];
    var sc = Math.sign(dc), sr = Math.sign(dr), out = [];
    var c = ac + sc, r = ar + sr;
    while (c !== fc || r !== fr) { out.push(r * 9 + c); c += sc; r += sr; }
    return out;
  }

  // 王手の状況: null = 王手なし（または玉なし）。そうでなければ
  // { double: bool, targets: 王手を解消できる行き先（取る升＋合駒の升）, between: 合駒の升 }
  function checkInfo(st, side) {
    var ks = st.king[side];
    if (ks < 0) return null;
    var ch = checkersOf(st, ks, side ^ 1);
    if (!ch.length) return null;
    if (ch.length >= 2) return { double: true, targets: [], between: [] };
    var bt = betweenSquares(ks, ch[0]);
    return { double: false, targets: bt.concat([ch[0]]), between: bt };
  }

  // ---------------------------------------------------------------------------
  // 指し手生成
  // ---------------------------------------------------------------------------
  function pushBoardMove(side, from, to, t, cap, out) {
    if (t <= R && (inZone(side, from) || inZone(side, to))) {
      out.push(mv(from, to, t, true, cap));
      if (!deadSquare(side, t, to)) out.push(mv(from, to, t, false, cap));
    } else {
      out.push(mv(from, to, t, false, cap));
    }
  }

  // 盤上の駒の擬似合法手（自玉の安全は見ない）。targetMask があれば玉以外はその升への手だけ（王手中の絞り込み）
  function genBoard(st, side, out, targetMask) {
    var b = st.b, s, i, j, c, t, tc, list, rays, ray, to;
    for (s = 0; s < 81; s++) {
      c = b[s];
      if (!c || (c >> 4) !== side) continue;
      t = c & 15;
      list = STEP[side][t][s];
      for (i = 0; i < list.length; i++) {
        to = list[i];
        tc = b[to];
        if (tc && (tc >> 4) === side) continue;
        if (targetMask && t !== K && !targetMask[to]) continue;
        pushBoardMove(side, s, to, t, tc, out);
      }
      rays = RAYS[side][t][s];
      for (i = 0; i < rays.length; i++) {
        ray = rays[i];
        for (j = 0; j < ray.length; j++) {
          to = ray[j];
          tc = b[to];
          if (tc && (tc >> 4) === side) break;
          if (!targetMask || targetMask[to]) pushBoardMove(side, s, to, t, tc, out);
          if (tc) break;
        }
      }
    }
  }

  function pawnFileMask(st, side) {
    var mask = 0, pawn = P | (side << 4), b = st.b;
    for (var s = 0; s < 81; s++) if (b[s] === pawn) mask |= 1 << (s % 9);
    return mask;
  }

  // 持駒を打つ擬似合法手（行き所のない升・二歩は除外、打ち歩詰めは見ない）
  // squares: 打てる升の候補（null なら全ての空き升）
  function genDrops(st, side, squares, out) {
    var b = st.b, base = side * 8, t, i, s;
    var mask = st.h[base + P] > 0 ? pawnFileMask(st, side) : 0;
    for (t = 1; t <= 7; t++) {
      if (st.h[base + t] <= 0) continue;
      if (squares) {
        for (i = 0; i < squares.length; i++) {
          s = squares[i];
          if (b[s] || deadSquare(side, t, s)) continue;
          if (t === P && (mask >> (s % 9)) & 1) continue;
          out.push(mv(-1, s, t, false, 0));
        }
      } else {
        for (s = 0; s < 81; s++) {
          if (b[s] || deadSquare(side, t, s)) continue;
          if (t === P && (mask >> (s % 9)) & 1) continue;
          out.push(mv(-1, s, t, false, 0));
        }
      }
    }
  }

  // 盤上の手が自玉を王手にさらさないか
  function boardMoveSafe(st, m) {
    var side = st.turn, h1 = st.h1, h2 = st.h2;
    make(st, m);
    var k = st.king[side];
    var ok = k < 0 || !attacked(st, k, side ^ 1);
    unmake(st, m, h1, h2);
    return ok;
  }

  // 打った歩が相手玉に王手しているか
  function pawnDropChecks(st, side, to) {
    var ek = st.king[side ^ 1];
    return ek >= 0 && ek === (side === 0 ? to - 9 : to + 9);
  }

  // 打ち歩詰めか（m は王手になる歩打ち）
  function isUchifuzume(st, m) {
    var h1 = st.h1, h2 = st.h2;
    make(st, m);
    var mate = !hasLegalMove(st);
    unmake(st, m, h1, h2);
    return mate;
  }

  function maskOf(list) {
    var m = new Uint8Array(81);
    for (var i = 0; i < list.length; i++) m[list[i]] = 1;
    return m;
  }

  // 完全な合法手
  function legalInternal(st) {
    var side = st.turn, out = [], pseudo = [], i, m;
    var info = checkInfo(st, side);
    if (info && info.double) {
      genKingMoves(st, side, pseudo);
    } else {
      genBoard(st, side, pseudo, info ? maskOf(info.targets) : null);
    }
    for (i = 0; i < pseudo.length; i++) if (boardMoveSafe(st, pseudo[i])) out.push(pseudo[i]);
    if (!info || !info.double) {
      var drops = [];
      genDrops(st, side, info ? info.between : null, drops);
      for (i = 0; i < drops.length; i++) {
        m = drops[i];
        if (m.t === P && pawnDropChecks(st, side, m.to) && isUchifuzume(st, m)) continue;
        out.push(m);
      }
    }
    return out;
  }

  function genKingMoves(st, side, out) {
    var ks = st.king[side];
    if (ks < 0) return;
    var list = STEP[side][K][ks], b = st.b;
    for (var i = 0; i < list.length; i++) {
      var tc = b[list[i]];
      if (tc && (tc >> 4) === side) continue;
      out.push(mv(ks, list[i], K, false, tc));
    }
  }

  // 合法手が1つでもあるか（早期終了版）
  function hasLegalMove(st) {
    var side = st.turn, i, m, tmp = [];
    genKingMoves(st, side, tmp);
    for (i = 0; i < tmp.length; i++) if (boardMoveSafe(st, tmp[i])) return true;
    var info = checkInfo(st, side);
    if (info && info.double) return false;
    // 打つ手（王手中なら合駒の升だけ）
    if (!info || info.between.length) {
      var drops = [];
      genDrops(st, side, info ? info.between : null, drops);
      for (i = 0; i < drops.length; i++) {
        m = drops[i];
        if (m.t === P && pawnDropChecks(st, side, m.to) && isUchifuzume(st, m)) continue;
        return true;
      }
    }
    tmp = [];
    genBoard(st, side, tmp, info ? maskOf(info.targets) : null);
    for (i = 0; i < tmp.length; i++) {
      m = tmp[i];
      if (m.t === K) continue;
      if (boardMoveSafe(st, m)) return true;
    }
    return false;
  }

  // 王手になる合法手
  function checksInternal(st) {
    var side = st.turn, opp = side ^ 1, ek = st.king[opp];
    if (ek < 0) return [];
    var out = [], pseudo = [], i, j, m, t;
    var info = checkInfo(st, side);
    if (info && info.double) genKingMoves(st, side, pseudo);
    else genBoard(st, side, pseudo, info ? maskOf(info.targets) : null);
    for (i = 0; i < pseudo.length; i++) {
      m = pseudo[i];
      var h1 = st.h1, h2 = st.h2;
      make(st, m);
      var own = st.king[side];
      var ok = (own < 0 || !attacked(st, own, opp)) && st.king[opp] >= 0 && attacked(st, st.king[opp], side);
      unmake(st, m, h1, h2);
      if (ok) out.push(m);
    }
    if (info && info.double) return out;
    var b = st.b, base = side * 8;
    var mask = st.h[base + P] > 0 ? pawnFileMask(st, side) : 0;
    var allowed = info ? maskOf(info.between) : null;
    for (t = 1; t <= 7; t++) {
      if (st.h[base + t] <= 0) continue;
      var cands = [];
      var steps = STEP[opp][t][ek];
      for (i = 0; i < steps.length; i++) if (!b[steps[i]]) cands.push(steps[i]);
      var rays = RAYS[opp][t][ek];
      for (i = 0; i < rays.length; i++) {
        for (j = 0; j < rays[i].length; j++) {
          if (b[rays[i][j]]) break;
          cands.push(rays[i][j]);
        }
      }
      for (i = 0; i < cands.length; i++) {
        var s = cands[i];
        if (deadSquare(side, t, s)) continue;
        if (t === P && (mask >> (s % 9)) & 1) continue;
        if (allowed && !allowed[s]) continue;
        m = mv(-1, s, t, false, 0);
        if (t === P && isUchifuzume(st, m)) continue;
        out.push(m);
      }
    }
    return out;
  }

  function givesCheck(st, m) {
    var side = st.turn, h1 = st.h1, h2 = st.h2;
    make(st, m);
    var ek = st.king[side ^ 1];
    var r = ek >= 0 && attacked(st, ek, side);
    unmake(st, m, h1, h2);
    return r;
  }

  // ---------------------------------------------------------------------------
  // 公開形式との変換
  // ---------------------------------------------------------------------------
  function publicMove(m) {
    return {
      from: m.from < 0 ? null : m.from,
      to: m.to,
      piece: NAMES[m.t],
      promote: !!m.promote,
      capture: m.cap ? NAMES[m.cap & 15] : null
    };
  }

  function sameMove(m, pm) {
    var pf = (pm.from === null || pm.from === undefined || pm.from < 0) ? -1 : pm.from;
    if (m.from !== pf || m.to !== pm.to) return false;
    if (pf < 0) return NAMES[m.t] === pm.piece;
    return !!m.promote === !!pm.promote;
  }

  function findInternal(st, pm) {
    if (!pm) return null;
    var list = legalInternal(st);
    for (var i = 0; i < list.length; i++) if (sameMove(list[i], pm)) return list[i];
    return null;
  }

  var RANK_LETTERS = 'abcdefghi';
  function sqToUsi(s) { var p = xy(s); return String(p.x) + RANK_LETTERS[p.y - 1]; }
  function usiToSq(str) {
    var x = str.charCodeAt(0) - 48, y = RANK_LETTERS.indexOf(str[1]) + 1;
    if (!(x >= 1 && x <= 9) || y < 1) return -1;
    return sq(x, y);
  }

  function moveToUsi(m) {
    if (m.from === null || m.from === undefined || m.from < 0) {
      return String(m.piece).replace('+', '') + '*' + sqToUsi(m.to);
    }
    return sqToUsi(m.from) + sqToUsi(m.to) + (m.promote ? '+' : '');
  }
  function internalUsi(m) { return moveToUsi(publicMove(m)); }

  function moveFromUsi(pos, usi) {
    if (typeof usi !== 'string') return null;
    usi = usi.trim();
    var pm;
    if (usi[1] === '*') {
      var to = usiToSq(usi.slice(2, 4));
      if (to < 0 || usi.length !== 4) return null;
      pm = { from: null, to: to, piece: usi[0].toUpperCase(), promote: false };
    } else {
      var from = usiToSq(usi.slice(0, 2)), to2 = usiToSq(usi.slice(2, 4));
      if (from < 0 || to2 < 0) return null;
      var promo = usi.length === 5 && usi[4] === '+';
      if (usi.length !== 4 && !promo) return null;
      pm = { from: from, to: to2, promote: promo };
    }
    var m = findInternal(fromPos(pos), pm);
    return m ? publicMove(m) : null;
  }

  // ---------------------------------------------------------------------------
  // SFEN
  // ---------------------------------------------------------------------------
  var START_SFEN = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1';

  function emptyHands() {
    return [{ P: 0, L: 0, N: 0, S: 0, G: 0, B: 0, R: 0 }, { P: 0, L: 0, N: 0, S: 0, G: 0, B: 0, R: 0 }];
  }

  function parseSfen(sfen) {
    var s = String(sfen).trim();
    if (s.indexOf('sfen ') === 0) s = s.slice(5).trim();
    if (s === 'startpos') s = START_SFEN;
    var parts = s.split(/\s+/);
    var rows = parts[0].split('/');
    if (rows.length !== 9) throw new Error('SFEN: 段の数が9ではありません: ' + sfen);
    var board = new Array(81);
    for (var i = 0; i < 81; i++) board[i] = null;
    for (var r = 0; r < 9; r++) {
      var c = 0, promoted = false, row = rows[r];
      for (var j = 0; j < row.length; j++) {
        var ch = row[j];
        if (ch >= '1' && ch <= '9') { c += ch.charCodeAt(0) - 48; continue; }
        if (ch === '+') { promoted = true; continue; }
        var up = ch.toUpperCase();
        if ('PLNSGBRK'.indexOf(up) < 0) throw new Error('SFEN: 不明な駒 ' + ch);
        if (c >= 9) throw new Error('SFEN: 段が長すぎます: ' + row);
        board[r * 9 + c] = { type: (promoted ? '+' : '') + up, side: ch === up ? 0 : 1 };
        if (promoted && !TYPE_INDEX['+' + up]) throw new Error('SFEN: 成れない駒 +' + up);
        promoted = false;
        c++;
      }
      if (c !== 9) throw new Error('SFEN: 段の升数が9ではありません: ' + row);
    }
    var turn = parts[1] === 'w' ? 1 : 0;
    var hands = emptyHands();
    var hs = parts[2] || '-';
    if (hs !== '-') {
      var num = '';
      for (var k = 0; k < hs.length; k++) {
        var hc = hs[k];
        if (hc >= '0' && hc <= '9') { num += hc; continue; }
        var hu = hc.toUpperCase();
        if (HAND_KEYS.indexOf(hu) < 0) throw new Error('SFEN: 不明な持駒 ' + hc);
        hands[hc === hu ? 0 : 1][hu] += num ? parseInt(num, 10) : 1;
        num = '';
      }
    }
    return { board: board, hands: hands, turn: turn };
  }

  function toSfen(pos) {
    var rows = [];
    for (var r = 0; r < 9; r++) {
      var row = '', empty = 0;
      for (var c = 0; c < 9; c++) {
        var p = pos.board[r * 9 + c];
        if (!p) { empty++; continue; }
        if (empty) { row += empty; empty = 0; }
        var letter = p.type.replace('+', '');
        if (p.side === 1) letter = letter.toLowerCase();
        row += (p.type[0] === '+' ? '+' : '') + letter;
      }
      if (empty) row += empty;
      rows.push(row);
    }
    var hand = '';
    var order = ['R', 'B', 'G', 'S', 'N', 'L', 'P'];
    for (var side = 0; side < 2; side++) {
      for (var i = 0; i < order.length; i++) {
        var n = (pos.hands[side] && pos.hands[side][order[i]]) | 0;
        if (n <= 0) continue;
        hand += (n > 1 ? n : '') + (side === 0 ? order[i] : order[i].toLowerCase());
      }
    }
    return rows.join('/') + ' ' + (pos.turn === 1 ? 'w' : 'b') + ' ' + (hand || '-') + ' 1';
  }

  // 後手の持駒を「残り駒全部」にした詰将棋の初期局面
  function setupTsume(sfen) {
    var pos = parseSfen(sfen);
    var used = { P: 0, L: 0, N: 0, S: 0, G: 0, B: 0, R: 0 };
    for (var s = 0; s < 81; s++) {
      var p = pos.board[s];
      if (!p || p.type === 'K') continue;
      used[p.type.replace('+', '')]++;
    }
    var rest = {};
    for (var i = 0; i < HAND_KEYS.length; i++) {
      var k = HAND_KEYS[i];
      used[k] += pos.hands[0][k] | 0;
      rest[k] = TOTAL[k] - used[k];
      if (rest[k] < 0) throw new Error('setupTsume: 駒の枚数が多すぎます (' + k + ')');
    }
    pos.hands[1] = rest;
    pos.turn = 0;
    return pos;
  }

  // ---------------------------------------------------------------------------
  // 公開ルール API
  // ---------------------------------------------------------------------------
  function legalMoves(pos) { return legalInternal(fromPos(pos)).map(publicMove); }
  function isLegal(pos, move) { return !!findInternal(fromPos(pos), move); }
  function makeMove(pos, move) {
    var p = move.from === null || move.from === undefined ? null : pos.board[move.from];
    var board = pos.board.slice();
    var hands = [Object.assign({}, pos.hands[0]), Object.assign({}, pos.hands[1])];
    var side = pos.turn;
    if (!p) {
      var t = String(move.piece).replace('+', '');
      board[move.to] = { type: t, side: side };
      hands[side][t] = (hands[side][t] | 0) - 1;
    } else {
      var cap = board[move.to];
      if (cap && cap.type !== 'K') {
        var ct = cap.type.replace('+', '');
        hands[side][ct] = (hands[side][ct] | 0) + 1;
      }
      board[move.from] = null;
      board[move.to] = { type: move.promote ? '+' + p.type : p.type, side: p.side };
    }
    return { board: board, hands: hands, turn: side ^ 1 };
  }
  function inCheck(pos, side) {
    var st = fromPos(pos);
    if (side === undefined || side === null) side = st.turn;
    var k = st.king[side];
    return k >= 0 && attacked(st, k, side ^ 1);
  }
  function isMate(pos) {
    var st = fromPos(pos);
    var k = st.king[st.turn];
    return k >= 0 && attacked(st, k, st.turn ^ 1) && !hasLegalMove(st);
  }
  function checkMoves(pos) { return checksInternal(fromPos(pos)).map(publicMove); }

  function perft(pos, depth) {
    var st = fromPos(pos);
    function rec(d) {
      var list = legalInternal(st);
      if (d === 1) return list.length;
      var total = 0;
      for (var i = 0; i < list.length; i++) {
        var h1 = st.h1, h2 = st.h2;
        make(st, list[i]);
        total += rec(d - 1);
        unmake(st, list[i], h1, h2);
      }
      return total;
    }
    return depth <= 0 ? 1 : rec(depth);
  }

  // ---------------------------------------------------------------------------
  // 詰み探索
  //   攻め方（手番側）は王手のみ、玉方は全合法手。
  //   置換表のエントリ: ub = 「ub 手以内で詰む」ことが分かっている最小値、
  //                     lb = 「lb 手以内では詰まない」ことが分かっている最大値。
  //   局面の真偽は探索の経路によらないので、置換表は呼び出しをまたいで使い回す。
  // ---------------------------------------------------------------------------
  //
  //   無駄合ルール（SPEC.md 追加仕様 v3。v2 を置き換え）:
  //   既定（RULE=true）では、1枚の飛び駒の離れた利きによる王手に対して、間の升（玉に隣接する升も含む）へ
  //   持駒を打つ合駒のうち、「攻め方のどれかの駒で取り（成・不成問わず、取ったあと玉に王手がかかる取り方）、
  //   取った駒を玉方の持駒に戻した局面が同じ残り手数以内に詰む」ものを無駄合として応手から除く。
  //   移動合は常に有効。{ strict: true } では従来どおり全ての合駒を数える。
  //   無駄合の判定は残り手数 n に依存するが、「n 手以内に詰む」は n について単調なので
  //   ub/lb の置換表はそのまま使える。ub は常に「その手数以内に詰む」が成り立つ値だけを入れる
  //   （無駄合として除いた升があれば、その判定に使った詰み手数も ub の候補に含める）。
  //   置換表はモードごとに別。
  var TT_RULE = new Map(), TT_STRICT = new Map();
  var TT = TT_RULE;
  var RULE = true;
  var TT_LIMIT = 1500000;
  var stats = { nodes: 0 };

  function withMode(opts, fn) {
    var prevRule = RULE, prevTT = TT;
    RULE = !(opts && opts.strict);
    TT = RULE ? TT_RULE : TT_STRICT;
    try { return fn(); } finally { RULE = prevRule; TT = prevTT; }
  }

  function handAdd(st, idx, delta) {
    var n = st.h[idx];
    st.h[idx] = n + delta;
    st.h1 ^= ZH1[idx * 20 + n] ^ ZH1[idx * 20 + n + delta];
    st.h2 ^= ZH2[idx * 20 + n] ^ ZH2[idx * 20 + n + delta];
  }

  // 手番側（玉方）が1枚の飛び駒の離れた利きだけで王手されているとき、無駄合の候補になる升（間の升すべて）
  // 対象外なら null
  function farInterposeInfo(st) {
    var side = st.turn, ks = st.king[side];
    if (ks < 0) return null;
    var ch = checkersOf(st, ks, side ^ 1);
    if (ch.length !== 1) return null;
    var bt = betweenSquares(ks, ch[0]);
    if (bt.length < 1) return null;
    var far = new Uint8Array(81);
    for (var i = 0; i < bt.length; i++) far[bt[i]] = 1;
    return { checker: ch[0], far: far, squares: bt };
  }

  // 無駄合判定の再帰で同じ局面に戻ってきたときの無限再帰よけ（通常は起こらない）
  var uselessInProgress = new Set();

  // 合駒 m（持駒を打つ手、玉方手番の局面 st で合法）が残り d 手で無駄合か。
  // 無駄合なら「取って駒を戻した局面」の詰み手数の上界（≤ d）、無駄合でなければ -1。
  // 取ったあとの局面は打った駒の種類によらない（取った駒は玉方へ戻すので持駒も元どおり）ので、結果は升ごとに共通。
  function uselessBound(st, m, d) {
    var defender = st.turn, attacker = defender ^ 1;
    var h1 = st.h1, h2 = st.h2, best = -1;
    make(st, m);
    var caps = [], mask = new Uint8Array(81);
    mask[m.to] = 1;
    genBoard(st, attacker, caps, mask);
    for (var i = 0; i < caps.length && best < 0; i++) {
      var cap = caps[i];
      if (cap.to !== m.to) continue; // genBoard は玉の手を絞らないので
      var g1 = st.h1, g2 = st.h2;
      make(st, cap);
      var own = st.king[attacker], dk = st.king[defender];
      if ((own < 0 || !attacked(st, own, defender)) && dk >= 0 && attacked(st, dk, attacker)) {
        handAdd(st, attacker * 8 + m.t, -1);
        handAdd(st, defender * 8 + m.t, 1);
        var key = st.h1 + ':' + st.h2;
        if (!uselessInProgress.has(key)) {
          uselessInProgress.add(key);
          var r = andSearch(st, d);
          uselessInProgress.delete(key);
          if (r >= 0) best = r;
        }
        handAdd(st, defender * 8 + m.t, -1);
        handAdd(st, attacker * 8 + m.t, 1);
      }
      unmake(st, cap, g1, g2);
    }
    unmake(st, m, h1, h2);
    return best;
  }

  // 玉方手番で、残り d 手のときに無駄合以外の応手があるか（RULE=false なら合法手があるか）
  function hasDefense(st, d) {
    if (!RULE) return hasLegalMove(st);
    var info = farInterposeInfo(st);
    if (!info) return hasLegalMove(st);
    var side = st.turn, i, m, tmp = [];
    genKingMoves(st, side, tmp);
    for (i = 0; i < tmp.length; i++) if (boardMoveSafe(st, tmp[i])) return true;
    tmp = [];
    genBoard(st, side, tmp, maskOf(info.squares.concat([info.checker])));
    for (i = 0; i < tmp.length; i++) {
      m = tmp[i];
      if (m.t !== K && boardMoveSafe(st, m)) return true; // 取る手・移動合
    }
    for (i = 0; i < info.squares.length; i++) {
      m = firstLegalDrop(st, side, info.squares[i]);
      if (m && uselessBound(st, m, d) < 0) return true;
    }
    return false;
  }

  function firstLegalDrop(st, side, s) {
    var drops = [];
    genDrops(st, side, [s], drops);
    for (var i = 0; i < drops.length; i++) {
      var m = drops[i];
      if (m.t === P && pawnDropChecks(st, side, m.to) && isUchifuzume(st, m)) continue;
      return m;
    }
    return null;
  }

  // 同じ局面でも「手番側が攻め方（OR）」と「手番側が玉方（AND）」は別エントリにする
  // （先手・後手どちらを攻め方にして呼んでも混ざらないように）
  var AND_SALT1 = 0x5bd1e995 | 0, AND_SALT2 = 0x1b873593 | 0;
  function ttGet(st, isAnd) {
    var e = TT.get(isAnd ? st.h1 ^ AND_SALT1 : st.h1);
    return e && e.k2 === (isAnd ? st.h2 ^ AND_SALT2 : st.h2) ? e : null;
  }
  function ttEntry(st, isAnd) {
    var k1 = isAnd ? st.h1 ^ AND_SALT1 : st.h1, k2 = isAnd ? st.h2 ^ AND_SALT2 : st.h2;
    var e = TT.get(k1);
    if (!e || e.k2 !== k2) {
      if (TT.size >= TT_LIMIT) TT.clear();
      e = { k2: k2, ub: Infinity, lb: -1, best: -1 };
      TT.set(k1, e);
    }
    return e;
  }

  function chebyshev(a, b) {
    return Math.max(Math.abs(a % 9 - b % 9), Math.abs(((a / 9) | 0) - ((b / 9) | 0)));
  }

  var PIECE_VALUE = [0, 1, 3, 4, 5, 8, 10, 6, 100, 6, 6, 6, 6, 10, 12];

  // 王手の並べ替え: 置換表の最善手 → 取る手 → 成る手 → 玉に近い手
  function orderChecks(st, list, bestCode) {
    var ek = st.king[st.turn ^ 1];
    for (var i = 0; i < list.length; i++) {
      var m = list[i], sc = 0;
      if (bestCode >= 0 && moveCode(m) === bestCode) sc += 100000;
      if (m.cap) sc += 1000 + PIECE_VALUE[m.cap & 15] * 10;
      if (m.promote) sc += 300;
      sc += (8 - chebyshev(m.to, ek)) * 20;
      if (m.from < 0) sc -= PIECE_VALUE[m.t]; // 安い駒から打つ
      m._s = sc;
    }
    list.sort(function (a, b) { return b._s - a._s; });
  }

  // 応手の並べ替え: 置換表の手 → 玉の移動 → 取る手 → その他の移動 → 合駒
  function orderEvasions(list, bestCode) {
    for (var i = 0; i < list.length; i++) {
      var m = list[i], sc = 0;
      if (bestCode >= 0 && moveCode(m) === bestCode) sc += 100000;
      if (m.t === K) sc += 5000;
      if (m.cap) sc += 2000 + PIECE_VALUE[m.cap & 15];
      if (m.from >= 0) sc += 1000;
      m._s = sc;
    }
    list.sort(function (a, b) { return b._s - a._s; });
  }

  // 攻め方手番: d 手以内に詰むなら詰みまでの手数の上界（≤ d の奇数）、詰まないなら -1
  function orSearch(st, d) {
    if (d < 1) return -1;
    var e = ttGet(st);
    if (e) {
      if (e.ub <= d) return e.ub;
      if (e.lb >= d) return -1;
    }
    // 反復深化：短い詰みを先に探す
    var start = e && e.lb >= 1 ? e.lb + 2 : 1;
    if (start % 2 === 0) start--;
    for (var dd = start; dd <= d; dd += 2) {
      var r = orFixed(st, dd);
      if (r >= 0) return r;
    }
    return -1;
  }

  function orFixed(st, d) {
    var e = ttGet(st);
    if (e) {
      if (e.ub <= d) return e.ub;
      if (e.lb >= d) return -1;
    }
    stats.nodes++;
    var checks = checksInternal(st);
    orderChecks(st, checks, e ? e.best : -1);
    var result = -1, best = -1;
    for (var i = 0; i < checks.length; i++) {
      var m = checks[i], h1 = st.h1, h2 = st.h2;
      make(st, m);
      var r = d - 1 < 2 ? (hasDefense(st, d - 1) ? -1 : d - 1) : andSearch(st, d - 1);
      unmake(st, m, h1, h2);
      if (r >= 0) { result = r + 1; best = moveCode(m); break; }
    }
    e = ttEntry(st);
    if (result >= 0) {
      if (result < e.ub) e.ub = result;
      e.best = best;
    } else if (d > e.lb) {
      e.lb = d;
    }
    return result;
  }

  // 玉方手番: d 手以内（玉方の手を含む）に詰むなら手数の上界（偶数）、逃れるなら -1
  function andSearch(st, d) {
    var e = ttGet(st, true);
    if (e) {
      if (e.ub <= d) return e.ub;
      if (e.lb >= d) return -1;
    }
    stats.nodes++;
    if (d < 2) {
      var mated = !hasDefense(st, d);
      e = ttEntry(st, true);
      if (mated) { if (d < e.ub) e.ub = d; } else if (d > e.lb) e.lb = d;
      return mated ? d : -1;
    }
    var moves = legalInternal(st);
    if (!moves.length) { e = ttEntry(st, true); e.ub = 0; return 0; }
    orderEvasions(moves, e ? e.best : -1);
    var info = RULE ? farInterposeInfo(st) : null, useless = info ? {} : null;
    var worst = -1;
    for (var i = 0; i < moves.length; i++) {
      var m = moves[i], h1 = st.h1, h2 = st.h2;
      if (info && m.from < 0 && info.far[m.to]) {
        var u = useless[m.to];
        if (u === undefined) u = useless[m.to] = uselessBound(st, m, d);
        if (u >= 0) { if (u > worst) worst = u; continue; } // 無駄合は応手に数えない
      }
      make(st, m);
      var r = orSearch(st, d - 1);
      unmake(st, m, h1, h2);
      if (r < 0) {
        e = ttEntry(st, true);
        if (d > e.lb) e.lb = d;
        e.best = moveCode(m);
        return -1;
      }
      if (r + 1 > worst) worst = r + 1;
    }
    e = ttEntry(st, true);
    if (worst < e.ub) e.ub = worst;
    return worst;
  }

  // 攻め方手番の局面の最短詰み手数（maxD 以内、なければ -1）
  function minMate(st, maxD) {
    for (var k = 1; k <= maxD; k += 2) if (orSearch(st, k) >= 0) return k;
    return -1;
  }
  // 玉方手番の局面の最短詰み手数（玉方の手を含む、maxD 以内、なければ -1）
  function minMateDef(st, maxD) {
    for (var k = 0; k <= maxD; k += 2) if (andSearch(st, k) >= 0) return k;
    return -1;
  }

  function byUsi(a, b) {
    var x = internalUsi(a), y = internalUsi(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }

  // 玉方の応手の優先順（同じ長さのとき）: 打たない手 → 玉の手 → USI 文字列順
  function defensePreference(a, b) {
    var da = a.from < 0 ? 1 : 0, db = b.from < 0 ? 1 : 0;
    if (da !== db) return da - db;
    var ka = a.t === K ? 0 : 1, kb = b.t === K ? 0 : 1;
    if (ka !== kb) return ka - kb;
    return byUsi(a, b);
  }

  // 玉方手番。n 手以内（玉方の手を含む）の詰みに対する最長の応手。
  // 戻り値 { move, length }（length は応手から詰みまでの手数、逃れるなら Infinity）、合法手なしは null
  // RULE=true では無駄合を選ばない。無駄合しかなければ null（詰みとみなす）
  function bestDefenseInternal(st, n) {
    var moves = legalInternal(st);
    if (!moves.length) return null;
    moves.sort(defensePreference);
    var info = RULE ? farInterposeInfo(st) : null, useless = {};
    var best = null, bestLen = -1;
    for (var i = 0; i < moves.length; i++) {
      var m = moves[i], h1 = st.h1, h2 = st.h2;
      if (info && m.from < 0 && info.far[m.to]) {
        var u = useless[m.to];
        if (u === undefined) u = useless[m.to] = uselessBound(st, m, n);
        if (u >= 0) continue;
      }
      make(st, m);
      var k = minMate(st, n - 1);
      unmake(st, m, h1, h2);
      if (k < 0) return { move: m, length: Infinity };
      if (k + 1 > bestLen) { best = m; bestLen = k + 1; }
    }
    return best ? { move: best, length: bestLen } : null;
  }

  function mateIn(pos, n, opts) {
    return withMode(opts, function () { return orSearch(fromPos(pos), n) >= 0; });
  }

  function mateMoves(pos, n, opts) {
    return withMode(opts, function () { return mateMovesInternal(fromPos(pos), n); });
  }
  function mateMovesInternal(st, n) {
    var checks = checksInternal(st);
    var out = [];
    checks.sort(byUsi);
    for (var i = 0; i < checks.length; i++) {
      var m = checks[i], h1 = st.h1, h2 = st.h2;
      make(st, m);
      var k = minMateDef(st, n - 1);
      unmake(st, m, h1, h2);
      if (k >= 0) {
        var pm = publicMove(m);
        pm.mateLength = k + 1;
        out.push(pm);
      }
    }
    return out;
  }

  function solve(pos, maxPly, opts) {
    return withMode(opts, function () { return solveInternal(fromPos(pos), maxPly); });
  }
  function solveInternal(st, maxPly) {
    var len = minMate(st, maxPly);
    if (len < 0) return { mate: false, length: 0, pv: [] };
    var pv = [], d = len;
    for (;;) {
      // 攻め方: 残り d 手で詰ます手のうち USI 順で最初のもの
      var checks = checksInternal(st);
      checks.sort(byUsi);
      var chosen = null;
      for (var i = 0; i < checks.length; i++) {
        var m = checks[i], h1 = st.h1, h2 = st.h2;
        make(st, m);
        var r = minMateDef(st, d - 1);
        unmake(st, m, h1, h2);
        if (r >= 0) { chosen = m; break; }
      }
      if (!chosen) break; // 起こらないはず
      pv.push(publicMove(chosen));
      make(st, chosen);
      if (d === 1) break;
      var def = bestDefenseInternal(st, d - 1);
      if (!def || def.length === Infinity) break; // null = 無駄合しか残っていない（詰みとみなす）
      pv.push(publicMove(def.move));
      make(st, def.move);
      d = def.length - 1;
      if (d < 1) break;
    }
    return { mate: true, length: len, pv: pv };
  }

  // 玉方手番の局面で、残り n 手（玉方の手を含む）以内の詰みに対して最長に粘る応手。
  // 戻り値の手には escapes（詰まない応手なら true）と mateLength（詰みまでの手数、逃れなら null）が付く。
  // null を返すのは、合法手がない（詰み）か、既定の無駄合ルールで無駄合しか残っていない（詰みとみなす）とき。
  // opts.strict = true なら無駄合も応手として数える（従来の厳密計算）。
  function bestDefense(pos, n, opts) {
    var r = withMode(opts, function () { return bestDefenseInternal(fromPos(pos), n); });
    if (!r) return null;
    var pm = publicMove(r.move);
    pm.escapes = r.length === Infinity;
    pm.mateLength = r.length === Infinity ? null : r.length;
    return pm;
  }

  // 王手されていて、無駄合以外の応手がない（{strict:true} なら isMate と同じ）
  function isTsumeMate(pos, opts) {
    return withMode(opts, function () {
      var st = fromPos(pos), k = st.king[st.turn];
      return k >= 0 && attacked(st, k, st.turn ^ 1) && !hasDefense(st, 0);
    });
  }

  function clearCache() { TT_RULE.clear(); TT_STRICT.clear(); }

  // ---------------------------------------------------------------------------
  // 棋譜（日本語）表記
  // ---------------------------------------------------------------------------
  var KIF_NAME = {
    P: '歩', L: '香', N: '桂', S: '銀', G: '金', B: '角', R: '飛', K: '玉',
    '+P': 'と', '+L': '成香', '+N': '成桂', '+S': '成銀', '+B': '馬', '+R': '龍'
  };
  var FW_DIGITS = '０１２３４５６７８９';
  var KANJI_RANKS = '〇一二三四五六七八九';

  function moveToKif(pos, move, prevMove) {
    var side = pos.turn;
    var mark = side === 0 ? '▲' : '△';
    var to = xy(move.to);
    var dest = prevMove && prevMove.to === move.to ? '同' : FW_DIGITS[to.x] + KANJI_RANKS[to.y];
    var isDrop = move.from === null || move.from === undefined || move.from < 0;
    if (isDrop) {
      var dt = String(move.piece).replace('+', '');
      return mark + dest + KIF_NAME[dt] + '打';
    }
    var piece = pos.board[move.from];
    var type = piece ? piece.type : move.piece;
    var s = mark + dest + KIF_NAME[type] + kifRelative(pos, move, type);
    var t = TYPE_INDEX[type];
    if (move.promote) s += '成';
    else if (t <= R && (inZone(side, move.from) || inZone(side, move.to))) s += '不成';
    return s;
  }

  // 右/左/直/上/引/寄 の判定（日本将棋連盟の棋譜表記ルール）
  function kifRelative(pos, move, type) {
    var side = pos.turn;
    var froms = [];
    legalMoves(pos).forEach(function (m) {
      if (m.from === null || m.to !== move.to) return;
      var p = pos.board[m.from];
      if (!p || p.type !== type) return;
      if (froms.indexOf(m.from) < 0) froms.push(m.from);
    });
    if (froms.indexOf(move.from) < 0) froms.push(move.from);
    if (froms.length <= 1) return '';
    var to = xy(move.to);
    function motion(f) {
      var p = xy(f);
      var fwd = side === 0 ? p.y - to.y : to.y - p.y;
      return fwd > 0 ? '上' : fwd < 0 ? '引' : '寄';
    }
    // 手番側から見て左ほど大きい値
    function leftness(f) { var p = xy(f); return side === 0 ? p.x : -p.x; }
    var me = move.from, myMotion = motion(me);
    var same = froms.filter(function (f) { return motion(f) === myMotion; });
    if (same.length === 1) return myMotion;
    var dragonHorse = type === '+R' || type === '+B';
    if (!dragonHorse && myMotion === '上' && xy(me).x === to.x) return '直';
    var myL = leftness(me);
    var others = froms.filter(function (f) { return f !== me; });
    if (others.every(function (f) { return leftness(f) < myL; })) return '左';
    if (others.every(function (f) { return leftness(f) > myL; })) return '右';
    var sameOthers = same.filter(function (f) { return f !== me; });
    if (sameOthers.every(function (f) { return leftness(f) < myL; })) return '左' + myMotion;
    if (sameOthers.every(function (f) { return leftness(f) > myL; })) return '右' + myMotion;
    return myMotion;
  }

  // ---------------------------------------------------------------------------
  return {
    // 座標・データ
    sq: sq,
    xy: xy,
    START_SFEN: START_SFEN,
    parseSfen: parseSfen,
    toSfen: toSfen,
    setupTsume: setupTsume,
    // ルール
    legalMoves: legalMoves,
    isLegal: isLegal,
    makeMove: makeMove,
    inCheck: inCheck,
    isMate: isMate,
    checkMoves: checkMoves,
    moveFromUsi: moveFromUsi,
    moveToUsi: moveToUsi,
    moveToKif: moveToKif,
    perft: perft,
    // 詰み探索
    mateIn: mateIn,
    solve: solve,
    mateMoves: mateMoves,
    bestDefense: bestDefense,
    isTsumeMate: isTsumeMate,
    clearCache: clearCache,
    stats: stats
  };
});
