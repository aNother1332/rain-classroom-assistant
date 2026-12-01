# Classroom platform protocol adaptations

- huanglune/wzj-signin, MIT, copyright (c) 2026 huangliang. Source commit 1ec9711184d27f03ceb073bbb8ac6d26a92d434c: https://github.com/huanglune/wzj-signin/blob/1ec9711184d27f03ceb073bbb8ac6d26a92d434c/wzj_signin/http_client.py . Ported openId header, active-sign query, form-encoded sign payload and already-signed business status handling into the existing JavaScript backend. Original license in teachermate-MIT.txt.

The modules use the application's authenticated user scopes, encrypted persistence, strict provider host allowlists, bounded cookie jar, and explicit business response validation. They do not import upstream global accounts, loop daemons, arbitrary coordinates, automatic retries of uncertain submissions or desktop WeChat automation. Protocol references are not a statement of current account-level compatibility; live user login and real classroom verification remain necessary.

Runtime libraries cheerio and tough-cookie are MIT/BSD-3-Clause respectively; their licenses are installed with npm dependencies.

- Dynamic Teachermate QR link support independently implements the official Bayeux/Faye channel workflow, cross-checked against ManiaciaChao/yatm src/QRSign.ts and src/cdp.ts (commit e5d7b2985a0f89b622e9e23804fc8bc7a5e20477) and huanglune/wzj-signin qrsign.py. No application code from yatm is copied. The maintained Faye client (faye@1.4.1, MIT) handles connection/subscription transport; its license is installed with the runtime npm package. This flow is separate from the withdrawn PC teacher QR login experiment.
