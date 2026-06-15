const assert = require("assert");

function isXiaohongshuVideoMeta(meta, item) {
  return !!(
    meta?.hasBrowserVideo ||
    (Array.isArray(meta?.browserVideoUrls) && meta.browserVideoUrls.length) ||
    (Array.isArray(meta?.formats) && meta.formats.length > 0) ||
    (item?.duration && item.duration > 0)
  );
}

function hasXiaohongshuPostContent(meta) {
  return !!(
    (meta?.description && meta.description.trim()) ||
    (Array.isArray(meta?.thumbnails) && meta.thumbnails.length) ||
    meta?.thumbnail
  );
}

function shouldSaveFallbackNote(meta, item) {
  return !isXiaohongshuVideoMeta(meta, item) || hasXiaohongshuPostContent(meta);
}

function isGenericXiaohongshuTitle(title) {
  return !title || /^XiaoHongShu video #/i.test(title) || /^小红书笔记\s+[a-zA-Z0-9]{8,}/.test(title);
}

function mergeQueueFallbackMeta(meta, item) {
  if (!item.title) return meta;
  if (!isGenericXiaohongshuTitle(meta.title) && hasXiaohongshuPostContent(meta)) return meta;
  return {
    ...meta,
    title: isGenericXiaohongshuTitle(meta.title) ? item.title : (meta.title || item.title),
    thumbnail: meta.thumbnail || item.thumbnail || "",
    description: meta.description || item.description || "",
    thumbnails: (meta.thumbnails && meta.thumbnails.length) ? meta.thumbnails :
      (item.thumbnail ? [{ url: item.thumbnail }] : [])
  };
}

function shouldBlockFallbackNote(meta, item) {
  return isXiaohongshuVideoMeta(meta, item) && !hasXiaohongshuPostContent(meta);
}

assert.strictEqual(
  isXiaohongshuVideoMeta(
    { title: "一张图讲清楚 coffee chat", thumbnail: "https://sns-webpic-qc.xhscdn.com/a.webp" },
    { type: "xiaohongshu", xhsContentType: "video", duration: 0 }
  ),
  false,
  "weak collection-card video marker must not force video handling"
);

assert.strictEqual(
  shouldSaveFallbackNote(
    { title: "一张图讲清楚 coffee chat", thumbnail: "https://sns-webpic-qc.xhscdn.com/a.webp" },
    { type: "xiaohongshu", xhsContentType: "video", duration: 0 }
  ),
  true,
  "image/text post with a weak video marker should still be saved as a fallback note"
);

assert.strictEqual(
  isXiaohongshuVideoMeta(
    { title: "真实视频", hasBrowserVideo: true, browserVideoUrls: ["https://sns-video.xhscdn.com/a.mp4"] },
    { type: "xiaohongshu", duration: 0 }
  ),
  true,
  "browser-captured video evidence should force video handling"
);

assert.strictEqual(
  isXiaohongshuVideoMeta(
    { title: "真实视频", formats: [{ url: "https://example.com/a.mp4" }] },
    { type: "xiaohongshu", duration: 0 }
  ),
  true,
  "yt-dlp formats should force video handling"
);

assert.strictEqual(
  shouldSaveFallbackNote(
    mergeQueueFallbackMeta(
      { title: "XiaoHongShu video #6a2581f6000000001702dbdf", _type: "video", formats: [] },
      {
        type: "xiaohongshu",
        title: "一张图讲清楚 coffee chat",
        thumbnail: "https://sns-webpic-qc.xhscdn.com/a.webp",
        duration: 0
      }
    ),
    {
      type: "xiaohongshu",
      title: "一张图讲清楚 coffee chat",
      thumbnail: "https://sns-webpic-qc.xhscdn.com/a.webp",
      duration: 0
    }
  ),
  true,
  "yt-dlp generic video metadata without formats should not block fallback note saving"
);

assert.strictEqual(
  isXiaohongshuVideoMeta(
    { title: "XiaoHongShu video #6a2581f6000000001702dbdf", _type: "video", formats: [] },
    { type: "xiaohongshu", duration: 0 }
  ),
  false,
  "yt-dlp _type=video without formats is generic metadata, not usable video evidence"
);

assert.strictEqual(
  shouldBlockFallbackNote(
    { title: "real video", hasBrowserVideo: true, browserVideoUrls: ["https://sns-video.xhscdn.com/a.mp4"] },
    { type: "xiaohongshu", duration: 0 }
  ),
  true,
  "real video evidence without post content should not be saved as an image/text note"
);

assert.strictEqual(
  shouldBlockFallbackNote(
    {
      title: "video note with cover",
      hasBrowserVideo: true,
      browserVideoUrls: ["https://sns-video.xhscdn.com/a.mp4"],
      thumbnail: "https://sns-webpic-qc.xhscdn.com/a.webp"
    },
    { type: "xiaohongshu", duration: 0 }
  ),
  false,
  "video posts with captured text/image metadata can still save a fallback note if media download fails"
);

assert.strictEqual(
  isXiaohongshuVideoMeta(
    { title: "有时长视频" },
    { type: "xiaohongshu", duration: 12 }
  ),
  true,
  "non-zero duration should force video handling"
);

console.log("xhs classification tests passed");
