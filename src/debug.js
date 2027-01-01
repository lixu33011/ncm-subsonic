import { config } from './config.js'
import { logger } from './logger.js'
import { getCache, refreshLibrary, searchSongs, searchAlbums, searchArtists, searchPlaylists, getSong, getAlbum, getArtist, getPlaylist, getToplist } from './library.js'
// 确保日志拦截器在业务模块之前完成安装。
import './logger.js'
import { ncm, requestContext } from './ncm.js'
import { decodeId } from './mapping.js'

function json(res, status, body) {
  const requestId = requestContext.getStore()?.requestId || '-'
  const bodyText = JSON.stringify(body, null, 2)
  const loggedBody = config.logFullBody ? bodyText : bodyText.slice(0, 4000)
  logger.info(`Debug response body [${requestId}] status=${status} body=${loggedBody}`)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(bodyText)
}

function isLocalRequest(req) {
  const address = req.socket.remoteAddress || ''
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)
}

function parseJsonObject(value, fieldName = 'Query') {
  if (value === undefined || value === null || value === '') return {}
  if (typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value === 'string') {
    let parsed
    try {
      parsed = JSON.parse(value)
    } catch {
      throw new Error(`${fieldName} 必须是 JSON 对象`)
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  }
  throw new Error(`${fieldName} 必须是 JSON 对象`)
}

function parseCount(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : fallback
}

function parseOffset(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : fallback
}

export function debugAccessAllowed(req, url) {
  if (!config.debugPanel) return false
  if (config.debugAllowRemote || isLocalRequest(req)) return true
  if (config.debugToken) {
    const token = url.searchParams.get('token') || req.headers['x-debug-token'] || ''
    return token === config.debugToken
  }
  return false
}

async function runTest(type, params) {
  const started = Date.now()
  const requestId = requestContext.getStore()?.requestId || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const result = { requestId, type, startedAt: new Date().toISOString(), params }
  logger.info(`Debug test start [${requestId}] type=${type} params=${JSON.stringify(params)}`)

  try {
    let data
    switch (type) {
      case 'health': {
        const cache = getCache()
        data = {
          ok: true,
          version: config.version,
          ncmBase: config.ncmBase,
          counts: {
            songs: cache.songs.size,
            albums: cache.albums.size,
            artists: cache.artists.size,
            playlists: cache.playlists.size,
            toplists: cache.toplists.size
          },
          updatedAt: cache.updatedAt
        }
        break
      }
      case 'refresh':
        await refreshLibrary(true)
        data = { refreshed: true, counts: getCache().songs.size }
        break
      case 'searchSongs':
        data = await searchSongs(params.query ?? '', parseCount(params.limit, 10), parseOffset(params.offset))
        break
      case 'searchAlbums':
        data = await searchAlbums(params.query ?? '', parseCount(params.limit, 10), parseOffset(params.offset))
        break
      case 'searchArtists':
        data = await searchArtists(params.query ?? '', parseCount(params.limit, 10), parseOffset(params.offset))
        break
      case 'searchPlaylists':
        data = await searchPlaylists(params.query ?? '', parseCount(params.limit, 10), parseOffset(params.offset))
        break
      case 'songDetail':
        data = await getSong(params.id)
        break
      case 'albumDetail':
        data = await getAlbum(params.id)
        break
      case 'artistDetail':
        data = await getArtist(params.id)
        break
      case 'playlistDetail':
        data = await getPlaylist(params.id)
        break
      case 'toplistDetail':
        data = await getToplist(params.id)
        break
      case 'matchUrl': {
        const ncmId = decodeId(params.id, 'song') || params.id
        const match = await ncm.matchSongUrl(ncmId, params.source || config.matchSource)
        data = { ncmId, url: match.url, raw: match.raw }
        break
      }
      case 'lyric':
        data = await ncm.lyric(decodeId(params.id, 'song') || params.id)
        break
      case 'rawNcm': {
        const path = params.path || '/'
        const query = parseJsonObject(params.query, 'Query')
        data = await ncm.request(path, query)
        break
      }
      default:
        throw new Error(`Unknown test type: ${type}`)
    }

    result.ok = true
    result.durationMs = Date.now() - started
    result.data = data
    logger.info(`Debug test success [${requestId}] type=${type} duration=${result.durationMs}ms dataType=${Array.isArray(data) ? `array[${data.length}]` : typeof data}`)
  } catch (err) {
    result.ok = false
    result.durationMs = Date.now() - started
    result.error = {
      message: err.message,
      code: err.code,
      ncmCode: err.ncmCode,
      ncmData: err.ncmData,
      stack: err.stack
    }
    logger.error(`Debug test failed [${requestId}] type=${type} duration=${result.durationMs}ms: ${err.stack || err.message}`)
  }

  return result
}

export async function handleDebugApi(req, res, url) {
  if (!debugAccessAllowed(req, url)) {
    return json(res, 403, { ok: false, error: 'Debug panel is disabled or remote access is not allowed.' })
  }

  const path = url.pathname

  if (path === '/debug/api/state') {
    const cache = getCache()
    return json(res, 200, {
      ok: true,
      config: {
        version: config.version,
        host: config.host,
        port: config.port,
        ncmBase: config.ncmBase,
        matchSource: config.matchSource || 'auto',
        publicLibrary: config.publicLibrary,
        sync: {
          hotArtists: config.syncHotArtists,
          newAlbums: config.syncNewAlbums,
          newSongs: config.syncNewSongs,
          topPlaylists: config.syncTopPlaylists,
          toplists: config.syncToplists
        },
        debugPanel: config.debugPanel,
        debugAllowRemote: config.debugAllowRemote
      },
      counts: {
        songs: cache.songs.size,
        albums: cache.albums.size,
        artists: cache.artists.size,
        playlists: cache.playlists.size,
        toplists: cache.toplists.size,
        hotArtists: cache.hotArtists.length,
        newAlbums: cache.newAlbums.length,
        newSongs: cache.newSongs.length,
        topPlaylists: cache.topPlaylists.length
      },
      updatedAt: cache.updatedAt,
      logs: logger.getLogs({ limit: 300 })
    })
  }

  if (path === '/debug/api/logs') {
    return json(res, 200, {
      ok: true,
      logs: logger.getLogs({
        level: url.searchParams.get('level') || '',
        limit: Number(url.searchParams.get('limit') || 300),
        after: url.searchParams.get('after') || ''
      })
    })
  }

  if (path === '/debug/api/logs/clear' && req.method === 'POST') {
    logger.clear()
    return json(res, 200, { ok: true })
  }

  if (path === '/debug/api/test' && req.method === 'POST') {
    let body = {}
    try {
      body = JSON.parse(await readBody(req) || '{}')
    } catch (err) {
      return json(res, 400, { ok: false, error: `Invalid JSON: ${err.message}` })
    }
    const result = await runTest(body.type, body.params || {})
    return json(res, result.ok ? 200 : 502, result)
  }

  if (path === '/debug/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    })
    res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, time: new Date().toISOString() })}\n\n`)
    const unsubscribe = logger.subscribe(entry => {
      res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`)
    })
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000)
    req.on('close', () => {
      clearInterval(heartbeat)
      unsubscribe()
    })
    return
  }

  return json(res, 404, { ok: false, error: 'Unknown debug API' })
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', chunk => {
      data += chunk
      if (data.length > 2 * 1024 * 1024) reject(new Error('Request body too large'))
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

