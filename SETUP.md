# Setting up the Canvas connector

About 25 minutes. You'll end with a Canvas connector in Claude that can only read.

## 1. Check your Canvas address

Open Canvas in your browser and look at the address bar, for example `https://YOUR-SCHOOL.instructure.com`. Open `wrangler.jsonc` and set `CANVAS_BASE_URL` to what you see, keeping only the `https://…` part up to the domain (nothing after it). Some schools use their own domain, like `https://canvas.example.edu`; that works too.

## 2. Make a Canvas token

1. In Canvas, click **Account**, then **Settings**.
2. Scroll to **Approved Integrations**.
3. Click **+ New Access Token**. Purpose: `Claude read-only`. Give it an expiry date, for example the last day of the semester.
4. Click **Generate Token** and keep that tab open. You'll paste the token once, in step 4 below, and nowhere else.

A Canvas token can do anything your account can, so it only ever goes into Cloudflare as a secret. The connector itself only sends GET (read) requests.

## 3. Deploy the Worker

In a terminal, with Node.js 22 or newer installed:

```bash
cd path/to/canvas-connector
npm install
npx wrangler login
npx wrangler deploy
```

- `wrangler login` opens your browser: sign in to the Cloudflare account you want to use.
- The first deploy asks you to pick a `workers.dev` subdomain if your account has none yet. Any name works.
- It also creates the KV storage the sign-in needs, on its own.
- At the end it prints the address, like `https://canvas-mcp.<your-subdomain>.workers.dev`. Keep it.

## 4. Add your Canvas token

```bash
npx wrangler secret put CANVAS_TOKEN
```

Paste the token from step 2 when it asks.

## 5. Set up Cloudflare Access (the only way to connect)

The connector has no password of its own. When Claude connects, you sign in through Cloudflare Access, and the Worker checks with Access that it's really you. These steps are all in the Cloudflare dashboard and are free for one person.

**a. Turn on Zero Trust and pick a team name**

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/), open **Zero Trust**.
2. If it's your first time, pick a **team name** (this becomes `<team>.cloudflareaccess.com`) and choose the **Free** plan. Cloudflare may ask for a payment method even on the free plan; it isn't charged.

**b. Choose how you sign in**

Go to **Zero Trust → Integrations → Identity providers** (older dashboards: **Settings → Authentication**).

- **One-time PIN** is the simplest: Access emails a code to your address each time you sign in. It's usually on already.
- Or add **Google** if you'd rather sign in with a Google account.

**c. Create the Access app for the connector**

1. Go to **Zero Trust → Access controls → Applications** and select **Create new application**, then **SaaS application**.
2. In **Application**, type `Canvas MCP` and select the textbox that appears under it.
3. Select **OIDC**, then **Add application**.
4. **Scopes**: keep `openid` and `email`. You can turn off `profile` and `groups`.
5. **Redirect URLs**: your Worker address from step 3 with `/callback` on the end, like `https://canvas-mcp.<your-subdomain>.workers.dev/callback`.
6. Turn on **Proof Key for Code Exchange (PKCE)**. The connector always uses it, and also sends the client secret.
7. Leave **OIDC flows** at the default (no additional flows).
8. Copy three values and keep the tab open: **Issuer**, **Client ID** and **Client secret**.
9. **Policies**: add a policy with **Action: Allow** and an **Include** rule of **Emails** with your own email address. Nobody else needs to be on it.
10. **Login methods**: pick the identity provider from step b (One-time PIN or Google).
11. Save the application.

**d. Give the Worker the Access values**

```bash
npx wrangler secret put ACCESS_ISSUER
npx wrangler secret put ACCESS_CLIENT_ID
npx wrangler secret put ACCESS_CLIENT_SECRET
npx wrangler secret put ALLOWED_EMAILS
```

- **ACCESS_ISSUER**: the Issuer, like `https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<client id>`, with nothing after it.
- **ACCESS_CLIENT_ID** and **ACCESS_CLIENT_SECRET**: the Client ID and Client secret.
- **ALLOWED_EMAILS**: your email address, the same one as in the Access policy. More than one goes comma-separated.

All four are secrets rather than plain settings, so your team name and email never end up in this folder. The Worker refuses every sign-in until all four are set and look right, and shows a "Sign-in is not set up yet" page instead.

**Two locks, on purpose.** Access only lets in the emails on its policy, and the Worker separately checks the signed-in email against `ALLOWED_EMAILS`, on every sign-in and on every tool call. Removing an email from either one cuts it off.

## 6. Add it to Claude

1. In Claude: **Settings → Connectors → Add custom connector**.
2. Name: `Canvas`. URL: your address from step 3 with `/mcp` on the end, like `https://canvas-mcp.<your-subdomain>.workers.dev/mcp`.
3. Click **Connect**. A page from your Worker asks whether to allow Claude. Click **Continue**, sign in with Cloudflare Access (enter the emailed PIN, or pick Google), and you're sent back to Claude.

Then try: "What's due on Canvas this week?"

## Updating

From the updated folder, run `npm install`, then `npx wrangler deploy`. Your secrets stay as they are. If new tools don't show up in Claude, disconnect and reconnect the connector once.

## Workers AI (PDF and Excel files)

The `ai` binding in `wrangler.jsonc` uses Cloudflare Workers AI only to turn PDF and Excel course files into text. Converting documents is free, and the code turns off image descriptions, which are the part that can cost money. To go without it, delete the `"ai"` line before deploying: everything else still works, and PDF and Excel files then come back with their details only. `npm run dev` needs `npx wrangler login` while the binding is there, because it always runs on Cloudflare.

## Turning it off

- Quickest: delete the token in Canvas (**Account → Settings → Approved Integrations**). The connector stops working at once.
- Or remove the Worker: `npx wrangler delete`.
- Or cut off sign-in only: remove your email from the Access policy, or from `ALLOWED_EMAILS` with `npx wrangler secret put ALLOWED_EMAILS`.

## For checking it yourself

```bash
npm test           # unit tests
npm run test:e2e   # runs the Worker locally against a fake Canvas and a fake Cloudflare Access, through the full sign-in and tool calls
npm run typecheck
```
