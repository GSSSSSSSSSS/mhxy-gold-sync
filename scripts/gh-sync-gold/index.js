// GitHub Actions：每小时同步梦幻西游全服金价到 WorkBuddy 云数据库
// 零第三方依赖，仅用 Node 内置 https；密钥必须从环境变量注入，禁止写入公开仓库
// 环境变量：SYNC_TOKEN（数据库 RPC 密钥）、WB_ACCESS_KEY（云服务 publishableKey）
const https = require('https')

const WB_HOST = 'mp-api.app.workbuddy.host'
const SOURCE_HOST = 'mh.zyungame.com'
const SOURCE_HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; MHXY-Gold-Viewer/1.0)' }

function request(host, path, options) {
  const opts = options || {}
  return new Promise(function (resolve, reject) {
    const req = https.request(
      {
        hostname: host,
        path: path,
        method: opts.method || 'GET',
        headers: opts.headers || {},
        timeout: opts.timeout || 20000,
      },
      function (res) {
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', function (c) { buf += c })
        res.on('end', function () {
          let parsed = null
          try { parsed = JSON.parse(buf) } catch (e) { parsed = buf }
          if (res.statusCode >= 400) {
            reject(new Error(host + ' HTTP ' + res.statusCode + ': ' + String(parsed).slice(0, 300)))
            return
          }
          resolve(parsed)
        })
      }
    )
    req.on('timeout', function () { req.destroy(new Error('timeout: ' + host + path)) })
    req.on('error', reject)
    if (opts.body !== undefined) req.write(JSON.stringify(opts.body))
    req.end()
  })
}

function getSourceJson(path) {
  return request(SOURCE_HOST, path, { headers: SOURCE_HEADERS })
}

function getCloudJson(path, key) {
  return request(WB_HOST, path, {
    headers: { 'x-wb-webapp-access-key': key },
  })
}

function postCloudRpc(fnName, payload, key) {
  return request(WB_HOST, '/.cloud/database/rest/rpc/' + fnName, {
    method: 'POST',
    headers: {
      'x-wb-webapp-access-key': key,
      'Content-Type': 'application/json',
    },
    body: payload,
    timeout: 30000,
  })
}

async function fetchHistory(item) {
  const path = '/api/prices/history?group=' + encodeURIComponent(item.group)
    + '&source_id=' + encodeURIComponent(item.sourceId) + '&granularity=day'
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const payload = await getSourceJson(path)
      if (payload && payload.success) {
        return (payload.points || []).map(function (p) {
          return { day: p.period_start, price: Number(p.price) }
        })
      }
    } catch (e) {
      // retry
    }
    await new Promise(function (r) { setTimeout(r, 300 * (attempt + 1)) })
  }
  return []
}

async function mapLimit(items, limit, worker) {
  const results = {}
  let cursor = 0
  const runners = []
  for (let i = 0; i < Math.min(limit, items.length); i++) {
    runners.push((async function () {
      while (cursor < items.length) {
        const item = items[cursor++]
        try {
          results[item.key] = await worker(item)
        } catch (e) {
          results[item.key] = []
        }
      }
    })())
  }
  await Promise.all(runners)
  return results
}

async function main_handler() {
  const started = Date.now()
  const wbKey = process.env.WB_ACCESS_KEY || ''
  const syncToken = process.env.SYNC_TOKEN || ''
  if (!wbKey || !syncToken) {
    return { ok: false, error: 'Missing WB_ACCESS_KEY or SYNC_TOKEN environment variable' }
  }
  try {
    const latest = await getSourceJson('/api/prices/latest?page=1&page_size=500')
    const quotes = (latest && latest.quotes) || []
    const snapshot = (latest && latest.snapshot) || {}
    const collectedAt = snapshot.collected_at || ''
    if (quotes.length < 100 || !collectedAt) {
      throw new Error('上游快照异常：quotes=' + quotes.length + ', collectedAt=' + collectedAt)
    }

    // 与库内最新采集时间一致则直接跳过，省掉 214 次历史请求
    const existing = await getCloudJson(
      '/.cloud/database/rest/gold_quotes?select=collected_at&order=collected_at.desc&limit=1',
      wbKey
    )
    if (Array.isArray(existing) && existing.length && existing[0].collected_at === collectedAt) {
      return { ok: true, skipped: true, collectedAt: collectedAt, quoteCount: quotes.length }
    }

    const keys = quotes.map(function (q) {
      return {
        key: q.source_group + ':' + q.source_id,
        group: q.source_group,
        sourceId: q.source_id,
      }
    })
    const series = await mapLimit(keys, 8, fetchHistory)

    const byDay = {}
    const historyDaily = []
    Object.keys(series).forEach(function (key) {
      const points = series[key] || []
      const parts = key.split(':')
      if (points.length) {
        historyDaily.push({
          group: parts[0],
          source_id: Number(parts[1]),
          day: points[points.length - 1].day,
          price: points[points.length - 1].price,
        })
      }
      points.forEach(function (pt) {
        if (!byDay[pt.day]) byDay[pt.day] = []
        byDay[pt.day].push(pt.price)
      })
    })

    const index = Object.keys(byDay).sort().map(function (day) {
      const vals = byDay[day]
      const sum = vals.reduce(function (a, b) { return a + b }, 0)
      return { day: day, avg: Number((sum / vals.length).toFixed(2)), count: vals.length }
    })

    const result = await postCloudRpc('sync_gold_snapshot', {
      p_token: syncToken,
      p_collected_at: collectedAt,
      p_snapshot_id: Number(snapshot.id || 0),
      p_quotes: quotes,
      p_index: index,
      p_history: historyDaily,
    }, wbKey)
    return {
      ok: true,
      collectedAt: collectedAt,
      quoteCount: quotes.length,
      indexDays: index.length,
      historyRows: historyDaily.length,
      rpc: result,
      durationMs: Date.now() - started,
    }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err), durationMs: Date.now() - started }
  }
}

exports.main_handler = main_handler

if (require.main === module) {
  main_handler().then(function (r) {
    console.log(JSON.stringify(r, null, 2))
    process.exit(r && r.ok ? 0 : 1)
  })
}
