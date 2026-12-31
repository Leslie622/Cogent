/**
 * 网页抓取与托管搜索共用的 HTTPS CONNECT 代理隧道工具：
 * - 单次专用 HttpsAgent 绑定已建立的 TLS 隧道，规避 Node 22/24 下 agent:false 忽略 createConnection 的问题；
 * - 代理认证头仅发往 CONNECT 握手，绝不转发到目标服务器。
 */
import { request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { effectiveUrlPort } from '../../../node/endpoint-policy'
import { buildProxyAuthHeader } from './proxy'
import { WEB_FETCH_MAX_HEADER_BYTES } from './types'

export function unbracketHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '')
}

export function signalAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  return new Error(typeof reason === 'string' && reason !== '' ? reason : '请求已中止')
}

export function openProxyTunnel(
  target: URL,
  proxyUrl: URL,
  signal: AbortSignal,
  maxHeaderBytes = WEB_FETCH_MAX_HEADER_BYTES
): Promise<TLSSocket> {
  const isProxyHttps = proxyUrl.protocol === 'https:'
  const proxyHost = unbracketHost(proxyUrl.hostname)
  const proxyPort = effectiveUrlPort(proxyUrl)
  const targetPort = effectiveUrlPort(target)
  const targetHost = unbracketHost(target.hostname)
  const authority = `${target.hostname}:${targetPort}`
  const proxyAuth = buildProxyAuthHeader(proxyUrl)
  const requestFn = isProxyHttps ? httpsRequest : httpRequest

  return new Promise<TLSSocket>((resolve, reject) => {
    let settled = false
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const connectReq = requestFn({
      protocol: proxyUrl.protocol,
      hostname: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(proxyAuth !== undefined ? { 'proxy-authorization': proxyAuth } : {})
      },
      agent: false,
      maxHeaderSize: maxHeaderBytes,
      signal,
      ...(isProxyHttps && isIP(proxyHost) === 0 ? { servername: proxyHost } : {})
    })
    const onAbort = (): void => {
      connectReq.destroy(signalAbortError(signal))
      done(() => reject(signalAbortError(signal)))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }
    connectReq.once('error', (error) => done(() => reject(error)))
    connectReq.once('connect', (proxyRes, socket, head) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy()
        done(() => reject(new Error(`代理 CONNECT 返回 HTTP ${proxyRes.statusCode ?? 0}`)))
        return
      }
      if (head.length > 0) socket.unshift(head)
      const tlsSocket = tlsConnect({
        socket,
        host: targetHost,
        ...(isIP(targetHost) === 0 ? { servername: targetHost } : {})
      })
      const abortTls = (): void => { tlsSocket.destroy(signalAbortError(signal)) }
      signal.addEventListener('abort', abortTls, { once: true })
      tlsSocket.once('error', (error: unknown) => {
        signal.removeEventListener('abort', abortTls)
        socket.destroy()
        done(() => reject(error instanceof Error ? error : new Error(String(error))))
      })
      tlsSocket.once('secureConnect', () => {
        signal.removeEventListener('abort', abortTls)
        done(() => resolve(tlsSocket))
      })
    })
    connectReq.end()
  })
}

export function createTunnelHttpsAgent(tlsSocket: TLSSocket): HttpsAgent {
  const agent = new HttpsAgent({ keepAlive: false, maxSockets: 1 })
  agent.createConnection = () => tlsSocket
  return agent
}
