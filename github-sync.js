/* GitHub Sync for Hợp Tham Bát Tự (Secret Gist & Repository Contents API)
 *
 * - Keeps localStorage ("pgl-saved-charts-v1") as the fast local source of truth.
 * - Never embeds credentials in source code or URLs; PAT lives only in localStorage
 *   on the current browser/device ("pgl-github-sync-config-v1").
 * - Defaults to Secret Gist (private URL, single-permission scope, no Pages rebuilds).
 * - Also supports any GitHub Repository via the Contents API (with >1 MB blob
 *   fallback, 409 conflict merge-and-retry, and public-repo warning).
 * - Uses per-record updatedAt/savedAt merge plus deletion tombstones so deletions
 *   sync across devices without resurrecting deleted charts.
 */
(function (root) {
  'use strict';

  var CHARTS_KEY = 'pgl-saved-charts-v1';
  var CONFIG_KEY = 'pgl-github-sync-config-v1';
  var DELETED_KEY = 'pgl-github-sync-deleted-v1';
  var META_KEY = 'pgl-github-sync-meta-v1';
  var SYNC_SCHEMA = 'hop-tham-github-sync-v1';
  var MAX_CHARTS = 200;
  var MAX_TOMBSTONES = 500;
  var PUSH_DEBOUNCE_MS = 450;
  var API_BASE = 'https://api.github.com';
  var API_VERSION = '2022-11-28';

  var DEFAULT_CONFIG = {
    enabled: false,
    autoSync: true,
    mode: 'gist', // 'gist' | 'repo'
    token: '',
    gistId: '',
    gistFilename: 'hop-tham-saved-charts.json',
    repo: '', // owner/name
    branch: 'main',
    path: 'saved-charts.json',
  };

  /* ---------------- UTF-8 & Base64 helpers ---------------- */

  function utf8ToBase64(text) {
    var str = String(text || '');
    if (typeof TextEncoder !== 'undefined' && typeof btoa === 'function') {
      var bytes = new TextEncoder().encode(str);
      var bin = '';
      var chunk = 0x8000;
      for (var i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(bin);
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(str, 'utf8').toString('base64');
    }
    return btoa(unescape(encodeURIComponent(str)));
  }

  function base64ToUtf8(b64) {
    var clean = String(b64 || '').replace(/\s+/g, '');
    if (!clean) return '';
    if (typeof TextDecoder !== 'undefined' && typeof atob === 'function') {
      var bin = atob(clean);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      return new TextDecoder('utf-8').decode(bytes);
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(clean, 'base64').toString('utf8');
    }
    return decodeURIComponent(escape(atob(clean)));
  }

  /* ---------------- Record & Merge helpers (pure) ---------------- */

  function safeParseJson(raw, fallback) {
    if (!raw || typeof raw !== 'string') return fallback;
    try {
      var val = JSON.parse(raw);
      return val === null || val === undefined ? fallback : val;
    } catch (_) {
      return fallback;
    }
  }

  function isValidChartRecord(r) {
    return !!(r && typeof r === 'object' && typeof r.id === 'string' && r.id.length > 0 && r.input && typeof r.input === 'object');
  }

  function parseTimestamp(iso) {
    if (!iso) return 0;
    var ms = Date.parse(String(iso));
    return Number.isFinite(ms) ? ms : 0;
  }

  function recordTimeMs(r) {
    if (!r) return 0;
    return parseTimestamp(r.updatedAt || r.savedAt || '');
  }

  function normalizeCharts(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter(isValidChartRecord)
      .slice()
      .sort(function (a, b) {
        var ta = String(a.updatedAt || a.savedAt || '');
        var tb = String(b.updatedAt || b.savedAt || '');
        return tb.localeCompare(ta);
      })
      .slice(0, MAX_CHARTS);
  }

  function normalizeDeleted(map) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
    var entries = Object.keys(map)
      .map(function (id) {
        var iso = typeof map[id] === 'string' ? map[id] : '';
        return { id: id, iso: iso, ms: parseTimestamp(iso) };
      })
      .filter(function (e) { return e.id && e.ms > 0; })
      .sort(function (a, b) { return b.ms - a.ms; })
      .slice(0, MAX_TOMBSTONES);
    var out = {};
    for (var i = 0; i < entries.length; i++) {
      out[entries[i].id] = entries[i].iso;
    }
    return out;
  }

  function parseRemotePayload(rawText) {
    var trimmed = String(rawText || '').trim();
    if (!trimmed) return { charts: [], deleted: {} };
    var data = safeParseJson(trimmed, null);
    if (Array.isArray(data)) {
      return { charts: normalizeCharts(data), deleted: {} };
    }
    if (data && typeof data === 'object' && Array.isArray(data.charts)) {
      return {
        charts: normalizeCharts(data.charts),
        deleted: normalizeDeleted(data.deleted),
      };
    }
    throw new Error('Nội dung file JSON trên GitHub không đúng định dạng lá số.');
  }

  function canonicalSnapshot(charts, deleted) {
    var sortedCharts = normalizeCharts(charts);
    var normDel = normalizeDeleted(deleted);
    var delKeys = Object.keys(normDel).sort();
    var sortedDel = {};
    for (var i = 0; i < delKeys.length; i++) {
      sortedDel[delKeys[i]] = normDel[delKeys[i]];
    }
    return JSON.stringify({
      charts: sortedCharts,
      deleted: sortedDel,
    });
  }

  function mergeDatasets(localCharts, localDeleted, remoteCharts, remoteDeleted) {
    var delMap = {};
    function takeDel(src) {
      if (!src || typeof src !== 'object') return;
      Object.keys(src).forEach(function (id) {
        var iso = src[id];
        var ms = parseTimestamp(iso);
        if (!ms) return;
        if (!delMap[id] || ms > parseTimestamp(delMap[id])) {
          delMap[id] = iso;
        }
      });
    }
    takeDel(localDeleted);
    takeDel(remoteDeleted);

    var recMap = {};
    function takeCharts(list) {
      if (!Array.isArray(list)) return;
      for (var i = 0; i < list.length; i++) {
        var rec = list[i];
        if (!isValidChartRecord(rec)) continue;
        var prev = recMap[rec.id];
        if (!prev || recordTimeMs(rec) > recordTimeMs(prev)) {
          recMap[rec.id] = rec;
        }
      }
    }
    takeCharts(localCharts);
    takeCharts(remoteCharts);

    var finalCharts = [];
    Object.keys(recMap).forEach(function (id) {
      var rec = recMap[id];
      var delIso = delMap[id];
      if (delIso) {
        var delMs = parseTimestamp(delIso);
        var recMs = recordTimeMs(rec);
        if (delMs >= recMs) {
          // Record is deleted (tombstone wins or ties)
          return;
        }
        // Record was re-saved strictly after deletion; clear tombstone
        delete delMap[id];
      }
      finalCharts.push(rec);
    });

    finalCharts = normalizeCharts(finalCharts);
    var finalDeleted = normalizeDeleted(delMap);

    var localSnap = canonicalSnapshot(localCharts, localDeleted);
    var remoteSnap = canonicalSnapshot(remoteCharts, remoteDeleted);
    var mergedSnap = canonicalSnapshot(finalCharts, finalDeleted);

    return {
      charts: finalCharts,
      deleted: finalDeleted,
      changedLocal: mergedSnap !== localSnap,
      changedRemote: mergedSnap !== remoteSnap,
    };
  }

  function buildPayload(charts, deleted, nowIso) {
    return {
      schema: SYNC_SCHEMA,
      updatedAt: nowIso || new Date().toISOString(),
      charts: normalizeCharts(charts),
      deleted: normalizeDeleted(deleted),
    };
  }

  function computeLocalDiff(prevCharts, nextCharts, prevDeleted, nowIso) {
    var deleted = normalizeDeleted(prevDeleted);
    var ts = nowIso || new Date().toISOString();
    var prevIds = {};
    var nextIds = {};
    for (var i = 0; i < prevCharts.length; i++) {
      prevIds[prevCharts[i].id] = true;
    }
    for (var j = 0; j < nextCharts.length; j++) {
      var rec = nextCharts[j];
      nextIds[rec.id] = true;
      // If a deleted chart ID was re-added with newer timestamp, drop tombstone
      if (deleted[rec.id] && recordTimeMs(rec) > parseTimestamp(deleted[rec.id])) {
        delete deleted[rec.id];
      }
    }
    // Avoid mistaking the 200-item ring-buffer eviction for an explicit delete
    var likelyEviction = prevCharts.length >= MAX_CHARTS && nextCharts.length >= MAX_CHARTS;
    if (!likelyEviction) {
      Object.keys(prevIds).forEach(function (id) {
        if (!nextIds[id]) {
          deleted[id] = ts;
        }
      });
    }
    return normalizeDeleted(deleted);
  }

  /* ---------------- Validation helpers ---------------- */

  function sanitizeConfig(raw) {
    var c = raw && typeof raw === 'object' ? raw : {};
    var mode = c.mode === 'repo' ? 'repo' : 'gist';
    var repo = String(c.repo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
    var path = String(c.path || 'saved-charts.json').trim().replace(/^\/+/, '') || 'saved-charts.json';
    var branch = String(c.branch || 'main').trim() || 'main';
    var gistId = String(c.gistId || '').trim();
    // Allow pasting full Gist URL
    var gistUrlMatch = gistId.match(/gist\.github\.com\/(?:[^/]+\/)?([a-f0-9]{10,})/i);
    if (gistUrlMatch) gistId = gistUrlMatch[1];
    var gistFilename = String(c.gistFilename || 'hop-tham-saved-charts.json').trim().replace(/[\\/]/g, '') || 'hop-tham-saved-charts.json';
    return {
      enabled: !!c.enabled,
      autoSync: c.autoSync !== false,
      mode: mode,
      token: String(c.token || '').trim(),
      gistId: gistId,
      gistFilename: gistFilename,
      repo: repo,
      branch: branch,
      path: path,
    };
  }

  function encodePathSegments(path) {
    return String(path || '')
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/');
  }

  function validateRepoSlug(repo) {
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || '').trim());
  }

  /* ---------------- GitHub REST API client ---------------- */

  function formatApiError(status, json, fallbackText, mode) {
    var msg = (json && json.message) ? String(json.message) : String(fallbackText || ('HTTP ' + status));
    if (status === 401) {
      return 'Token không hợp lệ hoặc đã hết hạn (401). Hãy kiểm tra lại GitHub Personal Access Token.';
    }
    if (status === 403) {
      if (/rate limit/i.test(msg)) return 'Đã vượt giới hạn gọi GitHub API (403). Vui lòng thử lại sau.';
      var perm = mode === 'gist' ? 'Gists: Read and write (hoặc scope gist)' : 'Contents: Read and write (hoặc scope repo)';
      return 'Token không đủ quyền (403). Cần quyền ' + perm + '. (' + msg + ')';
    }
    if (status === 404) {
      return mode === 'gist'
        ? 'Không tìm thấy Gist (404). Kiểm tra Gist ID hoặc để trống để tự tạo Secret Gist mới.'
        : 'Không tìm thấy repo hoặc token chưa được cấp quyền truy cập repo (404).';
    }
    if (status === 409) {
      return 'Xung đột phiên bản file trên GitHub (409).';
    }
    return 'Lỗi GitHub API (' + status + '): ' + msg;
  }

  function createGitHubClient(fetchFn) {
    var doFetch = fetchFn || (typeof fetch === 'function' ? fetch.bind(root) : null);

    async function request(url, options, token, mode) {
      if (!doFetch) throw new Error('Trình duyệt không hỗ trợ fetch API.');
      var headers = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': API_VERSION,
      };
      if (token) headers.Authorization = 'Bearer ' + token;
      if (options && options.body) headers['Content-Type'] = 'application/json';
      if (options && options.headers) {
        Object.keys(options.headers).forEach(function (k) { headers[k] = options.headers[k]; });
      }
      var res = await doFetch(url, {
        method: (options && options.method) || 'GET',
        headers: headers,
        body: options && options.body ? options.body : undefined,
        cache: 'no-store',
      });
      var text = await res.text();
      var json = safeParseJson(text, null);
      if (!res.ok) {
        var err = new Error(formatApiError(res.status, json, text, mode));
        err.status = res.status;
        err.responseJson = json;
        throw err;
      }
      return { status: res.status, json: json, text: text };
    }

    async function pullGist(cfg) {
      if (!cfg.gistId) {
        return { exists: false, charts: [], deleted: {}, meta: { isPublic: false } };
      }
      var resp = await request(
        API_BASE + '/gists/' + encodeURIComponent(cfg.gistId),
        { method: 'GET' },
        cfg.token,
        'gist'
      );
      var gist = resp.json || {};
      var files = gist.files || {};
      var file = files[cfg.gistFilename];
      if (!file) {
        // Fallback: if single json file exists, pick it? Better keep explicit filename check
        // so we don't clobber unrelated files in a multi-file gist.
        return {
          exists: true,
          fileExists: false,
          charts: [],
          deleted: {},
          meta: {
            isPublic: !!gist.public,
            htmlUrl: gist.html_url || '',
            gistId: gist.id || cfg.gistId,
          },
        };
      }
      var contentText = '';
      if (file.truncated && file.raw_url) {
        var rawResp = await doFetch(file.raw_url, { cache: 'no-store' });
        if (!rawResp.ok) throw new Error('Không tải được nội dung đầy đủ từ Gist raw_url (' + rawResp.status + ').');
        contentText = await rawResp.text();
      } else {
        contentText = file.content || '';
      }
      var parsed = parseRemotePayload(contentText);
      return {
        exists: true,
        fileExists: true,
        charts: parsed.charts,
        deleted: parsed.deleted,
        meta: {
          isPublic: !!gist.public,
          htmlUrl: gist.html_url || '',
          gistId: gist.id || cfg.gistId,
        },
      };
    }

    async function pushGist(cfg, payload) {
      var filesBody = {};
      filesBody[cfg.gistFilename] = {
        content: JSON.stringify(payload, null, 2),
      };
      if (!cfg.gistId) {
        var created = await request(
          API_BASE + '/gists',
          {
            method: 'POST',
            body: JSON.stringify({
              description: 'Hợp Tham Bát Tự — Dữ liệu lá số đã lưu (tự động đồng bộ)',
              public: false,
              files: filesBody,
            }),
          },
          cfg.token,
          'gist'
        );
        var g = created.json || {};
        return {
          gistId: g.id || '',
          isPublic: !!g.public,
          htmlUrl: g.html_url || '',
          created: true,
        };
      }
      var updated = await request(
        API_BASE + '/gists/' + encodeURIComponent(cfg.gistId),
        {
          method: 'PATCH',
          body: JSON.stringify({ files: filesBody }),
        },
        cfg.token,
        'gist'
      );
      var ug = updated.json || {};
      return {
        gistId: ug.id || cfg.gistId,
        isPublic: !!ug.public,
        htmlUrl: ug.html_url || '',
        created: false,
      };
    }

    async function inspectRepo(cfg) {
      if (!validateRepoSlug(cfg.repo)) {
        throw new Error('Tên repo không hợp lệ. Vui lòng nhập theo dạng owner/ten-repo.');
      }
      var resp = await request(
        API_BASE + '/repos/' + cfg.repo,
        { method: 'GET' },
        cfg.token,
        'repo'
      );
      var info = resp.json || {};
      return {
        isPublic: info.private === false,
        defaultBranch: info.default_branch || 'main',
        htmlUrl: info.html_url || ('https://github.com/' + cfg.repo),
      };
    }

    async function pullRepo(cfg) {
      var repoInfo = await inspectRepo(cfg);
      var encodedPath = encodePathSegments(cfg.path);
      var branch = cfg.branch || repoInfo.defaultBranch || 'main';
      var url = API_BASE + '/repos/' + cfg.repo + '/contents/' + encodedPath + '?ref=' + encodeURIComponent(branch);
      var fileData;
      try {
        var resp = await request(url, { method: 'GET' }, cfg.token, 'repo');
        fileData = resp.json;
      } catch (err) {
        if (err && err.status === 404) {
          return {
            exists: false,
            fileExists: false,
            sha: null,
            charts: [],
            deleted: {},
            meta: {
              isPublic: repoInfo.isPublic,
              htmlUrl: repoInfo.htmlUrl,
              branch: branch,
            },
          };
        }
        throw err;
      }
      if (!fileData || Array.isArray(fileData)) {
        throw new Error('Đường dẫn "' + cfg.path + '" là thư mục, không phải file JSON.');
      }
      var contentText = '';
      if (fileData.content) {
        contentText = base64ToUtf8(fileData.content);
      } else if (fileData.sha) {
        // GitHub Contents API omits `content` for files > 1 MB
        var blobResp = await request(
          API_BASE + '/repos/' + cfg.repo + '/git/blobs/' + encodeURIComponent(fileData.sha),
          { method: 'GET' },
          cfg.token,
          'repo'
        );
        if (blobResp.json && blobResp.json.encoding === 'base64') {
          contentText = base64ToUtf8(blobResp.json.content || '');
        }
      }
      var parsed = parseRemotePayload(contentText);
      return {
        exists: true,
        fileExists: true,
        sha: fileData.sha || null,
        charts: parsed.charts,
        deleted: parsed.deleted,
        meta: {
          isPublic: repoInfo.isPublic,
          htmlUrl: fileData.html_url || repoInfo.htmlUrl,
          branch: branch,
        },
      };
    }

    async function pushRepo(cfg, payload, sha, resolvedBranch) {
      var encodedPath = encodePathSegments(cfg.path);
      var branch = resolvedBranch || cfg.branch || 'main';
      var body = {
        message: 'Đồng bộ lá số đã lưu (' + payload.charts.length + ' lá số)',
        content: utf8ToBase64(JSON.stringify(payload, null, 2)),
        branch: branch,
      };
      if (sha) body.sha = sha;
      var resp = await request(
        API_BASE + '/repos/' + cfg.repo + '/contents/' + encodedPath,
        {
          method: 'PUT',
          body: JSON.stringify(body),
        },
        cfg.token,
        'repo'
      );
      var content = (resp.json && resp.json.content) || {};
      return {
        sha: content.sha || null,
        htmlUrl: content.html_url || ('https://github.com/' + cfg.repo + '/blob/' + encodeURIComponent(branch) + '/' + encodedPath),
      };
    }

    return {
      pullGist: pullGist,
      pushGist: pushGist,
      inspectRepo: inspectRepo,
      pullRepo: pullRepo,
      pushRepo: pushRepo,
    };
  }

  /* ---------------- Export pure core for unit testing ---------------- */

  var core = {
    CHARTS_KEY: CHARTS_KEY,
    CONFIG_KEY: CONFIG_KEY,
    DELETED_KEY: DELETED_KEY,
    META_KEY: META_KEY,
    SYNC_SCHEMA: SYNC_SCHEMA,
    MAX_CHARTS: MAX_CHARTS,
    utf8ToBase64: utf8ToBase64,
    base64ToUtf8: base64ToUtf8,
    parseRemotePayload: parseRemotePayload,
    mergeDatasets: mergeDatasets,
    buildPayload: buildPayload,
    computeLocalDiff: computeLocalDiff,
    sanitizeConfig: sanitizeConfig,
    validateRepoSlug: validateRepoSlug,
    createGitHubClient: createGitHubClient,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = core;
  }
  root.HopThamGitHubSyncCore = core;

  /* ---------------- Browser runtime & UI integration ---------------- */

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  var client = createGitHubClient();
  var origSetItem = Storage.prototype.setItem;
  var suppressIntercept = false;
  var syncInFlight = false;
  var pendingResync = false;
  var pushTimer = null;
  var initialPullDone = false;
  var lastKnownCharts = [];

  var runtimeState = {
    status: 'idle', // 'idle' | 'syncing' | 'ok' | 'error' | 'warn'
    message: '',
    panelOpen: false,
    showToken: false,
    lastSyncAt: '',
    lastUrl: '',
    isPublicWarning: false,
    draftConfig: null,
  };

  function lsGet(key) {
    try { return window.localStorage.getItem(key); } catch (_) { return null; }
  }

  function lsSetRaw(key, val) {
    try {
      origSetItem.call(window.localStorage, key, val);
    } catch (_) {}
  }

  function lsRemove(key) {
    try { window.localStorage.removeItem(key); } catch (_) {}
  }

  function loadConfig() {
    var parsed = safeParseJson(lsGet(CONFIG_KEY), {});
    return sanitizeConfig(Object.assign({}, DEFAULT_CONFIG, parsed));
  }

  function saveConfig(cfg) {
    var clean = sanitizeConfig(cfg);
    lsSetRaw(CONFIG_KEY, JSON.stringify(clean));
    return clean;
  }

  function loadMeta() {
    return safeParseJson(lsGet(META_KEY), {}) || {};
  }

  function saveMeta(meta) {
    lsSetRaw(META_KEY, JSON.stringify(meta || {}));
  }

  function readLocalCharts() {
    var parsed = safeParseJson(lsGet(CHARTS_KEY), []);
    return normalizeCharts(parsed);
  }

  function writeLocalChartsSilent(list) {
    suppressIntercept = true;
    try {
      var norm = normalizeCharts(list);
      lsSetRaw(CHARTS_KEY, JSON.stringify(norm));
      lastKnownCharts = norm.slice();
    } finally {
      suppressIntercept = false;
    }
  }

  function readLocalDeleted() {
    return normalizeDeleted(safeParseJson(lsGet(DELETED_KEY), {}));
  }

  function writeLocalDeleted(map) {
    lsSetRaw(DELETED_KEY, JSON.stringify(normalizeDeleted(map)));
  }

  function refreshLibraryModalDom() {
    var search = document.querySelector('[data-saved-lib-search]');
    if (search) {
      try {
        search.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (_) {}
    }
  }

  function isConfigured(cfg) {
    if (!cfg || !cfg.token) return false;
    if (cfg.mode === 'repo') return validateRepoSlug(cfg.repo);
    return true; // gist mode can auto-create a secret gist when gistId is empty
  }

  function fmtTimeShort(iso) {
    if (!iso) return '';
    try {
      var d = new Date(iso);
      if (!Number.isFinite(d.getTime())) return '';
      return d.toLocaleString('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
      });
    } catch (_) {
      return '';
    }
  }

  function escHtml(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function setStatus(status, message, extra) {
    runtimeState.status = status;
    runtimeState.message = message || '';
    if (extra) {
      if (extra.lastSyncAt !== undefined) runtimeState.lastSyncAt = extra.lastSyncAt;
      if (extra.lastUrl !== undefined) runtimeState.lastUrl = extra.lastUrl;
      if (extra.isPublicWarning !== undefined) runtimeState.isPublicWarning = !!extra.isPublicWarning;
    }
    updateStatusIndicators();
  }

  function modeLabel(cfg) {
    if (cfg.mode === 'repo') {
      return cfg.repo ? ('Repo ' + cfg.repo) : 'GitHub Repo';
    }
    return cfg.gistId ? ('Secret Gist #' + cfg.gistId.slice(0, 7)) : 'Secret Gist (tự tạo mới)';
  }

  /* ---------------- Sync orchestration ---------------- */

  async function runSync(options) {
    var opts = options || {};
    var cfg = opts.config ? sanitizeConfig(opts.config) : loadConfig();
    if (!cfg.token) {
      if (!opts.silent) setStatus('error', 'Vui lòng nhập GitHub Personal Access Token.');
      return { ok: false, reason: 'missing_token' };
    }
    if (cfg.mode === 'repo' && !validateRepoSlug(cfg.repo)) {
      if (!opts.silent) setStatus('error', 'Tên repo không hợp lệ. Vui lòng nhập dạng owner/ten-repo.');
      return { ok: false, reason: 'invalid_repo' };
    }
    if (syncInFlight) {
      pendingResync = true;
      return { ok: false, reason: 'busy' };
    }

    syncInFlight = true;
    var reason = opts.reason || 'sync';
    setStatus('syncing', reason === 'pull' ? 'Đang tải từ GitHub…' : 'Đang đồng bộ GitHub…');

    try {
      var nowIso = new Date().toISOString();
      var localCharts = readLocalCharts();
      var localDeleted = readLocalDeleted();
      var result;

      if (cfg.mode === 'gist') {
        var remoteGist = await client.pullGist(cfg);
        var isPublicGist = !!(remoteGist.meta && remoteGist.meta.isPublic);
        var mergedGist = mergeDatasets(localCharts, localDeleted, remoteGist.charts, remoteGist.deleted);

        if (mergedGist.changedLocal) {
          writeLocalChartsSilent(mergedGist.charts);
          writeLocalDeleted(mergedGist.deleted);
          refreshLibraryModalDom();
        }

        var urlGist = (remoteGist.meta && remoteGist.meta.htmlUrl) || '';
        var needPushGist = !remoteGist.exists || !remoteGist.fileExists || mergedGist.changedRemote || opts.forcePush;
        if (needPushGist) {
          var payloadGist = buildPayload(mergedGist.charts, mergedGist.deleted, nowIso);
          var pushedGist = await client.pushGist(cfg, payloadGist);
          urlGist = pushedGist.htmlUrl || urlGist;
          isPublicGist = !!pushedGist.isPublic;
          if (pushedGist.created && pushedGist.gistId) {
            cfg.gistId = pushedGist.gistId;
            cfg.enabled = true;
            saveConfig(cfg);
            if (runtimeState.draftConfig) runtimeState.draftConfig.gistId = pushedGist.gistId;
          }
        }
        saveMeta({ lastSyncAt: nowIso, lastUrl: urlGist, isPublic: isPublicGist, count: mergedGist.charts.length });
        var msgGist = (isPublicGist ? '⚠ Gist đang công khai · ' : '✓ ') +
          'Đã đồng bộ ' + mergedGist.charts.length + ' lá số' +
          (needPushGist ? ' (đã lưu lên Gist)' : ' (mới nhất)') +
          ' · ' + fmtTimeShort(nowIso);
        setStatus(isPublicGist ? 'warn' : 'ok', msgGist, {
          lastSyncAt: nowIso,
          lastUrl: urlGist,
          isPublicWarning: isPublicGist,
        });
        result = { ok: true, count: mergedGist.charts.length, pushed: needPushGist, pulled: mergedGist.changedLocal, gistId: cfg.gistId, url: urlGist };
      } else {
        // GitHub Repository Contents API with 1 automatic retry on 409 Conflict
        var attempt = 0;
        var lastErr = null;
        while (attempt < 2) {
          attempt++;
          try {
            var remoteRepo = await client.pullRepo(cfg);
            var isPublicRepo = !!(remoteRepo.meta && remoteRepo.meta.isPublic);
            var curLocal = readLocalCharts();
            var curDel = readLocalDeleted();
            var mergedRepo = mergeDatasets(curLocal, curDel, remoteRepo.charts, remoteRepo.deleted);

            if (mergedRepo.changedLocal) {
              writeLocalChartsSilent(mergedRepo.charts);
              writeLocalDeleted(mergedRepo.deleted);
              refreshLibraryModalDom();
            }

            var urlRepo = (remoteRepo.meta && remoteRepo.meta.htmlUrl) || '';
            var needPushRepo = !remoteRepo.fileExists || mergedRepo.changedRemote || opts.forcePush;
            if (needPushRepo) {
              var payloadRepo = buildPayload(mergedRepo.charts, mergedRepo.deleted, nowIso);
              var pushedRepo = await client.pushRepo(cfg, payloadRepo, remoteRepo.sha, remoteRepo.meta && remoteRepo.meta.branch);
              urlRepo = pushedRepo.htmlUrl || urlRepo;
            }
            saveMeta({ lastSyncAt: nowIso, lastUrl: urlRepo, isPublic: isPublicRepo, count: mergedRepo.charts.length });
            var msgRepo = (isPublicRepo ? '⚠ Repo công khai! ' : '✓ ') +
              'Đã đồng bộ ' + mergedRepo.charts.length + ' lá số' +
              (needPushRepo ? ' (đã commit lên repo)' : ' (mới nhất)') +
              ' · ' + fmtTimeShort(nowIso);
            setStatus(isPublicRepo ? 'warn' : 'ok', msgRepo, {
              lastSyncAt: nowIso,
              lastUrl: urlRepo,
              isPublicWarning: isPublicRepo,
            });
            result = { ok: true, count: mergedRepo.charts.length, pushed: needPushRepo, pulled: mergedRepo.changedLocal, url: urlRepo, isPublic: isPublicRepo };
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            if (err && err.status === 409 && attempt < 2) {
              continue;
            }
            throw err;
          }
        }
        if (lastErr) throw lastErr;
      }

      syncPanelInputsFromSavedGistId();
      return result;
    } catch (err) {
      setStatus('error', err && err.message ? err.message : 'Đồng bộ GitHub thất bại.');
      return { ok: false, error: err };
    } finally {
      syncInFlight = false;
      if (pendingResync) {
        pendingResync = false;
        scheduleAutoSync('queued');
      }
    }
  }

  function scheduleAutoSync(reason) {
    var cfg = loadConfig();
    if (!cfg.enabled || !cfg.autoSync || !isConfigured(cfg)) return;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      pushTimer = null;
      runSync({ reason: reason || 'auto' });
    }, PUSH_DEBOUNCE_MS);
  }

  /* ---------------- localStorage change interception ---------------- */

  lastKnownCharts = readLocalCharts();

  Storage.prototype.setItem = function (key, value) {
    var isTarget = !suppressIntercept && this === window.localStorage && key === CHARTS_KEY;
    var prev = isTarget ? lastKnownCharts : null;
    origSetItem.apply(this, arguments);
    if (isTarget) {
      var next = normalizeCharts(safeParseJson(String(value), []));
      var prevDel = readLocalDeleted();
      var nextDel = computeLocalDiff(prev || [], next, prevDel, new Date().toISOString());
      writeLocalDeleted(nextDel);
      lastKnownCharts = next.slice();
      scheduleAutoSync('local_change');
    }
  };

  window.addEventListener('storage', function (ev) {
    if (ev && ev.key === CHARTS_KEY) {
      lastKnownCharts = readLocalCharts();
    } else if (ev && ev.key === CONFIG_KEY) {
      updateStatusIndicators();
    }
  });

  /* ---------------- Styles (matching app CSS variables) ---------------- */

  function injectStyles() {
    if (document.getElementById('gh-sync-css')) return;
    var style = document.createElement('style');
    style.id = 'gh-sync-css';
    style.textContent = [
      '.gh-sync-box{border:1px solid var(--border-color);border-radius:var(--radius-md);background-color:var(--bg-subtle);padding:.6rem .75rem;display:flex;flex-direction:column;gap:.55rem;font-size:.82rem}',
      '.gh-sync-bar{display:flex;flex-wrap:wrap;align-items:center;gap:.45rem;justify-content:space-between}',
      '.gh-sync-status-wrap{display:flex;align-items:center;gap:.45rem;min-width:0;flex:1 1 200px}',
      '.gh-sync-dot{width:8px;height:8px;border-radius:999px;flex-shrink:0;background:var(--fg-muted)}',
      '.gh-sync-dot.is-ok{background:#16a34a}',
      '.gh-sync-dot.is-syncing{background:#2563eb;animation:gh-sync-pulse 1s infinite ease-in-out}',
      '.gh-sync-dot.is-warn{background:#d97706}',
      '.gh-sync-dot.is-error{background:#dc2626}',
      '@keyframes gh-sync-pulse{0%,100%{opacity:1}50%{opacity:.35}}',
      '.gh-sync-status-text{color:var(--fg-secondary);line-height:1.35;overflow-wrap:anywhere}',
      '.gh-sync-status-text strong{color:var(--fg-primary)}',
      '.gh-sync-status-text.is-error{color:#b91c1c}',
      '[data-color-scheme="dark"] .gh-sync-status-text.is-error{color:#fca5a5}',
      '.gh-sync-status-text.is-warn{color:#b45309}',
      '[data-color-scheme="dark"] .gh-sync-status-text.is-warn{color:#fcd34d}',
      '.gh-sync-actions{display:flex;flex-wrap:wrap;align-items:center;gap:.35rem;flex-shrink:0}',
      '.gh-sync-btn-sm{padding:.3rem .6rem !important;font-size:.78rem !important}',
      '.gh-sync-panel{border-top:1px solid var(--border-color);padding-top:.6rem;display:flex;flex-direction:column;gap:.55rem}',
      '.gh-sync-mode-row{display:flex;flex-wrap:wrap;gap:.4rem}',
      '.gh-sync-mode-pill{display:inline-flex;align-items:center;gap:.35rem;padding:.32rem .65rem;border:1px solid var(--border-strong);border-radius:999px;background:var(--bg-surface);color:var(--fg-primary);cursor:pointer;font-size:.78rem;font-weight:600}',
      '.gh-sync-mode-pill input{margin:0;accent-color:var(--accent)}',
      '.gh-sync-mode-pill.is-active{border-color:var(--accent);color:var(--accent)}',
      '.gh-sync-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.5rem;align-items:end}',
      '.gh-sync-field{display:flex;flex-direction:column;gap:.2rem;min-width:0}',
      '.gh-sync-field.is-full{grid-column:1 / -1}',
      '.gh-sync-label{font-size:.75rem;font-weight:600;color:var(--fg-secondary)}',
      '.gh-sync-input{border:1px solid var(--border-strong);border-radius:var(--radius-sm);background:var(--bg-surface);color:var(--fg-primary);font:inherit;font-size:.82rem;padding:.4rem .55rem;width:100%;box-sizing:border-box}',
      '.gh-sync-input:focus{outline:2px solid var(--accent);border-color:var(--accent)}',
      '.gh-sync-token-wrap{display:flex;gap:.35rem;align-items:center}',
      '.gh-sync-token-wrap .gh-sync-input{flex:1;min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}',
      '.gh-sync-hint{font-size:.74rem;line-height:1.4;color:var(--fg-muted);margin:0}',
      '.gh-sync-hint code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.72rem;background:var(--bg-surface);padding:.05rem .28rem;border-radius:4px;border:1px solid var(--border-color)}',
      '.gh-sync-warn{font-size:.75rem;line-height:1.4;padding:.4rem .55rem;border-radius:var(--radius-sm);border:1px solid #d9770666;background:#fef3c7;color:#92400e}',
      '[data-color-scheme="dark"] .gh-sync-warn{background:#451a0366;color:#fcd34d;border-color:#d9770688}',
      '.gh-sync-check{display:inline-flex;align-items:center;gap:.4rem;font-size:.78rem;color:var(--fg-primary);cursor:pointer}',
      '.gh-sync-check input{accent-color:var(--accent)}',
      '.gh-sync-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.45rem}',
      '.gh-sync-link{color:var(--accent);text-decoration:underline;font-size:.75rem}',
      '.gh-save-hint-pill{display:flex;align-items:center;gap:.4rem;font-size:.78rem;padding:.38rem .6rem;border-radius:var(--radius-sm);border:1px solid var(--border-color);background:var(--bg-subtle);color:var(--fg-secondary)}',
      '.gh-save-hint-pill strong{color:var(--fg-primary)}',
      '@media(max-width:560px){.gh-sync-grid{grid-template-columns:1fr}}',
    ].join('\n');
    document.head.appendChild(style);
  }

  /* ---------------- UI rendering ---------------- */

  function getStatusTextForBar(cfg) {
    if (runtimeState.status === 'syncing') return runtimeState.message || 'Đang đồng bộ GitHub…';
    if (runtimeState.status === 'error') return runtimeState.message || 'Lỗi đồng bộ GitHub.';
    if (runtimeState.status === 'warn') return runtimeState.message;
    if (runtimeState.status === 'ok') return runtimeState.message;
    if (cfg.enabled && isConfigured(cfg)) {
      var meta = loadMeta();
      if (meta.lastSyncAt) {
        return (meta.isPublic ? '⚠ ' : '') + 'GitHub (' + modeLabel(cfg) + ') · Lần cuối: ' + fmtTimeShort(meta.lastSyncAt);
      }
      return 'GitHub sẵn sàng (' + modeLabel(cfg) + ')';
    }
    return 'Lưu cục bộ trên trình duyệt · Có thể bật đồng bộ lên GitHub';
  }

  function getDotClass(cfg) {
    if (runtimeState.status === 'syncing') return 'is-syncing';
    if (runtimeState.status === 'error') return 'is-error';
    if (runtimeState.status === 'warn') return 'is-warn';
    if (runtimeState.status === 'ok') return 'is-ok';
    if (cfg.enabled && isConfigured(cfg)) {
      var meta = loadMeta();
      return meta.isPublic ? 'is-warn' : 'is-ok';
    }
    return '';
  }

  function syncPanelInputsFromSavedGistId() {
    var input = document.getElementById('gh-sync-gist-id');
    var cfg = loadConfig();
    if (input && cfg.gistId && !input.value.trim()) {
      input.value = cfg.gistId;
    }
    updateStatusIndicators();
  }

  function updateStatusIndicators() {
    var cfg = loadConfig();
    var text = getStatusTextForBar(cfg);
    var dotCls = getDotClass(cfg);
    var meta = loadMeta();
    var url = runtimeState.lastUrl || meta.lastUrl || '';

    var barText = document.getElementById('gh-sync-status-text');
    var barDot = document.getElementById('gh-sync-dot');
    var barLink = document.getElementById('gh-sync-remote-link');
    var syncBtn = document.getElementById('gh-sync-now-btn');

    if (barText) {
      barText.textContent = text;
      barText.className = 'gh-sync-status-text' +
        (runtimeState.status === 'error' ? ' is-error' : '') +
        (runtimeState.status === 'warn' ? ' is-warn' : '');
    }
    if (barDot) {
      barDot.className = 'gh-sync-dot' + (dotCls ? ' ' + dotCls : '');
    }
    if (barLink) {
      if (url && /^https:\/\/(?:gist\.)?github\.com\//.test(url)) {
        barLink.href = url;
        barLink.hidden = false;
      } else {
        barLink.hidden = true;
      }
    }
    if (syncBtn) {
      syncBtn.disabled = syncInFlight || !cfg.token;
    }

    var savePill = document.getElementById('gh-save-modal-hint');
    if (savePill) {
      var pd = savePill.querySelector('.gh-sync-dot');
      var pt = savePill.querySelector('.gh-save-hint-text');
      if (pd) pd.className = 'gh-sync-dot' + (dotCls ? ' ' + dotCls : '');
      if (pt) {
        if (cfg.enabled && cfg.autoSync && isConfigured(cfg)) {
          pt.textContent = 'Sẽ tự động đồng bộ lên GitHub (' + modeLabel(cfg) + ') sau khi lưu.';
        } else {
          pt.textContent = 'Lưu cục bộ trên trình duyệt. Mở "Thư viện" để bật đồng bộ GitHub.';
        }
      }
    }
  }

  function readDraftFromPanel(panelEl) {
    var modeInput = panelEl.querySelector('input[name="gh-sync-mode"]:checked');
    var base = runtimeState.draftConfig || loadConfig();
    var next = {
      enabled: base.enabled,
      autoSync: !!(panelEl.querySelector('#gh-sync-auto')?.checked),
      mode: modeInput ? modeInput.value : base.mode,
      token: panelEl.querySelector('#gh-sync-token')?.value ?? base.token,
      gistId: panelEl.querySelector('#gh-sync-gist-id')?.value ?? base.gistId,
      gistFilename: panelEl.querySelector('#gh-sync-gist-file')?.value ?? base.gistFilename,
      repo: panelEl.querySelector('#gh-sync-repo')?.value ?? base.repo,
      branch: panelEl.querySelector('#gh-sync-branch')?.value ?? base.branch,
      path: panelEl.querySelector('#gh-sync-path')?.value ?? base.path,
    };
    runtimeState.draftConfig = next;
    return next;
  }

  function renderPanelBody(box) {
    var panel = box.querySelector('#gh-sync-panel');
    if (!panel) return;
    panel.hidden = !runtimeState.panelOpen;
    if (!runtimeState.panelOpen) return;

    var cfg = runtimeState.draftConfig || loadConfig();
    var isRepo = cfg.mode === 'repo';
    var repoVal = String(cfg.repo || '').trim().toLowerCase();
    var isCurrentPublicRepo = repoVal === 'khiethuuich-pixel/hop-tham-bat-tu';

    panel.innerHTML = [
      '<div class="gh-sync-mode-row" role="radiogroup" aria-label="Chế độ lưu GitHub">',
      '  <label class="gh-sync-mode-pill' + (!isRepo ? ' is-active' : '') + '">',
      '    <input type="radio" name="gh-sync-mode" value="gist"' + (!isRepo ? ' checked' : '') + ' /> Secret Gist (khuyên dùng)',
      '  </label>',
      '  <label class="gh-sync-mode-pill' + (isRepo ? ' is-active' : '') + '">',
      '    <input type="radio" name="gh-sync-mode" value="repo"' + (isRepo ? ' checked' : '') + ' /> GitHub Repo',
      '  </label>',
      '</div>',
      '<div class="gh-sync-grid">',
      '  <div class="gh-sync-field is-full">',
      '    <label class="gh-sync-label" for="gh-sync-token">GitHub Personal Access Token (chỉ lưu trên trình duyệt này)</label>',
      '    <div class="gh-sync-token-wrap">',
      '      <input id="gh-sync-token" class="gh-sync-input" type="' + (runtimeState.showToken ? 'text' : 'password') + '" value="' + escHtml(cfg.token) + '" placeholder="github_pat_… hoặc ghp_…" autocomplete="off" spellcheck="false" />',
      '      <button type="button" class="btn gh-sync-btn-sm" id="gh-sync-toggle-tok">' + (runtimeState.showToken ? 'Ẩn' : 'Hiện') + '</button>',
      '    </div>',
      '    <p class="gh-sync-hint">' + (isRepo
        ? '<a class="gh-sync-link" style="font-weight:600" href="https://github.com/settings/tokens/new?scopes=repo&amp;description=hop-tham-bat-tu" target="_blank" rel="noopener noreferrer">Tạo token nhanh (tick sẵn repo) ↗</a> · hoặc tạo <a class="gh-sync-link" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Fine-grained token</a> cấp quyền <code>Contents: Read and write</code> cho đúng repo đó.'
        : '<a class="gh-sync-link" style="font-weight:600" href="https://github.com/settings/tokens/new?scopes=gist&amp;description=hop-tham-bat-tu" target="_blank" rel="noopener noreferrer">Tạo token nhanh (tick sẵn gist) ↗</a> · hoặc tạo <a class="gh-sync-link" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Fine-grained token</a> cấp quyền <code>Gists: Read and write</code>.') + ' Token chỉ lưu trên trình duyệt này, không đưa lên GitHub.</p>',
      '  </div>',
      isRepo ? [
        '  <div class="gh-sync-field is-full">',
        '    <label class="gh-sync-label" for="gh-sync-repo">Repository (owner/ten-repo — nên dùng repo Private)</label>',
        '    <input id="gh-sync-repo" class="gh-sync-input" type="text" value="' + escHtml(cfg.repo) + '" placeholder="vd: khiethuuich-pixel/hop-tham-data" autocomplete="off" spellcheck="false" />',
        '  </div>',
        '  <div class="gh-sync-field">',
        '    <label class="gh-sync-label" for="gh-sync-branch">Nhánh (Branch)</label>',
        '    <input id="gh-sync-branch" class="gh-sync-input" type="text" value="' + escHtml(cfg.branch) + '" placeholder="main" autocomplete="off" spellcheck="false" />',
        '  </div>',
        '  <div class="gh-sync-field">',
        '    <label class="gh-sync-label" for="gh-sync-path">Đường dẫn file JSON</label>',
        '    <input id="gh-sync-path" class="gh-sync-input" type="text" value="' + escHtml(cfg.path) + '" placeholder="saved-charts.json" autocomplete="off" spellcheck="false" />',
        '  </div>',
        '  <div class="gh-sync-field is-full" id="gh-sync-repo-notice">' + (isCurrentPublicRepo
          ? '<div class="gh-sync-warn">⚠ Repo <strong>khiethuuich-pixel/hop-tham-bat-tu</strong> đang <strong>PUBLIC</strong>: mọi người trên Internet đều có thể đọc danh sách lá số của bạn, và mỗi lần lưu vào nhánh <code>main</code> sẽ kích hoạt rebuild GitHub Pages. Nên dùng Secret Gist hoặc tạo một repo Private riêng.</div>'
          : '<p class="gh-sync-hint">Mẹo: tạo một repo <strong>Private</strong> riêng để giữ riêng tư ngày sinh và ghi chú lá số, đồng thời không làm rebuild trang GitHub Pages mỗi lần lưu.</p>') + '</div>',
      ].join('\n') : [
        '  <div class="gh-sync-field">',
        '    <label class="gh-sync-label" for="gh-sync-gist-id">Gist ID / URL (trống = tự tạo mới)</label>',
        '    <input id="gh-sync-gist-id" class="gh-sync-input" type="text" value="' + escHtml(cfg.gistId) + '" placeholder="Tự tạo ở lần đồng bộ đầu" autocomplete="off" spellcheck="false" />',
        '  </div>',
        '  <div class="gh-sync-field">',
        '    <label class="gh-sync-label" for="gh-sync-gist-file">Tên file trong Gist</label>',
        '    <input id="gh-sync-gist-file" class="gh-sync-input" type="text" value="' + escHtml(cfg.gistFilename) + '" placeholder="hop-tham-saved-charts.json" autocomplete="off" spellcheck="false" />',
        '  </div>',
        '  <div class="gh-sync-field is-full"><p class="gh-sync-hint">Secret Gist có đường dẫn bí mật, không hiện công khai trên trang cá nhân GitHub và không kích hoạt rebuild web. Dán cùng Gist ID này trên điện thoại/máy khác để đồng bộ 2 chiều.</p></div>',
      ].join('\n'),
      '</div>',
      '<label class="gh-sync-check"><input type="checkbox" id="gh-sync-auto"' + (cfg.autoSync !== false ? ' checked' : '') + ' /> Tự động đồng bộ lên GitHub mỗi khi lưu, sửa hoặc xóa lá số</label>',
      '<div class="gh-sync-foot">',
      '  <div class="gh-sync-actions">',
      '    <button type="button" class="btn btn-primary gh-sync-btn-sm" id="gh-sync-save-connect">Lưu cấu hình &amp; Đồng bộ</button>',
      cfg.gistId && !isRepo ? '    <button type="button" class="btn gh-sync-btn-sm" id="gh-sync-copy-gist">Copy Gist ID</button>' : '',
      '  </div>',
      '  <div class="gh-sync-actions">',
      cfg.enabled ? '    <button type="button" class="btn gh-sync-btn-sm" id="gh-sync-disconnect">Ngắt kết nối</button>' : '',
      '    <a class="gh-sync-link" id="gh-sync-remote-link" href="#" target="_blank" rel="noopener noreferrer" hidden>Mở trên GitHub ↗</a>',
      '  </div>',
      '</div>',
    ].join('\n');

    panel.querySelectorAll('input[name="gh-sync-mode"]').forEach(function (radio) {
      radio.addEventListener('change', function () {
        readDraftFromPanel(panel);
        renderPanelBody(box);
      });
    });

    panel.querySelector('#gh-sync-toggle-tok')?.addEventListener('click', function () {
      readDraftFromPanel(panel);
      runtimeState.showToken = !runtimeState.showToken;
      renderPanelBody(box);
    });

    panel.querySelector('#gh-sync-repo')?.addEventListener('input', function (ev) {
      var notice = panel.querySelector('#gh-sync-repo-notice');
      if (!notice) return;
      var normalized = String(ev.target.value || '').trim()
        .replace(/^https?:\/\/github\.com\//i, '')
        .replace(/\.git$/i, '')
        .replace(/^\/+|\/+$/g, '')
        .toLowerCase();
      notice.innerHTML = normalized === 'khiethuuich-pixel/hop-tham-bat-tu'
        ? '<div class="gh-sync-warn">⚠ Repo <strong>khiethuuich-pixel/hop-tham-bat-tu</strong> đang <strong>PUBLIC</strong>: mọi người trên Internet đều có thể đọc danh sách lá số của bạn, và mỗi lần lưu vào nhánh <code>main</code> sẽ kích hoạt rebuild GitHub Pages. Nên dùng Secret Gist hoặc tạo một repo Private riêng.</div>'
        : '<p class="gh-sync-hint">Mẹo: tạo một repo <strong>Private</strong> riêng để giữ riêng tư ngày sinh và ghi chú lá số, đồng thời không làm rebuild trang GitHub Pages mỗi lần lưu.</p>';
    });

    panel.querySelector('#gh-sync-copy-gist')?.addEventListener('click', function (ev) {
      var btn = ev.currentTarget;
      var gid = panel.querySelector('#gh-sync-gist-id')?.value?.trim() || loadConfig().gistId;
      if (!gid) return;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(gid).then(function () {
          btn.textContent = '✓ Đã copy';
          setTimeout(function () { btn.textContent = 'Copy Gist ID'; }, 1600);
        }).catch(function () {});
      }
    });

    panel.querySelector('#gh-sync-save-connect')?.addEventListener('click', async function () {
      var draft = sanitizeConfig(readDraftFromPanel(panel));
      if (!draft.token) {
        setStatus('error', 'Vui lòng nhập GitHub Personal Access Token.');
        return;
      }
      if (draft.mode === 'repo' && !validateRepoSlug(draft.repo)) {
        setStatus('error', 'Vui lòng nhập Repo đúng dạng owner/ten-repo.');
        return;
      }
      draft.enabled = true;
      saveConfig(draft);
      runtimeState.draftConfig = Object.assign({}, draft);
      var res = await runSync({ config: draft, reason: 'connect' });
      if (res && res.ok) {
        runtimeState.draftConfig = loadConfig();
        renderPanelBody(box);
      }
      updateStatusIndicators();
    });

    panel.querySelector('#gh-sync-disconnect')?.addEventListener('click', function () {
      var next = Object.assign({}, DEFAULT_CONFIG, { mode: loadConfig().mode });
      saveConfig(next);
      lsRemove(META_KEY);
      runtimeState.draftConfig = Object.assign({}, next);
      setStatus('idle', 'Đã ngắt kết nối & xóa token khỏi trình duyệt này.', {
        lastSyncAt: '',
        lastUrl: '',
        isPublicWarning: false,
      });
      renderPanelBody(box);
    });

    updateStatusIndicators();
  }

  function injectLibraryPanel() {
    var lib = document.querySelector('[data-testid="saved-charts-library"]');
    if (!lib || lib.querySelector('#gh-sync-box')) return;

    var cfg = loadConfig();
    var box = document.createElement('div');
    box.id = 'gh-sync-box';
    box.className = 'gh-sync-box';
    box.innerHTML = [
      '<div class="gh-sync-bar">',
      '  <div class="gh-sync-status-wrap">',
      '    <span class="gh-sync-dot" id="gh-sync-dot" aria-hidden="true"></span>',
      '    <span class="gh-sync-status-text" id="gh-sync-status-text"></span>',
      '  </div>',
      '  <div class="gh-sync-actions">',
      '    <button type="button" class="btn gh-sync-btn-sm" id="gh-sync-now-btn"' + (cfg.token ? '' : ' disabled') + '>↻ Đồng bộ</button>',
      '    <button type="button" class="btn gh-sync-btn-sm" id="gh-sync-config-btn">⚙ GitHub</button>',
      '  </div>',
      '</div>',
      '<div class="gh-sync-panel" id="gh-sync-panel" hidden></div>',
    ].join('\n');

    var list = lib.querySelector('#saved-lib-list-container');
    if (list) lib.insertBefore(box, list);
    else lib.appendChild(box);

    box.querySelector('#gh-sync-config-btn')?.addEventListener('click', function () {
      runtimeState.panelOpen = !runtimeState.panelOpen;
      if (runtimeState.panelOpen && !runtimeState.draftConfig) {
        runtimeState.draftConfig = loadConfig();
      }
      renderPanelBody(box);
    });

    box.querySelector('#gh-sync-now-btn')?.addEventListener('click', function () {
      runSync({ reason: 'manual' });
    });

    renderPanelBody(box);
    updateStatusIndicators();

    // Auto-pull latest remote state when opening the library modal
    if (cfg.enabled && isConfigured(cfg) && !syncInFlight && !pushTimer) {
      runSync({ reason: 'pull', silent: true });
    }
  }

  function injectSaveModalHint() {
    var form = document.querySelector('[data-testid="save-chart-modal-form"]');
    if (!form || form.querySelector('#gh-save-modal-hint')) return;

    var pill = document.createElement('div');
    pill.id = 'gh-save-modal-hint';
    pill.className = 'gh-save-hint-pill';
    pill.innerHTML = '<span class="gh-sync-dot" aria-hidden="true"></span><span class="gh-save-hint-text"></span>';

    var actions = form.querySelector('.save-chart-actions');
    if (actions) form.insertBefore(pill, actions);
    else form.appendChild(pill);
    updateStatusIndicators();
  }

  function observeUi() {
    injectStyles();
    function tick() {
      injectLibraryPanel();
      injectSaveModalHint();
    }
    var mo = new MutationObserver(tick);
    mo.observe(document.documentElement, { childList: true, subtree: true });
    tick();

    // Silent pull once on page load if already configured
    if (!initialPullDone) {
      initialPullDone = true;
      var cfg = loadConfig();
      if (cfg.enabled && cfg.autoSync && isConfigured(cfg)) {
        setTimeout(function () {
          runSync({ reason: 'pull', silent: true });
        }, 700);
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', observeUi);
  } else {
    observeUi();
  }

  // Expose tiny handle for debugging/verification
  root.HopThamGitHubSync = {
    getConfig: loadConfig,
    syncNow: function () { return runSync({ reason: 'manual' }); },
    getState: function () { return Object.assign({}, runtimeState); },
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
