import type { VercelRequest, VercelResponse } from '@vercel/node'
import { cert, getApps, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore'
import { v2 as cloudinary } from 'cloudinary'
import { createHash, timingSafeEqual } from 'node:crypto'

const ADMIN_UID = '5Rt0Jsf9wdQ8eB8BoWINKTdQPve2'

function getFirebaseAdmin() {
  if (!getApps().length) {
    const serviceAccountValue = process.env.FIREBASE_SERVICE_ACCOUNT

    if (!serviceAccountValue) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT is missing')
    }

    const serviceAccount = JSON.parse(serviceAccountValue)

    initializeApp({
      credential: cert(serviceAccount),
    })
  }

  return {
    auth: getAuth(),
    db: getFirestore(),
  }
}

async function verifyAdmin(req: VercelRequest) {
  const authorization = req.headers.authorization

  if (!authorization?.startsWith('Bearer ')) {
    throw new Error('Authentication required')
  }

  const token = authorization.slice(7)
  const { auth } = getFirebaseAdmin()
  const decodedToken = await auth.verifyIdToken(token)

  if (decodedToken.uid !== ADMIN_UID) {
    // A co-administrator added by the owner (checked against the staff list,
    // so removing them takes effect immediately).
    const { db } = getFirebaseAdmin()
    const staff = await db.collection('staff').doc(decodedToken.uid).get()
    const data = staff.data()

    if (!staff.exists || !data || data.active === false || data.role !== 'admin') {
      throw new Error('Administrator access required')
    }
  }

  return decodedToken
}

// Support / manager staff may only use the dispute-conversation tools.
// Everything else in this file stays owner-only.
async function verifyStaffOrAdmin(req: VercelRequest) {
  const authorization = req.headers.authorization

  if (!authorization?.startsWith('Bearer ')) {
    throw new Error('Authentication required')
  }

  const { auth, db } = getFirebaseAdmin()
  const decodedToken = await auth.verifyIdToken(authorization.slice(7))

  if (decodedToken.uid === ADMIN_UID) return decodedToken

  const snap = await db.collection('staff').doc(decodedToken.uid).get()
  const data = snap.data()

  if (
    !snap.exists ||
    !data ||
    data.active === false ||
    !['support', 'manager', 'admin'].includes(String(data.role))
  ) {
    throw new Error('Staff access required')
  }

  return decodedToken
}

function isStaffOperation(req: VercelRequest) {
  if (req.method === 'GET') {
    return (
      req.query.summary !== '1' &&
      (typeof req.query.thread === 'string' || req.query.disputes === '1')
    )
  }

  if (req.method === 'PATCH') {
    return (req.body as { action?: unknown } | undefined)?.action === 'dispute-message'
  }

  return false
}

// Firestore timestamps do not survive JSON.stringify (they become
// { _seconds }), so convert them to { seconds } for the admin screen.
function plain(value: unknown): unknown {
  if (value instanceof Timestamp) {
    return { seconds: (value as Timestamp).seconds }
  }

  if (Array.isArray(value)) {
    return value.map(plain)
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, plain(entry)]),
    )
  }

  return value
}

// Releases held money whose auto-release date has passed and that the buyer
// has not disputed. Safe to run many times.
// Emails a seller about activity on their store. Never throws.
async function notifySeller(sellerId: unknown, subject: string, text: string) {
  if (!sellerId) return

  try {
    const seller = await getAuth().getUser(String(sellerId))
    const site = process.env.APP_BASE_URL || 'https://therexgroups.com'

    await sendMail(seller.email || '', subject, `${text}\n\nSeller dashboard: ${site}/marketplace/seller`)
  } catch (error) {
    console.error('Seller notification failed:', error)
  }
}

async function notifyOrderSeller(
  ref: FirebaseFirestore.DocumentReference,
  subject: string,
  text: string,
) {
  const order = (await ref.get()).data()

  await notifySeller(order?.sellerId, subject, text)
}

async function releaseDuePayouts(db: FirebaseFirestore.Firestore) {
  const held = await db
    .collection('sellerOrders')
    .where('payoutStatus', '==', 'Held')
    .limit(500)
    .get()

  const nowMs = Date.now()
  let released = 0

  for (const item of held.docs) {
    const due = item.data().autoReleaseAt

    if (!(due instanceof Timestamp) || due.toMillis() > nowMs) continue

    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(item.ref)

      if (fresh.data()?.payoutStatus !== 'Held') return

      tx.update(item.ref, {
        payoutStatus: 'Released',
        payoutReleasedAt: FieldValue.serverTimestamp(),
        payoutReleaseReason: 'Auto-released: buyer did not report a problem',
        updatedAt: FieldValue.serverTimestamp(),
      })
    })

    await notifyOrderSeller(item.ref, 'Your payment was released', 'The confirmation period ended with no problem reported, so your money is released for payout.')

    released++
  }

  return released
}


// ---------- Automatic seller payouts through Paystack Transfers ----------
//
// Off by default. Turn on with AUTO_PAYOUTS=yes. It needs a Paystack business
// that is allowed to use Transfers, "confirm transfers with OTP" switched off in
// Paystack settings, and enough balance. Anything that cannot be paid
// automatically stays "Released" so it can still be paid by hand.
//
// Safety rules built in:
//  - only orders that are Paid and Released are ever sent;
//  - the seller's bank details must be Verified by an admin;
//  - one transfer at a time per order (claimed in a transaction);
//  - every transfer has its own reference, so Paystack refuses duplicates;
//  - when it is unclear whether a transfer went out, it is checked with Paystack
//    before any retry, so a seller is never paid twice;
//  - a single payout above AUTO_PAYOUT_MAX_NGN (default 500,000) is left for a human.

type PayoutResult = {
  result: 'paid' | 'sending' | 'skipped' | 'failed'
  message: string
}

function autoPayoutsOn() {
  const secret = process.env.PAYSTACK_SECRET_KEY || ''

  if (process.env.AUTO_PAYOUTS !== 'yes') return false
  if (secret.startsWith('sk_test_')) return true

  return secret.startsWith('sk_live_') && process.env.PAYMENTS_GO_LIVE === 'yes'
}

async function paystackRequest(path: string, method: 'GET' | 'POST', body?: unknown) {
  const response = await fetch(`https://api.paystack.co${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(9000),
  })

  const data = (await response.json().catch(() => ({}))) as any

  return { ok: response.ok && data.status === true, status: response.status, data }
}

async function payOutSellerOrder(db: FirebaseFirestore.Firestore, sellerOrderId: string): Promise<PayoutResult> {
  if (!autoPayoutsOn()) {
    return { result: 'skipped', message: 'Automatic payouts are switched off.' }
  }

  const ref = db.collection('sellerOrders').doc(sellerOrderId)
  const limitNaira = Number(process.env.AUTO_PAYOUT_MAX_NGN) || 500_000

  // 1. Claim the payout so two requests can never send it twice.
  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    const order = snap.data()

    if (!order) return { error: 'Order not found.' } as const

    if (order.paymentStatus !== 'Paid' || order.payoutStatus !== 'Released') {
      return { error: 'This payout is not ready to be paid.' } as const
    }

    if (order.payoutTransferStatus === 'Sending') {
      return { error: 'A transfer for this order is already in progress.' } as const
    }

    if (order.refundInFlight === true) {
      return { error: 'A refund is being processed for this order. Try again shortly.' } as const
    }

    const net = Number(order.sellerNetAmount) || 0
    const amountKobo = Math.round(net * 100)

    if (amountKobo < 100) return { error: 'There is nothing to pay on this order.' } as const

    if (net > limitNaira) {
      return {
        error: `This payout is above the automatic limit of ₦${limitNaira.toLocaleString()}. Pay it by hand.`,
      } as const
    }

    const attempts = (Number(order.payoutAttempts) || 0) + 1
    // Lowercase letters, digits and dashes only, as Paystack requires.
    const reference = `rex-po-${createHash('sha1').update(sellerOrderId).digest('hex').slice(0, 24)}-${attempts}`

    tx.update(ref, {
      payoutTransferStatus: 'Sending',
      payoutTransferReference: reference,
      payoutAttempts: attempts,
      payoutError: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    })

    return { sellerId: String(order.sellerId || ''), amountKobo, reference } as const
  })

  if ('error' in claim) return { result: 'skipped', message: claim.error }

  const fail = async (message: string): Promise<PayoutResult> => {
    await ref.update({
      payoutTransferStatus: 'Failed',
      payoutError: message.slice(0, 300),
      updatedAt: FieldValue.serverTimestamp(),
    })

    return { result: 'failed', message }
  }

  try {
    // 2. The seller's verified bank account.
    const verificationRef = db.collection('sellerVerifications').doc(claim.sellerId)
    const bank = (await verificationRef.get()).data()

    if (
      !bank ||
      bank.status !== 'Verified' ||
      !/^[0-9]{10}$/.test(String(bank.accountNumber || '')) ||
      !bank.bankCode
    ) {
      return await fail('The seller has no verified bank account. Pay by hand, or ask them to verify.')
    }

    // 3. A Paystack transfer recipient for that account (created once, reused).
    const fingerprint = `${bank.bankCode}:${bank.accountNumber}`
    let recipient =
      bank.paystackFingerprint === fingerprint ? String(bank.paystackRecipientCode || '') : ''

    if (!recipient) {
      const created = await paystackRequest('/transferrecipient', 'POST', {
        type: 'nuban',
        name: String(bank.accountName || bank.legalName || 'Seller').slice(0, 100),
        account_number: String(bank.accountNumber),
        bank_code: String(bank.bankCode),
        currency: 'NGN',
      })

      if (!created.ok || !created.data.data?.recipient_code) {
        return await fail(
          `Paystack could not add the seller's bank account: ${created.data.message || created.status}`,
        )
      }

      recipient = String(created.data.data.recipient_code)
      await verificationRef.update({
        paystackRecipientCode: recipient,
        paystackFingerprint: fingerprint,
      })
    }

    // 4. Send the money.
    const sent = await paystackRequest('/transfer', 'POST', {
      source: 'balance',
      amount: claim.amountKobo,
      recipient,
      reason: `Rex Marketplace order ${sellerOrderId.slice(0, 8)}`,
      reference: claim.reference,
      currency: 'NGN',
    })

    if (!sent.ok) {
      // A server error is not proof the transfer failed. Leave it "Sending" so
      // the checker asks Paystack before anything is retried.
      if (sent.status >= 500) {
        return { result: 'sending', message: 'Paystack did not confirm yet. It will be checked automatically.' }
      }

      const reason = String(sent.data.message || `HTTP ${sent.status}`)

      if (/balance/i.test(reason)) {
        await sendMail(
          process.env.BDS_ADMIN_EMAIL || 'rexgroups.uk@gmail.com',
          'Seller payout could not be sent: low Paystack balance',
          `A seller payout could not be sent because the Paystack balance is too low.\n\nTop up the balance, then press "Pay via Paystack" on the order in the marketplace admin panel.`,
        )
      }

      return await fail(`Paystack refused the transfer: ${reason}`)
    }

    const status = String(sent.data.data?.status || '')
    const code = String(sent.data.data?.transfer_code || '')

    if (status === 'success') {
      await ref.update({
        payoutStatus: 'Paid Out',
        payoutPaidAt: FieldValue.serverTimestamp(),
        payoutReference: code || claim.reference,
        payoutMethod: 'Paystack transfer',
        payoutTransferStatus: 'Success',
        payoutTransferCode: code,
        updatedAt: FieldValue.serverTimestamp(),
      })

      await notifyOrderSeller(ref, 'You have been paid', 'Your payout for an order has been sent to your bank account.')

      return { result: 'paid', message: 'Paid.' }
    }

    if (status === 'otp') {
      return await fail(
        'Paystack is asking for an OTP. Turn off transfer confirmation in Paystack settings, cancel the pending transfer in the dashboard, then try again.',
      )
    }

    // Pending: Paystack finishes it and tells us by webhook (or the checker finds it).
    await ref.update({ payoutTransferCode: code, updatedAt: FieldValue.serverTimestamp() })

    return { result: 'sending', message: 'Transfer started. Waiting for Paystack to finish it.' }
  } catch (error) {
    // Unknown outcome (for example a timeout). Never mark failed: a retry could pay twice.
    console.error('Payout transfer outcome unknown:', error)

    return { result: 'sending', message: 'Could not confirm the transfer. It will be checked automatically.' }
  }
}

