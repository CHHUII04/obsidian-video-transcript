"use strict";

const { Plugin, Notice, PluginSettingTab, Setting, ItemView, Modal, Menu, requestUrl } = require("obsidian");
const { spawn } = require("child_process");
const path = require("path");
const os   = require("os");
const fs   = require("fs");

const VIEW_TYPE = "video-transcript-dashboard";

// ── Default data shape ────────────────────────────────────────────────

function makeDefaultData() {
  return {
    sources:   [],
    queue:     [],
    completed: [],
    settings: {
      ytdlpPath:         "yt-dlp",
      cookiesBrowser:    "none",
      cookiesFile:       "",
      outputFolder:      "Transcripts",
      xhsAttachmentFolder: "",
      subLangs:          "zh-Hans,zh-Hant,zh,en,ai-zh,ai-en",
      minDuration:       61,
      playlistEnd:       50,
      scanIntervalHours: 6,
      autoScan:          false,
      groqApiKey:        "",
      whisperMode:       "auto",
      whisperPath:       "whisper",
      whisperModel:      "medium",
      whisperLanguage:   "Chinese"
    }
  };
}

// ── Data normalization ────────────────────────────────────────────────

function buildLocalWhisperArgs(audioPath, model, lang, outDir) {
  const args = [
    audioPath,
    "--model", model || "medium",
    "--output_format", "srt",
    "--output_dir", outDir
  ];
  const normalizedLang = String(lang || "").trim();
  if (normalizedLang && !/^(auto|detect|default)$/i.test(normalizedLang)) {
    args.splice(3, 0, "--language", normalizedLang);
  }
  return args;
}

function buildGroqChunkFfmpegArgs(inputPath, outPattern, segmentSeconds = 600) {
  return [
    "-y",
    "-i", inputPath,
    "-vn",
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "libmp3lame",
    "-b:a", "96k",
    "-f", "segment",
    "-segment_time", String(segmentSeconds),
    "-reset_timestamps", "1",
    outPattern
  ];
}

function buildDouyinFavoritesTabActivationScript() {
  return `
    (async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const textOf = el => (el && (el.innerText || el.textContent || "") || "").trim();
      const clickFirst = patterns => {
        const nodes = Array.from(document.querySelectorAll('a,button,div,span,[role="tab"],[role="button"]'));
        for (const pattern of patterns) {
          const el = nodes.find(n => pattern.test(textOf(n)) && n.offsetParent !== null);
          if (el) {
            el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            el.click();
            el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
            return textOf(el).slice(0, 40);
          }
        }
        return "";
      };
      const clickedMain = clickFirst([/^\\u6536\\u85cf$/, /\\u6536\\u85cf/]);
      await sleep(1200);
      const clickedFolder = clickFirst([/\\u6536\\u85cf\\u5939/, /\\u89c6\\u9891/, /\\u5168\\u90e8/]);
      window.dispatchEvent(new Event("resize"));
      window.scrollTo(0, 0);
      await sleep(800);
      return { href: location.href, clickedMain, clickedFolder, body: (document.body?.innerText || "").slice(0, 500) };
    })();
  `;
}

function normalizeSourceUrl(type, rawUrl) {
  const u = (rawUrl || "").trim();
  if (!u) return u;

  // B站: favlist?fid= → medialist/detail/ml{fid}
  if (type === "bilibili") {
    const fidMatch = u.match(/fid=(\d+)/);
    if (fidMatch) return `https://www.bilibili.com/medialist/detail/ml${fidMatch[1]}`;
    // bare media_id number
    if (/^\d+$/.test(u)) return `https://www.bilibili.com/medialist/detail/ml${u}`;
    return u;
  }

  // 抖音: jingxuan?modal_id= → douyin.com/video/{id}
  if (type === "tiktok") {
    const modalMatch = u.match(/[?&]modal_id=(\d{10,})/);
    if (modalMatch) return `https://www.douyin.com/video/${modalMatch[1]}`;

    const pathMatch = u.match(/douyin\.com\/(?:video|note|share\/video)\/(\d{10,})/i);
    if (pathMatch) return `https://www.douyin.com/video/${pathMatch[1]}`;

    if (/^\d{10,}$/.test(u)) return `https://www.douyin.com/video/${u}`;

    return u;
  }

  // 小红书: xhslink.com short links → keep as-is (yt-dlp resolves them)
  // xiaohongshu.com/explore/... or favorite/... → keep as-is
  return u;
}

function normalizeItemKey(item) {
  let type = item?.type || "";
  const id = String(item?.id || "").trim();
  const url = String(item?.url || "").trim();
  const notePath = String(item?.notePath || "").trim();

  if (!type) {
    if (/BV[A-Za-z0-9]+/i.test(id + " " + url + " " + notePath)) type = "bilibili";
    else if (/douyin|tiktok/i.test(url + " " + notePath) || /^\d{10,}$/.test(id)) type = "tiktok";
    else if (/xiaohongshu|xhs/i.test(url + " " + notePath)) type = "xiaohongshu";
    else if (/youtube|youtu\.be/i.test(url + " " + notePath) || /^[A-Za-z0-9_-]{11}$/.test(id)) type = "youtube";
    else if (/podcast/i.test(notePath)) type = "podcast";
  }

  if (type === "tiktok") {
    const m = (id + " " + url).match(/(?:douyin_)?(\d{10,})/);
    return m ? `tiktok:${m[1]}` : `tiktok:${id || url}`;
  }

  if (type === "xiaohongshu") {
    const m = (id + " " + url).match(/(?:explore\/|discovery\/item\/|xhs_)?([a-zA-Z0-9]{16,32})/);
    return m ? `xiaohongshu:${m[1]}` : `xiaohongshu:${id || url}`;
  }

  if (type === "bilibili") {
    const m = (id + " " + url).match(/(BV[A-Za-z0-9]+)/i);
    return m ? `bilibili:${m[1]}` : `bilibili:${id || url}`;
  }

  return `${type}:${id || url}`;
}

function isXiaohongshuCollectionUrl(url) {
  return /xiaohongshu\.com\/(user\/|favorite\/|collection\/|board\/)/i.test(url || "");
}

function isXiaohongshuSingleNoteUrl(url) {
  return /xiaohongshu\.com\/(?:explore|discovery\/item)\//i.test(url || "") || /xhslink\.(com|cn)/i.test(url || "");
}

function sourceDisplayLabel(type, url) {
  const u = String(url || "");
  if (type === "bilibili") {
    const m = u.match(/(?:ml|fid=)(\d+)/i);
    return m ? `B站收藏夹 ${m[1]}` : "B站收藏夹";
  }
  if (type === "xiaohongshu") {
    const board = u.match(/\/board\/([a-zA-Z0-9]+)/);
    if (board) return `小红书收藏夹 ${board[1].slice(0, 8)}`;
    if (/user\/profile/i.test(u)) return "小红书收藏页";
    return "小红书集合";
  }
  if (type === "youtube") return "YouTube 播放列表";
  if (type === "tiktok") {
    if (/showTab=favorite_collection|showSubTab=favorite_folder/i.test(u)) return "抖音收藏夹";
    return "抖音/TikTok 集合";
  }
  if (type === "podcast") return "播客 RSS";
  return u || type;
}

function normalizeData(data) {
  // Ensure arrays exist
  ["sources","queue","completed"].forEach(k => {
    if (!Array.isArray(data[k])) data[k] = [];
  });
  // Ensure settings keys exist
  const defs = makeDefaultData().settings;
  if (!data.settings) data.settings = {};
  for (const key of Object.keys(defs)) {
    if (data.settings[key] === undefined) data.settings[key] = defs[key];
  }
  // Normalize source URLs
  for (const src of data.sources) {
    if (src.type && src.url) {
      src.url = normalizeSourceUrl(src.type, src.url);
      if (!src.label || src.label === src.url || /^https?:\/\//i.test(src.label)) {
        src.label = sourceDisplayLabel(src.type, src.url);
      }
      if (src.type === "xiaohongshu" && isXiaohongshuSingleNoteUrl(src.url)) {
        src.enabled = false;
        src.hiddenSingleItem = true;
      }
    }
  }
  // Normalize queue entries with stable keys
  for (const q of data.queue) {
    q._key = normalizeItemKey(q);
    if (q.selected === undefined) q.selected = true;
  }
  for (const c of data.completed) {
    c._key = normalizeItemKey(c);
  }
  const sourceIds = new Set(data.sources.map(s => s.id));
  for (const q of data.queue) {
    if (q.sourceId && !sourceIds.has(q.sourceId)) {
      q.selected = false;
      q.orphaned = true;
    }
  }
  // Deduplicate queue by _key, keeping newest selected state
  const byKey = new Map();
  for (const q of data.queue) {
    const prev = byKey.get(q._key);
    if (!prev) byKey.set(q._key, q);
    else byKey.set(q._key, { ...prev, ...q, selected: prev.selected !== false && q.selected !== false });
  }
  data.queue = Array.from(byKey.values());
  return data;
}

function restoreSourceUrlForItem(item, sourceUrl) {
  if (!sourceUrl || !item || item.type !== "xiaohongshu") return item;
  const itemKey = item._key || normalizeItemKey(item);
  const sourceKey = normalizeItemKey({ type: "xiaohongshu", url: sourceUrl });
  if (itemKey === sourceKey && /[?&]xsec_token=/i.test(sourceUrl)) {
    return { ...item, url: sourceUrl, canonicalUrl: item.url || sourceUrl, _key: itemKey };
  }
  return item;
}

// ══════════════════════════════════════════════════════════════════════
//  Dashboard ItemView  —  left/right split layout
// ══════════════════════════════════════════════════════════════════════

