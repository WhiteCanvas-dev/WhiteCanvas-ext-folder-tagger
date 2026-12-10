// folder-tagger: フォルダを選んでまとめてタグを付ける Extension（T352。設計は docs/notes/t352-folder-tagger-design.md）。
//
// 役割の分け方（dup-finder と同じ）:
//   - この JS（QuickJS。Extension 本体）: 権限の要る処理。フォルダの一覧・件数・タグ付け・条件の保存
//   - pages/main.js（sandbox iframe のページタブ）: 表示と操作だけ。上の処理は wcPage.call で provides を呼んで頼む
//
// 条件（フォルダ・範囲・除外）は検索の文字にして本体に渡し、対象の ID は本体が引く
// （数万件の ID の配列をページと Extension に運ばない）。付けるのは「適用」を押した時点のフォルダの中身なので、
// あとから移してきたファイルにも、もう一度適用すれば付く。

var RULES_KEY = 'rules_v1';
var RULES_VERSION = 1;

/**
 * 検索の値はパスを引用符で囲む。本体は語の末尾の `)` を括弧と読み、空白（全角も）で語を区切るが、
 * 引用符の中では区切らず、引用符を外してから値を読む（`Vol (1)` や全角の空白を含む名前を壊さない）。
 * Windows のフォルダ名に `"` は使えないので、中に現れない
 */
function pathValue(p) {
  return '"' + String(p) + '"';
}

/**
 * 1 つのフォルダの条件を検索の文字にする。
 * - 全部: folder:<id>:<パス>（ソースのいちばん上はパスが空になり folder: が受けないので library:<id>）
 * - 直下: dirx:<id>:<パス>（直下のファイルと、直下の書庫の中身。パスが空ならソースの直下）
 * - 除外は「全部」のときだけ。そのフォルダのまとまりの中に NOT ( … ) で書き、OR でつないだ別のフォルダには効かせない
 */
function folderTerm(f) {
  var lib = f.libraryId;
  if (f.scope === 'direct') return 'dirx:' + lib + ':' + (f.storagePath ? pathValue(f.storagePath) : '');
  var base = f.storagePath ? 'folder:' + lib + ':' + pathValue(f.storagePath) : 'library:' + lib;
  var excludes = (f.excludes || []).filter(function (x) { return typeof x === 'string' && x !== ''; });
  if (excludes.length === 0) return base;
  var ex = excludes.map(function (x) { return 'folder:' + lib + ':' + pathValue(x); }).join(' OR ');
  return '( ' + base + ' NOT ( ' + ex + ' ) )';
}

/** 条件のフォルダの一覧を検索の文字にする。フォルダが無ければ空（全件にしない） */
function buildQuery(folders) {
  if (!Array.isArray(folders) || folders.length === 0) return '';
  return '( ' + folders.map(folderTerm).join(' OR ') + ' )';
}

// ── フォルダ名の特別なタグ ─────────────────────────────
// タグの中に {down1}〜{down9}（チェックを付けたフォルダから n 個下のフォルダの名前）と {folder}（ファイルの直上のフォルダの名前）を書ける。
// `作者/{down1}` のように親子の書き方とも組める。数える起点はファイルではなく選んだフォルダ: 巻を zip にして作品フォルダに直に
// 置いたものと、巻のフォルダに分けたものが混ざっても、{down2} は同じく作品の名前になる。
// {up1}〜{up9} は「直上のフォルダの n つ上」（直上の親が {up1}）。上へはソースのフォルダまで数え、それより上（ライブラリの外）は無いものとする。
// 付け方: {downN} だけのタグは「深さ n のフォルダごとに、その配下へまとめて」、{folder}・{upN} を含むタグは「フォルダごとに、その中だけ（dirx:）へ」。
// どちらも本体の assignBulk を 1 回ずつ呼ぶ（値がフォルダごとに違うため、1 回にまとめられない）

var TOKEN_RE = /\{(folder|down[1-9]|up[1-9])\}/g;

function isTemplate(tag) {
  return /\{(folder|down[1-9]|up[1-9])\}/.test(String(tag));
}

/** テンプレートの中でいちばん深い {downN} の N（無ければ 0） */
function maxDepthOf(tag) {
  var m = 0;
  String(tag).replace(TOKEN_RE, function (_, k) {
    if (k.indexOf('down') === 0) m = Math.max(m, Number(k.slice(4)));
    return '';
  });
  return m;
}

/** ファイルの入っているフォルダで値が決まる札（直上・n つ上）を使うか */
function usesFolder(tag) {
  return /\{(folder|up[1-9])\}/.test(String(tag));
}

