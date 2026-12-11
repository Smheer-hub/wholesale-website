# Putting the website live on www.yourbrand.com

This guide is written in plain language. If you have a web developer, you can hand this file to them, and they will know exactly what to do.

---

## The big picture (in simple words)

Think of the website as a **small shop that needs three things**:

1. **A building.** This is a server: a computer on the internet that runs the site 24/7.
2. **An address board.** This is your domain, `yourbrand.com`, pointed at that server.
3. **A postman.** This is the email service that sends the sign-in codes and the approval and rejection emails.

Because this site has **real security** (the server checks every visitor before showing the catalog), it needs a server that can run a program. A "static-only" host such as basic shared hosting or GitHub Pages **cannot** run it.

---

## Step 1 — Choose where to host (pick ONE)

| Option | Monthly cost (approx.) | Difficulty | Best for |
|---|---|---|---|
| **A. Render.com or Railway.app** | US$7–10 + about $1 for a disk | ⭐ Easiest | You don't want to manage a server |
| **B. A small VPS** (Hostinger VPS, DigitalOcean, Hetzner, AWS Lightsail) with 1 GB RAM | US$5–8 | ⭐⭐ Medium | You or a developer are comfortable with a few commands |

**Important for both:** the folder `data/` holds your database, the customers' documents and the catalog photos. It must be on **persistent storage**, meaning a disk that survives restarts. On Render, that's a "Disk". On Railway, it's a "Volume". On a VPS, it's automatic.

### Option A — Render (no server management)
1. Put this project in a private GitHub repository, or ask your developer to.
2. On render.com, choose **New → Web Service** and connect the repository.
3. Build command: `npm install`. Start command: `npm start`.
4. Add a **Disk**: mount path `/opt/render/project/src/data`, 2 GB.
5. Under **Environment**, add every line from `.env.example` with your real values (see Step 3).
6. Deploy. Render gives you a temporary web address you can test first.
7. In Render's **Custom Domains**, add `www.yourbrand.com` and `yourbrand.com`. Render will show you the DNS records to add (Step 2). HTTPS is set up for you automatically.

### Option B — VPS (Ubuntu)
```bash
# 1. Install Node.js 22, nginx and PM2
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs nginx certbot python3-certbot-nginx
sudo npm i -g pm2

# 2. Upload the project to /var/www/wholesale-site (via git or SFTP), then:
cd /var/www/wholesale-site
npm ci --omit=dev
cp .env.example .env && nano .env        # fill in values (Step 3)

# 3. Start it and keep it running forever
pm2 start deploy/ecosystem.config.js && pm2 save && pm2 startup

# 4. Connect the domain + free HTTPS certificate
sudo cp deploy/nginx.conf /etc/nginx/sites-available/yourbrand.com
sudo ln -s /etc/nginx/sites-available/yourbrand.com /etc/nginx/sites-enabled/
sudo certbot --nginx -d yourbrand.com -d www.yourbrand.com
sudo systemctl reload nginx
```

---

## Step 2 — Point your domain to the server

Log in to wherever you bought `yourbrand.com` (for example GoDaddy, Hostinger or BigRock) and open **DNS settings**:

| Type | Name | Value |
|---|---|---|
| A | `@` | your server's IP address (VPS), or the value Render gives you |
| CNAME | `www` | `yourbrand.com`, or the value Render gives you |

DNS changes can take anywhere from a few minutes to a few hours to work everywhere.

---

## Step 3 — Fill in the settings (`.env`)

| Setting | What to put | Why |
|---|---|---|
| `BASE_URL` | `https://www.yourbrand.com` | Used in email links |
| `SESSION_SECRET` | A long random text. Generate one with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` | Keeps login cookies tamper-proof |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Your admin login (password of 10+ characters, **no `#` symbol**) | Creates the first admin account on the first start |
| `SMTP_…` | See Step 4 | So emails actually go out |
| `ADMIN_NOTIFY_EMAILS` | `hello@yourbrand.com,sales@yourbrand.com` | Who gets "new application" alerts |
| `INSTAGRAM_URL` / `FACEBOOK_URL` | Your real social pages | Footer links |

