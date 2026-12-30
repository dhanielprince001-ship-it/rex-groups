
import {
  initializeApp,
  getApps,
  cert,
} from 'firebase-admin/app'

import { getAuth } from 'firebase-admin/auth'

import {
  getFirestore,
  FieldValue,
  Timestamp,
} from 'firebase-admin/firestore'

import { randomBytes } from 'node:crypto'

import type {
  VercelRequest,
  VercelResponse,
} from '@vercel/node'

// One serverless function for all seller endpoints, so the project stays
// well under Vercel's 12-function limit on the Hobby plan.
// vercel.json rewrites keep the old URLs working:
//   /api/seller-delivery     -> /api/seller?resource=delivery
//   /api/seller-enquiries    -> /api/seller?resource=enquiries
//   /api/seller-orders       -> /api/seller?resource=orders
//   /api/seller-verification -> /api/seller?resource=verification
// Each endpoint keeps its own helpers inside its own scope, so nothing collides.

// ---------- delivery ----------
async function sendSellerMail(to: string, subject: string, text: string) {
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

// Emails a seller about activity on their store. Never throws.
async function notifySeller(sellerId: unknown, subject: string, text: string) {
  if (!sellerId) return

  try {
    const seller = await getAuth().getUser(String(sellerId))
    const site = process.env.APP_BASE_URL || 'https://therexgroups.com'

    await sendSellerMail(seller.email || '', subject, `${text}\n\nSeller dashboard: ${site}/marketplace/seller`)
  } catch (error) {
    console.error('Seller notification failed:', error)
  }
}

function createDeliveryHandler() {
  const MAX_ZONES = 40
  const MAX_FEE = 1_000_000

  function getFirebaseAdmin() {
    if (getApps().length) {
      return getApps()[0]
    }

    const rawCredentials = process.env.FIREBASE_SERVICE_ACCOUNT

    if (!rawCredentials) {
      throw new Error('Firebase credentials are missing')
    }

    return initializeApp({
      credential: cert(JSON.parse(rawCredentials)),
    })
  }

  // Lets an approved seller save their delivery price list.
  // PUT { zones: [{ id?, location, fee }] } replaces the whole list.
  async function handler(
    req: VercelRequest,
    res: VercelResponse,
  ) {
    res.setHeader('Cache-Control', 'no-store')

    if (req.method !== 'PUT') {
      res.setHeader('Allow', 'PUT')

      return res.status(405).json({
        error: 'Method not allowed.',
      })
    }

    try {
      const authorization = req.headers.authorization

      if (!authorization?.startsWith('Bearer ')) {
        return res.status(401).json({
          error: 'Please sign in to continue.',
        })
      }

      const app = getFirebaseAdmin()
      const database = getFirestore(app)

      const decoded = await getAuth(app).verifyIdToken(
        authorization.slice(7),
      )

      const sellerId = decoded.uid
      const storeRef = database.collection('stores').doc(sellerId)
      const storeSnap = await storeRef.get()

      if (!storeSnap.exists || storeSnap.data()?.ownerId !== sellerId) {
        return res.status(403).json({
          error: 'You do not have a store.',
        })
      }

      if (storeSnap.data()?.status !== 'Approved') {
        return res.status(403).json({
          error: 'Your store must be approved before you can set delivery prices.',
        })
      }

      const rawZones = req.body?.zones

      if (!Array.isArray(rawZones) || rawZones.length > MAX_ZONES) {
        return res.status(400).json({
          error: `You can save up to ${MAX_ZONES} delivery locations.`,
        })
      }

      const zones: Array<{ id: string; location: string; fee: number }> = []
      const seenNames = new Set<string>()
      const seenIds = new Set<string>()

      for (const entry of rawZones) {
        const location =
          typeof entry?.location === 'string'
            ? entry.location.trim().replace(/\s+/g, ' ')
            : ''

        const fee = Number(entry?.fee)

        if (location.length < 2 || location.length > 80) {
          return res.status(400).json({
            error: 'Each location needs a name between 2 and 80 characters.',
          })
        }

        if (
          !Number.isFinite(fee) ||
          fee < 0 ||
          fee > MAX_FEE
        ) {
          return res.status(400).json({
            error: `The delivery price for ${location} must be between ₦0 and ₦${MAX_FEE.toLocaleString('en-NG')}.`,
          })
        }

        const key = location.toLowerCase()

        if (seenNames.has(key)) {
          return res.status(400).json({
            error: `${location} is listed more than once.`,
          })
        }

        seenNames.add(key)

        // Keep existing ids so a seller editing a price does not break
        // carts that already picked that location.
        let id =
          typeof entry?.id === 'string' &&
          /^[A-Za-z0-9_-]{1,40}$/.test(entry.id) &&
          !seenIds.has(entry.id)
            ? entry.id
            : randomBytes(8).toString('hex')

        while (seenIds.has(id)) {
          id = randomBytes(8).toString('hex')
        }

        seenIds.add(id)

        zones.push({
          id,
          location,
          fee: Math.round(fee * 100) / 100,
        })
      }

      await storeRef.update({
        deliveryZones: zones,
        deliveryUpdatedAt: FieldValue.serverTimestamp(),
      })

      return res.status(200).json({
        success: true,
        zones,
      })
    } catch (error) {
      console.error('Delivery price save error:', error)

      return res.status(500).json({
        error: 'Unable to save your delivery prices. Please try again.',
      })
    }
  }

  return handler
}

const deliveryHandler = createDeliveryHandler()

// ---------- enquiries ----------
function createEnquiriesHandler() {
  function getFirebaseAdmin() {
    if (getApps().length) {
      return getApps()[0]
    }

    const rawCredentials = process.env.FIREBASE_SERVICE_ACCOUNT

    if (!rawCredentials) {
      throw new Error('Firebase credentials are missing.')
    }

    return initializeApp({
      credential: cert(JSON.parse(rawCredentials)),
    })
  }

  function validText(value: unknown, min: number, max: number) {
    return (
      typeof value === 'string' &&
      value.trim().length >= min &&
      value.trim().length <= max
    )
  }

  function toSeconds(value: unknown): { seconds: number } | null {
    const seconds = (value as { seconds?: unknown } | null)?.seconds

    return typeof seconds === 'number' ? { seconds } : null
  }

  const MAX_ENQUIRIES_PER_STORE = 10

  // Buyer <-> seller enquiries.
  //   POST  buyer sends an enquiry to an approved store
  //   GET   ?role=seller (default) or ?role=buyer lists the caller's enquiries
  //   PATCH seller replies to / closes an enquiry
  async function handler(
    req: VercelRequest,
    res: VercelResponse,
  ) {
    res.setHeader('Cache-Control', 'no-store')

    if (!['GET', 'POST', 'PATCH'].includes(req.method || '')) {
      res.setHeader('Allow', 'GET, POST, PATCH')

      return res.status(405).json({ error: 'Method not allowed.' })
    }

    try {
      const authorization = req.headers.authorization

      if (!authorization?.startsWith('Bearer ')) {
        return res.status(401).json({
          error: 'Please sign in to continue.',
        })
      }

      const app = getFirebaseAdmin()
      const database = getFirestore(app)

      const decodedToken = await getAuth(app).verifyIdToken(
        authorization.slice(7),
      )

      const uid = decodedToken.uid
      const body = req.body || {}
      const enquiries = database.collection('sellerEnquiries')

      // ---------- LIST ----------
      if (req.method === 'GET') {
        const role = req.query.role === 'buyer' ? 'buyer' : 'seller'

        const snapshot = await enquiries
          .where(role === 'buyer' ? 'customerId' : 'sellerId', '==', uid)
          .limit(100)
          .get()

        const items = snapshot.docs
          .map((item) => {
            const data = item.data()

            return {
              id: item.id,
              storeId: data.storeId,
              storeName: data.storeName || 'Store',
              productId: data.productId || '',
              productName: data.productName || '',
              customerName: data.customerName || 'Customer',
              customerEmail: data.customerEmail || '',
              message: data.message || '',
              status: data.status || 'New',
              reply: data.reply || '',
              createdAt: toSeconds(data.createdAt),
              repliedAt: toSeconds(data.repliedAt),
            }
          })
          .sort(
            (a, b) =>
              (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0),
          )

        return res.status(200).json({ success: true, enquiries: items })
      }

      // ---------- SEND (buyer) ----------
      if (req.method === 'POST') {
        const storeId = body.storeId
        const productId = body.productId || ''
        const message = body.message

        if (!validText(storeId, 1, 150)) {
          return res.status(400).json({ error: 'A store is required.' })
        }

        if (!validText(message, 10, 1000)) {
          return res.status(400).json({
            error: 'Your message must be between 10 and 1000 characters.',
          })
        }

        if (typeof productId !== 'string' || productId.length > 150) {
          return res.status(400).json({ error: 'Invalid product.' })
        }

        if (storeId === uid) {
          return res.status(400).json({
            error: 'You cannot send an enquiry to your own store.',
          })
        }

        const storeSnapshot = await database
          .collection('stores')
          .doc(storeId)
          .get()

        const store = storeSnapshot.data()

        if (
          !storeSnapshot.exists ||
          !store ||
          store.status !== 'Approved' ||
          store.ownerId !== storeId
        ) {
          return res.status(400).json({
            error: 'This store is not available for enquiries.',
          })
        }

        let productName = ''

        if (productId) {
          const productSnapshot = await database
            .collection('products')
            .doc(productId)
            .get()

          const product = productSnapshot.data()

          if (
            !productSnapshot.exists ||
            !product ||
            product.ownerId !== storeId
          ) {
            return res.status(400).json({
              error: 'That product does not belong to this store.',
            })
          }

          productName = String(product.name || '')
        }

        const existing = await enquiries
          .where('customerId', '==', uid)
          .where('storeId', '==', storeId)
          .limit(MAX_ENQUIRIES_PER_STORE)
          .get()

        if (existing.size >= MAX_ENQUIRIES_PER_STORE) {
          return res.status(429).json({
            error:
              'You have sent many enquiries to this store. Please wait for a reply.',
          })
        }

        const customerEmail = decodedToken.email || ''

        if (!customerEmail) {
          return res.status(400).json({
            error: 'Your account needs an email address to send enquiries.',
          })
        }

        const ref = await enquiries.add({
          storeId,
          sellerId: storeId,
          storeName: String(store.name || 'Store'),
          productId,
          productName,
          customerId: uid,
          customerName: String(
            decodedToken.name || customerEmail || 'Customer',
          ).slice(0, 120),
          customerEmail,
          message: message.trim(),
          status: 'New',
          reply: '',
          createdAt: FieldValue.serverTimestamp(),
        })

        await notifySeller(
          storeId,
          'New enquiry from a buyer',
          `${productName ? `About: ${productName}\n\n` : ''}${message.trim()}`,
        )

        return res.status(201).json({
          success: true,
          enquiryId: ref.id,
          message: 'Your enquiry has been sent to the seller.',
        })
      }

      // ---------- REPLY / CLOSE (seller) ----------
      const enquiryId = body.enquiryId
      const status = body.status
      const reply = typeof body.reply === 'string' ? body.reply : ''

      if (!validText(enquiryId, 1, 150)) {
        return res.status(400).json({ error: 'An enquiry ID is required.' })
      }

      if (status !== 'Replied' && status !== 'Closed') {
        return res.status(400).json({ error: 'Invalid enquiry status.' })
      }

      if (status === 'Replied' && !validText(reply, 2, 1000)) {
        return res.status(400).json({
          error: 'Your reply must be between 2 and 1000 characters.',
        })
      }

      const enquiryRef = enquiries.doc(enquiryId)
      const enquirySnapshot = await enquiryRef.get()

      if (!enquirySnapshot.exists) {
        return res.status(404).json({ error: 'Enquiry not found.' })
      }

      if (enquirySnapshot.data()!.sellerId !== uid) {
        return res.status(403).json({
          error: 'You cannot update another seller’s enquiry.',
        })
      }

      const update: Record<string, unknown> = {
        status,
        updatedAt: FieldValue.serverTimestamp(),
      }

      if (status === 'Replied') {
        update.reply = reply.trim()
        update.repliedAt = FieldValue.serverTimestamp()
      }

      await enquiryRef.update(update)

      return res.status(200).json({
        success: true,
        message:
          status === 'Replied' ? 'Reply sent.' : 'Enquiry closed.',
      })
    } catch (error) {
      console.error('Seller enquiries API error:', error)

      return res.status(500).json({
        error: 'Unable to process this enquiry request.',
      })
    }
  }

  return handler
}

const enquiriesHandler = createEnquiriesHandler()

// ---------- orders ----------
function createOrdersHandler() {
  function getFirebaseAdmin() {
    if (getApps().length) {
      return getApps()[0]
    }

    const rawCredentials = process.env.FIREBASE_SERVICE_ACCOUNT

    if (!rawCredentials) {
      throw new Error('Firebase credentials are missing.')
    }

    return initializeApp({
      credential: cert(JSON.parse(rawCredentials)),
    })
  }

  function validText(value: unknown, maxLength: number) {
    return (
      typeof value === 'string' &&
      value.trim().length > 0 &&
      value.trim().length <= maxLength
    )
  }

  function toSeconds(value: unknown): { seconds: number } | null {
    const seconds = (value as { seconds?: unknown } | null)?.seconds

    return typeof seconds === 'number' ? { seconds } : null
  }

  const allowedStatuses = [
    'Processing',
    'Shipped',
    'Delivered',
  ]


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


  async function handler(
    req: VercelRequest,
    res: VercelResponse,
  ) {
    res.setHeader('Cache-Control', 'no-store')

    if (req.method !== 'GET' && req.method !== 'PATCH' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, PATCH, POST')

      return res.status(405).json({
        error: 'Method not allowed.',
      })
    }

    try {
      const authorization = req.headers.authorization

      if (!authorization?.startsWith('Bearer ')) {
        return res.status(401).json({
          error: 'Please sign in to continue.',
        })
      }

      const app = getFirebaseAdmin()
      const auth = getAuth(app)
      const database = getFirestore(app)

      const decodedToken = await auth.verifyIdToken(
        authorization.slice(7),
      )

      const sellerId = decodedToken.uid

      // GET ?thread=<id>: dispute conversation for one of this seller's orders.
      if (req.method === 'GET' && typeof req.query.thread === 'string') {
        const threadId = req.query.thread.trim()
        const snap = await database.collection('sellerOrders').doc(threadId).get()

        if (!snap.exists || snap.data()?.sellerId !== sellerId) {
          return res.status(404).json({ error: 'Order not found.' })
        }

        return res.status(200).json({ messages: await readDisputeThread(database, threadId) })
      }

      // POST: seller replies in a dispute conversation.
      if (req.method === 'POST') {
        const postBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
        const orderId = typeof postBody.sellerOrderId === 'string' ? postBody.sellerOrderId.trim() : ''

        if (!orderId || orderId.length > 150) {
          return res.status(400).json({ error: 'A valid order is required.' })
        }

        const snap = await database.collection('sellerOrders').doc(orderId).get()
        const order = snap.data()

        if (!snap.exists || !order || order.sellerId !== sellerId) {
          return res.status(404).json({ error: 'Order not found.' })
        }

        const failure = await addDisputeMessage(
          database, orderId, order, 'seller',
          String(order.storeName || 'Seller'), postBody.text,
        )

        if (failure) return res.status(400).json({ error: failure })

        await notifyDisputeParties(auth, order, 'seller', String(postBody.text))

        return res.status(200).json({ success: true })
      }

      if (req.method === 'GET') {
        const snapshot = await database
          .collection('sellerOrders')
          .where('sellerId', '==', sellerId)
          .limit(100)
          .get()

        const orders = snapshot.docs.map((order) => {
          const data = order.data()

          return {
            id: order.id,
            ...data,
            createdAt: toSeconds(data.createdAt),
            updatedAt: toSeconds(data.updatedAt),
            paidAt: toSeconds(data.paidAt),
            processingAt: toSeconds(data.processingAt),
            shippedAt: toSeconds(data.shippedAt),
            deliveredAt: toSeconds(data.deliveredAt),
          }
        })

        orders.sort((a, b) => {
          const first = a.createdAt?.seconds || 0
          const second = b.createdAt?.seconds || 0

          return second - first
        })

        return res.status(200).json({
          success: true,
          orders,
        })
      }

      const body = req.body || {}

      const sellerOrderId = body.sellerOrderId
      const newStatus = body.status

      const trackingNumber = body.trackingNumber || ''
      const shippingCarrier = body.shippingCarrier || ''

      if (!validText(sellerOrderId, 150)) {
        return res.status(400).json({
          error: 'A valid seller order ID is required.',
        })
      }

      if (
        typeof newStatus !== 'string' ||
        !allowedStatuses.includes(newStatus)
      ) {
        return res.status(400).json({
          error: 'Invalid fulfilment status.',
        })
      }

      if (
        typeof trackingNumber !== 'string' ||
        trackingNumber.length > 100 ||
        typeof shippingCarrier !== 'string' ||
        shippingCarrier.length > 100
      ) {
        return res.status(400).json({
          error: 'Invalid shipping information.',
        })
      }

      const orderRef = database
        .collection('sellerOrders')
        .doc(sellerOrderId)

      const result = await database.runTransaction(
        async (transaction) => {
          const orderSnapshot = await transaction.get(orderRef)

          if (!orderSnapshot.exists) {
            throw new Error('ORDER_NOT_FOUND')
          }

          const order = orderSnapshot.data()!

          if (order.sellerId !== sellerId) {
            throw new Error('NOT_ORDER_OWNER')
          }

          if (order.paymentStatus !== 'Paid') {
            throw new Error('PAYMENT_NOT_CONFIRMED')
          }

          if (order.refundStatus === 'Refunded') {
            throw new Error('ORDER_REFUNDED')
          }

          const currentStatus = order.status

          const validTransition =
            (currentStatus === 'Awaiting Fulfilment' &&
              newStatus === 'Processing') ||
            (currentStatus === 'Processing' &&
              newStatus === 'Shipped') ||
            (currentStatus === 'Shipped' &&
              newStatus === 'Delivered')

          if (!validTransition) {
            throw new Error('INVALID_STATUS_TRANSITION')
          }

          const digitalOrder =
            Array.isArray(order.items) &&
            order.items.length > 0 &&
            order.items.every((item: { isDigital?: boolean }) => item.isDigital === true)

          if (newStatus === 'Shipped' && !digitalOrder && !trackingNumber.trim()) {
            throw new Error('TRACKING_REQUIRED')
          }

          const updateData: Record<string, unknown> = {
            status: newStatus,
            updatedAt: FieldValue.serverTimestamp(),
          }

          if (newStatus === 'Processing') {
            updateData.processingAt = FieldValue.serverTimestamp()
          }

          if (newStatus === 'Shipped') {
            updateData.trackingNumber = trackingNumber.trim()
            updateData.shippingCarrier = shippingCarrier.trim()
            updateData.shippedAt = FieldValue.serverTimestamp()
          }

          if (newStatus === 'Delivered') {
            updateData.deliveredAt = FieldValue.serverTimestamp()

            // Start the buyer's confirmation window. Money stays held until the
            // buyer confirms, reports a problem, or this date passes.
            if (!order.payoutStatus || order.payoutStatus === 'Held') {
              const days = Number(process.env.PAYOUT_AUTO_RELEASE_DAYS) || 3
              updateData.payoutStatus = 'Held'
              updateData.autoReleaseAt = Timestamp.fromMillis(
                Date.now() + days * 86_400_000,
              )
            }
          }

          transaction.update(orderRef, updateData)

          return {
            id: orderSnapshot.id,
            status: newStatus,
            trackingNumber:
              newStatus === 'Shipped'
                ? trackingNumber.trim()
                : order.trackingNumber || '',
          }
        },
      )

      await notifySeller(uid, `Order updated: ${newStatus}`, `You marked an order as ${newStatus}.`)

      // Tell the buyer about shipping / delivery (best effort).
      if (newStatus === 'Processing' || newStatus === 'Shipped' || newStatus === 'Delivered') {
        try {
          const fresh = (await orderRef.get()).data()

          if (fresh?.customerEmail) {
            await sendMail(
              String(fresh.customerEmail),
              newStatus === 'Processing'
                ? 'Your order is being prepared'
                : newStatus === 'Shipped'
                  ? 'Your order has shipped'
                  : 'Your order was marked delivered',
              newStatus === 'Processing'
                ? `${fresh.storeName || 'The seller'} has accepted your order and is getting it ready.\n\nWe will email you again when it ships. Track it in My orders: ${SITE}/marketplace/orders`
                : newStatus === 'Shipped' && fresh.items?.every((item: { isDigital?: boolean }) => item.isDigital === true)
                ? `${fresh.storeName || 'The seller'} has sent your digital order. Check your email, then confirm receipt in My orders: ${SITE}/marketplace/orders`
                : newStatus === 'Shipped'
                ? `Good news! ${fresh.storeName || 'The seller'} has shipped your order.\n\nTracking number: ${fresh.trackingNumber || 'n/a'}${fresh.shippingCarrier ? ` (${fresh.shippingCarrier})` : ''}\n\nWhen it arrives, please confirm receipt in My orders: ${SITE}/marketplace/orders`
                : `${fresh.storeName || 'The seller'} marked your order as delivered.\n\nPlease confirm you received it, or report a problem, in My orders: ${SITE}/marketplace/orders\nIf you do nothing, payment is released to the seller automatically after a few days.`,
            )
          }
        } catch (error) {
          console.error('Buyer notification failed:', error)
        }
      }

      return res.status(200).json({
        success: true,
        message: 'Order updated successfully.',
        order: result,
      })
    } catch (error) {
      if (error instanceof Error) {
        const messages: Record<string, {
          status: number
          message: string
        }> = {
          ORDER_NOT_FOUND: {
            status: 404,
            message: 'Order not found.',
          },
          NOT_ORDER_OWNER: {
            status: 403,
            message: 'You cannot update another seller’s order.',
          },
          PAYMENT_NOT_CONFIRMED: {
            status: 403,
            message: 'This order cannot be processed until payment is confirmed.',
          },
          ORDER_REFUNDED: {
            status: 409,
            message: 'This order was refunded to the buyer, so it cannot be fulfilled.',
          },
          INVALID_STATUS_TRANSITION: {
            status: 400,
            message: 'This order cannot move to that status.',
          },
          TRACKING_REQUIRED: {
            status: 400,
            message: 'Enter a tracking number before marking an order as shipped.',
          },
        }

        const knownError = messages[error.message]

        if (knownError) {
          return res.status(knownError.status).json({
            error: knownError.message,
          })
        }
      }

      console.error('Seller orders API error:', error)

      return res.status(500).json({
        error: 'Unable to process your order request.',
      })
    }
  }

  return handler
}

const ordersHandler = createOrdersHandler()

// ---------- verification ----------
function createVerificationHandler() {
  function getFirebaseAdmin() {
    if (getApps().length) {
      return getApps()[0]
    }

    const rawCredentials = process.env.FIREBASE_SERVICE_ACCOUNT

    if (!rawCredentials) {
      throw new Error('Firebase credentials are missing.')
    }

    return initializeApp({
      credential: cert(JSON.parse(rawCredentials)),
    })
  }

  function words(value: string) {
    return value
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length >= 2)
  }

  // Bank account names are often written "SURNAME FIRSTNAME", so compare the
  // words in any order: at least two words of the seller's name must appear
  // in the name the bank returns.
  function namesMatch(legalName: string, accountName: string) {
    const legal = words(legalName)
    const account = new Set(words(accountName))

    if (legal.length === 0 || account.size === 0) return false

    const hits = legal.filter((word) => account.has(word)).length

    return hits >= Math.min(2, legal.length)
  }

  function maskAccount(accountNumber: string) {
    return `******${accountNumber.slice(-4)}`
  }

  // Seller identity checks.
  //   GET  ?banks=1  -> list of Nigerian banks (for the dropdown)
  //   GET            -> the signed-in seller's own verification status
  //   POST           -> submit bank details; the account name is checked
  //                     against the seller's legal name through Paystack
  async function handler(
    req: VercelRequest,
    res: VercelResponse,
  ) {
    res.setHeader('Cache-Control', 'no-store')

    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST')

      return res.status(405).json({
        error: 'Method not allowed.',
      })
    }

    try {
      const authorization = req.headers.authorization

      if (!authorization?.startsWith('Bearer ')) {
        return res.status(401).json({
          error: 'Please sign in to continue.',
        })
      }

      const app = getFirebaseAdmin()
      const database = getFirestore(app)

      const decoded = await getAuth(app).verifyIdToken(
        authorization.slice(7),
      )

      const sellerId = decoded.uid
      const secret = process.env.PAYSTACK_SECRET_KEY

      if (req.method === 'GET' && req.query.banks) {
        if (!secret) {
          return res.status(200).json({ success: true, banks: [] })
        }

        const response = await fetch(
          'https://api.paystack.co/bank?country=nigeria&perPage=200',
          { headers: { Authorization: `Bearer ${secret}` } },
        )

        const result = (await response.json()) as {
          data?: Array<{ name: string; code: string }>
        }

        const banks = (result.data || [])
          .map((bank) => ({ name: bank.name, code: bank.code }))
          .sort((a, b) => a.name.localeCompare(b.name))

        return res.status(200).json({ success: true, banks })
      }

      const verificationRef = database
        .collection('sellerVerifications')
        .doc(sellerId)

      if (req.method === 'GET') {
        const snap = await verificationRef.get()

        if (!snap.exists) {
          return res.status(200).json({ success: true, verification: null })
        }

        const data = snap.data()!

        // Only a masked account number is ever sent back to the seller.
        return res.status(200).json({
          success: true,
          verification: {
            status: data.status,
            legalName: data.legalName,
            bankName: data.bankName,
            accountMasked: maskAccount(String(data.accountNumber || '')),
            accountName: data.accountName || '',
            nameChecked: data.nameChecked === true,
            rejectionReason: data.rejectionReason || '',
          },
        })
      }

      // POST: submit details
      const storeSnap = await database.collection('stores').doc(sellerId).get()

      if (!storeSnap.exists || storeSnap.data()?.ownerId !== sellerId) {
        return res.status(403).json({
          error: 'You do not have a store.',
        })
      }

      const body = req.body || {}

      const legalName =
        typeof body.legalName === 'string'
          ? body.legalName.trim().replace(/\s+/g, ' ')
          : ''

      const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
      const bankCode = typeof body.bankCode === 'string' ? body.bankCode.trim() : ''
      const bankName = typeof body.bankName === 'string' ? body.bankName.trim() : ''

      const accountNumber =
        typeof body.accountNumber === 'string' ? body.accountNumber.trim() : ''

      const businessRegNumber =
        typeof body.businessRegNumber === 'string'
          ? body.businessRegNumber.trim().slice(0, 40)
          : ''

      if (legalName.length < 5 || legalName.length > 100) {
        return res.status(400).json({
          error: 'Enter your full legal name (as it appears on your bank account).',
        })
      }

      if (!/^\+?[0-9\s-]{8,18}$/.test(phone)) {
        return res.status(400).json({
          error: 'Enter a valid phone number.',
        })
      }

      if (!/^[0-9]{10}$/.test(accountNumber)) {
        return res.status(400).json({
          error: 'A Nigerian bank account number has 10 digits.',
        })
      }

      if (!bankCode || bankName.length < 2) {
        return res.status(400).json({
          error: 'Choose your bank.',
        })
      }

      const existing = await verificationRef.get()

      if (existing.exists && existing.data()?.status === 'Verified') {
        return res.status(409).json({
          error: 'Your store is already verified. Contact Rex Groups to change your details.',
        })
      }

      // The bank itself tells us who owns the account.
      let accountName = ''
      let nameChecked = false

      if (secret) {
        const response = await fetch(
          `https://api.paystack.co/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
          { headers: { Authorization: `Bearer ${secret}` } },
        )

        const result = (await response.json()) as {
          status?: boolean
          data?: { account_name?: string }
        }

        if (!response.ok || !result.status || !result.data?.account_name) {
          return res.status(400).json({
            error: 'We could not find that bank account. Check the bank and account number.',
          })
        }

        accountName = result.data.account_name
        nameChecked = true

        if (!namesMatch(legalName, accountName)) {
          return res.status(400).json({
            error: `The name on that bank account (${accountName}) does not match the legal name you entered. Use the same name as your account.`,
          })
        }
      }

      await verificationRef.set({
        sellerId,
        legalName,
        phone,
        bankCode,
        bankName,
        accountNumber,
        accountName,
        // false means Paystack was not configured, so an admin must check the
        // account name by hand.
        nameChecked,
        businessRegNumber,
        status: 'Pending Review',
        rejectionReason: '',
        submittedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      })

      return res.status(200).json({
        success: true,
        status: 'Pending Review',
        accountName,
        nameChecked,
      })
    } catch (error) {
      console.error('Seller verification error:', error)

      return res.status(500).json({
        error: 'Unable to process your request. Please try again.',
      })
    }
  }

  return handler
}

const verificationHandler = createVerificationHandler()

export default async function sellerRouter(
  req: VercelRequest,
  res: VercelResponse,
) {
  const resource = Array.isArray(req.query.resource)
    ? req.query.resource[0]
    : req.query.resource

  switch (resource) {
    case 'delivery':
      return deliveryHandler(req, res)
    case 'enquiries':
      return enquiriesHandler(req, res)
    case 'orders':
      return ordersHandler(req, res)
    case 'verification':
      return verificationHandler(req, res)
    default:
      res.setHeader('Cache-Control', 'no-store')
      return res.status(404).json({ error: 'Unknown seller endpoint.' })
  }
}
