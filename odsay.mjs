const endpoint = 'https://api.odsay.com/v1/api/searchPubTransPathT';
const coordinateFields = { Sx: 180, Sy: 90, Ex: 180, Ey: 90 };
const allowedArguments = new Set([...Object.keys(coordinateFields), 'Lang']);
const pathTypes = { 1: '지하철', 2: '버스', 3: '버스+지하철' };
const transitModes = new Map([[1, 'subway'], [2, 'bus'], [3, 'walk']]);
const noRouteCodes = new Set(['3', '4', '5', '6', '-98', '-99']);
const coordinateInput = { type: 'string', pattern: '^-?[0-9]+(?:[.][0-9]+)?(?:[eE][+-]?[0-9]+)?$' };

export const findRouteTool = {
  name: 'find_route',
  description: '출발지와 도착지의 WGS84 좌표로 ODsay 도시내 대중교통 경로 및 노선·승하차 구간을 조회합니다. IncludeTaxi가 true이면 같은 좌표로 TMAP 택시 주행시간과 예상 요금을 함께 조회합니다.',
  inputSchema: {
    type: 'object',
    properties: {
      Sx: { ...coordinateInput, description: '출발지 경도' },
      Sy: { ...coordinateInput, description: '출발지 위도' },
      Ex: { ...coordinateInput, description: '도착지 경도' },
      Ey: { ...coordinateInput, description: '도착지 위도' },
      Lang: { type: 'string', description: 'ODsay 언어 코드. 기본값 0(한국어).' },
      IncludeTaxi: { type: 'string', description: '택시 주행시간과 예상 요금도 조회하려면 true를 입력합니다.' },
    },
    additionalProperties: false,
    required: ['Sx', 'Sy', 'Ex', 'Ey'],
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

function parseCoordinates(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some((key) => !allowedArguments.has(key))) {
    throw new TypeError('find_route에는 출발·도착 좌표 및 선택적 언어 코드만 전달할 수 있어요.');
  }
  const form = new URLSearchParams({ OPT: '0', SearchType: '0', output: 'json' });
  for (const [field, limit] of Object.entries(coordinateFields)) {
    const input = args[field];
    const validText = typeof input === 'string' && new RegExp(coordinateInput.pattern).test(input.trim());
    const coordinate = typeof input === 'number' || validText ? Number(input) : NaN;
    if (!Number.isFinite(coordinate) || Math.abs(coordinate) > limit) {
      throw new TypeError(`${field}에 유효한 WGS84 좌표를 입력해 주세요.`);
    }
    form.set(field.toUpperCase(), String(coordinate));
  }
  const lang = args.Lang == null || args.Lang === '' ? '0' : String(args.Lang);
  if (!/^[0-5]$/.test(lang)) throw new TypeError('Lang은 0부터 5까지의 언어 코드여야 해요.');
  form.set('lang', lang);
  return form;
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function transitSteps(subPath) {
  if (!Array.isArray(subPath)) return [];

  const steps = [];
  for (const segment of subPath) {
    const mode = transitModes.get(segment?.trafficType);
    if (!mode) continue;

    const from = cleanText(segment.startName);
    const to = cleanText(segment.endName);
    const minutes = Number.isSafeInteger(segment.sectionTime) && segment.sectionTime >= 0 ? segment.sectionTime : null;
    if (mode === 'walk' && !(minutes > 0 || from || to)) continue;

    let line = '';
    if (mode !== 'walk') {
      const lanes = Array.isArray(segment.lane) ? segment.lane : [segment.lane];
      const lineField = mode === 'bus' ? 'busNo' : 'name';
      const names = lanes.map((lane) => cleanText(lane?.[lineField]) || cleanText(lane?.[`${lineField}Kor`]));
      line = [...new Set(names.filter(Boolean))].join(' / ');
    }
    steps.push({ mode, line, from, to, minutes });
  }
  return steps;
}

function formatRoute(path) {
  const { info } = path;
  const lines = [`- **이동수단**: 대중교통(${pathTypes[path.pathType] || '혼합'})`, `- **총 소요시간**: ${info.totalTime}분`];
  if (Number.isFinite(info.payment) && info.payment >= 0) lines.push(`- **예상 요금**: ${info.payment}원`);
  if (typeof info.firstStartStation === 'string' && typeof info.lastEndStation === 'string') {
    lines.push(`- **승차·하차**: ${info.firstStartStation} → ${info.lastEndStation}`);
  }
  const steps = transitSteps(path.subPath);
  if (steps.length) lines.push(`- **이동 구간 JSON**: ${JSON.stringify(steps)}`);
  return lines.join('\n');
}

export async function findRoute(args, { apiKey, fetchRoute = fetch } = {}) {
  const form = parseCoordinates(args);
  if (!apiKey) throw new Error('ODsay API 키가 설정되지 않았어요.');
  form.set('apiKey', apiKey);

  // Never include upstream response bodies, credentials, or caller coordinates in error messages.
  let response;
  try {
    response = await fetchRoute(endpoint, {
      method: 'POST', body: form, headers: { Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    throw new Error(error.name === 'TimeoutError' ? 'ODsay 응답 시간이 초과됐어요.' : 'ODsay에 연결할 수 없어요.');
  }
  if (!response.ok) throw new Error(`ODsay 요청이 실패했어요 (HTTP ${response.status}).`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('ODsay 응답을 읽을 수 없어요.');
  }
  if (payload?.error) {
    const error = Array.isArray(payload.error) ? payload.error[0] : payload.error;
    if (noRouteCodes.has(String(error?.code))) return '이 두 지점의 대중교통 경로를 찾지 못했어요.';
    throw new Error('ODsay가 경로 요청을 처리하지 못했어요. API 키와 등록 환경을 확인해 주세요.');
  }
  if (!Array.isArray(payload?.result?.path)) throw new Error('ODsay 경로 응답 형식이 예상과 달라요.');
  if (payload.result.searchType != null && Number(payload.result.searchType) !== 0) {
    return '도시간 경로예요. 출발지에서 도착지까지의 도시내 대중교통 경로를 찾지 못했어요.';
  }
  const routes = payload.result.path.filter((path) => Number.isInteger(path?.info?.totalTime) && path.info.totalTime > 0).slice(0, 10);
  if (!routes.length) return '이 두 지점의 대중교통 경로를 찾지 못했어요.';
  return `# 대중교통 길찾기 결과\n\n${routes.map((route, index) => `## 추천 ${index + 1}번 경로\n${formatRoute(route)}`).join('\n\n')}`;
}
