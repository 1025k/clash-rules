// ==UserScript==
// @name         发现TV 手机端 M3U8 去广告 + 布局优化（Soul 版）
// @namespace    https://faxiantv.cc/
// @version      1.3.3
// @description  同步劫持清洗 m3u8 广告，播放器吸顶固定，剧集改为紧凑 5 列小方块，将「标广告 / 广告库」整合进自动连播栏并移除「复制链接」
// @match        *://faxiantv.cc/*
// @match        *://*.faxiantv.cc/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const AD_KEYWORDS = /(adjump|\/ad\/|\/ads\/|_ad_|advertise|guanggao|m3u8ad|promo)/i;
  const AD_DB_KEY = 'fx_mobile_ad_db';
  const AD_LOG_KEY = 'fx_mobile_ad_logs'; // 修复：补上缺失的常量定义

  function loadLogs() {
    try {
      const logs = JSON.parse(localStorage.getItem(AD_LOG_KEY) || '[]');
      return Array.isArray(logs) ? logs : [];
    } catch (e) {
      return [];
    }
  }

  function addLog(entry) {
    const logs = loadLogs();
    logs.unshift({
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      ...entry,
    });
    localStorage.setItem(AD_LOG_KEY, JSON.stringify(logs.slice(0, 30)));
  }

  const _open = window.open;
  window.open = function (url, target, features) {
    if (url && typeof url === 'string' && url.includes('player')) {
      window.location.href = url;
      return null;
    }
    return _open.call(this, url, target, features);
  };

  // 可在这里直接粘贴电脑端「导出 JSON」里的指纹字符串数组
  const PRESET_FINGERPRINTS = [
    // "5.120,4.880,5.000"
  ];

  let activeBlocks = [];

  // ==================== 本地指纹库 ====================
  function loadDB() {
    try {
      const db = JSON.parse(localStorage.getItem(AD_DB_KEY) || '{"items":[]}');
      return Array.isArray(db.items) ? db : { items: [] };
    } catch (e) {
      return { items: [] };
    }
  }

  function saveDB(db) {
    localStorage.setItem(AD_DB_KEY, JSON.stringify(db));
  }

  function getFingerprint(block) {
    return block.segments.map(s => s.duration.toFixed(3)).join(',');
  }

  function getAllFingerprintSet() {
    const set = new Set(PRESET_FINGERPRINTS);
    const db = loadDB();
    db.items.forEach(item => {
      if (item.fp) set.add(item.fp);
    });
    return set;
  }

  // ==================== 轻提示 ====================
  function toast(msg) {
    const el = document.createElement('div');
    el.textContent = msg;
    el.style.cssText = [
      'position:fixed', 'top:16px', 'left:50%', 'transform:translateX(-50%)',
      'z-index:2147483647', 'background:rgba(15,23,42,0.92)', 'color:#fff',
      'padding:8px 14px', 'border-radius:8px', 'font-size:13px',
      'border:1px solid #38bdf8', 'pointer-events:none', 'max-width:85vw',
      'text-align:center', 'line-height:1.4'
    ].join(';');
    (document.body || document.documentElement).appendChild(el);
    setTimeout(() => el.remove(), 2500);
  }

  // ==================== M3U8 清洗核心 ====================
  function getPathPrefix(url) {
    const clean = url.split('?')[0];
    const idx = clean.lastIndexOf('/');
    return idx !== -1 ? clean.slice(0, idx + 1) : clean.slice(0, 6);
  }

  function cleanM3u8(text) {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.some(l => l.startsWith('#EXT-X-STREAM-INF'))) {
      return text;
    }

    const headerLines = [];
    const blocks = [];
    let current = { lines: [], segments: [], duration: 0 };
    let pendingExtinf = null;
    let pendingDur = 0;
    let inHeader = true;

    for (const line of lines) {
      if (line.startsWith('#EXT-X-DISCONTINUITY')) {
        if (current.segments.length > 0) {
          blocks.push(current);
          current = { lines: [], segments: [], duration: 0 };
        }
        inHeader = false;
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        inHeader = false;
        pendingExtinf = line;
        const m = line.match(/#EXTINF:([0-9.]+)/);
        pendingDur = m ? parseFloat(m[1]) : 0;
        continue;
      }
      if (line.startsWith('#')) {
        if (line.startsWith('#EXT-X-ENDLIST')) continue;
        if (inHeader) headerLines.push(line);
        else current.lines.push(line);
        continue;
      }
      inHeader = false;
      current.segments.push({
        extinf: pendingExtinf || `#EXTINF:${pendingDur},`,
        duration: pendingDur,
        url: line,
      });
      current.duration += pendingDur;
      pendingExtinf = null;
      pendingDur = 0;
    }
    if (current.segments.length > 0) blocks.push(current);
    if (blocks.length <= 1) {
      activeBlocks = blocks.map(b => ({ ...b, startTime: 0, endTime: b.duration }));
      return text;
    }

    const fpSet = getAllFingerprintSet();
    const totalSegments = blocks.reduce((s, b) => s + b.segments.length, 0);
    const totalDuration = blocks.reduce((s, b) => s + b.duration, 0);

    const prefixCount = {};
    for (const b of blocks) {
      b.avgDur = b.segments.length ? b.duration / b.segments.length : 0;
      for (const s of b.segments) {
        const p = getPathPrefix(s.url);
        prefixCount[p] = (prefixCount[p] || 0) + 1;
      }
    }
    let mainPrefix = '';
    let maxHits = 0;
    for (const [p, c] of Object.entries(prefixCount)) {
      if (c > maxHits) { maxHits = c; mainPrefix = p; }
    }
    const hasReliablePrefix = totalSegments > 0 && (maxHits / totalSegments) >= 0.5;
    const mainBlock = blocks.reduce((best, b) => (!best || b.segments.length > best.segments.length ? b : best), null);
    const mainAvgDur = mainBlock ? mainBlock.avgDur : 0;

    const isAdFlags = blocks.map((b, idx) => {
      const isLast = idx === blocks.length - 1;
      if (b.segments.some(s => AD_KEYWORDS.test(s.url))) return true;

      const fp = getFingerprint(b);
      if (b.segments.length >= 2 && fpSet.has(fp)) return true;

      if (!hasReliablePrefix) return false;
      const prefixHits = b.segments.filter(s => getPathPrefix(s.url) === mainPrefix).length;
      const diffRatio = 1 - prefixHits / b.segments.length;

      let score = 0;
      if (diffRatio > 0.8) score += 35;
      if (!isLast && b.duration <= 40 && b.segments.length <= 12) score += 30;
      if (mainAvgDur > 0 && Math.abs(b.avgDur - mainAvgDur) > 1.5 && b.segments.length <= 15) score += 15;
      if (isLast) score -= 40;
      return score >= 65;
    });

    let removed = 0;
    let removedSec = 0;
    blocks.forEach((b, idx) => {
      if (isAdFlags[idx]) {
        removed += b.segments.length;
        removedSec += b.duration;
      }
    });

    if (removed === 0 || removed >= totalSegments || (totalDuration > 0 && removedSec / totalDuration > 0.2)) {
      let c = 0;
      activeBlocks = blocks.map(b => {
        const startTime = c;
        c += b.duration;
        return { ...b, startTime, endTime: c };
      });
      return text;
    }

    const out = [...headerLines];
    const kept = [];
    let c = 0;
    blocks.forEach((b, idx) => {
      if (isAdFlags[idx]) return;
      if (kept.length > 0) out.push('#EXT-X-DISCONTINUITY');
      for (const l of b.lines) out.push(l);
      for (const s of b.segments) {
        out.push(s.extinf);
        out.push(s.url);
      }
      const startTime = c;
      c += b.duration;
      kept.push({ ...b, startTime, endTime: c });
    });
    out.push('#EXT-X-ENDLIST');
    activeBlocks = kept;

    addLog({
      type: 'M3U8清洗',
      detail: `过滤 ${removed} 片 / 约 ${removedSec.toFixed(1)}s`,
    });
    toast(`自动过滤 ${removed} 个广告切片（约 ${removedSec.toFixed(0)}s）`);
    return out.join('\n');
  }

  // ==================== 劫持 fetch 与 XHR（同步 getter 修复时序） ====================
  const isM3u8Url = url => typeof url === 'string' && /\.m3u8(\?|$)/i.test(url);

  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
    const res = await origFetch.apply(this, args);
    if (!isM3u8Url(reqUrl)) return res;
    try {
      const text = await res.clone().text();
      if (!text.includes('#EXTINF:')) return res;
      const cleaned = cleanM3u8(text);
      return new Response(cleaned, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    } catch (e) {
      return res;
    }
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this._fxUrl = url;
    this._fxCleaned = null;
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (isM3u8Url(this._fxUrl)) {
      const xhr = this;
      const origGetterText = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText').get;
      const origGetterResp = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response').get;

      Object.defineProperty(xhr, 'responseText', {
        configurable: true,
        get() {
          const raw = origGetterText.call(xhr);
          if (xhr.readyState === 4 && typeof raw === 'string' && raw.includes('#EXTINF:')) {
            if (xhr._fxCleaned === null) xhr._fxCleaned = cleanM3u8(raw);
            return xhr._fxCleaned;
          }
          return raw;
        },
      });

      Object.defineProperty(xhr, 'response', {
        configurable: true,
        get() {
          const raw = origGetterResp.call(xhr);
          if (xhr.readyState === 4 && (xhr.responseType === '' || xhr.responseType === 'text') && typeof raw === 'string' && raw.includes('#EXTINF:')) {
            if (xhr._fxCleaned === null) xhr._fxCleaned = cleanM3u8(raw);
            return xhr._fxCleaned;
          }
          return raw;
        },
      });
    }
    return origSend.apply(this, args);
  };

  // ==================== 标广告 / 广告库逻辑 ====================
  function markCurrentAd() {
    const video = document.querySelector('video');
    if (!video || !activeBlocks.length) {
      toast('未检测到正在播放的网页视频分段');
      return;
    }
    const now = video.currentTime;
    const hit = activeBlocks.find(b => now >= b.startTime && now < b.endTime);
    if (!hit) {
      toast('未定位到当前时间所在的分段');
      return;
    }
    if (hit.segments.length < 2) {
      toast('分段不足 2 个切片，为防误杀未收录');
      return;
    }
    if (hit.duration > 90) {
      toast(`当前分段长达 ${hit.duration.toFixed(0)}s，疑似正片已取消`);
      return;
    }
    const fp = getFingerprint(hit);
    const db = loadDB();
    if (!db.items.some(i => i.fp === fp)) {
      db.items.unshift({
        fp,
        segCount: hit.segments.length,
        duration: Number(hit.duration.toFixed(1)),
        time: new Date().toLocaleString(),
      });
      saveDB(db);
      // 修复：不再引用未定义的 removed / removedSec
      addLog({
        type: '手动标广告',
        detail: `收录 ${hit.segments.length} 片 / 约 ${hit.duration.toFixed(1)}s`,
      });
      toast(`已记住广告指纹（${hit.segments.length}片/${hit.duration.toFixed(1)}s），已跳过本段`);
    } else {
      toast('该指纹已在库中，已跳过本段');
    }
    video.currentTime = Math.min(hit.endTime + 0.2, video.duration || hit.endTime);
  }

  // ==================== 广告库 & 拦截日志弹窗 ====================
  function openAdManager() {
    const old = document.getElementById('fx-ad-modal');
    if (old) {
      old.remove();
      return;
    }

    const modal = document.createElement('div');
    modal.id = 'fx-ad-modal';
    modal.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:2147483647',
      'background:rgba(0,0,0,0.65)', 'backdrop-filter:blur(4px)',
      'display:flex', 'align-items:center', 'justify-content:center',
      'padding:14px'
    ].join(';');

    const card = document.createElement('div');
    card.style.cssText = [
      'width:100%', 'max-width:420px', 'max-height:82vh',
      'background:#0f172a', 'color:#e2e8f0',
      'border:1px solid #334155', 'border-radius:12px',
      'display:flex', 'flex-direction:column', 'overflow:hidden',
      'font-size:13px', 'box-shadow:0 12px 32px rgba(0,0,0,0.6)'
    ].join(';');

    function render() {
      const db = loadDB();
      const logs = loadLogs();

      card.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #1e293b;">
          <strong style="font-size:15px;color:#38bdf8;">广告库与拦截日志</strong>
          <button id="fx-m-close" style="background:none;border:none;color:#94a3b8;font-size:20px;line-height:1;padding:0 4px;cursor:pointer;">&times;</button>
        </div>

        <div style="display:flex;gap:6px;padding:10px 14px;border-bottom:1px solid #1e293b;flex-wrap:wrap;">
          <button id="fx-m-export" style="padding:6px 10px;border-radius:6px;border:1px solid #38bdf8;background:rgba(56,189,248,0.12);color:#38bdf8;font-size:12px;">导出 JSON</button>
          <button id="fx-m-import" style="padding:6px 10px;border-radius:6px;border:1px solid #22c55e;background:rgba(34,197,94,0.12);color:#4ade80;font-size:12px;">导入 JSON</button>
          <button id="fx-m-clear-db" style="padding:6px 10px;border-radius:6px;border:1px solid #f59e0b;background:rgba(245,158,11,0.12);color:#fbbf24;font-size:12px;">清空指纹库</button>
          <button id="fx-m-clear-log" style="padding:6px 10px;border-radius:6px;border:1px solid #475569;background:rgba(71,85,105,0.2);color:#cbd5e1;font-size:12px;">清空日志</button>
        </div>

        <div style="overflow-y:auto;padding:12px 14px;flex:1;">
          <div style="margin-bottom:14px;">
            <div style="font-weight:600;color:#fbbf24;margin-bottom:6px;">
              最近拦截记录（${logs.length}）
            </div>
            <div id="fx-m-logs" style="display:flex;flex-direction:column;gap:6px;">
              ${logs.length === 0
                ? '<div style="color:#64748b;font-size:12px;">暂无拦截记录</div>'
                : logs.map(l => `
                  <div style="background:#1e293b;padding:7px 10px;border-radius:6px;display:flex;justify-content:space-between;align-items:center;gap:8px;">
                    <span style="color:#f8fafc;font-size:12px;">[${l.type}] ${l.detail}</span>
                    <span style="color:#64748b;font-size:11px;white-space:nowrap;">${l.time || ''}</span>
                  </div>
                `).join('')
              }
            </div>
          </div>

          <div>
            <div style="font-weight:600;color:#38bdf8;margin-bottom:6px;">
              特征指纹库（本地 ${db.items.length} 条 / 内置 ${PRESET_FINGERPRINTS.length} 条）
            </div>
            <div id="fx-m-items" style="display:flex;flex-direction:column;gap:6px;">
              ${db.items.length === 0
                ? '<div style="color:#64748b;font-size:12px;">本地库为空，播放时可点「标广告」收录</div>'
                : db.items.map((item, idx) => `
                  <div style="background:#1e293b;padding:8px 10px;border-radius:6px;display:flex;justify-content:space-between;align-items:center;gap:8px;">
                    <div style="min-width:0;">
                      <div style="color:#f8fafc;font-size:12px;">${item.segCount || '?'} 片 / ${item.duration || '?'}s</div>
                      <div style="color:#64748b;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${item.fp}</div>
                      <div style="color:#475569;font-size:10px;">${item.time || ''}</div>
                    </div>
                    <button data-del-idx="${idx}" style="flex-shrink:0;padding:4px 8px;border-radius:5px;border:1px solid #ef4444;background:rgba(239,68,68,0.12);color:#f87171;font-size:11px;">删除</button>
                  </div>
                `).join('')
              }
            </div>
          </div>
        </div>
      `;

      card.querySelector('#fx-m-close').onclick = () => modal.remove();
      card.querySelector('#fx-m-export').onclick = () => {
        prompt('复制下面 JSON 备份或发到电脑端：', JSON.stringify(loadDB()));
      };
      card.querySelector('#fx-m-import').onclick = () => {
        const raw = prompt('粘贴电脑端导出的 JSON：');
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed.items)) throw new Error();
          saveDB(parsed);
          toast(`成功导入 ${parsed.items.length} 条广告特征`);
          render();
        } catch (e) {
          toast('JSON 格式不正确');
        }
      };
      card.querySelector('#fx-m-clear-db').onclick = () => {
        if (!confirm('确定清空本地特征指纹库？')) return;
        saveDB({ items: [] });
        toast('已清空指纹库');
        render();
      };
      card.querySelector('#fx-m-clear-log').onclick = () => {
        localStorage.removeItem(AD_LOG_KEY);
        toast('已清空日志');
        render();
      };
      card.querySelectorAll('[data-del-idx]').forEach(btn => {
        btn.onclick = () => {
          const idx = Number(btn.getAttribute('data-del-idx'));
          const cur = loadDB();
          cur.items.splice(idx, 1);
          saveDB(cur);
          toast('已删除该条指纹');
          render();
        };
      });
    }

    modal.addEventListener('click', e => {
      if (e.target === modal) modal.remove();
    });

    modal.appendChild(card);
    document.body.appendChild(modal);
    render();
  }

  // ==================== 播放页布局改造 ====================
  function injectStyles() {
    if (document.getElementById('fx-mobile-style')) return;
    const style = document.createElement('style');
    style.id = 'fx-mobile-style';
    style.textContent = `
      /* ==================== 全局净化：隐藏主页、夜间按钮、视频标题 ==================== */
      body.player-page .corner-button,
      body.player-page .home-button,
      body.player-page .theme-button,
      body.player-page .player-header,
      body.player-page .link-tools button[onclick*="copyLink"] {
        display: none !important;
      }

      /* 取消页面顶部多余留白，让播放器紧贴顶部 */
      body.player-page .player-main {
        padding-top: 6px !important;
        padding-left: 8px !important;
        padding-right: 8px !important;
        max-width: 100% !important;
      }

      /* 1. 播放器吸顶固定 */
      body.player-page .player-main > .player-card:first-child {
        position: sticky !important;
        top: 0 !important;
        z-index: 999 !important;
        margin: 0 0 8px 0 !important;
        padding: 0 !important;
        border: none !important;
        border-radius: 10px !important;
        overflow: hidden !important;
        background: #000 !important;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35) !important;
      }
      body.player-page .player-box,
      body.player-page #player {
        border-radius: 0 !important;
        background: #000 !important;
      }

      /* 2. 切集栏：左右按钮 + 中间双行（标题在上，集数/总集数在下） */
      body.player-page .episode-nav {
        display: flex !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 10px !important;
        padding: 10px 12px !important;
        margin-bottom: 8px !important;
        border-radius: 12px !important;
      }
      body.player-page .episode-nav button {
        flex-shrink: 0 !important;
        padding: 7px 14px !important;
        border-radius: 999px !important;
        font-size: 12px !important;
        font-weight: 600 !important;
        line-height: 1.2 !important;
        white-space: nowrap !important;
        border: 1px solid rgba(56, 189, 248, 0.35) !important;
        background: rgba(56, 189, 248, 0.1) !important;
        color: #0284c7 !important;
        transition: all 0.15s ease !important;
      }
      body.player-page .episode-nav button:active {
        transform: scale(0.95) !important;
      }
      body.player-page .episode-nav .fx-nav-center {
        flex: 1 !important;
        min-width: 0 !important;
        display: flex !important;
        flex-direction: column !important;
        align-items: center !important;
        justify-content: center !important;
        gap: 2px !important;
        text-align: center !important;
      }
      body.player-page .fx-nav-title {
        width: 100% !important;
        font-size: 13px !important;
        font-weight: 600 !important;
        line-height: 1.25 !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
        color: #0f172a !important;
      }
      body.player-page #episodeInfo {
        font-size: 11px !important;
        font-weight: 500 !important;
        line-height: 1.2 !important;
        color: #64748b !important;
        white-space: nowrap !important;
      }

      /* 3. 自动连播栏：统一胶囊风格，重画原站丑开关 */
      body.player-page .link-tools {
        display: flex !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 6px !important;
        padding: 8px 10px !important;
        margin-bottom: 8px !important;
        border-radius: 12px !important;
      }
      body.player-page #autoplayNextButton.autoplay-switch {
        display: inline-flex !important;
        flex-direction: row-reverse !important;
        align-items: center !important;
        gap: 6px !important;
        padding: 5px 10px !important;
        border-radius: 999px !important;
        border: 1px solid #cbd5e1 !important;
        background: rgba(148, 163, 184, 0.14) !important;
        color: #334155 !important;
        font-size: 12px !important;
        font-weight: 600 !important;
        line-height: 1.2 !important;
        box-shadow: none !important;
        min-height: 0 !important;
        width: auto !important;
        white-space: nowrap !important;
      }
      body.player-page #autoplayNextButton .autoplay-switch-text {
        font-size: 12px !important;
        font-weight: 600 !important;
      }
      body.player-page #autoplayNextButton .autoplay-switch-track {
        width: 28px !important;
        height: 16px !important;
        border-radius: 999px !important;
        background: #94a3b8 !important;
        padding: 2px !important;
        display: inline-flex !important;
        align-items: center !important;
        transition: background 0.2s ease !important;
      }
      body.player-page #autoplayNextButton .autoplay-switch-thumb {
        width: 12px !important;
        height: 12px !important;
        border-radius: 50% !important;
        background: #fff !important;
        transform: translateX(0) !important;
        transition: transform 0.2s ease !important;
      }
      body.player-page #autoplayNextButton[aria-pressed="true"] {
        border-color: #38bdf8 !important;
        background: rgba(56, 189, 248, 0.16) !important;
        color: #0284c7 !important;
      }
      body.player-page #autoplayNextButton[aria-pressed="true"] .autoplay-switch-track {
        background: #38bdf8 !important;
      }
      body.player-page #autoplayNextButton[aria-pressed="true"] .autoplay-switch-thumb {
        transform: translateX(12px) !important;
      }

      /* 右侧功能按钮组 */
      body.player-page .link-tools .fx-inline-actions {
        display: flex !important;
        align-items: center !important;
        gap: 6px !important;
      }
      body.player-page .link-tools .fx-act-btn {
        padding: 6px 11px !important;
        border-radius: 999px !important;
        font-size: 12px !important;
        font-weight: 600 !important;
        white-space: nowrap !important;
        cursor: pointer !important;
        line-height: 1.2 !important;
      }
      body.player-page .link-tools .fx-act-theater {
        border: 1px solid #38bdf8 !important;
        background: rgba(56, 189, 248, 0.14) !important;
        color: #0284c7 !important;
      }
      body.player-page .link-tools .fx-act-mark {
        border: 1px solid #f59e0b !important;
        background: rgba(245, 158, 11, 0.14) !important;
        color: #d97706 !important;
      }
      body.player-page .link-tools .fx-act-mgr {
        border: 1px solid #475569 !important;
        background: #334155 !important;
        color: #f1f5f9 !important;
      }

      /* 4. 剧集列表改成紧凑 5 列纯数字小方块 */
      body.player-page #episodesList.episode-grid {
        display: grid !important;
        grid-template-columns: repeat(5, minmax(0, 1fr)) !important;
        gap: 8px !important;
      }
      body.player-page #episodesList.episode-grid button,
      body.player-page #episodesList.episode-grid a {
        padding: 9px 2px !important;
        font-size: 13px !important;
        font-weight: 500 !important;
        border-radius: 8px !important;
        min-height: 0 !important;
        line-height: 1.2 !important;
        text-align: center !important;
      }

      /* ==================== 5. 关灯剧场模式（留出舒适边距 + 深黑聚焦） ==================== */
      body.fx-theater-mode {
        background: #05070b !important;
        color: #cbd5e1 !important;
      }
      body.fx-theater-mode .site-footer {
        display: none !important;
      }
      body.fx-theater-mode .player-main {
        padding-top: 8px !important;
        padding-left: 8px !important;
        padding-right: 8px !important;
        max-width: 100% !important;
      }
      body.fx-theater-mode .player-main > .player-card:first-child {
        border-radius: 10px !important;
        margin: 0 0 10px 0 !important;
        box-shadow: 0 12px 34px rgba(0, 0, 0, 0.85), 0 0 0 1px rgba(56, 189, 248, 0.14) !important;
      }
      body.fx-theater-mode .player-main > .player-card:not(:first-child) {
        margin-left: 0 !important;
        margin-right: 0 !important;
        background: #0b1120 !important;
        border: 1px solid rgba(148, 163, 184, 0.12) !important;
        box-shadow: none !important;
      }
      body.fx-theater-mode .episode-nav button {
        background: rgba(30, 41, 59, 0.75) !important;
        border: 1px solid rgba(56, 189, 248, 0.28) !important;
        color: #7dd3fc !important;
      }
      body.fx-theater-mode .fx-nav-title {
        color: #e2e8f0 !important;
      }
      body.fx-theater-mode #episodeInfo {
        color: #64748b !important;
      }
      /* 关灯模式下：自动连播、剧场(开灯)、标广告、广告库 统一暗色通透质感 */
      body.player-page.fx-theater-mode #autoplayNextButton.autoplay-switch {
        border-color: rgba(148, 163, 184, 0.25) !important;
        background: rgba(30, 41, 59, 0.72) !important;
        color: #cbd5e1 !important;
      }
      body.player-page.fx-theater-mode #autoplayNextButton[aria-pressed="true"] {
        border-color: #38bdf8 !important;
        background: rgba(56, 189, 248, 0.16) !important;
        color: #38bdf8 !important;
      }
      body.player-page.fx-theater-mode .link-tools .fx-act-theater {
        border: 1px solid #f59e0b !important;
        background: rgba(245, 158, 11, 0.18) !important;
        color: #fbbf24 !important;
      }
      body.player-page.fx-theater-mode .link-tools .fx-act-mark {
        border: 1px solid rgba(245, 158, 11, 0.45) !important;
        background: rgba(245, 158, 11, 0.12) !important;
        color: #f59e0b !important;
      }
      body.player-page.fx-theater-mode .link-tools .fx-act-mgr {
        border: 1px solid rgba(148, 163, 184, 0.25) !important;
        background: rgba(30, 41, 59, 0.72) !important;
        color: #94a3b8 !important;
      }

      /* 关灯模式下：剧集小方块彻底压暗 */
      body.player-page.fx-theater-mode #episodesList.episode-grid button,
      body.player-page.fx-theater-mode #episodesList.episode-grid a {
        background: #111827 !important;
        border: 1px solid rgba(148, 163, 184, 0.14) !important;
        color: #94a3b8 !important;
      }
      body.player-page.fx-theater-mode #episodesList.episode-grid button.active,
      body.player-page.fx-theater-mode #episodesList.episode-grid a.active,
      body.player-page.fx-theater-mode #episodesList.episode-grid .is-active {
        border-color: #38bdf8 !important;
        background: rgba(56, 189, 248, 0.16) !important;
        color: #38bdf8 !important;
      }
      /* 单集时隐藏上下集按钮，标题居中 */
      body.player-page .episode-nav.fx-single-ep #prevButton,
      body.player-page .episode-nav.fx-single-ep #nextButton {
        display: none !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function enhancePlayerPage() {
    if (!document.body || !document.body.classList.contains('player-page')) return;

    injectStyles();

    const linkTools = document.querySelector('.link-tools');
    if (linkTools && !linkTools.querySelector('.fx-inline-actions')) {
      const wrap = document.createElement('div');
      wrap.className = 'fx-inline-actions';

      const theaterBtn = document.createElement('button');
      theaterBtn.type = 'button';
      theaterBtn.className = 'fx-act-btn fx-act-theater';
      theaterBtn.textContent = '剧场';
      theaterBtn.addEventListener('click', toggleTheaterMode);

      const markBtn = document.createElement('button');
      markBtn.type = 'button';
      markBtn.className = 'fx-act-btn fx-act-mark';
      markBtn.textContent = '标广告';
      markBtn.addEventListener('click', markCurrentAd);

      const mgrBtn = document.createElement('button');
      mgrBtn.type = 'button';
      mgrBtn.className = 'fx-act-btn fx-act-mgr';
      mgrBtn.textContent = '广告库';
      mgrBtn.addEventListener('click', openAdManager);

      wrap.append(theaterBtn, markBtn, mgrBtn);
      linkTools.appendChild(wrap);
    }

    simplifyEpisodeNumbers();
    const epList = document.getElementById('episodesList');
    if (epList && !epList._fxNumObserved) {
      epList._fxNumObserved = true;
      new MutationObserver(simplifyEpisodeNumbers).observe(epList, {
        childList: true,
        subtree: true,
      });
    }
    syncTitleToNav();
    const titleEl = document.getElementById('videoTitle');
    if (titleEl && !titleEl._fxTitleObserved) {
      titleEl._fxTitleObserved = true;
      new MutationObserver(syncTitleToNav).observe(titleEl, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
  }

  // ==================== 1. 播放页持续自动播放（防重播当前集） ====================
  let lastAutoPlayUrl = '';
  let lastEpisodeText = '';

  function getEpisodeText() {
    const el = document.getElementById('episodeInfo');
    return el ? el.textContent.trim() : '';
  }

  function triggerAutoPlay(force = false) {
    if (!document.body || !document.body.classList.contains('player-page')) return;

    const video = document.querySelector('video');
    if (!video) return;
    if (video.ended) return;

    const curSrc = video.currentSrc || video.src || '';
    const curEp = getEpisodeText();

    if (!force && curSrc && curSrc === lastAutoPlayUrl && curEp === lastEpisodeText) return;

    const btn = document.getElementById('mobilePlayButton');
    if (btn && !btn.classList.contains('hidden')) {
      btn.click();
      btn.classList.add('hidden');
    }

    if (video.paused) {
      video.play().then(() => {
        lastAutoPlayUrl = curSrc;
        lastEpisodeText = curEp;
        setTimeout(hideController, 1200);
      }).catch(() => {
        video.muted = true;
        video.play().then(() => {
          lastAutoPlayUrl = curSrc;
          lastEpisodeText = curEp;
          setTimeout(hideController, 1200);
          toast('浏览器限制自动发声，已静音自动播放');
        }).catch(() => {});
      });
    }
  }

  function watchPlayerAutoPlay() {
    if (!document.body || !document.body.classList.contains('player-page')) return;

    function bindVideoAutoPlayEvent() {
      const video = document.querySelector('video');
      if (!video || video._fxAutoBound) return;
      video._fxAutoBound = true;

      video.addEventListener('ended', () => {
        lastAutoPlayUrl = '';
      });

      ['loadedmetadata', 'canplay'].forEach(evt => {
        video.addEventListener(evt, () => {
          if (!video.ended && video.paused && video.currentTime < 2) {
            triggerAutoPlay(false);
          }
        });
      });
    }

    const observer = new MutationObserver(() => {
      bindVideoAutoPlayEvent();
      const curEp = getEpisodeText();
      if (curEp && curEp !== lastEpisodeText) {
        setTimeout(() => triggerAutoPlay(true), 500);
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    document.addEventListener('click', e => {
      if (e.target.closest('#prevButton, #nextButton, #episodesList button, #episodesList a')) {
        lastAutoPlayUrl = '';
        setTimeout(() => triggerAutoPlay(true), 600);
      }
    });

    bindVideoAutoPlayEvent();
    setTimeout(() => triggerAutoPlay(true), 400);
  }

  // ==================== 2. 搜索页跳过选集弹窗，当前窗口直进播放页 ====================
  function watchModalAutoSkip() {
    if (document.body && document.body.classList.contains('player-page')) return;

    let skipped = false;
    const trySkip = () => {
      if (skipped) return;
      const modal = document.getElementById('modal');
      const content = document.getElementById('modalContent');
      if (!modal || !content) return;
      if (modal.classList.contains('hidden')) return;

      const firstEp = content.querySelector(
        'a[href*="player"], a[href*="play"], button[onclick], a[onclick], .episode-grid > *, .episode-list > *, .modal-body button, .modal-body a'
      );
      if (!firstEp) return;

      skipped = true;
      modal.style.visibility = 'hidden';

      const link = firstEp.tagName === 'A' ? firstEp : firstEp.querySelector('a[href]');
      if (link && link.getAttribute('href') && !link.getAttribute('href').startsWith('javascript:')) {
        window.location.href = link.href;
        return;
      }

      if (firstEp.getAttribute && firstEp.getAttribute('target') === '_blank') {
        firstEp.setAttribute('target', '_self');
      }
      firstEp.click();

      const closeBtn = modal.querySelector('.modal-close-button');
      if (closeBtn) closeBtn.click();

      setTimeout(() => {
        skipped = false;
        modal.style.visibility = '';
      }, 2500);
    };

    const observer = new MutationObserver(trySkip);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  }

  // ==================== 自动隐藏 DPlayer 控制条 ====================
  function hideController() {
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
    const dp = document.getElementById('player');
    if (dp && !dp.classList.contains('dplayer-hide-controller')) {
      dp.classList.add('dplayer-hide-controller');
    }
  }

  // ==================== 剧场模式切换（关灯影院布局） ====================
  function toggleTheaterMode() {
    const active = document.body.classList.toggle('fx-theater-mode');
    const btn = document.querySelector('.fx-act-theater');
    if (btn) {
      btn.textContent = active ? '开灯' : '剧场';
    }
    if (active) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      setTimeout(hideController, 600);
    }
  }

  // 把「第1集」「第 94 集」批量洗成纯数字「1」「94」
  function simplifyEpisodeNumbers() {
    const list = document.getElementById('episodesList');
    if (!list) return;
    list.querySelectorAll('button, a').forEach(el => {
      const txt = el.textContent.trim();
      const m = txt.match(/^第\s*(\d+)\s*集$/);
      if (m) el.textContent = m[1];
    });
  }

  // 剧场模式切换（关灯顶到最顶）
  function toggleTheaterMode() {
    const active = document.body.classList.toggle('fx-theater-mode');
    const btn = document.querySelector('.fx-act-theater');
    if (btn) btn.textContent = active ? '开灯' : '剧场';
    if (active) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      setTimeout(hideController, 600);
    }
  }

  // 把隐藏的 #videoTitle 挪进切集栏中间，和 #episodeInfo 组成双行排版
  function syncTitleToNav() {
    const nav = document.querySelector('.episode-nav');
    const epInfo = document.getElementById('episodeInfo');
    const titleEl = document.getElementById('videoTitle');
    if (!nav || !epInfo) return;

    let center = nav.querySelector('.fx-nav-center');
    if (!center) {
      center = document.createElement('div');
      center.className = 'fx-nav-center';

      const titleSpan = document.createElement('div');
      titleSpan.className = 'fx-nav-title';

      nav.insertBefore(center, epInfo);
      center.append(titleSpan, epInfo);
    }

    const titleSpan = center.querySelector('.fx-nav-title');
    const rawTitle = titleEl ? titleEl.textContent.trim() : '';
    if (titleSpan && rawTitle && titleSpan.textContent !== rawTitle) {
      titleSpan.textContent = rawTitle;
    }
    // 判断总集数是否 ≤ 1（优先看选集列表数量，其次看 "第 1 / 1 集" 文本）
    const epCount = document.querySelectorAll('#episodesList button, #episodesList a').length;
    const epMatch = epInfo.textContent.match(/\/\s*(\d+)/);
    const totalEps = epMatch ? Number(epMatch[1]) : epCount;
    nav.classList.toggle('fx-single-ep', totalEps <= 1);
  }
  
  function init() {
    if (document.body && document.body.classList.contains('player-page')) {
      enhancePlayerPage();
      watchPlayerAutoPlay();
    } else {
      watchModalAutoSkip();
    }
  }

  if (document.body) {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init);
  }
})();