// Finds transfers left "Sending" (timeouts, crashes) and asks Paystack what happened.
async function reconcileTransfers(db: FirebaseFirestore.Firestore) {
  if (!autoPayoutsOn()) return 0

  const sending = await db
    .collection('sellerOrders')
    .where('payoutTransferStatus', '==', 'Sending')
    .limit(50)
    .get()

  let settled = 0

  for (const item of sending.docs) {
    const data = item.data()
    const updated = data.updatedAt instanceof Timestamp ? data.updatedAt.toMillis() : 0

    // Give a transfer that was just started time to finish.
    if (Date.now() - updated < 10 * 60_000) continue

    const reference = String(data.payoutTransferReference || '')
    if (!reference) continue

    try {
      const check = await paystackRequest(`/transfer/verify/${encodeURIComponent(reference)}`, 'GET')

      if (check.status === 404) {
        // Paystack never received it, so it is safe to try again.
        await item.ref.update({
          payoutTransferStatus: 'Failed',
          payoutError: 'The transfer was never sent. Ready to try again.',
          updatedAt: FieldValue.serverTimestamp(),
        })
        settled++
        continue
      }

      if (!check.ok) continue

      const status = String(check.data.data?.status || '')

      if (status === 'success') {
        await item.ref.update({
          payoutStatus: 'Paid Out',
          payoutPaidAt: FieldValue.serverTimestamp(),
          payoutReference: String(check.data.data?.transfer_code || reference),
          payoutMethod: 'Paystack transfer',
          payoutTransferStatus: 'Success',
          updatedAt: FieldValue.serverTimestamp(),
        })
        await notifyOrderSeller(item.ref, 'You have been paid', 'Your payout for an order has been sent to your bank account.')
        settled++
      } else if (status === 'failed' || status === 'reversed') {
        await item.ref.update({
          payoutTransferStatus: 'Failed',
          payoutError: `Paystack transfer ${status}.`,
          updatedAt: FieldValue.serverTimestamp(),
        })
        settled++
      }
    } catch (error) {
      console.error('Could not check a transfer:', error)
    }
  }

  return settled
}

// Pays every released order that is waiting, a few at a time.
async function runAutoPayouts(db: FirebaseFirestore.Firestore) {
  if (!autoPayoutsOn()) return { paid: 0, sending: 0, failed: 0 }

  const ready = await db
    .collection('sellerOrders')
    .where('payoutStatus', '==', 'Released')
    .limit(100)
    .get()

  const totals = { paid: 0, sending: 0, failed: 0 }
  const startedAt = Date.now()
  let sent = 0

  for (const item of ready.docs) {
    const data = item.data()

    if (data.payoutTransferStatus === 'Sending') continue
    // After 3 failed tries a person has to look at it.
    if (data.payoutTransferStatus === 'Failed' && (Number(data.payoutAttempts) || 0) >= 3) continue
    if (sent >= 25 || Date.now() - startedAt > 40_000) break

    const outcome = await payOutSellerOrder(db, item.id)

    if (outcome.result === 'paid') totals.paid++
    else if (outcome.result === 'sending') totals.sending++
    else if (outcome.result === 'failed') totals.failed++

    sent++
  }

  return totals
}

// Best-effort email via Resend. Never throws, so a mail problem can never
// affect a payment or an order. Skipped when RESEND_API_KEY / BDS_NOTIFY_FROM are unset.
async function sendMail(to: string, subject: string, text: string) {
  const key = process.env.RESEND_API_KEY
  const from = process.env.BDS_NOTIFY_FROM

  if (!key || !from || !to) return

  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to: [to], subject, text }),
    })
  } catch (error) {
    console.error('Email failed:', error)
  }
}
const SITE = process.env.APP_BASE_URL || 'https://therexgroups.com'

// Nudge sellers about paid orders they have not accepted or shipped (one
// reminder per stage per order, best effort).
async function remindSellers(db: FirebaseFirestore.Firestore) {
  const nowMs = Date.now()
  let sent = 0

  const stages = [
    { status: 'Awaiting Fulfilment', since: 'paidAt', afterMs: 86_400_000, flag: 'sellerReminderSentAt', what: 'has not been accepted yet', ask: 'Please accept it and get it ready to ship' },
    { status: 'Processing', since: 'processingAt', afterMs: 3 * 86_400_000, flag: 'sellerShipReminderSentAt', what: 'has been waiting to ship for a few days', ask: 'Please ship it and add the tracking number' },
  ]

  for (const stage of stages) {
    const snap = await db.collection('sellerOrders').where('status', '==', stage.status).limit(500).get()

    for (const item of snap.docs) {
      const data = item.data()
      const since = data[stage.since]
      const sinceMs = since && typeof since.toMillis === 'function' ? since.toMillis() : 0

      if (!sinceMs || nowMs - sinceMs < stage.afterMs || data[stage.flag] || !data.sellerId) continue

      try {
        const seller = await getAuth().getUser(String(data.sellerId))

        await item.ref.update({ [stage.flag]: FieldValue.serverTimestamp() })
        await sendMail(
          seller.email || '',
          'Reminder: a customer is waiting for their order',
          `An order from ${data.customerName || 'a customer'} (NGN ${Number(data.total || 0).toLocaleString()}) ${stage.what}.\n\n${stage.ask}: ${SITE}/marketplace/seller\n\nFast shipping keeps buyers happy and protects your store rating.`,
        )
        sent++
      } catch (error) {
        console.error('Seller reminder failed:', error)
      }
    }
  }

  return sent
}

// Daily job (called by Vercel Cron): release due payouts, remind buyers who
// have about a day left, and tell the admin how many payouts are ready.
async function runDailyJob(db: FirebaseFirestore.Firestore) {
  const released = await releaseDuePayouts(db)
  const sellerReminded = await remindSellers(db)

  const settledTransfers = await reconcileTransfers(db)
  const autoPaid = await runAutoPayouts(db)

  const held = await db
    .collection('sellerOrders')
    .where('payoutStatus', '==', 'Held')
    .limit(500)
    .get()

  const nowMs = Date.now()
  let reminded = 0

  for (const item of held.docs) {
    const data = item.data()
    const due = data.autoReleaseAt

    if (
      !(due instanceof Timestamp) ||
      data.reminderSentAt ||
      !data.customerEmail ||
      due.toMillis() < nowMs ||
      due.toMillis() - nowMs > 86_400_000
    ) {
      continue
    }

    await item.ref.update({ reminderSentAt: FieldValue.serverTimestamp() })

    await sendMail(
      String(data.customerEmail),
      'Did you receive your order?',
      `Your order from ${data.storeName || 'a seller'} will be confirmed automatically tomorrow.\n\nIf there is a problem, report it now in My orders: ${SITE}/marketplace/orders\nIf everything is fine, you can confirm receipt there too.`,
    )

    reminded++
  }

  if (released > 0) {
    await sendMail(
      process.env.BDS_ADMIN_EMAIL || 'rexgroups.uk@gmail.com',
      `${released} seller payout(s) ready to pay`,
      `${released} order(s) were auto-released today. ${autoPayoutsOn() ? 'Automatic payouts are on, so they are being sent through Paystack. Check the marketplace admin panel for any that need attention.' : 'Open the marketplace admin panel to pay the sellers and mark them as Paid Out.'}`,
    )
  }

  // Tidy up: cancel orders that were never paid after 2 days (their stock is held until then).
  let expired = 0
  const unpaid = await db
    .collection('orders')
    .where('status', '==', 'Awaiting Payment')
    .limit(500)
    .get()

  const cutoff = Date.now() - 2 * 86_400_000

  for (const item of unpaid.docs) {
    const created = item.data().createdAt
    const createdMs = created && typeof created.toMillis === 'function' ? created.toMillis() : 0

    if (!createdMs || createdMs > cutoff) continue

    try {
      const done = await db.runTransaction(async (tx) => {
        const snap = await tx.get(item.ref)
        const order = snap.data()

        if (!order || order.paymentStatus === 'Paid' || order.status !== 'Awaiting Payment') {
          return false
        }

        const refs = (Array.isArray(order.sellerOrderIds) ? order.sellerOrderIds : []).map(
          (id: string) => db.collection('sellerOrders').doc(id),
        )
        const snaps = []
        for (const ref of refs) snaps.push(await tx.get(ref))

        const release = await planRelease(tx, db, order)

        const now = FieldValue.serverTimestamp()
        tx.update(item.ref, { status: 'Cancelled', cancelledAt: now, cancelledBy: 'expired', updatedAt: now })

        for (let index = 0; index < refs.length; index++) {
            const ref = refs[index]

          if (snaps[index].exists) tx.update(ref, { status: 'Cancelled', cancelledAt: now, updatedAt: now })
        }

        release()

        return true
      })

      if (done) expired++
    } catch (error) {
      console.error('Could not expire unpaid order:', error)
    }
  }

  return { released, reminded, expired, sellerReminded, settledTransfers, autoPaid }
}

