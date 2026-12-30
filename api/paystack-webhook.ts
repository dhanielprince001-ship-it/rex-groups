import { createHmac, timingSafeEqual } from 'node:crypto'
import { initializeApp, getApps, cert } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { FieldValue, getFirestore } from 'firebase-admin/firestore'
import type { VercelRequest, VercelResponse } from '@vercel/node'

export const config = { api: { bodyParser: false } }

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

function appInstance() {
  if (getApps().length) return getApps()[0]

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT

  if (!raw) {
    throw new Error('Firebase credentials are missing.')
  }

  return initializeApp({
    credential: cert(JSON.parse(raw)),
  })
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (req.method !== 'POST') {
    return res.status(405).end()
  }

  const webhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET
  const legacySecret = process.env.PAYSTACK_SECRET_KEY

  if (!webhookSecret && !legacySecret) {
    return res.status(503).json({
      error: 'Payment webhook is not configured.',
    })
  }

  try {
    const modernSignature = req.headers['paystack-signature']
    const legacySignature = req.headers['x-paystack-signature']

    const chunks: Buffer[] = []

    for await (const chunk of req) {
      chunks.push(
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
      )
    }

    const rawBody = Buffer.concat(chunks)

    if (!rawBody.length) {
      return res.status(400).send('Missing signed request body.')
    }

    let validSignature = false

    if (
      typeof modernSignature === 'string' &&
      webhookSecret
    ) {
      let timestamp = ''
      const signatures: string[] = []

      for (const part of modernSignature.split(',')) {
        const separator = part.indexOf('=')

        if (separator < 0) continue

        const key = part.slice(0, separator).trim()
        const value = part.slice(separator + 1).trim()

        if (key === 't') timestamp = value

        if (key === 'v1') {
          const colon = value.indexOf(':')

          if (colon >= 0) {
            signatures.push(value.slice(colon + 1))
          }
        }
      }

      const timestampNumber = Number(timestamp)

      if (
        /^[0-9]+$/.test(timestamp) &&
        Math.abs(
          Math.floor(Date.now() / 1000) - timestampNumber,
        ) <= 300
      ) {
        const expected = createHmac('sha512', webhookSecret)
          .update(`${timestamp}.`)
          .update(rawBody)
          .digest()

        validSignature = signatures.some((hex) => {
          if (!/^[0-9a-f]{128}$/.test(hex)) return false

          const received = Buffer.from(hex, 'hex')

          return (
            received.length === expected.length &&
            timingSafeEqual(received, expected)
          )
        })
      }
    } else if (
      typeof legacySignature === 'string' &&
      legacySecret &&
      /^[0-9a-f]{128}$/.test(legacySignature)
    ) {
      const expected = createHmac('sha512', legacySecret)
        .update(rawBody)
        .digest()

      const received = Buffer.from(legacySignature, 'hex')

      validSignature =
        received.length === expected.length &&
        timingSafeEqual(received, expected)
    }

    if (!validSignature) {
      return res.status(401).send('Invalid signature.')
    }

    const event = JSON.parse(rawBody.toString('utf8')) as any
    const payment = event.data || {}

    // Paystack marks every event 'test' or 'live'. Ignore events from the other
    // mode so test activity can never change real orders (or the reverse).
    const keyMode = String(legacySecret || '').startsWith('sk_live_')
      ? 'live'
      : String(legacySecret || '').startsWith('sk_test_')
        ? 'test'
        : ''

    if (keyMode && typeof payment.domain === 'string' && payment.domain !== keyMode) {
      return res.status(200).send('Ignored: event is from a different mode.')
    }
    const db = getFirestore(appInstance())

    // SELLER PAYOUT TRANSFERS (automatic payouts)
    if (
      event.event === 'transfer.success' ||
      event.event === 'transfer.failed' ||
      event.event === 'transfer.reversed'
    ) {
      const reference = String(payment.reference || '')

      if (!reference.startsWith('rex-po-')) {
        return res.status(200).send('Not a marketplace payout.')
      }

      const match = await db
        .collection('sellerOrders')
        .where('payoutTransferReference', '==', reference)
        .limit(1)
        .get()

      if (match.empty) return res.status(200).send('Payout order not found.')

      const doc = match.docs[0]

      // Ignore late events for an order that is already settled.
      if (doc.data().payoutStatus === 'Paid Out' && event.event !== 'transfer.reversed') {
        return res.status(200).send('Already recorded.')
      }

      if (event.event === 'transfer.success') {
        await doc.ref.update({
          payoutStatus: 'Paid Out',
          payoutPaidAt: FieldValue.serverTimestamp(),
          payoutReference: String(payment.transfer_code || reference),
          payoutMethod: 'Paystack transfer',
          payoutTransferStatus: 'Success',
          payoutError: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        })

        await notifySeller(doc.data().sellerId, 'You have been paid', 'Your payout for an order has been sent to your bank account.')
      } else {
        // Failed, or paid then sent back: it needs a person to look at it.
        await doc.ref.update({
          payoutStatus: 'Released',
          payoutTransferStatus: 'Failed',
          payoutError:
            event.event === 'transfer.reversed'
              ? 'Paystack reversed this transfer (the money came back).'
              : `Paystack transfer failed${payment.reason ? `: ${String(payment.reason).slice(0, 120)}` : '.'}`,
          updatedAt: FieldValue.serverTimestamp(),
        })
      }

      return res.status(200).send('Payout recorded.')
    }

    // RECORD PAYMENT DISPUTES
    if (
      event.event === 'charge.dispute.create' ||
      event.event === 'charge.dispute.remind' ||
      event.event === 'charge.dispute.resolve'
    ) {
      const disputeId = String(
        payment.id ||
        payment.dispute_id ||
        payment.reference ||
        '',
      )

      if (!disputeId) {
        return res.status(200).send(
          'Dispute event without ID ignored.',
        )
      }

      const disputeStatus =
        event.event === 'charge.dispute.resolve'
          ? 'Closed'
          : event.event === 'charge.dispute.create'
            ? 'Open'
            : 'Under Review'

      await db.collection('disputes').doc(disputeId).set(
        {
          provider: 'Paystack',
          providerDisputeId: disputeId,
          transactionId: payment.transaction || null,
          reference:
            payment.transaction_reference ||
            payment.reference ||
            '',
          amount:
            typeof payment.amount === 'number'
              ? payment.amount / 100
              : null,
          currency: payment.currency || 'NGN',
          reason:
            payment.reason ||
            payment.message ||
            'Payment dispute',
          status: disputeStatus,
          lastProviderEvent: event.event,
          updatedAt: FieldValue.serverTimestamp(),
          createdAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      )

      return res.status(200).send('Dispute event recorded.')
    }

    // RECORD PAYMENT REFUND EVENTS
    if (
      [
        'refund.pending',
        'refund.processing',
        'refund.processed',
        'refund.failed',
      ].includes(event.event)
    ) {
      const refundId = String(
        payment.id || payment.refund_id || '',
      )

      if (!refundId) {
        return res.status(200).send(
          'Refund event without ID ignored.',
        )
      }

      const statusMap: Record<string, string> = {
        'refund.pending': 'Requested',
        'refund.processing': 'Processing',
        'refund.processed': 'Processed',
        'refund.failed': 'Failed',
      }

      await db.collection('refunds').doc(refundId).set(
        {
          provider: 'Paystack',
          providerRefundId: refundId,
          transactionId: payment.transaction || null,
          reference: payment.transaction_reference || '',
          amount:
            typeof payment.amount === 'number'
              ? payment.amount / 100
              : null,
          currency: payment.currency || 'NGN',
          status: statusMap[event.event],
          lastProviderEvent: event.event,
          updatedAt: FieldValue.serverTimestamp(),
          createdAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      )

      // Mirror Paystack's progress onto the seller order so the buyer sees it.
      try {
        const matches = await db
          .collection('sellerOrders')
          .where('lastPaystackRefundId', '==', refundId)
          .limit(5)
          .get()

        for (const match of matches.docs) {
          await match.ref.update({
            refundProviderStatus: statusMap[event.event],
            refundProviderUpdatedAt: FieldValue.serverTimestamp(),
          })

          if (event.event === 'refund.processed') {
            const order = match.data()

            await sendMail(
              String(order.customerEmail || ''),
              'Your refund has been processed',
              `Hi ${order.customerName || ''},\n\nYour refund for your order from ${order.storeName || 'the seller'} has been processed by our payment provider. It can take a few business days to show in your bank account.\n\nRex Groups`,
            )
          }
        }
      } catch (error) {
        console.error('Refund status sync failed:', error)
      }

      return res.status(200).send('Refund event recorded.')
    }

    // IGNORE EVENTS WE DO NOT HANDLE
    if (event.event !== 'charge.success') {
      return res.status(200).send('Event ignored.')
    }

    const reference = payment.reference

    if (typeof reference !== 'string') {
      return res.status(400).send('Missing reference.')
    }

    const transactionRef = db
      .collection('transactions')
      .doc(reference)

    const transactionSnap = await transactionRef.get()

    if (!transactionSnap.exists) {
      return res.status(200).send('Unknown reference ignored.')
    }

    const transactionData = transactionSnap.data()!

    if (
      payment.status !== 'success' ||
      payment.currency !== 'NGN' ||
      Number(payment.amount) !==
        Number(transactionData.amountKobo)
    ) {
      return res.status(400).send(
        'Payment details did not match.',
      )
    }

    const orderRef = db
      .collection('orders')
      .doc(String(transactionData.orderId))

    let justPaid = false
    let paidSellerOrderIds: string[] = []

    await db.runTransaction(async (tx) => {
      const currentTransaction = await tx.get(transactionRef)
      const orderSnap = await tx.get(orderRef)

      if (!orderSnap.exists) {
        throw new Error('ORDER_NOT_FOUND')
      }

      justPaid = false

      if (
        currentTransaction.data()?.status === 'Success' ||
        orderSnap.data()?.paymentStatus === 'Paid'
      ) {
        return
      }

      const order = orderSnap.data()!

      if (
        Math.round(Number(order.total ?? order.subtotal) * 100) !==
        Number(payment.amount)
      ) {
        throw new Error('ORDER_AMOUNT_MISMATCH')
      }

      const sellerIds = Array.isArray(order.sellerOrderIds)
        ? order.sellerOrderIds
        : []

      const sellerRefs = sellerIds.map((id: string) =>
        db.collection('sellerOrders').doc(id),
      )

      const sellerSnaps = []

      for (const ref of sellerRefs) {
        sellerSnaps.push(await tx.get(ref))
      }

      tx.update(orderRef, {
        paymentStatus: 'Paid',
        status: 'Awaiting Fulfilment',
        paidAt: FieldValue.serverTimestamp(),
        paymentReference: reference,
        updatedAt: FieldValue.serverTimestamp(),
      })

      for (let index = 0; index < sellerRefs.length; index++) {
        if (sellerSnaps[index].exists) {
          tx.update(sellerRefs[index], {
            paymentStatus: 'Paid',
            status: 'Awaiting Fulfilment',
            paidAt: FieldValue.serverTimestamp(),
            paymentReference: reference,
            updatedAt: FieldValue.serverTimestamp(),
          })
        }
      }

      justPaid = true
      paidSellerOrderIds = sellerIds

      tx.update(transactionRef, {
        status: 'Success',
        providerTransactionId: String(payment.id || ''),
        channel: String(payment.channel || ''),
        paidAt: payment.paid_at || null,
        updatedAt: FieldValue.serverTimestamp(),
      })
    })

    // Tell each seller about the new paid order, and send the buyer a receipt
    // (best effort, never blocks the payment).
    if (justPaid) {
      try {
        const auth = getAuth(appInstance())
        const naira = (value: unknown) => `NGN ${Number(value || 0).toLocaleString()}`
        const receiptParts: string[] = []
        let buyerEmail = ''
        let buyerName = ''
        let grandTotal = 0

        for (const id of paidSellerOrderIds) {
          try {
            const snap = await db.collection('sellerOrders').doc(id).get()
            const data = snap.data()

            if (!data) continue

            const items: Array<{ name?: string; quantity?: number; lineTotal?: number }> =
              Array.isArray(data.items) ? data.items : []
            const lines = items
              .map((item) => `- ${item.quantity || 1} x ${item.name || 'Item'} (${naira(item.lineTotal)})`)
              .join('\n')
            const place = data.deliveryLocation ? `\nDelivery to: ${data.deliveryLocation}` : ''

            buyerEmail = buyerEmail || String(data.customerEmail || '')
            buyerName = buyerName || String(data.customerName || '')
            grandTotal += Number(data.total || 0)
            receiptParts.push(
              `${data.storeName || 'Seller'}\n${lines}\nDelivery fee: ${naira(data.deliveryFee)}\nSubtotal: ${naira(data.total)}`,
            )

            if (!data.sellerId) continue

            const seller = await auth.getUser(String(data.sellerId))

            await sendMail(
              seller.email || '',
              `New paid order: ${naira(data.total)}`,
              `You have a new paid order from ${data.customerName || 'a customer'}.\n\n${lines}${place}\nOrder total: ${naira(data.total)}\n\nPlease accept it and ship it promptly. Open your seller dashboard: ${SITE}/marketplace/seller`,
            )
          } catch (error) {
            console.error('Seller notification failed:', error)
          }
        }

        if (buyerEmail && receiptParts.length) {
          await sendMail(
            buyerEmail,
            'Your order is confirmed',
            `Hi ${buyerName || 'there'},\n\nThank you! Your payment was received and your order is confirmed.\n\n${receiptParts.join('\n\n')}\n\nTotal paid: ${naira(grandTotal)}\n\nWe will email you when the seller ships it. Track it any time in My orders: ${SITE}/marketplace/orders\n\nRex Groups`,
          )
        }
      } catch (error) {
        console.error('Order notifications failed:', error)
      }
    }

    return res.status(200).send('Webhook processed.')
  } catch (error) {
    console.error('Paystack webhook error:', error)

    return res.status(500).send(
      'Webhook processing failed.',
    )
  }
}
