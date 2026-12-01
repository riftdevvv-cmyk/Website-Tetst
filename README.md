> **Deploy terbaru:** baca [PANDUAN-DEPLOY.md](PANDUAN-DEPLOY.md) dahulu. Petunjuk lama di bawah dapat berbeda, khususnya domain, Drive, versi Node, dan penyimpanan.

# VexilStore

A vanilla HTML/CSS/JavaScript storefront backed by Express and SQLite. The repository includes persistent catalog/order data, session-authenticated admin APIs, GoPay Merchant QRIS payment confirmation through an authenticated Android Notification Bridge, SMTP delivery, private files and a data-backed admin control center.

## Requirements

- Node.js 24 LTS recommended (Node 22.5+ is required for the built-in `node:sqlite` driver).
- Your GoPay Merchant account and its uploaded static QRIS image.
- An Android phone with a Notification Listener bridge app you configure and control.
- An SMTP account for email notifications.

## Install

```sh
npm install
cp .env.example .env
```

Generate a unique session secret and set it in `.env`:

```sh
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

Set `BASE_URL`, `CORS_ORIGINS`, `DATABASE_PATH`, `SESSION_SECRET` and `NODE_ENV`. In production, terminate TLS at a trusted reverse proxy, set `NODE_ENV=production`, forward the original protocol header, and use an HTTPS `BASE_URL`. The app rejects non-HTTPS requests in production and marks session cookies `Secure`.

## Create the first admin

```sh
npm run admin:create
```

Enter the email normally and the password at the hidden prompt. Passwords must be at least 12 characters and are stored as bcrypt hashes. For unattended provisioning, set `ADMIN_EMAIL` and a valid `ADMIN_PASSWORD_HASH` in the protected environment, then run the same command. There is no source-coded default admin password.

Start the app:

```sh
npm start
```

Open `http://localhost:3000`. The admin login is `/control-center/login`; the storefront logo opens it after five clicks within three seconds. The logo gesture only reveals the login page; all admin APIs still require an authenticated session and CSRF token.

## Configure integrations

### GoPay Merchant QRIS and Notification Bridge

Open Payment Settings in the control center:

1. Upload the QRIS GoPay Merchant image directly from the device.
2. Set merchant name, unique nominal range and payment duration.
3. Activate QRIS payment and optionally set the confirmed GoPay app package name.
4. Generate a Device Key for the Android bridge. The key is shown once and stored only as a SHA-256 hash.

The bridge must send transaction notifications to:

```text
POST https://your-domain.example/api/payment/notification
X-Device-Key: VXL-...device-key...
Content-Type: application/json
```

For a local bridge running on the same Android device as VexilStore, the contract URL is `http://localhost:3000/api/payment/bridge-contract` and the receiver is `http://localhost:3000/api/payment/notification`. Open Admin → Payment Settings to copy both URLs. In the bridge app, choose its custom backend/API contract option and enter the contract URL; if it requests fields manually, set method `POST`, the receiver URL, and header `X-Device-Key` to the Device Key generated once in Admin. Keep the Device Key out of the URL and do not share it.

Supported adapter fields include `amount`/`nominal`/`gross_amount`/`total`, `timestamp`/`time`/`transactionTime`, `reference`/`transactionId`/`trxId`, and `packageName`/`package`. To qualify for auto-matching, forward notification `title` and `text`/`message` containing recognized incoming-payment wording, or provide an explicit `eventType` such as `incoming_payment` or an incoming payment `direction` plus a payment `type`. A Bridge that only sends amount/time/package will be recorded `UNMATCHED`; it will not be auto-paid. Use the exact fields and package value discovered from your Android Notification Listener app; GoPay package names and payload formats are not assumed by this project.

The Bridge connection test may POST `{ "bridgeTestId": "..." }` to the same endpoint. With a valid registered Device Key, the backend responds `status: TEST_OK`, `authenticated: true`, and `paymentStatus: NOT_PROCESSED`. This handshake only verifies device authentication; it creates no payment event and never changes an order.

The Bridge response preserves `deliveryStatus: SENT` for transport compatibility; it only means the backend accepted the HTTP event, not that payment succeeded. The separate `status` and `paymentStatus` fields report `MATCHED_PAID`, `UNMATCHED`, `AMBIGUOUS`, `DUPLICATE`, or `REJECTED`. Automatic matching requires an active Device Key, the exact configured GoPay package, a recognized incoming-payment event, a valid timestamp, an exact amount match to one unexpired pending order, and a pending unpaid payment record. The atomic transaction records a unique event, marks the order paid, updates stock/inventory, issues delivery once, and writes audit/activity logs. Checkout polls every two seconds and stops when the order reaches a terminal state.

