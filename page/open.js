async function openPanel() {
  try {
    await window.magpie.ready
    const options = await window.magpie.options.get()
    const base = window.magpie.service || `http://127.0.0.1:${Number(options?.port ?? 37165)}/`
    const url = new URL(base)
    if (!url.pathname.endsWith('/')) url.pathname += '/'
    url.searchParams.set('theme', window.magpie.theme?.dark ? 'dark' : 'light')
    location.replace(url.href)
  } catch {
    document.getElementById('status').textContent = '无法连接插件服务，请从 Magpie 侧边栏打开。'
    document.getElementById('retry').hidden = false
  }
}

document.getElementById('retry').addEventListener('click', openPanel)
openPanel()
