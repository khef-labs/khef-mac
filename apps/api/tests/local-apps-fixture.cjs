const Fastify = require('fastify')
const cors = require('@fastify/cors')
const routes = require('../dist/routes/local-apps').default
const { LocalApps } = require('../dist/services/local-apps')

async function main() {
  const manager = new LocalApps(process.env.KHEF_LOCAL_APPS_DIR)
  const server = Fastify()
  await server.register(cors, { origin: process.env.CORS_ORIGINS.split(',') })
  await server.register(routes, { prefix: '/api/local-apps', manager })
  await manager.initialize()
  await server.listen({ host: '127.0.0.1', port: 0 })
  console.log(JSON.stringify({ port: server.server.address().port }))
  let closing = false
  async function stop() { if (closing) return; closing = true; await manager.shutdown(); await server.close(); process.exit(0) }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}
main().catch(error => { console.error(error); process.exit(1) })
