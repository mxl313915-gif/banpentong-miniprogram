// 内嵌/本地 PostgreSQL 16 启停（仅开发/测试）。直接调用 initdb / pg_ctl。
//
// 重要：PostgreSQL for Windows 不能从含非 ASCII 字符的路径启动（本项目目录名含中文，
// initdb 会报 invalid byte sequence for encoding "UTF8"）。因此二进制若位于非 ASCII 路径，
// 会自动复制到 ASCII 路径（%LOCALAPPDATA%\bpt-pg16）再运行。数据目录同理使用 ASCII 路径。
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const { execFile, spawn } = require('child_process')
const { promisify } = require('util')
const { Client } = require('pg')

const run = promisify(execFile)
const isAscii = (s) => /^[\x00-\x7F]*$/.test(s)
const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n)

// pg_ctl start 会让后台 postgres 继承管道句柄，execFile 会一直等不到管道关闭；
// 因此用 stdio:'ignore' 的 spawn，只等 pg_ctl 自身退出（-w 已等到服务就绪）。
function runDetached(cmd, args, logFile) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: 'ignore', windowsHide: true })
    p.on('error', reject)
    p.on('exit', (code) => {
      if (code === 0) return resolve()
      let tail = ''
      try { tail = fs.readFileSync(logFile, 'utf8').split('\n').slice(-15).join('\n') } catch (_) {}
      reject(new Error(`pg_ctl start 失败（exit ${code}）\n${tail}`))
    })
  })
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

function resolvePgHome() {
  if (process.env.BPT_PG_HOME) return process.env.BPT_PG_HOME
  const plat = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`
  const pkgNative = path.join(__dirname, '..', '..', 'node_modules', '@embedded-postgres', plat, 'native')
  if (!fs.existsSync(pkgNative)) throw new Error(`未找到内嵌 PostgreSQL（@embedded-postgres/${plat}）。请先 npm install，或设置 BPT_PG_HOME 指向 PostgreSQL 安装目录。`)
  if (isAscii(pkgNative)) return pkgNative
  const base = process.env.LOCALAPPDATA || os.homedir()
  const dst = path.join(base, 'bpt-pg16')
  if (!fs.existsSync(path.join(dst, 'bin', exe('initdb')))) {
    fs.cpSync(pkgNative, dst, { recursive: true })
  }
  return dst
}

function asciiDir(name) {
  const base = process.env.LOCALAPPDATA || os.tmpdir()
  const dir = path.join(base, name)
  if (!isAscii(dir)) throw new Error(`数据目录路径含非 ASCII 字符：${dir}`)
  return dir
}

// opts: { dataDir, port, database, persistent }
async function startEmbedded(opts = {}) {
  const home = resolvePgHome()
  const bin = (n) => path.join(home, 'bin', exe(n))
  const port = opts.port || await freePort()
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'bpt-pg-'))
  if (!isAscii(dataDir)) throw new Error(`数据目录路径含非 ASCII 字符：${dataDir}`)
  const database = opts.database || 'bpt'

  if (!fs.existsSync(path.join(dataDir, 'PG_VERSION'))) {
    const pwfile = path.join(os.tmpdir(), `bpt-pw-${process.pid}-${port}.txt`)
    fs.writeFileSync(pwfile, 'postgres')
    try {
      await run(bin('initdb'), ['-D', dataDir, '-U', 'postgres', '-E', 'UTF8', '--locale=C', '-A', 'scram-sha-256', `--pwfile=${pwfile}`])
    } finally { fs.rmSync(pwfile, { force: true }) }
  }

  const fast = opts.persistent ? [] : ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off']
  const serverOpts = ['-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', 'max_connections=100', ...fast].join(' ')
  const logFile = path.join(dataDir, 'server.log')
  await runDetached(bin('pg_ctl'), ['start', '-w', '-t', '60', '-D', dataDir, '-l', logFile, '-o', serverOpts], logFile)

  const admin = new Client({ host: '127.0.0.1', port, user: 'postgres', password: 'postgres', database: 'postgres' })
  await admin.connect()
  try {
    const ex = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database])
    if (!ex.rowCount) await admin.query(`CREATE DATABASE "${database}"`)
  } finally { await admin.end() }

  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/${database}`,
    port, dataDir,
    async stop() {
      try { await run(bin('pg_ctl'), ['stop', '-m', 'fast', '-w', '-D', dataDir]) } catch (e) { /* 已停止 */ }
      if (!opts.persistent) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
}

module.exports = { startEmbedded, asciiDir }
