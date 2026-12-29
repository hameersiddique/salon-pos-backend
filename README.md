# Salon backend (NestJS + PostgreSQL)

The API behind the salon web app. Vercel hosts the web app only; this part needs a server that runs all the
time and a PostgreSQL database.

## What the system covers

A management system for a men's salon: one owner (the Super Admin) runs the business, and staff see only
what their permissions allow.

- **Customers**: found by contact number at the counter, registered on the spot if new, with full visit
  and spending history. One number is one customer.
- **Services and deals**: services with prices, and deals that bundle services with a fixed, percentage or
  custom price, optional promotions, dates and usage limits.
- **Discounts**: deal discounts and registered-customer discounts are separate systems. Customer rules
  (first visit, every visit, after N visits, spending, selected customers) are set by the owner. Manual
  discounts need permission and a reason. The server always works out the bill.
- **Billing and receipts**: every sale records who **created** it (the signed-in user) and who
  **served** the customer (picked at billing, the signed-in user by default). Receipts print on 58 mm or
  80 mm thermal paper; a discount line appears only when it saved something. Saved sales are never edited
  or deleted: refunds and cancellations are recorded alongside them.
- **Staff**: profile with **CNIC number** (required, unique) and **CNIC front and back images**, roles and
  individual permission overrides, sign-in access, and **each person's own working days and hours** (or
  the salon's hours).
- **Attendance**: fingerprint devices, self check-in and manual entries. Late arrivals, early departures,
  overtime and attendance % are measured against each person's own schedule; hours on a day off count as
  overtime. Attendance is recorded in the background whichever screen is open.
- **Dashboard and reports**: revenue, discounts, services, deals, payment methods, customers, staff and
  attendance, filtered by date, staff (served by or created by), service, deal, method and status. Export
  to Excel, CSV and PDF.
- **Multiple branches**: add branches (name, address, phone, hours, map link) under Branches. Customers, loyalty
  stamps, services, deals, prices and discounts are shared; sales, the cash drawer and its day-end count, expenses,
  stock, fingerprint devices and attendance are kept per branch. Staff are assigned to one or more branches and see
  only those; "Work in and see every branch" (and the super admin) see them all, with an "All branches" view for totals. The
  branch is chosen at the top of the screen; receipts show that branch's address and phone. Reports follow the
  chosen branch, and "Revenue by branch" compares them. A closed branch keeps its history but takes no new sales.
- **Loyalty stamps**: one stamp per visit (all services, or only the ones chosen); with a full card one chosen
  service is free, shown as its own "Loyalty reward" line. Stamps are kept with the phone number, shown on printed and
  WhatsApp receipts and on the salon website. Cancelling a sale gives back or takes back its stamps; every change is
  kept, and stamps can be added by hand (e.g. from a paper card) with a reason.
- **Receipts on WhatsApp**: the receipt is made as a picture and sent with the free WhatsApp, no business account.
  On a computer the portal copies the picture and opens the customer's chat (WhatsApp app or web.whatsapp.com, signed
  in with the salon's number) to paste and send; on a phone or tablet it shares the picture to WhatsApp. The message
  is set in Settings, and each send is kept with the receipt. Printing still works for a thermal printer.
- **Day-end cash closing**: count the drawer (notes and coins), see what it should hold since the last closing
  (starting cash + cash sales − cash refunds and cancellations − expenses paid from the drawer), and keep the shortage
  or overage on record. Reception can count without seeing the expected amount; managers see every closing and are
  notified of differences. Only the latest closing can be voided and counted again; a super admin can correct the
  amount counted, with a reason, and every correction is kept with the old and new amounts.
- **Also**: expenses and net profit, inventory with low-stock alerts, live notifications, a protected
  audit log, and settings for everything above.

Not built yet: loyalty and memberships, partial payments, multiple branches.

## Option A: one server with Docker (recommended)

You need a Linux server with Docker, and a domain name such as `api.yoursalon.com` pointing at it.
Open ports 80 and 443.

```
cp .env.example .env        # fill in DB_PASSWORD, JWT_SECRET, PROXY_SECRET, DOMAIN
docker compose up -d --build
docker compose exec -e ADMIN_EMAIL=you@example.com -e ADMIN_PASSWORD='choose-a-strong-one' -e ADMIN_NAME='Your name' api node dist/database/admin-cli.js
```

Check it: `https://api.yoursalon.com/api/v1/health` shows `"status":"ok"`.

**On your own computer**, put the settings in `.env` in this folder (see `.env.example`); the API, `npm run dev`
and `npm run admin` read it automatically, and anything already set in the shell takes priority.

Generate each secret with `openssl rand -hex 32`. Passwords need 10+ characters with upper case, lower
case and a number. Run the last command again at any time to reset the administrator's password.

## Option B: a hosting service (Render, Railway, Fly.io and similar)

