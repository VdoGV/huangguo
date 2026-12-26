# 黄果短剧 · 猫爪（CatPawOpen / CatVodSpiderios）订阅

## 订阅地址

在猫爪客户端「添加订阅 / 导入」处填写以下 **md5 入口地址**（不要填 `.js` 本体）：

```
https://raw.githubusercontent.com/VdoGV/huangguo/main/index.js.md5
```

国内网络如出现 503 / 连接失败，改用加速入口（任选其一）：

```
https://ghproxy.net/https://raw.githubusercontent.com/VdoGV/huangguo/main/index.js.md5
https://gh-proxy.com/https://raw.githubusercontent.com/VdoGV/huangguo/main/index.js.md5
```

注意：代理可能缓存旧版本约 5 分钟；更新插件后若仍报启动失败，先删除旧订阅再重新导入。

客户端会按 URL Path 自动推导并拉取 `index.js` 与 `index.config.js`。

## 线路说明

主站 `huangguoai.com` 已失效，插件默认使用官方发布页 `https://huang-guo.pages.dev/publish.js` 公布的高速镜像（CloudFront），并自动探测切换可用线路；无需手动填写站点地址。

## 文件说明

| 文件 | 用途 |
|---|---|
| `index.js` | 猫爪 Node.js CommonJS 插件本体（黄果短剧猫源，导出 `start(config)` / `stop()`） |
| `index.js.md5` | `index.js` 的 32 位 MD5，猫爪订阅入口文件 |
| `index.config.js` | 可选配置，默认自动择优线路 |
| `huangguo-cat.js` | 最初上传的原文件备份 |

## 插件配置

`index.config.js` 可按需设置 cookie 或超时（不要填 `url`，留空才会启用自动线路发现）：

```js
module.exports = { huangguo: { cookie: '', timeout: 15 } };
```
