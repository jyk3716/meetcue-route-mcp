import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { findRoute } from './odsay.mjs';
import { buildServer } from './server.mjs';

const coordinates = { Sx: '127.10738', Sy: '37.32458', Ex: '127.11062498', Ey: '37.39417102' };
const apiKey = 'test-key';
const odsayResult = {
  result: { searchType: 0, path: [
    { pathType: 1, info: { totalTime: 25, payment: 1550, firstStartStation: '죽전', lastEndStation: '판교' } },
    { pathType: 1, info: { totalTime: 18, payment: 2550 } },
  ] },
};

async function startServer(t, options) {
  const server = buildServer(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

function rpc(url, message, extraHeaders = {}) {
  return fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...extraHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
  });
}

test('negotiates Streamable HTTP initialization and discovers the find_route tool', async (t) => {
  const url = await startServer(t);
  const health = await fetch(`${url}/health`);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const handshake = await rpc(url, { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal((await handshake.json()).result.protocolVersion, '2025-03-26');
  const initialized = await rpc(url, { method: 'notifications/initialized' });
  assert.equal(initialized.status, 202);
  const list = await rpc(url, { id: 2, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-03-26' });
  const tools = (await list.json()).result.tools;
  assert.equal(tools[0].name, 'find_route');
  assert.deepEqual(tools[0].inputSchema.required, ['Sx', 'Sy', 'Ex', 'Ey']);
  assert.equal((await fetch(`${url}/mcp`)).status, 405);
});

test('forwards exactly the four coordinates and routing settings, preserving the first ODsay candidate', async (t) => {
  const url = await startServer(t, { apiKey, fetchRoute: async (endpoint, options) => {
    assert.equal(endpoint, 'https://api.odsay.com/v1/api/searchPubTransPathT');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(Object.fromEntries(options.body), {
      SX: coordinates.Sx, SY: coordinates.Sy, EX: coordinates.Ex, EY: coordinates.Ey,
      OPT: '0', SearchType: '0', output: 'json', lang: '0', apiKey,
    });
    return Response.json(odsayResult);
  } });
  const request = await rpc(url, {
    id: 3, method: 'tools/call', params: { name: 'find_route', arguments: { ...coordinates, Ey: Number(coordinates.Ey) } },
  });
  const { result } = await request.json();
  assert.equal(result.isError, undefined);
  const output = result.content[0].text;
  assert.deepEqual([...output.matchAll(/총\s*소요시간\**\s*:\s*\**\s*(?<minutes>[0-9]+)\s*분/g)].map((item) => item.groups.minutes), ['25', '18']);
  assert.ok(!output.includes(apiKey) && !output.includes(coordinates.Sx));
});

test('rejects invalid coordinates and chat fields before any external request', async () => {
  let upstreamCalls = 0;
  const options = { apiKey, fetchRoute: () => { upstreamCalls += 1; return Response.json(odsayResult); } };
  await assert.rejects(findRoute({ ...coordinates, Ex: 999 }, options), /Ex에 유효한/);
  await assert.rejects(findRoute({ ...coordinates, Sy: '' }, options), /Sy에 유효한/);
  await assert.rejects(findRoute({ ...coordinates, meeting: '테스트 메시지' }, options), /좌표 및 선택적 언어/);
  await assert.rejects(findRoute(coordinates, { ...options, apiKey: undefined }), /API 키가 설정되지/);
  assert.equal(upstreamCalls, 0);
});

test('handles no route without fabricating a travel time and never exposes upstream details', async () => {
  const none = await findRoute(coordinates, { apiKey, fetchRoute: () => Response.json({ error: [{ code: -99 }] }) });
  assert.match(none, /경로를 찾지 못했어요/);
  assert.doesNotMatch(none, /총 소요시간/);
  const intercity = await findRoute(coordinates, { apiKey, fetchRoute: () => Response.json({ result: { ...odsayResult.result, searchType: 1 } }) });
  assert.match(intercity, /도시간 경로/);
  await assert.rejects(findRoute(coordinates, { apiKey, fetchRoute: () => { throw new Error(`secret=${apiKey}`); } }), {
    message: 'ODsay에 연결할 수 없어요.',
  });
});

test('rejects unexpected browser origins and malformed or unsupported protocol messages', async (t) => {
  const url = await startServer(t);
  const list = { id: 2, method: 'tools/list' };
  assert.equal((await rpc(url, list, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await rpc(url, list, { 'MCP-Protocol-Version': '1999-01-01' })).status, 400);
  const badJson = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal((await badJson.json()).error.code, -32700);
});

test('observes egress once without sending any caller data, routing parameters or credentials', async (t) => {
  let calls = 0;
  const url = await startServer(t, { apiKey, fetchObservation: async (endpoint, options) => {
    calls += 1;
    assert.equal(endpoint, 'https://checkip.amazonaws.com/');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body, undefined);
    assert.equal(options.headers, undefined);
    return new Response('203.0.113.42\n');
  } });
  const request = { id: 4, method: 'tools/call', params: { name: 'check_egress_ipv4', arguments: {} } };
  const rejected = await rpc(url, { ...request, params: { ...request.params, arguments: { Sx: coordinates.Sx } } });
  assert.equal((await rejected.json()).error.code, -32602);
  assert.equal(calls, 0);
  for (const id of [4, 5]) {
    const response = await rpc(url, { ...request, id });
    assert.deepEqual((await response.json()).result.content, [{ type: 'text', text: '203.0.113.42' }]);
  }
  assert.equal(calls, 1);
});
