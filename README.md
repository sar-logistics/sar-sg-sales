# SAR Singapore · Sales Dashboard

Same dashboard as SAR Thailand (sales performance, tradelane, customer and agent insights, ops and
finance pendency, users and teams), fed from the Singapore Google Sheet
`1can3Z6gybE7ql7uQkxbCHTB5cUonhyCAHkTbWz4TUfk`.

```
Google Sheet ──(syncToMongo.gs, hourly)──▶ POST /api/mongo-batch (upsert…) ──▶ MongoDB sar-sg-sales ──▶ /api/mongo-batch loadAll ──▶ index.html
```

## MongoDB layout (same as `sar_thailand`)

| Collection | Filled by | Contents |
|---|---|---|
| `shipments` | sync | Shipment Details (revenue recognised on/after 1 Jan 2025) |
| `general_jobs` | sync | General Job Details (same cut-off) |
| `sales_mappings` | sync | Sales Person Mapping: raw name → display name, email, country, zone |
| `sales_targets` | sync | Monthly / weekly / yearly USD targets of Singapore reps |
| `tradelane_mappings` | sync | Country code → tradelane |
| `_meta` | sync | Last sync time and row counts |
| `users` | Admin Panel | Who can sign in, role, reporting manager |
| `usage_logs` | page | Every sign-in (Usage Analytics) |

The database can live in the same Atlas cluster as `sar_thailand`, or in a new cluster called `sar-singapore-sales`.
To create the database, collections and indexes, run [`scripts/setup-mongo.js`](scripts/setup-mongo.js) once in the Compass or Atlas shell.

## Files

**On GitHub (`sar-logistics/sar-sg-sales`), the only files Vercel needs:**

| Path | What it is |
|---|---|
| `index.html` | The dashboard page (Google client ID built in). **Generated** by `scripts/build_sg_page.py` from the Thailand page |
| `api/mongo-batch.js` | Sync actions (only from allowed Google accounts), page data (`loadAll`, `getMappings`, `getAnalytics`), and `GET ?action=lastUpdated` |
| `api/mongo.js` | Sign-in lookup, users, teams, login log |
| `package.json` | Tells Vercel to install the MongoDB driver (required) |

Both API files start with the same "shared helpers" block. If you change it, change it in both.

**Kept on this Mac only:** `apps-script/syncToMongo.gs` (paste into the sheet), `scripts/` (page builder, `setup-mongo.js`, the Thailand page copy), `tests/`, this README.

## How the numbers work (Singapore)

- **Amounts are SGD** (the sheet's "Total Income" and "Job Profit"). USD = SGD ÷ rate. The default rate is 1.28, and users can change it on screen.
- **Targets** come from *Sales Person Mapping* → "Monthly Target" and "Weekly Target" (USD), **for reps whose Country = Singapore only**. To change this, edit `TARGET_COUNTRIES` in the script.
- **Achievement %** = GP (SGD) ÷ (target USD × rate).
- **Tradelane** uses the sheet's "Tradelane" column. If that's blank, it falls back to Thailand's rule (imports use the origin country, exports the destination country, via Tradelane Mapping), labelled `X - SG` / `SG - X`.
- **ISO tank** = Mode FCL and the UQ column after "Outer" = TNK.
- **Rep names**: a "Job Sales Rep" that isn't in Sales Person Mapping shows as **Nomination Sales**. The script's log lists those names after every sync.

## How the sync differs from Thailand's `syncToMongo.gs`

| | Thailand | Singapore |
|---|---|---|
| Who can write | Anyone who can reach `/api/mongo-batch` | Only the script running as a Google account in `ADMIN_EMAILS` / `SYNC_EMAILS` (it sends its own Google login; no secret to manage) |
| Rows deleted or reversed in the sheet | Stay in MongoDB forever (upsert only) | Removed by `finishSync`, but only if every batch arrived (otherwise old rows are kept) |
| Targets | "Sales Target" tab | "Sales Person Mapping" (Country = Singapore) |
| Mappings | Need an email | Work without one (email optional) |
| Dashboard API | Trusts the email the browser sends | Checks the Google sign-in token on every call |

## Setup

1. **MongoDB**: run `scripts/setup-mongo.js` (see above). Create or reuse a database user with read/write on `sar-sg-sales`, and allow Vercel in Network Access.
2. **Google sign-in**: reuse the Thailand OAuth Web client (add the Singapore URL to *Authorized JavaScript origins*) or create a new one.
3. **Vercel** (project `sar-sg-sales`, connected to the GitHub repo, no build step): under Settings → Environment Variables, add `MONGO_URI` (or `MONGODB_URI`) and `ADMIN_EMAILS` (your email; also allowed to run the sync). `SYNC_EMAILS` and `GOOGLE_CLIENT_ID` are optional. Deploy.
4. **Apps Script**: in the Singapore sheet, open Extensions → Apps Script and paste `apps-script/syncToMongo.gs`.
   - Set `MONGO_API` at the top to `https://<your-vercel-url>/api/mongo-batch`.
   - Run it with a Google account listed in `ADMIN_EMAILS` (or `SYNC_EMAILS`). Approve the permissions when asked, including "see your email address".
   - Run `syncAll()`, check the log, then run `installHourlyTrigger()` once.
5. **Sign in** with an `ADMIN_EMAILS` account (you become Admin automatically). Then add users in the Admin Panel.

### Recommended sheet changes

- Add an **`Email`** column to the left-hand table of *Sales Person Mapping*, so that signed-in Sales Reps see their own numbers.
- Add a **`Mapping to be used`** column for name variants. The current unmapped names are:
  Mohammed Arshad Shaikh, Vinayak, Genesis Montes, Prashant Poojari, Francheska Rosario, Priyanka Hore, Jaiprakash Singh.

## Updating the page

When the Thailand page changes, save its HTML as `scripts/thailand-index.html`, then run:

```bash
python3 scripts/build_sg_page.py
```

## Tests (no Node needed)

1. Export the four sheet tabs as JSON into `tests/sheet/` (git-ignored).
2. Run `python3 -I tests/test_server.py . 8765` and open `http://localhost:8765/e2e.html`. This runs `syncToMongo.gs` through the API into an in-memory MongoDB, plus the sign-in and permission checks.
3. Then open `http://localhost:8765/` to see the dashboard on the synced data.
