import { createConnection, createServer } from 'node:net'
import { get } from 'node:http'

const loopback = '127.0.0.1'

export function checkPort(port) {
  return new Promise(resolve => {
    const server = createServer(socket => socket.destroy())
    server.once('error', error => resolve({
      id: 'port.' + port, status: 'warn', detail: error.code === 'EADDRINUSE' ? '端口已占用' : '无法检测本机端口',
    }))
    server.listen(port, loopback, () => server.close(() => resolve({ id: 'port.' + port, status: 'pass', detail: '端口可用' })))
  })
}

function checkMinio(port) {
  return new Promise(resolve => {
    const request = get({ hostname: loopback, port, path: '/minio/health/ready', agent: false }, response => {
      resolve(response.statusCode === 200 && (/minio/i.test(response.headers.server ?? '') || !!response.headers['x-amz-request-id']))
      response.destroy()
    })
    const timer = setTimeout(() => request.destroy(), 1500)
    request.once('error', () => resolve(false))
    request.once('close', () => { clearTimeout(timer); resolve(false) })
  })
}

function checkProtocol(id, port) {
  if (id === 'minio') return checkMinio(port)
  return new Promise(resolve => {
    const socket = createConnection({ host: loopback, port })
    const timer = setTimeout(() => socket.destroy(), 1500)
    let reply = ''
    // PostgreSQL SSLRequest only negotiates transport. No startup packet or credentials.
    socket.once('connect', () => socket.write(id === 'postgres' ? Buffer.from('0000000804d2162f', 'hex') : '*1\r\n$4\r\nPING\r\n'))
    socket.on('data', data => {
      reply += data.toString('ascii')
      if (id === 'redis' && reply.length < 128 && !reply.includes('\n')) return
      resolve(id === 'postgres' ? /^[SN]$/.test(reply) : reply === '+PONG\r\n')
      socket.destroy()
    })
    socket.once('error', () => resolve(false))
    socket.once('close', () => { clearTimeout(timer); resolve(false) })
  })
}

async function service(id, endpoint, defaultPort, protocols) {
  let port
  try {
    const url = new URL(endpoint)
    if (!['localhost', loopback].includes(url.hostname) || !protocols.includes(url.protocol)) throw Error()
    port = Number(url.port || (url.protocol === 'http:' ? 80 : defaultPort))
    if (!port) throw Error()
  } catch {
    return { id, status: 'warn', detail: '仅探测本机 IPv4 端点，请检查地址或单独验证远端及 TLS 服务' }
  }
  const ok = await checkProtocol(id, port)
  return { id, status: ok ? 'pass' : 'warn', detail: '本机端口 ' + port + (ok ? ' 协议响应正常' : ' 未收到预期响应，请检查服务、认证和端口') }
}

export function localChecks(env) {
  const minio = env.OBJECT_STORE_TEST_ENDPOINT ?? env.LUMO_TEST_S3_ENDPOINT ?? '127.0.0.1:19000'
  return Promise.all([
    checkPort(3080), checkPort(4173),
    service('postgres', env.LUMO_TEST_PG_DSN ?? 'postgres://127.0.0.1', 5432, ['postgres:', 'postgresql:']),
    service('redis', env.SESSION_LOG_TEST_REDIS ?? env.LUMO_TEST_REDIS_DSN ?? 'redis://127.0.0.1', 6379, ['redis:']),
    service('minio', minio.includes('://') ? minio : 'http://' + minio, 9000, ['http:']),
  ])
}
