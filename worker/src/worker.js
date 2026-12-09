const AIR4THAI_API_URL = 'https://air4thai.pcd.go.th/services/getNewAQI_JSON.php';
const AIR4THAI_CACHE_KEY = 'cache:air4thai:latest';
const AIR4THAI_TTL_SECONDS = 300; // 5 minutes
const MAX_STATE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_ASSET_BYTES = 5 * 1024 * 1024; // 5 MB

const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml'
]);

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin === 'null' ? '*' : origin,
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Team-Pin',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function jsonResponse(request, data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(request),
      ...extraHeaders
    }
  });
}

function sanitizeProfile(raw) {
  const cleaned = String(raw || 'default')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  return (cleaned || 'default').slice(0, 40);
}

function cleanShortText(val, maxLen = 60) {
  return String(val || '').trim().slice(0, maxLen);
}

async function sha256Hex(buffer) {
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(hashBuffer)]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function decodeBase64DataUrl(dataUrl) {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) return null;
  const contentType = match[1].toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(contentType)) return null;
  const binStr = atob(match[2]);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return { contentType, bytes };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    try {
      // 1. Health check
      if (pathname === '/api/health' && request.method === 'GET') {
        return jsonResponse(request, {
          ok: true,
          service: 'infopm25-sync',
          time: new Date().toISOString()
        });
      }

      // 2. List all saved Cloud profiles / devices
      if (pathname === '/api/profiles' && request.method === 'GET') {
        const listed = await env.SYNC_KV.list({ prefix: 'state:' });
        const profiles = [];
        for (const key of listed.keys || []) {
          const profile = key.name.slice('state:'.length);
          if (!profile || profile.startsWith('_')) continue;
          const meta = key.metadata || {};
          profiles.push({
            profile,
            label: meta.label || (profile === 'default' ? 'รายงานหลักของทีม' : profile),
            deviceName: meta.deviceName || '',
            updatedAt: meta.updatedAt || null,
            area: meta.area || '',
            stationCount: typeof meta.stationCount === 'number' ? meta.stationCount : null
          });
        }
        profiles.sort((a, b) => {
          if (a.profile === 'default' && !b.updatedAt) return -1;
          const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
          const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
          return tb - ta;
        });
        return jsonResponse(request, { ok: true, profiles }, 200, { 'Cache-Control': 'no-store' });
      }

      // 3. Get synced state
      if (pathname === '/api/state' && request.method === 'GET') {
        const profile = sanitizeProfile(url.searchParams.get('profile'));
        const raw = await env.SYNC_KV.get(`state:${profile}`, 'json');
        if (!raw) {
          return jsonResponse(request, {
            ok: true,
            exists: false,
            profile,
            label: profile === 'default' ? 'รายงานหลักของทีม' : profile,
            deviceName: '',
            updatedAt: null,
            state: null
          }, 200, { 'Cache-Control': 'no-store' });
        }
        return jsonResponse(request, {
          ok: true,
          exists: true,
          profile,
          label: raw.label || (profile === 'default' ? 'รายงานหลักของทีม' : profile),
          deviceName: raw.deviceName || '',
          updatedAt: raw.updatedAt || null,
          state: raw.state || null
        }, 200, { 'Cache-Control': 'no-store' });
      }

      // 4. Save synced state (with KV metadata for fast listing)
      if (pathname === '/api/state' && request.method === 'PUT') {
        const profile = sanitizeProfile(url.searchParams.get('profile'));
        const bodyText = await request.text();
        if (bodyText.length > MAX_STATE_BYTES) {
          return jsonResponse(request, { ok: false, error: 'State payload too large' }, 413);
        }

        let parsed;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          return jsonResponse(request, { ok: false, error: 'Invalid JSON body' }, 400);
        }

        const stateObj = parsed?.state && typeof parsed.state === 'object' ? parsed.state : parsed;
        if (!stateObj || typeof stateObj !== 'object' || Array.isArray(stateObj)) {
          return jsonResponse(request, { ok: false, error: 'Missing state object' }, 400);
        }

        const updatedAt = new Date().toISOString();
        const label = cleanShortText(parsed?.label, 50) || (profile === 'default' ? 'รายงานหลักของทีม' : profile);
        const deviceName = cleanShortText(parsed?.deviceName, 40);
        const area = cleanShortText(
          stateObj.areaPreset === 'manual' ? stateObj.manualArea : stateObj.areaPreset,
          50
        );
        const stationCount = Array.isArray(stateObj.stations)
          ? stateObj.stations.filter(s => s?.enabled).length
          : 0;

        const record = { updatedAt, label, deviceName, state: stateObj };
        await env.SYNC_KV.put(`state:${profile}`, JSON.stringify(record), {
          metadata: { profile, label, deviceName, updatedAt, area, stationCount }
        });

        console.log(JSON.stringify({
          event: 'state_saved',
          profile,
          label,
          deviceName,
          bytes: bodyText.length,
          updatedAt
        }));

        return jsonResponse(request, { ok: true, profile, label, deviceName, updatedAt });
      }

      // 5. Delete a saved profile
      if (pathname === '/api/state' && request.method === 'DELETE') {
        const profile = sanitizeProfile(url.searchParams.get('profile'));
        await env.SYNC_KV.delete(`state:${profile}`);
        console.log(JSON.stringify({ event: 'state_deleted', profile }));
        return jsonResponse(request, { ok: true, deleted: profile });
      }

      // 6. Upload image asset (deduplicated by SHA-256)
      if (pathname === '/api/assets' && request.method === 'POST') {
        const reqType = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
        let contentType = '';
        let bytes = null;

        if (reqType === 'application/json') {
          const body = await request.json();
          if (typeof body?.dataUrl !== 'string') {
            return jsonResponse(request, { ok: false, error: 'Missing dataUrl' }, 400);
          }
          const decoded = decodeBase64DataUrl(body.dataUrl);
          if (!decoded) {
            return jsonResponse(request, { ok: false, error: 'Unsupported or invalid image dataUrl' }, 400);
          }
          contentType = decoded.contentType;
          bytes = decoded.bytes;
        } else if (ALLOWED_IMAGE_TYPES.has(reqType)) {
          const buf = await request.arrayBuffer();
          contentType = reqType;
          bytes = new Uint8Array(buf);
        } else {
          return jsonResponse(request, { ok: false, error: 'Unsupported Content-Type' }, 415);
        }

        if (!bytes || bytes.byteLength === 0) {
          return jsonResponse(request, { ok: false, error: 'Empty image body' }, 400);
        }
        if (bytes.byteLength > MAX_ASSET_BYTES) {
          return jsonResponse(request, { ok: false, error: 'Image exceeds 5 MB limit' }, 413);
        }

        const hash = (await sha256Hex(bytes)).slice(0, 24);
        const extMap = {
          'image/png': 'png',
          'image/jpeg': 'jpg',
          'image/webp': 'webp',
          'image/gif': 'gif',
          'image/svg+xml': 'svg'
        };
        const assetId = `${hash}.${extMap[contentType] || 'bin'}`;
        const kvKey = `asset:${assetId}`;

        const existingMeta = await env.SYNC_KV.getWithMetadata(kvKey, 'arrayBuffer');
        if (!existingMeta?.value) {
          await env.SYNC_KV.put(kvKey, bytes, { metadata: { contentType, size: bytes.byteLength } });
        }

        const assetUrl = `${url.origin}/api/assets/${assetId}`;
        console.log(JSON.stringify({
          event: 'asset_uploaded',
          assetId,
          contentType,
          bytes: bytes.byteLength,
          deduped: Boolean(existingMeta?.value)
        }));

        return jsonResponse(request, { ok: true, id: assetId, url: assetUrl });
      }

      // 7. Serve uploaded image asset
      if (pathname.startsWith('/api/assets/') && request.method === 'GET') {
        const assetId = pathname.slice('/api/assets/'.length).replace(/[^a-zA-Z0-9._-]/g, '');
        if (!assetId) {
          return new Response('Not Found', { status: 404, headers: corsHeaders(request) });
        }
        const { value, metadata } = await env.SYNC_KV.getWithMetadata(`asset:${assetId}`, 'arrayBuffer');
        if (!value) {
          return new Response('Not Found', { status: 404, headers: corsHeaders(request) });
        }
        return new Response(value, {
          status: 200,
          headers: {
            'Content-Type': metadata?.contentType || 'application/octet-stream',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Access-Control-Allow-Origin': '*'
          }
        });
      }

      // 8. Cached Air4Thai proxy (5 min KV cache)
      if (pathname === '/api/air4thai' && request.method === 'GET') {
        const forceRefresh = url.searchParams.get('refresh') === '1';
        if (!forceRefresh) {
          const cached = await env.SYNC_KV.get(AIR4THAI_CACHE_KEY, 'text');
          if (cached) {
            return new Response(cached, {
              status: 200,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'X-Cache': 'HIT',
                ...corsHeaders(request)
              }
            });
          }
        }

        const upstream = await fetch(AIR4THAI_API_URL, {
          headers: { 'User-Agent': 'infopm25-sync/1.0' }
        });
        if (!upstream.ok) {
          return jsonResponse(request, { ok: false, error: `Air4Thai HTTP ${upstream.status}` }, 502);
        }
        const text = await upstream.text();
        ctx.waitUntil(
          env.SYNC_KV.put(AIR4THAI_CACHE_KEY, text, { expirationTtl: AIR4THAI_TTL_SECONDS })
        );

        return new Response(text, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Cache': 'MISS',
            ...corsHeaders(request)
          }
        });
      }

      return jsonResponse(request, { ok: false, error: 'Not Found' }, 404);
    } catch (err) {
      console.error(JSON.stringify({
        event: 'worker_error',
        path: pathname,
        error: err instanceof Error ? err.message : String(err)
      }));
      return jsonResponse(request, { ok: false, error: 'Internal Server Error' }, 500);
    }
  }
};
