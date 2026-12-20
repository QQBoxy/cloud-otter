export function brokerUrl(value: string | undefined) {
  const url = URL.parse(value ?? '')
  if (!url || (url.protocol !== 'wss:' && url.protocol !== 'https:') || url.username || url.password) return null
  url.protocol = 'https:'
  return url.href
}

export async function openBrokerSocket(url: string, token: string, clientId: string, signal: AbortSignal) {
  const upgrade = await fetch(url, {
    headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + token, 'X-Client-ID': clientId },
    redirect: 'manual',
    signal,
  })
  if (!upgrade.webSocket) await upgrade.body?.cancel()
  return upgrade.webSocket
}
