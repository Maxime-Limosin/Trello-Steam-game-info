const CACHE_TTL_SECONDS = 6 * 60 * 60 // 6h: limits calls to Steam (rate limiting)

const STEAM_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  // Skip the age gate for mature games
  "Cookie": "birthtime=0; lastagecheckage=1-0-1990; mature_content=1; wants_mature_content=1"
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return handleCors()
    }

    const url = new URL(request.url)
    const appId = url.searchParams.get("appId")
    const searchQuery = url.searchParams.get("search")

    if (!appId && !searchQuery)
      return jsonResponse({ error: "Missing appId or search parameter" }, 400)

    if (!appId && searchQuery.trim().length < 5)
      return jsonResponse({ error: "Search query must be at least 5 characters" }, 400)

    if (appId && !/^\d+$/.test(appId))
      return jsonResponse({ error: "Invalid appId" }, 400)

    // Edge cache: same request => no call to Steam
    const cache = caches.default
    const cacheKey = new Request(url.toString(), { method: "GET" })
    const cached = await cache.match(cacheKey)
    if (cached)
      return cached

    try {
      const response = searchQuery
        ? await handleSearchQuery(searchQuery)
        : await handleAppDetails(appId)

      // Only cache successful responses
      if (response.status === 200)
        ctx.waitUntil(cache.put(cacheKey, response.clone()))

      return response
    } catch (err) {
      console.error("Unhandled error:", err && err.stack || err)
      return jsonResponse({ error: String(err && err.message || err) }, 500)
    }
  }
}

/**
 * Fetches a Steam URL and parses JSON safely.
 * Never throws: returns { ok, status, data, error }.
 */
async function fetchSteamJson(steamUrl) {
  let res
  try {
    res = await fetch(steamUrl, { headers: STEAM_HEADERS, redirect: "follow" })
  } catch (err) {
    console.error(`Network error on ${steamUrl}:`, err.message)
    return { ok: false, status: 0, data: null, error: `network: ${err.message}` }
  }

  const text = await res.text()

  if (!res.ok) {
    console.warn(`Steam HTTP ${res.status} on ${steamUrl}: ${text.slice(0, 200)}`)
    return { ok: false, status: res.status, data: null, error: `HTTP ${res.status}` }
  }

  try {
    return { ok: true, status: res.status, data: JSON.parse(text), error: null }
  } catch (err) {
    // Typically: HTML page (rate limit / challenge / age gate) returned with a 200
    const title = (text.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]
    const snippet = text.replace(/\s+/g, " ").slice(0, 200)
    console.warn(`Non-JSON response (HTTP ${res.status}) on ${steamUrl} | final URL: ${res.url} | title: ${title} | ${snippet}`)
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `non-JSON response (HTTP ${res.status})`,
      finalUrl: res.url,
      htmlTitle: title ? title.trim() : null,
      snippet
    }
  }
}

async function handleSearchQuery(searchQuery) {
  const searchUrl = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(searchQuery)}&l=english&cc=US`
  const result = await fetchSteamJson(searchUrl)

  if (!result.ok)
    return jsonResponse({ error: `Steam search failed: ${result.error}` }, 502)

  const items = result.data && result.data.items
  if (!items || items.length === 0)
    return jsonResponse({ error: "Game not found" }, 404)

  const cleanQuery = searchQuery.trim().toLowerCase()
  let match = items.find(item => item.name.toLowerCase() === cleanQuery)

  if (!match) {
    match = items.find(item => {
      const name = item.name.toLowerCase()
      return !name.includes("dlc") && !name.includes("expansion") && !name.includes("soundtrack")
    })
  }

  const exactGame = match || items[0]

  return jsonResponse({
    appId: exactGame.id,
    name: exactGame.name
  })
}

async function handleAppDetails(appId) {
  // allSettled: one failing call doesn't kill the other
  const [storeResult, reviewResult] = await Promise.allSettled([
    fetchSteamJson(`https://store.steampowered.com/api/appdetails?appids=${appId}&cc=us&l=english`),
    // The old store.steampowered.com/appreviews endpoint was shut down by Valve (Oct 2026)
    // and now redirects to the store homepage. New API: IUserReviewsService/GetAppReviews.
    fetchSteamJson(buildReviewsUrl(appId))
  ])

  const store = storeResult.status === "fulfilled" ? storeResult.value : { ok: false, error: String(storeResult.reason) }
  const reviews = reviewResult.status === "fulfilled" ? reviewResult.value : { ok: false, error: String(reviewResult.reason) }

  // WebAPI responses are usually wrapped in { response: {...} }
  const reviewsBody = reviews.ok && reviews.data ? (reviews.data.response || reviews.data) : null

  const payload = {
    store: store.ok && store.data ? store.data[appId] || null : null,
    // Same shape as before (total_reviews, total_positive, ...): no change needed in the front-end
    reviews: reviewsBody ? reviewsBody.query_summary || null : null
  }

  const describe = r => r.htmlTitle !== undefined
    ? { error: r.error, finalUrl: r.finalUrl, htmlTitle: r.htmlTitle, snippet: r.snippet }
    : r.error

  const errors = {}
  if (!store.ok) errors.store = describe(store)
  if (!reviews.ok) errors.reviews = describe(reviews)
  if (Object.keys(errors).length > 0)
    payload.errors = errors

  // Both failed => 502 (not cached), so the front-end can retry later
  const status = !store.ok && !reviews.ok ? 502 : 200
  return jsonResponse(payload, status)
}

function buildReviewsUrl(appId) {
  // Score fields (total_reviews, total_positive...) are only returned on the first page
  // and only when review_type is All (0). No API key required (lower shared rate limit).
  const input = {
    appid: Number(appId),
    review_type: 0,   // All
    num_per_page: 1   // we only need query_summary
  }
  return `https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/?input_json=${encodeURIComponent(JSON.stringify(input))}`
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": status === 200 ? `public, max-age=${CACHE_TTL_SECONDS}` : "no-store"
    }
  })
}

function handleCors() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Max-Age": "86400"
    }
  })
}