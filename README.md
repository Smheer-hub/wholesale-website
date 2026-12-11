# Wholesale Website — Demo

**www.yourbrand.com** · 123 Your Street, Your City, India
hello@yourbrand.com · sales@yourbrand.com · +91 98765 43210 · +91 91234 56789

A wholesale website for handcrafted brass and gemstone jewellery. It follows one rule: **anyone can visit the website, but only verified wholesale businesses can see the catalog.**

---

## 1. What's included

| Area | What it does |
|---|---|
| **Public website** | Home, About Us, Catalog teaser, Wholesale Information (company details, terms, materials, verification FAQ), Contact (form + map + WhatsApp), Privacy, Terms, footer with contact and social links. |
| **Catalog teaser** | Shows that the catalog exists (11 collections with design counts) but **no products, reference numbers or prices**. |
| **"Wholesale Buyers Only" page** | Shown to anyone who isn't approved and tries to open any catalog link. Has a **Request Catalog Access** button. |
| **Verification form** | 3 short steps: you & your business → verify (website, business Instagram **or** a document/photo — one is enough) → order size, collections of interest & confirm. Only essential fields are required; it checks each field as you type, has drag-and-drop uploads with type/size checks and upload progress, keeps typed answers if the page is refreshed, and requires the "I confirm…" checkbox. |
| **After submitting** | The form is saved with its documents, and a unique Application ID is created (e.g. `SI-261023-4NL6`). The confirmation page appears, the applicant gets an email, and admins get an alert email. |
| **Admin panel** (`/admin`) | Dashboard with alerts. Applications table with the exact columns from the requirements, filters (status, date, business type), search and CSV export. Each application shows every field and lets you view documents in the page, approve or reject (with an optional reason that can be internal or shared), keep internal notes and see the history. |
| **Approved customers** | Search by email or business, view details, temporarily disable, revoke, re-enable or restore access, sign the customer out of all devices, or add a buyer manually. |
| **Log in / Sign up** | The header shows **Log in** and **Sign up**. Sign up is the verification application. Approved buyers log in with **email + password**, or with a **6-digit one-time code** emailed to them. First-timers (and anyone who forgot) use *Forgot password? / Set a password*: a code is emailed and they choose a password. "Keep me logged in" gives 7 days; otherwise the session ends when the browser closes. After 5 wrong passwords, password login pauses for 15 minutes (email codes still work). Unknown emails see *"Catalog Access Restricted"*. |
| **Login & security** (customer) | Set or change the password (other devices are logged out), see every device that is logged in, log out other devices or everywhere. The customer gets an email whenever the password changes. |
| **Customer area** | My Profile, Business Information, Login & security, Catalog, Log out (also in the header and menu). |
| **Private catalog** | Starts empty: add your own designs by uploading catalogs in the admin panel. Includes search by reference, sort, product pop-up with full photo, details and size/price tables, and an enquiry list (minimum 5 pairs) that is sent to you by email or WhatsApp. |
| **Catalog management** | Edit prices and details, upload or replace photos, add new designs, hide or delete designs, and edit collection notes. |
| **Catalog uploads** (`/admin/catalogs`) | Upload a catalog as **PDF, Word (.docx/.doc), Excel (.xlsx), CSV or text** (any size; files over 60 MB ask for confirmation before uploading). The designs are read automatically and added to the database: reference number, name, size/price lines, "price from", and the **photo next to each design** (PDF, Word and Excel). Choose the collection (or create a new one), whether existing references are updated or left alone, and whether new designs go live straight away or stay hidden for review. Each upload has its own page showing what was found, notes on anything to check, an editable table of the designs (reference, name, price, live), make live / hide / delete in bulk, *Extract again*, download the original, and *Delete* (with or without the designs it added). Bad files are refused with a plain explanation (wrong type, damaged, password-protected, scanned picture-only PDF, empty, too large). |
| **Data management** | Dashboard "All data" panel with counts and links. Admins can edit or delete applications (single or bulk), add or delete verification documents, edit or delete customers (changing a login email signs them out), delete enquiries and messages, filter/search all designs with bulk make-live / hide / mark new / move / delete, and create or delete collections. Every change is written to the audit log. |
| **Notifications** | Application received, approved and rejected emails to the customer. New application, new enquiry and new message alerts to both admin emails. |
| **Team & security** | Add or disable admins, change your password, and see a log of recently sent emails. |

## 2. How the catalog is really protected

The check is not just hidden on the screen. **The server decides on every single request**:

