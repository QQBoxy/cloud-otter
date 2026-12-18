import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { and, eq, gt, inArray, isNotNull, lte, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { Hono, type Context } from 'hono'
import { googleAuthorizePath, googleLoginQuery } from '../shared/google-authorization.ts'
import type { WorkerEnv } from './http.ts'
import { googleAccessTable, googleLinkTable } from './schema.ts'
import { authenticate } from './sessions.ts'

export const googleOAuth = new Hono<WorkerEnv>()
const codeAgeMs = 5 * 60_000
const accessAgeSeconds = 3600
const credentialPattern = /^[0-9a-f]{64}$/
const hash = (value: string) => createHash('sha256').update(value).digest()
const tokenHash = (value: string) => hash(value).toString('hex')
const credential = () => randomBytes(32).toString('hex')

export function googleConfig(env: WorkerEnv['Bindings']) {
  const { GOOGLE_HOME_PROJECT_ID: project, GOOGLE_HOME_CLIENT_ID: clientId,
    GOOGLE_HOME_CLIENT_SECRET: secret, GOOGLE_HOME_TEST_USERNAME: testUsername } = env
  const administrators = [env.ADMIN_1_USERNAME, env.ADMIN_2_USERNAME]
  const usernames = administrators.filter((username) => username && (!testUsername || username === testUsername))
  if (!project || !/^[a-z0-9-]+$/.test(project) || !clientId || !secret || !usernames.length) return null
  return {
    clientId, secret, usernames,
    callbacks: [
      'https://oauth-redirect.googleusercontent.com/r/' + project,
      'https://oauth-redirect-sandbox.googleusercontent.com/r/' + project,
    ],
  }
}

function single(fields: URLSearchParams, name: string) {
  const values = fields.getAll(name)
  return values.length === 1 && values[0] ? values[0] : null
}

async function authorize(c: Context<WorkerEnv>) {
  c.header('Referrer-Policy', 'no-referrer')
  const config = googleConfig(c.env)
  if (!config) return c.text('Google Home 帳號綁定尚未啟用。', 503)
  const fields = new URL(c.req.url).searchParams
  const clientId = single(fields, 'client_id')
  const responseType = single(fields, 'response_type')
  const redirectUri = single(fields, 'redirect_uri')
  const state = single(fields, 'state')
  if (clientId !== config.clientId || responseType !== 'code' ||
    !redirectUri || !config.callbacks.includes(redirectUri) || !state || state.length > 4096) {
    return c.text('Google Home 授權資料無效。', 400)
  }
  const query = new URLSearchParams({ client_id: clientId, response_type: responseType, redirect_uri: redirectUri, state })
  if (c.req.method === 'GET' && !(await authenticate(c))) {
    return c.redirect('/login?' + new URLSearchParams({ [googleLoginQuery]: query.toString() }))
  }
  const { username } = c.get('session')
  if (!config.usernames.includes(username)) return c.text('這個帳號無法連結 Google Home 測試燈。', 403)

  if (c.req.method === 'GET') {
    const action = googleAuthorizePath + '?' + query.toString().replaceAll('&', '&amp;')
    // Keep the same-origin form POST's Origin without sharing the authorization URL.
    c.header('Referrer-Policy', 'strict-origin')
    c.header('Content-Security-Policy', "default-src 'none'; form-action 'self' " + new URL(redirectUri).origin + "; frame-ancestors 'none'; base-uri 'none'")
    return c.html(`<!doctype html>
<html lang="zh-Hant-TW">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>連結 Google 帳戶 · 海獺盒子</title>
<main>
  <h1>將海獺盒子帳戶連結至 Google</h1>
  <p>同意後，Google 將獲准讀取與控制海獺盒子的測試燈。</p>
  <form method="post" action="${action}"><button type="submit">同意連結</button></form>
</main>
</html>`)
  }

  const code = credential()
  const now = Date.now()
  const db = drizzle(c.env.DB)
  await db.batch([
    db.delete(googleLinkTable).where(and(isNotNull(googleLinkTable.codeHash), lte(googleLinkTable.codeExpiresAt, now))),
    db.insert(googleLinkTable).values({
      id: randomUUID(), username, clientId, redirectUri,
      codeHash: tokenHash(code), codeExpiresAt: now + codeAgeMs,
    }),
  ])
  const callback = new URL(redirectUri)
  callback.searchParams.set('code', code)
  callback.searchParams.set('state', state)
  return c.redirect(callback.toString(), 303)
}

googleOAuth.get(googleAuthorizePath, authorize)
googleOAuth.post(googleAuthorizePath, authorize)

googleOAuth.post('/oauth/token', async (c) => {
  const config = googleConfig(c.env)
  if (!config) return c.json({ error: 'temporarily_unavailable' }, 503)
  if (c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    return c.json({ error: 'invalid_request' }, 400)
  }
  const fields = new URLSearchParams(await c.req.text())
  const secret = single(fields, 'client_secret')
  if (single(fields, 'client_id') !== config.clientId || !secret || !timingSafeEqual(hash(secret), hash(config.secret))) {
    return c.json({ error: 'invalid_client' }, 400)
  }
  const grant = single(fields, 'grant_type')
  if (grant !== 'authorization_code' && grant !== 'refresh_token') {
    return c.json({ error: 'unsupported_grant_type' }, 400)
  }
  const supplied = single(fields, grant === 'authorization_code' ? 'code' : 'refresh_token')
  if (!supplied || !credentialPattern.test(supplied)) return c.json({ error: 'invalid_grant' }, 400)

  const db = drizzle(c.env.DB)
  const now = Date.now()
  const accessToken = credential()
  const refreshToken = grant === 'authorization_code' ? credential() : supplied
  const refreshHash = tokenHash(refreshToken)
  const client = and(eq(googleLinkTable.clientId, config.clientId), inArray(googleLinkTable.username, config.usernames))
  const issueAccess = db.insert(googleAccessTable).select(db.select({
    tokenHash: sql.param(tokenHash(accessToken)).getSQL().as('issued_token_hash'),
    linkId: googleLinkTable.id,
    expiresAt: sql.param(now + accessAgeSeconds * 1000).getSQL().as('issued_expires_at'),
  }).from(googleLinkTable).where(and(client, eq(googleLinkTable.refreshHash, refreshHash))))
  const removeExpired = db.delete(googleAccessTable).where(lte(googleAccessTable.expiresAt, now))

  let issued: D1Result
  if (grant === 'authorization_code') {
    const redirectUri = single(fields, 'redirect_uri')
    if (!redirectUri || !config.callbacks.includes(redirectUri)) return c.json({ error: 'invalid_grant' }, 400)
    // Only the winning update installs this request's refresh hash. The insert uses that hash in the same transaction.
    const redeem = db.update(googleLinkTable).set({ codeHash: null, refreshHash }).where(and(
      client, eq(googleLinkTable.codeHash, tokenHash(supplied)), eq(googleLinkTable.redirectUri, redirectUri),
      gt(googleLinkTable.codeExpiresAt, now),
    ))
    const [, , result] = await db.batch([removeExpired, redeem, issueAccess])
    issued = result
  } else {
    const [, result] = await db.batch([removeExpired, issueAccess])
    issued = result
  }
  if (!issued.meta.changes) return c.json({ error: 'invalid_grant' }, 400)
  return c.json({
    token_type: 'Bearer', access_token: accessToken, expires_in: accessAgeSeconds,
    ...(grant === 'authorization_code' && { refresh_token: refreshToken }),
  })
})

export function googleBearerHash(header: string | undefined) {
  const token = /^Bearer ([0-9a-f]{64})$/i.exec(header ?? '')?.[1]
  return token ? tokenHash(token) : null
}