function validCronRequest(req: VercelRequest) {
  const secret = process.env.CRON_SECRET
  const header = req.headers.authorization

  if (!secret || !header) return false

  const a = Buffer.from(header)
  const b = Buffer.from(`Bearer ${secret}`)

  return a.length === b.length && timingSafeEqual(a, b)
}

// ---------- DISPUTE CONVERSATION (buyer, seller and admin) ----------
type DisputeDb = ReturnType<typeof getFirestore>
type DisputeRole = 'buyer' | 'seller' | 'admin'
const DISPUTE_MAX_MESSAGES = 200

async function readDisputeThread(db: DisputeDb, orderId: string) {
  const snap = await db
    .collection('sellerOrders')
    .doc(orderId)
    .collection('disputeMessages')
    .orderBy('createdAt', 'asc')
    .limit(DISPUTE_MAX_MESSAGES)
    .get()

  return snap.docs.map((document) => {
    const x = document.data()

    return {
      id: document.id,
      role: String(x.role || ''),
      authorName: String(x.authorName || ''),
      text: String(x.text || ''),
      createdAt:
        x.createdAt && typeof x.createdAt.seconds === 'number'
          ? (x.createdAt.seconds as number)
          : 0,
    }
  })
}

// Returns an error message, or '' when the message was saved.
async function addDisputeMessage(
  db: DisputeDb,
  orderId: string,
  order: Record<string, unknown>,
  role: DisputeRole,
  authorName: string,
  rawText: unknown,
): Promise<string> {
  const text = typeof rawText === 'string' ? rawText.trim() : ''

  if (text.length < 1 || text.length > 1000) {
    return 'Write a message of 1 to 1000 characters.'
  }

  const payout = String(order.payoutStatus || 'Held')

  if (!order.disputeReason || !['Disputed', 'Held'].includes(payout)) {
    return 'This dispute is closed.'
  }

  const ref = db.collection('sellerOrders').doc(orderId)
  const total = (await ref.collection('disputeMessages').count().get()).data().count

  if (total >= DISPUTE_MAX_MESSAGES) {
    return 'This conversation has reached its message limit. Please contact Rex Groups.'
  }

  await ref.collection('disputeMessages').add({
    role,
    authorName: authorName.slice(0, 80) || role,
    text,
    createdAt: FieldValue.serverTimestamp(),
  })

  await ref.update({
    disputeUpdatedAt: FieldValue.serverTimestamp(),
    disputeLastRole: role,
  })

  return ''
}

// Emails the other two parties (best effort, never throws).
async function notifyDisputeParties(
  auth: ReturnType<typeof getAuth>,
  order: Record<string, unknown>,
  from: DisputeRole,
  text: string,
) {
  try {
    const adminEmail = process.env.BDS_ADMIN_EMAIL || 'rexgroups.uk@gmail.com'
    const subject = 'New message on a disputed order'
    const preview = text.length > 300 ? `${text.slice(0, 300)}…` : text
    const who = from === 'buyer' ? 'The buyer' : from === 'seller' ? 'The seller' : 'Rex Groups'
    const body = (link: string) => `${who} wrote:\n\n"${preview}"\n\nReply here: ${SITE}${link}`

    if (from !== 'buyer' && order.customerEmail) {
      await sendMail(String(order.customerEmail), subject, body('/marketplace/orders'))
    }

    if (from !== 'seller' && order.sellerId) {
      const seller = await auth.getUser(String(order.sellerId))
      await sendMail(seller.email || '', subject, body('/marketplace/seller'))
    }

    if (from !== 'admin') {
      await sendMail(adminEmail, subject, body('/'))
    }
  } catch (error) {
    console.error('Dispute notification failed:', error)
  }
}


// When an unpaid order is cancelled, give back the stock it reserved and the
// discount code it used. Call BEFORE any writes in the transaction; the returned
// function performs the writes.
async function planRelease(
  tx: FirebaseFirestore.Transaction,
  database: FirebaseFirestore.Firestore,
  order: Record<string, any>,
) {
  const reserved: string[] = Array.isArray(order.stockReserved) ? order.stockReserved : []
  const items: Array<{ productId?: string; quantity?: number }> = Array.isArray(order.items) ? order.items : []
  const targets: Array<{ ref: FirebaseFirestore.DocumentReference; quantity: number }> = []

  for (const productId of reserved) {
    const quantity = items
      .filter((item) => item.productId === productId)
      .reduce((sum, item) => sum + (Number(item.quantity) || 0), 0)

    if (quantity > 0) {
      const ref = database.collection('products').doc(productId)
      const snap = await tx.get(ref)

      if (snap.exists) targets.push({ ref, quantity })
    }
  }

  const code = typeof order.discountCode === 'string' ? order.discountCode : ''
  const codeRef = code ? database.collection('discountCodes').doc(code) : null
  const useRef = code ? database.collection('discountUses').doc(`${code}_${order.customerId}`) : null
  const codeSnap = codeRef ? await tx.get(codeRef) : null

  return () => {
    for (const target of targets) {
      tx.update(target.ref, { stock: FieldValue.increment(target.quantity) })
    }

    if (codeRef && codeSnap?.exists) tx.update(codeRef, { usedCount: FieldValue.increment(-1) })
    if (useRef) tx.delete(useRef)
  }
}

// Best-effort removal of images from Cloudinary. Never throws: the store is
// already deleted by the time this runs, so a failure here is only reported.
async function deleteCloudinaryImages(publicIds: string[]) {
  const ids = [...new Set(publicIds.filter((id) => typeof id === 'string' && id.trim()))]

  if (ids.length === 0) return { deleted: 0, failed: 0 }

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME
  const apiKey = process.env.CLOUDINARY_API_KEY
  const apiSecret = process.env.CLOUDINARY_API_SECRET

  if (!cloudName || !apiKey || !apiSecret) {
    return { deleted: 0, failed: ids.length }
  }

  cloudinary.config({ cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret })

  let deleted = 0
  let failed = 0

  // The Cloudinary Admin API accepts up to 100 ids per request.
  for (let index = 0; index < ids.length; index += 100) {
    const chunk = ids.slice(index, index + 100)

    try {
      const result = await cloudinary.api.delete_resources(chunk, { invalidate: true })
      const outcomes = Object.values(result.deleted || {}) as string[]

      deleted += outcomes.filter((value) => value === 'deleted').length
      failed += chunk.length - outcomes.filter((value) => value === 'deleted' || value === 'not_found').length
    } catch (error) {
      console.error('Cloudinary cleanup failed:', error)
      failed += chunk.length
    }
  }

  return { deleted, failed }
}


// ---------- Homepage "Live work" cards (managed by the admin) ----------

type ShowcaseDb = ReturnType<typeof getFirebaseAdmin>['db']

const SHOWCASE_MAX = 12

const SHOWCASE_DEFAULTS = [
  {
    id: 'rex-marketplace',
    title: 'Rex Groups Marketplace',
    tag: 'LIVE PROJECT',
    description:
      'A working multi-seller marketplace with secure payments, seller stores and order tracking.',
    imageUrl: '',
    link: '/marketplace',
    mock: 'marketplace',
    order: 1,
    visible: true,
  },
  {
    id: 'rex-admin-dashboard',
    title: 'Admin Dashboard',
    tag: 'BUILT FOR THE MARKETPLACE',
    description:
      'A control centre for sales, orders, sellers and customer support, used to run the marketplace.',
    imageUrl: '',
    link: '#contact',
    mock: 'dashboard',
    order: 2,
    visible: true,
  },
]

async function readShowcase(db: ShowcaseDb, includeHidden: boolean) {
  const metaRef = db.collection('siteContent').doc('showcase')
  const meta = await metaRef.get()

  // First time only: create the two starter cards so they can be edited or deleted.
  if (!meta.exists) {
    const batch = db.batch()

    for (const card of SHOWCASE_DEFAULTS) {
      const { id, ...fields } = card
      batch.set(db.collection('showcase').doc(id), {
        ...fields,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      })
    }

    batch.set(metaRef, { seeded: true, seededAt: FieldValue.serverTimestamp() })
    await batch.commit()
  }

  const snapshot = await db.collection('showcase').orderBy('order').limit(SHOWCASE_MAX + 5).get()

  return snapshot.docs
    .map((item) => {
      const x = item.data()
      return {
        id: item.id,
        title: String(x.title || ''),
        tag: String(x.tag || ''),
        description: String(x.description || ''),
        imageUrl: String(x.imageUrl || ''),
        link: String(x.link || ''),
        mock: String(x.mock || 'none'),
        order: Number(x.order) || 0,
        visible: x.visible !== false,
      }
    })
    .filter((card) => includeHidden || card.visible)
}

function cleanShowcase(body: Record<string, unknown>) {
  const text = (value: unknown, max: number) =>
    typeof value === 'string' ? value.trim().slice(0, max) : ''

  const title = text(body.title, 80)
  if (!title) return { error: 'Add a title for the card.' } as const

  const imageUrl = text(body.imageUrl, 500)
  if (imageUrl && !imageUrl.startsWith('https://res.cloudinary.com/')) {
    return { error: 'Upload the image with the Upload button.' } as const
  }

  const link = text(body.link, 300)
  const okLink =
    !link ||
    (link.startsWith('/') && !link.startsWith('//')) ||
    link.startsWith('#') ||
    link.startsWith('https://')
  if (!okLink) {
    return {
      error: 'Link must start with / (a page on this site), # (a section) or https://.',
    } as const
  }

  const mock = ['marketplace', 'dashboard'].includes(String(body.mock))
    ? String(body.mock)
    : 'none'

  return {
    value: {
      title,
      tag: text(body.tag, 40),
      description: text(body.description, 240),
      imageUrl,
      link,
      mock,
      visible: body.visible !== false,
    },
  } as const
}