class VideoDashboardView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this._selected = null;          // selected source id
    this._cache    = {};            // sourceId → item[] | "loading"
  }

  getViewType()    { return VIEW_TYPE; }
  getDisplayText() { return "视频转录"; }
  getIcon()        { return "play-circle"; }

  async onOpen() { this.refresh(); }
  onClose()       {}

  // ── Full rebuild ──────────────────────────────────────────────────

  refresh() {
    if (!this._statusFilter) this._statusFilter = "all";
    const root = this.contentEl;
    root.empty();
    root.style.cssText = "display:flex;flex-direction:column;height:100%;overflow:hidden;";

    this._buildTopBar(root);

    const body = root.createDiv();
    body.style.cssText = "display:flex;flex:1;min-height:0;overflow:hidden;";

    this._leftEl  = body.createDiv();
    this._leftEl.style.cssText  = "width:200px;min-width:200px;border-right:1px solid var(--background-modifier-border);overflow-y:auto;display:flex;flex-direction:column;";
    this._rightEl = body.createDiv();
    this._rightEl.style.cssText = "flex:1;overflow-y:auto;";

    this._renderLeft();
    this._renderRight();
  }

  // ── Top bar ───────────────────────────────────────────────────────

  _buildTopBar(root) {
    const bar = root.createDiv();
    bar.style.cssText = "display:flex;align-items:center;justify-content:space-between;padding:7px 12px;border-bottom:1px solid var(--background-modifier-border);flex-shrink:0;";
    bar.createEl("strong", { text: "视频转录" }).style.fontSize = "14px";

    const btns = bar.createDiv();
    btns.style.cssText = "display:flex;gap:6px;";

    const scanBtn = btns.createEl("button", { text: "↻ 扫描" });
    scanBtn.style.cssText = "padding:3px 9px;font-size:12px;";
    scanBtn.title = "重新扫描当前选中的订阅源";
    scanBtn.addEventListener("click", () => {
      if (this._selected) void this._doScan(this._selected, true);
      else new Notice("请先在左侧选择一个订阅源");
    });

    const goBtn = btns.createEl("button", { text: "▶ 转录选中", cls: "mod-cta" });
    goBtn.style.cssText = "padding:3px 9px;font-size:12px;";
    goBtn.addEventListener("click", () => void this.plugin.transcribeSelected());
  }

  // ── Left panel ────────────────────────────────────────────────────

  _renderLeft() {
    const el = this._leftEl;
    el.empty();

    const d = this.plugin.data;
    const GROUPS = [
      { type: "youtube",     icon: "📺", label: "YouTube"   },
      { type: "bilibili",    icon: "📁", label: "B站"         },
      { type: "tiktok",      icon: "📱", label: "抖音"         },
      { type: "xiaohongshu", icon: "📕", label: "小红书"       },
      { type: "podcast",     icon: "🎙", label: "播客 RSS"    },
    ];

    let hasAny = false;
    for (const g of GROUPS) {
      const list = d.sources.filter(s => s.type === g.type && s.enabled !== false);
      if (!list.length) continue;
      hasAny = true;

      const gh = el.createDiv();
      gh.style.cssText = "padding:10px 12px 3px;font-size:10px;color:var(--text-muted);font-weight:700;letter-spacing:0.07em;text-transform:uppercase;";
      gh.textContent = `${g.icon}  ${g.label}`;

      for (const src of list) {
        const sel = src.id === this._selected;
        const row = el.createDiv();
        row.style.cssText = `
          display:flex;align-items:center;gap:4px;
          padding:5px 8px 5px 14px;cursor:pointer;border-radius:4px;margin:1px 4px;
          background:${sel ? "var(--interactive-accent)" : "transparent"};
          color:${sel ? "var(--text-on-accent)" : "var(--text-normal)"};
        `;

        const lbl = row.createEl("span", { text: src.label || src.url });
        lbl.style.cssText = "flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;";

        const qn = d.queue.filter(q => q.sourceId === src.id && q.selected !== false).length;
        if (qn) {
          const badge = row.createEl("span", { text: String(qn) });
          badge.style.cssText = `font-size:10px;padding:1px 5px;border-radius:8px;
            background:${sel ? "rgba(255,255,255,0.3)" : "var(--interactive-accent)"};
            color:var(--text-on-accent);min-width:16px;text-align:center;`;
        }

        row.addEventListener("click", () => {
          this._selected = src.id;
          this._renderLeft();
          this._renderRight();
          if (!this._cache[src.id]) void this._doScan(src.id, false);
        });

        row.addEventListener("contextmenu", e => { e.preventDefault(); this._ctxMenu(e, src); });
      }
    }

    if (!hasAny) {
      el.createEl("div", { text: "暂无订阅源" }).style.cssText = "padding:14px 12px;font-size:12px;color:var(--text-muted);";
    }

    // Add button
    const addBtn = el.createEl("button", { text: "+ 添加订阅源" });
    addBtn.style.cssText = "margin:10px 10px 6px;padding:6px 0;font-size:12px;width:calc(100% - 20px);";
    addBtn.addEventListener("click", () => this._addModal());

    // Footer stats
    const footer = el.createDiv();
    footer.style.cssText = "margin-top:auto;padding:8px 12px;border-top:1px solid var(--background-modifier-border);font-size:11px;color:var(--text-muted);line-height:1.8;";
    const qSel = d.queue.filter(q => q.selected !== false).length;
    footer.createEl("div", { text: `队列: ${d.queue.length} 条 (已选 ${qSel})` });
    footer.createEl("div", { text: `已完成: ${d.completed.length} 条` });
    if (d.settings.autoScan) {
      footer.createEl("div", { text: `⏰ 每 ${d.settings.scanIntervalHours}h 自动扫描` });
    }
  }

  // ── Right panel ───────────────────────────────────────────────────

  _filterItemsByStatus(items, doneSet) {
    const mode = this._statusFilter || "all";
    return items.filter(item => {
      const isDone = doneSet.has(item._key || normalizeItemKey(item));
      if (mode === "completed") return isDone;
      if (mode === "pending") return !isDone;
      return true;
    });
  }

  _renderQueueToolbar(el, items, visibleItems, doneSet, sourceId) {
    const toolbar = el.createDiv();
    toolbar.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 16px;border-bottom:1px solid var(--background-modifier-border);flex-wrap:wrap;";

    const left = toolbar.createDiv();
    left.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
    const counts = {
      all: items.length,
      pending: items.filter(i => !doneSet.has(i._key || normalizeItemKey(i))).length,
      completed: items.filter(i => doneSet.has(i._key || normalizeItemKey(i))).length
    };
    const filters = [
      ["all", `全部 ${counts.all}`],
      ["pending", `未转录 ${counts.pending}`],
      ["completed", `已转录 ${counts.completed}`]
    ];
    for (const [mode, label] of filters) {
      const btn = left.createEl("button", { text: label });
      btn.style.cssText = "padding:2px 8px;font-size:11px;";
      if ((this._statusFilter || "all") === mode) btn.addClass("mod-cta");
      btn.addEventListener("click", () => {
        this._statusFilter = mode;
        this._renderRight();
      });
    }

    const right = toolbar.createDiv();
    right.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
    const visiblePending = visibleItems.filter(i => !doneSet.has(i._key || normalizeItemKey(i))).length;
    right.createEl("span", { text: `当前 ${visibleItems.length} 条，可选 ${visiblePending} 条` }).style.cssText = "font-size:11px;color:var(--text-muted);";

    const selectBtn = right.createEl("button", { text: "全选" });
    selectBtn.style.cssText = "padding:2px 8px;font-size:11px;";
    selectBtn.addEventListener("click", async () => {
      await this._setVisibleQueueSelection(visibleItems, sourceId, true, doneSet);
      this._renderRight();
      this._renderLeft();
    });

    const clearBtn = right.createEl("button", { text: "全取消" });
    clearBtn.style.cssText = "padding:2px 8px;font-size:11px;";
    clearBtn.addEventListener("click", async () => {
      await this._setVisibleQueueSelection(visibleItems, sourceId, false, doneSet);
      this._renderRight();
      this._renderLeft();
    });
  }

  async _setVisibleQueueSelection(items, sourceId, selected, doneSet) {
    const d = this.plugin.data;
    const queueMap = new Map(d.queue.map(q => [q._key || normalizeItemKey(q), q]));
    for (const item of items) {
      const itemKey = item._key || normalizeItemKey(item);
      if (doneSet.has(itemKey)) continue;
      const qItem = queueMap.get(itemKey);
      if (qItem) {
        qItem.selected = selected;
        qItem.orphaned = false;
        delete qItem.orphanedAt;
      } else if (selected) {
        const queued = { ...item, _key: itemKey, sourceId, addedAt: new Date().toISOString(), selected: true };
        d.queue.push(queued);
        queueMap.set(itemKey, queued);
      }
    }
    await this.plugin.save();
  }

  _renderRight() {
    const el = this._rightEl;
    el.empty();

    const src = this._selected
      ? this.plugin.data.sources.find(s => s.id === this._selected)
      : null;

    if (!src) {
      const tip = el.createDiv();
      tip.style.cssText = "display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;gap:10px;color:var(--text-muted);";
      tip.createEl("div", { text: "← 从左侧选择订阅源" }).style.fontSize = "14px";
      tip.createEl("div", { text: "点击后自动加载视频列表" }).style.fontSize = "12px";
      return;
    }

    // Panel header
    const ph = el.createDiv();
    ph.style.cssText = "display:flex;align-items:baseline;gap:10px;padding:10px 16px 8px;border-bottom:1px solid var(--background-modifier-border);";
    const ttl = ph.createEl("span", { text: src.label || src.url });
    ttl.style.cssText = "font-weight:600;font-size:14px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    const sub = ph.createEl("span");
    sub.style.cssText = "font-size:11px;color:var(--text-muted);flex-shrink:0;";
    sub.textContent = src.lastScanned ? `上次扫描: ${this._ago(new Date(src.lastScanned))}` : "从未扫描";

    const items = this._cache[src.id];

    if (items === "loading") {
      const load = el.createDiv();
      load.style.cssText = "display:flex;align-items:center;justify-content:center;height:200px;color:var(--text-muted);font-size:13px;";
      load.textContent = "⏳ 正在获取视频列表…";
      return;
    }

    if (!items) {
      const tip = el.createDiv();
      tip.style.cssText = "display:flex;align-items:center;justify-content:center;height:200px;color:var(--text-muted);font-size:13px;";
      tip.textContent = "正在加载…";
      return;
    }

    if (!items.length) {
      el.createEl("div", { text: "没有找到视频" }).style.cssText = "padding:20px;color:var(--text-muted);font-size:13px;";
      return;
    }

    const doneSet  = new Set(this.plugin.data.completed.map(c => c._key || normalizeItemKey(c)));
    const queueMap = new Map(this.plugin.data.queue.map(q => [q._key || normalizeItemKey(q), q]));
    const visibleItems = this._filterItemsByStatus(items, doneSet);

    this._renderQueueToolbar(el, items, visibleItems, doneSet, src.id);

    if (!visibleItems.length) {
      el.createEl("div", { text: "当前筛选下没有条目" }).style.cssText = "padding:20px;color:var(--text-muted);font-size:13px;";
      return;
    }

    // Card grid
    const grid = el.createDiv();
    grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;padding:14px 16px 24px;";

    for (const item of visibleItems) {
      this._buildCard(grid, item, doneSet, queueMap, src.id);
    }
  }

  // ── Video card ────────────────────────────────────────────────────

  _buildCard(grid, item, doneSet, queueMap, sourceId) {
    const card = grid.createDiv();
    card.style.cssText = "border:1px solid var(--background-modifier-border);border-radius:8px;overflow:hidden;background:var(--background-primary);display:flex;flex-direction:column;transition:box-shadow 0.15s;";
    card.addEventListener("mouseenter", () => card.style.boxShadow = "0 2px 10px rgba(0,0,0,0.12)");
    card.addEventListener("mouseleave", () => card.style.boxShadow = "none");

    // Thumbnail
    const thumb = card.createDiv();
    thumb.style.cssText = "width:100%;aspect-ratio:16/9;background:var(--background-secondary);display:flex;align-items:center;justify-content:center;overflow:hidden;flex-shrink:0;";

    if (item.thumbnail) {
      const img = thumb.createEl("img");
      img.style.cssText = "width:100%;height:100%;object-fit:cover;display:block;";
      img.src = item.thumbnail;
      img.onerror = () => { img.remove(); this._thumbIcon(thumb, item.type); };
    } else if (item.type === "youtube" && item.id && !item.id.startsWith("http")) {
      const img = thumb.createEl("img");
      img.style.cssText = "width:100%;height:100%;object-fit:cover;display:block;";
      img.src = `https://img.youtube.com/vi/${item.id}/mqdefault.jpg`;
      img.onerror = () => { img.remove(); this._thumbIcon(thumb, item.type); };
    } else {
      this._thumbIcon(thumb, item.type);
    }

    // Body
    const body = card.createDiv();
    body.style.cssText = "padding:8px 10px 6px;flex:1;display:flex;flex-direction:column;gap:3px;";

    const titleEl = body.createEl("span", { text: item.title });
    titleEl.style.cssText = "font-size:12px;font-weight:500;line-height:1.4;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;";
    titleEl.title = item.title;

    if (item.uploader) {
      const up = body.createEl("span", { text: item.uploader });
      up.style.cssText = "font-size:11px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    }

    const BADGES = {
      youtube:     ["YouTube",     "#ff0000"],
      bilibili:    ["Bilibili",    "#00a1d6"],
      tiktok:      ["抖音",         "#161823"],
      xiaohongshu: ["小红书",       "#ff5e62"],
      podcast:     ["Podcast",     "#9b59b6"]
    };
    const bd = BADGES[item.type];
    if (bd) {
      const badge = body.createEl("span", { text: bd[0] });
      badge.style.cssText = `font-size:9px;padding:1px 5px;border-radius:3px;background:${bd[1]};color:#fff;font-weight:700;align-self:flex-start;margin-top:2px;`;
    }

    // Bottom action row
    const bottom = card.createDiv();
    bottom.style.cssText = "display:flex;align-items:center;justify-content:space-between;padding:6px 10px;border-top:1px solid var(--background-modifier-border);";

    const left = bottom.createDiv();
    left.style.cssText = "display:flex;align-items:center;gap:5px;";

    const itemKey = normalizeItemKey(item);
    const isDone  = doneSet.has(itemKey);
    const inQueue = queueMap.has(itemKey);
    const qItem   = queueMap.get(itemKey);

    if (isDone) {
      const ok = left.createEl("span", { text: "✅ 已转录" });
      ok.style.cssText = "font-size:11px;color:var(--color-green, green);";
    } else if (inQueue) {
      const cb = left.createEl("input");
      cb.type = "checkbox";
      cb.checked = qItem.selected !== false;
      cb.style.cursor = "pointer";
      cb.addEventListener("change", () => {
        qItem.selected = cb.checked;
        void this.plugin.save();
        this._renderLeft();
      });
      left.createEl("span", { text: "队列中" }).style.cssText = "font-size:11px;color:var(--text-muted);";
    } else {
      const btn = left.createEl("button", { text: "＋ 加入队列" });
      btn.style.cssText = "padding:2px 8px;font-size:11px;";
      btn.addEventListener("click", async e => {
        e.stopPropagation();
        await this._enqueue(item, sourceId);
        this._renderRight();
        this._renderLeft();
      });
    }

    // Duration
    const dur = item.duration || 0;
    if (dur > 0) {
      const h = Math.floor(dur/3600), m = Math.floor((dur%3600)/60), s = dur%60;
      const durStr = h > 0
        ? `${h}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`
        : `${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
      bottom.createEl("span", { text: durStr }).style.cssText = "font-size:10px;color:var(--text-muted);flex-shrink:0;";
    }
  }

  _thumbIcon(el, type) {
    const icons = { youtube:"🎬", bilibili:"📺", tiktok:"📱", xiaohongshu:"📕", podcast:"🎙" };
    const s = el.createEl("span");
    s.style.cssText = "font-size:28px;opacity:0.25;";
    s.textContent = icons[type] || "🎬";
  }

  // ── Enqueue ───────────────────────────────────────────────────────

  async _enqueue(item, sourceId) {
    const d = this.plugin.data;
    const itemKey = normalizeItemKey(item);
    if (
      d.completed.some(c => (c._key || normalizeItemKey(c)) === itemKey) ||
      d.queue.some(q => (q._key || normalizeItemKey(q)) === itemKey)
    ) return;
    d.queue.push({ ...item, _key: itemKey, sourceId, addedAt: new Date().toISOString(), selected: true });
    await this.plugin.save();
  }

  // ── Scan ──────────────────────────────────────────────────────────

  async _doScan(sourceId, force) {
    if (!force && this._cache[sourceId] && this._cache[sourceId] !== "loading") return;

    this._cache[sourceId] = "loading";
    this._renderRight();

    try {
      const src = this.plugin.data.sources.find(s => s.id === sourceId);
      if (!src) return;

      let items = [];
      if      (src.type === "youtube")     items = await this.plugin.fetchYouTubeItems(src);
      else if (src.type === "bilibili")    items = await this.plugin.fetchBilibiliItems(src);
      else if (src.type === "tiktok")      items = await this.plugin.fetchTikTokItems(src);
      else if (src.type === "xiaohongshu") items = await this.plugin.fetchXiaohongshuItems(src);
      else if (src.type === "podcast")     items = await this.plugin.fetchPodcastItems(src);

      this.plugin.reconcileQueueWithSource(src.id, items);
      this._cache[sourceId] = items;
      src.lastScanned = new Date().toISOString();
      await this.plugin.save();
    } catch(e) {
      this._cache[sourceId] = [];
      new Notice("扫描失败: " + (e?.message || String(e)));
      console.error("[VideoTranscript] scan error", e);
    }

    this._renderLeft();
    this._renderRight();
  }

  // ── Context menu ──────────────────────────────────────────────────

  _ctxMenu(e, src) {
    const menu = new Menu();
    menu.addItem(i => i.setTitle("立即扫描").setIcon("refresh-cw").onClick(() => void this._doScan(src.id, true)));
    menu.addItem(i => i.setTitle("删除订阅源").setIcon("trash").onClick(async () => {
      this.plugin.data.sources = this.plugin.data.sources.filter(s => s.id !== src.id);
      delete this._cache[src.id];
      if (this._selected === src.id) this._selected = null;
      await this.plugin.save();
      this.refresh();
    }));
    menu.showAtMouseEvent(e);
  }

  // ── Add source modal ──────────────────────────────────────────────

  _addModal() {
    const modal = new Modal(this.app);
    modal.titleEl.setText("添加订阅源");
    const { contentEl } = modal;

    let selType = "youtube", inpUrl = "", inpLabel = "";

    new Setting(contentEl).setName("平台类型").addDropdown(d => d
      .addOption("youtube",     "📺 YouTube 播放列表")
      .addOption("bilibili",    "📁 B站收藏夹 (media_id)")
      .addOption("tiktok",      "📱 抖音/TikTok（单视频或合集）")
      .addOption("xiaohongshu", "📕 小红书（单条视频笔记或收藏夹）")
      .addOption("podcast",     "🎙 播客 RSS 订阅")
      .setValue(selType).onChange(v => { selType = v; })
    );

    new Setting(contentEl)
      .setName("链接 / ID")
      .setDesc("YouTube: 播放列表URL | B站: media_id数字或favlist URL | 抖音: 视频链接 / 收藏夹(user/self?showTab=favorite_collection) | 小红书: board/收藏夹/收藏页 URL | 播客: RSS URL")
      .addText(t => {
        t.setPlaceholder("https://...").onChange(v => { inpUrl = v.trim(); });
        t.inputEl.style.width = "300px";
      });

    new Setting(contentEl)
      .setName("备注名（可选）")
      .addText(t => t.setPlaceholder("我的播放列表").onChange(v => { inpLabel = v.trim(); }));

    new Setting(contentEl).addButton(b => b.setButtonText("添加").setCta().onClick(async () => {
      if (!inpUrl) { new Notice("请输入链接或 ID"); return; }
      const normalizedUrl = normalizeSourceUrl(selType, inpUrl);
      if (selType === "xiaohongshu" && isXiaohongshuSingleNoteUrl(normalizedUrl)) {
        const items = await this.plugin.fetchXiaohongshuItems({ id: "manual-xhs", type: "xiaohongshu", url: normalizedUrl, label: "小红书单条" });
        let added = 0;
        for (const item of items) {
          const itemKey = item._key || normalizeItemKey(item);
          if (this.plugin.data.completed.some(c => (c._key || normalizeItemKey(c)) === itemKey)) continue;
          if (this.plugin.data.queue.some(q => (q._key || normalizeItemKey(q)) === itemKey)) continue;
          this.plugin.data.queue.push({ ...item, _key: itemKey, addedAt: new Date().toISOString(), selected: true, manual: true });
          added++;
        }
        await this.plugin.save();
        modal.close();
        this.refresh();
        new Notice(added ? `已加入队列 ${added} 条；单条小红书不会显示在左侧订阅源。` : "该条目已存在于队列或已完成。");
        return;
      }
      if (selType === "xiaohongshu" && !isXiaohongshuCollectionUrl(normalizedUrl)) {
        new Notice("小红书订阅源只接受 board/收藏夹/收藏页链接；单条 explore 链接请用快速转录或加入队列。", 8000);
        return;
      }
      this.plugin.data.sources.push({
        id: "src-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
        type: selType, url: normalizedUrl,
        label: inpLabel || sourceDisplayLabel(selType, normalizedUrl),
        lastScanned: null, enabled: true
      });
      await this.plugin.save();
      modal.close();
      this.refresh();
    }));

    modal.open();
  }

  // ── Utility ───────────────────────────────────────────────────────

  _ago(date) {
    const diff = Math.max(0, Date.now() - date.getTime());
    const mins = Math.floor(diff / 60000);
    if (mins < 1)  return "刚刚";
    if (mins < 60) return `${mins} 分钟前`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24)  return `${hrs} 小时前`;
    return `${Math.floor(hrs / 24)} 天前`;
  }
}

// ══════════════════════════════════════════════════════════════════════
//  Quick-transcribe Modal（命令面板：输入链接直接转录）
// ══════════════════════════════════════════════════════════════════════

class TranscriptUrlModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "快速转录" }).style.margin = "0 0 12px";
    let val = "", submitBtn = null;

    new Setting(contentEl)
      .setName("链接 / BV号 / 音频地址")
      .setDesc("支持 YouTube、B站、抖音、播客音频直链")
      .addText(t => {
        t.setPlaceholder("https://... 或 BVxxxxxx").onChange(v => { val = v.trim(); });
        t.inputEl.style.width = "320px";
        t.inputEl.addEventListener("keydown", e => { if (e.key === "Enter" && submitBtn) submitBtn.click(); });
      });

    new Setting(contentEl).addButton(b => {
      b.setButtonText("开始转录").setCta().onClick(async () => {
        if (!val) return;
        this.close();
        await this.plugin.transcribeByUrl(val);
      });
      submitBtn = b.buttonEl;
    });
  }

  onClose() { this.contentEl.empty(); }
}

// ══════════════════════════════════════════════════════════════════════
//  Settings Tab
// ══════════════════════════════════════════════════════════════════════

class TranscriptSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const p = this.plugin;
    const s = p.data.settings;

    // ── yt-dlp ──
    new Setting(containerEl).setName("yt-dlp 引擎").setHeading();

    new Setting(containerEl)
      .setName("yt-dlp 路径")
      .setDesc("可执行文件路径，留空使用 PATH 中的 yt-dlp")
      .addText(t => t.setPlaceholder("yt-dlp").setValue(s.ytdlpPath)
        .onChange(async v => { s.ytdlpPath = v.trim() || "yt-dlp"; await p.save(); }))
      .addButton(b => b.setButtonText("检测").onClick(async () => {
        const ok = await p.checkYtdlp();
        new Notice(ok ? "yt-dlp 可用 ✅" : "yt-dlp 未找到 ❌  →  winget install yt-dlp");
      }));

    new Setting(containerEl)
      .setName("Cookie 来源（浏览器）")
      .setDesc("直接读取浏览器 Cookie。注意：Chrome 运行时可能报锁定错误，此时用下方的 cookies.txt 方案替代")
      .addDropdown(d => d
        .addOption("none",    "不使用")
        .addOption("edge",    "Edge")
        .addOption("chrome",  "Chrome")
        .addOption("firefox", "Firefox")
        .setValue(s.cookiesBrowser)
        .onChange(async v => { s.cookiesBrowser = v; await p.save(); })
      );

    new Setting(containerEl)
      .setName("cookies.txt 路径（推荐）")
      .setDesc("支持单个 .txt 文件或目录。目录模式下根据 URL 自动匹配 bilibili.com / douyin.com / youtube.com 的 cookies。扩展「Get cookies.txt LOCALLY」导出")
      .addText(t => {
        t.setPlaceholder("C:\\Users\\xxx\\cookies.txt").setValue(s.cookiesFile || "")
          .onChange(async v => { s.cookiesFile = v.trim(); await p.save(); });
        t.inputEl.style.width = "280px";
      })
      .addButton(b => b.setButtonText("清除").onClick(async () => { s.cookiesFile = ""; await p.save(); this.display(); }));

    new Setting(containerEl)
      .setName("字幕语言优先级")
      .setDesc("逗号分隔，yt-dlp 按顺序选择")
      .addText(t => t.setPlaceholder("zh-Hans,zh-Hant,zh,en").setValue(s.subLangs)
        .onChange(async v => { s.subLangs = v.trim() || "zh-Hans,zh-Hant,zh,en"; await p.save(); }));

    // ── 过滤 ──
    new Setting(containerEl).setName("扫描过滤").setHeading();

    new Setting(containerEl)
      .setName("每次最多加载条数")
      .setDesc("每个播放列表/收藏夹最多获取多少条（避免全量加载卡顿）")
      .addSlider(sl => sl.setLimits(10, 200, 10).setValue(s.playlistEnd).setDynamicTooltip()
        .onChange(async v => { s.playlistEnd = v; await p.save(); }));

    new Setting(containerEl)
      .setName("Shorts 过滤（秒）")
      .setDesc("扫描时跳过短于此时间的视频")
      .addSlider(sl => sl.setLimits(0, 300, 1).setValue(s.minDuration).setDynamicTooltip()
        .onChange(async v => { s.minDuration = v; await p.save(); }));

    new Setting(containerEl)
      .setName("笔记保存文件夹")
      .addText(t => t.setPlaceholder("Transcripts").setValue(s.outputFolder)
        .onChange(async v => { s.outputFolder = v.trim() || "Transcripts"; await p.save(); }));

    new Setting(containerEl)
      .setName("小红书图片附件文件夹")
      .setDesc("小红书图文帖子的图片存放路径（相对 vault 根目录）。留空则保存在笔记文件夹的 _assets 子目录中。")
      .addText(t => t.setPlaceholder("Attachments/小红书").setValue(s.xhsAttachmentFolder || "")
        .onChange(async v => { s.xhsAttachmentFolder = v.trim(); await p.save(); }));

    // ── 自动扫描 ──
    new Setting(containerEl).setName("自动扫描").setHeading();

    new Setting(containerEl)
      .setName("启用自动扫描")
      .addToggle(t => t.setValue(s.autoScan).onChange(async v => {
        s.autoScan = v; await p.save();
        v ? p.startAutoScan() : p.stopAutoScan();
      }));

    new Setting(containerEl)
      .setName("扫描间隔（小时）")
      .addSlider(sl => sl.setLimits(1, 24, 1).setValue(s.scanIntervalHours).setDynamicTooltip()
        .onChange(async v => { s.scanIntervalHours = v; await p.save(); }));

    // ── 播客 ──
    new Setting(containerEl).setName("AI 语音转录 (Whisper)").setHeading();

    new Setting(containerEl)
      .setName("AI 转录方式")
      .setDesc("auto: 小文件用 Groq 云端，大文件用本地 Whisper | groq: 仅 Groq 云端 | local-whisper: 仅本地 Whisper")
      .addDropdown(d => d
        .addOption("auto",           "自动（推荐）")
        .addOption("groq",           "仅 Groq 云端")
        .addOption("local-whisper",  "仅本地 Whisper")
        .setValue(s.whisperMode || "auto")
        .onChange(async v => { s.whisperMode = v; await p.save(); })
      );

    new Setting(containerEl)
      .setName("Whisper 命令路径")
      .setDesc("默认 whistle。可填写完整路径，如 Python Scripts 下的 whisper.exe")
      .addText(t => t.setPlaceholder("whisper").setValue(s.whisperPath || "whisper")
        .onChange(async v => { s.whisperPath = v.trim() || "whisper"; await p.save(); }));

    new Setting(containerEl)
      .setName("Whisper 模型")
      .setDesc("模型越大越准但越慢。建议 medium")
      .addDropdown(d => d
        .addOption("base",     "base")
        .addOption("small",    "small")
        .addOption("medium",   "medium (推荐)")
        .addOption("large-v3", "large-v3")
        .setValue(s.whisperModel || "medium")
        .onChange(async v => { s.whisperModel = v; await p.save(); })
      );

    new Setting(containerEl)
      .setName("Whisper 语言")
      .setDesc("默认 Chinese。auto 为自动检测")
      .addText(t => t.setPlaceholder("Chinese").setValue(s.whisperLanguage || "Chinese")
        .onChange(async v => { s.whisperLanguage = v.trim() || "Chinese"; await p.save(); }));

    new Setting(containerEl).setName("云端 Whisper (Groq)").setHeading();

    new Setting(containerEl)
      .setName("Groq API Key")
      .setDesc("免费申请 console.groq.com")
      .addText(t => t.setPlaceholder("gsk_...").setValue(s.groqApiKey)
        .onChange(async v => { s.groqApiKey = v.trim(); await p.save(); }))
      .addButton(b => b.setButtonText("申请").onClick(() => window.open("https://console.groq.com/keys", "_blank")));

    // ── 数据 ──
    new Setting(containerEl).setName("数据管理").setHeading();

    new Setting(containerEl)
      .setName(`队列 ${p.data.queue.length} 条 · 已完成 ${p.data.completed.length} 条`)
      .addButton(b => b.setButtonText("重置全部数据").setWarning().onClick(async () => {
        p.data = makeDefaultData();
        await p.save();
        new Notice("已重置");
        const v = p.getDashboardView();
        if (v) v.refresh();
        this.display();
      }));
  }
}

// ══════════════════════════════════════════════════════════════════════
//  Main Plugin
// ══════════════════════════════════════════════════════════════════════

module.exports = class VideoTranscriptPlugin extends Plugin {

  async onload() {
    const saved = await this.loadData();
    this.data = normalizeData(Object.assign(makeDefaultData(), saved || {}));
    this.data.settings = Object.assign(makeDefaultData().settings, saved?.settings || {});

    this.registerView(VIEW_TYPE, leaf => new VideoDashboardView(leaf, this));

    this.addRibbonIcon("play-circle", "视频转录 Dashboard", () => { void this.openDashboard(); });

    this.addCommand({ id: "open-dashboard",        name: "打开视频转录 Dashboard", callback: () => this.openDashboard() });
    this.addCommand({ id: "quick-transcribe",       name: "快速转录（输入链接）",   callback: () => new TranscriptUrlModal(this.app, this).open() });
    this.addCommand({ id: "transcribe-selected",    name: "转录队列中已选条目",      callback: () => this.transcribeSelected() });
    this.addCommand({ id: "xhs-login",              name: "小红书：打开登录窗口",    callback: () => this.openXhsLoginWindow() });
    this.addCommand({ id: "douyin-login",           name: "抖音：打开登录窗口",       callback: () => this.openDouyinLoginWindow() });

    this.addSettingTab(new TranscriptSettingTab(this.app, this));

    const ok = await this.checkYtdlp();
    if (!ok) new Notice("⚠️ yt-dlp 未安装，请在终端运行: winget install yt-dlp", 0);

    if (this.data.settings.autoScan) this.startAutoScan();
  }

  onunload() { this.stopAutoScan(); }

  async save() { this.data = normalizeData(this.data); await this.saveData(this.data); }

  getDashboardView() {
    return this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]?.view || null;
  }

  async openDashboard() {
    const ws = this.app.workspace;
    const existing = ws.getLeavesOfType(VIEW_TYPE);
    for (const leaf of existing) leaf.detach();
    const leaf = ws.getLeaf(true);
    await leaf.setViewState({ type: VIEW_TYPE });
    ws.revealLeaf(leaf);
  }

  // ── Auto-scan ────────────────────────────────────────────────────

  startAutoScan() {
    this.stopAutoScan();
    const ms = (this.data.settings.scanIntervalHours || 6) * 3600 * 1000;
    this._timer = window.setInterval(() => void this.scanAllSources(), ms);
  }

  stopAutoScan() {
    if (this._timer) { window.clearInterval(this._timer); this._timer = null; }
  }

  // ══════════════════════════════════════════════════════════════════
  //  yt-dlp core
  // ══════════════════════════════════════════════════════════════════

  checkYtdlp() {
    return this.runYtdlp(["--version"]).then(() => true).catch(() => false);
  }

  runYtdlp(args) {
    const bin = (this.data.settings.ytdlpPath || "yt-dlp").trim();
    const fullArgs = [...args, "--encoding", "utf-8"];
    return new Promise((resolve, reject) => {
      const child = spawn(bin, fullArgs, {
        env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
        stdio: ["ignore","pipe","pipe"],
        windowsHide: true
      });
      let out = "", err = "";
      child.stdout.on("data", d => { out += d.toString("utf8"); });
      child.stderr.on("data", d => { err += d.toString("utf8"); });
      child.on("close", code => {
        if (code === 0) resolve(out.trim());
        else reject(new Error(err.trim() || `yt-dlp exited ${code}`));
      });
      child.on("error", e => reject(new Error(`无法启动 yt-dlp (${bin}): ${e.message}`)));
    });
  }

  get cookieArgs() {
    const s = this.data.settings;
    // Single cookie file (backward compatible)
    if (s.cookiesFile && s.cookiesFile.trim()) {
      try {
        const st = fs.statSync(s.cookiesFile.trim());
        if (st.isFile()) return ["--cookies", s.cookiesFile.trim()];
      } catch (_) { /* path doesn't exist; fall through */ }
    }
    if (s.cookiesBrowser && s.cookiesBrowser !== "none") return ["--cookies-from-browser", s.cookiesBrowser];
    return [];
  }

  // Pick a host-specific cookie file from a directory or a single file.
  // Priority: bilibili.com > douyin.com > youtube.com
  cookieArgsForUrl(url) {
    const s = this.data.settings;
    if (!s.cookiesFile || !s.cookiesFile.trim()) return this.cookieArgs;

    const cf = s.cookiesFile.trim();
    try {
      const st = fs.statSync(cf);
      if (st.isFile()) return ["--cookies", cf];         // single file
      if (st.isDirectory()) {
        // Match by host keywords
        const files = fs.readdirSync(cf).filter(f => f.endsWith(".txt"));
        const host = (url||"").toLowerCase();
        const isBili  = host.includes("bilibili");
        const isDouyin = host.includes("douyin");
        const isYT    = host.includes("youtube") || host.includes("youtu.be");
        const isXHS   = host.includes("xiaohongshu") || host.includes("xhslink");
        const pick = (kw) => files.find(f => f.toLowerCase().includes(kw));
        if (isBili) {
          const match = pick("bilibili.com") || pick("bilibili");
          if (match) return ["--cookies", path.join(cf, match)];
        }
        if (isDouyin) {
          const match = pick("douyin.com") || pick("douyin");
          if (match) return ["--cookies", path.join(cf, match)];
        }
        if (isXHS) {
          const match = pick("xiaohongshu.com") || pick("xiaohongshu") || pick("xhslink");
          if (match) return ["--cookies", path.join(cf, match)];
        }
        if (isYT) {
          const match = pick("youtube.com") || pick("youtube");
          if (match) return ["--cookies", path.join(cf, match)];
        }
        // No matching cookies file → for douyin/specific platforms, return empty
        if (isDouyin) return [];
        if (isXHS) return [];
        return [];  // no matching cookies file
      }
    } catch (_) { /* path doesn't exist */ }
    return this.cookieArgs;
  }

  // Pre-check: for platforms that need cookies, verify they exist before attempting yt-dlp
  ensureCookiesForUrl(url, type) {
    const s = this.data.settings;
    if ((type === "xiaohongshu" || /xiaohongshu|xhslink/i.test(url || "")) && /[?&]xsec_token=/i.test(url || "")) {
      return;
    }
    // Only check when cookiesFile is set (directory mode)
    if (!s.cookiesFile || !s.cookiesFile.trim()) return; // no cookies config, let yt-dlp try

    const cf = s.cookiesFile.trim();
    try {
      const st = fs.statSync(cf);
      if (!st.isDirectory()) return; // single file mode, let yt-dlp handle
      const files = fs.readdirSync(cf).filter(f => f.endsWith(".txt"));
      const host = (url||"").toLowerCase();

      if (type === "tiktok" || host.includes("douyin")) {
        const match = files.find(f => f.toLowerCase().includes("douyin.com") || f.toLowerCase().includes("douyin"));
        if (!match) throw new Error(
          "未找到 douyin.com cookies.txt。\n" +
          "请用浏览器扩展「Get cookies.txt LOCALLY」在 douyin.com 页面导出 cookies.txt，\n" +
          "确保文件名包含 douyin.com，放到 cookies 目录: " + cf
        );
        const cookiePath = path.join(cf, match);
        try {
          const cookieStat = fs.statSync(cookiePath);
          if (cookieStat.size < 1024) throw new Error(
            "抖音 cookies 文件过小 (" + cookieStat.size + " bytes)，可能导出失败或已过期。\n" +
            "请用浏览器扩展「Get cookies.txt LOCALLY」在 douyin.com 页面重新导出 cookies.txt。\n" +
            "文件路径: " + cookiePath
          );
        } catch(e) { if (e.message && e.message.includes("cookies")) throw e; }
      }
      if (type === "xiaohongshu" || host.includes("xiaohongshu") || host.includes("xhslink")) {
        const has = files.some(f => f.toLowerCase().includes("xiaohongshu") || f.toLowerCase().includes("xhslink"));
        if (!has) throw new Error(
          "未找到 xiaohongshu.com cookies.txt。\n" +
          "请用浏览器扩展导出小红书的 cookies.txt（文件名含 xiaohongshu），放到 cookies 目录: " + cf
        );
      }
    } catch(e) {
      if (e.message && (e.message.includes("未找到") || e.message.includes("请用"))) throw e;
      // stat/readdir error → ignore, let yt-dlp handle
    }
  }

  isCookieError(msg) {
    return /cookie/i.test(msg) || /Could not copy/i.test(msg) || /keyring/i.test(msg) || /fresh cookies/i.test(msg);
  }

  cookieErrorHint(errMsg, srcType) {
    if (/fresh cookies/i.test(errMsg) || /login/i.test(errMsg)) {
      if (srcType === "tiktok") return "请导出 抖音 (douyin.com) cookies.txt 到 cookies 目录。使用浏览器扩展「Get cookies.txt LOCALLY」在 douyin.com 页面导出。";
      if (srcType === "xiaohongshu") return "请导出 小红书 (xiaohongshu.com) cookies.txt 到 cookies 目录。";
      if (srcType === "bilibili") return "B站 cookies 可能已过期。请在浏览器中重新登录 B站，然后重新导出 bilibili.com 的 cookies.txt。";
      return "Cookies 可能已过期，请重新导出对应平台的 cookies.txt。";
    }
    if (/Could not copy/i.test(errMsg) || /keyring/i.test(errMsg)) return "浏览器 Cookie 被锁定。请关闭浏览器后重试，或改用 cookies.txt 文件方案。";
    if (/Permission|cannot open/i.test(errMsg)) return "cookies 文件路径权限错误，请检查文件路径或目录是否存在。";
    return null;
  }

  // Run yt-dlp; if cookie reading fails (browser locked), auto-retry without cookies
  async runYtdlpFallback(args, url) {
    const ca = url ? this.cookieArgsForUrl(url) : this.cookieArgs;
    if (!ca.length) return this.runYtdlp(args);
    try {
      return await this.runYtdlp([...args, ...ca]);
    } catch(e) {
      if (this.isCookieError(e.message)) {
        const hint = this.cookieErrorHint(e.message);
        const msg = "⚠️ Cookie 读取失败" + (hint ? ": " + hint : "（浏览器锁定），以无认证模式重试");
        new Notice(msg, 5000);
        return this.runYtdlp(args);
      }
      throw e;
    }
  }

  // ══════════════════════════════════════════════════════════════════
  //  Scan scheduling（auto-scan: adds new items to queue automatically）
  // ══════════════════════════════════════════════════════════════════

  async scanAllSources() {
    const sources = this.data.sources.filter(s => s.enabled);
    if (!sources.length) { new Notice("没有订阅源，请先在 Dashboard 中添加。"); return; }
    const notice = new Notice("正在扫描所有订阅源…", 0);
    let added = 0;
    for (const src of sources) {
      try { added += await this._autoScanSource(src); }
      catch(e) { console.warn("[Transcript] auto-scan failed:", src.label, e?.message); }
    }
    notice.hide();
    new Notice(added ? `自动扫描完成，新增 ${added} 条到队列 ✅` : "自动扫描完成，没有新内容。");
    const view = this.getDashboardView();
    if (view) view.refresh();
  }

  async _autoScanSource(src) {
    let items = [];
    if      (src.type === "youtube")     items = await this.fetchYouTubeItems(src);
    else if (src.type === "bilibili")    items = await this.fetchBilibiliItems(src);
    else if (src.type === "tiktok")      items = await this.fetchTikTokItems(src);
    else if (src.type === "xiaohongshu") items = await this.fetchXiaohongshuItems(src);
    else if (src.type === "podcast")     items = await this.fetchPodcastItems(src);

    this.reconcileQueueWithSource(src.id, items);
    const doneIds  = new Set(this.data.completed.map(c => c._key || normalizeItemKey(c)));
    const queueIds = new Set(this.data.queue.map(q => q._key || normalizeItemKey(q)));
    let added = 0;
    for (const item of items) {
      const itemKey = item._key || normalizeItemKey(item);
      if (doneIds.has(itemKey) || queueIds.has(itemKey)) continue;
      // Only filter by minDuration when we actually know the duration (duration > 0)
      if (item.type !== "podcast" && item.duration > 0 && item.duration < this.data.settings.minDuration) continue;
      this.data.queue.push({ ...item, sourceId: src.id, addedAt: new Date().toISOString(), selected: true });
      added++;
    }
    src.lastScanned = new Date().toISOString();
    await this.save();
    return added;
  }

  reconcileQueueWithSource(sourceId, items) {
    const liveKeys = new Set(items.map(i => i._key || normalizeItemKey(i)));
    for (const q of this.data.queue) {
      if (q.sourceId !== sourceId) continue;
      const key = q._key || normalizeItemKey(q);
      if (!liveKeys.has(key)) {
        q.selected = false;
        q.orphaned = true;
        q.orphanedAt = new Date().toISOString();
      } else if (q.orphaned) {
        q.orphaned = false;
        delete q.orphanedAt;
      }
    }
  }

  // ══════════════════════════════════════════════════════════════════
  //  Fetch items per platform
  // ══════════════════════════════════════════════════════════════════

  async fetchYouTubeItems(src) {
    const s = this.data.settings;
    const out = await this.runYtdlpFallback([
      src.url, "--flat-playlist",
      "--playlist-end", String(s.playlistEnd || 50),
      "--print", "%(id)s\t%(title)s\t%(duration)s\t%(uploader)s\t%(upload_date)s\t%(thumbnail)s",
    ], src.url);
    return this.parseFlatItems(out, "youtube");
  }

  async fetchBilibiliItems(src) {
    // URL already normalized by normalizeData → medialist/detail/ml{fid}
    const url = normalizeSourceUrl("bilibili", src.url);
    src.url = url;  // write back

    // Try flat-playlist first (fast). If titles come back as NA, refetch with full info.
    const out = await this.runYtdlpFallback([
      url, "--flat-playlist",
      "--playlist-end", String(this.data.settings.playlistEnd || 50),
      "--print", "%(id)s\t%(title)s\t%(duration)s\t%(uploader)s\t%(upload_date)s\t%(thumbnail)s",
      "--ignore-errors",
    ], url);
    let items = this.parseFlatItems(out, "bilibili");

    // If all titles are still IDs or thumbnails are missing (flat-playlist gave no metadata), refetch with full info
    const allNA = items.length > 0 && items.every(i => i.title === i.id || !i.thumbnail);
    if (allNA) {
      const out2 = await this.runYtdlpFallback([
        url, "--no-download",
        "--playlist-end", String(this.data.settings.playlistEnd || 50),
        "--print", "%(id)s\t%(title)s\t%(duration)s\t%(uploader)s\t%(upload_date)s\t%(thumbnail)s",
        "--ignore-errors",
      ], url);
      items = this.parseFlatItems(out2, "bilibili");
    }
    return items;
  }

  async fetchTikTokItems(src) {
    let url = normalizeSourceUrl("tiktok", src.url);
    src.url = url;  // write back

    // Douyin short link: can't resolve without browser; prompt user
    if (/v\.douyin\.com/i.test(url)) {
      throw new Error(
        "抖音短链 (v.douyin.com) 暂不支持扫描。\n" +
        "请在浏览器中打开短链，复制最终页面的 douyin.com/video/{id} 地址。"
      );
    }

    // Douyin video page: generate a single-entry list (don't call yt-dlp for scanning)
    const vidMatch = url.match(/douyin\.com\/video\/(\d+)/);
    if (vidMatch) {
      return [{
        id: `douyin_${vidMatch[1]}`, type: "tiktok",
        title: `抖音视频 ${vidMatch[1]}`,
        url: `https://www.douyin.com/video/${vidMatch[1]}`,
        duration: 0, uploader: "", uploadDate: ""
      }];
    }

    // Douyin user page: favorites tab → direct API; bare user page unsupported
    if (/douyin\.com\/user\//i.test(url) || /tiktok\.com\/@[^/]+\/?$/.test(url)) {
      if (/showTab=favorite_collection|showSubTab=favorite_folder/i.test(url)) return await this.fetchDouyinFavoritesViaApi(src);
      throw new Error(
        "抖音/TikTok 用户主页不受 yt-dlp 支持。\n" +
        "请改用：① 抖音单个视频链接  ② 公开合集链接（douyin.com/collection/xxx）\n" +
        "③ 收藏夹: douyin.com/user/self?showTab=favorite_collection"
      );
    }

    // For everything else (TikTok playlist etc.), try yt-dlp
    const out = await this.runYtdlpFallback([
      url, "--flat-playlist",
      "--playlist-end", String(this.data.settings.playlistEnd || 50),
      "--print", "%(id)s\t%(title)s\t%(duration)s\t%(uploader)s\t%(upload_date)s\t%(thumbnail)s",
      "--ignore-errors",
    ], url);
    return this.parseFlatItems(out, "tiktok");
  }

  // ── 抖音收藏夹：直接 API 调用（无需 BrowserWindow，彻底避免系统协议弹窗）────
  //  参照 jiji262/douyin-downloader 的做法，直接请求 /aweme/v1/web/aweme/favorite/
  //  配合登录时存入 Electron session 的 cookies 或 cookies.txt 文件即可。

  async fetchDouyinFavoritesViaApi(src) {
    const limit = this.data.settings.playlistEnd || 50;

    // Priority 1: cookies from Electron session (populated by login window)
    let cookieHeader = await this.getDouyinSessionCookies();
    // Priority 2: cookies.txt file
    if (!cookieHeader) cookieHeader = this.readDouyinCookiesFromFile();

    if (!cookieHeader) {
      throw new Error(
        "抖音收藏夹需要登录态。\n" +
        "① 点击「抖音：打开登录窗口」→ 在弹出窗口中登录抖音后关闭\n" +
        "② 或将 douyin.com 的 cookies.txt 放入插件 cookies 目录"
      );
    }

    // Verify cookies include real auth tokens (not just anonymous tracking cookies)
    const hasAuth = /(?:^|;\s*)(?:sid_guard|odin_tt|sessionid|LOGIN_STATUS)\s*=/i.test(cookieHeader);
    if (!hasAuth) {
      throw new Error(
        "检测到抖音 Cookies 中没有登录凭证（缺少 sid_guard / odin_tt）。\n" +
        "请点击「抖音：打开登录窗口」，确认完整登录后关闭窗口，再重新扫描。"
      );
    }

    const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
    // Extract values that some Douyin endpoints require as URL params (not just Cookie)
    const getCookieVal = name => (cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`)) || [])[1] || "";
    const msToken    = getCookieVal("msToken");
    const csrfToken  = getCookieVal("passport_csrf_token");
    const baseHeaders = {
      "Cookie": cookieHeader,
      "Referer": "https://www.douyin.com/",
      "User-Agent": UA,
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      ...(csrfToken ? { "X-Secsdk-Csrf-Token": csrfToken } : {}),
    };

    // Try 收藏夹 first, fall back to 喜欢 (liked).
    // Response structures differ per endpoint:
    //   /collects/video/list/ → { collect_list: [{ aweme_info: {...} }], cursor, has_more }
    //   /aweme/favorite/      → { aweme_list: [{...}], max_cursor, has_more }
    // /collects/ requires msToken as a URL query param (status_code 4 without it)
    const ms = msToken ? `&msToken=${encodeURIComponent(msToken)}` : "";
    const endpoints = [
      {
        name: "收藏夹",
        urlFn: (cursor, n) => `https://www.douyin.com/aweme/v1/web/collects/video/list/?cursor=${cursor}&count=${n}&device_platform=webapp&aid=6383&channel=channel_pc_web${ms}`,
        getItems: json => (json.collect_list || []).map(c => c.aweme_info || c).filter(x => x && (x.aweme_id || x.awemeId)),
        getNextCursor: json => json.cursor || 0,
      },
      {
        name: "喜欢列表",
        urlFn: (cursor, n) => `https://www.douyin.com/aweme/v1/web/aweme/favorite/?max_cursor=${cursor}&count=${n}&device_platform=webapp&aid=6383&channel=channel_pc_web${ms}`,
        getItems: json => json.aweme_list || [],
        getNextCursor: json => json.max_cursor || 0,
      },
    ];

    for (const ep of endpoints) {
      const items = [];
      let cursor = 0;
      let hasMore = 1;
      let page = 0;
      let epFailed = false;

      while (hasMore && items.length < limit && page < 20) {
        const count = Math.min(20, limit - items.length);
        let json;
        try {
          const resp = await requestUrl({ url: ep.urlFn(cursor, count), method: "GET", headers: baseHeaders });
          json = resp.json;
        } catch(e) {
          console.warn(`[Transcript] Douyin ${ep.name} request failed:`, e?.message || e);
          epFailed = true; break;
        }

        if (!json) { epFailed = true; break; }

        if (json.status_code && json.status_code !== 0) {
          const msg = json.status_msg || `状态码 ${json.status_code}`;
          console.warn(`[Transcript] Douyin ${ep.name} API error:`, msg, json);
          if ([8, 10218, 2183].includes(json.status_code)) {
            throw new Error(`抖音登录已过期（${msg}）。\n请重新登录：点击「抖音：打开登录窗口」。`);
          }
          epFailed = true; break;
        }

        const rawList = ep.getItems(json);
        console.log(`[Transcript] Douyin ${ep.name} page ${page}: status=${json.status_code} rawList=${rawList.length} has_more=${json.has_more}`);
        for (const aweme of rawList) {
          const item = this.normalizeDouyinAwemeItem(aweme);
          if (item) items.push(item);
        }

        hasMore = json.has_more;
        cursor = ep.getNextCursor(json);
        page++;
      }

      if (!epFailed && items.length > 0) {
        console.log(`[Transcript] Douyin ${ep.name}: ${items.length} items total`);
        return items.slice(0, limit).map(item => ({
          id: `douyin_${item.id}`,
          type: "tiktok",
          title: item.title || `抖音视频 ${item.id}`,
          url: `https://www.douyin.com/video/${item.id}`,
          duration: item.duration || 0,
          uploader: item.uploader || "",
          uploadDate: item.uploadDate || "",
          thumbnail: item.thumbnail || "",
          _key: `tiktok:${item.id}`
        }));
      }
    }

    throw new Error(
      "抖音收藏夹和喜欢列表均未返回数据。\n" +
      "① 确认账号的收藏夹/喜欢列表不为空\n" +
      "② 重新登录：点击「抖音：打开登录窗口」后再扫描"
    );
  }

  async getDouyinSessionCookies() {
    try {
      let session = null;
      try {
        session = require("@electron/remote").session?.fromPartition("persist:video-transcript-douyin");
      } catch (_) {}
      if (!session) {
        const electron = require("electron");
        session = (electron.remote?.session || electron.session)?.fromPartition?.("persist:video-transcript-douyin");
      }
      if (!session) return "";
      // Query by URL to capture httpOnly cookies and cookies without a leading-dot domain
      const cookies = await session.cookies.get({ url: "https://www.douyin.com" });
      if (!cookies.length) return "";
      const header = cookies.map(c => `${c.name}=${c.value}`).join("; ");
      console.log("[Transcript] Douyin session cookies found:", cookies.map(c => c.name).join(", "));
      return header;
    } catch(e) {
      console.warn("[Transcript] getDouyinSessionCookies:", e?.message || e);
      return "";
    }
  }

  readDouyinCookiesFromFile() {
    const args = this.cookieArgsForUrl("https://www.douyin.com/");
    const idx = args.indexOf("--cookies");
    if (idx === -1 || !args[idx + 1]) return "";
    try {
      const lines = fs.readFileSync(args[idx + 1], "utf-8").split(/\r?\n/);
      const pairs = [];
      for (const line of lines) {
        if (!line || line.startsWith("#")) continue;
        const cols = line.split("\t");
        if (cols.length < 7) continue;
        if (!cols[0].includes("douyin.com")) continue;
        const name = cols[5];
        const value = cols.slice(6).join("\t");
        if (name && value) pairs.push(`${name}=${value}`);
      }
      return pairs.join("; ");
    } catch(e) {
      console.warn("[Transcript] readDouyinCookiesFromFile:", e?.message || e);
      return "";
    }
  }

  extractDouyinAwemeItems(root) {
    const out = [];
    const seen = new Set();
    const visit = value => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      const id = value.aweme_id || value.awemeId || value.id;
      if (id && (value.desc || value.video || value.images || value.author)) {
        const key = String(id);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(value);
        }
      }
      for (const [key, child] of Object.entries(value)) {
        if (/aweme_list|awemeList|works|items|list|data/i.test(key) || Array.isArray(child)) visit(child);
      }
    };
    visit(root);
    return out;
  }

  normalizeDouyinAwemeItem(aweme) {
    if (!aweme || typeof aweme !== "object") return null;
    const id = String(aweme.aweme_id || aweme.awemeId || aweme.id || "").trim();
    if (!/^\d{10,}$/.test(id)) return null;
    const cover = aweme.video?.cover || aweme.video?.origin_cover || aweme.video?.dynamic_cover || aweme.images?.[0];
    const coverUrls = cover?.url_list || cover?.urlList || [];
    const createTime = Number(aweme.create_time || aweme.createTime || 0);
    return {
      id,
      title: String(aweme.desc || aweme.title || id).trim(),
      duration: Math.round(Number(aweme.duration || aweme.video?.duration || 0) / 1000) || 0,
      uploader: aweme.author?.nickname || aweme.author?.unique_id || "",
      uploadDate: createTime ? new Date(createTime * 1000).toISOString().slice(0, 10).replace(/-/g, "") : "",
      thumbnail: coverUrls[0] || ""
    };
  }

  parseFlatItems(output, type) {
    const makeUrl = {
      youtube:     id => `https://www.youtube.com/watch?v=${id}`,
      bilibili:    id => `https://www.bilibili.com/video/${id}`,
      tiktok:      id => `https://www.douyin.com/video/${id}`,
      xiaohongshu: id => id && /^https?:\/\//i.test(id) ? id : `https://www.xiaohongshu.com/explore/${id}`,
      podcast:     id => id
    };
    const na = v => (!v || v === "NA" || v === "None") ? "" : v;
    const items = [];
    for (const line of output.split("\n").filter(Boolean)) {
      const p = line.split("\t");
      if (!p[0] || p[0] === "NA") continue;
      const id       = p[0].trim();
      const title    = na(p[1]) || id;
      const duration = parseInt(p[2], 10) || 0;
      items.push({
        id, type, title,
        url:        (makeUrl[type] || (x => x))(id),
        duration,
        uploader:   na(p[3]),
        uploadDate: na(p[4]),
        thumbnail:  na(p[5])
      });
    }
    return items;
  }

  // ── 小红书 ─────────────────────────────────────────────────────────

  async fetchXiaohongshuItems(src) {
    const url = normalizeSourceUrl("xiaohongshu", src.url);
    src.url = url;

    // Single video note URL: xiaohongshu.com/explore/{id} or xhslink.com/...
    const exploreMatch = url.match(/xiaohongshu\.com\/explore\/([a-zA-Z0-9]+)/);
    if (exploreMatch || /xhslink\.(com|cn)/i.test(url) || /xiaohongshu\.com\/discovery\/item\//.test(url)) {
      // Try yt-dlp to get metadata; if it fails produce a single-item queue entry
      try {
        const out = await this.runYtdlpFallback([
          url, "--no-download",
          "--print", "%(id)s\t%(title)s\t%(duration)s\t%(uploader)s\t%(upload_date)s\t%(thumbnail)s",
          "--ignore-errors",
        ], url);
        const items = this.parseFlatItems(out, "xiaohongshu");
        if (items.length) return await this.enrichXiaohongshuItems(items.map(i => ({
          ...restoreSourceUrlForItem(i, url),
          _key: normalizeItemKey(i)
        })));
      } catch(e) {
        const msg = e?.message || String(e);
        if (/fresh cookies/i.test(msg) || /login/i.test(msg)) {
          throw new Error("小红书需要登录态。请用浏览器扩展导出 xiaohongshu.com cookies.txt 到 cookies 目录。");
        }
      }
      // Fallback: generate single entry from URL
      let noteId = url;
      const m = url.match(/explore\/([a-zA-Z0-9]+)/);
      if (m) noteId = m[1];
      return [{
        id: "xhs_" + noteId.slice(0, 20), type: "xiaohongshu",
        title: "小红书笔记 " + noteId.slice(0, 12),
        url, canonicalUrl: `https://www.xiaohongshu.com/explore/${noteId}`, duration: 0, uploader: "", uploadDate: "",
        _key: normalizeItemKey({ type: "xiaohongshu", url })
      }];
    }

    // Collection / favorite URL: render the collection page once.
    // XiaoHongShu collection pages are client-rendered; yt-dlp/static HTTP are
    // unreliable and extra per-note requests increase login-state churn.
    if (/xiaohongshu\.com\/(user\/|favorite\/|collection\/|board\/)/i.test(url)) {
      const browserItems = await this.fetchXiaohongshuItemsWithBrowser(url);
      if (browserItems.length) return browserItems;
      throw new Error(
        "小红书收藏页渲染后仍未拿到笔记列表。请确认网页版已登录、收藏页可见；如果页面能看到内容但插件为空，需要改小红书卡片选择器或改用签名 API。"
      );
    }

    throw new Error(
      "小红书 URL 格式暂不支持。请使用:\n" +
      "• 单条笔记: xiaohongshu.com/explore/{id}\n" +
      "• 短链: xhslink.com/... 或 xhslink.cn/..."
    );
  }

  async fetchXiaohongshuItemsWithBrowser(url) {
    let BrowserWindow = null;
    try {
      const electron = require("electron");
      BrowserWindow = electron.BrowserWindow || electron.remote?.BrowserWindow;
    } catch (_) {}
    if (!BrowserWindow) {
      try { BrowserWindow = require("@electron/remote").BrowserWindow; } catch (_) {}
    }
    if (!BrowserWindow) {
      console.warn("[Transcript] Electron BrowserWindow is not available for XiaoHongShu page rendering fallback");
      return [];
    }

    const partition = "persist:video-transcript-xhs";
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 1800,
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    try {
      this.blockExternalAppProtocols(win);
      const cookie = this.cookieHeaderForUrl(url);
      if (cookie) {
        win.webContents.session.webRequest.onBeforeSendHeaders(
          { urls: ["*://*.xiaohongshu.com/*", "*://xiaohongshu.com/*"] },
          (details, callback) => {
            details.requestHeaders.Cookie = details.requestHeaders.Cookie || cookie;
            callback({ requestHeaders: details.requestHeaders });
          }
        );
      }
      // Only load file cookies when session has no XiaoHongShu cookies — preserve live Electron login session
      const existingXhsCookies = await win.webContents.session.cookies.get({ domain: '.xiaohongshu.com' });
      if (existingXhsCookies.length < 3) {
        await this.setElectronCookiesForUrl(win.webContents.session, url);
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("小红书页面加载超时")), 30000);
        win.webContents.once("did-finish-load", () => { clearTimeout(timer); resolve(); });
        win.webContents.once("did-fail-load", (_event, _code, desc) => {
          clearTimeout(timer);
          reject(new Error(desc || "小红书页面加载失败"));
        });
        win.loadURL(url).catch(err => {
          clearTimeout(timer);
          reject(err);
        });
      });

      const limit = this.data.settings.playlistEnd || 20;
      for (let i = 0; i < 8; i++) {
        await win.webContents.executeJavaScript(`
          window.scrollTo(0, document.body.scrollHeight);
          new Promise(resolve => setTimeout(resolve, 1200));
        `, true);
        const count = await win.webContents.executeJavaScript(`
          document.querySelectorAll('a[href*="/explore/"], a[href*="/discovery/item/"]').length
        `, true).catch(() => 0);
        if (count >= limit) break;
      }

      const rendered = await win.webContents.executeJavaScript(`
        (() => {
          const anchors = Array.from(document.querySelectorAll('a[href*="/explore/"], a[href*="/discovery/item/"]'));
          const noteIdRe = /(?:explore\\/|discovery\\/item\\/|noteId["'\\s:]+|note_id["'\\s:]+|noteId=)([a-zA-Z0-9]{16,32})/i;
          const roots = [
            ...anchors.map(a => a.closest('[class*="note-item"], [class*="note-card"], [class*="feeds-page"], [class*="feed"], [class*="card"], section, li') || a.parentElement || a),
            ...Array.from(document.querySelectorAll('[class*="note-item"], [class*="note-card"], [class*="feeds-page"], [class*="feed"], [class*="card"], section, li'))
          ];
          const cardRoots = new Set(roots.filter(Boolean));
          const abs = (href) => {
            try { return new URL(href, location.origin).href; } catch (_) { return href || ''; }
          };
          const isUiLine = s => /^(赞|评论|收藏|分享|\\d+[万千]?|笔记)$/.test(s);
          const cards = anchors.map(a => {
            const root = a.closest('[class*="note-item"], [class*="note-card"], [class*="feed"], [class*="card"], section, li') ||
              a.parentElement ||
              a;
            const img = root.querySelector('img') || a.querySelector('img');
            const lines = String(root.innerText || a.innerText || a.getAttribute('title') || '')
              .split('\\n').map(s => s.trim()).filter(Boolean);
            const titleLine = lines.find(s => !isUiLine(s)) || '';
            const descLines = lines.filter(s => !isUiLine(s) && s !== titleLine);
            return {
              url: abs(a.getAttribute('href') || a.href),
              title: titleLine,
              description: descLines.join(' ').trim(),
              thumbnail: img ? (img.currentSrc || img.src || img.getAttribute('data-src') || '') : '',
              hasVideo: !!(root.querySelector('video') || root.querySelector('[class*="xgplayer"],[class*="video-container"],[class*="videoMask"],[class*="video-player"]') || /\b\d{1,2}:\d{2}\b/.test(root.textContent || ''))
            };
          });
          for (const root of cardRoots) {
            const html = root.outerHTML || '';
            const m = html.match(noteIdRe);
            if (!m) continue;
            const img = root.querySelector('img');
            const lines = String(root.innerText || '').split('\\n').map(s => s.trim()).filter(Boolean);
            // Prefer the anchor href so xsec_token is preserved
            const rootAnchor = root.querySelector('a[href*="/explore/"], a[href*="/discovery/item/"]');
            const rootUrl = rootAnchor
              ? abs(rootAnchor.getAttribute('href') || rootAnchor.href)
              : 'https://www.xiaohongshu.com/explore/' + m[1];
            const rootTitleLine = lines.find(s => !isUiLine(s)) || '';
            const rootDescLines = lines.filter(s => !isUiLine(s) && s !== rootTitleLine);
            cards.push({
              url: rootUrl,
              title: rootTitleLine,
              description: rootDescLines.join(' ').trim(),
              thumbnail: img ? (img.currentSrc || img.src || img.getAttribute('data-src') || '') : '',
              hasVideo: !!(root.querySelector('video') || root.querySelector('[class*="xgplayer"],[class*="video-container"],[class*="videoMask"],[class*="video-player"]') || /\b\d{1,2}:\d{2}\b/.test(root.textContent || ''))
            });
          }
          for (const m of document.documentElement.outerHTML.matchAll(/(?:explore\\/|discovery\\/item\\/|noteId["'\\s:]+|note_id["'\\s:]+)([a-zA-Z0-9]{16,32})/gi)) {
            cards.push({
              url: 'https://www.xiaohongshu.com/explore/' + m[1],
              title: '',
              thumbnail: '',
              hasVideo: false
            });
          }
          return JSON.stringify({
            cards,
            html: Array.from(document.querySelectorAll('a[href]')).map(a => a.href).join('\\n') +
              '\\n' + document.documentElement.outerHTML
          });
        })()
      `, true);
      const parsed = JSON.parse(rendered || "{}");
      const cardById = new Map();
      for (const card of parsed.cards || []) {
        const m = String(card.url || "").match(/\/(?:explore|discovery\/item)\/([a-zA-Z0-9]{16,32})/);
        if (!m) continue;
        const existing = cardById.get(m[1]);
        if (!existing || (!existing.title && card.title) || (!existing.thumbnail && card.thumbnail)) {
          cardById.set(m[1], card);
        }
      }
      const urls = Array.from(new Set([
        ...this.extractXiaohongshuNoteUrls(parsed.html || ""),
        ...(parsed.cards || []).map(c => c.url).filter(Boolean)
      ]));
      console.log(`[Transcript] XiaoHongShu browser scan extracted cards=${(parsed.cards || []).length}, urls=${urls.length}`);
      if (!urls.length) {
        const diagnostics = await win.webContents.executeJavaScript(`
          JSON.stringify({
            title: document.title || '',
            href: location.href || '',
            body: String(document.body && document.body.innerText || '').slice(0, 500)
          })
        `, true).catch(() => "{}");
        console.warn("[Transcript] XiaoHongShu browser render produced no note links:", diagnostics);
      }
      const items = [];
      for (const noteUrl of urls.slice(0, limit)) {
        const m = noteUrl.match(/\/(?:explore|discovery\/item)\/([a-zA-Z0-9]{16,32})/);
        const id = m ? m[1] : noteUrl;
        const card = m ? (cardById.get(m[1]) || {}) : {};
        const thumbnail = this.cleanXiaohongshuImageUrl(card.thumbnail) || "";
        const title = this.cleanXiaohongshuTitle(card.title) || "小红书笔记 " + String(id).slice(0, 12);
        items.push({
          id, type: "xiaohongshu",
          title,
          url: card.url || noteUrl,
          canonicalUrl: m ? `https://www.xiaohongshu.com/explore/${id}` : noteUrl,
          duration: 0, uploader: "", uploadDate: "",
          thumbnail,
          description: card.description || "",
          hasVideo: card.hasVideo === true,
_key: normalizeItemKey({ type: "xiaohongshu", id, url: noteUrl })
        });
      }
      return items;
    } catch(e) {
      console.warn("[Transcript] XiaoHongShu browser render fallback failed:", e?.message || e);
      return [];
    } finally {
      try { win.webContents.session.webRequest.onBeforeSendHeaders(null); } catch (_) {}
      try { if (!win.isDestroyed()) win.destroy(); } catch (_) {}
    }
  }

  async openXhsLoginWindow() {
    let BrowserWindow = null;
    try {
      const electron = require("electron");
      BrowserWindow = electron.BrowserWindow || electron.remote?.BrowserWindow;
    } catch (_) {}
    if (!BrowserWindow) {
      try { BrowserWindow = require("@electron/remote").BrowserWindow; } catch (_) {}
    }
    if (!BrowserWindow) {
      new Notice("无法打开登录窗口：Electron BrowserWindow 不可用");
      return;
    }
    const win = new BrowserWindow({
      show: true,
      width: 1024,
      height: 768,
      title: "小红书登录 — 登录后关闭此窗口",
      webPreferences: {
        partition: "persist:video-transcript-xhs",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    this.blockExternalAppProtocols(win);
    win.loadURL("https://www.xiaohongshu.com");
    new Notice("请在弹出窗口中登录小红书，登录完成后关闭该窗口。之后重新扫描收藏夹即可。");
  }

  async openDouyinLoginWindow() {
    let BrowserWindow = null;
    try {
      const electron = require("electron");
      BrowserWindow = electron.BrowserWindow || electron.remote?.BrowserWindow;
    } catch (_) {}
    if (!BrowserWindow) {
      try { BrowserWindow = require("@electron/remote").BrowserWindow; } catch (_) {}
    }
    if (!BrowserWindow) {
      new Notice("无法打开登录窗口：Electron BrowserWindow 不可用");
      return;
    }
    const win = new BrowserWindow({
      show: true,
      width: 1024,
      height: 768,
      title: "抖音登录 — 登录后关闭此窗口",
      webPreferences: {
        partition: "persist:video-transcript-douyin",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    win.webContents.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    );
    this.blockExternalAppProtocols(win);
    win.loadURL("https://www.douyin.com");
    new Notice("请在弹出窗口中登录抖音，登录完成后关闭该窗口。之后重新扫描收藏夹即可。");
  }

  blockExternalAppProtocols(win) {
    const isAllowed = url => /^(https?:|about:blank|data:|blob:)/i.test(url || "");
    const block = (event, navUrl) => {
      if (!isAllowed(navUrl)) {
        event.preventDefault();
        console.warn("[Transcript] Blocked external app protocol:", navUrl);
      }
    };
    win.webContents.on("will-navigate", block);
    win.webContents.on("will-frame-navigate", block);
    win.webContents.on("will-redirect", block);
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (!isAllowed(url)) {
        console.warn("[Transcript] Blocked external app window:", url);
      }
      return { action: "deny" };
    });
    win.webContents.on("did-finish-load", () => {
      win.webContents.executeJavaScript(`
        (() => {
          const allowed = url => /^(https?:|about:blank|data:|blob:)/i.test(String(url || ""));
          const originalOpen = window.open;
          window.open = function(url, ...args) {
            if (!allowed(url)) {
              console.warn("[Transcript] blocked window.open", url);
              return null;
            }
            return originalOpen.call(window, url, ...args);
          };
          document.addEventListener("click", event => {
            const link = event.target && event.target.closest && event.target.closest("a[href]");
            if (!link) return;
            const href = link.getAttribute("href") || "";
            if (!allowed(href)) {
              event.preventDefault();
              event.stopPropagation();
              console.warn("[Transcript] blocked link click", href);
            }
          }, true);
        })();
      `, true).catch(() => {});
    });
  }

  async setElectronCookiesForUrl(electronSession, url) {
    const args = this.cookieArgsForUrl(url);
    const idx = args.indexOf("--cookies");
    if (idx === -1 || !args[idx + 1]) return 0;
    let count = 0;
    try {
      const target = new URL(url);
      const lines = fs.readFileSync(args[idx + 1], "utf-8").split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith("#")) continue;
        const cols = line.split("\t");
        if (cols.length < 7) continue;
        const cookieDomain = cols[0].trim();
        const cleanDomain = cookieDomain.replace(/^\./, "");
        if (!target.hostname.endsWith(cleanDomain)) continue;
        const cookiePath = cols[2] || "/";
        const expires = Number(cols[4]) || 0;
        const name = cols[5];
        const value = cols.slice(6).join("\t");
        if (!name) continue;
        const base = {
          url: `https://${cleanDomain}${cookiePath.startsWith("/") ? cookiePath : "/"}`,
          name,
          value,
          path: cookiePath,
          secure: String(cols[3]).toUpperCase() === "TRUE"
        };
        if (cookieDomain.startsWith(".")) base.domain = cookieDomain;
        if (expires > 0) base.expirationDate = expires;
        try {
          await electronSession.cookies.set(base);
          count++;
        } catch (e) {
          if (/httponly/i.test(String(e?.message || e))) continue;
          try {
            const retry = { ...base };
            delete retry.domain;
            await electronSession.cookies.set(retry);
            count++;
          } catch (_) {}
        }
      }
      console.log(`[Transcript] Loaded ${count} XiaoHongShu cookies into Electron session`);
    } catch(e) {
      console.warn("[Transcript] Failed to load XiaoHongShu cookies into Electron session:", e?.message || e);
    }
    return count;
  }

  async enrichXiaohongshuItems(items) {
    const out = [];
    for (const item of items) {
      const preview = await this.fetchXiaohongshuNotePreview(item.url);
      out.push({
        ...item,
        title: preview.title || item.title,
        thumbnail: preview.thumbnail || item.thumbnail || "",
        description: preview.description || item.description || ""
      });
    }
    return out;
  }

  extractXiaohongshuNoteUrls(text) {
    const found = new Map();
    const add = (raw) => {
      if (!raw) return;
      const url = raw.replace(/\\u002F/g, "/").replace(/\\\//g, "/").replace(/&amp;/g, "&");
      const m = url.match(/(?:https?:\/\/www\.xiaohongshu\.com)?\/(?:explore|discovery\/item)\/([a-zA-Z0-9]{16,32})(?:\?[^"'<>\\\s]*)?/);
      if (!m) return;
      const full = url.startsWith("http") ? url : `https://www.xiaohongshu.com${url}`;
      found.set(m[1], full);
    };

    for (const m of text.matchAll(/https?:\/\/www\.xiaohongshu\.com\/(?:explore|discovery\/item)\/[a-zA-Z0-9]{16,32}(?:\?[^"'<>\\\s]*)?/g)) add(m[0]);
    for (const m of text.matchAll(/\/(?:explore|discovery\/item)\/[a-zA-Z0-9]{16,32}(?:\?[^"'<>\\\s]*)?/g)) add(m[0]);
    for (const m of text.matchAll(/"note(?:Id|_id)"\s*:\s*"([a-zA-Z0-9]{16,32})"/g)) {
      found.set(m[1], `https://www.xiaohongshu.com/explore/${m[1]}`);
    }
    return Array.from(found.values());
  }

  async fetchXiaohongshuNotePreview(url) {
    const headers = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
    };
    const cookie = this.cookieHeaderForUrl(url);
    if (cookie) headers.Cookie = cookie;
    try {
      const resp = await requestUrl({ url, method: "GET", headers });
      const text = resp.text || "";
      const title =
        this.extractHtmlMeta(text, "og:title") ||
        this.extractHtmlMeta(text, "twitter:title") ||
        this.extractJsonStringNear(text, /(?:displayTitle|title|nickname)/);
      const thumbnail =
        this.extractHtmlMeta(text, "og:image") ||
        this.extractHtmlMeta(text, "twitter:image") ||
        this.extractJsonImage(text);
      const description =
        this.extractHtmlMeta(text, "description") ||
        this.extractHtmlMeta(text, "og:description") ||
        this.extractJsonStringNear(text, /(?:desc|description)/);
      const cleanTitle = this.cleanXiaohongshuTitle(title);
      const cleanThumb = this.cleanXiaohongshuImageUrl(thumbnail);
      return {
        title: this.isXiaohongshuShellTitle(cleanTitle) ? "" : cleanTitle,
        thumbnail: cleanThumb,
        description,
        url
      };
    } catch(e) {
      console.warn("[Transcript] XiaoHongShu note preview failed:", url, e?.message || e);
      return { title: "", thumbnail: "", description: "", url };
    }
  }

  extractHtmlMeta(text, name) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = [
      new RegExp(`<meta[^>]+property=["']${esc}["'][^>]+content=["']([^"']+)["']`, "i"),
      new RegExp(`<meta[^>]+name=["']${esc}["'][^>]+content=["']([^"']+)["']`, "i"),
      new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${esc}["']`, "i")
    ];
    for (const p of patterns) {
      const m = text.match(p);
      if (m) return this.htmlDecode(m[1]);
    }
    return "";
  }

  extractJsonStringNear(text, keyPattern) {
    const m = text.match(new RegExp(`"${keyPattern.source}"\\s*:\\s*"([^"]{1,200})"`, "i"));
    return m ? this.htmlDecode(m[1].replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))) : "";
  }

  extractJsonImage(text) {
    const m = text.match(/https?:\\?\/\\?\/[^"'\\]+(?:xhscdn\.com|sns-webpic)[^"'\\]+\.(?:jpg|jpeg|png|webp)[^"'\\]*/i);
    return m ? this.cleanXiaohongshuImageUrl(m[0]) : "";
  }

  cleanXiaohongshuTitle(title) {
    return String(title || "")
      .replace(/ - 小红书$/i, "")
      .replace(/_小红书$/i, "")
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .trim();
  }

  isXiaohongshuShellTitle(title) {
    const t = String(title || "").trim();
    if (!t) return true;
    return /沪ICP备|ICP|小红书网页版|小红书 -|登录|注册|发现精彩|404|页面不存在/i.test(t);
  }

  cleanXiaohongshuImageUrl(url) {
    const u = String(url || "")
      .replace(/\\u002F/g, "/")
      .replace(/\\\//g, "/")
      .replace(/&amp;/g, "&")
      .trim();
    if (!u) return "";
    if (/picasso-static|fe-platform|favicon|logo|sprite|static\.xiaohongshu|sns-avatar/i.test(u)) return "";
    if (!/(xhscdn\.com|sns-webpic|ci\.xiaohongshu\.com)/i.test(u)) return "";
    if (!/^https?:\/\//i.test(u)) return "";
    return u;
  }

  htmlDecode(s) {
    return String(s || "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
  }

  cookieHeaderForUrl(url) {
    const args = this.cookieArgsForUrl(url);
    const idx = args.indexOf("--cookies");
    if (idx === -1 || !args[idx + 1]) return "";
    try {
      const domain = new URL(url).hostname.replace(/^www\./, "");
      const lines = fs.readFileSync(args[idx + 1], "utf-8").split(/\r?\n/);
      const pairs = [];
      for (const line of lines) {
        if (!line || line.startsWith("#")) continue;
        const cols = line.split("\t");
        if (cols.length < 7) continue;
        const cookieDomain = cols[0].replace(/^\./, "");
        if (!domain.endsWith(cookieDomain)) continue;
        pairs.push(`${cols[5]}=${cols.slice(6).join("\t")}`);
      }
      return pairs.join("; ");
    } catch(_) {
      return "";
    }
  }

  // ── Podcast RSS ───────────────────────────────────────────────────

  async fetchPodcastItems(src) {
    const resp = await requestUrl({ url: src.url });
    const doc  = new DOMParser().parseFromString(resp.text, "text/xml");
    const results = [];
    for (const el of Array.from(doc.querySelectorAll("item"))) {
      const guid      = el.querySelector("guid")?.textContent?.trim() || el.querySelector("link")?.textContent?.trim() || "";
      const title     = el.querySelector("title")?.textContent?.trim() || "Untitled";
      const enclosure = el.querySelector("enclosure");
      const audioUrl  = enclosure?.getAttribute("url") || "";
      const durEl     = el.querySelector("duration") ||
                        Array.from(el.children).find(n => n.localName === "duration");
      const duration  = this.parseDuration(durEl?.textContent?.trim() || "");
      if (!guid) continue;
      results.push({ id: guid, type: "podcast", title, url: audioUrl, duration, uploader: "", uploadDate: "" });
    }
    return results;
  }

  parseDuration(str) {
    if (!str) return 0;
    const p = str.split(":").map(Number);
    if (p.length === 3) return p[0]*3600 + p[1]*60 + p[2];
    if (p.length === 2) return p[0]*60 + p[1];
    return parseInt(str, 10) || 0;
  }

  // ══════════════════════════════════════════════════════════════════
  //  Transcription dispatch
  // ══════════════════════════════════════════════════════════════════

  async transcribeSelected() {
    this.data = normalizeData(this.data);
    const seen = new Set();
    const sel = [];
    for (const q of this.data.queue) {
      const key = q._key || normalizeItemKey(q);
      if (q.selected === false || q.orphaned || seen.has(key)) continue;
      seen.add(key);
      sel.push(q);
    }
    await this.save();
    if (!sel.length) { new Notice("请先勾选要转录的条目（Dashboard 队列中的复选框）。"); return; }
    await this._runBatch(sel);
  }

  async _runBatch(items) {
    const notice = new Notice(`转录中 0/${items.length}…`, 0);
    let done = 0, failed = 0;
    for (const item of items) {
      notice.setMessage(`转录中 ${done+failed+1}/${items.length}: ${item.title}`);
      try {
        if (item.type === "podcast") {
          await this.transcribePodcastItem(item);
        } else {
          await this.transcribeVideoItem(item);
        }
        done++;
      } catch(e) {
        const msg = e?.message || String(e);
        // XHS: yt-dlp says no video → this is an image post, save as note
        if (item.type === "xiaohongshu" &&
            (/No video formats/i.test(msg) || /no.*media/i.test(msg) || /not.*video/i.test(msg))) {
          try {
            notice.setMessage(`保存小红书图文 ${done+failed+1}/${items.length}: ${item.title}`);
            await this.saveXiaohongshuFallbackNote(item);
            done++;
            continue;
          } catch(fallbackErr) {
            console.warn("[Transcript] XiaoHongShu fallback note failed:", item.title, fallbackErr?.message || fallbackErr);
          }
        }
        failed++;
        console.warn("[Transcript] failed:", item.title, msg);
      }
    }
    notice.hide();
    new Notice(`${done} 成功${failed ? `, ${failed} 失败` : ""} ✅`);
    const view = this.getDashboardView();
    if (view) view.refresh();
  }

  // ── Video (yt-dlp) ───────────────────────────────────────────────

  async transcribeVideoItem(item) {
    const s = this.data.settings;
    const tmpDir = path.join(os.tmpdir(), "vt-" + Date.now());
    fs.mkdirSync(tmpDir, { recursive: true });
    let notePath = "";

    try {
      // ── Step 0: Cookie pre-check for platforms that require auth ──
      this.ensureCookiesForUrl(item.url, item.type);
      // ── Step 1: Metadata ──
      let metaRaw;
      let xhsDirectMediaUrl = "";
      let xhsPreMeta = null;
      if (item.type === "xiaohongshu") {
        xhsPreMeta = await this.fetchXiaohongshuPostMeta(item);
        if (!xhsPreMeta.isShell && !this.isXiaohongshuVideoMeta(xhsPreMeta, item) && this.hasXiaohongshuPostContent(xhsPreMeta)) {
          notePath = await this.saveXiaohongshuPostNote(item, xhsPreMeta, "");
          const itemKey = item._key || normalizeItemKey(item);
          this.data.queue = this.data.queue.filter(q => (q._key || normalizeItemKey(q)) !== itemKey);
          this.data.completed.unshift({ id: item.id, _key: itemKey, title: item.title, notePath, completedAt: new Date().toISOString() });
          await this.save();
          return;
        }
        xhsDirectMediaUrl = (xhsPreMeta.browserVideoUrls || [])[0] || "";
        if (xhsDirectMediaUrl) {
          console.log("[Transcript] XiaoHongShu: using browser-captured URL for download:", xhsDirectMediaUrl.slice(0, 100));
          metaRaw = [
            xhsPreMeta.title || item.title || item.id,
            xhsPreMeta.uploader || item.uploader || "",
            item.duration || xhsPreMeta.duration || 0,
            xhsPreMeta.upload_date || "",
            xhsPreMeta.id || item.id,
            "XiaoHongShu"
          ].join("\t");
        }
      }
      try {
        if (!metaRaw) {
          const metaArgs = [
            item.url, "--skip-download",
            "--print", "%(title)s\t%(uploader)s\t%(duration)s\t%(upload_date)s\t%(id)s\t%(extractor)s",
            "--no-playlist",
          ];
          if (item.type === "xiaohongshu") metaArgs.push("--ignore-no-formats-error");
          metaRaw = await this.runYtdlpFallback([
            ...metaArgs
          ], item.url);
        }
      } catch(e) {
        const msg = e?.message || String(e);
        if (item.type === "xiaohongshu") {
          // xhsPreMeta is always set for XHS items (fetched at Step 1 above)
          if (!xhsPreMeta.isShell && !this.isXiaohongshuVideoMeta(xhsPreMeta, item) && this.hasXiaohongshuPostContent(xhsPreMeta)) {
            notePath = await this.saveXiaohongshuPostNote(item, xhsPreMeta, "");
            const itemKey = item._key || normalizeItemKey(item);
            this.data.queue = this.data.queue.filter(q => (q._key || normalizeItemKey(q)) !== itemKey);
            this.data.completed.unshift({ id: item.id, _key: itemKey, title: item.title, notePath, completedAt: new Date().toISOString() });
            await this.save();
            return;
          }
          xhsDirectMediaUrl = (xhsPreMeta.browserVideoUrls || [])[0] || "";
          if (xhsDirectMediaUrl) {
            metaRaw = [
              xhsPreMeta.title || item.title || item.id,
              xhsPreMeta.uploader || item.uploader || "",
              item.duration || xhsPreMeta.duration || 0,
              xhsPreMeta.upload_date || "",
              xhsPreMeta.id || item.id,
              "XiaoHongShu"
            ].join("\t");
          } else if (/not.*video/i.test(msg) || /no.*media/i.test(msg) || /image.*only/i.test(msg) || /No video formats/i.test(msg)) {
            notePath = await this.saveXiaohongshuPostNote(item, xhsPreMeta, "");
            const itemKey = item._key || normalizeItemKey(item);
            this.data.queue = this.data.queue.filter(q => (q._key || normalizeItemKey(q)) !== itemKey);
            this.data.completed.unshift({ id: item.id, _key: itemKey, title: item.title, notePath, completedAt: new Date().toISOString() });
            await this.save();
            return;
          }
        }
        if (!metaRaw) throw e;
      }
      const [title, uploader, durStr, dateStr, vidId, extractor] = metaRaw.split("\t");
      const isBili   = /bilibili/i.test(extractor || "");
      const isTikTok = /tiktok|douyin/i.test(extractor || "");
      const isXHS    = /xiaohongshu|xhslink/i.test(extractor || "") || item.type === "xiaohongshu";
      const srcLabel = isBili ? "Bilibili" : isTikTok ? "TikTok" : isXHS ? "Xiaohongshu" : "YouTube";
      const qTitle = title || item.title || vidId;
      // xhsPreMeta already fetched at Step 1 for XHS items — reuse it directly
      let xhsMeta = null;
      if (isXHS) {
        xhsMeta = xhsPreMeta;
        if (xhsMeta && !xhsMeta.isShell && !this.isXiaohongshuVideoMeta(xhsMeta, item) && this.hasXiaohongshuPostContent(xhsMeta)) {
          notePath = await this.saveXiaohongshuPostNote(item, xhsMeta, "");
          const itemKey = item._key || normalizeItemKey(item);
          this.data.queue = this.data.queue.filter(q => (q._key || normalizeItemKey(q)) !== itemKey);
          this.data.completed.unshift({ id: item.id, _key: itemKey, title: item.title, notePath, completedAt: new Date().toISOString() });
          await this.save();
          return;
        }
        // Propagate browser-captured CDN URL so Step 3 download uses it
        if (!xhsDirectMediaUrl && xhsMeta) {
          xhsDirectMediaUrl = (xhsMeta.browserVideoUrls || [])[0] || "";
          if (xhsDirectMediaUrl) {
            console.log("[Transcript] XiaoHongShu: using browser-captured URL for download:", xhsDirectMediaUrl.slice(0, 80));
          }
        }
      }

      // ── Step 2: Try subs first ──
      if (!(isXHS && xhsDirectMediaUrl)) {
        try {
          await this.runYtdlpFallback([
            item.url, "--skip-download", "--write-subs", "--write-auto-subs",
            "--sub-lang", s.subLangs, "--no-playlist", "--ignore-errors",
            "-o", path.join(tmpDir, "%(id)s.%(ext)s"),
          ], item.url);
        } catch(_) { /* yt-dlp may exit non-zero for partial subtitle errors; check files below */ }
      }

      const files    = fs.readdirSync(tmpDir);
      const isSrt    = f => f.endsWith(".srt");
      const isVtt    = f => f.endsWith(".vtt");
      const isManual = f => !f.includes(".auto.");
      const manSrt  = files.filter(f => isSrt(f) && isManual(f));
      const autoSrt = files.filter(f => isSrt(f) && !isManual(f));
      const manVtt  = files.filter(f => isVtt(f) && isManual(f));
      const autoVtt = files.filter(f => isVtt(f) && !isManual(f));
      const picked  = manSrt[0] || autoSrt[0] || manVtt[0] || autoVtt[0];

      if (picked) {
        const isManualSub = !!(manSrt[0] || manVtt[0]);
        const langTag = isManualSub ? "(CC)" : "(AI)";
        const subText = fs.readFileSync(path.join(tmpDir, picked), "utf-8");
        const frags  = picked.endsWith(".vtt") ? this.parseVTT(subText) : this.parseSRT(subText);
        if (frags.length) {
          const merged  = this.mergeToSentences(frags);
          if (merged.length) {
            const section = this.buildTranscriptSection(merged, langTag);
            if (isXHS && xhsMeta) {
              notePath = await this.saveXiaohongshuPostNote(item, xhsMeta, section);
            } else {
              notePath = await this.saveToVault(
                { title: qTitle, author: uploader || item.uploader || "",
                  id: vidId || item.id, url: item.url, date: dateStr, duration: parseInt(durStr,10) || item.duration || 0 },
                section, srcLabel
              );
            }
            // Success via subs → done
            const itemKey = item._key || normalizeItemKey(item);
            this.data.queue = this.data.queue.filter(q => (q._key || normalizeItemKey(q)) !== itemKey);
            this.data.completed.unshift({ id: item.id, _key: itemKey, title: item.title, notePath, completedAt: new Date().toISOString() });
            await this.save();
            return;
          }
        }
      }

      // ── Step 3: No subs → download audio ──
      // Clear tmpDir from failed sub files
      try {
        for (const f of fs.readdirSync(tmpDir)) fs.unlinkSync(path.join(tmpDir, f));
      } catch(_) {}

      const formatSelector = "ba[filesize<25M]/ba[filesize<50M]/ba[filesize<100M]/worstaudio/worst";
      const downloadArgs = isXHS ? (xhsDirectMediaUrl ? [
        // Direct CDN URL: no format selector needed, use predictable filename
        xhsDirectMediaUrl,
        "--add-header", "Referer:https://www.xiaohongshu.com/",
        "--add-header", "User-Agent:Mozilla/5.0",
        "-o", path.join(tmpDir, "xhs_video.%(ext)s"),
        "--no-playlist", "--ignore-errors",
      ] : [
        item.url,
        "--format", formatSelector,
        "-o", path.join(tmpDir, "%(id)s.%(ext)s"),
        "--no-playlist", "--ignore-errors",
      ]) : [
        item.url,
        "--format", formatSelector,
        "-o", path.join(tmpDir, "%(id)s.%(ext)s"),
        "--no-playlist", "--ignore-errors",
      ];
      let directDownloaded = false;
      if (isXHS && xhsDirectMediaUrl && !/\.m3u8(?:\?|$)/i.test(xhsDirectMediaUrl)) {
        try {
          await this.downloadXiaohongshuMediaToTmp(xhsDirectMediaUrl, tmpDir, item.url);
          directDownloaded = true;
        } catch(e) {
          console.warn("[Transcript] XiaoHongShu direct media download failed; falling back to yt-dlp:", e?.message || e);
        }
      }
      if (!directDownloaded) {
        try {
          await this.runYtdlpFallback(downloadArgs, item.url);
        } catch(e) {
          const msg = e?.message || String(e);
          if (isTikTok && /fresh cookies/i.test(msg)) {
            throw new Error("抖音需要登录态。请用浏览器扩展「Get cookies.txt LOCALLY」在 douyin.com 页面导出 cookies.txt（文件名含 douyin.com），放到 cookies 目录。");
          }
          if (isXHS && /fresh cookies/i.test(msg)) {
            throw new Error("小红书需要登录态。请导出 xiaohongshu.com cookies.txt 到 cookies 目录。");
          }
          throw e;
        }
      }

      // Find the audio file
      const audioFiles = fs.readdirSync(tmpDir).filter(f => /\.(m4a|mp3|mp4|opus|webm|aac|wav)$/i.test(f));
      if (!audioFiles.length) {
        if (isXHS && xhsMeta) {
          if (this.isXiaohongshuVideoMeta(xhsMeta, item)) {
            throw new Error("小红书视频下载失败，未生成可转录音频/视频文件。请从收藏页重新扫描获取最新 xsec_token 后重试。");
          }
          notePath = await this.saveXiaohongshuPostNote(item, xhsMeta, "");
          const itemKey = item._key || normalizeItemKey(item);
          this.data.queue = this.data.queue.filter(q => (q._key || normalizeItemKey(q)) !== itemKey);
          this.data.completed.unshift({ id: item.id, _key: itemKey, title: item.title, notePath, completedAt: new Date().toISOString() });
          await this.save();
          return;
        }
        if (isXHS) throw new Error("该小红书笔记没有可下载音频。它可能是图文笔记，或当前 cookies / xsec_token 已失效。请用首页刷新后产生的单条视频笔记链接重试。");
        throw new Error("下载音频失败，未生成音频文件。");
      }

      const audioPath = path.join(tmpDir, audioFiles[0]);
      const audioSize = fs.statSync(audioPath).size;
      const audioSizeMB = audioSize / (1024 * 1024);

      // ── Step 4: Choose ASR method ──
      const mode = s.whisperMode || "auto";
      const useGroq   = s.groqApiKey && (mode === "groq" || mode === "auto");
      const useLocal  = !useGroq || mode === "local-whisper";

      let langTag = "";
      let section = "";

      if (useGroq) {
        // Groq Whisper
        const segments = audioSizeMB < 25
          ? await this.transcribeWithGroqFile(audioPath, audioSize)
          : await this.transcribeWithGroqFileChunked(audioPath);
        const frags = this.parseGroqSegments(segments);
        const merged = this.mergeToSentences(frags);
        if (!merged.length) throw new Error("Groq 转录结果为空");
        langTag = "Groq Whisper (云端)";
        section = this.buildTranscriptSection(merged, langTag);

      } else if (useLocal) {
        // Local Whisper
        if (audioSizeMB > 100) throw new Error(`音频 ${audioSizeMB.toFixed(0)}MB 过大，本地 Whisper 建议 100MB 以内。请手动转录音频文件: ${audioPath}`);
        const srtPath = await this.runLocalWhisper(audioPath);
        const srtText = fs.readFileSync(srtPath, "utf-8");
        const frags = this.parseSRT(srtText);
        if (!frags.length) throw new Error("本地 Whisper 转录结果为空");
        const merged = this.mergeToSentences(frags);
        if (!merged.length) throw new Error("本地 Whisper 合并后为空");
        langTag = "本地 Whisper (" + (s.whisperModel || "medium") + ")";
        section = this.buildTranscriptSection(merged, langTag);

      } else {
        throw new Error(`音频 ${audioSizeMB.toFixed(1)}MB 超过 Groq 25MB 限制，且未启用本地 Whisper。请在设置中选择「auto」或「local-whisper」模式。`);
      }

      // ── Step 5: Save ──
      if (isXHS && xhsMeta) {
        notePath = await this.saveXiaohongshuPostNote(item, xhsMeta, section);
      } else {
        notePath = await this.saveToVault(
          { title: qTitle, author: uploader || item.uploader || "",
            id: vidId || item.id, url: item.url, date: dateStr, duration: parseInt(durStr,10) || item.duration || 0 },
          section, srcLabel
        );
      }

    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch(_) {}
    }

    const itemKey = item._key || normalizeItemKey(item);
    this.data.queue = this.data.queue.filter(q => (q._key || normalizeItemKey(q)) !== itemKey);
    this.data.completed.unshift({ id: item.id, _key: itemKey, title: item.title, notePath, completedAt: new Date().toISOString() });
    await this.save();
  }

  async saveXiaohongshuFallbackNote(item) {
    const meta = await this.fetchXiaohongshuPostMeta(item);
    let effective = meta;
    if (
      item.title && !this.isXiaohongshuShellTitle(item.title) &&
      (
        this.isInvalidXiaohongshuPostMeta(meta) ||
        this.isGenericXiaohongshuTitle(meta.title) ||
        !this.hasXiaohongshuPostContent(meta)
      )
    ) {
      // Browser/HTTP fetch got shell page, but collection scan already stored valid title+thumbnail
      const metaIsShell = this.isInvalidXiaohongshuPostMeta(meta);
      effective = {
        ...meta,
        title: this.isGenericXiaohongshuTitle(meta.title) ? item.title : (meta.title || item.title),
        thumbnail: item.thumbnail || meta.thumbnail || "",
        // When meta is a shell page its description contains nav text ("发现 RED 直播…") — discard it
        description: item.description || (metaIsShell ? "" : meta.description) || "",
        thumbnails: (item.thumbnail ? [{ url: item.thumbnail }] : []).concat(
          (meta.thumbnails && meta.thumbnails.length) ? meta.thumbnails : []
        )
      };
    }
    // Still invalid after merge → only block if item itself has no usable title
    if (this.isInvalidXiaohongshuPostMeta(effective) && this.isXiaohongshuShellTitle(item.title)) {
      throw new Error("小红书笔记页面没有返回真实内容，不能保存为图文。请从收藏页重新扫描获取带 xsec_token 的最新链接后重试。");
    }
    if (this.isXiaohongshuVideoMeta(effective, item) && !this.hasXiaohongshuPostContent(effective)) {
      throw new Error("这是小红书视频笔记，不能按图文保存。当前 yt-dlp 没有拿到可转录媒体，请从收藏页重新扫描获取最新链接后重试。");
    }
    const notePath = await this.saveXiaohongshuPostNote(item, effective, "");
    const itemKey = item._key || normalizeItemKey(item);
    this.data.queue = this.data.queue.filter(q => (q._key || normalizeItemKey(q)) !== itemKey);
    this.data.completed.unshift({ id: item.id, _key: itemKey, title: item.title, notePath, completedAt: new Date().toISOString() });
    await this.save();
    return notePath;
  }

  // ── Podcast (Groq Whisper) ────────────────────────────────────────

  async transcribePodcastItem(item) {
    if (!this.data.settings.groqApiKey) throw new Error("请先在设置中填写 Groq API Key");
    const segments = await this.transcribeWithGroq(item.url);
    const frags    = this.parseGroqSegments(segments);
    const merged   = this.mergeToSentences(frags);
    const section  = this.buildTranscriptSection(merged, "AI 转录 (Groq Whisper)");
    const notePath = await this.savePodcastNote(item, section);
    const itemKey = item._key || normalizeItemKey(item);
    this.data.queue = this.data.queue.filter(q => (q._key || normalizeItemKey(q)) !== itemKey);
    this.data.completed.unshift({ id: item.id, _key: itemKey, title: item.title, notePath, completedAt: new Date().toISOString() });
    await this.save();
  }

  async fetchYtdlpJson(url) {
    const raw = await this.runYtdlpFallback([
      url, "--skip-download", "--dump-json", "--no-playlist", "--ignore-no-formats-error"
    ], url);
    const line = raw.split("\n").find(l => l.trim().startsWith("{"));
    if (!line) throw new Error("yt-dlp 未返回 JSON metadata");
    return JSON.parse(line);
  }

  async fetchXiaohongshuPostMeta(item) {
    let meta = {};
    try { meta = await this.fetchYtdlpJson(item.url); }
    catch(e) { console.warn("[Transcript] XiaoHongShu yt-dlp metadata failed:", e?.message || e); }

    const preview = await this.fetchXiaohongshuNotePreview(item.url);
    const browserMeta = await this.fetchXiaohongshuPostMetaWithBrowser(item.url);
    const title = this.isGenericXiaohongshuTitle(meta.title)
      ? (browserMeta.title || preview.title || item.title || meta.title)
      : (meta.title || browserMeta.title || preview.title || item.title);
    const thumbnail = browserMeta.thumbnail || preview.thumbnail || meta.thumbnail || item.thumbnail || "";
    const description = browserMeta.description || preview.description || meta.description || item.description || "";
    const thumbnails = Array.isArray(meta.thumbnails) ? [...meta.thumbnails] : [];
    if (thumbnail && !thumbnails.some(t => t?.url === thumbnail)) thumbnails.unshift({ url: thumbnail });
    for (const url of (browserMeta.images || [])) {
      if (url && !thumbnails.some(t => t?.url === url)) thumbnails.push({ url });
    }
    const tags = Array.from(new Set([
      ...(Array.isArray(meta.tags) ? meta.tags : []),
      ...(browserMeta.tags || [])
    ].filter(Boolean)));

    return {
      ...meta,
      id: meta.id || item.id,
      title,
      fulltitle: title,
      description,
      thumbnail,
      thumbnails,
      images: browserMeta.images || [],
      tags,
      browserVideoUrls: browserMeta.videoUrls || [],
      hasBrowserVideo: !!browserMeta.hasVideo,
      isShell: !!browserMeta.isShell,
      webpage_url: meta.webpage_url || item.url,
      original_url: meta.original_url || item.url
    };
  }

  async fetchXiaohongshuPostMetaWithBrowser(url) {
    let BrowserWindow = null;
    try {
      const electron = require("electron");
      BrowserWindow = electron.BrowserWindow || electron.remote?.BrowserWindow;
    } catch (_) {}
    if (!BrowserWindow) {
      try { BrowserWindow = require("@electron/remote").BrowserWindow; } catch (_) {}
    }
    if (!BrowserWindow) return {};

    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 1800,
      webPreferences: {
        partition: "persist:video-transcript-xhs",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    try {
      this.blockExternalAppProtocols(win);
      const cookie = this.cookieHeaderForUrl(url);
      if (cookie) {
        win.webContents.session.webRequest.onBeforeSendHeaders(
          { urls: ["*://*.xiaohongshu.com/*", "*://xiaohongshu.com/*", "*://*.xhscdn.com/*"] },
          (details, callback) => {
            details.requestHeaders.Cookie = details.requestHeaders.Cookie || cookie;
            callback({ requestHeaders: details.requestHeaders });
          }
        );
      }
      // Only load file cookies when session has no XiaoHongShu cookies — preserve live Electron login session
      const existingXhsCookies = await win.webContents.session.cookies.get({ domain: '.xiaohongshu.com' });
      if (existingXhsCookies.length < 3) {
        await this.setElectronCookiesForUrl(win.webContents.session, url);
      }

      // Intercept network requests to capture real CDN video URLs (works for MSE/blob-URL videos)
      const capturedVideoUrls = [];
      const rememberVideoUrl = (value) => {
        const u = String(value || "");
        if (!u || u.startsWith("blob:")) return;
        if (!capturedVideoUrls.includes(u)) capturedVideoUrls.push(u);
      };
      // Capture ALL xhscdn.com requests (no pre-filter); post-score after render
      win.webContents.session.webRequest.onBeforeRequest(
        { urls: ['*://*.xhscdn.com/*', '*://xhscdn.com/*'] },
        (details, callback) => {
          const u = String(details.url || '');
          if (!u.startsWith('blob:')) rememberVideoUrl(u);
          callback({});
        }
      );
      win.webContents.session.webRequest.onHeadersReceived(
        { urls: ['*://*.xhscdn.com/*', '*://xhscdn.com/*', '*://*.xiaohongshu.com/*'] },
        (details, callback) => {
          const headers = details.responseHeaders || {};
          const contentType = Object.entries(headers)
            .filter(([k]) => /^content-type$/i.test(k))
            .flatMap(([, v]) => Array.isArray(v) ? v : [v])
            .join(" ");
          const contentLength = parseInt(
            Object.entries(headers)
              .filter(([k]) => /^content-length$/i.test(k))
              .flatMap(([, v]) => Array.isArray(v) ? v : [v])[0] || '0', 10);
          // Catch video MIME types OR large binary responses (>100 KB = likely video segment)
          if (/video\/|audio\/|mpegurl|m3u8|mp4/i.test(contentType) ||
              (/octet-stream|binary/i.test(contentType) && contentLength > 102400)) {
            rememberVideoUrl(details.url);
          }
          callback({ responseHeaders: headers });
        }
      );

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("小红书笔记页面加载超时")), 30000);
        win.webContents.once("did-finish-load", () => { clearTimeout(timer); resolve(); });
        win.webContents.once("did-fail-load", (_event, _code, desc) => {
          clearTimeout(timer);
          reject(new Error(desc || "小红书笔记页面加载失败"));
        });
        win.loadURL(url).catch(err => {
          clearTimeout(timer);
          reject(err);
        });
      });
      await win.webContents.executeJavaScript(`
        new Promise(resolve => {
          let n = 0;
          const id = setInterval(() => {
            const ogTitle = document.querySelector('meta[property="og:title"]')?.content || '';
            const detailTitle = document.querySelector('#detail-title')?.innerText || '';
            const hasNote = (ogTitle && !/^\\s*$/.test(ogTitle) && !/小红书$|^RED$|^发现精彩$/.test(ogTitle.trim())) ||
                            (detailTitle && detailTitle.trim().length > 0);
            if (hasNote || ++n >= 16) { clearInterval(id); resolve(); }
          }, 500);
        })
      `, true);

      // If page is still a shell, try canonical URL without xsec_token (cookies-only auth)
      const isShellNow = await win.webContents.executeJavaScript(`
        (() => {
          const t = (document.querySelector('meta[property="og:title"]')?.content || document.title || '').trim();
          const hasContent = !!document.querySelector('#detail-title, #detail-desc');
          return !hasContent && /^(小红书|RED|发现精彩)$|登录|注册/i.test(t);
        })()
      `, true).catch(() => false);
      if (isShellNow && /xsec_token/i.test(url)) {
        // xsec_token might be expired — retry with canonical URL (cookies alone)
        const canonical = url.split('?')[0];
        console.log('[Transcript] XiaoHongShu: shell page detected, retrying canonical URL without xsec_token:', canonical);
        await new Promise((res, rej) => {
          const t = setTimeout(() => res(), 20000);
          win.webContents.once('did-finish-load', () => { clearTimeout(t); res(); });
          win.loadURL(canonical).catch(() => res());
        });
        await win.webContents.executeJavaScript(`
          new Promise(resolve => {
            let n = 0;
            const id = setInterval(() => {
              const ogTitle = document.querySelector('meta[property="og:title"]')?.content || '';
              const detailTitle = document.querySelector('#detail-title')?.innerText || '';
              const hasNote = (ogTitle && !/^\\s*$/.test(ogTitle) && !/小红书$|^RED$|^发现精彩$/.test(ogTitle.trim())) ||
                              (detailTitle && detailTitle.trim().length > 0);
              if (hasNote || ++n >= 12) { clearInterval(id); resolve(); }
            }, 500);
          })
        `, true).catch(() => {});
      }

      // Trigger video playback so the player requests the CDN stream
      await win.webContents.executeJavaScript(`
        (async () => {
          const vids = document.querySelectorAll('video');
          for (const v of vids) { try { v.muted = true; await v.play(); } catch(_) {} }
        })()
      `, true).catch(() => {});
      // Wait for CDN video requests triggered by playback (xgplayer first chunk often arrives 3–5s later)
      await win.webContents.executeJavaScript(`new Promise(r => setTimeout(r, 5000))`, true);

      // Attempt 2: read xgplayer internal API for video URL (bypasses blob: indirection)
      const xgApiUrls = await win.webContents.executeJavaScript(`
        (() => {
          const urls = [];
          try {
            // xgplayer v2/v3 attach player instance to the container element
            for (const el of document.querySelectorAll('[id*="xgplayer"],[class*="xgplayer"],[class*="player-container"],[data-xgplayer]')) {
              const p = el.player || el.__xgplayer__ || el._xgplayer;
              if (!p) continue;
              const src = p.src || p.currentSrc || (p.config && p.config.url);
              if (typeof src === 'string' && src && !src.startsWith('blob:')) urls.push(src);
              if (Array.isArray(p.config && p.config.url)) {
                for (const u of p.config.url) { if (typeof u === 'string' && !u.startsWith('blob:')) urls.push(u); }
              }
            }
            // Common window-level player references
            for (const k of ['player','_player','xgplayer','__player__','videoPlayer']) {
              const p = window[k];
              if (p && typeof p === 'object') {
                const s = p.src || p.currentSrc;
                if (typeof s === 'string' && s && !s.startsWith('blob:')) urls.push(s);
              }
            }
          } catch(_) {}
          return [...new Set(urls)];
        })()
      `, true).catch(() => []);
      for (const u of (xgApiUrls || [])) rememberVideoUrl(u);

      // Attempt 3: scan inline <script> JSON for CDN video URLs
      const scriptVideoUrls = await win.webContents.executeJavaScript(`
        (() => {
          const found = new Set();
          for (const s of document.querySelectorAll('script:not([src])')) {
            const t = s.textContent || '';
            if (t.length < 50 || t.length > 2000000) continue;
            for (const m of t.matchAll(/https?:\\/\\/[^"'\\s\\\\]*xhscdn\\.com[^"'\\s\\\\]*/g)) {
              const u = m[0].replace(/\\\\u002F/g, '/').replace(/\\\\/g, '');
              if (!u.startsWith('blob:')) found.add(u);
            }
          }
          return [...found];
        })()
      `, true).catch(() => []);
      for (const u of (scriptVideoUrls || [])) rememberVideoUrl(u);

      const raw = await win.webContents.executeJavaScript(`
        (() => {
          const meta = (name) => document.querySelector('meta[property="' + name + '"], meta[name="' + name + '"]')?.content || '';
          const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();

          // ── 1. window.__INITIAL_STATE__ (already executed in page — no regex needed) ──
          let jsonDesc = '', jsonImages = [], jsonTags = [], jsonIsVideo = false;
          try {
            const state = window.__INITIAL_STATE__ || {};
            const noteMap = (state.note || state.noteDetail || {}).noteDetailMap || {};
            const noteData = Object.values(noteMap)[0]?.note || {};
            jsonDesc = clean(noteData.desc || '');
            jsonIsVideo = !!(noteData.type === 'video' || noteData.video);
            for (const img of (noteData.imageList || [])) {
              const src = img.urlDefault || img.url ||
                (Array.isArray(img.infoList) && img.infoList[0]?.url) || '';
              if (src) jsonImages.push(src);
            }
            for (const t of (noteData.tagList || noteData.hashtagInfoList || [])) {
              if (t && t.name) jsonTags.push(t.name);
            }
          } catch(e) {}

          // ── 2. DOM fallback ──
          const title =
            meta('og:title') ||
            document.querySelector('#detail-title, [class*="title"]')?.innerText ||
            document.title || '';
          const descNode = document.querySelector('#detail-desc, [class*="detail-desc"], [class*="note-content"], [class*="desc"]');
          const bodyText = clean(document.body?.innerText || '');
          const isShell = !document.querySelector('#detail-title, #detail-desc, [class*="detail-title"]') &&
            /发现\\s*RED\\s*直播|登录.*注册|沪ICP备/i.test(bodyText);
          const domDesc = isShell ? '' : clean(
            meta('og:description') || descNode?.innerText || ''
          );
          const description = jsonDesc || domDesc;

          const imageSet = new Set(jsonImages);
          if (!imageSet.size) {
            for (const img of Array.from(document.images || [])) {
              const src = img.currentSrc || img.src || img.getAttribute('data-src') || '';
              if (src) imageSet.add(src);
            }
          }
          const videoUrls = [];
          for (const video of Array.from(document.querySelectorAll('video'))) {
            if (video.currentSrc || video.src) videoUrls.push(video.currentSrc || video.src);
            for (const source of Array.from(video.querySelectorAll('source'))) {
              if (source.src) videoUrls.push(source.src);
            }
          }
          const tagSet = new Set(jsonTags);
          for (const a of Array.from(document.querySelectorAll('a'))) {
            const text = clean(a.innerText);
            const href = a.href || '';
            if (text.startsWith('#')) tagSet.add(text.replace(/^#+/, ''));
            if (/search_result|hashtag|tag/i.test(href) && text) tagSet.add(text.replace(/^#+/, ''));
          }
          for (const m of bodyText.matchAll(/#([\\p{L}\\p{N}_\\-\\u4e00-\\u9fa5]{1,40})/gu)) tagSet.add(m[1]);
          return JSON.stringify({
            title: clean(title.replace(/ - 小红书$/i, '').replace(/_小红书$/i, '')),
            description,
            images: Array.from(imageSet),
            thumbnail: meta('og:image') || '',
            tags: Array.from(tagSet),
            videoUrls,
            hasVideo: jsonIsVideo || videoUrls.length > 0 || !!document.querySelector('video'),
            isShell
          });
        })()
      `, true);
      const parsed = JSON.parse(raw || "{}");
      const images = (parsed.images || [])
        .map(u => this.cleanXiaohongshuImageUrl(u))
        .filter(Boolean);
      const thumbnail = this.cleanXiaohongshuImageUrl(parsed.thumbnail) || images[0] || "";
      const domVideoUrls = (parsed.videoUrls || [])
        .map(u => String(u || "").trim())
        .filter(u => /^https?:\/\//i.test(u));
      // Score captured CDN URLs: prefer mp4/m3u8, then /stream/ path, then sns-video host; drop images/JS/CSS
      const scoreVideoUrl = (u) => {
        // Exclude frontend/static asset CDN subdomains — they never serve video
        try {
          const h = new URL(u).hostname;
          if (/^(fe-platform|static|assets|web-static|cdn-static|platform)\./i.test(h)) return -1;
        } catch(_) {}
        if (/\.(jpg|jpeg|png|webp|gif|svg|ico|css|js|woff|woff2|ttf|eot)(\?|$)/i.test(u)) return -1;
        if (/\.(mp4|m3u8|f4v|flv)(\?|$)/i.test(u)) return 4;
        if (/\/(stream|video|media)\//i.test(u)) return 3;
        if (/sns-video/i.test(u)) return 2;
        if (/xhscdn\.com/i.test(u)) return 1;
        return 0;
      };
      const capturedVideoFiltered = capturedVideoUrls
        .filter(u => scoreVideoUrl(u) > 0)
        .sort((a, b) => scoreVideoUrl(b) - scoreVideoUrl(a));
      // Only score >= 2 URLs are reliable enough to classify as video and use for download
      const capturedVideoReliable = capturedVideoFiltered.filter(u => scoreVideoUrl(u) >= 2);
      // videoUrls drives both hasVideo classification and download — use reliable set only
      const videoUrls = Array.from(new Set([...capturedVideoReliable, ...domVideoUrls]));
      console.log(
        `[Transcript] XiaoHongShu CDN captured=${capturedVideoUrls.length}` +
        ` scored=${capturedVideoFiltered.length} reliable=${capturedVideoReliable.length} dom=${domVideoUrls.length}` +
        (capturedVideoReliable[0] ? ` best=${capturedVideoReliable[0].slice(0, 80)}` :
         capturedVideoFiltered[0] ? ` (low-conf only: ${capturedVideoFiltered[0].slice(0, 60)})` : ' (no video URL)')
      );
      return {
        title: this.isXiaohongshuShellTitle(parsed.title) ? "" : parsed.title,
        description: parsed.description || "",
        thumbnail,
        images: Array.from(new Set(images)),
        tags: (parsed.tags || []).map(t => String(t || "").trim()).filter(Boolean),
        videoUrls,
        hasVideo: !!parsed.hasVideo || videoUrls.length > 0,
        isShell: !!parsed.isShell
      };
    } catch(e) {
      console.warn("[Transcript] XiaoHongShu browser post metadata failed:", e?.message || e);
      return {};
    } finally {
      try { win.webContents.session.webRequest.onBeforeRequest(null); } catch (_) {}
      try { win.webContents.session.webRequest.onHeadersReceived(null); } catch (_) {}
      try { if (!win.isDestroyed()) win.destroy(); } catch (_) {}
    }
  }

  isXiaohongshuVideoMeta(meta, item) {
    return !!(
      item?.hasVideo === true ||
      meta?.hasBrowserVideo ||
      (Array.isArray(meta?.browserVideoUrls) && meta.browserVideoUrls.length) ||
      (Array.isArray(meta?.formats) && meta.formats.length > 0) ||
      (item?.duration && item.duration > 0)
    );
  }

  hasXiaohongshuPostContent(meta) {
    return !!(
      (meta?.description && meta.description.trim()) ||
      (Array.isArray(meta?.thumbnails) && meta.thumbnails.length) ||
      meta?.thumbnail
    );
  }

  isInvalidXiaohongshuPostMeta(meta) {
    const title = String(meta?.title || "").trim();
    const desc = String(meta?.description || "").trim();
    if (this.isXiaohongshuShellTitle(title)) return true;
    if (/当前笔记暂时无法浏览|笔记不存在|已删除|登录后查看|打开看看|发现 RED 直播 发布 通知 我/i.test(title + " " + desc)) return true;
    return false;
  }

  isGenericXiaohongshuTitle(title) {
    return !title || /^XiaoHongShu video #/i.test(title) || /^小红书笔记\s+[a-zA-Z0-9]{8,}/.test(title);
  }

  // ── Manual URL ───────────────────────────────────────────────────

  async transcribeByUrl(input) {
    if (this.isVideoUrl(input)) {
      const type = this.isBilibiliUrl(input) ? "bilibili"
        : this.isTikTokUrl(input) ? "tiktok"
        : this.isXiaohongshuUrl(input) ? "xiaohongshu"
        : "youtube";
      try {
        return await this.transcribeVideoItem({
          id: this.extractId(input) || input,
          type, title: input, url: input, duration: 0, uploader: ""
        });
      } catch(e) {
        const msg = e?.message || String(e);
        // Platform-specific cookie hints
        if (type === "tiktok" && /fresh cookies/i.test(msg)) {
          new Notice("📱 抖音需要登录态。请用浏览器扩展「Get cookies.txt LOCALLY」导出 douyin.com 的 cookies，放到 cookies 目录（文件名含 douyin.com）", 0);
          return;
        }
        if (type === "xiaohongshu" && /fresh cookies/i.test(msg)) {
          new Notice("📕 小红书需要登录态。请导出 xiaohongshu.com cookies.txt 到 cookies 目录。", 0);
          return;
        }
        throw e;
      }
    }
    if (/^https?:\/\//i.test(input)) {
      return this.transcribePodcastItem({ id: input, type: "podcast", title: "手动转录", url: input, duration: 0, uploader: "" });
    }
    new Notice("无法识别链接类型。");
  }

  // ══════════════════════════════════════════════════════════════════
  //  Groq Whisper
  // ══════════════════════════════════════════════════════════════════

  async transcribeWithGroq(audioUrl) {
    try {
      const head = await requestUrl({ url: audioUrl, method: "HEAD" });
      const size = parseInt(head.headers?.["content-length"] || "0", 10);
      if (size > 25*1024*1024) throw new Error(`音频 ${Math.round(size/1024/1024)}MB 超出 Groq 25MB 限制`);
    } catch(e) { if (e.message?.includes("超出")) throw e; }

    const resp = await requestUrl({ url: audioUrl, method: "GET", headers: { "User-Agent": "Mozilla/5.0", "Accept": "*/*" } });
    const buf  = resp.arrayBuffer;
    if (!buf || buf.byteLength === 0) throw new Error("音频下载失败");
    if (buf.byteLength > 25*1024*1024) throw new Error(`音频 ${(buf.byteLength/1024/1024).toFixed(1)}MB 超出限制`);

    const extMap = { mp3:"audio/mpeg", m4a:"audio/mp4", mp4:"audio/mp4", ogg:"audio/ogg", wav:"audio/wav", flac:"audio/flac", aac:"audio/aac" };
    const ext      = (audioUrl.split("?")[0].split(".").pop() || "mp3").toLowerCase();
    const mimeType = extMap[ext] || "audio/mpeg";
    const boundary = "----ObsidianGroq" + Date.now();
    const CRLF     = "\r\n";

    const parts = [
      `--${boundary}${CRLF}Content-Disposition: form-data; name="model"${CRLF}${CRLF}whisper-large-v3-turbo${CRLF}`,
      `--${boundary}${CRLF}Content-Disposition: form-data; name="response_format"${CRLF}${CRLF}verbose_json${CRLF}`,
      `--${boundary}${CRLF}Content-Disposition: form-data; name="file"; filename="audio.${ext}"${CRLF}Content-Type: ${mimeType}${CRLF}${CRLF}`
    ];
    const header   = new TextEncoder().encode(parts.join(""));
    const footer   = new TextEncoder().encode(`${CRLF}--${boundary}--${CRLF}`);
    const combined = new Uint8Array(header.length + buf.byteLength + footer.length);
    combined.set(header, 0);
    combined.set(new Uint8Array(buf), header.length);
    combined.set(footer, header.length + buf.byteLength);

    const res = await requestUrl({
      url: "https://api.groq.com/openai/v1/audio/transcriptions", method: "POST",
      headers: { "Authorization": "Bearer " + this.data.settings.groqApiKey, "Content-Type": "multipart/form-data; boundary=" + boundary },
      body: combined.buffer
    });
    const json = JSON.parse(res.text);
    if (json.error) throw new Error(json.error.message || "Groq API 错误");
    return json.segments || [];
  }

  // ── Groq Whisper from file (used in transcribe fallback) ──────────

  async transcribeWithGroqFile(filePath, fileSize) {
    const extMap = { m4a:"audio/mp4", mp3:"audio/mpeg", mp4:"audio/mp4", ogg:"audio/ogg", wav:"audio/wav", webm:"audio/webm", flac:"audio/flac", aac:"audio/aac", opus:"audio/ogg" };
    const ext = path.extname(filePath).replace(".", "").toLowerCase();
    const mimeType = extMap[ext] || "audio/mpeg";
    const boundary = "----ObsidianGroq" + Date.now();
    const CRLF = "\r\n";

    const buf = fs.readFileSync(filePath);
    const parts = [
      `--${boundary}${CRLF}Content-Disposition: form-data; name="model"${CRLF}${CRLF}whisper-large-v3-turbo${CRLF}`,
      `--${boundary}${CRLF}Content-Disposition: form-data; name="response_format"${CRLF}${CRLF}verbose_json${CRLF}`,
      `--${boundary}${CRLF}Content-Disposition: form-data; name="file"; filename="audio.${ext}"${CRLF}Content-Type: ${mimeType}${CRLF}${CRLF}`
    ];
    const header = new TextEncoder().encode(parts.join(""));
    const footer = new TextEncoder().encode(`${CRLF}--${boundary}--${CRLF}`);
    const combined = new Uint8Array(header.length + buf.byteLength + footer.length);
    combined.set(header, 0);
    combined.set(new Uint8Array(buf), header.length);
    combined.set(footer, header.length + buf.byteLength);

    const res = await requestUrl({
      url: "https://api.groq.com/openai/v1/audio/transcriptions", method: "POST",
      headers: { "Authorization": "Bearer " + this.data.settings.groqApiKey, "Content-Type": "multipart/form-data; boundary=" + boundary },
      body: combined.buffer
    });
    const json = JSON.parse(res.text);
    if (json.error) throw new Error(json.error.message || "Groq API 错误");
    return json.segments || [];
  }

  // ── Local Whisper ─────────────────────────────────────────────────

  async transcribeWithGroqFileChunked(filePath) {
    const chunkDir = path.join(path.dirname(filePath), "groq_chunks_" + Date.now());
    fs.mkdirSync(chunkDir, { recursive: true });
    const segmentSeconds = 600;
    const outPattern = path.join(chunkDir, "chunk_%03d.mp3");
    await this.runFfmpeg(buildGroqChunkFfmpegArgs(filePath, outPattern, segmentSeconds));
    const chunks = fs.readdirSync(chunkDir)
      .filter(f => /^chunk_\d+\.mp3$/i.test(f))
      .sort()
      .map(f => path.join(chunkDir, f));
    if (!chunks.length) throw new Error("Groq 分片失败：ffmpeg 未生成音频分片");

    const all = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const size = fs.statSync(chunk).size;
      if (size > 24 * 1024 * 1024) {
        throw new Error("Groq 分片仍超过 25MB，请降低分片时长或码率: " + chunk);
      }
      const offset = i * segmentSeconds;
      const segments = await this.transcribeWithGroqFile(chunk, size);
      for (const seg of segments || []) {
        all.push({
          ...seg,
          start: Number(seg.start || 0) + offset,
          end: Number(seg.end || 0) + offset
        });
      }
    }
    return all;
  }

  runFfmpeg(args) {
    const s = this.data.settings || {};
    const whisperBin = (s.whisperPath || "").trim();
    const candidates = [];
    if (whisperBin && path.isAbsolute(whisperBin)) {
      candidates.push(path.join(path.dirname(whisperBin), "ffmpeg.exe"));
    }
    candidates.push("ffmpeg");
    const bin = candidates.find(c => c === "ffmpeg" || fs.existsSync(c));
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let err = "";
      child.stderr.on("data", d => { err += d.toString("utf8"); });
      child.on("close", code => {
        if (code === 0) resolve();
        else reject(new Error("ffmpeg 分片失败: " + (err.trim() || ("ffmpeg exited " + code))));
      });
      child.on("error", e => reject(new Error("无法启动 ffmpeg: " + e.message)));
    });
  }

  async runLocalWhisper(audioPath) {
    const s = this.data.settings;
    const whisperBin = (s.whisperPath || "whisper").trim();
    const model = s.whisperModel || "medium";
    const lang  = s.whisperLanguage || "Chinese";
    const outDir = path.dirname(audioPath);
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === "path") || "PATH";
    const pathParts = [];
    if (whisperBin && whisperBin !== "whisper" && path.isAbsolute(whisperBin)) {
      pathParts.push(path.dirname(whisperBin));
      const root = path.dirname(path.dirname(whisperBin));
      pathParts.push(path.join(root, "Scripts"), path.join(root, "Library", "bin"));
    }
    const childEnv = {
      ...process.env,
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      [pathKey]: [...new Set(pathParts.filter(Boolean)), process.env[pathKey] || ""].join(path.delimiter)
    };

    return new Promise((resolve, reject) => {
      const child = spawn(whisperBin, buildLocalWhisperArgs(audioPath, model, lang, outDir), {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", d => { stdout += d.toString("utf8"); });
      child.stderr.on("data", d => { stderr += d.toString("utf8"); });
      child.on("close", code => {
        if (code === 0) {
          // Find generated .srt
          const base = path.basename(audioPath, path.extname(audioPath));
          const srtFile = path.join(outDir, base + ".srt");
          if (fs.existsSync(srtFile)) resolve(srtFile);
          else reject(new Error("Whisper 完成但未找到 SRT 文件: " + srtFile));
        } else {
          const err = stderr.trim() || ("whisper exited " + code);
          reject(new Error("本地 Whisper 失败: " + err + "\n\n请确认: ①已安装 openai-whisper (pip install openai-whisper) ②ffmpeg 在 PATH 中 ③命令: " + whisperBin));
        }
      });
      child.on("error", e => reject(new Error("无法启动 Whisper (" + whisperBin + "): " + e.message + "\n\n请在设置中填写正确的 Whisper 路径，例如 Python Scripts 目录下的 whisper.exe")));
    });
  }

  parseGroqSegments(segs) {
    return segs.map(s => ({
      startSec: s.start || 0, durationSec: (s.end||0)-(s.start||0), text: (s.text||"").trim()
    })).filter(e => e.text);
  }

  // ══════════════════════════════════════════════════════════════════
  //  SRT parsing
  // ══════════════════════════════════════════════════════════════════

  parseSRT(text) {
    const blocks = text.replace(/\r\n/g, "\n").split(/\n\s*\n/);
    const result = [];
    for (const block of blocks) {
      const lines = block.trim().split("\n");
      if (lines.length < 3) continue;
      const tm = lines[1]?.match(/(\d{2}:\d{2}:\d{2}[,\.]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[,\.]\d{3})/);
      if (!tm) continue;
      const start = this.srtTimeToSec(tm[1]), end = this.srtTimeToSec(tm[2]);
      const content = lines.slice(2).join(" ").replace(/<[^>]+>/g,"").trim();
      if (content) result.push({ startSec: start, durationSec: Math.max(0.5, end-start), text: content });
    }
    return result;
  }

  srtTimeToSec(t) {
    const parts = t.split(/[,\.]/)[0].split(":").map(Number);
    const h = parts.length===3?parts[0]:0, m = parts.length===3?parts[1]:parts[0], s = parts.length===3?parts[2]:parts[1];
    const ms = parseInt(t.split(/[,\.]/)[1]||"0", 10);
    return h*3600 + m*60 + s + ms/1000;
  }

  // VTT parser — handles YouTube/yt-dlp WebVTT output (no ffmpeg required)
  parseVTT(text) {
    const blocks = text.replace(/\r\n/g, "\n").split(/\n\n+/);
    const result = [];
    let lastText = "";
    for (const block of blocks) {
      const lines = block.trim().split("\n");
      const tmIdx = lines.findIndex(l => l.includes("-->"));
      if (tmIdx === -1) continue;
      const tm = lines[tmIdx].match(/(\d{2}:\d{2}:\d{2}[.,]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[.,]\d{3})/);
      if (!tm) continue;
      const start = this.srtTimeToSec(tm[1]), end = this.srtTimeToSec(tm[2]);
      const content = lines.slice(tmIdx+1).join(" ").replace(/<[^>]+>/g,"").replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").trim();
      if (!content || content === lastText) continue;
      lastText = content;
      result.push({ startSec: start, durationSec: Math.max(0.5, end-start), text: content });
    }
    return result;
  }

  // ══════════════════════════════════════════════════════════════════
  //  Subtitle merging
  // ══════════════════════════════════════════════════════════════════

  mergeToSentences(frags) {
    if (!frags?.length) return [];
    const MAX_SOFT=120, MAX_HARD=200, MAX_GAP=1.5;
    const out=[], buf=[];
    let curStart = frags[0].startSec;

    for (let i=0; i<frags.length; i++) {
      const f=frags[i], t=f.text.trim();
      if (!t) continue;
      let gap=0;
      if (buf.length && i>0) {
        for (let j=i-1;j>=0;j--) {
          if (frags[j].text.trim()) { gap=f.startSec-(frags[j].startSec+(frags[j].durationSec||2)); break; }
        }
      }
      const prev = buf.join(" ");
      const boundary = buf.length && (
        gap>MAX_GAP || /[.?!。？！…]+\s*$/.test(prev) ||
        (prev.length>=MAX_SOFT && /[,;:.?!、。，；？！…]+\s*$/.test(prev)) ||
        prev.length>=MAX_HARD
      );
      if (boundary) {
        if (prev.trim()) out.push({ startSec: curStart, text: prev.trim() });
        curStart = f.startSec; buf.length = 0;
      }
      buf.push(t);
    }
    if (buf.length) { const p=buf.join(" ").trim(); if (p) out.push({ startSec: curStart, text: p }); }
    return out;
  }

  buildTranscriptSection(entries, langTag) {
    return "\n\n## Transcript\n\n> 字幕来源: " + langTag + "\n\n" +
      entries.map(e => `[${this.fmtTime(e.startSec)}] ${e.text}`).join("\n\n");
  }

  fmtTime(sec) {
    const t=Math.max(0,Math.floor(sec)), h=Math.floor(t/3600), m=Math.floor((t%3600)/60), s=t%60;
    return h>0
      ? `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`
      : `${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
  }

  // ══════════════════════════════════════════════════════════════════
  //  Save to vault
  // ══════════════════════════════════════════════════════════════════

  async saveToVault(meta, section, srcLabel) {
    const title = meta.title || "Untitled";
    const safe  = title.replace(/[/\\:*?"<>|]/g,"_").replace(/\s+/g,"_").slice(0,60);
    const linkMap = {
      Bilibili:    `https://www.bilibili.com/video/${meta.id}`,
      TikTok:      meta.url || `https://www.douyin.com/video/${meta.id}`,
      Xiaohongshu: meta.url || (meta.id && meta.id.startsWith("http") ? meta.id : `https://www.xiaohongshu.com/explore/${meta.id}`),
      YouTube:     `https://www.youtube.com/watch?v=${meta.id}`
    };
    const content = [
      "---",
      `title: "${title.replace(/"/g,'\\"')}"`,
      `author: "${meta.author || ""}"`,
      `date: ${(meta.date||"").replace(/-/g,"")}`,
      `duration: "${this.fmtTime(meta.duration||0)}"`,
      `link: "${linkMap[srcLabel] || ""}"`,
      `tags: [${srcLabel.toLowerCase()}, transcript]`,
      "---", "", `# ${title}`, "", "## 摘要", "", "_（摘要待生成）_", ""
    ].join("\n") + section;

    return this.writeNote(`${safe}_${meta.id}`, content);
  }

  async savePodcastNote(item, section) {
    const slug = item.title.replace(/[/\\:*?"<>|]/g,"_").replace(/\s+/g,"_").slice(0,60);
    const content = ["---", `link: "${item.url}"`, "tags: [podcast, transcript]", "---", "", `# ${item.title}`, ""].join("\n") + section;
    return this.writeNote(`${slug}_${Date.now()}`, content);
  }

  async saveXiaohongshuPostNote(item, meta, transcriptSection) {
    if (!transcriptSection && this.isInvalidXiaohongshuPostMeta(meta)) {
      // Fall back to item data scraped from collection page (title/thumbnail are reliable there)
      if (item.title && !this.isXiaohongshuShellTitle(item.title)) {
        meta = {
          ...meta,
          title: item.title,
          thumbnail: item.thumbnail || meta.thumbnail || "",
          // Shell meta.description contains nav text ("发现 RED 直播…") — discard it, use item only
          description: item.description || "",
          thumbnails: (item.thumbnail ? [{ url: item.thumbnail }] : []).concat(
            (meta.thumbnails && meta.thumbnails.length) ? meta.thumbnails : []
          )
        };
      } else {
        throw new Error("小红书笔记页面没有返回真实内容，已阻止保存空壳图文。请从收藏页重新扫描后重试。");
      }
    }
    const id = meta.id || item.id || Date.now();
    const title = meta.title || item.title || "小红书笔记";
    const safe = title.replace(/[/\\:*?"<>|]/g,"_").replace(/\s+/g,"_").slice(0,60);
    const relBase = `${safe}_${id}`;
    const xhsAttachBase = (this.data.settings.xhsAttachmentFolder || "").trim();
    // assetWriteBase: the folder that receives images (vault-relative base)
    const assetWriteBase = xhsAttachBase || null;  // null → writeBinaryAsset uses outputFolder/_assets
    const hasTranscript = !!(transcriptSection && transcriptSection.trim());
    const isVideo = hasTranscript ||
      (Array.isArray(meta.formats) && meta.formats.length > 0) ||
      meta.hasBrowserVideo ||
      (Array.isArray(meta.browserVideoUrls) && meta.browserVideoUrls.length > 0);
    const images = [];
    const seen = new Set();

    if (!isVideo) {
      // Prefer meta.images (from page JSON, all carousel images) over thumbnails array
      for (const url of (meta.images || [])) {
        if (!url || seen.has(url)) continue;
        seen.add(url);
        images.push(url);
      }
      // Then add thumbnails as fallback
      for (const t of (meta.thumbnails || [])) {
        const url = t?.url;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        images.push(url);
      }
      if (meta.thumbnail && !seen.has(meta.thumbnail)) images.push(meta.thumbnail);
    }

    const embeds = [];
    for (let i = 0; i < Math.min(images.length, 20); i++) {
      const url = images[i];
      try {
        const ext = this.extFromUrl(url, "jpg");
        // Flat layout: images go directly in the folder, named <noteTitle>_01.jpg etc.
        // If no dedicated folder, fall back to <note>_assets/ subfolder next to the note.
        const rel = xhsAttachBase
          ? `${safe}_${String(i + 1).padStart(2, "0")}.${ext}`
          : `${relBase}_assets/${String(i + 1).padStart(2, "0")}.${ext}`;
        const savedPath = await this.writeBinaryAsset(rel, url, assetWriteBase);
        embeds.push(`![[${savedPath}]]`);
      } catch(e) {
        embeds.push(`[图片 ${i + 1}](${url})`);
        console.warn("[Transcript] XiaoHongShu image download failed:", url, e?.message || e);
      }
    }

    const desc = (meta.description || "").trim();
    const xhsTags = Array.isArray(meta.tags) ? meta.tags : [];
    const frontmatterTags = ["xiaohongshu", hasTranscript ? "transcript" : "note", ...xhsTags.map(t => this.normalizeTag(t))].filter(Boolean);
    const link = meta.webpage_url || meta.original_url || item.url || "";
    const content = hasTranscript ? [
      "---",
      `title: "${title.replace(/"/g,'\\"')}"`,
      `link: "${link.replace(/"/g,'\\"')}"`,
      `tags: [${Array.from(new Set(frontmatterTags)).join(", ")}]`,
      "---",
      "",
      `# ${title}`,
      "",
      transcriptSection
    ].join("\n") : [
      "---",
      `title: "${title.replace(/"/g,'\\"')}"`,
      `link: "${link.replace(/"/g,'\\"')}"`,
      `tags: [${Array.from(new Set(frontmatterTags)).join(", ")}]`,
      "---",
      "",
      `# ${title}`,
      "",
      "## 原文",
      "",
      desc || "_（未获取到正文）_",
      "",
      xhsTags.length ? `标签: ${xhsTags.map(t => `#${t}`).join(" ")}` : "",
      "",
      embeds.length ? "## 图片" : "",
      "",
      ...embeds
    ].filter(line => line !== "").join("\n");

    return this.writeNote(relBase, content);
  }

  normalizeTag(tag) {
    return String(tag || "")
      .trim()
      .replace(/^#/, "")
      .replace(/\s+/g, "-")
      .replace(/[,[\]#]/g, "");
  }

  extFromUrl(url, fallback) {
    const clean = (url || "").split("?")[0].toLowerCase();
    const m = clean.match(/\.([a-z0-9]{2,5})$/);
    if (m && /^(jpg|jpeg|png|webp|gif)$/.test(m[1])) return m[1] === "jpeg" ? "jpg" : m[1];
    return fallback;
  }

  mediaExtFromUrl(url, fallback) {
    const clean = (url || "").split("?")[0].toLowerCase();
    const m = clean.match(/\.([a-z0-9]{2,5})$/);
    if (m && /^(mp4|m4a|mp3|webm|aac|wav|opus|mov)$/.test(m[1])) return m[1];
    return fallback;
  }

  async downloadXiaohongshuMediaToTmp(url, tmpDir, pageUrl) {
    const cookie = this.cookieHeaderForUrl(pageUrl || url);
    const headers = {
      "User-Agent": "Mozilla/5.0",
      "Accept": "video/*,audio/*,*/*",
      "Referer": "https://www.xiaohongshu.com/"
    };
    if (cookie) headers.Cookie = cookie;
    const resp = await requestUrl({ url, method: "GET", headers });
    const buf = resp.arrayBuffer;
    if (!buf || buf.byteLength === 0) throw new Error("小红书媒体下载为空");
    const ext = this.mediaExtFromUrl(url, "mp4");
    const out = path.join(tmpDir, `xhs_video.${ext}`);
    fs.writeFileSync(out, Buffer.from(buf));
    return out;
  }

  async writeBinaryAsset(relPath, url, baseOverride) {
    const base = (baseOverride || this.data.settings.outputFolder || "Transcripts").trim();
    const full = `${base}/${relPath}`;
    const folder = full.substring(0, full.lastIndexOf("/"));
    await this.ensureFolder(folder);
    const resp = await requestUrl({
      url,
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0",
        "Accept": "*/*",
        "Referer": "https://www.xiaohongshu.com/"
      }
    });
    const buf = resp.arrayBuffer;
    if (!buf || buf.byteLength === 0) throw new Error("图片下载为空");
    await this.app.vault.adapter.writeBinary(full, buf);
    return full;
  }

  async writeNote(relPath, content) {
    const base   = (this.data.settings.outputFolder || "Transcripts").trim();
    const full   = `${base}/${relPath}.md`;
    const folder = full.substring(0, full.lastIndexOf("/"));
    await this.ensureFolder(folder);
    let fp = full, idx = 1;
    while (this.app.vault.getAbstractFileByPath(fp)) fp = full.replace(/\.md$/, `_${idx++}.md`);
    const file = await this.app.vault.create(fp, content);
    new Notice("已保存: " + file.path);
    await this.app.workspace.getLeaf(true).openFile(file);
    return file.path;
  }

  async ensureFolder(folder) {
    const parts = folder.split("/").filter(Boolean);
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      if (!this.app.vault.getAbstractFileByPath(cur)) await this.app.vault.createFolder(cur);
    }
  }

  // ══════════════════════════════════════════════════════════════════
  //  URL detection
  // ══════════════════════════════════════════════════════════════════

  isVideoUrl(input) { return this.isYouTubeUrl(input) || this.isBilibiliUrl(input) || this.isTikTokUrl(input) || this.isXiaohongshuUrl(input) || !!this.extractBvid(input); }

  isYouTubeUrl(input) {
    try { const h = new URL(input).hostname.replace(/^www\./i,"").toLowerCase(); return h==="youtu.be"||h==="youtube.com"||h.endsWith(".youtube.com"); }
    catch(_) { return false; }
  }

  isBilibiliUrl(input) {
    try { const h = new URL(input).hostname.toLowerCase(); return h.includes("bilibili.com")||h==="b23.tv"; }
    catch(_) { return false; }
  }

  isTikTokUrl(input) {
    try { const h = new URL(input).hostname.toLowerCase(); return h.includes("tiktok.com")||h.includes("douyin.com"); }
    catch(_) { return false; }
  }

  isXiaohongshuUrl(input) {
    try { const h = new URL(input).hostname.toLowerCase(); return h.includes("xiaohongshu.com")||h.includes("xhslink.com")||h.includes("xhslink.cn"); }
    catch(_) { return false; }
  }

  extractBvid(input) { const m = input.match(/BV[A-Za-z0-9]+/i); return m?m[0]:""; }

  extractId(input) {
    try {
      const url  = new URL(input);
      const host = url.hostname.replace(/^www\./i,"").toLowerCase();
      if (host==="youtu.be") return url.pathname.split("/").filter(Boolean)[0]||"";
      if (host==="youtube.com"||host.endsWith(".youtube.com")) return url.searchParams.get("v")||"";
      if (host.includes("douyin.com")) {
        const modal = url.searchParams.get("modal_id");
        if (modal) return modal;
        const m = url.pathname.match(/\/(?:video|note|share\/video)\/(\d{10,})/);
        if (m) return m[1];
      }
      if (host.includes("xiaohongshu.com")) {
        const m = url.pathname.match(/\/(?:explore|discovery\/item)\/([a-zA-Z0-9]+)/);
        if (m) return m[1];
      }
    } catch(_) {}
    return this.extractBvid(input) || "";
  }
};
