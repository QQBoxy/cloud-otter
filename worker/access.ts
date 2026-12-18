import { createMiddleware } from 'hono/factory'
import { googleAuthorizePath } from '../shared/google-authorization.ts'
import { legacyLedgerPath, pages } from '../shared/pages.ts'
import type { WorkerEnv } from './http.ts'
import { authenticate, unauthorized } from './sessions.ts'

const publicPwaAssets = new Set([
  '/manifest.webmanifest',
  '/service-worker.js',
  '/icons/otter-32.png',
  '/icons/otter-192.png',
  '/icons/otter-512.png',
])

export const requireSession = createMiddleware<WorkerEnv>(async (c, next) => {
  const url = new URL(c.req.url)
  const method = c.req.method
  const path = url.pathname

  if (method === 'POST' && (path === '/oauth/token' || path === '/fulfillment')) return next()

  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && c.req.header('Origin') !== url.origin) {
    return c.json({ error: '請求來源不符。' }, 403)
  }

  if (
    (['GET', 'HEAD'].includes(method) && publicPwaAssets.has(path)) ||
    (method === 'GET' && (path === '/login' || path === '/api/health' ||
      /^\/login-assets\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(path))) ||
    (method === 'POST' && path === '/api/sessions')
  ) {
    return next()
  }

  // Authorization GET validates its OAuth parameters before starting the normal login flow.
  if (method === 'GET' && path === googleAuthorizePath) return next()

  if (await authenticate(c)) return next()

  const isPage = !path.startsWith('/api/') &&
    (path === legacyLedgerPath || pages.some((page) => page.path === path) || c.req.header('Sec-Fetch-Dest') === 'document' ||
      c.req.header('Accept')?.includes('text/html'))
  return method === 'GET' && isPage ? c.redirect('/login') : unauthorized(c)
})
