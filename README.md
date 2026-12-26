# 黄果短剧 · 猫爪（CatPawOpen / CatVodSpiderios）订阅

## 订阅地址

在猫爪客户端「添加订阅 / 导入」处填写以下 **md5 入口地址**（不要填 `.js` 本体）：

```
https://raw.githubusercontent.com/VdoGV/huangguo/main/index.js.md5
```

国内网络如出现 503 / 连接失败，改用加速入口（推荐第一条）：

```
https://ghproxy.net/https://raw.githubusercontent.com/VdoGV/huangguo/main/index.js.md5
https://gh-proxy.com/https://raw.githubusercontent.com/VdoGV/huangguo/main/index.js.md5
```

注意：代理可能缓存旧版本约 5 分钟；更新插件后若仍报启动失败，先删除旧订阅再重新导入。

客户端会按 URL Path 自动推导并拉取 `index.js` 与 `index.config.js`。

## 文件说明

| 文件 | 用途 |
|---|---|
| `index.js` | 猫爪 Node.js CommonJS 插件本体（黄果短剧猫源，导出 `start(config)` / `stop()`） |
| `index.js.md5` | `index.js` 的 32 位 MD5，猫爪订阅入口文件 |
| `index.config.js` | 可选站点配置，默认站点 `https://huangguoai.com` |
| `huangguo-cat.js` | 与 `index.js` 内容一致的原文件备份 |

## 插件配置

`index.config.js` 可按需修改 cookie 或超时：

```js
module.exports = {
  huangguo: { url: 'https://huangguoai.com', cookie: '', timeout: 15 }
};
```