**Trust boundary:** Android notification content is not a cryptographic GoPay webhook and does not prove bank settlement independently. In auto-confirmation mode, VexilStore trusts the notification received from the authorized registered Bridge device after matching its package, recognized payment wording/type, amount and time to exactly one order. Protect the Android device and Device Key accordingly. Ambiguous, unmatched, duplicate, expired, malformed, or unauthorized events never change an order to `PAID`. Manual review remains available for legacy events but is not required for a valid unique auto-match.

Checkout status uses the existing `GET /api/payment/status/:orderId` endpoint with the per-order `X-Order-Access-Key` returned in the checkout response. The key is random, stored hashed by the server, and required to prevent another customer from reading order status.

### SMTP

Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, and `ADMIN_EMAIL`. Email credentials are server-only. Configure email before offering paid products; failed deliveries are recorded in the admin log and notification center.

## Store operations

1. Sign in to the control center and add categories/products.
2. Upload product thumbnails and private digital files, or add license/voucher inventory.
3. Set the correct delivery type and stock. Keep products in draft until payment and delivery are configured.
4. Configure GoPay QRIS and Notification Bridge credentials, then test SMTP from Email Management.
5. Place a real test order and send a notification through the connected Android bridge. Do not mark PAID by browser or by a redirect.

Product prices and coupons are recalculated server-side. Automatic payment matching and fulfillment are transactionally audited; private downloads use expiring, hashed tokens, an email ownership check and a download limit. The `private/products` directory must remain outside any static web root and should be included in protected backups.

## Database and backups

Schema migrations are in `src/database/migrations` and run automatically on startup. Run them manually with:

```sh
npm run db:migrate
```

Create a consistent SQLite backup with:

```sh
npm run db:backup
```

Store backups away from the web server and protect them as customer/payment data. Back up `private/products` separately. The database module is isolated behind `src/database/database.js`; moving to PostgreSQL will require a PostgreSQL adapter and porting SQLite-specific SQL in route/service queries.

## Dynamic QRIS mode

VexilStore includes an opt-in local EMVCo conversion mode using `bits-qris`. Uploading a static QRIS image in Payment Settings decodes the QR automatically, validates it as static QRIS, stores the EMVCo payload, and activates local dynamic mode. Checkout then converts that payload with the order amount, recalculates CRC-16 CCITT, generates a per-order QR image, and stores a SHA-256 QR identity. The legacy static QRIS image plus unique suffix remains the fallback if dynamic mode is disabled or the payload is missing/invalid.

This mode is not a QRIS provider API or an official payment verification. It does not create a provider transaction, inquiry transaction, callback, or signed webhook. The repository has no official GoPay/QRIS partner credentials or provider status contract.

Do not describe local conversion as confirmed online payment. Android Notification Bridge content remains informational evidence only and must not be treated as an official provider callback until provider verification is implemented.

Provider integration still requires:

- Official provider name and documentation URL
- QR generation endpoint and authentication method
- Stable transaction ID format
- Nominal, currency, and expiration fields
- Inquiry/status endpoint and approved polling interval
- Signed callback specification, including header names and canonical payload
- Callback timestamp/replay window requirements
- Sandbox merchant credentials and test accounts
- Provider-approved test QR, paid callback, duplicate callback, mismatch, and expiry cases
- IP allowlist or mutually authenticated transport, if required

Until those items exist, the Android Bridge remains a trusted notification signal rather than independent provider verification; provider status remains unavailable. `QRIS_DYNAMIC_ENABLED=true` enables only local payload conversion; it does not activate provider callbacks or automatic status inquiry. A `PAID` status in Bridge auto-confirmation mode means the event satisfied the configured matching rules, not that VexilStore cryptographically verified bank settlement.

Environment variables for local conversion and future provider integration are listed in `.env.example`. The local mode also requires `qris_static_payload` and `qris_dynamic_enabled` in the payment settings database row.

## Validation

```sh
npm test
npm audit --omit=dev
```

The automated integration test covers access control, CSRF, checkout/inventory, coupon calculations, GoPay Device Key authentication, duplicate and ambiguous/late notifications, review-only matching, owner-token status lookup, audited manual confirmation, one-time fulfillment, expiry, admin statistics, image/file validation and private download ownership. See [TESTING.md](TESTING.md) for additional manual device and production checks.

## Operational notes

- Payment and SMTP credentials are intentionally not included. Payment checkout and email sending remain disabled or logged as failed until real credentials are supplied.
- SQLite sessions persist in the database; session cookies are HTTP-only and SameSite=Lax. Production requires HTTPS and a strong session secret.
- The current analytics are based on verified local order records; processor fees/tax are not automatically deducted. Gross, refunds and net are shown separately in Analytics.
- Email templates are currently code-managed. Payment and SMTP secrets are environment-managed rather than editable in the browser.
- Optional two-factor authentication, customer account login, role-based admin roles, refund initiation through the provider, multi-file product editing and scheduled retry workers are not included in this initial implementation. Failed email delivery can be retried from the admin panel.
