/* 詰将棋 — 画面
 * engine.js（window.Shogi）と problems.js（window.TSUME_PROBLEMS）を使う。
 * 仕様は SPEC.md。
 */
(function () {
  'use strict';

  var S = window.Shogi;
  var PREFIX = 'tsume-shogi:';

  var KANJI = {
    P: '歩', L: '香', N: '桂', S: '銀', G: '金', B: '角', R: '飛', K: '玉',
    '+P': 'と', '+L': '杏', '+N': '圭', '+S': '全', '+B': '馬', '+R': '龍'
  };
  var NAME = {
    P: '歩', L: '香', N: '桂', S: '銀', G: '金', B: '角', R: '飛', K: '玉',
    '+P': 'と金', '+L': '成香', '+N': '成桂', '+S': '成銀', '+B': '馬', '+R': '龍'
  };
  var HAND_ORDER = ['R', 'B', 'G', 'S', 'N', 'L', 'P'];
  var ZEN = ['', '１', '２', '３', '４', '５', '６', '７', '８', '９'];
  var KAN = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

  var REPLY_DELAY = 420;   // 玉方が応じるまでの間
  var REFUTE_DELAY = 560;  // 不正解のとき、玉方の受けを見せるまでの間
  var AUTO_DELAY = 950;    // 解答の自動再生の間隔

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /* ---------- 保存（使えない環境では黙って諦める） ---------- */

  var store = {
    get: function (key) {
      try {
        var v = window.localStorage.getItem(PREFIX + key);
        return v == null ? null : JSON.parse(v);
      } catch (e) { return null; }
    },
    set: function (key, value) {
      try { window.localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch (e) { /* 保存なしで続ける */ }
    }
  };

  /* ---------- 駒音（Web Audio で合成。音声ファイルは使わない） ---------- */

  // 木の駒が盤に当たる音を「打撃のノイズ＋減衰する共鳴（モード）の重ね合わせ」で作る。
  // modes: [周波数Hz, 減衰の時定数s, 強さ]。click: 打った瞬間の「カチ」の長さs と強さ。
  var SOUNDS = [
    { id: 'komori', label: '駒パチン（録音）', sample: 'komori1' },
    { id: 'kaya', label: '榧盤', len: 0.42, click: [0.0025, 0.9], hp: 0.35,
      modes: [[2250, 0.016, 0.55], [3350, 0.011, 0.35], [1380, 0.028, 0.5], [760, 0.045, 0.4],
              [420, 0.07, 0.3], [185, 0.13, 0.65], [98, 0.18, 0.35]] },
    { id: 'table', label: '卓上盤', len: 0.22, click: [0.0018, 0.8], hp: 0.5,
      modes: [[2750, 0.011, 0.6], [4300, 0.007, 0.35], [1750, 0.018, 0.45], [980, 0.026, 0.3], [330, 0.045, 0.3]] },
    { id: 'strong', label: '強め', len: 0.5, click: [0.003, 1.1], hp: 0.3,
      modes: [[2950, 0.035, 0.5], [1950, 0.032, 0.45], [5100, 0.014, 0.3], [1150, 0.04, 0.35],
              [240, 0.11, 0.55], [120, 0.2, 0.4]] },
    { id: 'simple', label: '電子音' },
    { id: 'off', label: 'なし' }
  ];

  var snd = {
    type: (function () {
      var t = store.get('soundChoice');
      if (SOUNDS.some(function (x) { return x.id === t; })) return t;
      // 以前の「駒音 なし」は引き継ぐ。それ以外は録音の駒音から始める
      if (store.get('soundType') === 'off' || store.get('sound') === false) return 'off';
      return window.TSUME_SOUNDS && window.TSUME_SOUNDS.komori1 ? 'komori' : 'kaya';
    })(),
    loading: {},
    vol: (function () {
      var v = store.get('volume');
      return typeof v === 'number' && v >= 0 && v <= 100 ? v : 80;
    })(),
    ctx: null,
    bufs: {},
    // 最初のタップ・キー操作で音を出せる状態にする（ブラウザの自動再生制限のため）
    unlock: function () {
      if (snd.type === 'off') return;
      try {
        if (!snd.ctx) {
          var AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) return;
          snd.ctx = new AC();
        }
        if (snd.ctx.state === 'suspended') snd.ctx.resume();
        snd.prepare(snd.type);
      } catch (e) { snd.ctx = null; }
    },
    spec: function (id) { return SOUNDS.filter(function (x) { return x.id === id; })[0]; },
    // 録音の音は非同期で読み込む（data: URI を ArrayBuffer にして decodeAudioData）
    prepare: function (id) {
      var sp = snd.spec(id);
      if (!sp || !sp.sample || snd.bufs[id] || snd.loading[id] || !snd.ctx) return;
      var uri = window.TSUME_SOUNDS && window.TSUME_SOUNDS[sp.sample];
      if (!uri) return;
      snd.loading[id] = true;
      try {
        var bin = atob(uri.slice(uri.indexOf(',') + 1)), u = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        var done = function (b) { snd.bufs[id] = [b]; snd.loading[id] = false; if (snd.pending === id) { snd.pending = null; snd.play(); } };
        var fail = function () { snd.loading[id] = false; };
        var r = snd.ctx.decodeAudioData(u.buffer, done, fail);
        if (r && r.catch) r.catch(fail);
      } catch (e) { snd.loading[id] = false; }
    },
    // 乱数の種を変えた3種を作り、毎回少しずつ違う音にする
    buffers: function (id) {
      var sp = snd.spec(id);
      if (sp && sp.sample) { snd.prepare(id); return snd.bufs[id] || null; }
      if (!snd.bufs[id]) snd.bufs[id] = [0, 1, 2].map(function (v) {
        return id === 'simple' ? snd.makeSimple(v) : snd.makeWood(sp, v);
      });
      return snd.bufs[id];
    },
    rng: function (seed) {
      return function () { seed = (seed * 16807) % 2147483647; return seed / 2147483647 * 2 - 1; };
    },
    finish: function (buf) {
      var d = buf.getChannelData(0), peak = 0, i;
      for (i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i]));
      if (peak > 0) for (i = 0; i < d.length; i++) d[i] *= 0.85 / peak;  // 音割れしないように揃える
      var fade = Math.min(d.length, Math.floor(buf.sampleRate * 0.01));
      for (i = 0; i < fade; i++) d[d.length - 1 - i] *= i / fade;           // 終わりのプツッを消す
      return buf;
    },
    makeWood: function (spec, v) {
      var ctx = snd.ctx, rate = ctx.sampleRate;
      var len = Math.floor(rate * spec.len);
      var buf = ctx.createBuffer(1, len, rate);
      var d = buf.getChannelData(0);
      var rnd = snd.rng(4242 + v * 7919);
      var detune = 1 + (v - 1) * 0.025;
      var modes = spec.modes.map(function (m) {
        return { w: 2 * Math.PI * m[0] * detune * (1 + rnd() * 0.01), tau: m[1], a: m[2] * (1 + rnd() * 0.12), ph: rnd() * Math.PI };
      });
      var cl = spec.click[0], ca = spec.click[1], hp = spec.hp;
      var lp = 0, prev = 0;
      for (var i = 0; i < len; i++) {
        var t = i / rate;
        var n = rnd();
        lp += hp * (n - lp);
        var hi = n - lp; prev = hi;                         // 低い成分を削った打撃ノイズ
        var x = hi * ca * Math.exp(-t / cl);
        for (var k = 0; k < modes.length; k++) {
          var m = modes[k];
          x += m.a * Math.sin(m.w * t + m.ph) * Math.exp(-t / m.tau);
        }
        d[i] = x * Math.min(1, t / 0.0004);                  // ごく短い立ち上がり
      }
      return snd.finish(buf);
    },
    makeSimple: function (v) {                               // 最初に作った合成音
      var ctx = snd.ctx, rate = ctx.sampleRate;
      var len = Math.floor(rate * 0.16);
      var buf = ctx.createBuffer(1, len, rate);
      var d = buf.getChannelData(0);
      var rnd = snd.rng(12345 + v * 977);
      var f1 = 1850 + v * 140, f2 = 3300 + v * 210, fLow = 190 - v * 12;
      var lp = 0, prev = 0;
      for (var i = 0; i < len; i++) {
        var t = i / rate;
        lp += 0.55 * (rnd() - lp);
        var hi = lp - prev; prev = lp;
        var click = hi * Math.exp(-t / 0.0045) * 1.6;
        var tone = (Math.sin(2 * Math.PI * f1 * t) * 0.55 + Math.sin(2 * Math.PI * f2 * t) * 0.3) * Math.exp(-t / 0.012);
        var body = Math.sin(2 * Math.PI * fLow * t) * Math.exp(-t / 0.035) * 0.75;
        d[i] = (click + tone * 0.5 + body) * Math.min(1, t / 0.0006);
      }
      return snd.finish(buf);
    },
    play: function () {
      if (snd.type === 'off' || !snd.ctx || snd.vol <= 0) return;
      try {
        var list = snd.buffers(snd.type);
        if (!list) { snd.pending = snd.type; return; }  // 読み込み中なら終わりしだい鳴らす
        var src = snd.ctx.createBufferSource();
        src.buffer = list[Math.floor(Math.random() * list.length)];
        src.playbackRate.value = 0.97 + Math.random() * 0.06;
        var g = snd.ctx.createGain();
        g.gain.value = 1.1 * Math.pow(snd.vol / 100, 1.6);  // 耳の感じ方に合わせて小さい側を細かく
        src.connect(g); g.connect(snd.ctx.destination);
        src.start();
      } catch (e) { /* 音が出なくても遊べる */ }
    },
    choose: function () {
      var sel = $('selSound');
      snd.type = sel.value;
      store.set('soundChoice', snd.type);
      if (snd.type !== 'off') { snd.unlock(); snd.play(); }  // 選んだ音を試しに鳴らす
    },
    setVol: function (play) {
      var r = $('volSound');
      snd.vol = Number(r.value);
      store.set('volume', snd.vol);
      $('volOut').textContent = String(snd.vol);
      if (play && snd.type !== 'off') { snd.unlock(); snd.play(); }
    },
    open: function (show) {
      var panel = $('soundPanel'), btn = $('btnSound');
      if (!panel || !btn) return;
      panel.hidden = !show;
      btn.setAttribute('aria-expanded', show ? 'true' : 'false');
    },
    setup: function () {
      var btn = $('btnSound'), r = $('volSound');
      if (btn) {
        btn.addEventListener('click', function (ev) { ev.stopPropagation(); snd.open($('soundPanel').hidden); });
        $('soundPanel').addEventListener('click', function (ev) { ev.stopPropagation(); });
        document.addEventListener('click', function () { snd.open(false); });
        document.addEventListener('keydown', function (ev) {
          if (ev.key === 'Escape' && !$('soundPanel').hidden) { snd.open(false); btn.focus(); }
        });
      }
      if (r) {
        r.value = String(snd.vol);
        $('volOut').textContent = String(snd.vol);
        r.addEventListener('input', function () { snd.setVol(false); });
        r.addEventListener('change', function () { snd.setVol(true); });  // 指を離したら試しに鳴らす
      }
      var sel = $('selSound');
      if (!sel) return;
      sel.innerHTML = SOUNDS.filter(function (x) {
        return !x.sample || (window.TSUME_SOUNDS && window.TSUME_SOUNDS[x.sample]);
      }).map(function (x) {
        return '<option value="' + x.id + '">駒音：' + x.label + '</option>';
      }).join('');
      sel.value = snd.type;
      sel.addEventListener('change', snd.choose);
    }
  };

  /* ---------- 問題の並び ---------- */

  var LIST = [];     // { p, no, group }  手数別→大道詰将棋の順
  var GROUPS = [];   // [{ key, label, daido }]
  var HEAVY_MOVES = 9; // これ以上の手数は読みに時間がかかるので「考え中…」を出す
  var solved = {};   // id -> true

  function prepareProblems() {
    var raw = Array.isArray(window.TSUME_PROBLEMS) ? window.TSUME_PROBLEMS : [];
    var ok = raw.filter(function (p) {
      return p && typeof p.sfen === 'string' && p.id != null && p.moves > 0;
    });
    var byMoves = {}, daido = [];
    ok.forEach(function (p) {
      if (p.category === 'daido') daido.push(p);
      else (byMoves[p.moves] = byMoves[p.moves] || []).push(p);
    });
    GROUPS = []; LIST = [];
    Object.keys(byMoves).map(Number).sort(function (a, b) { return a - b; }).forEach(function (m) {
      var key = 'm' + m;
      GROUPS.push({ key: key, label: m + '手詰', daido: false });
      byMoves[m].forEach(function (p, i) { LIST.push({ p: p, no: i + 1, group: key }); });
    });
    if (daido.length) {
      GROUPS.push({ key: 'daido', label: '大道詰将棋', daido: true });
      daido.forEach(function (p, i) { LIST.push({ p: p, no: i + 1, group: 'daido' }); });
    }
    var arr = store.get('solved');
    if (Array.isArray(arr)) arr.forEach(function (id) { solved[id] = true; });
  }

  function saveSolved() {
    store.set('solved', Object.keys(solved));
  }

  // 画面に出す問題名
  function probName(it) {
    var p = it.p;
    if (it.group === 'daido') return '大道詰将棋 ' + (p.title || '第' + it.no + '問') + '（' + p.moves + '手詰）';
    return p.moves + '手詰 第' + it.no + '問';
  }

  function indexOfId(id) {
    for (var i = 0; i < LIST.length; i++) if (String(LIST[i].p.id) === String(id)) return i;
    return -1;
  }

  /* ---------- 対局の状態 ---------- */

  var G = {
    idx: -1,
    prob: null,
    no: 0,
    hist: [],          // [{pos, move, kif}]  hist[0] は初形
    status: 'play',    // play | judging | reply | wrong | solved | hinting
    item: null,
    seenAnswer: false, // 解答を開いたことがある（出典の表示用）
    wrongBase: 0,      // 不正解になる前の手数
    msg: '',           // 状況欄の文（HTML ではなく [強調, 本文]）
    msgHead: '',
    sel: null,         // {sq} | {hand}
    hint: null,        // {usi, move, level}
    promo: null,       // {sq, yes, no}
    answer: null,      // {steps, i, auto}
    arrive: -1,        // いま駒が着いた升（着地の動き用）
    timer: null,
    autoTimer: null,
    legalAt: -1,
    legal: null
  };

  function nMoves() { return G.hist.length - 1; }
  function curPos() { return G.hist[G.hist.length - 1].pos; }
  function remaining() { return Math.max(0, G.prob.moves - nMoves()); }
  function canPlay() { return !G.answer && G.status === 'play' && curPos().turn === 0; }

  function clearTimer() {
    if (G.timer) { clearTimeout(G.timer); G.timer = null; }
  }
  function stopAuto() {
    if (G.autoTimer) { clearTimeout(G.autoTimer); G.autoTimer = null; }
    if (G.answer) G.answer.auto = false;
  }

  function usiOf(m) { return S.moveToUsi(m); }

  function isHeavy() { return G.prob.moves >= HEAVY_MOVES; }

  // 詰み判定。無駄合を数えない判定があればそれを使う
  function isMatePos(pos) {
    if (typeof S.isTsumeMate === 'function') return !!S.isTsumeMate(pos);
    return S.isMate(pos);
  }

  // ここまでの n 手がすべて作意（solution）どおりか
  function onLine(n) {
    var sol = G.prob.solution;
    if (!Array.isArray(sol) || n > sol.length || n > nMoves()) return false;
    for (var i = 0; i < n; i++) if (usiOf(G.hist[i + 1].move) !== sol[i]) return false;
    return true;
  }

  // いまの局面が作意の上なら、作意の次の手（なければ null）
  function lineMove() {
    var n = nMoves(), sol = G.prob.solution;
    if (!onLine(n) || n >= sol.length) return null;
    var m = null;
    try { m = S.moveFromUsi(curPos(), sol[n]); } catch (e) { m = null; }
    return m || null;
  }

  function legalMoves() {
    if (G.legalAt !== G.hist.length || !G.legal) {
      var pos = curPos();
      // 攻め方（先手）は王手になる手しか指せない。玉方の手は自動なので全合法手
      G.legal = pos.turn === 0 ? S.checkMoves(pos) : S.legalMoves(pos);
      G.legalAt = G.hist.length;
    }
    return G.legal;
  }

  function isDrop(m) { return m.from == null; }

  function targetsOfSelection() {
    if (!G.sel || !canPlay()) return [];
    var sel = G.sel;
    return legalMoves().filter(function (m) {
      return sel.hand ? (isDrop(m) && m.piece === sel.hand) : (!isDrop(m) && m.from === sel.sq);
    });
  }

  function setMsg(head, text) { G.msgHead = head || ''; G.msg = text || ''; }

  function push(move) {
    var last = G.hist[G.hist.length - 1];
    var kif = S.moveToKif(last.pos, move, last.move || undefined);
    var pos = S.makeMove(last.pos, move);
    G.hist.push({ pos: pos, move: move, kif: kif });
    G.arrive = move.to;
    snd.play();
  }

  function truncate(n) {
    if (n < 0) n = 0;
    G.hist.length = n + 1;
    G.legal = null;
  }

  function introMsg() {
    setMsg('', '王手をかけ続けて、' + G.prob.moves + '手で玉を詰ませてください。');
  }

  /* ---------- 問題を開く ---------- */

  function loadProblem(idx, moves) {
    clearTimer(); stopAuto(); hideSeal();
    var item = LIST[idx];
    G.idx = idx; G.prob = item.p; G.no = item.no; G.item = item; G.seenAnswer = false;
    G.hist = [{ pos: S.setupTsume(item.p.sfen), move: null, kif: null }];
    G.status = 'play'; G.sel = null; G.hint = null; G.promo = null; G.answer = null;
    G.legal = null; G.arrive = -1;
    introMsg();
    store.set('last', item.p.id);

    // 途中経過の復元（再公開をまたいだとき）
    if (Array.isArray(moves)) {
      for (var i = 0; i < moves.length; i++) {
        var pos = curPos();
        var m = S.moveFromUsi(pos, moves[i]);
        if (!m || !S.isLegal(pos, m)) break;
        push(m);
      }
      G.arrive = -1;
      if (nMoves() > 0) {
        if (curPos().turn === 1) {
          if (isMatePos(curPos())) {
            markSolved(false);
          } else {
            G.status = 'reply';
            G.timer = setTimeout(reply, REPLY_DELAY);
          }
        } else {
          setMsg('', '続きからです。残り' + remaining() + '手。');
        }
      }
    }
    render();
  }

  /* ---------- 指す ---------- */

  function attempt(move) {
    if (!canPlay()) return;
    var prev = curPos();
    var rem = remaining();
    var base = nMoves();
    G.sel = null; G.hint = null; G.promo = null;
    push(move);
    var np = curPos();

    if (isMatePos(np)) { markSolved(true); render(); return; }
    if (!S.inCheck(np, 1)) { wrong(base, '王手ではありません。'); render(); return; }
    // 作意どおりの手は読まずに正解
    if (onLine(base + 1)) {
      G.status = 'reply';
      setMsg('', '');
      render();
      G.timer = setTimeout(reply, REPLY_DELAY);
      return;
    }
    if (rem <= 1) { wrong(base, 'その手では詰みません。'); render(); return; }

    G.status = 'judging';
    setMsg('', isHeavy() ? '考え中…' : '');
    render();
    // 駒が動いたのを先に見せてから読む
    G.timer = setTimeout(function () {
      G.timer = null;
      var good = false;
      try {
        var want = usiOf(move);
        good = S.mateMoves(prev, rem).some(function (m) { return usiOf(m) === want; });
      } catch (e) { reportError(e); }
      if (good) {
        G.status = 'reply';
        G.timer = setTimeout(reply, isHeavy() ? 60 : REPLY_DELAY);
      } else {
        wrong(base, 'その手では詰みません。');
        G.timer = setTimeout(refute, REFUTE_DELAY);
      }
      render();
    }, 30);
  }

  function reply() {
    G.timer = null;
    var d = lineMove(); // 作意の上なら作意の受け
    if (!d) {
      try { d = S.bestDefense(curPos(), remaining()); } catch (e) { reportError(e); }
    }
    if (!d) {
      G.status = 'play';
      truncate(nMoves() - 1);
      setMsg('', '玉方の応手を求められませんでした。もう一度指してください。');
      render();
      return;
    }
    push(d);
    G.status = 'play';
    var kif = G.hist[G.hist.length - 1].kif;
    setMsg('', kif + '。残り' + remaining() + '手です。');
    render();
  }

  // 不正解の手に対して、玉方がどう受けるかを盤上で見せる
  function refute() {
    G.timer = null;
    if (G.status !== 'wrong') return;
    var d = null;
    try { d = S.bestDefense(curPos(), remaining()); } catch (e) { d = null; }
    if (!d) return;
    push(d);
    var kif = G.hist[G.hist.length - 1].kif;
    setMsg('不正解', 'その手は ' + kif + ' で詰みません。「1手戻る」でやり直せます。');
    render();
  }

  function wrong(base, reason) {
    G.status = 'wrong';
    G.wrongBase = base;
    setMsg('不正解', reason + '「1手戻る」でやり直せます。');
  }

  function markSolved(celebrate) {
    G.status = 'solved';
    var useless = false;
    try { useless = !S.isMate(curPos()); } catch (e) { useless = false; }
    setMsg(useless ? '正解（合駒は無駄合）' : '正解', nMoves() + '手で詰みました。');
    if (!solved[G.prob.id]) { solved[G.prob.id] = true; saveSolved(); }
    if (celebrate) showSeal();
  }

  /* ---------- ボタン ---------- */

  function undo() {
    if (G.answer) return;
    clearTimer(); hideSeal();
    var n = nMoves();
    if (G.status === 'hinting') { // 読みを取りやめるだけ
      G.status = 'play';
      if (n === 0) introMsg(); else setMsg('', '残り' + remaining() + '手です。');
      render();
      return;
    }
    if (n === 0) return;
    if (G.status === 'wrong') truncate(G.wrongBase);
    else if (G.status === 'play') truncate(n - 2);
    else truncate(n - 1);
    G.status = 'play'; G.sel = null; G.hint = null; G.promo = null; G.arrive = -1;
    if (nMoves() === 0) introMsg(); else setMsg('', '1手戻しました。残り' + remaining() + '手です。');
    render();
  }

  function reset() {
    if (G.answer) return;
    clearTimer(); hideSeal();
    truncate(0);
    G.status = 'play'; G.sel = null; G.hint = null; G.promo = null; G.arrive = -1;
    introMsg();
    render();
  }

  function hint() {
    if (!canPlay()) return;
    var onMain = lineMove(); // 作意の上なら作意の手
    if (onMain) { showHint(onMain); return; }
    if (!isHeavy()) { showHint(searchHint()); return; }
    // 長手数は読みに時間がかかる。先に「考え中…」を描いてから読む
    G.status = 'hinting';
    G.sel = null; G.promo = null;
    setMsg('', '考え中…');
    render();
    G.timer = setTimeout(function () {
      G.timer = null;
      G.status = 'play';
      showHint(searchHint());
    }, 40);
  }

  function searchHint() {
    var mm = [];
    try { mm = S.mateMoves(curPos(), remaining()); } catch (e) { reportError(e); }
    return mm.length ? mm[0] : null;
  }

  function showHint(m) {
    if (!m) {
      setMsg('', 'この局面からは詰みません。「1手戻る」か「最初から」でやり直してください。');
      render();
      return;
    }
    var usi = usiOf(m);
    var level = (G.hint && G.hint.usi === usi) ? 2 : 1;
    G.hint = { usi: usi, move: m, level: level };
    G.sel = null; G.promo = null;
    var what = isDrop(m) ? '持駒の' + NAME[m.piece] + 'を打ちます。' : sqName(m.from) + 'の' + NAME[pieceAt(m.from)] + 'を動かします。';
    if (level === 2) what += '行き先は' + sqName(m.to) + 'です。';
    else what += 'もう一度押すと行き先も示します。';
    setMsg('ヒント', what);
    render();
  }

  function next() {
    if (G.idx + 1 < LIST.length) loadProblem(G.idx + 1);
    else openDrawer();
  }

  /* ---------- 解答の再生 ---------- */

  function openAnswer() {
    if (G.answer) return;
    clearTimer(); hideSeal();
    // 判定待ち・不正解の途中なら、その手の前まで戻しておく
    if (G.status === 'wrong') { truncate(G.wrongBase); G.status = 'play'; introOrContinue(); }
    else if (G.status === 'judging' || G.status === 'reply') { truncate(nMoves() - 1); G.status = 'play'; introOrContinue(); }
    else if (G.status === 'hinting') { G.status = 'play'; introOrContinue(); }
    G.seenAnswer = true;
    G.sel = null; G.hint = null; G.promo = null; G.arrive = -1;

    var pos = S.setupTsume(G.prob.sfen);
    var steps = [{ pos: pos, move: null, kif: null }];
    var sol = Array.isArray(G.prob.solution) ? G.prob.solution : [];
    var prev = null;
    for (var i = 0; i < sol.length; i++) {
      var m = null;
      try { m = S.moveFromUsi(pos, sol[i]); } catch (e) { m = null; }
      if (!m) break;
      var kif = S.moveToKif(pos, m, prev || undefined);
      pos = S.makeMove(pos, m);
      steps.push({ pos: pos, move: m, kif: kif });
      prev = m;
    }
    G.answer = { steps: steps, i: 0, auto: false };
    render();
    $('btnAnsNext').focus();
  }

  function introOrContinue() {
    if (nMoves() === 0) introMsg(); else setMsg('', '残り' + remaining() + '手です。');
  }

  function answerGo(i) {
    var a = G.answer;
    if (!a) return;
    var max = a.steps.length - 1;
    if (i < 0) i = 0;
    if (i > max) i = max;
    G.arrive = (i === a.i + 1) ? a.steps[i].move.to : -1;
    if (i === a.i + 1) snd.play();
    a.i = i;
    render();
  }

  function answerAutoStep() {
    var a = G.answer;
    G.autoTimer = null;
    if (!a || !a.auto) return;
    if (a.i >= a.steps.length - 1) { a.auto = false; render(); return; }
    answerGo(a.i + 1);
    if (a.i >= a.steps.length - 1) { a.auto = false; render(); return; }
    G.autoTimer = setTimeout(answerAutoStep, AUTO_DELAY);
  }

  function answerToggleAuto() {
    var a = G.answer;
    if (!a) return;
    if (a.auto) { stopAuto(); render(); return; }
    if (a.i >= a.steps.length - 1) { a.i = 0; G.arrive = -1; }
    a.auto = true;
    render();
    G.autoTimer = setTimeout(answerAutoStep, a.i === 0 ? 350 : AUTO_DELAY);
  }

  function closeAnswer() {
    stopAuto();
    G.answer = null;
    G.arrive = -1;
    render();
    $('btnAnswer').focus();
  }

  /* ---------- 盤の操作 ---------- */

  function pieceAt(sq) {
    var p = curPos().board[sq];
    return p ? p.type : null;
  }

  function sqName(sq) {
    var c = S.xy(sq);
    return ZEN[c.x] + KAN[c.y];
  }

  function onSquare(sq) {
    if (G.promo) { G.promo = null; render(); return; }
    if (!canPlay()) return;
    var pos = curPos();
    var targets = targetsOfSelection().filter(function (m) { return m.to === sq; });
    if (targets.length) {
      var yes = null, no = null;
      targets.forEach(function (m) { if (m.promote) yes = m; else no = m; });
      if (yes && no) {
        G.promo = { sq: sq, yes: yes, no: no };
        render();
        var first = document.querySelector('.promo-btn');
        if (first) first.focus();
        return;
      }
      attempt(yes || no);
      return;
    }
    var p = pos.board[sq];
    if (p && p.side === 0) {
      if (G.sel && G.sel.sq === sq) G.sel = null;
      else if (hasCheck({ sq: sq })) { G.sel = { sq: sq }; introOrContinue(); }
      else { G.sel = null; setMsg('', 'その' + NAME[p.type] + 'では王手をかけられません。'); }
    } else {
      G.sel = null;
    }
    render();
  }

  // 選んだ駒（盤上の升か持駒）で王手をかける手があるか
  function hasCheck(sel) {
    return legalMoves().some(function (m) {
      return sel.hand ? (isDrop(m) && m.piece === sel.hand) : (!isDrop(m) && m.from === sel.sq);
    });
  }

  function onHand(piece) {
    if (G.promo) G.promo = null;
    if (!canPlay()) return;
    if (G.sel && G.sel.hand === piece) G.sel = null;
    else if (hasCheck({ hand: piece })) { G.sel = { hand: piece }; introOrContinue(); }
    else { G.sel = null; setMsg('', '持駒の' + NAME[piece] + 'を打って王手をかける場所がありません。'); }
    render();
  }

  function choosePromo(yes) {
    var pr = G.promo;
    if (!pr) return;
    var sq = pr.sq;
    G.promo = null;
    attempt(yes ? pr.yes : pr.no);
    focusSquare(sq);
  }

  /* ---------- 描画 ---------- */

  var sqBtns = [];
  var handBtns = {};
  var focusSq = 40;
  var sealTimer = null;

  function buildBoard() {
    var files = $('files'), ranks = $('ranks'), grid = $('grid');
    var i;
    for (i = 9; i >= 1; i--) files.appendChild(el('span', '', ZEN[i]));
    for (i = 1; i <= 9; i++) ranks.appendChild(el('span', '', KAN[i]));
    for (i = 0; i < 81; i++) {
      var b = el('button', 'sq');
      b.type = 'button';
      b.setAttribute('data-sq', String(i));
      b.tabIndex = i === focusSq ? 0 : -1;
      sqBtns.push(b);
      grid.appendChild(b);
    }
    [[3, 3], [6, 3], [3, 6], [6, 6]].forEach(function (c) {
      var s = el('span', 'star');
      s.style.left = (c[0] / 9 * 100) + '%';
      s.style.top = (c[1] / 9 * 100) + '%';
      grid.appendChild(s);
    });

    grid.addEventListener('click', function (ev) {
      var t = ev.target.closest ? ev.target.closest('.sq') : null;
      if (!t) return;
      var sq = Number(t.getAttribute('data-sq'));
      setRoving(sq);
      onSquare(sq);
    });
    grid.addEventListener('keydown', function (ev) {
      var t = ev.target;
      if (!t.classList || !t.classList.contains('sq')) return;
      var sq = Number(t.getAttribute('data-sq'));
      var col = sq % 9, row = (sq - col) / 9;
      if (ev.key === 'ArrowLeft') col = Math.max(0, col - 1);
      else if (ev.key === 'ArrowRight') col = Math.min(8, col + 1);
      else if (ev.key === 'ArrowUp') row = Math.max(0, row - 1);
      else if (ev.key === 'ArrowDown') row = Math.min(8, row + 1);
      else return;
      ev.preventDefault();
      focusSquare(row * 9 + col);
    });

    var hand = $('senteHand');
    HAND_ORDER.forEach(function (pt) {
      var b = el('button', 'hand-piece pt-' + pt);
      b.type = 'button';
      b.hidden = true;
      b.appendChild(pieceNode(pt, 0));
      var c = el('span', 'count');
      b.appendChild(c);
      b.addEventListener('click', function () { onHand(pt); });
      handBtns[pt] = { btn: b, count: c };
      hand.appendChild(b);
    });
  }

  function setRoving(sq) {
    if (sq === focusSq) return;
    sqBtns[focusSq].tabIndex = -1;
    sqBtns[sq].tabIndex = 0;
    focusSq = sq;
  }

  function focusSquare(sq) {
    setRoving(sq);
    sqBtns[sq].focus();
  }

  function pieceNode(type, side) {
    var wrap = el('span', 'piece' + (side === 1 ? ' gote' : '') + (type.charAt(0) === '+' ? ' promoted' : ''));
    var body = el('span', 'piece-body');
    var ch = (type === 'K' && side === 0) ? '王' : KANJI[type];
    body.appendChild(el('span', 'kanji', ch));
    wrap.appendChild(body);
    return wrap;
  }

  function viewStep() {
    if (G.answer) return G.answer.steps[G.answer.i];
    return G.hist[G.hist.length - 1];
  }

  function renderBoard() {
    var step = viewStep();
    var pos = step.pos;
    var last = step.move;
    var play = canPlay();
    var targets = {};
    targetsOfSelection().forEach(function (m) { targets[m.to] = true; });
    var hintFrom = -1, hintTo = -1;
    if (G.hint && play) {
      if (!isDrop(G.hint.move)) hintFrom = G.hint.move.from;
      if (G.hint.level >= 2) hintTo = G.hint.move.to;
    }

    for (var sq = 0; sq < 81; sq++) {
      var b = sqBtns[sq];
      var p = pos.board[sq];
      var pkey = p ? p.type + p.side : '';
      if (b._pkey !== pkey) {
        while (b.firstChild) b.removeChild(b.firstChild);
        if (p) b.appendChild(pieceNode(p.type, p.side));
        b._pkey = pkey;
      }
      var cls = 'sq';
      if (p) cls += ' occupied pt-' + p.type.replace('+', '');
      if (last && last.to === sq) cls += ' last';
      if (G.sel && G.sel.sq === sq) cls += ' selected';
      if (targets[sq]) cls += ' target can';
      else if (play && p && p.side === 0) cls += ' can';
      if (sq === hintFrom || sq === hintTo) cls += ' hint';
      if (sq === G.arrive && p) cls += ' arrive';
      if (b.className !== cls) b.className = cls;

      var label = sqName(sq) + ' ' + (p ? (p.side === 0 ? '先手 ' : '後手 ') + NAME[p.type] : '空き');
      if (targets[sq]) label += '（ここへ動かせます）';
      if (G.sel && G.sel.sq === sq) label += '（選択中）';
      if (last && last.to === sq) label += '（直前の手）';
      if (b._label !== label) { b.setAttribute('aria-label', label); b._label = label; }
    }
    G.arrive = -1;
    renderPromo();
  }

  function renderPromo() {
    var grid = $('grid');
    var old = grid.querySelectorAll('.promo, .promo-back');
    for (var i = 0; i < old.length; i++) grid.removeChild(old[i]);
    if (!G.promo) return;

    var pr = G.promo;
    var back = el('div', 'promo-back');
    back.addEventListener('click', function (ev) { ev.stopPropagation(); G.promo = null; render(); });
    grid.appendChild(back);

    var box = el('div', 'promo');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', '成りますか');
    var c = S.xy(pr.sq);
    var cx = Math.min(7.4, Math.max(1.6, (9 - c.x) + 0.5));
    var cy = Math.min(8.0, Math.max(1.0, (c.y - 1) + 0.5));
    box.style.left = (cx / 9 * 100) + '%';
    box.style.top = (cy / 9 * 100) + '%';

    function mk(type, text, yes) {
      var b = el('button', 'promo-btn pt-' + type.replace('+', ''));
      b.type = 'button';
      var face = el('span', 'promo-face');
      face.appendChild(pieceNode(type, 0));
      b.appendChild(face);
      b.appendChild(el('span', '', text));
      b.addEventListener('click', function (ev) { ev.stopPropagation(); choosePromo(yes); });
      return b;
    }
    box.appendChild(mk('+' + pr.yes.piece, '成', true));
    box.appendChild(mk(pr.no.piece, '不成', false));
    box.addEventListener('click', function (ev) { ev.stopPropagation(); });
    grid.appendChild(box);
  }

  function renderHands() {
    var pos = viewStep().pos;
    var play = canPlay();
    var any = false;
    HAND_ORDER.forEach(function (pt) {
      var n = (pos.hands[0] && pos.hands[0][pt]) || 0;
      var h = handBtns[pt];
      h.btn.hidden = n === 0;
      if (n > 0) any = true;
      h.count.textContent = String(n);
      h.count.hidden = n < 2;
      h.btn.disabled = !play;
      var cls = 'hand-piece pt-' + pt;
      if (G.sel && G.sel.hand === pt) cls += ' selected';
      if (G.hint && play && isDrop(G.hint.move) && G.hint.move.piece === pt) cls += ' hint';
      h.btn.className = cls;
      h.btn.setAttribute('aria-label', '持駒 ' + NAME[pt] + ' ' + n + '枚' + (G.sel && G.sel.hand === pt ? '（選択中）' : ''));
      h.btn.setAttribute('aria-pressed', G.sel && G.sel.hand === pt ? 'true' : 'false');
    });
    $('senteEmpty').hidden = any;

    var detail = $('goteDetail');
    var parts = [];
    HAND_ORDER.forEach(function (pt) {
      var n = (pos.hands[1] && pos.hands[1][pt]) || 0;
      if (n > 0) parts.push(KANJI[pt] + n);
    });
    var key = parts.join(' ');
    if (detail._key !== key) {
      while (detail.firstChild) detail.removeChild(detail.firstChild);
      if (parts.length) parts.forEach(function (t) { detail.appendChild(el('span', '', t)); });
      else detail.appendChild(el('span', '', 'なし'));
      detail._key = key;
    }
  }

  function renderStatus() {
    var box = $('status'), remain = $('remain'), msg = $('msg');
    var kind = '';
    var badge, head = G.msgHead, text = G.msg;

    if (G.answer) {
      var a = G.answer, total = a.steps.length - 1;
      badge = '解答 ' + a.i + '/' + total;
      head = '';
      if (total === 0) text = 'この問題の解答手順を読み込めませんでした。';
      else if (a.i === 0) text = '「次へ」で1手ずつ進みます。';
      else if (a.i === total) text = a.steps[a.i].kif + ' まで、' + total + '手詰めです。';
      else text = a.i + '手目 ' + a.steps[a.i].kif;
    } else if (G.status === 'solved') {
      badge = '詰み'; kind = 'good';
    } else {
      badge = '残り' + remaining() + '手';
      if (G.status === 'wrong') kind = 'bad';
    }
    if (!G.answer && (G.status === 'judging' || G.status === 'hinting' || (G.status === 'reply' && isHeavy()))) kind = 'busy';
    box.className = 'status' + (kind ? ' ' + kind : '');

    var src = $('source');
    var showSrc = !!G.prob.source && (G.status === 'solved' || !!solved[G.prob.id] || !!G.answer || G.seenAnswer);
    src.hidden = !showSrc;
    if (showSrc) src.textContent = '出典: ' + G.prob.source;
    remain.textContent = badge;

    var key = head + '|' + text;
    if (msg._key !== key) {
      while (msg.firstChild) msg.removeChild(msg.firstChild);
      if (head) { msg.appendChild(el('strong', '', head)); msg.appendChild(document.createTextNode(' — ')); }
      msg.appendChild(document.createTextNode(text));
      msg._key = key;
    }
  }

  function renderControls() {
    var ans = !!G.answer;
    $('playBar').hidden = ans;
    $('answerBar').hidden = !ans;
    if (ans) {
      var a = G.answer, total = a.steps.length - 1;
      $('btnAnsFirst').disabled = a.i === 0;
      $('btnAnsPrev').disabled = a.i === 0;
      $('btnAnsNext').disabled = a.i >= total;
      $('btnAnsAuto').disabled = total === 0;
      $('btnAnsAuto').textContent = a.auto ? '停止' : '自動再生';
      return;
    }
    var n = nMoves();
    $('btnUndo').disabled = n === 0;
    $('btnReset').disabled = n === 0;
    $('btnHint').disabled = !canPlay();
    $('btnUndo').className = 'btn' + (G.status === 'wrong' ? ' attn' : '');
    $('btnNext').className = 'btn wide' + (G.status === 'solved' ? ' primary' : '');
    $('btnNext').textContent = G.idx + 1 < LIST.length ? '次の問題' : '問題一覧へ';
  }

  function renderKifu() {
    var list = $('kifu');
    var steps, upto, badFrom = Infinity;
    if (G.answer) { steps = G.answer.steps; upto = G.answer.i; }
    else { steps = G.hist; upto = steps.length - 1; if (G.status === 'wrong') badFrom = G.wrongBase + 1; }
    while (list.firstChild) list.removeChild(list.firstChild);
    for (var i = 1; i <= upto; i++) {
      var li = el('li', (i >= badFrom ? 'bad' : '') + (G.answer && i === upto ? ' now' : ''));
      li.appendChild(el('span', 'n', String(i)));
      li.appendChild(document.createTextNode(steps[i].kif));
      list.appendChild(li);
    }
    $('kifuEmpty').hidden = upto > 0;
    $('kifuEmpty').textContent = G.answer ? '初形' : 'まだ指していません';
    $('kifuTitle').textContent = G.answer ? '棋譜（解答）' : '棋譜';
  }

  function pips(level) {
    var lv = Math.max(0, Math.min(5, Math.round(Number(level) || 0)));
    var w = el('span', 'pips');
    w.setAttribute('aria-hidden', 'true');
    for (var i = 1; i <= 5; i++) w.appendChild(el('span', 'pip' + (i <= lv ? ' on' : '')));
    return w;
  }

  function renderHeader() {
    var box = $('probLabel');
    var key = G.prob.id + '|' + (solved[G.prob.id] ? 1 : 0);
    if (box._key === key) return;
    box._key = key;
    while (box.firstChild) box.removeChild(box.firstChild);
    box.appendChild(el('span', 'prob-name', probName(G.item)));
    if (G.prob.level) {
      var lv = el('span', 'prob-level', '難しさ');
      lv.setAttribute('aria-label', '難しさ ' + G.prob.level + '（5段階）');
      lv.appendChild(pips(G.prob.level));
      box.appendChild(lv);
    }
    if (solved[G.prob.id]) box.appendChild(el('span', 'prob-done', '解決済み'));
  }

  function render() {
    try {
      renderHeader();
      renderBoard();
      renderHands();
      renderStatus();
      renderControls();
      renderKifu();
    } catch (e) { reportError(e); }
  }

  function reportError(e) {
    if (window.console && console.error) console.error(e);
  }

  /* ---------- 正解の印 ---------- */

  function showSeal() {
    var seal = $('seal');
    seal.hidden = true;
    void seal.offsetWidth; // 動きをやり直す
    seal.hidden = false;
    if (sealTimer) clearTimeout(sealTimer);
    sealTimer = setTimeout(hideSeal, 1700);
  }
  function hideSeal() {
    if (sealTimer) { clearTimeout(sealTimer); sealTimer = null; }
    var seal = $('seal');
    if (seal) seal.hidden = true;
  }

  /* ---------- 問題一覧 ---------- */

  var drawerGroup = null;

  function openDrawer() {
    drawerGroup = G.item ? G.item.group : GROUPS[0].key;
    $('drawer').hidden = false;
    renderDrawer();
    var cur = document.querySelector('.tile.current') || $('btnDrawerClose');
    cur.focus();
  }

  function closeDrawer() {
    if ($('drawer').hidden) return;
    $('drawer').hidden = true;
    $('btnList').focus();
  }

  function renderDrawer() {
    var tabs = $('tabs'), tiles = $('tiles');
    while (tabs.firstChild) tabs.removeChild(tabs.firstChild);
    while (tiles.firstChild) tiles.removeChild(tiles.firstChild);

    GROUPS.forEach(function (g) {
      var items = LIST.filter(function (it) { return it.group === g.key; });
      var done = items.filter(function (it) { return solved[it.p.id]; }).length;
      var t = el('button', 'tab', g.label);
      t.type = 'button';
      t.setAttribute('aria-pressed', g.key === drawerGroup ? 'true' : 'false');
      t.appendChild(el('small', '', done + ' / ' + items.length + ' 問'));
      t.addEventListener('click', function () {
        drawerGroup = g.key;
        renderDrawer();
        var again = $('tabs').querySelector('[aria-pressed="true"]');
        if (again) again.focus();
      });
      tabs.appendChild(t);
    });

    tiles.className = 'tiles' + (drawerGroup === 'daido' ? ' tiles-named' : '');
    LIST.forEach(function (it, idx) {
      if (it.group !== drawerGroup) return;
      var isDone = !!solved[it.p.id];
      var named = it.group === 'daido';
      var b = el('button', 'tile' + (named ? ' tile-named' : '') + (isDone ? ' done' : '') + (idx === G.idx ? ' current' : ''),
        named ? (it.p.title || '第' + it.no + '問') : String(it.no));
      b.type = 'button';
      if (named) b.appendChild(el('span', 'tile-sub', it.p.moves + '手詰'));
      b.setAttribute('aria-label',
        probName(it) +
        (it.p.level ? ' 難しさ' + it.p.level : '') +
        (isDone ? ' 解決済み' : '') + (idx === G.idx ? ' 表示中' : ''));
      b.appendChild(pips(it.p.level));
      if (isDone) {
        var mark = el('span', 'done-mark', '済');
        mark.setAttribute('aria-hidden', 'true');
        b.appendChild(mark);
      }
      b.addEventListener('click', function () {
        $('drawer').hidden = true;
        loadProblem(idx);
        $('btnList').focus();
      });
      tiles.appendChild(b);
    });
  }

  function trapFocus(ev) {
    if (ev.key !== 'Tab') return;
    var panel = document.querySelector('.drawer-panel');
    var f = panel.querySelectorAll('button, summary, [tabindex="0"]');
    if (!f.length) return;
    var first = f[0], lastEl = f[f.length - 1];
    if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); lastEl.focus(); }
    else if (!ev.shiftKey && document.activeElement === lastEl) { ev.preventDefault(); first.focus(); }
  }

  /* ---------- 起動 ---------- */

  function snapshot() {
    if (!G.prob) return {};
    var n = nMoves();
    if (G.status === 'wrong') n = G.wrongBase;
    else if (G.status === 'judging' && !onLine(n)) n = n - 1;
    var moves = [];
    for (var i = 1; i <= n; i++) moves.push(usiOf(G.hist[i].move));
    return { id: G.prob.id, moves: moves };
  }

  function fatal(text) {
    $('table').hidden = true;
    $('btnList').hidden = true;
    var f = $('fatal');
    f.textContent = text;
    f.hidden = false;
  }

  function bind() {
    $('btnUndo').addEventListener('click', undo);
    $('btnReset').addEventListener('click', reset);
    $('btnHint').addEventListener('click', hint);
    $('btnAnswer').addEventListener('click', openAnswer);
    $('btnNext').addEventListener('click', next);
    $('btnAnsFirst').addEventListener('click', function () { stopAuto(); answerGo(0); });
    $('btnAnsPrev').addEventListener('click', function () { stopAuto(); answerGo(G.answer.i - 1); });
    $('btnAnsNext').addEventListener('click', function () { stopAuto(); answerGo(G.answer.i + 1); });
    $('btnAnsAuto').addEventListener('click', answerToggleAuto);
    $('btnAnsClose').addEventListener('click', closeAnswer);
    $('btnList').addEventListener('click', openDrawer);
    snd.setup();
    document.addEventListener('pointerdown', snd.unlock, true);
    document.addEventListener('keydown', snd.unlock, true);
    $('btnDrawerClose').addEventListener('click', closeDrawer);
    $('drawerBack').addEventListener('click', closeDrawer);
    $('drawer').addEventListener('keydown', trapFocus);
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') return;
      if (!$('drawer').hidden) { closeDrawer(); return; }
      if (G.promo) { var sq = G.promo.sq; G.promo = null; render(); focusSquare(sq); return; }
      if (G.sel) { G.sel = null; render(); }
    });
  }

  var started = false;

  function start(data) {
    if (started) return;
    started = true;
    data = data || {};

    if (!S || typeof S.setupTsume !== 'function') {
      fatal('将棋のプログラム（engine.js）を読み込めませんでした。ファイルがそろっているか確かめてください。');
      return;
    }
    prepareProblems();
    if (!LIST.length) {
      fatal('問題がまだありません。問題データ（problems.js）が用意されると、ここで遊べるようになります。');
      return;
    }

    buildBoard();
    bind();

    var idx = -1;
    var moves = null;
    if (data.id != null) { idx = indexOfId(data.id); if (idx >= 0) moves = data.moves; }
    if (idx < 0) { var last = store.get('last'); if (last != null) idx = indexOfId(last); }
    if (idx < 0) idx = 0;

    try {
      loadProblem(idx, moves);
    } catch (e) {
      reportError(e);
      try { loadProblem(idx); } catch (e2) {
        reportError(e2);
        fatal('問題を開けませんでした。ページを読み込み直してください。');
      }
    }
  }

  var hot = window.claude && window.claude.hot;
  if (hot && typeof hot.snapshot === 'function') {
    try { hot.snapshot(snapshot); } catch (e) { /* なくても遊べる */ }
  }
  if (hot && typeof hot.ready === 'function') hot.ready(start);
  else start((hot && hot.data) || {});
})();
