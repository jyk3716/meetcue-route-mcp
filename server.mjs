import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';
import { findRoute, findRouteTool } from './odsay.mjs';

const versions = new Set(['2025-11-25', '2025-06-18', '2025-03-26']);
const latestVersion = versions.values().next().value;
const maxBytes = 16384;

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
    return { content: [{ type: 'text', text: await findRoute(params.arguments, options) }] };
  } catch (error) {
    return { content: [{ type: 'text', text: error.message }], isError: true };
  }
}

export function buildServer({ apiKey, fetchRoute, fetchObservation = fetch, allowedOrigins = [] } = {}) {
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
        return reply({ tools: [findRouteTool, egressTool] });
      case 'tools/call': {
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
        return reply(await callTool(params, { apiKey, fetchRoute }));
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
  buildServer({ apiKey, allowedOrigins }).listen(port, host, () => {
    console.log(`MeetCue MCP listening on port ${port} at /mcp`);
  });
}