| Way someone might try to get in | What stops them |
|---|---|
| Guessing a link (`/catalog/c/necklaces`) | Every `/catalog/*` route goes through `requireCatalogAccess` on the server. Without an approved session it shows the "Wholesale Buyers Only" page (403). |
| Calling the API directly | `/catalog/items` and `/catalog/enquiry` are behind the same check and return 401. |
| Developer tools / page source | Product data is only put into the page **after** the server check passes, so an unapproved visitor never receives it. |
| Product photo links | Photos are stored in `data/catalog-media`, outside the public folder. They are served only through `/catalog/media/…` after the same check. They are marked `no-cache`, so even a cached copy has to be re-approved by the server. |
| Uploaded verification documents | Stored in `data/uploads`. Only logged-in admins can open them. Their real file type is checked from the file contents, and they get random file names. |
| Google / search engines | `robots.txt` blocks `/catalog`, `/account` and `/admin`. Private pages also send `X-Robots-Tag: noindex` and a `<meta name="robots" content="noindex">` tag. |
| Access revoked while logged in | The customer's status is re-read from the database **on every request**, so revoking or disabling takes effect on their very next click. They can still log in and use the public site. |

Other protections: customer passwords use bcrypt with an account lock after repeated failures; a new session id is issued at every login; one-time codes are stored hashed, expire after 10 minutes and allow at most 5 tries. Login, application and contact forms are rate-limited. Forms are protected against CSRF. Session cookies are HttpOnly, SameSite and Secure. Strict security headers (CSP, HSTS) are set. Admin passwords use bcrypt. All database queries are parameterised. Every admin action is written to an audit log.

## 3. Technology

- **Node.js 20+ / Express**, with pages built on the server using EJS templates. This is fast and SEO-friendly, and it means no catalog data is ever shipped to the browser in advance.
- **SQLite** (WAL mode) stores everything in one file: `data/site.db`. It easily handles thousands of verified customers. If you ever outgrow it, the SQL is simple enough to move to PostgreSQL.
- **Nodemailer** sends email through any SMTP server (Gmail works). If SMTP isn't set up, emails are saved as files in `data/outbox/` so nothing is lost.
- Fonts are hosted on your own server, and no outside scripts or trackers are used.

## 4. Run it on your computer

```bash
npm install
cp .env.example .env       # then edit .env (at least SESSION_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD)
npm start                  # open http://localhost:3000
```

On first start your admin account is created. The catalog starts empty: upload your catalogs in **Admin → Catalog uploads**.

Useful commands:
- `npm run create-admin -- you@example.com "Your Name"` adds an admin or resets an admin password.
- `npm run backup` takes a database snapshot and saves it in `data/backups/`.

## 5. Folder map

```
server.js              app start, security headers
src/config.js          business details, form options, settings
src/db.js              database tables
src/seed.js            first-run setup (admin account)
src/lib/security.js    sessions, CSRF, THE catalog gate
src/lib/mailer.js      all email texts
src/lib/catalog-extract.js   reads PDF / Word / Excel / CSV / text catalogs
src/lib/catalog-import.js    adds the extracted designs to the database (background queue)
src/routes/            public, auth (password + email code), account, catalog, admin, admin-catalogs (uploads)
views/                 page templates
public/                CSS, JS, fonts, logo, public images
data/                  (created at runtime) database, uploads, catalog photos, outbox, backups
deploy/                nginx + PM2 examples
```

See **DEPLOYMENT.md** for a plain-language guide to putting the site live on your own domain.

## 6. Uploading a catalog — tips for the best results

- **PDF**: use the PDF exported from the design app (Canva, Word, InDesign…), not a scan. Put each reference number (e.g. `EX101`) at the start of its own line, near its photo, with the SIZE / PRICE lines just below. Photo above, below or beside the text all work.
- **Excel / CSV**: first row = headings such as `Ref`, `Name`, `Collection`, `Size`, `Price`. Extra price columns such as `Price Gold plated` become a size/price table. Repeat a reference on several rows for several sizes. Place each photo inside its row.
- **Word**: a table with a heading row works best; photo-then-caption layouts work too. Old `.doc` files are read without photos — save as `.docx` to get the photos.
- Prices are read as US dollars. Prices in ₹/€/£ are kept as text and flagged so you can add the USD price.
- Plain numbers as references (e.g. `1001`) get the collection's letters in front (e.g. `CH1001`). Designs with no reference get a new one, listed in the notes.
- *Extract again* rebuilds the designs that upload added, so edits made to them afterwards are replaced.

Existing customers have no password yet: they log in with an email code as before, and can set a password under **My account › Login & security** or with **Forgot password?** on the login page.