export function debugHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NCM Subsonic 调试台</title>
<style>
:root{--bg:#0f172a;--panel:#111c33;--panel2:#17233d;--line:#263653;--text:#e5edf9;--muted:#91a4c2;--blue:#60a5fa;--green:#34d399;--red:#f87171;--yellow:#fbbf24}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
header{padding:18px 22px;border-bottom:1px solid var(--line);display:flex;gap:14px;align-items:center;flex-wrap:wrap}
h1{font-size:18px;margin:0}.badge{border:1px solid var(--line);border-radius:999px;padding:3px 10px;color:var(--muted);font-size:12px}
main{padding:18px 22px;display:grid;grid-template-columns:360px 1fr;gap:16px}.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.stat{background:var(--panel2);border:1px solid var(--line);border-radius:10px;padding:10px}.stat b{display:block;font-size:20px}.stat span{color:var(--muted);font-size:12px}
label{display:block;color:var(--muted);font-size:12px;margin:10px 0 4px}input,select,textarea,button{font:inherit;border-radius:8px;border:1px solid var(--line);background:#0b1426;color:var(--text);padding:8px 10px;width:100%}
textarea{min-height:120px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}button{cursor:pointer;background:#1d4ed8;border-color:#2563eb;font-weight:600}button:hover{filter:brightness(1.12)}button.secondary{background:var(--panel2)}.row{display:flex;gap:8px}.row>*{flex:1}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}.tab{padding:7px 12px;border-radius:999px;border:1px solid var(--line);background:var(--panel2);cursor:pointer;color:var(--muted)}.tab.active{color:#fff;border-color:var(--blue);background:#1e3a8a}
.logwrap{height:520px;overflow:auto;background:#08111f;border:1px solid var(--line);border-radius:10px;padding:10px;font:12px/1.55 ui-monospace,Consolas,monospace}
.log{padding:5px 7px;border-bottom:1px solid #172238;white-space:pre-wrap;word-break:break-all}.log.debug{border-left:3px solid #64748b;color:#b8c6dc}.log.info{border-left:3px solid var(--blue)}.log.warn{border-left:3px solid var(--yellow)}.log.error{border-left:3px solid var(--red)}.time{color:var(--muted);margin-right:8px}
pre.result{max-height:430px;overflow:auto;background:#08111f;border:1px solid var(--line);border-radius:10px;padding:12px;white-space:pre-wrap;word-break:break-all;font:12px/1.55 ui-monospace,Consolas,monospace}
.muted{color:var(--muted)}.ok{color:var(--green)}.err{color:var(--red)}.hidden{display:none}@media(max-width:980px){main{grid-template-columns:1fr}}
</style>
</head>
<body>
<header><h1>NCM Subsonic 调试台</h1><span id="version" class="badge">v1.3.6</span><span id="base" class="badge"></span><span id="live" class="badge">连接中…</span></header>
<main>
<section class="card">
<h2 style="margin:0 0 12px;font-size:16px">手动测试</h2>
<div class="tabs" id="tabs"></div>
<div id="form"></div>
<div class="row" style="margin-top:12px"><button id="run">执行测试</button><button class="secondary" id="copyResult">复制结果</button></div>
<p class="muted" style="font-size:12px">所有测试只访问公开接口；不会发送 Cookie、账号或写操作。</p>
</section>
<section class="card">
<div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap">
<h2 style="margin:0;font-size:16px">运行状态与日志</h2>
<div class="row" style="width:300px"><select id="level"><option value="">全部</option><option value="debug">调试</option><option value="info">信息</option><option value="warn">警告</option><option value="error">错误</option></select><button class="secondary" id="clearLogs">清空</button></div>
</div>
<div class="grid" id="stats" style="margin:12px 0"></div>
<div class="logwrap" id="logs"></div>
</section>
</main>
<script>
const tests={
 health:{label:'健康检查',fields:[]},
 refresh:{label:'刷新发现库',fields:[]},
 searchSongs:{label:'搜索歌曲',fields:[['query','关键词（留空返回新歌）','周杰伦'],['limit','数量','10'],['offset','偏移','0']]},
 searchAlbums:{label:'搜索专辑',fields:[['query','关键词（留空返回新专辑）',''],['limit','数量','10'],['offset','偏移','0']]},
 searchArtists:{label:'搜索歌手',fields:[['query','关键词（留空返回热门歌手）',''],['limit','数量','10'],['offset','偏移','0']]},
 searchPlaylists:{label:'搜索歌单',fields:[['query','关键词（留空返回热门歌单）',''],['limit','数量','10'],['offset','偏移','0']]},
 songDetail:{label:'歌曲详情',fields:[['id','歌曲 ID 或 Subsonic ID','']]},
 albumDetail:{label:'专辑详情',fields:[['id','专辑 ID','']]},
 artistDetail:{label:'歌手详情',fields:[['id','歌手 ID','']]},
 playlistDetail:{label:'歌单详情',fields:[['id','歌单 ID','']]},
 toplistDetail:{label:'榜单详情',fields:[['id','榜单 ID','']]},
 matchUrl:{label:'播放匹配',fields:[['id','歌曲 ID',''],['source','音源（可空）','']]},
 lyric:{label:'歌词',fields:[['id','歌曲 ID','']]},
 rawNcm:{label:'原始 NCM 请求',fields:[['path','路径','/top/song'],['query','Query JSON','{"type":0}']]}
};
let current='health', lastResult='';
const $=id=>document.getElementById(id);
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function renderTabs(){ $('tabs').innerHTML=Object.entries(tests).map(([k,v])=>'<div class="tab'+(k===current?' active':'')+'" data-k="'+k+'">'+esc(v.label)+'</div>').join(''); document.querySelectorAll('.tab').forEach(el=>el.onclick=()=>{current=el.dataset.k;renderTabs();renderForm()}) }
function renderForm(){ const t=tests[current]; $('form').innerHTML=t.fields.map(([name,label,ph])=>'<label>'+esc(label)+'</label><input id="f_'+name+'" placeholder="'+esc(ph)+'">').join(''); }
function params(){
  const p={};
  const jsonFields = new Set(['query']);
  for(const [name] of tests[current].fields){
    const el=$('f_'+name);
    if(!el) continue;
    let v=el.value.trim();

    // 只有“原始 NCM 请求”的 query 字段需要 JSON 对象。
    // 搜索、详情等普通 query 是关键词字符串，不能强制 JSON.parse。
    if(current === 'rawNcm' && name === 'query' && v){
      try {
        v = JSON.parse(v);
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Query 必须是 JSON 对象');
      } catch(e) {
        throw new Error('Query 必须是 JSON 对象');
      }
    }

    p[name]=v;
  }
  return p;
}
async function run(){ $('run').disabled=true; $('run').textContent='执行中…'; try{ const r=await fetch('/debug/api/test',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:current,params:params()})}); const j=await r.json(); lastResult=JSON.stringify(j,null,2); showResult(j); }catch(e){ lastResult=String(e); showResult({ok:false,error:e.message}) }finally{$('run').disabled=false;$('run').textContent='执行测试'} }
function showResult(j){ const old=document.getElementById('result'); if(old)old.remove(); const pre=document.createElement('pre'); pre.className='result'; pre.id='result'; pre.style.marginTop='14px'; pre.textContent=lastResult; document.querySelector('main section:first-child').appendChild(pre); }
function addLog(e){ if($('level').value && e.level!==$('level').value)return; const div=document.createElement('div'); div.className='log '+e.level; div.innerHTML='<span class="time">'+esc(e.time)+'</span>'+esc(e.message); $('logs').appendChild(div); while($('logs').children.length>500)$('logs').firstChild.remove(); $('logs').scrollTop=$('logs').scrollHeight }
async function loadState(){ const r=await fetch('/debug/api/state'); const j=await r.json(); if(!j.ok)throw new Error(j.error); $('version').textContent='v'+j.config.version; $('base').textContent=j.config.ncmBase; $('stats').innerHTML=Object.entries(j.counts).map(([k,v])=>'<div class="stat"><b>'+v+'</b><span>'+esc(k)+'</span></div>').join(''); $('logs').innerHTML=''; j.logs.forEach(addLog); }
function connect(){ const es=new EventSource('/debug/api/stream'); es.addEventListener('log',e=>addLog(JSON.parse(e.data))); es.onopen=()=>{$('live').textContent='实时日志已连接';$('live').className='badge ok'}; es.onerror=()=>{$('live').textContent='日志断开，重试中';$('live').className='badge err'}; }
$('run').onclick=run; $('copyResult').onclick=()=>navigator.clipboard.writeText(lastResult); $('clearLogs').onclick=async()=>{await fetch('/debug/api/logs/clear',{method:'POST'});$('logs').innerHTML=''}; $('level').onchange=async()=>{const j=await (await fetch('/debug/api/logs?level='+encodeURIComponent($('level').value))).json();$('logs').innerHTML='';j.logs.forEach(addLog)};
renderTabs();renderForm();loadState().catch(e=>{$('live').textContent=e.message;$('live').className='badge err'});connect();setInterval(loadState,15000);
</script>
</body></html>`
}
