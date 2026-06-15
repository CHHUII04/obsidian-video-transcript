# Video Transcript for Obsidian

Video Transcript is a desktop-only Obsidian plugin that turns videos, playlists, favorites, podcasts, and supported media URLs into transcript notes in your vault.

It works with YouTube, Bilibili, Douyin, XiaoHongShu, podcast RSS feeds, and direct media URLs supported by `yt-dlp`.

## Can Users Download and Use It Directly?

Partly.

The plugin itself can be distributed as a normal Obsidian community-style plugin release with:

- `main.js`
- `manifest.json`

After those files are copied into `.obsidian/plugins/video-transcript/`, Obsidian can load the plugin directly.

However, transcription is not completely self-contained. Users still need to configure local or cloud dependencies because the plugin depends on external tools and user-owned credentials:

- `yt-dlp` for fetching metadata, subtitles, and audio.
- `ffmpeg` for audio extraction and chunking.
- Groq API key or local Whisper for speech-to-text when subtitles are unavailable.
- Cookies or browser login sessions for sites that require authentication, such as Douyin, XiaoHongShu, and some Bilibili content.

This is intentional. API keys, cookies, browser sessions, downloaded media, and transcript output are private local data and must not be bundled in an open-source release.

## What Is Included

Included in the open-source project:

- Plugin source code in `src/main.js`.
- Release manifest in `manifest.json`.
- Build and test scripts.
- Documentation.
- Tests for queue behavior, Whisper arguments, Groq chunking, Douyin helper scripts, and XiaoHongShu classification.

Not included:

- `.obsidian/plugins/video-transcript/data.json`
- Cookie files
- Groq API keys
- Local Whisper installation
- Downloaded videos or audio
- Generated transcript notes
- Your queue, completed items, source list, or vault-specific output paths

## Quick Install From a Release

1. Download the release files:
   - `main.js`
   - `manifest.json`
2. In your Obsidian vault, create this folder:

```text
.obsidian/plugins/video-transcript/
```

3. Put both files inside that folder.
4. Restart Obsidian.
5. Go to `Settings -> Community plugins`.
6. Disable Safe Mode if needed.
7. Enable `Video Transcript`.

## Required First-Time Setup

Open Obsidian settings, then open `Video Transcript`.

### 1. Configure `yt-dlp`

`yt-dlp` is required for most features.

Windows:

```powershell
winget install yt-dlp
```

macOS:

```bash
brew install yt-dlp
```

Linux:

```bash
python3 -m pip install -U yt-dlp
```

Then test it in a terminal:

```bash
yt-dlp --version
```

In the plugin settings:

- `yt-dlp 路径`: use `yt-dlp` if it is available on PATH.
- If not on PATH, enter the full executable path.

### 2. Configure `ffmpeg`

`ffmpeg` is required when the plugin needs to download audio and run Whisper.

Windows:

```powershell
winget install Gyan.FFmpeg
```

macOS:

```bash
brew install ffmpeg
```

Linux:

```bash
sudo apt install ffmpeg
```

Test:

```bash
ffmpeg -version
```

### 3. Choose a Transcription Mode

In plugin settings, set `AI 转录方式`.

Recommended beginner setup:

- `auto`: use Groq for small files and local Whisper for larger files.

Cloud-only setup:

- `groq`: use Groq Whisper only.
- Requires a Groq API key.
- Easier to configure, but large audio can exceed API limits.

Local-only setup:

- `local-whisper`: use local Whisper only.
- Requires Python Whisper and `ffmpeg`.
- More private, but slower and heavier.

### 4. Configure Groq Whisper

If using `auto` or `groq`:

1. Create a Groq API key at `https://console.groq.com/keys`.
2. Paste it into `Groq API Key`.

Do not commit or share this key.

### 5. Configure Local Whisper

If using `auto` or `local-whisper`, install Whisper.

```bash
pip install -U openai-whisper
```

Test:

```bash
whisper --help
```

In plugin settings:

- `Whisper 命令路径`: use `whisper` if it is on PATH.
- On Windows, you can also use a full path such as:

```text
C:\Users\you\AppData\Roaming\Python\Python312\Scripts\whisper.exe
```

or an Anaconda path such as:

```text
D:\anaconda\Scripts\whisper.exe
```

Suggested settings:

- `Whisper 模型`: `medium` for better quality, `tiny` or `base` for speed.
- `Whisper 语言`: `auto` for automatic detection, or `Chinese` for Chinese-heavy content.

### 6. Configure Save Folders

In plugin settings:

- `笔记保存文件夹`: where transcript notes are saved.
- Example:

```text
Transcripts
```

or:

```text
05 RESOURCES/Transcripts
```

- `小红书图片附件文件夹`: where XiaoHongShu image attachments are saved.
- Leave empty to save images under the note folder's `_assets` subfolder.

All paths are relative to the Obsidian vault root.

## Cookies and Login Setup