function sendError(
  res: VercelResponse,
  status: number,
  message: string,
) {
  return res.status(status).json({ error: message })
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
) {
  res.setHeader('Cache-Control', 'no-store')

  // Scheduled job: authenticated by CRON_SECRET, not by an admin login.
  if (req.method === 'GET' && req.query.job === 'daily') {
    if (!validCronRequest(req)) {
      return res.status(401).json({ error: 'Unauthorized.' })
    }

    try {
      const { db } = getFirebaseAdmin()
      return res.status(200).json(await runDailyJob(db))
    } catch (error) {
      console.error('Daily job failed:', error)
      return res.status(500).json({ error: 'Daily job failed.' })
    }
  }

  // Called by the server right after a buyer confirms delivery: pay that one order.
  if (req.method === 'POST' && req.query.job === 'payout') {
    if (!validCronRequest(req)) {
      return res.status(401).json({ error: 'Unauthorized.' })
    }

    const id = typeof req.query.id === 'string' ? req.query.id : ''
    if (!id) return res.status(400).json({ error: 'Missing order.' })

    try {
      const { db } = getFirebaseAdmin()
      return res.status(200).json(await payOutSellerOrder(db, id))
    } catch (error) {
      console.error('Payout trigger failed:', error)
      return res.status(500).json({ error: 'Payout failed.' })
    }
  }

  // Public: tells the checkout whether payments are in test mode, live, or closed.
  // Never reveals any key.
  if (req.method === 'GET' && req.query.paymentMode === '1') {
    const secret = process.env.PAYSTACK_SECRET_KEY || ''
    const mode = secret.startsWith('sk_live_')
      ? process.env.PAYMENTS_GO_LIVE === 'yes'
        ? 'live'
        : 'off'
      : secret.startsWith('sk_test_')
        ? 'test'
        : 'off'

    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=60')
    return res.status(200).json({ mode })
  }

  // Public: the homepage reads the visible "Live work" cards here.
  if (req.method === 'GET' && req.query.showcase === '1') {
    try {
      const { db } = getFirebaseAdmin()
      const cards = await readShowcase(db, false)
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=15, stale-while-revalidate=30')
      return res.status(200).json({ cards })
    } catch (error) {
      console.error('Showcase read failed:', error)
      return res.status(500).json({ error: 'Could not load the cards.' })
    }
  }

  try {
    const adminToken = isStaffOperation(req)
      ? await verifyStaffOrAdmin(req)
      : await verifyAdmin(req)

    const { db } = getFirebaseAdmin()

    // A permanent record of sensitive admin actions (who, what, why).
    const audit = (
      action: string,
      storeId: string,
      storeName: string,
      reason: string,
      extra: Record<string, unknown> = {},
    ) =>
      db.collection('adminAuditLog').add({
        action,
        storeId,
        storeName,
        reason,
        adminUid: adminToken.uid,
        ...extra,
        createdAt: FieldValue.serverTimestamp(),
      })

    // Products hidden by a store removal remember their earlier status.
    const restoreProducts = async (storeId: string) => {
      const products = await db
        .collection('products')
        .where('storeId', '==', storeId)
        .limit(500)
        .get()

      const batch = db.batch()

      for (const product of products.docs) {
        const data = product.data()

        if (data.removedWithStore === true) {
          batch.update(product.ref, {
            status: data.statusBeforeRemoval || 'Pending',
            removedWithStore: FieldValue.delete(),
            statusBeforeRemoval: FieldValue.delete(),
          })
        }
      }

      await batch.commit()
    }

    // GET ?reviews=1: latest product and store reviews, for moderation.
    if (req.method === 'GET' && req.query.reviews === '1') {
      const [productSnap, storeSnap] = await Promise.all([
        db.collection('productReviews').orderBy('createdAt', 'desc').limit(100).get(),
        db.collection('storeRatings').orderBy('createdAt', 'desc').limit(100).get(),
      ])

      const productIds = [...new Set(productSnap.docs.map((item) => String(item.data().productId || '')))].filter(Boolean)
      const productDocs = productIds.length
        ? await db.getAll(...productIds.map((id) => db.collection('products').doc(id)))
        : []
      const productNames = new Map(productDocs.map((item) => [item.id, String(item.data()?.name || 'Product')]))

      const storeIds = [...new Set(storeSnap.docs.map((item) => String(item.data().storeId || '')))].filter(Boolean)
      const storeDocs = storeIds.length
        ? await db.getAll(...storeIds.map((id) => db.collection('stores').doc(id)))
        : []
      const storeNames = new Map(storeDocs.map((item) => [item.id, String(item.data()?.name || 'Store')]))

      const shape = (kind: 'product' | 'store', item: { id: string; data(): Record<string, any> }) => {
        const x = item.data()

        return plain({
          id: item.id,
          kind,
          target: kind === 'product'
            ? productNames.get(String(x.productId)) || 'Product'
            : storeNames.get(String(x.storeId)) || 'Store',
          customerName: x.customerName || 'Customer',
          rating: Number(x.rating) || 0,
          comment: x.comment || '',
          sellerReply: x.sellerReply || '',
          createdAt: x.createdAt || null,
        })
      }

      return res.status(200).json({
        reviews: [
          ...productSnap.docs.map((item) => shape('product', item)),
          ...storeSnap.docs.map((item) => shape('store', item)),
        ],
      })
    }

    // GET ?discounts=1: all discount codes.
    if (req.method === 'GET' && req.query.discounts === '1') {
      const snap = await db.collection('discountCodes').limit(200).get()

      return res.status(200).json({
        codes: snap.docs.map((item) => plain({ id: item.id, ...item.data() })),
      })
    }

    // GET ?disputes=1: disputed orders (no bank or payout details), for staff.
    if (req.method === 'GET' && req.query.disputes === '1') {
      const disputed = await db
        .collection('sellerOrders')
        .where('payoutStatus', '==', 'Disputed')
        .limit(100)
        .get()

      return res.status(200).json({
        orders: disputed.docs.map((item) => {
          const x = item.data()

          return plain({
            id: item.id,
            storeName: x.storeName || '',
            customerName: x.customerName || '',
            total: Number(x.total) || 0,
            disputeReason: x.disputeReason || '',
            disputeLastRole: x.disputeLastRole || '',
            disputedAt: x.disputedAt || null,
            updatedAt: x.updatedAt || null,
          })
        }),
      })
    }

    // GET ?summary=1: small counts for the admin alert bar.
    if (req.method === 'GET' && req.query.summary === '1') {
      const disputed = await db
        .collection('sellerOrders')
        .where('payoutStatus', '==', 'Disputed')
        .limit(200)
        .get()

      return res.status(200).json({
        disputesOpen: disputed.size,
        disputesNeedingReply: disputed.docs.filter(
          (item) => item.data().disputeLastRole !== 'admin',
        ).length,
      })
    }

    // Admin: automatic go-live checks (never returns secret values) + saved ticks.
    if (req.method === 'GET' && req.query.goLive === '1') {
      const env = process.env
      const secret = env.PAYSTACK_SECRET_KEY || ''
      const keyMode = secret.startsWith('sk_live_')
        ? 'live'
        : secret.startsWith('sk_test_')
          ? 'test'
          : secret
            ? 'unknown'
            : 'missing'
      const has = (name: string) => Boolean(env[name] && String(env[name]).trim())
      const baseUrl = String(env.APP_BASE_URL || '')

      const checks = [
        {
          id: 'key',
          label: 'Paystack secret key',
          status: keyMode === 'live' || keyMode === 'test' ? 'ok' : 'fail',
          detail:
            keyMode === 'live'
              ? 'A live key is set.'
              : keyMode === 'test'
                ? 'A test key is set (no real money).'
                : keyMode === 'unknown'
                  ? 'The key does not start with sk_test_ or sk_live_. Check it.'
                  : 'PAYSTACK_SECRET_KEY is not set.',
        },
        {
          id: 'switch',
          label: 'Go-live switch (PAYMENTS_GO_LIVE)',
          status:
            keyMode === 'live'
              ? env.PAYMENTS_GO_LIVE === 'yes'
                ? 'ok'
                : 'warn'
              : 'ok',
          detail:
            keyMode === 'live'
              ? env.PAYMENTS_GO_LIVE === 'yes'
                ? 'Real payments are switched on.'
                : 'Live key found, but payments stay closed until PAYMENTS_GO_LIVE is set to yes.'
              : 'Only needed with a live key.',
        },
        {
          id: 'baseUrl',
          label: 'Site address (APP_BASE_URL)',
          status: baseUrl.startsWith('https://') ? 'ok' : 'fail',
          detail: baseUrl.startsWith('https://')
            ? baseUrl.includes('vercel.app')
              ? 'Set, but it is a vercel.app address. A real domain looks more trustworthy to buyers.'
              : 'Set.'
            : 'Set this to your live https:// address so buyers return to the right page after paying.',
        },
        {
          id: 'firebase',
          label: 'Database access (FIREBASE_SERVICE_ACCOUNT)',
          status: has('FIREBASE_SERVICE_ACCOUNT') ? 'ok' : 'fail',
          detail: has('FIREBASE_SERVICE_ACCOUNT') ? 'Set.' : 'Missing.',
        },
        {
          id: 'cloudinary',
          label: 'Image uploads (Cloudinary)',
          status:
            has('CLOUDINARY_CLOUD_NAME') && has('CLOUDINARY_API_KEY') && has('CLOUDINARY_API_SECRET')
              ? 'ok'
              : 'fail',
          detail: 'Needs cloud name, API key and API secret.',
        },
        {
          id: 'email',
          label: 'Email sending (Resend)',
          status: has('RESEND_API_KEY') && has('BDS_NOTIFY_FROM') ? 'ok' : 'warn',
          detail: 'Used for notifications. Orders still work without it.',
        },
        {
          id: 'autopay',
          label: 'Automatic seller payouts (AUTO_PAYOUTS)',
          status: env.AUTO_PAYOUTS === 'yes' ? 'warn' : 'ok',
          detail:
            env.AUTO_PAYOUTS === 'yes'
              ? 'On. Needs a Paystack business that can use Transfers, transfer OTP switched off, and enough balance. Single payouts above the limit stay manual.'
              : 'Off. Payouts are sent by hand and marked paid.',
        },
        {
          id: 'cron',
          label: 'Daily payout job (CRON_SECRET)',
          status: has('CRON_SECRET') ? 'ok' : 'fail',
          detail: has('CRON_SECRET')
            ? 'Set.'
            : 'Without it the daily job cannot release due payouts.',
        },
      ] as Array<{ id: string; label: string; status: 'ok' | 'warn' | 'fail'; detail: string }>

      const saved = await db.collection('siteContent').doc('goLive').get()

      return res.status(200).json({
        mode: keyMode,
        payoutHoldDays: Number(env.PAYOUT_AUTO_RELEASE_DAYS) || null,
        checks,
        ticks: (saved.data()?.ticks as Record<string, boolean>) || {},
      })
    }

    if (req.method === 'POST' && req.body?.action === 'golive-tick') {
      const id = typeof req.body.id === 'string' ? req.body.id.slice(0, 60) : ''
      if (!/^[a-z0-9-]+$/.test(id)) return res.status(400).json({ error: 'Invalid item.' })

      await db
        .collection('siteContent')
        .doc('goLive')
        .set({ ticks: { [id]: req.body.done === true } }, { merge: true })

      return res.status(200).json({ ok: true })
    }

    // Admin: manage the homepage "Live work" cards.
    if (req.method === 'GET' && req.query.showcase === 'all') {
      return res.status(200).json({ cards: await readShowcase(db, true) })
    }

    if (
      req.method === 'POST' &&
      typeof req.body?.action === 'string' &&
      req.body.action.startsWith('showcase-')
    ) {
      const body = (req.body ?? {}) as Record<string, unknown>
      const action = String(body.action)
      const id = typeof body.id === 'string' ? body.id.trim().slice(0, 100) : ''

      // Make sure the starter cards exist before changing anything.
      await readShowcase(db, true)

      if (action === 'showcase-save') {
        const cleaned = cleanShowcase(body)
        if ('error' in cleaned) return res.status(400).json({ error: cleaned.error })

        if (id) {
          const ref = db.collection('showcase').doc(id)
          if (!(await ref.get()).exists) {
            return res.status(404).json({ error: 'That card no longer exists.' })
          }
          await ref.update({ ...cleaned.value, updatedAt: FieldValue.serverTimestamp() })
        } else {
          const existing = await db.collection('showcase').orderBy('order', 'desc').limit(SHOWCASE_MAX + 1).get()
          if (existing.size >= SHOWCASE_MAX) {
            return res.status(400).json({ error: `You can have up to ${SHOWCASE_MAX} cards. Delete one first.` })
          }
          const last = existing.docs[0]?.data().order
          await db.collection('showcase').add({
            ...cleaned.value,
            order: (Number(last) || 0) + 1,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          })
        }

        await audit('showcase-save', id || 'new', cleaned.value.title, '')
      } else if (action === 'showcase-delete') {
        if (!id) return res.status(400).json({ error: 'Missing card.' })
        const ref = db.collection('showcase').doc(id)
        const current = await ref.get()
        await ref.delete()
        await audit('showcase-delete', id, String(current.data()?.title || ''), '')
      } else if (action === 'showcase-move') {
        const direction = body.direction === 'up' ? -1 : body.direction === 'down' ? 1 : 0
        if (!id || !direction) return res.status(400).json({ error: 'Invalid move.' })

        const cards = await readShowcase(db, true)
        const index = cards.findIndex((card) => card.id === id)
        const swap = index + direction

        if (index >= 0 && swap >= 0 && swap < cards.length) {
          const batch = db.batch()
          // Re-number everything so order is always clean.
          const reordered = [...cards]
          ;[reordered[index], reordered[swap]] = [reordered[swap], reordered[index]]
          reordered.forEach((card, position) => {
            batch.update(db.collection('showcase').doc(card.id), { order: position + 1 })
          })
          await batch.commit()
        }
      } else {
        return res.status(400).json({ error: 'Unknown action.' })
      }

      return res.status(200).json({ cards: await readShowcase(db, true) })
    }

    // GET ?overview=1: headline figures for the admin Overview (admin only).
    if (req.method === 'GET' && req.query.overview === '1') {
      const DAY = 86_400_000
      const now = new Date()
      const toMs = (value: unknown) =>
        value instanceof Timestamp ? (value as Timestamp).toMillis() : 0
      const monthKey = (ms: number) => {
        const d = new Date(ms)
        return `${d.getUTCFullYear()}-${d.getUTCMonth()}`
      }
      const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)
      const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
      const pct = (current: number, previous: number) =>
        previous > 0 ? Math.round(((current - previous) / previous) * 1000) / 10 : null

      const [ordersSnap, ordersCount, profilesCount, refundsSnap] = await Promise.all([
        db.collection('orders').orderBy('createdAt', 'desc').limit(1000).get(),
        db.collection('orders').count().get(),
        db.collection('profiles').count().get(),
        db.collection('refunds').orderBy('createdAt', 'desc').limit(500).get(),
      ])

      type Line = { productId?: string; name?: string; imageUrl?: string; unitPrice?: number; quantity?: number }

      const paid = ordersSnap.docs
        .map((item) => {
          const x = item.data()
          return {
            ms: toMs(x.createdAt),
            paid: x.paymentStatus === 'Paid',
            total: Number(x.total) || 0,
            commission: Number(x.commissionAmount) || 0,
            customerId: String(x.customerId || ''),
            customerName: String(x.customerName || 'Customer'),
            items: (Array.isArray(x.items) ? x.items : []) as Line[],
            place: String(x.shippingAddress?.state || x.shippingAddress?.city || '').trim(),
          }
        })
        .filter((order) => order.paid && order.ms > 0)

      // Revenue per month, last 9 months.
      const monthly: Array<{ label: string; value: number }> = []
      const monthTotals = new Map<string, number>()
      const monthOrders = new Map<string, number>()

      for (const order of paid) {
        const key = monthKey(order.ms)
        monthTotals.set(key, (monthTotals.get(key) || 0) + order.total)
        monthOrders.set(key, (monthOrders.get(key) || 0) + 1)
      }

      for (let back = 8; back >= 0; back -= 1) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
        monthly.push({
          label: MONTHS[d.getUTCMonth()],
          value: monthTotals.get(`${d.getUTCFullYear()}-${d.getUTCMonth()}`) || 0,
        })
      }

      const thisKey = monthKey(now.getTime())
      const lastKey = monthKey(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
      const revenueThis = monthTotals.get(thisKey) || 0
      const revenueLast = monthTotals.get(lastKey) || 0
      const ordersThis = monthOrders.get(thisKey) || 0
      const ordersLast = monthOrders.get(lastKey) || 0

      // Customers: first-time buyers vs people who came back.
      const perCustomer = new Map<string, number>()
      for (const order of paid) {
        if (order.customerId) {
          perCustomer.set(order.customerId, (perCustomer.get(order.customerId) || 0) + 1)
        }
      }
      const returning = Array.from(perCustomer.values()).filter((n) => n > 1).length
      const buyers = perCustomer.size

      // Paid orders per day, last 30 days.
      const perDay = new Map<string, number>()
      const unitsPerDay = new Map<string, number>()
      const returnsPerDay = new Map<string, number>()

      for (const order of paid) {
        const key = dayKey(order.ms)
        perDay.set(key, (perDay.get(key) || 0) + 1)
        unitsPerDay.set(
          key,
          (unitsPerDay.get(key) || 0) +
            order.items.reduce((sum, line) => sum + (Number(line.quantity) || 0), 0),
        )
      }

      for (const item of refundsSnap.docs) {
        const ms = toMs(item.data().createdAt)
        if (ms > 0) {
          const key = dayKey(ms)
          returnsPerDay.set(key, (returnsPerDay.get(key) || 0) + 1)
        }
      }

      const dayLabel = (ms: number) => {
        const d = new Date(ms)
        return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
      }

      const ordersTrend = Array.from({ length: 30 }, (_, i) => {
        const ms = now.getTime() - (29 - i) * DAY
        return { label: dayLabel(ms), value: perDay.get(dayKey(ms)) || 0 }
      })

      const salesDaily = Array.from({ length: 14 }, (_, i) => {
        const ms = now.getTime() - (13 - i) * DAY
        return {
          label: dayLabel(ms),
          sold: unitsPerDay.get(dayKey(ms)) || 0,
          returns: returnsPerDay.get(dayKey(ms)) || 0,
        }
      })

      // Latest purchases.
      const recent = paid.slice(0, 5).map((order) => ({
        name: order.customerName,
        product: order.items[0]?.name
          ? `${order.items[0].name}${order.items.length > 1 ? ` +${order.items.length - 1} more` : ''}`
          : 'Order',
        amount: order.total,
        at: order.ms,
      }))

      // Where orders are delivered.
      const places = new Map<string, number>()
      for (const order of paid) {
        if (order.place) places.set(order.place, (places.get(order.place) || 0) + 1)
      }
      const placeTotal = Array.from(places.values()).reduce((a, b) => a + b, 0)
      const locations = Array.from(places.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([place, count]) => ({
          place,
          count,
          share: placeTotal ? Math.round((count / placeTotal) * 100) : 0,
        }))

      // Best-selling products, with the stock left.
      const sales = new Map<string, { name: string; imageUrl: string; price: number; sold: number }>()
      for (const order of paid) {
        for (const line of order.items) {
          if (!line.productId) continue
          const row = sales.get(line.productId) || {
            name: String(line.name || 'Product'),
            imageUrl: String(line.imageUrl || ''),
            price: Number(line.unitPrice) || 0,
            sold: 0,
          }
          row.sold += Number(line.quantity) || 0
          sales.set(line.productId, row)
        }
      }
      const topIds = Array.from(sales.entries())
        .sort((a, b) => b[1].sold - a[1].sold)
        .slice(0, 5)
      const productDocs = topIds.length
        ? await db.getAll(...topIds.map(([id]) => db.collection('products').doc(id)))
        : []
      const products = topIds.map(([id, row], index) => {
        const stock = productDocs[index]?.data()?.stock
        return {
          id,
          ...row,
          stock: typeof stock === 'number' ? stock : null,
        }
      })

      res.setHeader('Cache-Control', 'no-store')

      return res.status(200).json({
        currency: 'NGN',
        generatedAt: now.getTime(),
        // Figures use the latest 1000 orders; flag it if there are more.
        partial: ordersCount.data().count > ordersSnap.size,
        revenue: {
          total: paid.reduce((sum, order) => sum + order.total, 0),
          commission: paid.reduce((sum, order) => sum + order.commission, 0),
          thisMonth: revenueThis,
          lastMonth: revenueLast,
          change: pct(revenueThis, revenueLast),
          monthly,
        },
        customers: {
          registered: profilesCount.data().count,
          buyers,
          returning,
          firstTime: Math.max(0, buyers - returning),
        },
        orders: {
          total: ordersCount.data().count,
          paid: paid.length,
          thisMonth: ordersThis,
          lastMonth: ordersLast,
          change: pct(ordersThis, ordersLast),
          trend: ordersTrend,
        },
        recent,
        locations,
        salesDaily,
        products,
      })
    }

    // GET ?thread=<id>: any dispute conversation.
    if (req.method === 'GET' && typeof req.query.thread === 'string') {
      return res.status(200).json({
        messages: await readDisputeThread(db, req.query.thread.trim()),
      })
    }

    // GET: Load marketplace administration data.
    if (req.method === 'GET') {
      await releaseDuePayouts(db)

      const [
        storesSnapshot,
        profilesSnapshot,
        ordersSnapshot,
        sellerOrdersSnapshot,
        transactionsSnapshot,
        refundsSnapshot,
        disputesSnapshot,
        settingsSnapshot,
        verificationsSnapshot,
      ] = await Promise.all([
        db.collection('stores').limit(200).get(),
        db.collection('profiles').limit(200).get(),
        db.collection('orders').limit(200).get(),
        db.collection('sellerOrders').limit(200).get(),
        db.collection('transactions').limit(200).get(),
        db.collection('refunds').limit(200).get(),
        db.collection('disputes').limit(200).get(),
        db.collection('settings').doc('marketplace').get(),
        db.collection('sellerVerifications').limit(200).get(),
      ])

      const serialize = (snapshot: FirebaseFirestore.QuerySnapshot) =>
        snapshot.docs.map((document) => ({
          id: document.id,
          ...(plain(document.data()) as Record<string, unknown>),
        }))

      return res.status(200).json({
        stores: serialize(storesSnapshot),
        profiles: serialize(profilesSnapshot),
        orders: serialize(ordersSnapshot),
        sellerOrders: serialize(sellerOrdersSnapshot),
        transactions: serialize(transactionsSnapshot),
        refunds: serialize(refundsSnapshot),
        disputes: serialize(disputesSnapshot),
        sellerVerifications: serialize(verificationsSnapshot),
        settings: settingsSnapshot.exists
          ? settingsSnapshot.data()
          : { commissionPercent: 10 },
      })
    }

    // PATCH: Update marketplace settings or management records.
    if (req.method === 'PATCH') {
      const body = req.body ?? {}
      const { commissionPercent } = body
      let { action, id, status } = body

      // The admin screen sends short action names; map them here.
      if (action === 'commission') action = 'set-commission'

      if (action === 'storeStatus') {
        action = 'update-store-status'
        id = body.storeId ?? id
      }

      if (action === 'caseStatus') {
        action =
          body.caseType === 'dispute'
            ? 'update-dispute-status'
            : 'update-refund-status'
        id = body.caseId ?? id
      }

      // Remove a store: hidden everywhere, but all records are kept.
      if (action === 'store-remove') {
        const storeId = body.storeId
        const reason =
          typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : ''

        if (typeof storeId !== 'string' || !storeId.trim()) {
          return sendError(res, 400, 'A store is required')
        }

        if (reason.length < 5) {
          return sendError(res, 400, 'Please give a reason (at least 5 characters)')
        }

        const storeRef = db.collection('stores').doc(storeId)
        const storeSnap = await storeRef.get()

        if (!storeSnap.exists) return sendError(res, 404, 'Store not found')

        const storeName = String(storeSnap.data()?.name || storeId)

        const sellerOrders = await db
          .collection('sellerOrders')
          .where('sellerId', '==', storeId)
          .limit(500)
          .get()

        // Money not yet paid out to this seller.
        const open = sellerOrders.docs.filter((item) => {
          const data = item.data()
          const payout = data.payoutStatus || (data.paymentStatus === 'Paid' ? 'Held' : '')

          return ['Held', 'Disputed', 'Released'].includes(payout)
        })

        if (open.length > 0 && body.force !== true) {
          return res.status(409).json({
            error: `This store still has ${open.length} payout(s) that are held, disputed or waiting to be paid. Removing the store does not pay or refund them.`,
            needsConfirm: true,
            openPayouts: open.length,
          })
        }

        // Stop held money from being released automatically to a removed store.
        const batch = db.batch()

        for (const item of open) {
          if ((item.data().payoutStatus || 'Held') === 'Held') {
            batch.update(item.ref, {
              autoReleaseAt: FieldValue.delete(),
              holdReason: 'Store removed by administrator',
              updatedAt: FieldValue.serverTimestamp(),
            })
          }
        }

        const products = await db
          .collection('products')
          .where('storeId', '==', storeId)
          .limit(450)
          .get()

        for (const product of products.docs) {
          const data = product.data()

          if (data.removedWithStore === true) continue

          batch.update(product.ref, {
            statusBeforeRemoval: data.status || 'Pending',
            status: 'Suspended',
            removedWithStore: true,
          })
        }

        batch.update(storeRef, {
          status: 'Removed',
          verified: false,
          removedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        })

        await batch.commit()

        await audit('store-remove', storeId, storeName, reason, {
          openPayouts: open.length,
        })

        return res.status(200).json({ success: true })
      }

      // Bring a removed store back, with its products.
      if (action === 'store-restore') {
        const storeId = body.storeId

        if (typeof storeId !== 'string' || !storeId.trim()) {
          return sendError(res, 400, 'A store is required')
        }

        const storeRef = db.collection('stores').doc(storeId)
        const storeSnap = await storeRef.get()

        if (!storeSnap.exists) return sendError(res, 404, 'Store not found')

        if (storeSnap.data()?.status !== 'Removed') {
          return sendError(res, 400, 'This store has not been removed')
        }

        await restoreProducts(storeId)

        await storeRef.update({
          status: 'Suspended',
          updatedAt: FieldValue.serverTimestamp(),
        })

        await audit('store-restore', storeId, String(storeSnap.data()?.name || storeId), 'Restored (set to Suspended; reactivate when ready)')

        return res.status(200).json({ success: true })
      }

      // Permanently delete a store that has never had an order.
      if (action === 'store-delete') {
        const storeId = body.storeId
        const confirmName = typeof body.confirmName === 'string' ? body.confirmName.trim() : ''
        const reason =
          typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : ''

        if (typeof storeId !== 'string' || !storeId.trim()) {
          return sendError(res, 400, 'A store is required')
        }

        const storeRef = db.collection('stores').doc(storeId)
        const storeSnap = await storeRef.get()

        if (!storeSnap.exists) return sendError(res, 404, 'Store not found')

        const storeName = String(storeSnap.data()?.name || storeId)

        if (confirmName.toLowerCase() !== storeName.toLowerCase()) {
          return sendError(res, 400, 'Type the exact store name to confirm')
        }

        const history = await db
          .collection('sellerOrders')
          .where('sellerId', '==', storeId)
          .limit(1)
          .get()

        if (!history.empty) {
          return sendError(
            res,
            409,
            'This store has order history, so it can only be removed, not deleted.',
          )
        }

        const [products, ratings] = await Promise.all([
          db.collection('products').where('storeId', '==', storeId).limit(450).get(),
          db.collection('storeRatings').where('storeId', '==', storeId).limit(450).get(),
        ])

        // Collect image ids before the records are gone.
        const storeData = storeSnap.data() || {}
        const imageIds: string[] = [
          storeData.logoPublicId,
          storeData.coverPublicId,
          ...products.docs.map((item) => item.data().publicId),
        ].filter((id): id is string => typeof id === 'string' && id.trim() !== '')

        const batch = db.batch()

        products.docs.forEach((item) => batch.delete(item.ref))
        ratings.docs.forEach((item) => batch.delete(item.ref))
        batch.delete(db.collection('sellerVerifications').doc(storeId))
        batch.delete(storeRef)

        await batch.commit()

        const images = await deleteCloudinaryImages(imageIds)

        await audit('store-delete', storeId, storeName, reason || 'Deleted permanently', {
          productsDeleted: products.size,
          imagesDeleted: images.deleted,
          imagesFailed: images.failed,
        })

        return res.status(200).json({
          success: true,
          imagesDeleted: images.deleted,
          imagesFailed: images.failed,
        })
      }

      if (action === 'set-require-verified') {
        await db.collection('settings').doc('marketplace').set(
          {
            requireVerifiedSellers: body.value === true,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        )

        return res.status(200).json({ success: true })
      }

      // Approve, reject or revoke a seller's identity check.
      if (action === 'verification-review') {
        const storeId = body.storeId
        const decision = body.decision
        const reason =
          typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : ''

        if (typeof storeId !== 'string' || !storeId.trim()) {
          return sendError(res, 400, 'A store is required')
        }

        if (!['approve', 'reject', 'revoke'].includes(decision)) {
          return sendError(res, 400, 'Unknown decision')
        }

        if (decision !== 'approve' && reason.length < 3) {
          return sendError(res, 400, 'Please give a reason')
        }

        const verificationRef = db.collection('sellerVerifications').doc(storeId)
        const storeRef = db.collection('stores').doc(storeId)

        const [verificationSnap, storeSnap] = await Promise.all([
          verificationRef.get(),
          storeRef.get(),
        ])

        if (!verificationSnap.exists || !storeSnap.exists) {
          return sendError(res, 404, 'Verification record not found')
        }

        if (decision === 'approve') {
          await verificationRef.update({
            status: 'Verified',
            rejectionReason: '',
            verifiedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          })

          await storeRef.update({
            verified: true,
            verifiedAt: FieldValue.serverTimestamp(),
          })
        } else {
          await verificationRef.update({
            status: 'Rejected',
            rejectionReason: reason,
            updatedAt: FieldValue.serverTimestamp(),
          })

          await storeRef.update({ verified: false })
        }

        await notifySeller(
          storeId,
          'Seller verification update',
          decision === 'approve' ? 'Your store is now verified.' : `Your verification was not approved. Reason: ${reason}`,
        )

        return res.status(200).json({ success: true })
      }

      // Money held for a seller order: release it, mark it paid out,
      // hold it again, or cancel it (refund to the buyer).
      // Remove a review and fix the average rating it counted towards.
      if (action === 'delete-review') {
        const kind = body.kind === 'store' ? 'store' : body.kind === 'product' ? 'product' : ''
        const reviewId = typeof body.reviewId === 'string' ? body.reviewId.trim() : ''

        if (!kind || !reviewId || reviewId.length > 200) {
          return sendError(res, 400, 'A review is required')
        }

        const reviewRef = db.collection(kind === 'product' ? 'productReviews' : 'storeRatings').doc(reviewId)

        const outcome = await db.runTransaction(async (tx) => {
          const reviewSnap = await tx.get(reviewRef)

          if (!reviewSnap.exists) return 'NOT_FOUND'

          const review = reviewSnap.data()!
          const targetRef = db
            .collection(kind === 'product' ? 'products' : 'stores')
            .doc(String(kind === 'product' ? review.productId : review.storeId))
          const targetSnap = await tx.get(targetRef)

          if (targetSnap.exists) {
            const count = Math.max(0, (Number(targetSnap.data()?.ratingCount) || 0) - 1)
            const sum = Math.max(0, (Number(targetSnap.data()?.ratingSum) || 0) - (Number(review.rating) || 0))

            tx.update(targetRef, {
              ratingCount: count,
              ratingSum: sum,
              ratingAverage: count > 0 ? Math.round((sum / count) * 10) / 10 : 0,
            })
          }

          tx.delete(reviewRef)

          return 'OK'
        })

        if (outcome !== 'OK') return sendError(res, 404, 'Review not found')

        await audit('delete-review', reviewId, kind, String(body.reason || 'Removed by admin').slice(0, 300), { kind })

        return res.status(200).json({ success: true })
      }

      // Create or update a discount code (the platform pays for discounts).
      if (action === 'discount-save') {
        const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : ''

        if (!/^[A-Z0-9_-]{3,20}$/.test(code)) {
          return sendError(res, 400, 'Code must be 3 to 20 letters, numbers, dash or underscore')
        }

        const type = body.type === 'fixed' ? 'fixed' : body.type === 'percent' ? 'percent' : ''
        const value = Number(body.value)

        if (!type) return sendError(res, 400, 'Choose percent or fixed amount')

        if (type === 'percent' && !(Number.isFinite(value) && value >= 1 && value <= 90)) {
          return sendError(res, 400, 'Percent must be between 1 and 90')
        }

        if (type === 'fixed' && !(Number.isFinite(value) && value >= 50 && value <= 10_000_000)) {
          return sendError(res, 400, 'Fixed amount must be between ₦50 and ₦10,000,000')
        }

        const minOrder = body.minOrder === '' || body.minOrder === undefined ? 0 : Number(body.minOrder)
        const maxUses = body.maxUses === '' || body.maxUses === undefined ? 0 : Number(body.maxUses)

        if (!Number.isFinite(minOrder) || minOrder < 0 || minOrder > 100_000_000) {
          return sendError(res, 400, 'Minimum order is not valid')
        }

        if (!Number.isInteger(maxUses) || maxUses < 0 || maxUses > 1_000_000) {
          return sendError(res, 400, 'Maximum uses must be a whole number (0 means unlimited)')
        }

        let expiresAt: Timestamp | null = null

        if (typeof body.expiresAt === 'string' && body.expiresAt) {
          const when = new Date(`${body.expiresAt}T23:59:59`)

          if (Number.isNaN(when.getTime())) return sendError(res, 400, 'Expiry date is not valid')

          expiresAt = Timestamp.fromDate(when)
        }

        await db.collection('discountCodes').doc(code).set(
          {
            code,
            type,
            value,
            minOrder,
            maxUses,
            oncePerCustomer: body.oncePerCustomer !== false,
            expiresAt,
            active: body.active !== false,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        )

        // New codes start with zero uses; existing codes keep their count.
        await db.collection('discountCodes').doc(code).set({ usedCount: FieldValue.increment(0) }, { merge: true })

        await audit('discount-save', code, code, `${type} ${value}`, { code })

        return res.status(200).json({ success: true })
      }

      if (action === 'dispute-message') {
        const orderId = typeof body.sellerOrderId === 'string' ? body.sellerOrderId.trim() : ''

        if (!orderId || orderId.length > 150) {
          return sendError(res, 400, 'A seller order is required')
        }

        const snap = await db.collection('sellerOrders').doc(orderId).get()
        const order = snap.data()

        if (!snap.exists || !order) return sendError(res, 404, 'Order not found')

        const failure = await addDisputeMessage(db, orderId, order, 'admin', 'Rex Groups', body.text)

        if (failure) return sendError(res, 400, failure)

        await notifyDisputeParties(getAuth(), order, 'admin', String(body.text))

        return res.status(200).json({ success: true })
      }

      // Refund a buyer for one seller order: record it, and optionally send it
      // back through Paystack. Never runs after the seller has been paid out.
      if (action === 'refund-order') {
        const sellerOrderId =
          typeof body.sellerOrderId === 'string' ? body.sellerOrderId.trim() : ''
        const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
        const viaPaystack = body.viaPaystack === true

        if (!sellerOrderId) return sendError(res, 400, 'A seller order is required')

        if (reason.length < 5 || reason.length > 300) {
          return sendError(res, 400, 'Give a reason (5 to 300 characters)')
        }

        const ref = db.collection('sellerOrders').doc(sellerOrderId)

        // Step 1: validate and lock, so a double tap cannot refund twice.
        const reserved = await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref)

          if (!snap.exists) return { error: 'Seller order not found', status: 404 }

          const order = snap.data()!

          if (order.paymentStatus !== 'Paid') {
            return { error: 'Only paid orders can be refunded', status: 400 }
          }

          if (order.payoutStatus === 'Paid Out' || order.payoutStatus === 'Cancelled') {
            return {
              error: 'This order was already paid out or cancelled, so it cannot be refunded here',
              status: 409,
            }
          }

          if (order.payoutTransferStatus === 'Sending') {
            return {
              error: 'The seller payout is being sent right now. Wait a few minutes and try again.',
              status: 409,
            }
          }

          if (order.refundInFlight === true) {
            return { error: 'A refund is already being processed for this order', status: 409 }
          }

          const totalKobo = Math.round(
            (Number(order.total) ||
              (Number(order.subtotal) || 0) + (Number(order.deliveryFee) || 0)) * 100,
          )
          const refundedKobo = Math.round((Number(order.refundedAmount) || 0) * 100)
          const remaining = totalKobo - refundedKobo
          const requested =
            body.amount === undefined || body.amount === ''
              ? remaining
              : Math.round(Number(body.amount) * 100)

          if (!Number.isFinite(requested) || requested < 100 || requested > remaining) {
            return {
              error: `Enter an amount between ₦1 and ₦${(remaining / 100).toLocaleString()}`,
              status: 400,
            }
          }

          tx.update(ref, { refundInFlight: true, updatedAt: FieldValue.serverTimestamp() })

          return { order, amountKobo: requested, totalKobo, refundedKobo }
        })

        if ('error' in reserved) {
          return sendError(res, reserved.status as number, reserved.error as string)
        }

        const { order, amountKobo, totalKobo, refundedKobo } = reserved as {
          order: Record<string, any>
          amountKobo: number
          totalKobo: number
          refundedKobo: number
        }

        // Step 2 (optional): ask Paystack to send the money back.
        let paystackRefundId = ''

        if (viaPaystack) {
          try {
            const secret = process.env.PAYSTACK_SECRET_KEY

            if (!secret) throw new Error('Paystack is not configured on the server')

            const parent = await db.collection('orders').doc(String(order.orderId)).get()
            const reference = parent.data()?.paymentReference

            if (!reference) {
              throw new Error(
                'No Paystack payment reference was found for this order. Refund it manually and record it instead.',
              )
            }

            const response = await fetch('https://api.paystack.co/refund', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${secret}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                transaction: reference,
                amount: amountKobo,
                customer_note: reason,
                merchant_note: `Refund for seller order ${sellerOrderId}`,
              }),
            })

            const result = (await response.json().catch(() => ({}))) as {
              status?: boolean
              message?: string
              data?: { id?: number | string }
            }

            if (!response.ok || result.status !== true) {
              throw new Error(result.message || 'Paystack refused the refund')
            }

            paystackRefundId = String(result.data?.id ?? '')
          } catch (error) {
            await ref.update({ refundInFlight: FieldValue.delete() })

            return sendError(
              res,
              502,
              error instanceof Error ? error.message : 'Paystack refund failed',
            )
          }
        }

        // Step 3: record the refund.
        const amount = amountKobo / 100
        const refundedTotalKobo = refundedKobo + amountKobo
        const full = refundedTotalKobo >= totalKobo

        const patch: Record<string, unknown> = {
          refundedAmount: refundedTotalKobo / 100,
          refundStatus: full ? 'Refunded' : 'Partially refunded',
          refunds: FieldValue.arrayUnion({
            amount,
            mode: viaPaystack ? 'Paystack' : 'Recorded manually',
            reason,
            paystackRefundId,
            by: adminToken.uid,
            atMs: Date.now(),
          }),
          refundInFlight: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        }

        if (viaPaystack && paystackRefundId) {
          // Lets the Paystack webhook find this order when the refund progresses.
          patch.lastPaystackRefundId = paystackRefundId
          patch.refundProviderStatus = 'Requested'
        }

        if (full) {
          patch.payoutStatus = 'Cancelled'
          patch.payoutCancelledAt = FieldValue.serverTimestamp()
          patch.payoutReleaseReason = 'Cancelled: buyer refunded'
          patch.autoReleaseAt = FieldValue.delete()
        } else {
          // A partial refund comes out of the seller's payout.
          patch.sellerNetAmount = Math.max(0, (Number(order.sellerNetAmount) || 0) - amount)
        }

        await ref.update(patch)

        await audit('refund-order', String(order.sellerId || ''), String(order.storeName || ''), reason, {
          sellerOrderId,
          amount,
          mode: viaPaystack ? 'Paystack' : 'Recorded manually',
        })

        // Best-effort notes and emails; never block the refund.
        try {
          const note = `A refund of ₦${amount.toLocaleString()} was issued${full ? '' : ' (partial)'}. ${reason}`

          if (order.disputeReason) {
            await ref.collection('disputeMessages').add({
              role: 'admin',
              authorName: 'Rex Groups',
              text: note,
              createdAt: FieldValue.serverTimestamp(),
            })
          }

          await sendMail(
            String(order.customerEmail || ''),
            'Your refund from Rex Marketplace',
            `Hi ${order.customerName || ''},\n\nWe have refunded ₦${amount.toLocaleString()} for your order from ${order.storeName || 'the seller'}.\n${viaPaystack ? 'It can take a few business days to reach your account.' : 'We will confirm once it reaches your account.'}\n\nReason: ${reason}\n\nRex Groups`,
          )

          if (order.sellerId) {
            const seller = await getAuth().getUser(String(order.sellerId))
            await sendMail(
              seller.email || '',
              'An order was refunded',
              `₦${amount.toLocaleString()} was refunded to the buyer on one of your orders.${full ? ' The payout for this order was cancelled.' : ' Your payout for this order was reduced by that amount.'}\n\nReason: ${reason}`,
            )
          }
        } catch (error) {
          console.error('Refund notification failed:', error)
        }

        return res.status(200).json({ success: true, amount, viaPaystack, full })
      }

      if (action === 'payout') {
        const sellerOrderId = body.sellerOrderId
        const operation = body.operation

        if (typeof sellerOrderId !== 'string' || !sellerOrderId.trim()) {
          return sendError(res, 400, 'A seller order is required')
        }

        const reference =
          typeof body.reference === 'string'
            ? body.reference.trim().slice(0, 120)
            : ''

        const ref = db.collection('sellerOrders').doc(sellerOrderId)

        const outcome = await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref)

          if (!snap.exists) return 'NOT_FOUND'

          const order = snap.data()!
          const current = order.payoutStatus

          if (order.paymentStatus !== 'Paid') return 'NOT_PAID'

          // While Paystack is sending the money, nothing else may touch this payout.
          if (operation !== 'release' && order.payoutTransferStatus === 'Sending') return 'BAD_STATE'

          const base = { updatedAt: FieldValue.serverTimestamp() }

          if (operation === 'release') {
            if (current !== 'Held' && current !== 'Disputed') return 'BAD_STATE'

            tx.update(ref, {
              ...base,
              payoutStatus: 'Released',
              payoutReleasedAt: FieldValue.serverTimestamp(),
              payoutReleaseReason: 'Released by administrator',
            })
          } else if (operation === 'mark-paid') {
            if (current !== 'Released') return 'BAD_STATE'

            tx.update(ref, {
              ...base,
              payoutStatus: 'Paid Out',
              payoutPaidAt: FieldValue.serverTimestamp(),
              payoutReference: reference,
            })
          } else if (operation === 'pay-now') {
            // Handled after this transaction (it talks to Paystack).
            if (current !== 'Released') return 'BAD_STATE'
          } else if (operation === 'hold') {
            if (current !== 'Released' && current !== 'Disputed') {
              return 'BAD_STATE'
            }

            tx.update(ref, {
              ...base,
              payoutStatus: 'Held',
              // Clear the countdown so it is not auto-released again.
              autoReleaseAt: FieldValue.delete(),
            })
          } else if (operation === 'cancel') {
            if (current === 'Paid Out' || current === 'Cancelled') {
              return 'BAD_STATE'
            }

            tx.update(ref, {
              ...base,
              payoutStatus: 'Cancelled',
              payoutCancelledAt: FieldValue.serverTimestamp(),
              payoutReleaseReason: 'Cancelled: buyer refunded',
            })
          } else {
            return 'BAD_OPERATION'
          }

          return 'OK'
        })

        if (outcome === 'NOT_FOUND') return sendError(res, 404, 'Seller order not found')
        if (outcome === 'NOT_PAID') return sendError(res, 400, 'Only paid orders have payouts')
        if (outcome === 'BAD_OPERATION') return sendError(res, 400, 'Unknown payout action')
        if (outcome === 'BAD_STATE') {
          return sendError(res, 409, 'That payout is not in a state where this action applies. Refresh and try again.')
        }

        const payoutNews: Record<string, string> = {
          release: 'Your payment was released for payout.',
          'mark-paid': 'Your payout has been marked as paid.',
          hold: 'Your payment is on hold while Rex Groups reviews the order.',
          cancel: 'Your payout was cancelled because the buyer is being refunded.',
        }

        if (payoutNews[String(operation)]) {
          await notifyOrderSeller(ref, 'Payout update', payoutNews[String(operation)])
        }

        // Releasing (or pressing "Pay via Paystack") sends the money when automatic payouts are on.
        if (operation === 'release' || operation === 'pay-now') {
          if (!autoPayoutsOn()) {
            if (operation === 'pay-now') {
              return sendError(res, 400, 'Automatic payouts are switched off. Pay this seller by hand and mark it paid.')
            }
          } else {
            const outcome = await payOutSellerOrder(db, sellerOrderId)

            return res.status(200).json({ success: true, payout: outcome })
          }
        }

        return res.status(200).json({ success: true })
      }

      if (action === 'set-commission') {
        const percentage = Number(commissionPercent)

        if (
          !Number.isFinite(percentage) ||
          percentage < 0 ||
          percentage > 100
        ) {
          return sendError(res, 400, 'Commission must be between 0 and 100')
        }

        await db.collection('settings').doc('marketplace').set(
          {
            commissionPercent: percentage,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        )

        return res.status(200).json({
          success: true,
          commissionPercent: percentage,
        })
      }

      if (!id || typeof id !== 'string') {
        return sendError(res, 400, 'A valid record ID is required')
      }

      if (action === 'update-store-status') {
        const allowedStatuses = [
          'Approved',
          'Pending',
          'Rejected',
          'Suspended',
        ]

        if (!allowedStatuses.includes(status)) {
          return sendError(res, 400, 'Invalid store status')
        }

        const storeRef = db.collection('stores').doc(id)
        const storeSnapshot = await storeRef.get()

        if (!storeSnapshot.exists) {
          return sendError(res, 404, 'Store not found')
        }

        const previousStatus = storeSnapshot.data()?.status

        await storeRef.update({
          status,
          updatedAt: FieldValue.serverTimestamp(),
        })

        if (previousStatus === 'Removed') {
          await restoreProducts(id)
        }

        if (previousStatus !== status) {
          await notifySeller(id, `Your store status is now ${status}`, `Rex Groups changed your store status to ${status}.`)
        }

        return res.status(200).json({ success: true })
      }

      if (action === 'update-refund-status') {
        const allowedStatuses = [
          'Pending',
          'Requested',
          'Under Review',
          'Approved',
          'Rejected',
          'Processing',
          'Processed',
          'Completed',
          'Failed',
        ]

        if (!allowedStatuses.includes(status)) {
          return sendError(res, 400, 'Invalid refund status')
        }

        const refundRef = db.collection('refunds').doc(id)
        const refundSnapshot = await refundRef.get()

        if (!refundSnapshot.exists) {
          return sendError(res, 404, 'Refund case not found')
        }

        await refundRef.update({
          status,
          updatedAt: FieldValue.serverTimestamp(),
        })

        return res.status(200).json({ success: true })
      }

      if (action === 'update-dispute-status') {
        const allowedStatuses = [
          'Open',
          'Under Review',
          'Evidence Submitted',
          'Resolved',
          'Won',
          'Lost',
          'Rejected',
          'Closed',
        ]

        if (!allowedStatuses.includes(status)) {
          return sendError(res, 400, 'Invalid dispute status')
        }

        const disputeRef = db.collection('disputes').doc(id)
        const disputeSnapshot = await disputeRef.get()

        if (!disputeSnapshot.exists) {
          return sendError(res, 404, 'Dispute case not found')
        }

        await disputeRef.update({
          status,
          updatedAt: FieldValue.serverTimestamp(),
        })

        return res.status(200).json({ success: true })
      }

      return sendError(res, 400, 'Unknown administration action')
    }

    // POST: Create a refund case for an existing order.
    if (req.method === 'POST') {
      const { action, orderId, reason } = req.body ?? {}

      if (action !== 'create-refund' && action !== 'createRefundRequest') {
        return sendError(res, 400, 'Unknown administration action')
      }

      if (
        typeof orderId !== 'string' ||
        !orderId.trim() ||
        typeof reason !== 'string' ||
        !reason.trim()
      ) {
        return sendError(res, 400, 'Order ID and refund reason are required')
      }

      const orderRef = db.collection('orders').doc(orderId)
      const orderSnapshot = await orderRef.get()

      if (!orderSnapshot.exists) {
        return sendError(res, 404, 'Order not found')
      }

      const order = orderSnapshot.data()!

      if (order.paymentStatus !== 'Paid') {
        return sendError(res, 400, 'Only paid orders can have refund cases')
      }

      const existingRefund = await db
        .collection('refunds')
        .where('orderId', '==', orderId)
        .limit(1)
        .get()

      if (!existingRefund.empty) {
        return sendError(res, 409, 'A refund case already exists for this order')
      }

      const refundRef = await db.collection('refunds').add({
        orderId,
        customerId: order.customerId ?? null,
        customerEmail: order.customerEmail ?? null,
        amount: order.total ?? order.subtotal ?? 0,
        currency: order.currency ?? 'NGN',
        reason: reason.trim(),
        status: 'Pending',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      })

      return res.status(201).json({
        success: true,
        refundId: refundRef.id,
      })
    }

    res.setHeader('Allow', 'GET, PATCH, POST')
    return sendError(res, 405, 'Method not allowed')
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'An unexpected error occurred'

    const status =
      message === 'Authentication required' ||
      message === 'Administrator access required' ||
      message === 'Staff access required'
        ? 403
        : 500

    return sendError(res, status, message)
  }
}
