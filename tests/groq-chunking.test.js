const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const pluginPath = path.resolve(__dirname, "..", "src", "main.js");
const source = fs.readFileSync(pluginPath, "utf8");
const context = {
  require(name) {
    if (name === "obsidian") {
      return {
        Plugin: class {},
        Notice: class {},
        PluginSettingTab: class {},
        Setting: class {},
        ItemView: class {},
        Modal: class {},
        Menu: class {},
        requestUrl: async () => ({ text: "" })
      };
    }
    return require(name);
  },
  module: { exports: {} },
  exports: {},
  console,
  setTimeout,
  clearTimeout,
  Buffer,
  URL,
  URLSearchParams
};

vm.runInNewContext(`${source}\nmodule.exports = { buildGroqChunkFfmpegArgs };`, context, { filename: pluginPath });

const args = context.module.exports.buildGroqChunkFfmpegArgs("input.m4a", "chunk_%03d.mp3", 600);
assert.deepStrictEqual(Array.from(args.slice(0, 4)), ["-y", "-i", "input.m4a", "-vn"]);
assert(args.includes("-segment_time"), "chunking should use ffmpeg segment_time");
assert.strictEqual(args[args.indexOf("-segment_time") + 1], "600");
assert(args.includes("-b:a"), "chunking should set a bounded audio bitrate");
assert.strictEqual(args[args.indexOf("-b:a") + 1], "96k");
assert.strictEqual(args[args.length - 1], "chunk_%03d.mp3");

console.log("groq chunking tests passed");
