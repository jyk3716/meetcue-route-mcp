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
  assert.equal(tools[0].inputSchema.properties.IncludeTaxi.type, 'string');
  const poiTool = tools.find((tool) => tool.name === 'search_poi');
  assert.deepEqual(poiTool.inputSchema.required, ['keyword']);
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

test('preserves ordered ODsay transit legs, same-segment lane options, and meaningful walks', async () => {
  const [first, second] = odsayResult.result.path;
  const path = [{
    ...first,
    subPath: [
      { trafficType: 3, sectionTime: 2 },
      {
        trafficType: 1, sectionTime: 12, startName: ' 죽전 ', endName: '정자', startX: coordinates.Sx,
        lane: { name: '수인분당선' },
      },
      { trafficType: 3, sectionTime: 0, distance: 0 },
      {
        trafficType: 2, sectionTime: 8, startName: '정자역', endName: '판교역',
        lane: [{ busNo: ' 310 ' }, { busNo: '310' }, { busNoKor: '390' }, { name: '무관한 노선명' }],
      },
      { trafficType: 3, sectionTime: 3 },
      { trafficType: 10, sectionTime: 1 },
    ],
  }, second];
  const response = await findRoute(coordinates, {
    apiKey, fetchRoute: () => Response.json({ result: { searchType: 0, path } }),
  });
  const stepLines = response.split('\n').filter((line) => line.startsWith('- **이동 구간 JSON**: '));
  assert.equal(stepLines.length, 1);
  assert.deepEqual(JSON.parse(stepLines[0].slice('- **이동 구간 JSON**: '.length)), [
    { mode: 'walk', line: '', from: '', to: '', minutes: 2 },
    { mode: 'subway', line: '수인분당선', from: '죽전', to: '정자', minutes: 12 },
    { mode: 'bus', line: '310 / 390', from: '정자역', to: '판교역', minutes: 8 },
    { mode: 'walk', line: '', from: '', to: '', minutes: 3 },
  ]);
  assert.match(response, /- \*\*총 소요시간\*\*: 25분/);
  assert.match(response, /- \*\*승차·하차\*\*: 죽전 → 판교/);
  assert.match(response, /## 추천 2번 경로/);
  assert.ok(!response.includes(coordinates.Sx));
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

test('looks up a taxi estimate only when requested, with coordinates and fixed options', async (t) => {
  const tmapAppKey = 'test-tmap-app-key';
  let taxiCalls = 0;
  const url = await startServer(t, {
    apiKey, tmapAppKey,
    fetchRoute: async (endpoint, options) => {
      assert.equal(endpoint, 'https://api.odsay.com/v1/api/searchPubTransPathT');
      assert.deepEqual(Object.fromEntries(options.body), {
        SX: coordinates.Sx, SY: coordinates.Sy, EX: coordinates.Ex, EY: coordinates.Ey,
        OPT: '0', SearchType: '0', output: 'json', lang: '0', apiKey,
      });
      return Response.json(odsayResult);
    },
    fetchTaxi: async (endpoint, options) => {
      taxiCalls += 1;
      assert.equal(endpoint, 'https://apis.openapi.sk.com/tmap/routes?version=1');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(options.headers, { Accept: 'application/json', 'Content-Type': 'application/json', appKey: tmapAppKey });
      assert.deepEqual(JSON.parse(options.body), {
        startX: 127.10738, startY: 37.32458, endX: 127.11062498, endY: 37.39417102,
        reqCoordType: 'WGS84GEO', totalValue: 2,
      });
      return Response.json({ features: [{ properties: { totalTime: 420, taxiFare: 9300, totalFare: 1100, hidden: tmapAppKey } }] });
    },
  });
  const call = (args) => rpc(url, { id: 8, method: 'tools/call', params: { name: 'find_route', arguments: args } });
  const plain = (await (await call(coordinates)).json()).result.content[0].text;
  assert.doesNotMatch(plain, /택시 대안/);
  const invalid = (await (await call({ ...coordinates, Ey: '91', IncludeTaxi: 'true' })).json()).result;
  assert.equal(invalid.isError, true);
  assert.equal(taxiCalls, 0);
  const result = (await (await call({ ...coordinates, IncludeTaxi: 'true' })).json()).result;
  assert.equal(result.isError, undefined);
  assert.equal(taxiCalls, 1);
  assert.equal(result.content[0].text, `${plain}\n\n## 택시 대안\n- **주행시간(초)**: 420\n- **예상 택시 요금**: 9300원`);
});

test('returns the original transit result when a taxi estimate fails or is unavailable', async (t) => {
  const taxis = [
    () => Response.json({ error: 'private error payload' }, { status: 403 }),
    () => Response.json({ features: [{ properties: { totalTime: 420 } }] }),
    () => { throw new DOMException('private error message', 'TimeoutError'); },
  ];
  const fetchRoute = () => Response.json(odsayResult);
  const plain = await findRoute(coordinates, { apiKey, fetchRoute });
  let taxiCalls = 0;
  const url = await startServer(t, { apiKey, tmapAppKey: 'test-tmap-app-key', fetchRoute, fetchTaxi: () => taxis[taxiCalls++]() });
  const request = { id: 9, method: 'tools/call', params: { name: 'find_route', arguments: { ...coordinates, IncludeTaxi: 'true' } } };
  for (const _ of taxis) {
    const { result } = await (await rpc(url, request)).json();
    assert.deepEqual(result, { content: [{ type: 'text', text: plain }] });
  }
  const noKey = await startServer(t, { apiKey, fetchRoute, fetchTaxi: () => { taxiCalls += 1; } });
  assert.deepEqual((await (await rpc(noKey, request)).json()).result, { content: [{ type: 'text', text: plain }] });
  assert.equal(taxiCalls, taxis.length);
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

test('looks up only the supplied place name and returns the TMAP fields required by the Agent parser', async (t) => {
  const tmapAppKey = 'test-tmap-app-key';
  const keyword = '스타벅스 판교알파돔타워점 & 테스트';
  const poi = {
    id: '8895118', pkey: '889511800', name: '스타벅스 판교알파돔타워점',
    frontLat: '37.39417102', frontLon: '127.11062498', upperAddrName: '경기',
    newAddressList: { newAddress: [{ fullAddressRoad: '경기 성남시 분당구 판교역로 152' }] },
  };
  const url = await startServer(t, { tmapAppKey, fetchPoi: async (endpoint, options) => {
    const requestUrl = new URL(endpoint);
    assert.equal(`${requestUrl.origin}${requestUrl.pathname}`, 'https://apis.openapi.sk.com/tmap/pois');
    assert.deepEqual(Object.fromEntries(requestUrl.searchParams), {
      version: '1', searchKeyword: keyword, count: '5', resCoordType: 'WGS84GEO',
    });
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, { Accept: 'application/json', appKey: tmapAppKey });
    assert.equal(options.body, undefined);
    return Response.json({ searchPoiInfo: {
      totalCount: '2', pois: { poi: [{ ...poi, telNo: 'filtered-phone', appKey: tmapAppKey }] },
    } }, { headers: { 'Set-Cookie': 'filtered-cookie' } });
  } });
  const response = await rpc(url, { id: 6, method: 'tools/call', params: { name: 'search_poi', arguments: { keyword: ` ${keyword} ` } } });
  const { result } = await response.json();
  const output = result.content[0].text;
  assert.deepEqual(JSON.parse(output), {
    status_code: 200, search_keyword: keyword,
    result: { searchPoiInfo: { totalCount: '2', count: '1', pois: { poi: [poi] } } },
  });
  for (const value of [tmapAppKey, 'filtered-phone', 'filtered-cookie']) assert.ok(!output.includes(value));
});

test('rejects extra TMAP arguments and returns empty candidates for upstream errors', async (t) => {
  const tmapAppKey = 'test-tmap-app-key';
  const keyword = '테스트 장소';
  let upstreamCalls = 0;
  const responses = [
    () => Response.json({ secret: tmapAppKey }, { status: 403 }),
    () => new Response(tmapAppKey),
    () => Response.json({ searchPoiInfo: { totalCount: '0' } }),
    () => { throw new DOMException(tmapAppKey, 'TimeoutError'); },
  ];
  const url = await startServer(t, { tmapAppKey, fetchPoi: async () => responses[upstreamCalls++]() });
  const call = (argumentsObject) => rpc(url, {
    id: 7, method: 'tools/call', params: { name: 'search_poi', arguments: argumentsObject },
  });
  const invalid = await call({ keyword, coordinate: '127.0' });
  assert.equal((await invalid.json()).error.code, -32602);
  const multiline = await call({ keyword: '장소 이름\n테스트 대화' });
  assert.equal((await multiline.json()).error.code, -32602);
  assert.equal(upstreamCalls, 0);

  for (const status of [403, 502, 200, 504]) {
    const response = await call({ keyword });
    const { result } = await response.json();
    const output = result.content[0].text;
    assert.ok(!output.includes(tmapAppKey));
    assert.deepEqual(JSON.parse(output), {
      status_code: status, search_keyword: keyword,
      result: { searchPoiInfo: { totalCount: '0', count: '0', pois: { poi: [] } } },
    });
  }
});
