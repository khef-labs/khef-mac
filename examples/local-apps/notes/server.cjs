const http = require('node:http')
const port = Number(process.env.PORT || 4311)
http.createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end('<!doctype html><title>Notes</title><h1>Notes board</h1><p>A standalone app without Khef dependencies.</p>')
}).listen(port, '127.0.0.1', () => console.log(`Notes listening on http://127.0.0.1:${port}`))
