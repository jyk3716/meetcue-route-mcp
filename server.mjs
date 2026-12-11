import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';
import { findRoute, findRouteTool } from './odsay.mjs';

const versions = new Set(['2025-11-25', '2025-06-18', '2025-03-26']);
const latestVersion = versions.values().next().value;
const maxBytes = 16384;
const poiEndpoint = 'https://apis.openapi.sk.com/tmap/pois';
const taxiEndpoint = 'https://apis.openapi.sk.com/tmap/routes?version=1';
const poiLimit = 5;
const poiFields = [
  'id', 'pkey', 'name', 'frontLat', 'frontLon', 'noorLat', 'noorLon',
  'upperAddrName', 'middleAddrName', 'lowerAddrName', 'detailAddrName', 'firstNo', 'secondNo',
  'roadName', 'firstBuildNo', 'secondBuildNo',
];

const searchPoiTool = {
  name: 'search_poi',
  description: '장소 이름을 TMAP에서 검색해 주소와 WGS84 좌표 후보를 반환합니다. 약속 장소 이름만 조회에 사용합니다.',
  inputSchema: {
    type: 'object',
    properties: { keyword: { type: 'string', minLength: 1, description: '검색할 장소 이름' } },
    required: ['keyword'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

const egressTool = {
  name: 'check_egress_ipv4',
  description: '운영 진단용입니다. 입력 없이 AWS Check IP에 HTTPS 요청을 한 번 보내 관측된 발신 IPv4만 반환합니다.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

async function observeEgress(fetchObservation) {
  try {
    const response = await fetchObservation('https://checkip.amazonaws.com/', {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const address = (await response.text()).trim();
    return isIPv4(address) ? address : null;
  } catch {
    return null;
  }
}

function pickFields(record, fields) {
  const values = fields.map((field) => [field, record?.[field]]);
  return Object.fromEntries(values.filter(([, value]) => typeof value === 'string' || typeof value === 'number'));
}

async function searchPoi(keyword, { tmapAppKey, fetchPoi }) {
  const output = (status_code, poi = [], totalCount = String(poi.length)) => ({
    status_code,
    search_keyword: keyword,
    result: { searchPoiInfo: { totalCount, count: String(poi.length), pois: { poi } } },
  });
  if (!tmapAppKey) return output(503);

  const url = new URL(poiEndpoint);
  url.search = new URLSearchParams({
    version: '1', searchKeyword: keyword, count: String(poiLimit), resCoordType: 'WGS84GEO',
  }).toString();

  try {
    const response = await fetchPoi(url.href, {
      method: 'GET', headers: { Accept: 'application/json', appKey: tmapAppKey },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return output(response.status);

    const { searchPoiInfo } = await response.json();
    const candidates = searchPoiInfo?.pois?.poi;
    const totalCount = searchPoiInfo?.totalCount;
    if (!Array.isArray(candidates)) return output(totalCount === '0' || totalCount === 0 ? 200 : 502);
    const poi = candidates.filter((candidate) => typeof candidate?.name === 'string').slice(0, poiLimit).map((candidate) => {
      const addresses = candidate.newAddressList?.newAddress;
      return {
        ...pickFields(candidate, poiFields),
        newAddressList: {
          newAddress: Array.isArray(addresses)
            ? addresses.slice(0, poiLimit).map((address) => pickFields(address, ['fullAddressRoad']))
            : [],
        },
      };
    });
    const countText = String(totalCount);
    return output(200, poi, /^\d+$/.test(countText) ? countText : undefined);
  } catch (error) {
    return output(error?.name === 'TimeoutError' ? 504 : 502);
  }
}

async function estimateTaxi(args, { tmapAppKey, fetchTaxi }) {
  if (!tmapAppKey) return '';

  try {
    const response = await fetchTaxi(taxiEndpoint, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', appKey: tmapAppKey },
      body: JSON.stringify({
        startX: Number(args.Sx), startY: Number(args.Sy), endX: Number(args.Ex), endY: Number(args.Ey),
        reqCoordType: 'WGS84GEO', totalValue: 2,
      }),
      redirect: 'error', signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return '';
    const { features } = await response.json();
    const { totalTime, taxiFare } = features?.[0]?.properties ?? {};
    if (!Number.isSafeInteger(totalTime) || totalTime <= 0 || !Number.isSafeInteger(taxiFare) || taxiFare <= 0) return '';
    return `## 택시 대안\n- **주행시간(초)**: ${totalTime}\n- **예상 택시 요금**: ${taxiFare}원`;
  } catch {
    return '';
  }
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function rpcError(res, status, id, code, message) {
  json(res, status, { jsonrpc: '2.0', id, error: { code, message } });
}

async function readMessage(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= maxBytes) chunks.push(chunk);
  }
  if (size > maxBytes) return { tooLarge: true };
  return { message: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
}

async function callTool(params, options) {
  try {
    let routeArgs = params.arguments;
    let includeTaxi = false;
    if (routeArgs && typeof routeArgs === 'object' && !Array.isArray(routeArgs)) {
      const { IncludeTaxi, ...transitArgs } = routeArgs;
      includeTaxi = IncludeTaxi === 'true';
      routeArgs = transitArgs;
    }
    const transit = await findRoute(routeArgs, options);
    const taxi = includeTaxi ? await estimateTaxi(routeArgs, options) : '';
    return { content: [{ type: 'text', text: taxi ? `${transit}\n\n${taxi}` : transit }] };
  } catch (error) {
    return { content: [{ type: 'text', text: error.message }], isError: true };
  }
}

export function buildServer({ apiKey, fetchRoute, tmapAppKey, fetchPoi = fetch, fetchTaxi = fetch, fetchObservation = fetch, allowedOrigins = [] } = {}) {
  let observation;
  return createServer({ requestTimeout: 15000 }, async (req, res) => {
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) {
      return rpcError(res, 403, null, -32001, 'Unsupported origin.');
    }
    const path = req.url?.split('?')[0];
    if (req.method === 'GET' && path === '/health') return json(res, 200, { status: 'ok' });
    if (path !== '/mcp') return json(res, 404, { error: 'Not found.' });
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' });
      return res.end();
    }
    if (req.headers['mcp-protocol-version'] && !versions.has(req.headers['mcp-protocol-version'])) {
      return rpcError(res, 400, null, -32600, 'Unsupported MCP protocol version.');
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return rpcError(res, 415, null, -32600, 'Expected Content-Type application/json.');
    }

    let body;
    try {
      body = await readMessage(req);
    } catch {
      return rpcError(res, 400, null, -32700, 'Invalid JSON.');
    }
    if (body.tooLarge) return rpcError(res, 413, null, -32600, 'Request too large.');
    const message = body.message;
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return rpcError(res, 400, null, -32600, 'Invalid JSON-RPC request.');
    }
    if (!Object.hasOwn(message, 'id')) {
      res.writeHead(202);
      return res.end();
    }
    const { id, method, params } = message;
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) {
      return rpcError(res, 400, null, -32600, 'Invalid request ID.');
    }

    const reply = (result) => json(res, 200, { jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        if (typeof requested !== 'string') return rpcError(res, 200, id, -32602, 'Missing protocolVersion.');
        return reply({
          protocolVersion: versions.has(requested) ? requested : latestVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'meetcue-route', version: '0.1.0' },
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: [findRouteTool, searchPoiTool, egressTool] });
      case 'tools/call': {
        if (params?.name === searchPoiTool.name) {
          const args = params.arguments;
          const keyword = typeof args?.keyword === 'string' ? args.keyword.trim() : '';
          if (!keyword || /[\r\n]/.test(keyword) || Object.keys(args).length !== 1 || Array.isArray(args)) {
            return rpcError(res, 200, id, -32602, '검색할 장소 이름 하나를 입력해 주세요.');
          }
          const result = await searchPoi(keyword, { tmapAppKey, fetchPoi });
          return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] });
        }
        if (params?.name === egressTool.name) {
          const args = params.arguments;
          if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length)) {
            return rpcError(res, 200, id, -32602, '이 진단 도구는 입력을 받지 않습니다.');
          }
          observation ??= observeEgress(fetchObservation);
          const address = await observation;
          return reply(address
            ? { content: [{ type: 'text', text: address }] }
            : { content: [{ type: 'text', text: '발신 IPv4를 확인할 수 없어요.' }], isError: true });
        }
        if (params?.name !== findRouteTool.name) return rpcError(res, 200, id, -32602, 'Unknown tool.');
        return reply(await callTool(params, { apiKey, fetchRoute, tmapAppKey, fetchTaxi }));
      }
      default:
        return rpcError(res, 200, id, -32601, 'Method not found.');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.MCP_LISTEN_ADDR || '127.0.0.1';
  const port = Number(process.env.MCP_PORT || 8000);
  const allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
  const apiKey = process.env.ODSAY_API_KEY?.trim();
  const tmapAppKey = process.env.TMAP_APP_KEY?.trim();
  buildServer({ apiKey, tmapAppKey, allowedOrigins }).listen(port, host, () => {
    console.log(`MeetCue MCP listening on port ${port} at /mcp`);
  });
}
