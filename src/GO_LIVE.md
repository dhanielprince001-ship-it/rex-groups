# Going live with Paystack

Real payments need an **adult owner**: Paystack asks for a government ID, BVN and
bank account, and all of them must belong to the same person. Until that person
has completed Paystack's compliance, keep the site in **test mode**.

## How the site tells test from live

| Setting (Vercel > Environment Variables) | Test mode | Live mode |
| --- | --- | --- |
| `PAYSTACK_SECRET_KEY` | starts with `sk_test_` | starts with `sk_live_` |
| `PAYMENTS_GO_LIVE` | not needed | must be `yes` |

- A live key **without** `PAYMENTS_GO_LIVE=yes` keeps checkout closed. This stops a
  live key from going on by accident.
- Checkout shows a "Test mode: no real money" notice while a test key is used.
- The webhook ignores Paystack events from the other mode, so test activity can
  never change real orders.
- Every payment record stores whether it was `test` or `live`.
- The admin dashboard has a **Payments go-live checklist** that checks these
  settings automatically and lets you tick off the human steps.

## How money moves today (payout review)

1. A buyer pays through Paystack. The money goes to **your Paystack balance**,
   then settles to the bank account on the Paystack dashboard.
2. The order's payout is **Held** (buyer protection). It is released when the
   buyer confirms delivery, or automatically after the hold period
   (`PAYOUT_AUTO_RELEASE_DAYS`) if there is no dispute.
3. The daily job (Vercel Cron) marks due payouts as **Released** and tells the
   admin how many are ready.
4. **You send each seller their money by hand** (bank transfer), then press
   **Mark paid** with the transfer reference. Nothing is sent through Paystack
   Transfers, Paystack split payments or subaccounts.
5. Refunds are sent through Paystack's refund API; a partial refund comes out of
   the seller's payout.

### What this means for the account type

- The code does **not** use Paystack Transfers, so it is not blocked by Starter
  accounts not having Transfers.
- But the platform **holds other people's money** (sellers' earnings) for days
  before paying it out, and settlement lands in one bank account. That is the
  part to check with Paystack support and, ideally, a local adviser, before
  going live: which account type fits, whether your category (marketplace) needs
  a Registered business, and whether the settlement account should be a business
  account rather than a personal one.
- Starter businesses have a collection limit (NGN 8,000,000 at the time of
  writing); Registered businesses have none.
- Doing payouts by hand is fine at small volume. If you grow, ask Paystack about
  automated payouts to sellers (this needs a Registered business).

## Switching steps

1. Finish Paystack compliance (owner does this).
2. Paystack dashboard, switch to **Live**, copy the live secret key.
3. Vercel: set `PAYSTACK_SECRET_KEY` (live key), `APP_BASE_URL` (your https
   address) and `PAYMENTS_GO_LIVE=yes`.
4. Paystack **live** settings: set the webhook URL to
   `https://YOUR-SITE/api/paystack-webhook` (test and live webhooks are separate).
5. Redeploy.
6. Place a small real order yourself, check it shows Paid and the payout is Held,
   refund it from the admin dashboard, and practise Release then Mark paid.

## Going back to test mode

Put the test key back in `PAYSTACK_SECRET_KEY` (and remove `PAYMENTS_GO_LIVE`),
then redeploy. Test orders and live orders are kept apart by the `mode` stored on
each payment.

## Automatic seller payouts (optional, off by default)

The site can send each seller their money through Paystack Transfers as soon as
a payout is released. It is **off** until you set `AUTO_PAYOUTS=yes`.

**You need first**
- A Paystack business that is allowed to use **Transfers** (Starter businesses
  are not; a Registered business is). Ask Paystack support to confirm.
- In Paystack settings, **transfer confirmation (OTP) switched off**, otherwise
  every transfer waits for a code.
- Enough **balance** in Paystack (money from buyers lands there first).
- Sellers with a **Verified** bank account (an admin already approves these).
- The live webhook also set up to send `transfer.success` and `transfer.failed`
  events to `https://YOUR-SITE/api/paystack-webhook`.

**When it runs**
1. The buyer confirms delivery, or the hold period ends, or an admin releases
   the payout.
2. The site sends the seller's share (after commission) to their verified bank
   account.
3. Paystack confirms by webhook and the order becomes **Paid Out**.
4. Anything that cannot be sent (no verified account, low balance, over the
   limit, Paystack refusal) stays **Released** with the reason shown in the admin
   panel. You can fix it and press **Pay via Paystack**, or pay by hand and
   press **Mark paid out**.

**Safety built in**
- Only paid, released orders are ever sent; one transfer at a time per order.
- Every transfer has its own reference, so Paystack refuses duplicates.
- If the result is unclear (timeout, Paystack error), the site checks with
  Paystack before any retry, so a seller is never paid twice.
- A single payout above `AUTO_PAYOUT_MAX_NGN` (default 500,000) is left for a
  person. After 3 failed tries, a person has to look at it.
- Refunds are blocked while a transfer is being sent, and transfers are blocked
  while a refund is in progress.
- A bank account change sends the seller back to review, so payouts pause until
  an admin verifies it again.

**Turn it on**
1. Try it in **test mode** first (test key, `AUTO_PAYOUTS=yes`).
2. Place a test order, ship it, confirm delivery as the buyer, and watch the
   payout go to Paid Out.
3. Only then repeat with live keys, starting with one small real order.
4. To turn it off at any time, remove `AUTO_PAYOUTS` and redeploy. Payouts go
   back to the manual steps above.
