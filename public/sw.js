/* Rex Groups service worker.
 * - Pre-saves the app shell and an offline page.
 * - Pages: network first, so people always get the newest version online and a
 *   saved copy when offline.
 * - Built files (/assets/*) and fonts: saved on first use, served instantly after.
 * - Images: saved as people browse (limited), so viewed products still show offline.
 * - NEVER touches /api/, sign-in (/__/), payments or any non-GET request,
 *   so logins, carts, orders and Paystack always go straight to the network.
 * Bump VERSION to force every device to refresh its saved files. */

const VERSION = 'v1'
const SHELL = `rex-shell-${VERSION}`
const ASSETS = `rex-assets-${VERSION}`
const PAGES = `rex-pages-${VERSION}`
const IMAGES = `rex-images-${VERSION}`
const KEEP = [SHELL, ASSETS, PAGES, IMAGES]

const PRECACHE = ['/', '/offline.html', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png']
const MAX_IMAGES = 80
const MAX_PAGES = 25

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('rex-') && !KEEP.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

async function trim(cacheName, max) {
  const cache = await caches.open(cacheName)
  const keys = await cache.keys()
  if (keys.length > max) {
    await Promise.all(keys.slice(0, keys.length - max).map((key) => cache.delete(key)))
  }
}

function isOk(response) {
  return response && (response.ok || response.type === 'opaque')
}

async function networkFirstPage(request) {
  const cache = await caches.open(PAGES)

  try {
    const response = await fetch(request)

    if (response && response.ok) {
      cache.put(request, response.clone())
      trim(PAGES, MAX_PAGES)
    }

    return response
  } catch {
    const saved = await cache.match(request)
    if (saved) return saved

    // Single-page app: any saved page shell can open any route.
    const shell = await caches.match('/', { cacheName: SHELL })
    if (shell) return shell

    return (await caches.match('/offline.html')) || Response.error()
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName)
  const saved = await cache.match(request)
  if (saved) return saved

  const response = await fetch(request)
  if (isOk(response)) cache.put(request, response.clone())
  return response
}

async function staleWhileRevalidate(request, cacheName, max) {
  const cache = await caches.open(cacheName)
  const saved = await cache.match(request)

  const refresh = fetch(request)
    .then((response) => {
      if (isOk(response)) {
        cache.put(request, response.clone())
        if (max) trim(cacheName, max)
      }
      return response
    })
    .catch(() => null)

  return saved || (await refresh) || Response.error()
}

self.addEventListener('fetch', (event) => {
  const { request } = event

  if (request.method !== 'GET') return

  const url = new URL(request.url)
  const sameOrigin = url.origin === self.location.origin

  // Never handle sign-in, API calls or payment pages.
  if (sameOrigin && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__/'))) return
  if (url.hostname.endsWith('paystack.co') || url.hostname.endsWith('paystack.com')) return

  // Page loads (links, refreshes, the installed app opening).
  if (request.mode === 'navigate') {
    if (!sameOrigin) return
    event.respondWith(networkFirstPage(request))
    return
  }

  if (sameOrigin && url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(request, ASSETS))
    return
  }

  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(staleWhileRevalidate(request, ASSETS))
    return
  }

  if (request.destination === 'image') {
    event.respondWith(staleWhileRevalidate(request, IMAGES, MAX_IMAGES))
    return
  }

  if (sameOrigin && (url.pathname.startsWith('/icons/') || url.pathname === '/manifest.webmanifest')) {
    event.respondWith(staleWhileRevalidate(request, SHELL))
  }
})

// Lets the page ask a waiting update to take over.
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting()
})
