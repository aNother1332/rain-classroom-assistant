# 你科打卡助手

[English](README.en.md) · [下载 30 秒演示视频（含音乐）](media/demo.mp4) · [来源与许可](NOTICE.md) · [静态封面](media/cover.png)

![小程序 30 秒演示动图](media/demo.gif)

一个个人开发的微信小程序，用于查看雨课堂、设置课堂提醒以及查看和管理 Blackboard 作业提醒。演示中的账号、课堂和通知均为示例数据。

## 功能

- **雨课堂**。使用本人账号，查看进行中的课堂、进入有权限的课堂并读取已发布的题目。平台要求现场扫码时，按官方流程完成。
- **课堂提醒**。读取教务课表，按课节配置检测，使用微信一次性订阅通知发送开课提醒。
- **Blackboard**。查看作业和截止时间、绑定收件邮箱、设置邮件提醒，支持自备 SMTP。
- **微助教**。实验性入口，真实课堂签到的可行性仍待验证。

## 自行部署

1. 安装 Node.js 24+ 和微信开发者工具。导入此项目，将 `project.config.json` 中的 `touristappid` 换成自己的小程序 AppID。
2. 将 `.env.example` 复制为 `deploy/ecs/.env`，填写自己的 AppID、AppSecret 和随机生成的 32 字节十六进制会话密钥。使用 Docker Compose 启动后端。

   ```shell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   docker compose --env-file deploy/ecs/.env -f deploy/ecs/compose.yaml up -d --build
   ```

3. 用自己的 HTTPS 域名将 `/api/` 转发到后端 `127.0.0.1:8787`，并支持 WebSocket。可参考 [Nginx 路由示例](deploy/ecs/nginx-public-api.conf)。替换 `miniprogram/config.js` 中的示例地址，在微信公众平台登记 HTTPS 请求域名和 WSS socket 域名。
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

## 免责声明

本项目由个人独立开发，与任何学校、雨课堂、Blackboard、微助教和微信均无官方隶属、合作或背书关系。仅在你有权使用的账户和课程中使用，并遵守学校规定、教师的课堂要求和各平台条款。请以官方系统的签到、考勤和作业状态为准。本项目按现状提供，平台更新、网络故障或订阅额度都可能造成漏提醒、状态延迟或功能不可用。请按官方要求完成现场验证，并在官方系统核对关键记录。
