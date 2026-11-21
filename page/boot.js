(async () => {
  const DEFAULT_PORT = 3487
  let port = DEFAULT_PORT
  let theme = ""
  let service = ""

  try {
    const t = await window.magpie?.ready
    if (t && typeof t.dark === "boolean") theme = t.dark ? "dark" : "light"
  } catch {}

  try {
    const s = window.magpie?.service
    if (typeof s === "string" && s) service = new URL(s, location.href).href
  } catch {}

  try {
    const o = await window.magpie?.options?.get?.()
    if (o && Number.isFinite(Number(o.port)) && Number(o.port) > 0) port = Number(o.port)
  } catch {}

  const base = service || `http://127.0.0.1:${port}/`
  const url = new URL(base)
  if (theme) url.searchParams.set("theme", theme)

  location.replace(url.href)
})().catch(() => {
  const loading = document.getElementById("loading")
  if (loading) loading.innerHTML = '连接测速服务失败，请重试或在浏览器直接打开 <a href="http://127.0.0.1:3487/" target="_blank">http://127.0.0.1:3487/</a>'
})
