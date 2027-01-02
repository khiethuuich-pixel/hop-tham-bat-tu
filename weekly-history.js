/* Weekly History ("Quẻ tuần này") for Hợp Tham Bát Tự
 *
 * - Automatically logs readings/hexagrams viewed on the board into localStorage
 *   ("pgl-weekly-views-v1", max 100 entries, pruned after 35 days).
 * - Merges viewed history with saved charts ("pgl-saved-charts-v1", including
 *   entries synced via GitHub) for the current week (Mon 00:00 - Sun 23:59 local
 *   time) or rolling last 7 days.
 * - Exposes quick buttons in the header bar, form secondary actions, and inside
 *   the saved charts library modal.
 */
(function (root) {
  'use strict';

  var VIEWS_KEY = 'pgl-weekly-views-v1';
  var SAVED_KEY = 'pgl-saved-charts-v1';
  var MAX_VIEWS = 100;
  var RETENTION_DAYS = 35;
  var DAY_MS = 86400000;

  /* ---------------- Date & range helpers (pure) ---------------- */

  function parseMs(iso) {
    if (!iso) return 0;
    var ms = Date.parse(String(iso));
    return Number.isFinite(ms) ? ms : 0;
  }

  function getWeekBounds(nowInput) {
    var now = nowInput instanceof Date ? new Date(nowInput.getTime()) : new Date(nowInput || Date.now());
    var start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    // Monday = 0, Tuesday = 1, ..., Sunday = 6
    var dow = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - dow);
    var end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6, 23, 59, 59, 999);
    return { startMs: start.getTime(), endMs: end.getTime(), startDate: start, endDate: end };
  }

  function getRolling7DaysBounds(nowInput) {
    var now = nowInput instanceof Date ? new Date(nowInput.getTime()) : new Date(nowInput || Date.now());
    var endMs = now.getTime();
    var startMs = endMs - 7 * DAY_MS;
    return { startMs: startMs, endMs: endMs, startDate: new Date(startMs), endDate: now };
  }

  function isInRange(iso, bounds) {
    var ms = parseMs(iso);
    return ms >= bounds.startMs && ms <= bounds.endMs;
  }

  function pruneViews(list, nowInput) {
    var nowMs = nowInput instanceof Date ? nowInput.getTime() : (typeof nowInput === 'number' ? nowInput : Date.now());
    var cutoff = nowMs - RETENTION_DAYS * DAY_MS;
    if (!Array.isArray(list)) return [];
    return list
      .filter(function (item) {
        return item && typeof item === 'object' && typeof item.id === 'string' && item.input && typeof item.input === 'object' && parseMs(item.viewedAt) >= cutoff;
      })
      .sort(function (a, b) { return parseMs(b.viewedAt) - parseMs(a.viewedAt); })
      .slice(0, MAX_VIEWS);
  }

  function normalizeText(s) {
    return String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[đĐ]/g, 'd')
      .toLowerCase()
      .trim();
  }

  function normalizeGender(g) {
    var t = String(g || '').trim();
    if (!t) return 'nam';
    if (t.indexOf('坤') >= 0 || t.indexOf('女') >= 0) return 'nu';
    if (t.indexOf('乾') >= 0 || t.indexOf('男') >= 0) return 'nam';
    var n = normalizeText(t);
    return (n === 'nu' || n === 'female' || n === 'f' || n.indexOf('nu ') === 0 || n.indexOf('nu(') === 0 || n.indexOf('khon tao') >= 0 || n === 'khon') ? 'nu' : 'nam';
  }

  function makeBaseSignature(input) {
    var inp = input || {};
    return [
      normalizeText(inp.ho),
      normalizeText(inp.ten),
      normalizeGender(inp.gender),
      String(inp.dateStr || '').trim(),
      String(inp.hourStr || '').trim(),
      String(inp.castDateStr || '').trim(),
      String(inp.castTimeStr || '').trim(),
    ].join('|');
  }

  function makeViewSignature(input, hexInfo) {
    var base = makeBaseSignature(input);
    var hexKey = hexInfo && (Number.isInteger(hexInfo.hexNum) || Number.isInteger(hexInfo.hexIdx))
      ? ('h' + (Number.isInteger(hexInfo.hexNum) ? hexInfo.hexNum : ('i' + hexInfo.hexIdx)))
      : (hexInfo && hexInfo.hexNameVi ? normalizeText(hexInfo.hexNameVi) : '');
    return base + '|' + hexKey;
  }

  function recordViewInList(list, entry, nowIso) {
    var ts = nowIso || new Date().toISOString();
    var pruned = pruneViews(list, parseMs(ts) || Date.now());
    var sig = makeViewSignature(entry.input, entry.divination);
    var idx = pruned.findIndex(function (x) { return x.signature === sig; });
    var existing = idx >= 0 ? pruned[idx] : null;
    var next = {
      id: existing ? existing.id : ('view-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7)),
      signature: sig,
      baseSignature: makeBaseSignature(entry.input),
      viewedAt: ts,
      firstViewedAt: existing ? (existing.firstViewedAt || existing.viewedAt) : ts,
      viewCount: existing ? (Number(existing.viewCount) || 1) + 1 : 1,
      dayMasterZh: String(entry.dayMasterZh || (existing && existing.dayMasterZh) || '').trim(),
      pillarsZh: String(entry.pillarsZh || (existing && existing.pillarsZh) || '').trim(),
      input: Object.assign({}, entry.input || {}, { gender: normalizeGender(entry.input && entry.input.gender) }),
      divination: entry.divination ? Object.assign({}, entry.divination) : (existing ? existing.divination : null),
    };
    return pruneViews([next].concat(pruned.filter(function (_, i) { return i !== idx; })), parseMs(ts) || Date.now());
  }

  function buildWeeklyEntries(views, savedCharts, rangeMode, sourceFilter, nowInput) {
    var bounds = rangeMode === '7d' ? getRolling7DaysBounds(nowInput) : getWeekBounds(nowInput);
    var savedList = Array.isArray(savedCharts) ? savedCharts : [];
    var savedByBaseSig = {};
    var savedById = {};
    savedList.forEach(function (rec) {
      if (!rec || typeof rec !== 'object' || !rec.id || !rec.input) return;
      savedById[rec.id] = rec;
      var bs = rec.signature || makeBaseSignature(rec.input);
      if (!savedByBaseSig[bs] || parseMs(rec.updatedAt || rec.savedAt) > parseMs(savedByBaseSig[bs].updatedAt || savedByBaseSig[bs].savedAt)) {
        savedByBaseSig[bs] = rec;
      }
    });

    var combined = [];
    var coveredSavedIds = {};

    // 1. Add viewed entries inside range
    pruneViews(views, nowInput).forEach(function (v) {
      if (!isInRange(v.viewedAt, bounds)) return;
      var matchedSaved = savedByBaseSig[v.baseSignature] || null;
      if (matchedSaved) coveredSavedIds[matchedSaved.id] = true;
      combined.push({
        key: 'v:' + v.id,
        kind: matchedSaved ? 'saved' : 'viewed',
        viewId: v.id,
        savedId: matchedSaved ? matchedSaved.id : null,
        timestamp: matchedSaved && parseMs(matchedSaved.updatedAt || matchedSaved.savedAt) > parseMs(v.viewedAt)
          ? (matchedSaved.updatedAt || matchedSaved.savedAt)
          : v.viewedAt,
        viewedAt: v.viewedAt,
        viewCount: Number(v.viewCount) || 1,
        title: matchedSaved ? (matchedSaved.title || '') : '',
        prediction: matchedSaved ? (matchedSaved.prediction || '') : '',
        outcome: matchedSaved ? (matchedSaved.outcome || '') : '',
        dayMasterZh: (matchedSaved && matchedSaved.dayMasterZh) || v.dayMasterZh || '',
        pillarsZh: (matchedSaved && matchedSaved.pillarsZh) || v.pillarsZh || '',
        input: (matchedSaved && matchedSaved.input) || v.input,
        divination: v.divination || (matchedSaved && matchedSaved.divination) || null,
        rawSaved: matchedSaved || null,
        rawView: v,
      });
    });

    // 2. Add saved entries updated/saved in range that weren't already covered by a view
    savedList.forEach(function (rec) {
      if (!rec || typeof rec !== 'object' || !rec.id || !rec.input) return;
      if (coveredSavedIds[rec.id]) return;
      var ts = rec.updatedAt || rec.savedAt || '';
      if (!isInRange(ts, bounds)) return;
      combined.push({
        key: 's:' + rec.id,
        kind: 'saved',
        viewId: null,
        savedId: rec.id,
        timestamp: ts,
        viewedAt: '',
        viewCount: 0,
        title: rec.title || '',
        prediction: rec.prediction || '',
        outcome: rec.outcome || '',
        dayMasterZh: rec.dayMasterZh || '',
        pillarsZh: rec.pillarsZh || '',
        input: rec.input,
        divination: rec.divination || null,
        rawSaved: rec,
        rawView: null,
      });
    });

    combined.sort(function (a, b) {
      return parseMs(b.timestamp) - parseMs(a.timestamp);
    });

    var filtered = combined.filter(function (item) {
      if (sourceFilter === 'saved') return item.kind === 'saved';
      if (sourceFilter === 'viewed') return item.kind === 'viewed';
      return true;
    });

    return {
      bounds: bounds,
      all: combined,
      items: filtered,
      savedCount: combined.filter(function (x) { return x.kind === 'saved'; }).length,
      unsavedCount: combined.filter(function (x) { return x.kind === 'viewed'; }).length,
    };
  }

  function parseHexFromDomText(viText, zhText, yaoText) {
    var vi = String(viText || '').trim();
    var zh = String(zhText || '').trim();
    var yao = String(yaoText || '').trim();
    if (!vi && !zh) return null;
    var numMatch = vi.match(/(?:Quẻ|Que|#|\b)\s*(\d{1,2})\b/i);
    var hexNum = numMatch ? Number(numMatch[1]) : null;
    if (hexNum !== null && (hexNum < 1 || hexNum > 64)) hexNum = null;
    return {
      hexNum: hexNum,
      hexNameVi: vi,
      hexNameZh: zh,
      yaoText: yao,
    };
  }

  var core = {
    VIEWS_KEY: VIEWS_KEY,
    SAVED_KEY: SAVED_KEY,
    getWeekBounds: getWeekBounds,
    getRolling7DaysBounds: getRolling7DaysBounds,
    isInRange: isInRange,
    pruneViews: pruneViews,
    makeBaseSignature: makeBaseSignature,
    makeViewSignature: makeViewSignature,
    recordViewInList: recordViewInList,
    buildWeeklyEntries: buildWeeklyEntries,
    parseHexFromDomText: parseHexFromDomText,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = core;
  }
  root.HopThamWeeklyCore = core;

  /* ---------------- Browser runtime & UI integration ---------------- */

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  var uiState = {
    range: 'week', // 'week' | '7d'
    filter: 'all', // 'all' | 'saved' | 'viewed'
    confirmClearAll: false,
    confirmDeleteId: null,
    activeView: 'form',
    recordTimer: null,
  };

  function safeParse(raw, fallback) {
    if (!raw || typeof raw !== 'string') return fallback;
    try {
      var v = JSON.parse(raw);
      return v === null || v === undefined ? fallback : v;
    } catch (_) {
      return fallback;
    }
  }

  function readViews() {
    try {
      return pruneViews(safeParse(window.localStorage.getItem(VIEWS_KEY), []));
    } catch (_) {
      return [];
    }
  }

  function writeViews(list) {
    try {
      window.localStorage.setItem(VIEWS_KEY, JSON.stringify(pruneViews(list)));
    } catch (_) {}
  }

  function readSaved() {
    try {
      var arr = safeParse(window.localStorage.getItem(SAVED_KEY), []);
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function esc(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtDateVi(dateStr) {
    var m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? (m[3] + '/' + m[2] + '/' + m[1]) : String(dateStr || '');
  }

  function fmtDateShort(date) {
    var d = date instanceof Date ? date : new Date(date);
    if (!Number.isFinite(d.getTime())) return '';
    return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0');
  }

  function fmtTimestampVi(iso) {
    var ms = parseMs(iso);
    if (!ms) return '';
    var d = new Date(ms);
    var days = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    return days[d.getDay()] + ' ' + fmtDateShort(d) + ' · ' + hh + ':' + mm;
  }

  function isOnBoardView() {
    if (uiState.activeView === 'tab7') return true;
    var tab7 = document.getElementById('tab7-container') || document.getElementById('tab-7');
    if (tab7 && !tab7.hidden) return true;
    return false;
  }

  function captureCurrentHexInfo() {
    var viEl = document.querySelector('.bt7-hex-title-vi');
    var zhEl = document.querySelector('.bt7-hex-title-zh');
    var yaoEl = document.querySelector('.bt7-hex-yao-pill');
    var info = parseHexFromDomText(
      viEl ? viEl.textContent : '',
      zhEl ? zhEl.textContent : '',
      yaoEl ? yaoEl.textContent : ''
    );

    // Match option inside #divHexSelect so we can restore exact hexIdx later
    var sel = document.getElementById('divHexSelect');
    if (sel && sel.options && sel.options.length > 1) {
      var selectedVal = sel.value;
      var matchedIdx = null;
      if (selectedVal !== 'random' && /^\d+$/.test(selectedVal)) {
        matchedIdx = Number(selectedVal);
      } else if (info && (info.hexNum || info.hexNameZh || info.hexNameVi)) {
        for (var i = 1; i < sel.options.length; i++) {
          var optText = sel.options[i].text || '';
          var optVal = sel.options[i].value;
          if (!/^\d+$/.test(optVal)) continue;
          if (info.hexNameZh && optText.indexOf(info.hexNameZh) >= 0) {
            matchedIdx = Number(optVal);
            break;
          }
          if (info.hexNum !== null && new RegExp('(?:Quẻ|Que|#|^)\\s*' + info.hexNum + '\\b', 'i').test(optText)) {
            matchedIdx = Number(optVal);
            break;
          }
        }
      }
      if (matchedIdx !== null) {
        info = Object.assign({}, info || {}, { hexIdx: matchedIdx });
        if (!info.hexNameVi && sel.options[matchedIdx + 1]) {
          info.hexNameVi = sel.options[matchedIdx + 1].text || '';
        }
      }
    }
    return info;
  }

  function captureCurrentReading() {
    if (!isOnBoardView()) return;
    var reading = window.__PGL_CURRENT_READING__;
    var formInput = window.__PGL_CURRENT_FORM_INPUT__;
    if (!reading || !formInput || typeof formInput !== 'object') return;
    // Skip if form doesn't even have a birth or cast date
    if (!formInput.dateStr && !formInput.castDateStr) return;

    var pillars = Array.isArray(reading.bazi && reading.bazi.pillars_ymdh) ? reading.bazi.pillars_ymdh : [];
    var dm = pillars[2] ? ((pillars[2].s || '') + (pillars[2].b || '')) : '';
    var pStr = pillars.map(function (p) { return (p.s || '') + (p.b || ''); }).join(' ');
    var div = captureCurrentHexInfo();

    var next = recordViewInList(readViews(), {
      input: formInput,
      dayMasterZh: dm,
      pillarsZh: pStr,
      divination: div,
    });
    writeViews(next);
    updateButtonBadges();
  }

  function scheduleCapture() {
    if (uiState.recordTimer) clearTimeout(uiState.recordTimer);
    uiState.recordTimer = setTimeout(function () {
      uiState.recordTimer = null;
      captureCurrentReading();
    }, 260);
  }

  /* ---------------- Restoring a chart/hexagram ---------------- */

  function setFieldValue(id, value, fireEvents) {
    var el = document.getElementById(id);
    if (!el || value === undefined || value === null) return;
    if (el.type === 'checkbox') {
      el.checked = !!value;
    } else {
      var strVal = String(value);
      var proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, strVal);
      else el.value = strVal;
    }
    if (fireEvents) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function resolveHexOptionValue(div) {
    var sel = document.getElementById('divHexSelect');
    if (!sel || !div) return null;
    if (Number.isInteger(div.hexIdx)) {
      var idxStr = String(div.hexIdx);
      for (var i = 0; i < sel.options.length; i++) {
        if (sel.options[i].value === idxStr) return idxStr;
      }
    }
    for (var j = 1; j < sel.options.length; j++) {
      var t = sel.options[j].text || '';
      if (div.hexNameZh && t.indexOf(div.hexNameZh) >= 0) return sel.options[j].value;
      if (Number.isInteger(div.hexNum) && new RegExp('(?:Quẻ|Que|#|^)\\s*' + div.hexNum + '\\b', 'i').test(t)) {
        return sel.options[j].value;
      }
    }
    return null;
  }

  function applyEntryToForm(entry) {
    var inp = entry && entry.input ? entry.input : null;
    if (!inp) return;
    var fields = [
      'hoInput', 'tenInput', 'baziMode', 'dateStr', 'hourStr',
      'gender', 'tzHours', 'dstMinutes', 'longitudeDeg', 'nightZiMode',
      'pillarsSpec', 'order', 'dayunSpec', 'luuNienSpec', 'targetYear',
      'quyTucOverride', 'castTzHours', 'huoshiSpec', 'guirenTable',
      'ziRollover', 'domain', 'difenSpec', 'xlrLunarMonth', 'xlrLunarDay',
      'xlrHourSpec', 'xlrIsLeap', 'questionTitle',
    ];
    var map = {
      hoInput: inp.ho,
      tenInput: inp.ten,
      baziMode: inp.baziMode,
      dateStr: inp.dateStr,
      hourStr: inp.hourStr,
      gender: normalizeGender(inp.gender),
      tzHours: inp.tzHours,
      dstMinutes: inp.dstMinutes,
      longitudeDeg: inp.longitudeDeg,
      nightZiMode: inp.nightZiMode,
      pillarsSpec: inp.pillarsSpec,
      order: inp.order,
      dayunSpec: inp.dayunSpec,
      luuNienSpec: inp.luuNienSpec,
      targetYear: inp.targetYear,
      quyTucOverride: inp.quyTucOverride,
      castTzHours: inp.castTzHours,
      huoshiSpec: inp.huoshiSpec,
      guirenTable: inp.guirenTable,
      ziRollover: inp.ziRollover,
      domain: inp.domain,
      difenSpec: inp.difenSpec,
      xlrLunarMonth: inp.xlrLunarMonth,
      xlrLunarDay: inp.xlrLunarDay,
      xlrHourSpec: inp.xlrHourSpec,
      xlrIsLeap: inp.xlrIsLeap,
      questionTitle: inp.questionTitle,
    };
    fields.forEach(function (id) {
      if (map[id] !== undefined && map[id] !== null) setFieldValue(id, map[id], false);
    });
    if (inp.baoVeOverride !== undefined && inp.baoVeOverride !== null) {
      setFieldValue('baoVeOverride', Array.isArray(inp.baoVeOverride) ? inp.baoVeOverride.join(',') : inp.baoVeOverride, false);
    }
    // Fire events on castDateStr/castTimeStr so index.html sets castTimeManual=true and keeps exact cast time!
    if (inp.castDateStr) setFieldValue('castDateStr', inp.castDateStr, true);
    if (inp.castTimeStr) setFieldValue('castTimeStr', inp.castTimeStr, true);
    if (inp.castDateStr && inp.castTimeStr) {
      setFieldValue('castDatetimeStr', inp.castDateStr + ' ' + inp.castTimeStr, false);
    }
    var hexVal = resolveHexOptionValue(entry.divination);
    if (hexVal !== null) {
      setFieldValue('divHexSelect', hexVal, true);
    }
  }

  function openSavedRecordViaLibrary(savedId) {
    var detailDlg = document.getElementById('detail-dialog');
    var loadBtn = document.getElementById('btn-load-json') || document.getElementById('btn-form-load');
    if (!loadBtn) return false;
    loadBtn.click();
    var tries = 0;
    function tryClick() {
      tries++;
      var openBtn = document.querySelector('[data-saved-lib-open="' + savedId.replace(/"/g, '\\"') + '"]');
      if (openBtn) {
        openBtn.click();
        return;
      }
      if (tries < 6) setTimeout(tryClick, 40);
      else if (detailDlg && detailDlg.open) detailDlg.close();
    }
    setTimeout(tryClick, 25);
    return true;
  }

  function openEntry(entry, alsoSaveModal) {
    closeWeeklyDialog();
    if (entry.kind === 'saved' && entry.savedId && !alsoSaveModal) {
      if (openSavedRecordViaLibrary(entry.savedId)) return;
    }
    applyEntryToForm(entry);
    var submitBtn = document.querySelector('[data-testid="btn-submit-bazi"]');
    if (submitBtn) {
      submitBtn.click();
    }
    if (alsoSaveModal) {
      setTimeout(function () {
        var saveBtn = document.getElementById('btn-save-json') || document.getElementById('btn-form-save');
        if (saveBtn) saveBtn.click();
      }, 180);
    }
  }

  /* ---------------- Styles ---------------- */

  function injectStyles() {
    if (document.getElementById('weekly-history-css')) return;
    var style = document.createElement('style');
    style.id = 'weekly-history-css';
    style.textContent = [
      '.wh-badge{display:inline-flex;align-items:center;justify-content:center;min-width:1.15rem;height:1.15rem;padding:0 .32rem;border-radius:999px;background:var(--accent);color:#fff;font-size:.7rem;font-weight:700;line-height:1;margin-left:.25rem}',
      '.wh-badge[hidden]{display:none}',
      'dialog#weekly-history-dialog{width:min(740px,94vw);max-height:88vh;border:1px solid var(--border-strong);border-radius:var(--radius-md);background:var(--bg-surface);color:var(--fg-primary);padding:0;box-shadow:0 20px 50px rgba(0,0,0,.28)}',
      'dialog#weekly-history-dialog::backdrop{background:#0a0f189e}',
      '.wh-wrap{display:flex;flex-direction:column;gap:.75rem}',
      '.wh-toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem}',
      '.wh-pills{display:flex;flex-wrap:wrap;gap:.35rem;align-items:center}',
      '.wh-pill{border:1px solid var(--border-strong);border-radius:999px;background:var(--bg-subtle);color:var(--fg-secondary);padding:.28rem .68rem;font-size:.78rem;font-weight:600;cursor:pointer;font-family:inherit}',
      '.wh-pill:hover{border-color:var(--accent);color:var(--fg-primary)}',
      '.wh-pill.is-active{background:var(--accent);border-color:var(--accent);color:#fff}',
      '.wh-subbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.45rem;font-size:.78rem;color:var(--fg-muted)}',
      '.wh-list{display:flex;flex-direction:column;gap:.55rem;max-height:min(54vh,460px);overflow-y:auto;padding-right:.15rem}',
      '.wh-card{border:1px solid var(--border-color);border-radius:var(--radius-md);background:var(--bg-subtle);padding:.7rem .85rem;display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:.65rem}',
      '.wh-card-main{display:flex;flex-direction:column;gap:.3rem;min-width:0;flex:1 1 260px}',
      '.wh-card-head{display:flex;flex-wrap:wrap;align-items:center;gap:.35rem}',
      '.wh-card-title{font-size:.92rem;font-weight:700;color:var(--fg-primary)}',
      '.wh-tag{display:inline-flex;align-items:center;padding:.12rem .48rem;border-radius:999px;font-size:.71rem;font-weight:700;border:1px solid var(--border-color);background:var(--bg-surface);color:var(--fg-secondary)}',
      '.wh-tag.is-saved{border-color:#16a34a66;color:#15803d;background:#dcfce7}',
      '[data-color-scheme="dark"] .wh-tag.is-saved{color:#86efac;background:#052e1688;border-color:#16a34a88}',
      '.wh-tag.is-viewed{color:var(--fg-secondary)}',
      '.wh-tag.is-accent{border-color:var(--accent);color:var(--accent)}',
      '.wh-tag.is-gold{border-color:#b4530966;color:#92400e;background:#fef3c7}',
      '[data-color-scheme="dark"] .wh-tag.is-gold{color:#fcd34d;background:#451a0366;border-color:#d9770688}',
      '.wh-meta{display:flex;flex-wrap:wrap;gap:.35rem .85rem;font-size:.78rem;color:var(--fg-secondary)}',
      '.wh-meta strong{color:var(--fg-primary)}',
      '.wh-note{font-size:.77rem;color:var(--fg-muted);line-height:1.35}',
      '.wh-actions{display:flex;flex-wrap:wrap;align-items:center;gap:.35rem;flex-shrink:0}',
      '.wh-empty{text-align:center;border:1px dashed var(--border-strong);border-radius:var(--radius-md);background:var(--bg-subtle);padding:1.8rem 1rem;display:flex;flex-direction:column;align-items:center;gap:.45rem}',
      '.wh-empty-title{font-size:.94rem;font-weight:700;color:var(--fg-primary)}',
      '.wh-empty-hint{font-size:.8rem;color:var(--fg-muted);max-width:420px;line-height:1.45}',
      '.wh-foot{border-top:1px solid var(--border-color);padding-top:.6rem;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem}',
      '.wh-btn-sm{padding:.3rem .65rem !important;font-size:.78rem !important}',
    ].join('\n');
    document.head.appendChild(style);
  }

  /* ---------------- Dialog & rendering ---------------- */

  var currentItemsMap = {};

  function getWeekTotalCount() {
    return buildWeeklyEntries(readViews(), readSaved(), 'week', 'all').all.length;
  }

  function updateButtonBadges() {
    var count = getWeekTotalCount();
    var nextText = count > 0 ? (count > 99 ? '99+' : String(count)) : '';
    var nextHidden = count <= 0;
    ['wh-badge-top', 'wh-badge-form', 'wh-badge-lib'].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      if (el.textContent !== nextText) el.textContent = nextText;
      if (el.hidden !== nextHidden) el.hidden = nextHidden;
    });
  }

  function ensureDialog() {
    var dlg = document.getElementById('weekly-history-dialog');
    if (dlg) return dlg;
    dlg = document.createElement('dialog');
    dlg.id = 'weekly-history-dialog';
    dlg.className = 'pgl-dialog';
    dlg.setAttribute('aria-labelledby', 'weekly-history-title');
    dlg.innerHTML = [
      '<div class="dialog-inner">',
      '  <div class="dialog-hdr">',
      '    <h2 id="weekly-history-title">📅 Quẻ &amp; lá số trong tuần</h2>',
      '    <form method="dialog"><button type="submit" class="btn">Đóng</button></form>',
      '  </div>',
      '  <div id="weekly-history-body"></div>',
      '</div>',
    ].join('\n');
    dlg.addEventListener('click', function (ev) {
      if (ev.target === dlg) dlg.close();
    });
    document.body.appendChild(dlg);
    return dlg;
  }

  function closeWeeklyDialog() {
    var dlg = document.getElementById('weekly-history-dialog');
    if (dlg && dlg.open) dlg.close();
  }

  function formatHexLabel(div) {
    if (!div) return '';
    var parts = [];
    if (div.hexNameVi) parts.push(div.hexNameVi);
    else if (Number.isInteger(div.hexNum)) parts.push('Quẻ ' + div.hexNum);
    if (div.hexNameZh && (!div.hexNameVi || div.hexNameVi.indexOf(div.hexNameZh) < 0)) parts.push(div.hexNameZh);
    if (div.yaoText) parts.push(div.yaoText);
    else if (Number.isInteger(div.yaoNum)) parts.push('Hào ' + div.yaoNum);
    return parts.join(' · ');
  }

  function renderDialogBody() {
    var body = document.getElementById('weekly-history-body');
    if (!body) return;
    var data = buildWeeklyEntries(readViews(), readSaved(), uiState.range, uiState.filter);
    var rangeLabel = uiState.range === '7d'
      ? ('7 ngày qua (' + fmtDateShort(data.bounds.startDate) + ' – ' + fmtDateShort(data.bounds.endDate) + ')')
      : ('Tuần này · T2 ' + fmtDateShort(data.bounds.startDate) + ' – CN ' + fmtDateShort(data.bounds.endDate));

    currentItemsMap = {};
    data.items.forEach(function (it) { currentItemsMap[it.key] = it; });

    var cardsHtml = data.items.length
      ? data.items.map(function (it) {
          var inp = it.input || {};
          var person = [inp.ho, inp.ten].filter(Boolean).join(' ').trim();
          var title = it.title || person || (inp.castDateStr ? ('Quẻ lúc ' + fmtDateVi(inp.castDateStr) + (inp.castTimeStr ? ' ' + inp.castTimeStr : '')) : ('Lá số ' + fmtDateVi(inp.dateStr)));
          var hexLabel = formatHexLabel(it.divination);
          var birthStr = inp.dateStr ? (fmtDateVi(inp.dateStr) + (inp.hourStr ? ' · ' + inp.hourStr : '')) : '';
          var castStr = inp.castDateStr ? (fmtDateVi(inp.castDateStr) + (inp.castTimeStr ? ' · ' + inp.castTimeStr : '')) : '';
          var timeStr = fmtTimestampVi(it.timestamp);
          var isConfirmDel = uiState.confirmDeleteId && uiState.confirmDeleteId === it.viewId;

          return [
            '<div class="wh-card" data-wh-key="' + esc(it.key) + '">',
            '  <div class="wh-card-main">',
            '    <div class="wh-card-head">',
            '      <span class="wh-card-title">' + esc(title) + '</span>',
            '      <span class="wh-tag ' + (it.kind === 'saved' ? 'is-saved' : 'is-viewed') + '">' + (it.kind === 'saved' ? 'Đã lưu' : 'Đã xem') + '</span>',
            it.viewCount > 1 ? ('      <span class="wh-tag">×' + it.viewCount + '</span>') : '',
            it.dayMasterZh ? ('      <span class="wh-tag is-accent">' + esc(it.dayMasterZh) + '</span>') : '',
            hexLabel ? ('      <span class="wh-tag is-gold">' + esc(hexLabel) + '</span>') : '',
            '    </div>',
            '    <div class="wh-meta">',
            birthStr ? ('      <span>Sinh: <strong>' + esc(birthStr) + '</strong></span>') : '',
            castStr ? ('      <span>Khởi quẻ: ' + esc(castStr) + '</span>') : '',
            it.pillarsZh ? ('      <span>' + esc(it.pillarsZh) + '</span>') : '',
            timeStr ? ('      <span>' + (it.kind === 'saved' ? 'Cập nhật: ' : 'Xem lúc: ') + esc(timeStr) + '</span>') : '',
            '    </div>',
            it.prediction ? ('    <div class="wh-note">Luận đoán: ' + esc(it.prediction.slice(0, 140)) + (it.prediction.length > 140 ? '…' : '') + '</div>') : '',
            '  </div>',
            '  <div class="wh-actions">',
            '    <button type="button" class="btn btn-primary wh-btn-sm" data-wh-open="' + esc(it.key) + '">Mở lại</button>',
            it.kind === 'viewed' ? ('    <button type="button" class="btn wh-btn-sm" data-wh-save="' + esc(it.key) + '">Lưu</button>') : '',
            it.viewId ? ('    <button type="button" class="btn wh-btn-sm" data-wh-del="' + esc(it.viewId) + '">' + (isConfirmDel ? 'Xác nhận?' : 'Xóa') + '</button>') : '',
            '  </div>',
            '</div>',
          ].join('\n');
        }).join('\n')
      : [
          '<div class="wh-empty">',
          '  <div class="wh-empty-title">Chưa có quẻ hoặc lá số nào trong khoảng thời gian này</div>',
          '  <div class="wh-empty-hint">Mỗi lần bạn lập bàn hoặc xem quẻ Dịch ở trang kết quả, lịch sử xem sẽ tự động được ghi lại tại đây để mở lại nhanh (kể cả khi chưa bấm Lưu lá số).</div>',
          '</div>',
        ].join('\n');

    var hasViews = readViews().length > 0;
    body.innerHTML = [
      '<div class="wh-wrap" data-testid="weekly-history-modal">',
      '  <div class="wh-toolbar">',
      '    <div class="wh-pills" role="group" aria-label="Khoảng thời gian">',
      '      <button type="button" class="wh-pill' + (uiState.range === 'week' ? ' is-active' : '') + '" data-wh-range="week">Tuần này (T2–CN)</button>',
      '      <button type="button" class="wh-pill' + (uiState.range === '7d' ? ' is-active' : '') + '" data-wh-range="7d">7 ngày qua</button>',
      '    </div>',
      '    <div class="wh-pills" role="group" aria-label="Lọc nguồn">',
      '      <button type="button" class="wh-pill' + (uiState.filter === 'all' ? ' is-active' : '') + '" data-wh-filter="all">Tất cả (' + data.all.length + ')</button>',
      '      <button type="button" class="wh-pill' + (uiState.filter === 'saved' ? ' is-active' : '') + '" data-wh-filter="saved">Đã lưu (' + data.savedCount + ')</button>',
      '      <button type="button" class="wh-pill' + (uiState.filter === 'viewed' ? ' is-active' : '') + '" data-wh-filter="viewed">Chưa lưu (' + data.unsavedCount + ')</button>',
      '    </div>',
      '  </div>',
      '  <div class="wh-subbar">',
      '    <span>' + esc(rangeLabel) + '</span>',
      '    <span>Hiển thị <strong>' + data.items.length + '</strong> mục</span>',
      '  </div>',
      '  <div class="wh-list">' + cardsHtml + '</div>',
      '  <div class="wh-foot">',
      '    <button type="button" class="btn wh-btn-sm" id="wh-open-library">Mở toàn bộ Thư viện</button>',
      hasViews
        ? ('    <button type="button" class="btn wh-btn-sm" id="wh-clear-views">' + (uiState.confirmClearAll ? 'Xác nhận xóa lịch sử xem?' : 'Xóa lịch sử xem') + '</button>')
        : '    <span></span>',
      '  </div>',
      '</div>',
    ].join('\n');

    body.querySelectorAll('[data-wh-range]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        uiState.range = btn.getAttribute('data-wh-range') === '7d' ? '7d' : 'week';
        uiState.confirmClearAll = false;
        uiState.confirmDeleteId = null;
        renderDialogBody();
      });
    });

    body.querySelectorAll('[data-wh-filter]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var f = btn.getAttribute('data-wh-filter');
        uiState.filter = (f === 'saved' || f === 'viewed') ? f : 'all';
        uiState.confirmClearAll = false;
        uiState.confirmDeleteId = null;
        renderDialogBody();
      });
    });

    body.querySelectorAll('[data-wh-open]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var it = currentItemsMap[btn.getAttribute('data-wh-open')];
        if (it) openEntry(it, false);
      });
    });

    body.querySelectorAll('[data-wh-save]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var it = currentItemsMap[btn.getAttribute('data-wh-save')];
        if (it) openEntry(it, true);
      });
    });

    body.querySelectorAll('[data-wh-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-wh-del');
        if (uiState.confirmDeleteId === id) {
          writeViews(readViews().filter(function (v) { return v.id !== id; }));
          uiState.confirmDeleteId = null;
          updateButtonBadges();
          renderDialogBody();
        } else {
          uiState.confirmDeleteId = id;
          renderDialogBody();
        }
      });
    });

    body.querySelector('#wh-open-library')?.addEventListener('click', function () {
      closeWeeklyDialog();
      var loadBtn = document.getElementById('btn-load-json') || document.getElementById('btn-form-load');
      if (loadBtn) loadBtn.click();
    });

    body.querySelector('#wh-clear-views')?.addEventListener('click', function () {
      if (uiState.confirmClearAll) {
        writeViews([]);
        uiState.confirmClearAll = false;
        updateButtonBadges();
        renderDialogBody();
      } else {
        uiState.confirmClearAll = true;
        renderDialogBody();
      }
    });
  }

  function openWeeklyDialog() {
    uiState.confirmClearAll = false;
    uiState.confirmDeleteId = null;
    var dlg = ensureDialog();
    renderDialogBody();
    if (!dlg.open) dlg.showModal();
  }

  /* ---------------- Inject trigger buttons ---------------- */

  function injectButtons() {
    var changed = false;

    // 1. Header button right next to #btn-load-json
    var loadTop = document.getElementById('btn-load-json');
    if (loadTop && loadTop.parentNode && !document.getElementById('btn-weekly-charts')) {
      var btnTop = document.createElement('button');
      btnTop.type = 'button';
      btnTop.className = 'btn';
      btnTop.id = 'btn-weekly-charts';
      btnTop.setAttribute('data-testid', 'btn-weekly-charts');
      btnTop.innerHTML = '<span class="btn-label">📅 Tuần này</span><span class="wh-badge" id="wh-badge-top" hidden></span>';
      btnTop.addEventListener('click', openWeeklyDialog);
      loadTop.parentNode.insertBefore(btnTop, loadTop.nextSibling);
      changed = true;
    }

    // 2. Form secondary button right next to #btn-form-load
    var loadForm = document.getElementById('btn-form-load');
    if (loadForm && loadForm.parentNode && !document.getElementById('btn-form-weekly')) {
      var btnForm = document.createElement('button');
      btnForm.type = 'button';
      btnForm.className = 'btn pgl-sec-btn';
      btnForm.id = 'btn-form-weekly';
      btnForm.innerHTML = '<span>📅 Quẻ tuần này</span><span class="wh-badge" id="wh-badge-form" hidden></span>';
      btnForm.addEventListener('click', openWeeklyDialog);
      loadForm.parentNode.insertBefore(btnForm, loadForm.nextSibling);
      changed = true;
    }

    // 3. Quick button inside Thư viện lá số modal top bar
    var libTop = document.querySelector('[data-testid="saved-charts-library"] .saved-lib-top');
    if (libTop && !document.getElementById('btn-lib-weekly')) {
      var btnLib = document.createElement('button');
      btnLib.type = 'button';
      btnLib.className = 'btn wh-btn-sm';
      btnLib.id = 'btn-lib-weekly';
      btnLib.innerHTML = '📅 Trong tuần<span class="wh-badge" id="wh-badge-lib" hidden></span>';
      btnLib.addEventListener('click', function () {
        var detailDlg = document.getElementById('detail-dialog');
        if (detailDlg && detailDlg.open) detailDlg.close();
        openWeeklyDialog();
      });
      libTop.appendChild(btnLib);
      changed = true;
    }

    var detailDlgEl = document.getElementById('detail-dialog');
    if (detailDlgEl && !detailDlgEl._whCloseBound) {
      detailDlgEl._whCloseBound = true;
      detailDlgEl.addEventListener('close', updateButtonBadges);
    }

    if (changed) updateButtonBadges();
  }

  function init() {
    injectStyles();
    injectButtons();

    window.addEventListener('pgl:viewchange', function (ev) {
      var v = ev && ev.detail ? ev.detail.view : null;
      if (v) uiState.activeView = v;
      if (v === 'tab7') scheduleCapture();
    });

    window.addEventListener('pgl:readingchange', function () {
      if (isOnBoardView()) scheduleCapture();
    });

    window.addEventListener('storage', function (ev) {
      if (ev && (ev.key === VIEWS_KEY || ev.key === SAVED_KEY)) {
        updateButtonBadges();
        var dlg = document.getElementById('weekly-history-dialog');
        if (dlg && dlg.open) renderDialogBody();
      }
    });

    // Keep badge count fresh after saving/editing/deleting in #detail-dialog on the same tab
    var detailDlg = document.getElementById('detail-dialog');
    if (detailDlg) {
      detailDlg.addEventListener('close', updateButtonBadges);
    }

    var mo = new MutationObserver(function () {
      injectButtons();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    // If page booted directly into tab7 (e.g. URL query or standalone), record after settle
    setTimeout(function () {
      if (isOnBoardView()) captureCurrentReading();
    }, 900);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  root.HopThamWeekly = {
    open: openWeeklyDialog,
    getViews: readViews,
    getWeeklyData: function (range, filter) {
      return buildWeeklyEntries(readViews(), readSaved(), range || uiState.range, filter || uiState.filter);
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
