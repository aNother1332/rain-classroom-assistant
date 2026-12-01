# Self-hosting

1. Install Node.js 24+ and WeChat DevTools. Import the project and replace `touristappid` in `project.config.json` with your own Mini Program AppID.
2. Copy `.env.example` to `deploy/ecs/.env`. Set your own AppID, AppSecret, and a randomly generated 32-byte hexadecimal session key. Start the backend with Docker Compose.

   ```shell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   docker compose --env-file deploy/ecs/.env -f deploy/ecs/compose.yaml up -d --build
   ```

3. Reverse-proxy `/api/` on your HTTPS domain to `127.0.0.1:8787` with WebSocket support. See the [Nginx example](../deploy/ecs/nginx-public-api.conf). Replace the example API address in `miniprogram/config.js` and add your HTTPS request and WSS socket domains in the WeChat console.
   Add the WebSocket mapping in the Nginx `http` block.

   ```nginx
   map $http_upgrade $rain_connection {
       default upgrade;
       '' close;
   }
   ```

4. For class reminders, select your own subscription template and fill in `WX_CLASS_WATCH_TEMPLATE` and `WX_CLASS_WATCH_FIELDS`. Set `WX_CLASS_WATCH_STATE` for the installed Mini Program channel. For assignment email, configure and verify your sender in the Mini Program before enabling `BB_DISPATCH_ENABLED`.
5. To enable campus timetable or Blackboard, set your official timetable, authentication, and Blackboard domains in the example configuration. Calendar feed access works independently. For detailed Blackboard submission status, configure a compatible campus CLI and review its license.
6. Run `npm ci` and `npm test` on the backend. On Windows, set `WECHAT_DEVTOOLS_PATH` and run `npm run check:wechat` to invoke the official compiler.