Never share the `.env` file or upload it anywhere public. It holds your passwords.

---

## Step 4 — Make emails work (Gmail, free)

Sign-in codes depend on this, so **don't skip it**.

1. Sign in to **hello@yourbrand.com** and turn on **2-Step Verification** (Google Account → Security).
2. Go to **Google Account → Security → App passwords**. Create one called "Website". Google shows you a 16-letter password.
3. In `.env`:
   ```
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=465
   SMTP_SECURE=true
   SMTP_USER=hello@yourbrand.com
   SMTP_PASS=the16letterpassword
   ```
4. Restart the site. In the admin panel, **Team & security → Recent emails sent** should show "sent".

> **When you grow:** Gmail allows about 500 emails a day. That is plenty for now. If you later send more, or want emails to come from `info@yourbrand.com`, use a service like **Brevo, Zoho Mail or Amazon SES**. You only need to change the SMTP settings; no code changes are needed.

---

## Step 5 — First login and checks

1. Open `https://www.yourbrand.com/admin` and sign in with your admin email and password.
2. Go to **Team & security** and add the second admin (for example sales@yourbrand.com) with their own password.
3. Remove `ADMIN_PASSWORD` from `.env`. It has done its job.
4. **Test the full journey yourself:**
   - In a private/incognito window, open `/catalog`. You should see "Wholesale Buyers Only".
   - Submit a test application with a photo. Check that you got both emails.
   - Approve it in the admin panel. The test email should receive the approval email.
   - Sign in with that email, enter the code, and the catalog opens.
   - In the admin panel, revoke that customer. Refresh the catalog, and it should be blocked right away.

---

## Step 6 — Backups (very important)

Everything valuable (customers, applications, documents, catalog edits) lives in the `data/` folder.

- **VPS:** run `npm run backup` every night by adding this line with `crontab -e`:
  `0 2 * * * cd /var/www/wholesale-site && npm run backup`
  Once a week, also copy `data/` to Google Drive or another computer.
- **Render or Railway:** turn on the platform's disk snapshots. Also download `data/` now and then.

---

## Day-to-day use (for the admin)

| Task | Where |
|---|---|
| New application alert arrives | Email → click **Review application**, or open **Admin → Applications** |
| Check documents | Open the application. Images and PDFs show right in the page; click **View large** to see them bigger |
| Approve | Click **Approve & whitelist email**. The customer gets their email automatically |
| Reject | Type a reason (optional), tick "include in email" if you want them to see it, then click **Reject** |
| Stop someone's access | **Approved customers** → open them → **Temporarily disable** or **Revoke** |
| A buyer you already know | **Approved customers → Add a customer manually** |
| Change a price or photo | **Catalog** → pick the collection → click the design |
| Add a new design | **Catalog → + New product** |
| Order enquiries | **Order enquiries**. Mark each one as Contacted or Closed |

---

## Things to check before launch

1. **Brand details.** Replace the placeholder name, email, phone, address and social links in `src/config.js` and `.env` with the client's own.
2. **Logo.** Replace the placeholder monogram images in `public/img/brand/` (monogram-ink, monogram-ivory, monogram-brass, favicon-256, apple-touch-icon) and `public/favicon.ico`.
3. **Catalog.** The catalog starts empty. Upload the client's catalogs (PDF, Word, Excel or CSV, any size) in **Admin → Catalog uploads**.
4. **About Us text.** Add the client's own story, founding year or history. It's in `views/public/about.ejs`.

**Large uploads:** catalog files have no size limit; files over 60 MB show a confirmation popup first (change with `CATALOG_WARN_MB`). Very large PDFs need more server memory to import, so give the server at least 2 GB of RAM.
