# Testing and release checklist

## Automated

Run `npm test`. The integration test starts an isolated app with an in-memory SQLite database and injected payment/email adapters. It exercises:

- Public page/API availability and admin API authorization.
- CSRF enforcement and session rotation at login/logout.
- Provider-unconfigured checkout rejection.
- Server-side checkout amount and stock reservation.
- Wrong-email order lookup rejection.
- Invalid Device Key rejection, valid bridge event persistence and duplicate payload/reference idempotency.
- Incoming-payment parser recognition and rejection of non-payment notifications.
- Exact single-candidate auto-PAID, ambiguous nominal, unmatched amount, expired order and wrong-package outcomes.
- Invalid Device Key rejection, payload/reference duplicate idempotency and concurrent event processing without duplicate fulfillment or email.
- Authenticated Bridge test handshake returns `TEST_OK` without creating payment events or changing orders; CORS preflight permits Bridge authentication headers.
- Owner-only payment status access, WAITING/UNMATCHED/AMBIGUOUS/EXPIRED/PAID states, and cache-disabled response.
- Atomic order/payment update, stock and inventory movement, audit/activity log, fulfillment idempotency and email confirmation.
- Coupon preview/recalculation and stock/coupon release on expiry.
- Thumbnail and digital-file content signature validation.
- Private file delivery only for the purchasing email.

## Before launch

- Set `NODE_ENV=production`, a random `SESSION_SECRET`, `BASE_URL=https://...`, and an exact `CORS_ORIGINS` allowlist.
- Confirm TLS termination and that the reverse proxy forwards the HTTPS protocol correctly.
- Configure the uploaded QRIS and Android bridge in Admin Payment Settings; test valid, wrong-device, duplicate, incomplete, expired, ambiguous and mismatched-amount notifications. Treat `deliveryStatus: SENT` as transport-only and inspect the separate payment status.
- Auto-confirmation trusts the registered Android Bridge notification and is not independent bank/provider settlement verification. Use a real or provider-approved sandbox transaction; never fabricate a notification to mark an order paid.
- On a second phone, open the active checkout URL over the same LAN, scan the displayed backend-provided QRIS, then verify the checkout shows waiting/review/paid only as the backend status changes. Test the manual status button and wait for expiry; do not use fabricated payments.
- Configure SMTP and send a test email; verify customer and admin delivery logs.
- Upload a product file and confirm the file cannot be fetched from a public static URL. Test token expiry, wrong email and download limit.
- Confirm the first admin account can log in, change password and revoke sessions. Verify rate limits and audit entries.
- Run `npm audit --omit=dev`; review provider and SMTP environment values without printing them to logs.
- Run and restore a database backup plus a separate private-product-storage backup.

Do not test payment success by changing an order in SQLite or by editing browser state. Use only a real/sandbox notification payload obtained from the configured Android bridge.
