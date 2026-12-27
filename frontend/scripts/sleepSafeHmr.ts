import crypto from 'node:crypto'
import type { Plugin } from 'vite'

export const VITE_BOOT_ID_ENDPOINT = '/__lry_vite_boot_id'

/**
 * 仅 dev 生效：防止电脑休眠/唤醒导致 Vite HMR WebSocket 断开后无脑触发 location.reload()。
 *
 * 原理：
 * - Vite dev server 启动时生成唯一 bootId，并暴露 /__lry_vite_boot_id。
 * - 当 @vite/client 断线重连 ping 通后，先核对服务端 bootId：
 *   - 仍是同一个 Vite 进程（系统休眠唤醒）→ 原地重连 HMR WebSocket，不刷新页面、不丢输入框/界面状态；
 *   - Vite 进程确实重启了（bootId 变化）→ 照常执行 location.reload()。
 */
export function patchViteClientForSleepSafeHmr(code: string, bootId: string): string {
  const closeReloadPattern =
    /await waitForSuccessfulPing\(protocol,\s*hostAndPath\);\r?\n\s*location\.reload\(\);/
  if (!closeReloadPattern.test(code)) return code

  let patched = code.replace(
    closeReloadPattern,
    `await waitForSuccessfulPing(protocol, hostAndPath);
      try {
        const __lryBootUrl = \`\${protocol === "wss" ? "https" : "http"}://\${hostAndPath.replace(/\\/$/, "")}${VITE_BOOT_ID_ENDPOINT}\`;
        const __lryBootRes = await fetch(__lryBootUrl, { cache: "no-store" });
        if (__lryBootRes.ok && (await __lryBootRes.text()).trim() === ${JSON.stringify(bootId)}) {
          console.info("[vite] server still alive after sleep/disconnect; reconnecting HMR without reload.");
          socket = setupWebSocket(protocol, hostAndPath);
          return;
        }
      } catch {}
      location.reload();`,
  )

  // 避免多次休眠重连后在 handleMessage("connected") 里累加重复的 ping 定时器
  const connectedPingPattern = /setInterval\(\(\) => \{\r?\n\s*if \(socket\.readyState === socket\.OPEN\) \{/
  if (connectedPingPattern.test(patched)) {
    patched = patched.replace(
      connectedPingPattern,
      `if (globalThis.__lryVitePingTimer) clearInterval(globalThis.__lryVitePingTimer);
      globalThis.__lryVitePingTimer = setInterval(() => {
        if (socket.readyState === socket.OPEN) {`,
    )
  }
  return patched
}

export function sleepSafeHmrPlugin(): Plugin {
  const bootId = crypto.randomUUID()
  return {
    name: 'lry-sleep-safe-hmr',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(VITE_BOOT_ID_ENDPOINT, (_req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(bootId)
      })
    },
    transform(code, id) {
      const normalized = id.replace(/\\/g, '/')
      if (!normalized.endsWith('/vite/dist/client/client.mjs')) return null
      const patched = patchViteClientForSleepSafeHmr(code, bootId)
      return patched === code ? null : { code: patched, map: null }
    },
  }
}
