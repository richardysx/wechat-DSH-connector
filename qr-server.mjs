import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const PORT = 8899
const BASE = '/home/ubuntu/wechat-bridge'
const QR_PNG = path.join(BASE, 'login-qr.png')
const QR_URL_FILE = path.join(BASE, 'login-url.txt')

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/qr.png')) {
    if (fs.existsSync(QR_PNG)) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
      res.end(fs.readFileSync(QR_PNG))
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('no qr')
    }
    return
  }

  const qrExists = fs.existsSync(QR_PNG)
  let url = ''
  try { if (fs.existsSync(QR_URL_FILE)) url = fs.readFileSync(QR_URL_FILE, 'utf8').trim() } catch {}

  const body = qrExists
    ? `<h3>用手机微信「扫一扫」扫码登录</h3>
<img id="qr" src="/qr.png" style="width:360px;height:360px;background:#fff;padding:10px;border:1px solid #ddd">
${url ? `<p>链接（复制到微信打开也可）:<br><code>${url}</code></p>` : ''}
<p style="color:#888">二维码每 2 秒自动刷新</p>`
    : `<h3>✅ 已登录，桥接运行中</h3><p>无需操作。token 过期后此页面会自动出现二维码。</p>`

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>微信登录</title>
<script>setInterval(function(){var i=document.getElementById("qr");if(i)i.src="/qr.png?t="+Date.now();},2000);</script>
</head>
<body style="text-align:center;font-family:sans-serif;background:#f5f5f5;padding-top:40px">${body}</body></html>`)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`qr-server listening on http://127.0.0.1:${PORT}`)
})
