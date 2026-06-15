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

vm.runInNewContext(`${source}\nmodule.exports = { buildDouyinFavoritesTabActivationScript };`, context, { filename: pluginPath });

const script = context.module.exports.buildDouyinFavoritesTabActivationScript();
assert(script.includes("\\u6536\\u85cf"), "script should match 收藏 using unicode escapes");
assert(script.includes("\\u6536\\u85cf\\u5939"), "script should match 收藏夹 using unicode escapes");
assert(script.includes("\\u89c6\\u9891"), "script should match 视频 using unicode escapes");
assert(script.includes("\\u5168\\u90e8"), "script should match 全部 using unicode escapes");

console.log("douyin favorites script tests passed");
