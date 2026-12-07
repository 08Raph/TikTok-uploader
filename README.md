# TikTok Scheduler (website → TikTok directly, runs in the cloud)
You open the website, connect TikTok once, add videos, pick the date/time of each one - and it uploads them by itself, even when the page and your PC are off.

## One-time setup (~15 min)
1. **TikTok developer app** (developers.tiktok.com): add *Login Kit* + *Content Posting API*, scope `video.publish`.
   Redirect URI: `https://tiktok-scheduler.YOUR-SUBDOMAIN.workers.dev/api/tiktok/callback`. Copy Client key + secret.
2. In this folder (needs Node.js; free Cloudflare account):
   ```
   npx wrangler login
   npx wrangler kv namespace create DATA        # paste the id into wrangler.toml
   npx wrangler r2 bucket create tiktok-videos
   npx wrangler secret put TIKTOK_CLIENT_KEY
   npx wrangler secret put TIKTOK_CLIENT_SECRET
   npx wrangler secret put APP_PASSWORD         # the password to open YOUR site
   npx wrangler deploy
   ```
3. Open the workers.dev link → log in → **Connect TikTok** → done. Add videos, set times.

## Notes
- Until TikTok approves ("audits") your app, API posts can only be **Private**. Then switch Privacy to Public.
- Posts go out within ~1 minute of the chosen time. Failed posts retry 3 times, then show the error.
- Free Cloudflare plan: each video upload must be under 100 MB. Videos are deleted from storage after they post.
- Videos sort by the highest number in the title; no number = end. Use ↑/↓ to reorder (the time slots stay in place).
