// folder-tagger のページタブ（sandbox iframe の中で動く。T352）。
// 外とのやり取りは wcPage だけ: 一覧・件数・タグ付け・保存は wcPage.call でこの Extension の provides（plugins/main.js）に頼む。
// inline の onclick は CSP で動かないので、イベントは addEventListener（委譲）で付ける。

// <selection>
// ツリーのチェックで選ぶ決まり。DOM に触れない（scripts/folder-tagger-selection.test.mjs がこの部分だけを読んで確かめる）。
// 条件のフォルダは [{ libraryId, storagePath, scope: 'all' | 'direct', excludes: [storagePath] }]。
//   - チェックを付ける（include）: そのフォルダを「配下まで全部」で選ぶ。選んだフォルダの中で除外していたなら除外を外し、
//     さらに上で除外されていれば別のフォルダとして足す（除外は、そのフォルダのまとまりの中だけで効く: buildQuery）。
//     中に選んであったフォルダはまとめて 1 つにする
//   - チェックを外す（exclude）: 選んだフォルダそのものなら選ぶのをやめ、その中のフォルダなら除外に足す
// パスは大文字と小文字・区切りの / と \ の違いを同じとみなす（本体の folder: も大文字と小文字を区別しない）
var FtSelection = (function () {
  function norm(p) {
    return String(p || '').replace(/\//g, '\\').toLowerCase();
  }
  /** path が base と同じか、その中。base が空（ソースのいちばん上）なら、そのソースの中は全部 */
  function within(path, base) {
    var a = norm(path);
    var b = norm(base);
    return b === '' || a === b || a.indexOf(b + '\\') === 0;
  }
  function same(a, b) {
    return norm(a) === norm(b);
  }
  function copy(folders) {
    return folders.map(function (f) {
      return { libraryId: f.libraryId, storagePath: f.storagePath, scope: f.scope, excludes: f.excludes.slice() };
    });
  }
  function excludedIn(f, path) {
    return f.excludes.some(function (e) { return within(path, e); });
  }

  /** ツリーの 1 つのフォルダの見え方: 'all'（チェック）・'direct'（直下だけで選んだフォルダそのもの）・'none' */
  function state(folders, libraryId, path) {
    var direct = false;
    for (var i = 0; i < folders.length; i++) {
      var f = folders[i];
      if (f.libraryId !== libraryId) continue;
      if (f.scope === 'all' && within(path, f.storagePath) && !excludedIn(f, path)) return 'all';
      if (f.scope === 'direct' && same(path, f.storagePath)) direct = true;
    }
    return direct ? 'direct' : 'none';
  }

  function include(folders, libraryId, path) {
    var out = copy(folders);
    var covered = false;
    out.forEach(function (f) {
      if (f.libraryId !== libraryId || f.scope !== 'all' || !within(path, f.storagePath) || same(path, f.storagePath)) return;
      // 選んだフォルダの中: そのフォルダ自身とその中の除外を外す
      f.excludes = f.excludes.filter(function (e) { return !within(e, path); });
      if (!excludedIn(f, path)) covered = true;
    });
    if (covered) return out;
    // 中に選んであったフォルダ（同じフォルダの「直下だけ」も）はまとめる
    out = out.filter(function (f) { return !(f.libraryId === libraryId && within(f.storagePath, path)); });
    out.push({ libraryId: libraryId, storagePath: path, scope: 'all', excludes: [] });
    return out;
  }

  function exclude(folders, libraryId, path) {
    // そのフォルダと、その中に選んであったフォルダは選ぶのをやめる
    var out = copy(folders).filter(function (f) { return !(f.libraryId === libraryId && within(f.storagePath, path)); });
    out.forEach(function (f) {
      if (f.libraryId !== libraryId || f.scope !== 'all' || !within(path, f.storagePath) || excludedIn(f, path)) return;
      // 中の除外は、このフォルダの除外に含まれるので外す
      f.excludes = f.excludes.filter(function (e) { return !within(e, path); });
      f.excludes.push(path);
    });
    return out;
  }

  /**
   * index のフォルダの除外 path をやめる。そのフォルダに入り直したもの（別に選んでいたフォルダ）は要らないのでまとめる
   */
  function unexclude(folders, index, path) {
    var out = copy(folders);
    var f = out[index];
    if (!f) return out;
    f.excludes = f.excludes.filter(function (e) { return !same(e, path); });
    return out.filter(function (g, j) {
      if (j === index || g.libraryId !== f.libraryId) return true;
      var nowCovered = f.scope === 'all' && within(g.storagePath, path) && !excludedIn(f, g.storagePath);
      return !nowCovered;
    });
  }

  return { state: state, include: include, exclude: exclude, unexclude: unexclude, within: within };
})();
// </selection>

(function () {
  var t = wcPage.t;
  var esc = wcPage.escapeHtml;
  var COUNT_DELAY_MS = 300;

  var state = {
    sources: [], // [{ libraryId, name, relativeRoot }]
    rules: [], // 保存した条件
    checked: {}, // ルールの id → true（チェックしたものを適用）
    edit: newRule(), // 編集中の条件（保存していなくても適用できる）
    children: {}, // "<libraryId>|<storagePath>" → [{ name, storagePath }]（読み込み済みのフォルダ）
    loading: {}, // 読み込み中のフォルダ → Promise（同じものを重ねて呼ばない）
    childrenGen: 0, // ライブラリが変わるたびに増やす（前の読み込みの結果を捨てる）
    expanded: {}, // ツリーで開いているフォルダ
    count: null,
    countSeq: 0,
    busy: false,
    pending: null, // 確認の待ち: function
    editingTag: -1, // 書き直しているタグの位置（-1 = なし）
    stopRequested: false, // 適用の途中で「止める」を押した（次の区切りで止める）
  };

  var $ = function (id) { return document.getElementById(id); };

  function newRule() {
    return { id: '', name: '', folders: [], tags: [] };
  }

  function uid() {
    return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function key(libraryId, storagePath) {
    return libraryId + '|' + (storagePath || '');
  }

  function sourceOf(libraryId) {
    for (var i = 0; i < state.sources.length; i++) if (state.sources[i].libraryId === libraryId) return state.sources[i];
    return null;
  }

  /** 画面に出すフォルダの名前: ソースの名前 + ソースの中のパス（storagePath は relative_root から始まる） */
  function folderLabel(f) {
    var src = sourceOf(f.libraryId);
    var name = src ? src.name : f.libraryId;
    var isRoot = !f.storagePath || (src && src.relativeRoot && f.storagePath.toLowerCase() === src.relativeRoot.toLowerCase());
    if (isRoot) return name + ' ' + t('folderTagger.edit.sourceRoot');
    var inner = f.storagePath;
    var root = src && src.relativeRoot ? src.relativeRoot + '\\' : '';
    if (root && inner.toLowerCase().indexOf(root.toLowerCase()) === 0) inner = inner.slice(root.length);
    return name + '\\' + inner;
  }

  /** 除外したフォルダの名前は、選んだフォルダからの続きだけを出す（`tmp\old` など） */
  function excludeLabel(f, e) {
    var base = f.storagePath || '';
    var rest = base && e.toLowerCase().indexOf(base.toLowerCase()) === 0 ? e.slice(base.length) : e;
    if (!base) {
      var src = sourceOf(f.libraryId);
      var root = src && src.relativeRoot ? src.relativeRoot : '';
      if (root && rest.toLowerCase().indexOf(root.toLowerCase()) === 0) rest = rest.slice(root.length);
    }
    return rest.replace(/^[\\/]+/, '');
  }

  // ── フォルダ名の特別なタグ（本体の台本 plugins/main.js と同じ書き方: {down1}〜{down9}・{folder}・{up1}〜{up9}） ──
  var TOKEN_RE = /\{(folder|down[1-9]|up[1-9])\}/g;
  var TOKEN_DEPTHS = [1, 2, 3, 4, 5];
  var TOKEN_UPS = [1, 2, 3];

  function isTemplate(name) {
    return /\{(folder|down[1-9]|up[1-9])\}/.test(String(name));
  }

  function tokenLabel(k) {
    if (k === 'folder') return t('folderTagger.token.folderShort');
    if (k.indexOf('up') === 0) return t('folderTagger.token.upShort', { n: k.slice(2) });
    return t('folderTagger.token.depthShort', { n: k.slice(4) });
  }

  /** タグを画面に出す HTML。特別な部分は色を変えた小さな札にする */
  function tagHtml(name) {
    return esc(name).replace(TOKEN_RE, function (_, k) { return '<span class="ft-token">' + esc(tokenLabel(k)) + '</span>'; });
  }

  /** 確認・結果の文に出すタグ（特別な部分は ‹ › で囲む） */
  function tagText(name) {
    return String(name).replace(TOKEN_RE, function (_, k) { return '‹' + tokenLabel(k) + '›'; });
  }

  function errorText(e) {
    var msg = String((e && e.message) || e);
    // 画面の待ち時間（本体の provides の上限 120 秒）を超えても、本体の一括処理は止まらずに続く。
    // 押し直すと二重に走るので、続いていることを伝える
    if (msg.indexOf('タイムアウト') >= 0) return t('folderTagger.error.timeout');
    return msg.indexOf('tag_name:') >= 0 ? t('folderTagger.error.tagName') : t('folderTagger.error', { error: msg });
  }

  function setStatus(text, isError) {
    var el = $('ft-status');
    el.textContent = text || '';
    el.classList.toggle('ft-status--error', !!isError);
  }

  function loadChildren(libraryId, storagePath) {
    var k = key(libraryId, storagePath);
    if (state.children[k]) return Promise.resolve(state.children[k]);
    if (state.loading[k]) return state.loading[k];
    var gen = state.childrenGen;
    var p = wcPage.call('folderTagger.children', { libraryId: libraryId, storagePath: storagePath || '' }).then(function (list) {
      // 読んでいる間にライブラリが変わったら、古い一覧は使わない（読み直しが別に走っている）
      if (gen !== state.childrenGen) return loadChildren(libraryId, storagePath);
      delete state.loading[k];
      state.children[k] = list || [];
      return state.children[k];
    }, function (e) {
      if (gen === state.childrenGen) delete state.loading[k];
      throw e;
    });
    state.loading[k] = p;
    return p;
  }

  // ── 保存した条件 ────────────────────────────────────

  function renderRules() {
    var ul = $('ft-rules');
    if (state.rules.length === 0) {
      ul.innerHTML = '<li class="ft-empty">' + esc(t('folderTagger.rules.empty')) + '</li>';
    } else {
      var dis = state.busy ? ' disabled' : '';
      ul.innerHTML = state.rules.map(function (r) {
        return '<li class="ft-rule' + (r.id === state.edit.id ? ' ft-rule--active' : '') + '" data-action="open-rule" data-id="' + esc(r.id) + '">' +
          '<input type="checkbox" data-action="check-rule" data-id="' + esc(r.id) + '"' + (state.checked[r.id] ? ' checked' : '') + ' />' +
          '<span class="ft-rule__name" title="' + esc(r.name) + '">' + esc(r.name) + '</span>' +
          '<button type="button" class="ft-btn ft-btn--small" data-action="apply-rule" data-id="' + esc(r.id) + '"' + dis + '>' + esc(t('folderTagger.rules.apply')) + '</button>' +
          '<button type="button" class="ft-btn ft-btn--small ft-btn--danger" data-action="delete-rule" data-id="' + esc(r.id) + '"' + dis + '>' + esc(t('folderTagger.rules.delete')) + '</button>' +
          '</li>';
      }).join('');
    }
    var anyChecked = state.rules.some(function (r) { return state.checked[r.id]; });
    $('ft-apply-checked').disabled = !anyChecked || state.busy;
  }

  function saveRules(rules) {
    return wcPage.call('folderTagger.saveRules', { rules: rules }).then(function (saved) {
      state.rules = saved || [];
      renderRules();
    });
  }

  function openRule(id) {
    var r = state.rules.filter(function (x) { return x.id === id; })[0];
    if (!r) return;
    state.edit = JSON.parse(JSON.stringify(r));
    state.editingTag = -1;
    renderAll();
  }

  // ── 編集中の条件 ────────────────────────────────────

  function renderFolders() {
    var ul = $('ft-folders');
    if (state.edit.folders.length === 0) {
      ul.innerHTML = '<li class="ft-empty">' + esc(t('folderTagger.edit.noFolders')) + '</li>';
      return;
    }
    ul.innerHTML = state.edit.folders.map(function (f, i) {
      // 除外はツリーでチェックを外したものだけを並べる（サブフォルダが多くても長くならない）。× で除外をやめる
      var excludes = '';
      if (f.scope === 'all' && f.excludes.length > 0) {
        excludes = '<span>' + esc(t('folderTagger.edit.excludes')) + ':</span>' + f.excludes.map(function (e) {
          return '<span class="ft-exclude">' + esc(excludeLabel(f, e)) +
            '<button type="button" data-action="unexclude" data-index="' + i + '" data-path="' + esc(e) + '" aria-label="' +
            esc(t('folderTagger.edit.unexclude')) + '" title="' + esc(t('folderTagger.edit.unexclude')) + '">×</button></span>';
        }).join('');
      }
      return '<li class="ft-folder">' +
        '<div class="ft-folder__head">' +
        '<span class="ft-folder__path">' + esc(folderLabel(f)) + '</span>' +
        // ふだんは配下まで全部（ツリーのチェックで中を外す）。直下に置いたものだけにしたいときだけ付ける小さなチェック。
        // 付けると、あとから中にフォルダが増えても入らない（保存した条件を適用し直すときに効く）
        '<label class="ft-direct" title="' + esc(t('folderTagger.edit.scopeDirectHint')) + '">' +
        '<input type="checkbox" data-action="scope-direct" data-index="' + i + '"' + (f.scope === 'direct' ? ' checked' : '') + ' />' +
        esc(t('folderTagger.edit.scopeDirect')) + '</label>' +
        '<button type="button" class="ft-btn ft-btn--small" data-action="remove-folder" data-index="' + i + '">' + esc(t('folderTagger.edit.remove')) + '</button>' +
        '</div>' +
        (excludes ? '<div class="ft-folder__excludes">' + excludes + '</div>' : '') +
        '</li>';
    }).join('');
  }

  function renderTags() {
    $('ft-tags').innerHTML = state.edit.tags.map(function (name, i) {
      // 書き直している間は、そのタグを入力欄にする
      if (i === state.editingTag) {
        return '<input type="text" class="ft-tag-edit" id="ft-tag-edit" list="ft-tag-list" autocomplete="off" value="' + esc(name) + '" />';
      }
      return '<span class="ft-tag' + (isTemplate(name) ? ' ft-tag--special' : '') + '"><span class="ft-tag__name" data-action="edit-tag" data-index="' + i + '" title="' +
        esc(t('folderTagger.edit.tagEditHint')) + '">' + tagHtml(name) + '</span>' +
        '<button type="button" data-action="remove-tag" data-index="' + i + '" aria-label="' +
        esc(t('folderTagger.edit.remove')) + '">×</button></span>';
    }).join('');
    var editor = $('ft-tag-edit');
    if (editor) {
      editor.focus();
      editor.select();
      editor.addEventListener('keydown', function (ev) {
        if (ev.isComposing) return;
        if (ev.key === 'Enter') { ev.preventDefault(); finishTagEdit(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finishTagEdit(false); }
      });
      editor.addEventListener('blur', function () { finishTagEdit(true); });
    }
    schedulePreview();
  }

  // ── 特別なタグの例 ──────────────────────────────────
  var previewTimer = null;
  var previewSeq = 0;
  /** 例は、条件かタグが変わるたびに少し待ってから取り直す（中のフォルダを 1 本たどるだけ） */
  function schedulePreview() {
    var el = $('ft-preview');
    clearTimeout(previewTimer);
    var tags = state.edit.tags.filter(isTemplate);
    if (tags.length === 0 || state.edit.folders.length === 0) {
      el.hidden = true;
      return;
    }
    var seq = ++previewSeq;
    previewTimer = setTimeout(function () {
      wcPage.call('folderTagger.preview', { folders: state.edit.folders, tags: tags }).then(function (p) {
        if (seq !== previewSeq) return;
        if (!p) { el.hidden = true; return; }
        var where = p.path.length ? p.path.join('\\') : folderLabel(state.edit.folders[0]);
        el.textContent = p.tags.length
          ? t('folderTagger.preview.value', { path: where, tags: tagList(p.tags) })
          : t('folderTagger.preview.none', { path: where });
        el.hidden = false;
      }, function () { if (seq === previewSeq) el.hidden = true; });
    }, COUNT_DELAY_MS);
  }

  /**
   * 特別なタグを入力欄の打っている位置に差し込む（`作者/` と打ってから選ぶと `作者/{down1}`）。
   * すぐタグにはしない: 「1 つ上」を選び、`/` を打ち、「直上」を選ぶ、のように続けて組み立てられるように。
   * Enter か欄の外を押すとタグになる
   */
  function insertToken(token) {
    var input = $('ft-tag-input');
    var at = document.activeElement === input && input.selectionStart !== null ? input.selectionStart : input.value.length;
    var end = document.activeElement === input && input.selectionEnd !== null ? input.selectionEnd : at;
    input.value = input.value.slice(0, at) + token + input.value.slice(end);
    input.focus();
    input.setSelectionRange(at + token.length, at + token.length);
    renderCount();
  }

  function renderTokenMenu() {
    // 上へ（直上・n つ上）と、下へ（選んだフォルダから n つ下）を並べる
    var items = [{ token: '{folder}', label: t('folderTagger.token.folder') }].concat(TOKEN_UPS.map(function (n) {
      return { token: '{up' + n + '}', label: t('folderTagger.token.up', { n: n }) };
    })).concat(TOKEN_DEPTHS.map(function (n) {
      return { token: '{down' + n + '}', label: t('folderTagger.token.depth', { n: n }) };
    }));
    $('ft-token-menu').innerHTML = items.map(function (x) {
      return '<button type="button" role="menuitem" class="ft-menu__item" data-action="insert-token" data-token="' + esc(x.token) + '">' +
        '<span class="ft-token">' + esc(tokenLabel(x.token.slice(1, -1))) + '</span>' + esc(x.label) + '</button>' +
        // 上へ数える札と下へ数える札の間に区切りを入れる
        (x.token === '{up' + TOKEN_UPS[TOKEN_UPS.length - 1] + '}' ? '<hr class="ft-menu__sep" />' : '');
    }).join('');
  }

  function setMenu(open) {
    $('ft-token-menu').hidden = !open;
    $('ft-token-btn').setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  /** タグを押して書き直し始める */
  function startTagEdit(i) {
    commitTagInput();
    state.editingTag = i;
    renderTags();
  }

  /**
   * 書き直しを終える。save なら書いた名前にする（空なら外す・ほかのタグと同じ名前なら 1 つにまとめる）。
   * Enter で終えたあとに要素が消えて blur が続けて届くことがあるので、2 回目は何もしない
   */
  function finishTagEdit(save) {
    var i = state.editingTag;
    if (i < 0) return;
    var editor = $('ft-tag-edit');
    var value = editor ? editor.value.trim() : '';
    state.editingTag = -1;
    if (save) {
      var dup = state.edit.tags.some(function (x, j) { return j !== i && x === value; });
      if (!value || dup) state.edit.tags.splice(i, 1);
      else state.edit.tags[i] = value;
    }
    renderTags();
    renderCount();
  }

  function renderCount() {
    var el = $('ft-count');
    var box = el.parentNode;
    if (state.edit.folders.length === 0) {
      el.textContent = t('folderTagger.count.none');
    } else if (state.count === null) {
      el.textContent = t('folderTagger.count.counting');
    } else {
      el.textContent = state.count === 0 ? t('folderTagger.count.none') : t('folderTagger.count.value', { count: state.count.toLocaleString() });
    }
    box.classList.toggle('ft-count--stale', state.count === null);
    // タグは欄に打っただけ（Enter 前）でも押せるようにする（押したときにタグとして入れる）
    var hasTag = state.edit.tags.length > 0 || $('ft-tag-input').value.trim() !== '';
    $('ft-apply').disabled = state.busy || !state.count || !hasTag;
  }

  /** 条件が変わったら少し待ってから数え直す（打つたび・チェックのたびに数えない）。古い答えは捨てる */
  var countTimer = null;
  function recount() {
    schedulePreview();
    state.count = null;
    renderCount();
    clearTimeout(countTimer);
    if (state.edit.folders.length === 0) return;
    var seq = ++state.countSeq;
    countTimer = setTimeout(function () {
      wcPage.call('folderTagger.count', { folders: state.edit.folders }).then(function (r) {
        if (seq !== state.countSeq) return;
        state.count = r.total;
        renderCount();
      }, function (e) {
        if (seq !== state.countSeq) return;
        setStatus(errorText(e), true);
      });
    }, COUNT_DELAY_MS);
  }

  /** 条件のフォルダを入れ替えて、フォルダの欄・ツリー・件数を描き直す */
  function setFolders(folders) {
    state.edit.folders = folders;
    renderFolders();
    renderTree();
    recount();
  }

  /** ツリーのチェックを押した: 入っていないなら選び、入っている（直下だけも）なら外す */
  function toggleFolder(libraryId, storagePath) {
    var sel = FtSelection.state(state.edit.folders, libraryId, storagePath);
    setFolders(sel === 'none'
      ? FtSelection.include(state.edit.folders, libraryId, storagePath)
      : FtSelection.exclude(state.edit.folders, libraryId, storagePath));
  }

  function addTag(raw) {
    var name = String(raw || '').trim();
    if (!name || state.edit.tags.indexOf(name) >= 0) return;
    state.edit.tags.push(name);
    renderTags();
    renderCount();
  }

  // ── フォルダのツリー ────────────────────────────────

  function nodeHtml(libraryId, storagePath, name, isSource, hasChildren) {
    var k = key(libraryId, storagePath);
    var open = !!state.expanded[k];
    var kids = state.children[k];
    // チェックの見え方: 配下まで全部で入っている = チェック・直下だけで選んだフォルダ = 中間（indeterminate）
    var sel = FtSelection.state(state.edit.folders, libraryId, storagePath);
    // 中にフォルダが無いもの（本体が開く前に教える）は開閉の印を出さず、押しても開かない
    var leaf = hasChildren === false || (kids && kids.length === 0);
    var toggle = leaf ? '' : (open ? '▾' : '▸');
    var inner = '';
    if (open && !leaf) {
      if (!kids) {
        inner = '<ul><li class="ft-empty">' + esc(t('folderTagger.tree.loading')) + '</li></ul>';
        loadChildren(libraryId, storagePath).then(renderTree, function (e) { setStatus(errorText(e), true); });
      }
      else inner = '<ul>' + kids.map(function (c) { return nodeHtml(libraryId, c.storagePath, c.name, false, c.hasChildren); }).join('') + '</ul>';
    }
    return '<li>' +
      '<div class="ft-node">' +
      '<button type="button" class="ft-node__toggle" data-action="toggle" data-lib="' + esc(libraryId) + '" data-path="' + esc(storagePath) + '">' + toggle + '</button>' +
      '<input type="checkbox" class="ft-node__check" data-action="check-folder" data-lib="' + esc(libraryId) + '" data-path="' + esc(storagePath) + '"' +
      (sel === 'all' ? ' checked' : '') + (sel === 'direct' ? ' data-direct="1" title="' + esc(t('folderTagger.tree.directHint')) + '"' : '') + ' />' +
      '<span class="ft-node__name' + (isSource ? ' ft-node__source' : '') + (leaf ? ' ft-node__name--leaf' : '') + '"' + (leaf ? '' : ' data-action="toggle"') + ' data-lib="' + esc(libraryId) + '" data-path="' + esc(storagePath) + '">' + esc(name) + '</span>' +
      '</div>' + inner + '</li>';
  }

  function renderTree() {
    var ul = $('ft-tree');
    if (state.sources.length === 0) {
      ul.innerHTML = '<li class="ft-empty">' + esc(t('folderTagger.tree.noSources')) + '</li>';
      return;
    }
    ul.innerHTML = state.sources.map(function (s) { return nodeHtml(s.libraryId, s.relativeRoot ? s.relativeRoot : '', s.name, true); }).join('');
    // 「直下だけ」で選んだフォルダは中間の見た目（HTML の属性では付けられない）
    ul.querySelectorAll('[data-direct="1"]').forEach(function (el) { el.indeterminate = true; });
  }

  function toggleNode(libraryId, storagePath) {
    var k = key(libraryId, storagePath);
    state.expanded[k] = !state.expanded[k];
    renderTree();
  }

  function renderAll() {
    $('ft-name').value = state.edit.name;
    renderRules();
    renderFolders();
    renderTags();
    renderTree();
    recount();
  }

  // ── 確認と適用 ──────────────────────────────────────

  function ask(text, onOk) {
    state.pending = onOk;
    $('ft-confirm-text').textContent = text;
    $('ft-confirm').hidden = false;
  }

  function closeConfirm() {
    state.pending = null;
    $('ft-confirm').hidden = true;
  }

  // ── 適用の前の確かめ（フォルダの木と、付くタグ） ──────────

  var modal = { tree: null, folders: [], hasTemplate: false, open: {}, onOk: null };

  /** 節を開いているか。最初は 2 段目まで開く（根と、その 1 つ下）。フォルダが数千あってもモーダルが長くなりすぎないように */
  function modalIsOpen(key, depth) {
    return Object.prototype.hasOwnProperty.call(modal.open, key) ? modal.open[key] : depth <= 1;
  }

  function modalNodeHtml(n, label, depth, key) {
    var hasKids = n.children.length > 0;
    var open = hasKids && modalIsOpen(key, depth);
    var tags;
    if (n.excluded) tags = '<span class="ft-modal__note">' + esc(t('folderTagger.modal.excluded')) + '</span>';
    else if (!n.hasFiles) tags = '';
    else if (n.tags.length > 0) tags = n.tags.map(function (x) { return '<span class="ft-chip">' + esc(x) + '</span>'; }).join('');
    else tags = modal.hasTemplate ? '<span class="ft-modal__note">' + esc(t('folderTagger.modal.noFolderTags')) + '</span>' : '';
    var kids = open ? '<ul>' + n.children.map(function (c, i) { return modalNodeHtml(c, c.name, depth + 1, key + '/' + i); }).join('') + '</ul>' : '';
    return '<li>' +
      '<div class="ft-modal__row' + (n.excluded ? ' ft-modal__row--excluded' : '') + (!n.hasFiles && !n.excluded ? ' ft-modal__row--empty' : '') + '">' +
      (hasKids
        ? '<button type="button" class="ft-node__toggle" data-action="modal-toggle" data-key="' + esc(key) + '" data-depth="' + depth + '">' + (open ? '▾' : '▸') + '</button>'
        : '<span class="ft-node__toggle"></span>') +
      '<span class="ft-modal__name">' + esc(label) + '</span>' +
      '<span class="ft-modal__tags">' + tags + '</span>' +
      '</div>' + kids + '</li>';
  }

  function renderModalTree() {
    $('ft-modal-tree').innerHTML = modal.tree.roots.map(function (r, i) {
      return modalNodeHtml(r, folderLabel(modal.folders[i]), 0, String(i));
    }).join('');
  }

  /**
   * 木を本体の台本に作らせてモーダルを出す。「付ける」で onOk。
   * 適用と同じ決まりで作るので、見せたものと付くものはずれない
   */
  function openTreeModal(rule, count, onOk) {
    return wcPage.call('folderTagger.tree', { folders: rule.folders, tags: rule.tags }).then(function (tree) {
      modal.tree = tree;
      modal.folders = rule.folders;
      modal.hasTemplate = rule.tags.some(isTemplate);
      modal.open = {};
      modal.onOk = onOk;
      $('ft-modal-count').textContent = t('folderTagger.modal.count', { count: Number(count).toLocaleString() });
      var common = $('ft-modal-common');
      common.hidden = tree.common.length === 0;
      common.textContent = tree.common.length ? t('folderTagger.modal.common', { tags: tagList(tree.common) }) : '';
      renderModalTree();
      $('ft-modal').hidden = false;
      $('ft-modal-ok').focus();
    });
  }

  function closeTreeModal() {
    $('ft-modal').hidden = true;
    modal.onOk = null;
    modal.tree = null;
  }

  function setBusy(b) {
    state.busy = b;
    // 始めるときに前の「止める」を忘れ、終わったら止めるボタンを隠す
    if (b) state.stopRequested = false;
    else $('ft-stop').hidden = true;
    renderCount();
    renderRules();
    $('ft-save').disabled = b;
  }

  function tagList(tags) {
    return tags.map(function (x) { return '「' + tagText(x) + '」'; }).join('');
  }

  // 1 回に頼む付け方の数（特別なタグはフォルダごとに 1 つ。数千あると 1 回では画面の待ち時間 120 秒を超えるので区切る）
  var JOB_BATCH = 20;

  /**
   * 1 つの条件を適用する。付け方の一覧を本体の台本に作らせ、区切って頼む。
   * 戻り値は { done, failed, cancelled, skipped, error }（done は付けた回数の合計。同じファイルに 2 回付ければ 2）
   */
  /** 付け方の一覧を作る（本体の台本）。1 つも無ければ、付くタグが無い（フォルダ名のタグの深さが足りない） */
  function planOf(rule) {
    return wcPage.call('folderTagger.plan', { folders: rule.folders, tags: rule.tags }).then(function (p) {
      return (p && p.jobs) || [];
    });
  }

  function applyOne(rule, planned) {
    return (planned ? Promise.resolve(planned) : planOf(rule)).then(function (jobs) {
      var agg = { done: 0, failed: 0, cancelled: false, skipped: 0, error: null };
      var i = 0;
      var step = function () {
        if (state.stopRequested) { agg.cancelled = true; return agg; }
        if (i >= jobs.length) return agg;
        var batch = jobs.slice(i, i + JOB_BATCH);
        i += batch.length;
        return wcPage.call('folderTagger.runJobs', { jobs: batch }).then(function (r) {
          agg.done += r.done;
          agg.failed += r.failed;
          agg.skipped += r.skipped;
          if (r.error && !agg.error) agg.error = r.error;
          if (r.cancelled) { agg.cancelled = true; return agg; }
          if (jobs.length > JOB_BATCH) setStatus(t('folderTagger.result.progress', { done: i.toLocaleString(), total: jobs.length.toLocaleString() }));
          return step();
        });
      };
      // 区切るほど多いときだけ、止めるボタンを出す
      $('ft-stop').hidden = jobs.length <= JOB_BATCH;
      return step();
    });
  }

  /** 結果を出す。count は条件に合うファイルの数（付けた回数ではない） */
  function reportResult(r, tags, count) {
    var skipped = r.skipped > 0 ? ' ' + t('folderTagger.result.skipped', { n: r.skipped }) : '';
    if (r.cancelled) {
      setStatus(t('folderTagger.result.cancelled') + skipped, true);
    } else if (r.failed > 0) {
      setStatus(t('folderTagger.result.failed', { failed: r.failed, error: r.error || '' }) + skipped, true);
    } else if (!count) {
      setStatus(t('folderTagger.count.none'));
    } else {
      setStatus(t('folderTagger.result.done', { count: Number(count).toLocaleString(), tags: tagList(tags) }) + skipped, r.skipped > 0);
    }
  }

  /**
   * タグの欄に打ったまま Enter を押していない文字も、タグとして入れる（打っただけで「付ける」つもりの人が多い）。
   * 適用・保存の前と、候補の一覧から選んだときに呼ぶ
   */
  function commitTagInput() {
    var input = $('ft-tag-input');
    if (input.value.trim()) {
      addTag(input.value);
      input.value = '';
    }
  }

  /** 条件が空（フォルダかタグが無い）なら理由を出して true。保存・適用の前に見る */
  function blockedRule(rule) {
    if (rule.folders.length === 0) { setStatus(t('folderTagger.edit.noFoldersYet'), true); return true; }
    if (rule.tags.length === 0) { setStatus(t('folderTagger.edit.noTags'), true); $('ft-tag-input').focus(); return true; }
    return false;
  }

  function applyEdit() {
    commitTagInput();
    var rule = state.edit;
    if (state.busy || blockedRule(rule) || !state.count) return;
    var count = state.count;
    // 先に付け方を作り、1 つも無ければ確かめずに理由を出す（件数があってもタグが 1 つも付かないことがある）
    planOf(rule).then(function (jobs) {
      if (jobs.length === 0) { setStatus(t('folderTagger.result.nothing'), true); return; }
      // フォルダの木に付くタグを並べて確かめる（ask の 1 行の確かめの代わり）
      return openTreeModal(rule, count, function () {
        setBusy(true);
        setStatus(t('folderTagger.result.applying'));
        applyOne(rule, jobs).then(function (r) { reportResult(r, rule.tags, count); }, function (e) { setStatus(errorText(e), true); })
          .then(function () { setBusy(false); });
      });
    }, function (e) { setStatus(errorText(e), true); });
  }

  function applyRules(rules) {
    if (state.busy || rules.length === 0) return;
    // 前の版で保存できてしまった空の条件（タグかフォルダが無い）は、何も付けずに知らせる
    var empty = rules.filter(function (r) { return r.folders.length === 0 || r.tags.length === 0; });
    if (empty.length > 0) {
      setStatus(t('folderTagger.rules.emptyRule', { name: empty[0].name }), true);
      return;
    }
    var run = function () {
      setBusy(true);
      setStatus(t('folderTagger.result.applying'));
      var total = 0;
      var skipped = 0;
      var nothing = []; // 付くタグが 1 つも無かった条件の名前
      var chain = Promise.resolve();
      var stopped = false;
      rules.forEach(function (rule) {
        chain = chain.then(function () {
          if (stopped) return;
          // 対象の件数（結果に出す）。付けた回数は特別なタグがあると件数と合わないので、条件で数える
          return Promise.all([wcPage.call('folderTagger.count', { folders: rule.folders }), planOf(rule)]).then(function (res) {
            var c = res[0];
            if (res[1].length === 0) { nothing.push(rule.name); return; }
            return applyOne(rule, res[1]).then(function (r) {
              total += Number(c.total) || 0;
              skipped += r.skipped;
              if (r.cancelled || r.failed > 0) { stopped = true; reportResult(r, rule.tags, c.total); }
            });
          });
        });
      });
      chain.then(function () {
        if (stopped) return;
        if (rules.length === 1) reportResult({ done: 0, failed: 0, cancelled: false, skipped: skipped }, rules[0].tags, total);
        else {
          var extra = (skipped > 0 ? ' ' + t('folderTagger.result.skipped', { n: skipped }) : '') +
            (nothing.length > 0 ? ' ' + t('folderTagger.result.nothingRules', { names: nothing.map(function (n) { return '「' + n + '」'; }).join('') }) : '');
          setStatus(t('folderTagger.result.doneMany', { rules: rules.length - nothing.length, count: total.toLocaleString() }) + extra, skipped > 0 || nothing.length > 0);
        }
      }, function (e) { setStatus(errorText(e), true); }).then(function () { setBusy(false); });
    };
    if (rules.length === 1) {
      // 件数を数えてから確かめる（一覧から押したときは、編集中の件数とは別）
      Promise.all([wcPage.call('folderTagger.count', { folders: rules[0].folders }), planOf(rules[0])]).then(function (res) {
        if (!res[0].total) { setStatus(t('folderTagger.count.none')); return; }
        if (res[1].length === 0) { setStatus(t('folderTagger.result.nothing'), true); return; }
        return openTreeModal(rules[0], res[0].total, run);
      }, function (e) { setStatus(errorText(e), true); });
    } else {
      ask(t('folderTagger.confirm.applyMany', { rules: rules.length }), run);
    }
  }

  function saveEdit() {
    commitTagInput();
    var name = $('ft-name').value.trim();
    if (!name) { setStatus(t('folderTagger.edit.needName'), true); $('ft-name').focus(); return; }
    if (blockedRule(state.edit)) return;
    state.edit.name = name;
    if (!state.edit.id) state.edit.id = uid();
    var copy = JSON.parse(JSON.stringify(state.edit));
    var rules = state.rules.filter(function (r) { return r.id !== copy.id; });
    var at = state.rules.map(function (r) { return r.id; }).indexOf(copy.id);
    if (at < 0) rules.push(copy); else rules.splice(at, 0, copy);
    saveRules(rules).then(function () { setStatus(t('folderTagger.edit.saved')); }, function (e) { setStatus(errorText(e), true); });
  }

  // ── イベント ────────────────────────────────────────

  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-action]');
    if (!el) return;
    var a = el.getAttribute('data-action');
    var id = el.getAttribute('data-id');
    var idx = Number(el.getAttribute('data-index'));
    // 適用の途中は、条件の切り替え・適用・削除を受けない（2 つ目を重ねて走らせない・適用中の条件を消させない）
    if (state.busy && (a === 'open-rule' || a === 'apply-rule' || a === 'delete-rule')) return;
    if (a === 'open-rule') {
      if (ev.target.closest('button, input')) return;
      openRule(id);
    } else if (a === 'check-rule') {
      state.checked[id] = el.checked;
      renderRules();
    } else if (a === 'apply-rule') {
      applyRules(state.rules.filter(function (r) { return r.id === id; }));
    } else if (a === 'delete-rule') {
      var r = state.rules.filter(function (x) { return x.id === id; })[0];
      if (!r) return;
      ask(t('folderTagger.rules.deleteConfirm', { name: r.name }), function () {
        delete state.checked[id];
        if (state.edit.id === id) state.edit.id = '';
        saveRules(state.rules.filter(function (x) { return x.id !== id; }));
      });
    } else if (a === 'remove-folder') {
      setFolders(state.edit.folders.filter(function (_, j) { return j !== idx; }));
    } else if (a === 'unexclude') {
      // 除外をやめる（そのフォルダもまたチェックが付く）
      setFolders(FtSelection.unexclude(state.edit.folders, idx, el.getAttribute('data-path')));
    } else if (a === 'check-folder') {
      toggleFolder(el.getAttribute('data-lib'), el.getAttribute('data-path'));
    } else if (a === 'edit-tag') {
      startTagEdit(idx);
    } else if (a === 'remove-tag') {
      state.edit.tags.splice(idx, 1);
      renderTags();
      renderCount();
    } else if (a === 'toggle') {
      toggleNode(el.getAttribute('data-lib'), el.getAttribute('data-path'));
    } else if (a === 'modal-toggle') {
      var k = el.getAttribute('data-key');
      modal.open[k] = !modalIsOpen(k, Number(el.getAttribute('data-depth')));
      renderModalTree();
    } else if (a === 'insert-token') {
      setMenu(false);
      insertToken(el.getAttribute('data-token'));
    }
  });

  // フォルダ名のメニュー。押しても入力欄のフォーカスを外さない（外すと、打ちかけの文字が先にタグになり、差し込めない）
  $('ft-token-btn').addEventListener('mousedown', function (ev) { ev.preventDefault(); });
  $('ft-token-menu').addEventListener('mousedown', function (ev) { ev.preventDefault(); });
  $('ft-token-btn').addEventListener('click', function () { setMenu($('ft-token-menu').hidden); });
  // メニューの外を押したら閉じる（capture: 中の要素がクリックを止めても届くように）
  document.addEventListener('mousedown', function (ev) {
    if ($('ft-token-menu').hidden || ev.target.closest('.ft-menuwrap')) return;
    setMenu(false);
  }, true);
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && !$('ft-token-menu').hidden) setMenu(false);
  });
  $('ft-stop').addEventListener('click', function () {
    state.stopRequested = true;
    $('ft-stop').hidden = true;
    setStatus(t('folderTagger.result.stopping'));
  });

  document.addEventListener('change', function (ev) {
    var el = ev.target;
    if (el.getAttribute('data-action') === 'scope-direct') {
      // 除外は消さずに残す（直下だけをやめたとき、前の除外に戻る）
      var i = Number(el.getAttribute('data-index'));
      setFolders(state.edit.folders.map(function (f, j) {
        if (j !== i) return f;
        return { libraryId: f.libraryId, storagePath: f.storagePath, scope: el.checked ? 'direct' : 'all', excludes: f.excludes.slice() };
      }));
    }
  });

  $('ft-new').addEventListener('click', function () {
    state.edit = newRule();
    state.editingTag = -1;
    setStatus('');
    renderAll();
  });
  $('ft-apply-checked').addEventListener('click', function () {
    applyRules(state.rules.filter(function (r) { return state.checked[r.id]; }));
  });
  $('ft-save').addEventListener('click', saveEdit);
  $('ft-apply').addEventListener('click', applyEdit);
  $('ft-confirm-ok').addEventListener('click', function () {
    var fn = state.pending;
    closeConfirm();
    if (fn) fn();
  });
  $('ft-confirm-cancel').addEventListener('click', closeConfirm);
  $('ft-modal-ok').addEventListener('click', function () {
    var fn = modal.onOk;
    closeTreeModal();
    if (fn) fn();
  });
  $('ft-modal-cancel').addEventListener('click', closeTreeModal);
  // Esc でやめる（モーダルを開いている間だけ）
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && !$('ft-modal').hidden) { ev.preventDefault(); closeTreeModal(); }
  });
  $('ft-name').addEventListener('input', function (ev) { state.edit.name = ev.target.value; });

  // タグの入力: Enter で足す（変換の確定の Enter では足さない）。打つたびに候補を取る
  var tagTimer = null;
  // 欄からフォーカスが外れたら、そこまでに打った文字をタグにする
  $('ft-tag-input').addEventListener('blur', commitTagInput);
  // タグの上で押しても入力欄のフォーカスを外さない（外すと先にタグが描き直され、押したタグへの click が届かない）
  $('ft-tagbox').addEventListener('mousedown', function (ev) {
    if (ev.target.closest('.ft-tag')) ev.preventDefault();
  });
  // 枠の空いた所を押したら入力欄へ
  $('ft-tagbox').addEventListener('click', function (ev) {
    if (ev.target === ev.currentTarget || ev.target.id === 'ft-tags') $('ft-tag-input').focus();
  });
  $('ft-tag-input').addEventListener('keydown', function (ev) {
    if (ev.key !== 'Enter' || ev.isComposing) return;
    ev.preventDefault();
    addTag(ev.target.value);
    ev.target.value = '';
  });
  $('ft-tag-input').addEventListener('input', function (ev) {
    // 候補の一覧（datalist）から選んだときは、打ち込みではなく置き換えとして届く。そのままタグに入れる
    if (ev.inputType === 'insertReplacementText' || ev.inputType === undefined) {
      commitTagInput();
      return;
    }
    renderCount();
    clearTimeout(tagTimer);
    var q = ev.target.value.trim();
    tagTimer = setTimeout(function () {
      wcPage.call('folderTagger.tagNames', { query: q }).then(function (names) {
        $('ft-tag-list').innerHTML = (names || []).map(function (n) { return '<option value="' + esc(n) + '"></option>'; }).join('');
      }, function () { /* 候補が取れなくても入力はできる */ });
    }, 200);
  });

  // ライブラリが変わったら、ツリーと件数を読み直す（ファイルを移した・足した）
  wcPage.on('library-changed', function () {
    state.children = {};
    state.loading = {};
    state.childrenGen++;
    renderTree();
    renderFolders();
    recount();
  });

  // ── 起動 ────────────────────────────────────────────

  document.querySelectorAll('[data-i18n]').forEach(function (el) { el.textContent = t(el.getAttribute('data-i18n')); });
  $('ft-name').placeholder = t('folderTagger.edit.namePlaceholder');
  $('ft-tag-input').placeholder = t('folderTagger.edit.tagPlaceholder');
  $('ft-token-btn').textContent = t('folderTagger.token.button') + ' ▾';
  renderTokenMenu();
  wcPage.setTitle(t('folderTagger.title'));

  Promise.all([wcPage.call('folderTagger.sources'), wcPage.call('folderTagger.loadRules')]).then(function (res) {
    state.sources = res[0] || [];
    state.rules = res[1] || [];
    renderAll();
  }, function (e) { setStatus(errorText(e), true); });
})();
