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

vm.runInNewContext(`${source}\nmodule.exports = { buildLocalWhisperArgs };`, context, { filename: pluginPath });

const { buildLocalWhisperArgs } = context.module.exports;

const autoArgs = buildLocalWhisperArgs("audio.mp3", "medium", "auto", "out");
assert(!autoArgs.includes("--language"), "auto language should omit --language so Whisper auto-detects");
assert(!autoArgs.includes("auto"), "auto language should not be passed as a Whisper language value");

const zhArgs = buildLocalWhisperArgs("audio.mp3", "medium", "Chinese", "out");
assert.deepStrictEqual(
  Array.from(zhArgs.slice(0, 5)),
  ["audio.mp3", "--model", "medium", "--language", "Chinese"],
  "explicit languages should still be passed through"
);

console.log("whisper args tests passed");