/**
 * タグを展開する。parts は選んだフォルダから下のフォルダの名前（parts[0] が 1 個下）、folderName は直上のフォルダの名前、
 * ups は直上から上のフォルダの名前（ups[0] が 1 つ上。ソースのフォルダまで）。
 * 足りない深さ・名前の無い直上を使うタグは null（そのフォルダには付けない）
 */
function expandTag(tag, parts, folderName, ups) {
  var missing = false;
  var out = String(tag).replace(TOKEN_RE, function (_, k) {
    var v = k === 'folder' ? folderName : k.indexOf('up') === 0 ? (ups || [])[Number(k.slice(2)) - 1] : parts[Number(k.slice(4)) - 1];
    if (!v) { missing = true; return ''; }
    return v;
  });
  return missing ? null : out;
}

/** パスのいちばん後ろの名前（ソースのいちばん上で、パスが空なら null） */
function lastName(p) {
  var s = String(p || '').split(/[\\/]/).filter(function (x) { return x !== ''; });
  return s.length ? s[s.length - 1] : null;
}

function normPath(p) {
  return String(p || '').replace(/\//g, '\\').toLowerCase();
}

/** path が base と同じか、その中 */
function within(path, base) {
  var a = normPath(path);
  var b = normPath(base);
  return b === '' || a === b || a.indexOf(b + '\\') === 0;
}

// ソースのフォルダ（relative_root）。「n つ上」をソースのフォルダで止めるのに使う
var sourceRoots = null;

function sourceRoot(libraryId) {
  if (!sourceRoots) {
    sourceRoots = {};
    (app.source.list() || []).forEach(function (s) { sourceRoots[s.library_id] = s.relative_root || ''; });
  }
  return sourceRoots[libraryId] || '';
}

/**
 * フォルダ path の上のフォルダの名前（[1 つ上, 2 つ上, …]）。ソースのフォルダまで（ソースのフォルダ自身の名前は含む。
 * ソースがドライブのいちばん上でパスが空なら、名前の無いフォルダは含まない）
 */
function upsOf(path, libraryId) {
  var segs = String(path || '').split(/[\\/]/).filter(function (x) { return x !== ''; });
  var rootSegs = String(sourceRoot(libraryId)).split(/[\\/]/).filter(function (x) { return x !== ''; });
  var chain = rootSegs.length > 0 ? segs.slice(rootSegs.length - 1) : segs;
  return chain.slice(0, -1).reverse();
}

function expandAll(tags, parts, folderName, ups) {
  var out = [];
  tags.forEach(function (t) {
    var v = expandTag(t, parts, folderName, ups);
    if (v !== null && out.indexOf(v) < 0) out.push(v);
  });
  return out;
}

/**
 * base の中のパス p を、base から下の名前と、深さごとの区切りの位置に分ける。
 * パスは DB の書き方のまま（ソースのいちばん上は / 区切り、その下は \ 区切りのことがある）なので、どちらも区切りとして読む
 */
function splitBelow(p, base) {
  var s = String(p);
  var start = base ? String(base).length : 0;
  var names = [];
  var ends = []; // ends[i] = names[i] の終わりの位置（s.slice(0, ends[i]) が i+1 個下のフォルダのパス）
  var i = start;
  while (i < s.length) {
    while (i < s.length && (s[i] === '\\' || s[i] === '/')) i++;
    if (i >= s.length) break;
    var j = i;
    while (j < s.length && s[j] !== '\\' && s[j] !== '/') j++;
    names.push(s.slice(i, j));
    ends.push(j);
    i = j;
  }
  return { names: names, ends: ends };
}

// ソースごとのフォルダの一覧（folderList）。例を出すたびに読み直さないよう覚え、ライブラリが変わったら捨てる。
// 適用（plan）のときは必ず読み直す
var folderListCache = {};

function fileFolders(libraryId, fresh) {
  if (fresh || !folderListCache[libraryId]) folderListCache[libraryId] = app.source.folderList(libraryId) || [];
  return folderListCache[libraryId];
}

/**
 * 1 つの条件のフォルダの中で、ファイルのあるフォルダを base から下の名前に分けて返す（除外したフォルダの中は外す）。
 * folderList は「直下にファイルを持つフォルダ」の一覧なので、中にフォルダしか無いフォルダは出てこないが、
 * n 個下のフォルダは下のフォルダのパスの前の部分として得られる（ファイルの無い枝は、付ける相手が無いので要らない）
 */
function foldersBelow(f, fresh) {
  var excludes = (f.excludes || []).filter(function (x) { return isStr(x) && x !== ''; });
  var seen = {};
  var out = [];
  fileFolders(f.libraryId, fresh).forEach(function (e) {
    var p = e.storagePath;
    if (!isStr(p) || !within(p, f.storagePath) || normPath(p) === normPath(f.storagePath)) return;
    if (excludes.some(function (x) { return within(p, x); })) return;
    if (seen[normPath(p)]) return;
    seen[normPath(p)] = true;
    var sp = splitBelow(p, f.storagePath);
    out.push({ path: p, names: sp.names, ends: sp.ends });
  });
  return out;
}

/**
 * 条件とタグから、本体に頼む付け方の一覧 [{ query, tags }] を作る。
 * ふつうのタグは条件全体へ 1 回。特別なタグはフォルダごとに 1 つずつ:
 *   - {downN} だけのタグ: n 個下のフォルダごとに、その配下へ（除外したフォルダは NOT で外す）
 *   - {folder} を含むタグ: ファイルのあるフォルダごとに、その中だけ（dirx:）へ。選んだフォルダそのものも
 * フォルダはソースごとに 1 回だけ読む一覧から組み立てる（作品が数千あっても、フォルダを 1 つずつ開いてたどらない）
 */
function planJobs(folders, tags, cached) {
  var jobs = [];
  var list = (tags || []).filter(function (x) { return isStr(x) && x.trim() !== ''; });
  var literal = list.filter(function (x) { return !isTemplate(x); });
  var templ = list.filter(isTemplate);
  var query = buildQuery(folders);
  if (!query) return jobs;
  if (literal.length > 0) jobs.push({ query: query, tags: literal });
  if (templ.length === 0) return jobs;

  var folderT = templ.filter(usesFolder);
  var byLevel = {};
  var levels = [];
  templ.forEach(function (x) {
    if (usesFolder(x)) return;
    var d = maxDepthOf(x);
    if (!byLevel[d]) { byLevel[d] = []; levels.push(d); }
    byLevel[d].push(x);
  });
  levels.sort(function (a, b) { return a - b; });
  var freshRead = {};

  (folders || []).forEach(function (f) {
    var lib = f.libraryId;
    var baseName = lastName(f.storagePath);
    if (f.scope === 'direct') {
      var dt = expandAll(folderT, [], baseName, upsOf(f.storagePath, lib));
      if (dt.length > 0) jobs.push({ query: folderTerm(f), tags: dt });
      return;
    }
    // 適用のときは、ソースごとに最初の 1 回だけ読み直す（同じソースの条件が続いても何度も読まない）
    var fresh = !cached && !freshRead[lib];
    freshRead[lib] = true;
    var below = foldersBelow(f, fresh);
    var excludes = (f.excludes || []).filter(function (x) { return isStr(x) && x !== ''; });

    levels.forEach(function (m) {
      var done = {};
      below.forEach(function (b) {
        if (b.names.length < m) return;
        var path = b.path.slice(0, b.ends[m - 1]);
        if (done[normPath(path)]) return;
        done[normPath(path)] = true;
        var lt = expandAll(byLevel[m], b.names.slice(0, m), null);
        if (lt.length === 0) return;
        var inner = excludes.filter(function (e) { return within(e, path); });
        jobs.push({ query: folderTerm({ libraryId: lib, storagePath: path, scope: 'all', excludes: inner }), tags: lt });
      });
    });

    if (folderT.length > 0) {
      var bt = expandAll(folderT, [], baseName, upsOf(f.storagePath, lib));
      if (bt.length > 0) jobs.push({ query: folderTerm({ libraryId: lib, storagePath: f.storagePath, scope: 'direct', excludes: [] }), tags: bt });
      below.forEach(function (b) {
        var ft = expandAll(folderT, b.names, b.names[b.names.length - 1], upsOf(b.path, lib));
        if (ft.length > 0) jobs.push({ query: folderTerm({ libraryId: lib, storagePath: b.path, scope: 'direct', excludes: [] }), tags: ft });
      });
    }
  });
  return jobs;
}

/**
 * 例: 最初のフォルダの中で、いちばん深いファイルのあるフォルダ（同じ深さなら一覧の先のもの）を選び、
 * そこのファイルに付く特別なタグを出す。特別なタグが無ければ null
 */
function previewOf(folders, tags) {
  var templ = (tags || []).filter(function (x) { return isStr(x) && isTemplate(x); });
  var f = (folders || [])[0];
  if (templ.length === 0 || !f) return null;
  var names = [];
  var path = f.storagePath;
  if (f.scope !== 'direct') {
    foldersBelow(f, false).forEach(function (b) {
      if (b.names.length > names.length) { names = b.names; path = b.path; }
    });
  }
  var folderName = names.length ? names[names.length - 1] : lastName(f.storagePath);
  return { path: names, tags: expandAll(templ, names, folderName, upsOf(path, f.libraryId)) };
}

/**
 * 確かめのモーダルに出す木。適用と同じ決まり（planJobs）で、フォルダごとに「直に置いたファイルに付くタグ」を出す。
 * 戻り値 { common, roots }:
 *   - common: ふつうのタグ（全部に同じものが付くので、行ごとには出さない）
 *   - roots[i]: folders[i] の木。節は { name, path, hasFiles, excluded, tags, children }
 *     （name は根では空: ページがソースの名前つきで出す。hasFiles はファイルを直に持つか。tags はフォルダ名から作ったタグだけ）
 * フォルダは planJobs と同じく、ソースごとに 1 回読む一覧から組み立てる（ファイルのあるフォルダと、そこへ至る途中のフォルダ）
 */
function treeOf(folders, tags) {
  var list = (tags || []).filter(function (x) { return isStr(x) && x.trim() !== ''; });
  var common = list.filter(function (x) { return !isTemplate(x); });
  var templ = list.filter(isTemplate);
  var folderT = templ.filter(usesFolder);
  var levelT = templ.filter(function (x) { return !usesFolder(x); });

  /** 深さ d（names の長さ）のフォルダに直に置いたファイルに付く、フォルダ名のタグ */
  var tagsAt = function (f, names, path) {
    var out = [];
    levelT.forEach(function (x) {
      if (maxDepthOf(x) > names.length) return;
      var v = expandTag(x, names, null, []);
      if (v !== null && out.indexOf(v) < 0) out.push(v);
    });
    var folderName = names.length ? names[names.length - 1] : lastName(f.storagePath);
    expandAll(folderT, names, folderName, upsOf(path, f.libraryId)).forEach(function (v) {
      if (out.indexOf(v) < 0) out.push(v);
    });
    return out;
  };

  var node = function (name, path) {
    return { name: name, path: path, hasFiles: false, excluded: false, tags: [], children: [] };
  };

  var roots = (folders || []).map(function (f) {
    var lib = f.libraryId;
    var base = normPath(f.storagePath);
    var hasFile = function (p) {
      var k = normPath(p);
      return fileFolders(lib, false).some(function (e) { return normPath(e.storagePath) === k; });
    };
    var root = node('', f.storagePath);
    root.hasFiles = hasFile(f.storagePath);
    if (root.hasFiles) root.tags = tagsAt(f, [], f.storagePath);
    if (f.scope === 'direct') return root;

    var byPath = {};
    byPath[base] = root;
    /** パスの途中のフォルダも作りながら、names の深さの節を返す */
    var ensure = function (path, names, ends) {
      var parent = root;
      for (var i = 0; i < names.length; i++) {
        var p = path.slice(0, ends[i]);
        var k = normPath(p);
        if (!byPath[k]) {
          byPath[k] = node(names[i], p);
          parent.children.push(byPath[k]);
        }
        parent = byPath[k];
      }
      return parent;
    };
    foldersBelow(f, false).forEach(function (b) {
      var n = ensure(b.path, b.names, b.ends);
      n.hasFiles = true;
      n.tags = tagsAt(f, b.names, b.path);
    });
    (f.excludes || []).forEach(function (e) {
      if (!isStr(e) || !within(e, f.storagePath)) return;
      var sp = splitBelow(e, f.storagePath);
      var n = ensure(e, sp.names, sp.ends);
      n.excluded = true;
      n.hasFiles = false;
      n.tags = [];
      n.children = [];
    });
    return root;
  });
  return { common: common, roots: roots };
}

function isStr(x) { return typeof x === 'string'; }

function validFolder(f) {
  return f && isStr(f.libraryId) && f.libraryId !== '' && isStr(f.storagePath) &&
    (f.scope === 'all' || f.scope === 'direct') && Array.isArray(f.excludes) && f.excludes.every(isStr);
}

function validRule(r) {
  return r && isStr(r.id) && r.id !== '' && isStr(r.name) && r.name.trim() !== '' &&
    Array.isArray(r.folders) && r.folders.every(validFolder) &&
    Array.isArray(r.tags) && r.tags.every(isStr);
}

/** 保存した条件。読めない値・知らない版は空の一覧にする（前の版の形を無理に読まない） */
function loadRules() {
  var raw = app.storage.get(RULES_KEY);
  if (!raw) return [];
  try {
    var v = JSON.parse(raw);
    if (!v || v.version !== RULES_VERSION || !Array.isArray(v.rules)) return [];
    return v.rules.filter(validRule);
  } catch (e) {
    return [];
  }
}

function saveRules(rules) {
  var clean = (Array.isArray(rules) ? rules : []).filter(validRule);
  app.storage.set(RULES_KEY, JSON.stringify({ version: RULES_VERSION, rules: clean }));
  return clean;
}

// ファイルを足した・移したら、覚えたフォルダの一覧を捨てる（次の例で読み直す）
app.hooks.register('library-changed', function () {
  folderListCache = {};
  sourceRoots = null;
});

app.hooks.register('app-started', function () {
  app.ui.registerNavItem({
    id: 'folder-tagger',
    icon: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" stroke="currentColor" stroke-width="1.5" fill="none"/>' +
      '<path d="M13 12h4.5l-1.5-1.5M9 15l2-2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"/>',
    tooltip: app.i18n.t('folderTagger.nav.tooltip'),
    page: 'main',
  });
});

// ソースの一覧（フォルダを選ぶツリーのいちばん上）
app.ext.provide('folderTagger.sources', function () {
  return app.source.list()
    .filter(function (s) { return s.full_path; })
    .map(function (s) { return { libraryId: s.library_id, name: s.name, relativeRoot: s.relative_root || '' }; });
});

// フォルダの直下のフォルダ。storagePath が空ならソースの直下
app.ext.provide('folderTagger.children', function (params) {
  var p = params || {};
  return app.source.childFolders({ libraryId: p.libraryId, storagePath: p.storagePath || '' })
    .map(function (c) { return { name: c.name, storagePath: c.storagePath, hasChildren: c.hasChildren !== false }; });
});

// 条件に合う件数。不在のファイルも数える（付けるときと同じ条件にする）
app.ext.provide('folderTagger.count', function (params) {
  var query = buildQuery(params && params.folders);
  if (!query) return { total: 0 };
  return { total: app.media.query({ query: query, limit: 1, includeAbsent: true }).total };
});

// 付け方の一覧を作る（plan）→ ページが少しずつ runJobs に渡す。
// 特別なタグはフォルダの数だけ付け方があり、1 回の呼び出しで全部を待つと画面の待ち時間（120 秒）を超えるため、
// ページが区切って頼み、進み具合を出し、途中で止められるようにする
app.ext.provide('folderTagger.plan', function (params) {
  var p = params || {};
  return { jobs: planJobs(p.folders, p.tags) };
});

// 付け方をいくつか順に実行する（本体の一括処理。T263）。タグ名が正しくない付け方（フォルダの名前で 64 文字を超えるなど）は
// 飛ばして数え、ほかは続ける
app.ext.provide('folderTagger.runJobs', function (params) {
  var jobs = (params && params.jobs) || [];
  var out = { done: 0, failed: 0, cancelled: false, skipped: 0, error: null };
  for (var i = 0; i < jobs.length; i++) {
    var j = jobs[i];
    if (!j || !isStr(j.query) || !Array.isArray(j.tags) || j.tags.length === 0) continue;
    var r;
    try {
      r = app.tags.assignBulk({ tags: j.tags, query: j.query, includeAbsent: true });
    } catch (e) {
      var msg = String((e && e.message) || e);
      if (msg.indexOf('tag_name:') < 0) throw e;
      out.skipped += 1;
      if (!out.error) out.error = msg;
      continue;
    }
    out.done += Number(r.done) || 0;
    out.failed += Number(r.failed) || 0;
    if (r.error && !out.error) out.error = r.error;
    if (r.cancelled) { out.cancelled = true; break; }
  }
  return out;
});

// 確かめのモーダルの木（適用の前。フォルダごとに付くタグ）
app.ext.provide('folderTagger.tree', function (params) {
  var p = params || {};
  return treeOf(p.folders, p.tags);
});

// 特別なタグの例（中のフォルダを 1 つたどって、そこのファイルに付くタグ）
app.ext.provide('folderTagger.preview', function (params) {
  var p = params || {};
  return previewOf(p.folders, p.tags);
});

// タグの候補（名前の部分一致）。親子のパスで返す: 子のタグを名前だけで付けると、本体は最上位に同じ名前のタグを作るため
app.ext.provide('folderTagger.tagNames', function (params) {
  var q = (params && params.query) || '';
  return app.tags.list({ query: q, limit: 30 }).map(function (t) { return t.path || t.name; });
});

app.ext.provide('folderTagger.loadRules', function () {
  return loadRules();
});

app.ext.provide('folderTagger.saveRules', function (params) {
  return saveRules(params && params.rules);
});