1. Create a PostgreSQL database there.
2. Create a Node 22 web service from this folder.
   - Build command: `npm ci --include=dev && npm run build`
   - Start command: `node dist/main.js`
3. Set `NODE_ENV=production`, `DATABASE_URL`, `JWT_SECRET`, `PROXY_SECRET`, `TRUST_PROXY_HOPS=1`, and
   `DATABASE_SSL=true` if the database requires SSL.
4. In the service's shell:
   `ADMIN_EMAIL=... ADMIN_PASSWORD=... node dist/database/admin-cli.js`

Database tables are created and updated automatically at start-up. Run one copy of the API (live screen
updates and rate limits are kept in its memory).

## Connect the web app

In the Vercel project: **Settings → Environment Variables**, add

- `API_URL` = `https://api.yoursalon.com` (no trailing slash)
- `PROXY_SECRET` = the same value as on the server

then redeploy, and sign in with the administrator account.
Enter your salon details under **Settings**, then add services, deals, staff and discount rules.

**Settings for a salon in Pakistan.** A new installation starts with Kuwaiti settings. Change these first:

| Setting | Value |
|---|---|
| Currency | `PKR` |
| Decimal places | `2` |
| Country code | `92` (numbers such as `0300 1234567` are then saved as `+923001234567`) |
| Time zone | `Asia/Karachi` |
| Working days and hours | the salon's usual week; staff with different hours get their own under **Staff** |
| Payment methods | rename "Card (KNET / Visa)" to suit, and add others such as JazzCash or Easypaisa |

Change the currency and decimal places before the first sale: amounts are stored in thousandths, and
existing figures are not converted.

## The salon website

`salon-pos-landing` (the customers' website) reads `GET /api/v1/public/salon`, which needs no sign-in. It returns
only the salon name, address, phone, email, logo, currency, time zone, opening days and hours, active services with
prices, and deals that are on now. Point the website's `API_URL` at this server.

It also lists the open branches (name, address, phone, email, hours, map link). The portal sends the chosen branch in
an `X-Branch-Id` header (`all` for every branch the person may see); a person with one branch needs no header. Sales,
cash closings, expenses and stock changes need one open branch and are refused with "Choose a branch" otherwise.

## Fingerprint devices

No fingerprint images or templates are ever stored. Fingers are enrolled on the device; this system only
stores which device user number belongs to which staff member.

**ZKTeco devices with "ADMS" / "Cloud server" (push) support**

1. Add the device under **Devices** (type *ZKTeco push*) with its exact serial number.
2. On the server set `ZKTECO_ENABLED=true` and `ZKTECO_ALLOWED_IPS=<the salon's public IP>`, then restart.
3. On the device set the server address to your domain. Port 443 if the device supports HTTPS, otherwise 80.
4. Link each staff member to their number on the device.

This follows the published push protocol but **has not been tried on a physical device**. The protocol has
no password: anyone who knows a serial number can send attendance, which is why the address list matters.

**Any other device**, through a small program on a salon computer that reads the device and forwards events:

```
curl -X POST https://api.yoursalon.com/api/v1/biometric/events \
  -H 'x-device-key: sk_...' -H 'content-type: application/json' \
  -d '{"events":[{"deviceUserId":"12","timestamp":"2026-12-28T09:02:00+03:00"}]}'
```

The key is shown once when the device is added. Send `POST /api/v1/biometric/heartbeat` every minute so the
system can warn when the device goes offline. Sending an event twice is harmless.

## Staff records and CNIC images

Adding a staff member needs their CNIC number (13 digits, saved as `12345-1234567-1`); no two staff can share
one. Front and back card images are optional, PNG or JPEG up to 400 KB each (the web app shrinks phone
photos to fit). Only people with permission to edit staff can see a full CNIC or open the images; others
see `12345-*******-1`. Uploading, replacing and removing an image is recorded in the audit log, without the
image itself.

## Backups

`./scripts/backup.sh` saves the database into `backups/` and keeps 30 days. Run it daily with cron, and copy
the files off the server: they contain customer details and staff CNIC images, so keep them private.
`./scripts/restore.sh backups/<file>` replaces the current data with a backup. Try a restore once before you
need one.

On a hosting service, turn on its automatic database backups.

## Tests

```
TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm test
```

Needs a PostgreSQL server where the user may create databases; each test file makes and removes its own.
Use a development server, never the live one.

The business rules in `src/core` are an identical copy of the web app's `src/core`. Change them in the web
app, then copy them here. `npm run sync-core` does the copy, and a test checks that the two copies match, but
both look for the web app in a folder named `frontend` next to this one. With the folders named
`salon-pos-backend` and `salon-pos-frontend`, copy the files by hand; the matching test is then skipped.

API documentation is at `/api/docs` when `ENABLE_DOCS=true` (off by default in production).
