import { SiteError } from './sites.mjs'

export function checkProxyError(error) {
  if (/ERR_(?:PROXY_|TUNNEL_CONNECTION_FAILED|SOCKS_)/.test(error?.message)) {
    throw new SiteError('代理连接失败，请检查代理地址、端口和服务状态')
  }
}

export function proxyAddress(value) {
  const address = typeof value === 'string' ? value.trim() : ''
  const match = /^(?:(https?|socks5):\/\/)?(\[[a-f\d:.]+\]|[a-z\d._-]+):(\d{1,5})\/?$/i.exec(address)
  if (!match || address.length > 512 || Number(match[3]) < 1 || Number(match[3]) > 65535) {
    throw new SiteError('请填写 HTTP、HTTPS 或 SOCKS5 代理地址和端口，地址中请勿包含账号或密码')
  }
  const [, protocol = 'http', host, port] = match
  try {
    const { hostname } = new URL(`http://${host}`)
    return `${protocol.toLowerCase()}://${hostname}:${Number(port)}`
  } catch {
    throw new SiteError('代理主机地址无效')
  }
}

export function proxySettings(proxy = { mode: 'global' }) {
  if (proxy?.mode === 'global' || proxy?.mode === 'direct') return { mode: proxy.mode }
  if (proxy?.mode === 'custom') return { mode: 'custom', server: proxyAddress(proxy.server) }
  throw new SiteError('代理选项无效')
}

export function proxyServer(proxy, globalProxy) {
  if (proxy.mode === 'direct') return ''
  return proxy.mode === 'custom' ? proxy.server : globalProxy
}

export function proxyArgs(proxy, globalProxy) {
  if (proxy.mode === 'direct') return ['--no-proxy-server']
  const server = proxyServer(proxy, globalProxy)
  return server ? [`--proxy-server=${server}`] : []
}
