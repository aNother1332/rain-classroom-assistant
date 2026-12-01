# 自行部署

1. 安装 Node.js 24+ 和微信开发者工具。导入此项目，将 `project.config.json` 中的 `touristappid` 换成自己的小程序 AppID。
2. 将 `.env.example` 复制为 `deploy/ecs/.env`，填写自己的 AppID、AppSecret 和随机生成的 32 字节十六进制会话密钥。使用 Docker Compose 启动后端。

   ```shell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   docker compose --env-file deploy/ecs/.env -f deploy/ecs/compose.yaml up -d --build
   ```

3. 用自己的 HTTPS 域名将 `/api/` 转发到后端 `127.0.0.1:8787`，并支持 WebSocket。可参考 [Nginx 路由示例](../deploy/ecs/nginx-public-api.conf)。替换 `miniprogram/config.js` 中的示例地址，在微信公众平台登记 HTTPS 请求域名和 WSS socket 域名。
   在 Nginx 的 `http` 块中添加 WebSocket 映射。

   ```nginx
   map $http_upgrade $rain_connection {
       default upgrade;
       '' close;
   }
   ```

4. 若启用课堂提醒，在微信公众平台选用适合的订阅模板，填写 `WX_CLASS_WATCH_TEMPLATE` 与 `WX_CLASS_WATCH_FIELDS`。预览时按实际版本设置 `WX_CLASS_WATCH_STATE`。若启用作业邮件，先在小程序设置并验证自己的发件方式，再启用 `BB_DISPATCH_ENABLED`。
5. 如需读取校内课表和 Blackboard，按配置示例填写教务、统一认证和 Blackboard 域名。Blackboard 日历可以单独使用。读取完整提交状态需自行配置兼容的学校 CLI，并查阅其许可。
6. 可用 `npm ci`、`npm test` 运行后端测试。Windows 上可设置 `WECHAT_DEVTOOLS_PATH` 后运行 `npm run check:wechat` 调用官方编译器。
