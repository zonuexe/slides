import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { extname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { loadSiteConfig } from "../../../lib/site-config.js";
import { loadLocalPaths, LOCAL_CONFIG_FILE } from "../../../lib/local-config.js";

const execFileAsync = promisify(execFile);

// ローカルモードは dev サーバー専用。configureServer にだけ実装があり、
// npm run build の出力には一切現れない (未コミットの手元のファイルを
// 公開ビルドに混ぜないため)。
const MOUNT = "/slides/local";
const VIEWER_PREFIX = `${MOUNT}/viewer/`;
const PDF_PREFIX = `${MOUNT}/pdf/`;

// 隣に checkout があればそれを同一オリジンで配信する。無ければ本番の
// slide-pdf.js をプロキシする。いずれにせよビューアを localhost 側に
// 置くのが要点で、https のビューアから http://localhost の PDF は
// ブラウザに素通しでブロックされる (CORS ヘッダでは解決しない)。
// Vite+ 移行後の slide-pdf.js はルートの index.html が src/main.ts を参照する
// 開発用ソースなので、そのまま静的配信しても動かない。ビルド済みの dist/
// (相対パスで自己完結、cmaps 同梱) を配信する。
const VIEWER_CHECKOUT = "../slide-pdf.js";
const VIEWER_DIST = "dist";

const MIME_TYPES = {
  ".bcmap": "application/octet-stream",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const DEFAULT_PAGE_SIZE = { width: 1920, height: 1080 };

// PDF のページ寸法をスキャンする上限。先頭から見つからなければ既定値に倒す。
const MEDIABOX_SCAN_LIMIT = 32 * 1024 * 1024;

function contentTypeFor(path) {
  return MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

function formatDate(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// path が baseDir の中に収まるときだけ絶対パスを返す (ディレクトリ抜け対策)。
function resolveWithin(baseDir, relativePath) {
  const target = resolve(baseDir, relativePath);
  if (target !== baseDir && !target.startsWith(baseDir + sep)) {
    return null;
  }
  return target;
}

async function gitPaths(root, args) {
  const { stdout } = await execFileAsync("git", args, { cwd: root, maxBuffer: 8 * 1024 * 1024 });
  return stdout.split("\0").filter(Boolean);
}

// リポジトリに「コミット済みでそのまま」の PDF のパス集合 (リポジトリ相対)。
// これに載っているものだけ一覧から外す。つまり未追跡のものと、追跡済みでも
// HEAD から変更されているものは残る。git が使えなければ null。
async function committedPdfs(root) {
  try {
    const tracked = await gitPaths(root, ["ls-files", "-z", "--", "*.pdf"]);
    const dirty = new Set(await gitPaths(root, ["diff", "--name-only", "-z", "HEAD", "--", "*.pdf"]));
    return new Set(tracked.filter((path) => !dirty.has(path)));
  } catch {
    return null;
  }
}

// 設定された各ディレクトリの直下から PDF を集める。再帰はしない
// (~/Documents のような大きなディレクトリを毎回走査したくない)。
// リポジトリの中を指しているディレクトリにだけコミット済みの除外をかける。
async function listLocalPdfs(root, sources) {
  const committed = await committedPdfs(root);
  const decks = [];
  const seen = new Set();

  for (const source of sources) {
    let entries;
    try {
      entries = await readdir(source.dir, { withFileTypes: true });
    } catch {
      // 設定されていても存在しないディレクトリは黙って飛ばす
      continue;
    }

    const insideRepo = source.dir === root || source.dir.startsWith(root + sep);

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".pdf")) {
        continue;
      }
      const path = resolve(source.dir, entry.name);
      if (seen.has(path)) {
        continue;
      }
      if (insideRepo && committed?.has(relative(root, path).split(sep).join("/"))) {
        continue;
      }
      let fileStat;
      try {
        fileStat = await stat(path);
      } catch {
        continue;
      }
      seen.add(path);
      decks.push({
        // パスから引いた安定した ID。ファイル名だとディレクトリを跨いで
        // 衝突しうるうえ、この ID 経由でしか配信しないので経路も塞げる。
        id: createHash("sha1").update(path).digest("hex").slice(0, 12),
        name: entry.name,
        path,
        source: source.entry,
        size: fileStat.size,
        mtime: fileStat.mtime,
      });
    }
  }

  return decks.sort((a, b) => b.mtime - a.mtime);
}

function positiveSize(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

// poppler の pdfinfo。入っていればページ数と寸法の両方が一度に、確実に取れる。
async function probePdfinfo(pdfPath) {
  const { stdout } = await execFileAsync("pdfinfo", [pdfPath], { maxBuffer: 1024 * 1024 });
  const pages = Number(stdout.match(/^Pages:\s+(\d+)$/m)?.[1]);
  const sizeMatch = stdout.match(/^Page size:\s+([\d.]+) x ([\d.]+) pts/m);
  return {
    pages: Number.isInteger(pages) && pages > 0 ? pages : null,
    pageSize: sizeMatch ? positiveSize(Number(sizeMatch[1]), Number(sizeMatch[2])) : null,
  };
}

// macOS の Spotlight メタデータ。標準で入っているが、索引されていない
// ファイルや PDF として読めないファイルでは "(null)" を返す。
async function probeMdls(pdfPath) {
  const { stdout } = await execFileAsync("mdls", ["-name", "kMDItemNumberOfPages", "-raw", pdfPath]);
  const pages = Number(stdout.trim());
  return { pages: Number.isInteger(pages) && pages > 0 ? pages : null, pageSize: null };
}

// Ghostscript。サムネイル生成で使うので add_new_slides.py が動く環境には必ずある。
async function probeGhostscript(pdfPath) {
  const { stdout } = await execFileAsync("gs", [
    "-q",
    "-dNODISPLAY",
    "-dNOSAFER",
    "-c",
    `(${pdfPath}) (r) file runpdfbegin pdfpagecount = quit`,
  ]);
  const pages = Number(stdout.trim());
  return { pages: Number.isInteger(pages) && pages > 0 ? pages : null, pageSize: null };
}

// 1 ページ目の /MediaBox を直接読む。オブジェクトストリームに圧縮されていると
// 読めないので、外部コマンドが一つも使えないときの最後の砦。
async function scanMediaBox(pdfPath, fileSize) {
  if (fileSize > MEDIABOX_SCAN_LIMIT) {
    return null;
  }
  const buffer = await readFile(pdfPath);
  const match = buffer
    .toString("latin1")
    .match(/\/MediaBox\s*\[\s*([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)\s*\]/);
  if (!match) {
    return null;
  }
  return positiveSize(Math.abs(Number(match[3]) - Number(match[1])), Math.abs(Number(match[4]) - Number(match[2])));
}

// ページ数と寸法。外部コマンドを順に試し、どれも無ければ寸法だけ自前で拾う。
// ページ数が取れないときは null のまま (推測した数字を出すより出さない)。
async function inspectPdf(pdfPath, fileStat) {
  let pages = null;
  let pageSize = null;

  for (const probe of [probePdfinfo, probeMdls, probeGhostscript]) {
    try {
      const result = await probe(pdfPath);
      pages = pages ?? result.pages;
      pageSize = pageSize ?? result.pageSize;
    } catch {
      // コマンドが無い / この PDF では失敗した。次を試す
    }
    if (pages && pageSize) break;
  }

  if (!pageSize) {
    try {
      pageSize = await scanMediaBox(pdfPath, fileStat.size);
    } catch {
      // 読めなければ既定値
    }
  }

  return { pages, pageSize: pageSize ?? DEFAULT_PAGE_SIZE };
}

// 同じファイルを開き直すたびに外部コマンドを叩かないための小さなキャッシュ。
// サイズか mtime が動けばキーが変わるので、差し替えた PDF は自動で読み直す。
const inspectionCache = new Map();

async function inspectPdfCached(pdfPath, fileStat) {
  const key = `${pdfPath}:${fileStat.size}:${fileStat.mtimeMs}`;
  const cached = inspectionCache.get(key);
  if (cached) {
    return cached;
  }
  const result = await inspectPdf(pdfPath, fileStat);
  inspectionCache.set(key, result);
  return result;
}

// 標準のスライド詳細ページ (docs/public/css/slide.css) と同じ配色・部品を
// 踏襲する。あちらは VitePress が html.dark を付け外しするが、このページは
// プレーン HTML なので OS のダークモード設定 (prefers-color-scheme) に従う。
const PAGE_STYLE = `
  :root {
    color-scheme: light;
    --page-bg: radial-gradient(circle at 20% 20%, #f9fbff, #f2f4fa);
    --page-text: #172031;
    --panel-bg: rgba(255, 255, 255, 0.92);
    --panel-border: rgba(15, 23, 42, 0.08);
    --panel-shadow: 0 25px 45px rgba(15, 23, 42, 0.08);
    --card-bg: #fff;
    --card-border: rgba(15, 23, 42, 0.08);
    --card-shadow: 0 25px 45px rgba(15, 23, 42, 0.08);
    --accent-blue: #2c49ff;
    --muted-text: #5c6275;
    --tag-bg: rgba(44, 73, 255, 0.08);
    --tag-text: #2c3e50;
    --link-color: #2c49ff;
    --back-btn-bg: #172031;
    --back-btn-color: #fff;
    --pdf-frame-bg: #0f172a;
    --pdf-page-bg: #fff;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --page-bg: radial-gradient(circle at 15% 15%, #101833, #01030f);
      --page-text: #f8fafc;
      --panel-bg: rgba(15, 23, 42, 0.92);
      --panel-border: rgba(248, 250, 252, 0.12);
      --panel-shadow: 0 25px 55px rgba(3, 7, 18, 0.75);
      --card-bg: #0f172a;
      --card-border: rgba(248, 250, 252, 0.12);
      --card-shadow: 0 25px 55px rgba(3, 7, 18, 0.75);
      --muted-text: #cbd5f5;
      --tag-bg: rgba(148, 163, 184, 0.18);
      --tag-text: #e2e8f0;
      --link-color: #90a4ff;
      --back-btn-bg: #f1f5ff;
      --back-btn-color: #0f172a;
      --pdf-frame-bg: #020617;
      --pdf-page-bg: #0b1120;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: var(--page-bg);
    color: var(--page-text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.7;
  }
  body.overflow-hidden { overflow: hidden; }
  main { max-width: 1280px; margin: 0 auto; padding: 40px 24px 56px; }
  a { color: var(--link-color); }
  h1 { font-size: 1.8rem; margin: 0 0 0.5rem; }
  .hidden { display: none !important; }
  .lede { margin: 0 0 2rem; color: var(--muted-text); font-size: 0.9rem; }
  .badge {
    display: inline-block; margin-left: 0.6rem; padding: 4px 14px;
    border-radius: 999px; background: var(--tag-bg); color: var(--tag-text);
    font-size: 0.8rem; font-weight: 600; letter-spacing: 0.08em; vertical-align: 0.35em;
  }
  code { background: var(--tag-bg); color: var(--tag-text); padding: 0.1rem 0.4rem; border-radius: 4px; font-size: 0.85em; }

  #pdf-container {
    margin: 0 auto 32px;
    background: var(--pdf-frame-bg);
    border-radius: 24px;
    overflow: hidden;
    box-shadow: var(--card-shadow);
  }
  #pdf-container iframe {
    display: block; width: 100%; height: 100%;
    border: none; background: var(--pdf-page-bg);
  }

  .pdf-controls { position: fixed; top: 20px; right: 32px; z-index: 1000; display: flex; gap: 10px; }
  .fullscreen-btn, .fullscreen-info-btn {
    display: inline-flex; align-items: center; justify-content: center;
    border: none; color: #fff; font-size: 16px; cursor: pointer;
    background: var(--accent-blue);
    transition: transform 0.15s ease, box-shadow 0.15s ease;
  }
  .fullscreen-btn {
    width: 46px; height: 46px; border-radius: 50%;
    box-shadow: 0 10px 25px rgba(44, 73, 255, 0.35);
  }
  .fullscreen-btn:hover { transform: translateY(-2px); box-shadow: 0 16px 30px rgba(44, 73, 255, 0.45); }
  .fullscreen-info-btn {
    position: absolute; top: 24px; right: 24px;
    width: 48px; height: 48px; border-radius: 14px;
    box-shadow: 0 12px 25px rgba(44, 73, 255, 0.35);
  }
  .fullscreen-info-btn:disabled { opacity: 0.5; cursor: not-allowed; }

  .slide-info {
    position: relative;
    background: var(--panel-bg);
    border: 1px solid var(--panel-border);
    border-radius: 20px;
    padding: 32px;
    box-shadow: var(--panel-shadow);
    margin-bottom: 32px;
  }
  .slide-title { margin: 0 0 12px; font-size: 2.2rem; line-height: 1.3; word-break: break-all; }
  .published-line { margin: 0; color: var(--muted-text); font-size: 0.95rem; }

  .deck-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 16px; }
  .deck-item a {
    display: block; padding: 20px 24px;
    background: var(--card-bg); border: 1px solid var(--card-border); border-radius: 16px;
    box-shadow: var(--card-shadow);
    text-decoration: none; color: inherit;
    transition: transform 0.15s ease, border-color 0.15s ease;
  }
  .deck-item a:hover { transform: translateY(-2px); border-color: var(--accent-blue); }
  .deck-name { font-weight: 600; word-break: break-all; }
  .deck-meta { color: var(--muted-text); font-size: 0.82rem; }
  .empty {
    padding: 2rem; border: 1px dashed var(--panel-border); border-radius: 16px;
    color: var(--muted-text); background: var(--panel-bg);
  }

  .back-link { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 12px; margin-top: 24px; }
  .back-btn {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 10px 20px; border-radius: 12px; text-decoration: none;
    background: var(--back-btn-bg); color: var(--back-btn-color);
    font-weight: 600; font-size: 0.95rem;
  }

  .not-found {
    border-radius: 24px; border: 1px solid var(--panel-border);
    padding: 48px; text-align: center;
    background: var(--panel-bg); box-shadow: var(--panel-shadow);
  }
  .not-found .back-link { justify-content: center; }

  @media (max-width: 768px) {
    main { padding: 24px 16px 40px; }
    .slide-info { padding: 16px; }
    .slide-title { font-size: 1.6rem; }
    /* 標準ページと同じく、カード右上のボタンはスライド下の余白 (60px) 内へ */
    #pdf-container { margin-top: 12px; margin-bottom: 60px; border-radius: 12px; }
    .fullscreen-info-btn { top: -53px; right: 12px; width: 46px; height: 46px; border-radius: 50%; }
    .pdf-controls { right: 16px; }
  }
`;

// ボタンは標準の詳細ページに合わせて二つ: 右上固定の丸ボタンがページ内
// 拡大 (toggleExpanded 相当)、カード右上の角丸ボタンが Fullscreen API での
// 全画面。全画面はビューアの iframe 自体を対象にする。iframe が画面
// いっぱいになると中の slide-pdf.js が resize を拾ってページを描き直すので、
// こちら側でレイアウトを作り込む必要がない。フォーカスも iframe に移すので、
// そのまま矢印キーでページを送れる。
const PLAYER_SCRIPT = `
  (function () {
    var frame = document.getElementById("pdf-container");
    var iframe = document.getElementById("js-viewer");
    var expandButton = document.getElementById("js-expand");
    var fullscreenButton = document.getElementById("js-fullscreen");
    var info = document.querySelector(".slide-info");
    var config = window.localSlideConfig || { width: 16, height: 9 };

    // 標準ページの toggleExpanded と同じ計算: アスペクト比を保ったまま
    // ビューポートに収まる最大サイズで中央に固定表示する。
    function applyExpandedSize() {
      var aspect = config.width / config.height;
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      var width;
      var height;
      if (vw / aspect <= vh) {
        width = vw;
        height = vw / aspect;
      } else {
        height = vh;
        width = vh * aspect;
      }
      frame.style.width = width + "px";
      frame.style.height = height + "px";
    }

    function setExpanded(on) {
      frame.classList.toggle("expanded", on);
      document.body.classList.toggle("overflow-hidden", on);
      if (info) info.classList.toggle("hidden", on);
      if (on) {
        frame.style.position = "fixed";
        frame.style.top = "50%";
        frame.style.left = "50%";
        frame.style.transform = "translate(-50%, -50%)";
        frame.style.margin = "0";
        frame.style.maxWidth = "100vw";
        frame.style.maxHeight = "100vh";
        frame.style.zIndex = "1000";
        frame.style.borderRadius = "0";
        applyExpandedSize();
      } else {
        // 通常時のサイズは <style> 側 (#pdf-container の width/aspect-ratio)
        // に書いてあるので、インラインの上書きを剥がせば元に戻る。
        ["position", "top", "left", "transform", "margin", "max-width", "max-height", "z-index", "border-radius", "width", "height"].forEach(
          function (property) {
            frame.style.removeProperty(property);
          }
        );
      }
      expandButton.innerHTML = on ? '<i class="fa-solid fa-compress"></i>' : '<i class="fa-solid fa-expand"></i>';
      if (iframe) iframe.focus();
    }

    expandButton.addEventListener("click", function () {
      setExpanded(!frame.classList.contains("expanded"));
    });
    window.addEventListener("resize", function () {
      if (frame.classList.contains("expanded")) applyExpandedSize();
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && frame.classList.contains("expanded")) setExpanded(false);
    });

    var request = iframe.requestFullscreen || iframe.webkitRequestFullscreen;
    if (!request) {
      fullscreenButton.disabled = true;
      fullscreenButton.title = "このブラウザは全画面表示に対応していません";
      return;
    }
    fullscreenButton.addEventListener("click", function () {
      try {
        // 返り値の Promise には頼らない。全画面を与えない環境 (埋め込みの
        // ブラウザビューなど) では解決も棄却もせず宙吊りになる。実際に
        // 全画面になったかどうかは fullscreenchange だけを見る。
        var result = request.call(iframe);
        if (result && typeof result.catch === "function") {
          result.catch(function (error) {
            console.error("全画面表示に失敗しました", error);
          });
        }
      } catch (error) {
        console.error("全画面表示に失敗しました", error);
      }
    });
    function onFullscreenChange() {
      var current = document.fullscreenElement || document.webkitFullscreenElement;
      if (current === iframe) {
        // フォーカスを iframe に移しておくと、そのまま矢印キーでページを送れる。
        iframe.focus();
      }
    }
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
  })();
`;

function renderPage({ title, body, extraHead = "" }) {
  // Font Awesome は標準ページ (docs/.vitepress/config.js) と同じ kit を読む。
  // オフラインではアイコンが出ないだけで、title/aria-label で操作はできる。
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<script src="https://kit.fontawesome.com/ca9a253b70.js" crossorigin="anonymous"></script>
<style>${PAGE_STYLE}</style>
${extraHead}
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

function renderIndexPage(decks, sources) {
  const sourceList = sources.map((source) => `<code>${escapeHtml(source.entry)}</code>`).join(" ");
  const list = decks.length
    ? `<ul class="deck-list">${decks
        .map(
          (deck) => `<li class="deck-item"><a href="${MOUNT}/${deck.id}/">
  <div class="deck-name">${escapeHtml(deck.name)}</div>
  <div class="deck-meta">${escapeHtml(deck.source)} / ${formatBytes(deck.size)} / ${formatDate(deck.mtime)}</div>
</a></li>`
        )
        .join("\n")}</ul>`
    : `<p class="empty">再生できる PDF がありません。探索先は ${sourceList} です
       (<code>${escapeHtml(LOCAL_CONFIG_FILE)}</code> の <code>paths</code>、または <code>_site.yaml</code> の
       <code>local.paths</code> で変えられます)。</p>`;

  return renderPage({
    title: "ローカルモード | tadsan's slide deck",
    body: `<h1>ローカルモード<span class="badge">dev only</span></h1>
<p class="lede">手元の PDF を、公開前にそのまま再生します。探索先は ${sourceList}。
リポジトリの中にあるものはコミット済みのものを除いた分だけ並びます。このページはビルド出力には含まれません。</p>
${list}
<div class="back-link"><a href="/slides/" class="back-btn"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> スライド一覧に戻る</a></div>`,
  });
}

function renderPlayerPage({ id, name, source, size, mtime, pages, pageSize }) {
  const pdfUrl = `${PDF_PREFIX}${id}.pdf`;
  const viewerUrl = `${VIEWER_PREFIX}?slide=${encodeURIComponent(pdfUrl)}`;
  // 画面が低いときにアスペクト比を崩さないよう、高さの上限を幅の上限に換算する
  // (SlideDetailPage.vue の MAX_HEIGHT_VH と同じ値・同じ考え方)。
  const maxHeightVh = 66.67;
  const heightBoundWidthVh = ((maxHeightVh * pageSize.width) / pageSize.height).toFixed(2);
  const facts = [
    pages ? `${pages} ページ` : null,
    formatBytes(size),
    formatDate(mtime),
    `${pageSize.width}&times;${pageSize.height}`,
    escapeHtml(source),
  ].filter(Boolean);

  // 通常時のステージサイズはインラインではなく <style> に置く。ページ内拡大の
  // 解除時にインラインの上書きを剥がすだけで元のサイズに戻せるようにするため。
  const stageStyle = `#pdf-container { width: min(100%, ${pageSize.width}px, ${heightBoundWidthVh}vh); aspect-ratio: ${pageSize.width} / ${pageSize.height}; }`;

  return renderPage({
    title: `${name} | ローカルモード`,
    extraHead: `<style>${stageStyle}</style>`,
    body: `<div id="pdf-container" aria-label="Slide preview">
  <iframe id="js-viewer" src="${escapeHtml(viewerUrl)}" title="${escapeHtml(name)}" scrolling="no" allowfullscreen></iframe>
</div>
<div class="pdf-controls">
  <button type="button" id="js-expand" class="fullscreen-btn" title="拡大表示" aria-label="拡大表示"><i class="fa-solid fa-expand" aria-hidden="true"></i></button>
</div>
<article class="slide-info">
  <button type="button" id="js-fullscreen" class="fullscreen-info-btn" title="全画面で再生" aria-label="全画面で再生"><i class="fa-solid fa-display" aria-hidden="true"></i></button>
  <h1 class="slide-title">${escapeHtml(name)}<span class="badge">dev only</span></h1>
  <p class="published-line">${facts.join(" / ")}</p>
  <div class="back-link">
    <a href="${MOUNT}/" class="back-btn"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> ローカルモードの一覧</a>
    <a href="/slides/" class="back-btn">スライド一覧に戻る</a>
  </div>
</article>
<script>window.localSlideConfig = { width: ${pageSize.width}, height: ${pageSize.height} };</script>
<script>${PLAYER_SCRIPT}</script>`,
  });
}

function renderMissingPage() {
  return renderPage({
    title: "見つかりません | ローカルモード",
    body: `<div class="not-found">
<h1>見つかりません</h1>
<p class="lede">この PDF は探索先から消えたか、リポジトリにコミットされたようです。</p>
<div class="back-link"><a href="${MOUNT}/" class="back-btn"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> ローカルモードの一覧</a></div>
</div>`,
  });
}

export function localModePlugin() {
  const root = resolve(process.cwd());
  const viewerDir = resolve(root, VIEWER_CHECKOUT);

  let viewerSourcePromise = null;

  // ビューアの供給元を一度だけ決める: 隣の checkout のビルド済み dist/ が
  // あればそれ、無ければ本番のプロキシ。
  function resolveViewerSource() {
    if (!viewerSourcePromise) {
      viewerSourcePromise = (async () => {
        const distDir = resolve(viewerDir, VIEWER_DIST);
        try {
          const indexStat = await stat(resolve(distDir, "index.html"));
          if (indexStat.isFile()) {
            return { kind: "checkout", dir: distDir };
          }
        } catch {
          // dist が無い。checkout 自体はあるか見て、あればビルドを促す
        }
        try {
          const rootIndex = await readFile(resolve(viewerDir, "index.html"), "utf8");
          if (rootIndex.includes("src/main.ts")) {
            // Vite+ 移行後の未ビルドの checkout。ルートの index.html は
            // 開発用ソースで静的配信しても動かないので、ビルドを促して
            // プロキシに倒す。
            console.warn(
              `[local-mode] ${viewerDir} は未ビルドです。` +
                "`pnpm build` で dist/ を作ると手元のビューアが使われます。それまでは本番をプロキシします。"
            );
          } else {
            // Vite+ 移行前のレイアウト (ルートに app.js などのビルド成果物)。
            return { kind: "checkout", dir: viewerDir };
          }
        } catch {
          // checkout が無いのでプロキシに倒す
        }
        const site = await loadSiteConfig();
        const base = (site.embed?.base_url ?? "https://zonuexe.github.io/slide-pdf.js").replace(/\/$/, "");
        return { kind: "proxy", base };
      })();
    }
    return viewerSourcePromise;
  }

  async function serveViewer(req, res, subPath) {
    const source = await resolveViewerSource();
    const relativePath = subPath === "" || subPath.endsWith("/") ? `${subPath}index.html` : subPath;

    if (source.kind === "checkout") {
      const target = resolveWithin(source.dir, relativePath);
      if (!target) {
        res.statusCode = 403;
        res.end();
        return;
      }
      const fileStat = await stat(target);
      if (!fileStat.isFile()) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader("Content-Type", contentTypeFor(target));
      res.setHeader("Content-Length", fileStat.size);
      createReadStream(target).pipe(res);
      return;
    }

    const upstream = await fetch(`${source.base}/${relativePath}`);
    res.statusCode = upstream.status;
    const contentType = upstream.headers.get("content-type");
    if (contentType) {
      res.setHeader("Content-Type", contentType);
    }
    res.end(Buffer.from(await upstream.arrayBuffer()));
  }

  // 配信できるのは一覧に出ている PDF だけ。ID から実体を引くので、
  // リクエストのパスがファイルシステムに触れることがない。
  async function serveLocalPdf(res, id) {
    const decks = await listLocalPdfs(root, await loadLocalPaths(root));
    const deck = decks.find((entry) => entry.id === id);
    if (!deck) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const fileStat = await stat(deck.path);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Length", fileStat.size);
    createReadStream(deck.path).pipe(res);
  }

  function sendHtml(res, html, statusCode = 200) {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(html);
  }

  return {
    name: "local-mode-plugin",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const [rawPath] = (req.url || "").split("?");
        if (rawPath !== MOUNT && !rawPath.startsWith(`${MOUNT}/`)) {
          next();
          return;
        }

        const handler = async () => {
          if (rawPath === MOUNT) {
            res.statusCode = 302;
            res.setHeader("Location", `${MOUNT}/`);
            res.end();
            return;
          }

          if (rawPath.startsWith(VIEWER_PREFIX)) {
            await serveViewer(req, res, decodeURIComponent(rawPath.slice(VIEWER_PREFIX.length)));
            return;
          }

          if (rawPath.startsWith(PDF_PREFIX)) {
            await serveLocalPdf(res, rawPath.slice(PDF_PREFIX.length).replace(/\.pdf$/, ""));
            return;
          }

          // 設定はリクエストごとに読み直す。local.yaml を書き換えたら
          // dev サーバーを再起動せずに reload だけで反映される。
          const sources = await loadLocalPaths(root);
          const decks = await listLocalPdfs(root, sources);

          if (rawPath === `${MOUNT}/`) {
            sendHtml(res, renderIndexPage(decks, sources));
            return;
          }

          const id = rawPath.slice(MOUNT.length + 1).replace(/\/$/, "");
          const deck = decks.find((entry) => entry.id === id);
          if (!deck) {
            sendHtml(res, renderMissingPage(), 404);
            return;
          }
          const { pages, pageSize } = await inspectPdfCached(deck.path, await stat(deck.path));
          sendHtml(res, renderPlayerPage({ ...deck, pages, pageSize }));
        };

        handler().catch(next);
      });
    },
  };
}
