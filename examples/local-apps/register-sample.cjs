const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const root = path.resolve(__dirname, '../..')
const directory = path.resolve(process.env.KHEF_LOCAL_APPS_DIR || path.join(os.homedir(), '.khef', 'local-apps'))
const file = path.join(directory, 'apps.json')
const notes = process.argv.includes('--notes')
const tsx = notes ? null : require.resolve('tsx/cli', { paths: [path.join(root, 'apps/api')] })
fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
const lock = path.join(directory, 'apps.edit.lock')
fs.mkdirSync(lock)
try {
  const apps = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []
  if (!Array.isArray(apps)) throw new Error('apps.json must contain an array')
  const definition = notes
    ? { id: 'notes-board', name: 'Notes board', description: 'A standalone Node app.', executable: process.execPath, args: [path.join(__dirname, 'notes/server.cjs')], cwd: root, url: 'http://127.0.0.1:4311' }
    : { id: 'sample-app', name: 'Sample app', description: 'A small app using Khef styles and an optional API connection.', executable: process.execPath, args: [tsx, path.join(__dirname, 'sample/server.ts')], cwd: root, url: 'http://127.0.0.1:4310', health: 'http://127.0.0.1:4310/health', env: ['KHEF_API_URL'], inherit_theme: true }
  if (apps.some(app => app.id === definition.id)) throw new Error(`${definition.id} is already registered`)
  apps.push(definition)
  const temporary = path.join(directory, `.apps.${process.pid}.tmp`)
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try { fs.writeFileSync(fd, JSON.stringify(apps, null, 2) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(temporary, file)
  const dirFd = fs.openSync(directory, 'r')
  try { fs.fsyncSync(dirFd) } finally { fs.closeSync(dirFd) }
  console.log(`Registered ${definition.name} in ${file}`)
} finally { fs.rmdirSync(lock) }
