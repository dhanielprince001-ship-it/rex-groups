
import {
  initializeApp,
  getApps,
  cert,
} from 'firebase-admin/app'

import {
  getAuth,
} from 'firebase-admin/auth'

import {
  getFirestore,
  FieldValue,
} from 'firebase-admin/firestore'

import type {
  VercelRequest,
  VercelResponse,
} from '@vercel/node'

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

type DeliveryZone = {
  id: string
  location: string
  fee: number
}

// Reads a store's saved delivery price list, ignoring anything malformed.
function readDeliveryZones(value: unknown): DeliveryZone[] {
  if (!Array.isArray(value)) return []

  const zones: DeliveryZone[] = []

  for (const entry of value) {
    if (
      entry &&
      typeof entry.id === 'string' &&
      typeof entry.location === 'string' &&
      typeof entry.fee === 'number' &&
      Number.isFinite(entry.fee) &&
      entry.fee >= 0
    ) {
      zones.push({
        id: entry.id,
        location: entry.location,
        fee: entry.fee,
      })
    }
  }

  return zones
}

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

function validText(value: unknown, maxLength: number) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.trim().length <= maxLength
  )
}

class OrderRuleError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

type DiscountDoc = {
  active?: boolean
  type?: string
  value?: number
  minOrder?: number
  maxUses?: number
  usedCount?: number
  oncePerCustomer?: boolean
  expiresAt?: { toMillis(): number } | null
}

const nairaText = (kobo: number) => `₦${(kobo / 100).toLocaleString()}`

function normalizeCode(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : ''

  return /^[A-Z0-9_-]{3,20}$/.test(code) ? code : ''
}

