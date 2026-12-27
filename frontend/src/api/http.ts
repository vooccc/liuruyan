/** 无缓存 fetch 封装：供各领域 API 模块共用。 */
export function noStoreFetch(input: RequestInfo | URL, init?: RequestInit) {
  return fetch(input, {
    ...init,
    cache: 'no-store',
    headers: {
      ...(init?.headers || {}),
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    },
  })
}