Some platforms require login cookies. Without cookies, public YouTube videos may work, but Douyin, XiaoHongShu, private Bilibili favorites, and some age/login-restricted content may fail.

The plugin supports two cookie modes.

### Option A: Browser Cookies

In settings:

- `Cookie 来源（浏览器）`: choose `Chrome`, `Edge`, or `Firefox`.

This is convenient, but browser cookie databases can be locked while the browser is running. If you see cookie lock errors, use cookies.txt instead.

### Option B: cookies.txt File or Directory

Recommended for reliability.

1. Install a browser extension such as `Get cookies.txt LOCALLY`.
2. Log in to the target site in your browser.
3. Export cookies for that site.
4. Save the cookie file locally.
5. In plugin settings, set `cookies.txt 路径`.

You can provide either:

- A single cookie file.
- A folder containing multiple cookie files.

Folder mode is useful. The plugin tries to match files by domain name.

Example folder:

```text
D:\cookies\
```

Example files:

```text
D:\cookies\youtube.com_cookies.txt
D:\cookies\bilibili.com_cookies.txt
D:\cookies\douyin.com_cookies.txt
D:\cookies\xiaohongshu.com_cookies.txt
```

Do not publish cookie files.

## How to Use

### Open the Dashboard

Run the Obsidian command:

```text
Video Transcript: 打开视频转录 Dashboard
```

The dashboard lets you:

- Add sources.
- Scan a selected source.
- Review queued items.
- Select or deselect queue items.
- Start transcription for selected items.

### Quick Transcribe One Link

Run:

```text
Video Transcript: 快速转录（输入链接）
```

Paste a supported URL or ID.

### Transcribe Selected Queue Items

Run:

```text
Video Transcript: 转录队列中已选条目
```

Only selected queue items are processed.

### Login Windows

For platforms where browser login helps, use:

```text
Video Transcript: 小红书：打开登录窗口
Video Transcript: 抖音：打开登录窗口
```

These login sessions are local to Obsidian/Electron.

## Source Setup Examples

### YouTube

Use a normal video URL or playlist URL.

Cookies are optional for most public videos, but may be required for private, age-restricted, or region-restricted content.

### Bilibili

Use a BV URL, favorite list URL, or `media_id`.

Cookies are recommended for favorites and login-only content.

### Douyin

Best supported:

```text
https://www.douyin.com/video/{id}
```

Also supported in many cases:

```text
https://www.douyin.com/note/{id}
https://www.douyin.com/discover?...modal_id={id}
```

Short links such as `v.douyin.com/...` may need to be opened in a browser first, then copied again as the final `douyin.com/video/{id}` URL.

Cookies are usually required.

### XiaoHongShu

Best supported:

```text
https://www.xiaohongshu.com/explore/{id}
```

For best results, copy a single note URL from a logged-in browser session.

Board, collection, and profile pages can be unstable because XiaoHongShu is heavily client-rendered and often requires fresh login state.

Cookies are usually required.

### Podcast

Use an RSS feed URL or a direct media URL supported by `yt-dlp`.

## Troubleshooting

### `yt-dlp` Not Found

Install `yt-dlp`, then restart Obsidian.

If it is installed but still not found, set the full path in `yt-dlp 路径`.

### `ffmpeg` Not Found

Install `ffmpeg`, then restart Obsidian.

Local Whisper and Groq chunking can fail without `ffmpeg`.

### Cookie Errors

If you see messages about fresh cookies, login, locked browser cookies, or keyring access:

1. Log in to the site in your browser.
2. Export a fresh cookies.txt file.
3. Put it in your cookie folder.
4. Confirm the filename contains the domain, such as `douyin.com` or `xiaohongshu.com`.
5. Retry in Obsidian.

### Groq Fails on Large Audio

Groq has file size limits. Use `auto` mode with local Whisper configured, or use `local-whisper`.

### XiaoHongShu Has No Audio

The note may be image/text-only, or the copied URL may have an expired login token. Reopen the note in a logged-in browser and copy a fresh single-note URL.

### Browser Cookie Mode Fails

Close the browser and retry, or switch to cookies.txt mode.

## Development

Install dependencies and run checks:

```bash
npm install
npm test
npm run build
```

Prepare release files:

```bash
npm run prepare-release
```

Release files are generated in `dist/`:

- `dist/main.js`
- `dist/manifest.json`
- `dist/README.md`
- `dist/LICENSE`

The source entry is `src/main.js`. Root-level `main.js` is generated and is ignored by git.

## Release Checklist

1. Update `manifest.json` and `package.json` versions together.
2. Run `npm test`.
3. Run `npm run prepare-release`.
4. Upload `dist/main.js` and `dist/manifest.json` to the release.
5. Include `README.md` and `LICENSE` in the release notes or release archive.

## Privacy

Never publish:

- `data.json`
- Cookie files
- API keys
- Private media links
- Generated transcript notes
- Downloaded media
- Your queue or completed-item history

The plugin stores local settings and queue state in Obsidian's plugin data file. That file is user-specific and should stay local.

## License

MIT
