# 黄果短剧 · 猫爪（CatPawOpen / CatVodSpiderios）订阅

## 订阅地址（推荐，v2 路径可绕过旧缓存）

在猫爪客户端「添加订阅 / 导入」处填写以下 **md5 入口地址**（不要填 `.js` 本体）：

```
https://ghproxy.net/https://raw.githubusercontent.com/VdoGV/huangguo/main/v2/index.js.md5
```

其他可用入口（任选其一）：

```
https://gh-proxy.com/https://raw.githubusercontent.com/VdoGV/huangguo/main/v2/index.js.md5
https://raw.githubusercontent.com/VdoGV/huangguo/main/v2/index.js.md5
```

旧版根目录 `index.js.md5` 也已同步为同一版本；若客户端仍显示旧分类（没有「线路诊断」），说明缓存未刷新，请改用上面的 `v2/` 入口并重启客户端。

客户端会按 URL Path 自动推导并拉取同目录下的 `index.js` 与 `index.config.js`。

## 线路说明

主站 `huangguoai.com` 已失效。插件默认使用官方发布页 `https://huang-guo.pages.dev/publish.js` 公布的高速镜像（CloudFront），并行探测并自动择优切换；无需手动填写站点地址。

## 线路诊断

分类列表最后有一项「线路诊断」，点开可看到当前使用的线路地址及连通状态，用于排查手机网络是否能访问黄果镜像。

## 文件说明

| 文件 | 用途 |
|---|---|
| `v2/index.js` / `index.js` | 猫爪 Node.js CommonJS 插件本体（导出 `start(config)` / `stop()`） |
| `v2/index.js.md5` / `index.js.md5` | `index.js` 的 32 位 MD5，猫爪订阅入口文件 |
| `v2/index.config.js` / `index.config.js` | 可选配置，默认自动择优线路 |
| `huangguo-cat.js` | 最初上传的原文件备份 |

## 插件配置

`index.config.js` 可按需设置 cookie 或超时（不要填 `url`，留空才会启用自动线路发现）：

```js
module.exports = { huangguo: { cookie: '', timeout: 15 } };
```