// Returns the discount in kobo, or throws a friendly error.
function evaluateDiscount(
  data: DiscountDoc | undefined,
  usedByThisCustomer: boolean,
  subtotalKobo: number,
): number {
  if (!data || data.active === false) {
    throw new OrderRuleError(400, 'This discount code is not valid.')
  }

  if (data.expiresAt && data.expiresAt.toMillis() < Date.now()) {
    throw new OrderRuleError(400, 'This discount code has expired.')
  }

  if (
    Number(data.maxUses) > 0 &&
    (Number(data.usedCount) || 0) >= Number(data.maxUses)
  ) {
    throw new OrderRuleError(400, 'This discount code has been fully used.')
  }

  if (data.oncePerCustomer !== false && usedByThisCustomer) {
    throw new OrderRuleError(400, 'You have already used this discount code.')
  }

  const minKobo = Math.round((Number(data.minOrder) || 0) * 100)

  if (subtotalKobo < minKobo) {
    throw new OrderRuleError(400, `Spend at least ${nairaText(minKobo)} on products to use this code.`)
  }

  const value = Number(data.value) || 0

  const discountKobo =
    data.type === 'percent'
      ? Math.floor((subtotalKobo * Math.min(Math.max(value, 0), 90)) / 100)
      : Math.min(Math.round(value * 100), subtotalKobo)

  // The buyer must still pay at least ₦100 for the products.
  if (discountKobo <= 0 || subtotalKobo - discountKobo < 10000) {
    throw new OrderRuleError(400, 'This code cannot be used on this order.')
  }

  return discountKobo
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
) {
  res.setHeader('Cache-Control', 'no-store')

  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Method not allowed',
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

    const uid = decodedToken.uid
    const body = req.body || {}

    // Preview a discount code against the cart (nothing is saved or used up).
    if (body.action === 'preview-discount') {
      const previewItems = Array.isArray(body.items) ? body.items.slice(0, 50) : []
      const code = normalizeCode(body.discountCode)

      if (!code) {
        return res.status(200).json({ valid: false, message: 'Enter a valid discount code.' })
      }

      let subtotalKobo = 0

      for (const entry of previewItems) {
        const quantity = Number(entry?.quantity)

        if (typeof entry?.productId !== 'string' || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
          return res.status(400).json({ error: 'Your cart contains invalid items.' })
        }

        const snap = await database.collection('products').doc(entry.productId).get()
        const data = snap.data()

        if (snap.exists && data?.status === 'Approved' && typeof data.price === 'number') {
          subtotalKobo += Math.round(data.price * 100) * quantity
        }
      }

      try {
        const [codeSnap, useSnap] = await Promise.all([
          database.collection('discountCodes').doc(code).get(),
          database.collection('discountUses').doc(`${code}_${uid}`).get(),
        ])

        const discountKobo = evaluateDiscount(codeSnap.data(), useSnap.exists, subtotalKobo)

        return res.status(200).json({
          valid: true,
          code,
          discount: discountKobo / 100,
          message: `Code applied: you save ${nairaText(discountKobo)}.`,
        })
      } catch (error) {
        if (error instanceof OrderRuleError) {
          return res.status(200).json({ valid: false, message: error.message })
        }

        throw error
      }
    }

    const address = body.shippingAddress

    if (!address || typeof address !== 'object') {
      return res.status(400).json({
        error: 'Delivery information is required.',
      })
    }

    const fullName = address.fullName
    const phone = address.phone
    const country = address.country
    const state = address.state
    const city = address.city
    const streetAddress = address.streetAddress
    const postalCode = address.postalCode || ''

    if (
      !validText(fullName, 120) ||
      !validText(phone, 30) ||
      !validText(country, 100) ||
      !validText(state, 100) ||
      !validText(city, 100) ||
      !validText(streetAddress, 300) ||
      typeof postalCode !== 'string' ||
      postalCode.length > 30
    ) {
      return res.status(400).json({
        error: 'Please provide valid delivery information.',
      })
    }

    const customerEmail =
      decodedToken.email || body.email

    if (
      !validText(customerEmail, 254) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)
    ) {
      return res.status(400).json({
        error: 'A valid customer email is required.',
      })
    }

    if (
      !Array.isArray(body.items) ||
      body.items.length === 0 ||
      body.items.length > 50
    ) {
      return res.status(400).json({
        error: 'Your cart is empty or contains too many items.',
      })
    }

    const requestedItems = body.items
    const seenIds = new Set<string>()

    for (const item of requestedItems) {
      if (
        !item ||
        typeof item.productId !== 'string' ||
        !item.productId.trim() ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1 ||
        item.quantity > 20 ||
        seenIds.has(item.productId)
      ) {
        return res.status(400).json({
          error: 'Your cart contains invalid items.',
        })
      }

      seenIds.add(item.productId)
    }

    // Read the actual products from Firestore.
    const productSnapshots = await Promise.all(
      requestedItems.map((item: {
        productId: string
        quantity: number
      }) =>
        database
          .collection('products')
          .doc(item.productId)
          .get(),
      ),
    )

    const commissionSettings = await database
      .collection('settings')
      .doc('marketplace')
      .get()

    const configuredCommission =
      commissionSettings.data()?.commissionPercent

    const requireVerified =
      commissionSettings.data()?.requireVerifiedSellers === true

    const commissionPercent =
      typeof configuredCommission === 'number' &&
      Number.isFinite(configuredCommission) &&
      configuredCommission >= 0 &&
      configuredCommission <= 100
        ? configuredCommission
        : 10

    const sellerGroups = new Map<string, {
      sellerId: string
      storeName: string
      items: Array<{
        productId: string
        name: string
        imageUrl: string
        unitPrice: number
        quantity: number
        lineTotal: number
        isDigital: boolean
      }>
      subtotalKobo: number
      deliveryZones: DeliveryZone[]
    }>()

    const deliveryChoices: Record<string, unknown> =
      body.deliveryChoices &&
      typeof body.deliveryChoices === 'object' &&
      !Array.isArray(body.deliveryChoices)
        ? body.deliveryChoices
        : {}

    let totalSubtotalKobo = 0

    for (let index = 0; index < requestedItems.length; index++) {
      const requested = requestedItems[index]
      const productSnapshot = productSnapshots[index]

      if (!productSnapshot.exists) {
        return res.status(400).json({
          error: 'A product in your cart is no longer available.',
        })
      }

      const product = productSnapshot.data()!

      if (
        product.status !== 'Approved' ||
        typeof product.ownerId !== 'string' ||
        product.storeId !== product.ownerId ||
        typeof product.price !== 'number' ||
        !Number.isFinite(product.price) ||
        product.price <= 0 ||
        !validText(product.name, 100)
      ) {
        return res.status(400).json({
          error: 'A product in your cart is currently unavailable.',
        })
      }

      const sellerId = product.ownerId

      const storeSnapshot = await database
        .collection('stores')
        .doc(sellerId)
        .get()

      if (!storeSnapshot.exists) {
        return res.status(400).json({
          error: 'A seller in your cart is unavailable.',
        })
      }

      const store = storeSnapshot.data()!

      if (
        store.ownerId !== sellerId ||
        store.status !== 'Approved'
      ) {
        return res.status(400).json({
          error: 'A seller in your cart is not currently approved.',
        })
      }

      if (requireVerified) {
        // Checked against the private verification record, never against a
        // field the seller could edit themselves.
        const verification = await database
          .collection('sellerVerifications')
          .doc(sellerId)
          .get()

        if (verification.data()?.status !== 'Verified') {
          return res.status(400).json({
            error: `${typeof store.name === 'string' ? store.name : 'A seller'} is not verified yet, so it cannot take orders right now.`,
          })
        }
      }

      const unitPriceKobo = Math.round(product.price * 100)
      const lineTotalKobo =
        unitPriceKobo * requested.quantity

      if (
        !Number.isSafeInteger(unitPriceKobo) ||
        !Number.isSafeInteger(lineTotalKobo)
      ) {
        return res.status(400).json({
          error: 'A product price is invalid.',
        })
      }

      let group = sellerGroups.get(sellerId)

      if (!group) {
        group = {
          sellerId,
          storeName:
            typeof store.name === 'string' && store.name.trim()
              ? store.name
              : 'Store',
          items: [],
          subtotalKobo: 0,
          deliveryZones: readDeliveryZones(store.deliveryZones),
        }

        sellerGroups.set(sellerId, group)
      }

      group.items.push({
        productId: productSnapshot.id,
        name: product.name,
        imageUrl: product.imageUrl || '',
        unitPrice: unitPriceKobo / 100,
        quantity: requested.quantity,
        lineTotal: lineTotalKobo / 100,
        isDigital: product.isDigital === true,
      })

      group.subtotalKobo += lineTotalKobo
      totalSubtotalKobo += lineTotalKobo
    }

    // Discount code (optional): checked now, checked again inside the order transaction.
    const rawCode = typeof body.discountCode === 'string' ? body.discountCode.trim() : ''
    const discountCode = rawCode ? normalizeCode(rawCode) : ''

    if (rawCode && !discountCode) {
      throw new OrderRuleError(400, 'This discount code is not valid.')
    }

    let discountPlan: {
      code: string
      codeRef: FirebaseFirestore.DocumentReference
      useRef: FirebaseFirestore.DocumentReference
      discountKobo: number
    } | null = null

    if (discountCode) {
      const codeRef = database.collection('discountCodes').doc(discountCode)
      const useRef = database.collection('discountUses').doc(`${discountCode}_${uid}`)
      const [codeSnap, useSnap] = await Promise.all([codeRef.get(), useRef.get()])

      discountPlan = {
        code: discountCode,
        codeRef,
        useRef,
        discountKobo: evaluateDiscount(codeSnap.data(), useSnap.exists, totalSubtotalKobo),
      }
    }

    const discountKobo = discountPlan?.discountKobo ?? 0

    // Share the discount between sellers in proportion to what they sell.
    const discountShareByStore = new Map<string, number>()
    {
      let allocated = 0
      const groupList = Array.from(sellerGroups.values())

      groupList.forEach((group, index) => {
        const share =
          index === groupList.length - 1
            ? discountKobo - allocated
            : Math.floor((discountKobo * group.subtotalKobo) / totalSubtotalKobo)

        allocated += share
        discountShareByStore.set(group.sellerId, share)
      })
    }

    const orderRef = database.collection('orders').doc()
    // Writes are collected here and saved together with the stock changes.
    const writes: Array<[FirebaseFirestore.DocumentReference, Record<string, unknown>]> = []
    const batch = {
      set: (ref: FirebaseFirestore.DocumentReference, data: Record<string, unknown>) => {
        writes.push([ref, data])
      },
    }

    // Work out each seller's delivery fee from THEIR saved price list.
    // The browser only says which location was picked; the price always
    // comes from the database, so it cannot be changed by the customer.
    const deliveryByStore = new Map<string, {
      feeKobo: number
      zoneId: string | null
      location: string | null
    }>()

    for (const group of sellerGroups.values()) {
      if (
        group.items.every((item) => item.isDigital) ||
        group.deliveryZones.length === 0
      ) {
        // Digital-only orders, or no delivery prices set: nothing to charge.
        deliveryByStore.set(group.sellerId, {
          feeKobo: 0,
          zoneId: null,
          location: null,
        })
        continue
      }

      const chosenId = deliveryChoices[group.sellerId]

      const zone = group.deliveryZones.find(
        (entry) => entry.id === chosenId,
      )

      if (!zone) {
        return res.status(400).json({
          error: `Please choose a delivery location for ${group.storeName}.`,
        })
      }

      deliveryByStore.set(group.sellerId, {
        feeKobo: Math.round(zone.fee * 100),
        zoneId: zone.id,
        location: zone.location,
      })
    }

    const sellerOrderIds: string[] = []
    const deliveryDetails: Array<{
      sellerId: string
      storeName: string
      location: string | null
      fee: number
    }> = []

    let totalCommissionKobo = 0
    let totalDeliveryKobo = 0

    for (const group of sellerGroups.values()) {
      const sellerOrderRef = database
        .collection('sellerOrders')
        .doc()

      const delivery = deliveryByStore.get(group.sellerId)!

      // Commission is charged on the products only. Delivery is paid
      // to the seller in full.
      const commissionKobo = Math.round(
        group.subtotalKobo * commissionPercent / 100,
      )

      const sellerNetKobo =
        group.subtotalKobo - commissionKobo + delivery.feeKobo

      totalCommissionKobo += commissionKobo
      totalDeliveryKobo += delivery.feeKobo

      deliveryDetails.push({
        sellerId: group.sellerId,
        storeName: group.storeName,
        location: delivery.location,
        fee: delivery.feeKobo / 100,
      })
      sellerOrderIds.push(sellerOrderRef.id)

      batch.set(sellerOrderRef, {
        orderId: orderRef.id,
        sellerOrderId: sellerOrderRef.id,
        customerId: uid,
        customerName: fullName.trim(),
        customerEmail,
        sellerId: group.sellerId,
        storeName: group.storeName,
        items: group.items,
        subtotal: group.subtotalKobo / 100,
        deliveryFee: delivery.feeKobo / 100,
        deliveryZoneId: delivery.zoneId,
        deliveryLocation: delivery.location,
        total: (group.subtotalKobo + delivery.feeKobo - (discountShareByStore.get(group.sellerId) ?? 0)) / 100,
        discountShare: (discountShareByStore.get(group.sellerId) ?? 0) / 100,
        commissionPercent,
        commissionAmount: commissionKobo / 100,
        sellerNetAmount: sellerNetKobo / 100,
        currency: 'NGN',
        status: 'Awaiting Payment',
        paymentStatus: 'Unpaid',
        shippingAddress: {
          fullName: fullName.trim(),
          phone: phone.trim(),
          country: country.trim(),
          state: state.trim(),
          city: city.trim(),
          streetAddress: streetAddress.trim(),
          postalCode: postalCode.trim(),
        },
        createdAt: FieldValue.serverTimestamp(),
      })
    }

    batch.set(orderRef, {
      customerId: uid,
      customerName: fullName.trim(),
      customerEmail,
      items: Array.from(sellerGroups.values()).flatMap(
        (group) => group.items,
      ),
      sellerOrderIds,
      sellerCount: sellerGroups.size,
      subtotal: totalSubtotalKobo / 100,
      deliveryFee: totalDeliveryKobo / 100,
      deliveryDetails,
      total: (totalSubtotalKobo + totalDeliveryKobo - discountKobo) / 100,
      discountCode: discountPlan?.code ?? '',
      discountAmount: discountKobo / 100,
      commissionPercent,
      commissionAmount: totalCommissionKobo / 100,
      currency: 'NGN',
      status: 'Awaiting Payment',
      paymentStatus: 'Unpaid',
      shippingAddress: {
        fullName: fullName.trim(),
        phone: phone.trim(),
        country: country.trim(),
        state: state.trim(),
        city: city.trim(),
        streetAddress: streetAddress.trim(),
        postalCode: postalCode.trim(),
      },
      createdAt: FieldValue.serverTimestamp(),
    })

    // Reserve stock and save the order in ONE all-or-nothing step, so two
    // buyers can never both get the last item.
    const reservedProducts: string[] = []

    await database.runTransaction(async (tx) => {
      reservedProducts.length = 0

      const freshProducts = await Promise.all(
        requestedItems.map((item: { productId: string }) =>
          tx.get(database.collection('products').doc(item.productId)),
        ),
      )

      const codeSnap = discountPlan ? await tx.get(discountPlan.codeRef) : null
      const useSnap = discountPlan ? await tx.get(discountPlan.useRef) : null

      freshProducts.forEach((snap, index) => {
        const data = snap.data()
        const wanted = requestedItems[index].quantity

        if (!snap.exists || data?.status !== 'Approved') {
          throw new OrderRuleError(400, 'A product in your cart is no longer available.')
        }

        if (typeof data.stock === 'number' && data.stock < wanted) {
          throw new OrderRuleError(
            409,
            data.stock <= 0
              ? `${data.name} is out of stock.`
              : `Only ${data.stock} of ${data.name} left in stock.`,
          )
        }
      })

      if (discountPlan) {
        const again = evaluateDiscount(codeSnap?.data(), !!useSnap?.exists, totalSubtotalKobo)

        if (again !== discountPlan.discountKobo) {
          throw new OrderRuleError(400, 'This discount code is no longer available.')
        }
      }

      // All checks passed: now write.
      freshProducts.forEach((snap, index) => {
        const stock = snap.data()?.stock

        if (typeof stock === 'number') {
          tx.update(snap.ref, { stock: stock - requestedItems[index].quantity })
          reservedProducts.push(snap.id)
        }
      })

      if (discountPlan) {
        tx.update(discountPlan.codeRef, { usedCount: FieldValue.increment(1) })
        tx.set(discountPlan.useRef, {
          code: discountPlan.code,
          customerId: uid,
          orderId: orderRef.id,
          createdAt: FieldValue.serverTimestamp(),
        })
      }

      for (const [ref, data] of writes) {
        tx.set(ref, ref.path === orderRef.path ? { ...data, stockReserved: reservedProducts } : data)
      }
    })

    await Promise.all(
      Array.from(sellerGroups.values()).map((group) =>
        notifySeller(
          group.sellerId,
          'New order, waiting for payment',
          `A buyer placed an order:\n${group.items.map((item) => `- ${item.quantity} x ${item.name}`).join('\n')}\n\nDo not send anything yet. We will email you when it is paid.`,
        ),
      ),
    )

    return res.status(201).json({
      success: true,
      orderId: orderRef.id,
      subtotal: totalSubtotalKobo / 100,
      deliveryFee: totalDeliveryKobo / 100,
      discountAmount: discountKobo / 100,
      total: (totalSubtotalKobo + totalDeliveryKobo - discountKobo) / 100,
      commissionAmount: totalCommissionKobo / 100,
      commissionPercent,
      status: 'Awaiting Payment',
    })
  } catch (error) {
    if (error instanceof OrderRuleError) {
      return res.status(error.status).json({ error: error.message })
    }

    console.error('Order creation error:', error)

    return res.status(500).json({
      error: 'Unable to create your order. Please try again.',
    })
  }
}
