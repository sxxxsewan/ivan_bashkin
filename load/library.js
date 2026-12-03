import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { Counter, Trend } from 'k6/metrics';
import execution from 'k6/execution';

const baseUrl = __ENV.BASE_URL || 'http://localhost:8000';
const scenario = __ENV.SCENARIO || 'mixed';
const rate = Number(__ENV.RATE || 1);
const duration = __ENV.DURATION || '30s';
const offset = Number(__ENV.OFFSET || 0);
const dataDir = __ENV.DATA_DIR || '../logs/dz2';

const issuePairs = new SharedArray('issue pairs', () =>
  JSON.parse(open(`${dataDir}/issue_pairs.json`)),
);
const returnLoanIds = new SharedArray('return loan IDs', () =>
  JSON.parse(open(`${dataDir}/return_loan_ids.json`)),
);
const detailLoanIds = new SharedArray('detail loan IDs', () =>
  JSON.parse(open(`${dataDir}/detail_loan_ids.json`)),
);
const dbTime = new Trend('db_time_ms', true);
const appTime = new Trend('app_time_ms', true);
const dbTimeShare = new Trend('db_time_share_pct');
const dbQueries = new Counter('db_query_count');
const operationMetrics = {
  'GET /api/v1/loans': {
    requests: new Counter('op_list_requests'),
    http: new Trend('op_list_http_ms', true),
    db: new Trend('op_list_db_ms', true),
    app: new Trend('op_list_app_ms', true),
    dbShare: new Trend('op_list_db_share_pct'),
    dbQueries: new Counter('op_list_db_queries'),
  },
  'GET /api/v1/loans/{id}': {
    requests: new Counter('op_detail_requests'),
    http: new Trend('op_detail_http_ms', true),
    db: new Trend('op_detail_db_ms', true),
    app: new Trend('op_detail_app_ms', true),
    dbShare: new Trend('op_detail_db_share_pct'),
    dbQueries: new Counter('op_detail_db_queries'),
  },
  'POST /api/v1/loans': {
    requests: new Counter('op_issue_requests'),
    http: new Trend('op_issue_http_ms', true),
    db: new Trend('op_issue_db_ms', true),
    app: new Trend('op_issue_app_ms', true),
    dbShare: new Trend('op_issue_db_share_pct'),
    dbQueries: new Counter('op_issue_db_queries'),
  },
  'POST /api/v1/loans/{id}/return': {
    requests: new Counter('op_return_requests'),
    http: new Trend('op_return_http_ms', true),
    db: new Trend('op_return_db_ms', true),
    app: new Trend('op_return_app_ms', true),
    dbShare: new Trend('op_return_db_share_pct'),
    dbQueries: new Counter('op_return_db_queries'),
  },
  'GET /api/v1/summary': {
    requests: new Counter('op_summary_requests'),
    http: new Trend('op_summary_http_ms', true),
    db: new Trend('op_summary_db_ms', true),
    app: new Trend('op_summary_app_ms', true),
    dbShare: new Trend('op_summary_db_share_pct'),
    dbQueries: new Counter('op_summary_db_queries'),
  },
};

export const options = {
  scenarios: {
    [scenario]: {
      executor: 'constant-arrival-rate',
      rate,
      timeUnit: '1s',
      duration,
      preAllocatedVUs: Math.max(10, Math.min(256, rate)),
      maxVUs: Math.max(20, Math.min(1024, rate * 4)),
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<500'],
    http_req_failed: ['rate<0.01'],
  },
};

export function setup() {
  const token = __ENV.TOKEN;
  if (!token) {
    throw new Error('TOKEN environment variable is required for load test');
  }
  return { token };
}

function requestParams(token, operation) {
  return {
    headers: { Authorization: `Bearer ${token}` },
    responseCallback: http.expectedStatuses(200, 201, 409),
    tags: { operation },
  };
}

function captureTiming(response, operation) {
  const header = (name) =>
    response.headers[Object.keys(response.headers).find((key) => key.toLowerCase() === name)];
  const timing = header('server-timing') || '';
  const db = timing.match(/(?:^|,\s*)db;dur=([0-9.]+)/);
  const app = timing.match(/(?:^|,\s*)app;dur=([0-9.]+)/);
  const queries = Number(header('x-db-query-count'));
  if (!db || !app || !Number.isFinite(queries)) {
    throw new Error('API timing headers are missing or invalid');
  }
  const operationMetric = operationMetrics[operation];
  if (!operationMetric) {
    throw new Error(`Unknown operation timing metric: ${operation}`);
  }
  const dbDuration = Number(db[1]);
  const appDuration = Number(app[1]);
  dbTime.add(dbDuration);
  appTime.add(appDuration);
  const serverTime = Number(db[1]) + Number(app[1]);
  if (serverTime > 0) {
    const share = (100 * dbDuration) / serverTime;
    dbTimeShare.add(share);
    operationMetric.dbShare.add(share);
  }
  dbQueries.add(queries);
  operationMetric.requests.add(1);
  operationMetric.http.add(response.timings.duration);
  operationMetric.db.add(dbDuration);
  operationMetric.app.add(appDuration);
  operationMetric.dbQueries.add(queries);
  return response;
}

const operationWeights = [
  { op: 'list', weight: 35 },
  { op: 'detail', weight: 25 },
  { op: 'issue', weight: 20 },
  { op: 'return', weight: 15 },
  { op: 'summary', weight: 5 },
];
const cycleLength = operationWeights.reduce((sum, item) => sum + item.weight, 0);

function createOperationCycle() {
  const issued = Object.fromEntries(operationWeights.map(({ op }) => [op, 0]));
  const cycle = [];
  for (let i = 0; i < cycleLength; i += 1) {
    let selected = operationWeights[0];
    let highestScore = Number.NEGATIVE_INFINITY;
    for (const item of operationWeights) {
      const score = (item.weight * (i + 1)) / cycleLength - (issued[item.op] + 1);
      if (score > highestScore) {
        highestScore = score;
        selected = item;
      }
    }
    cycle.push(selected.op);
    issued[selected.op] += 1;
  }
  return cycle;
}

const operationCycle = createOperationCycle();

function chooseOperation(index) {
  return operationCycle[index % cycleLength];
}

function poolIndex(operation, index) {
  const block = Math.floor(index / cycleLength);
  const position = index % cycleLength;
  let occurrencesBeforePosition = 0;
  for (let i = 0; i < position; i += 1) {
    if (operationCycle[i] === operation) occurrencesBeforePosition += 1;
  }
  const weight = operationWeights.find((item) => item.op === operation).weight;
  return block * weight + occurrencesBeforePosition;
}

function runMixed(token, index) {
  const operation = chooseOperation(index);
  if (operation === 'list') {
    const statuses = ['active', 'returned', 'overdue'];
    const status = statuses[Math.floor(Math.random() * statuses.length)];
    return captureTiming(http.get(
      `${baseUrl}/api/v1/loans?page=1&size=20&status=${status}`,
      requestParams(token, 'GET /api/v1/loans'),
    ), 'GET /api/v1/loans');
  }
  if (operation === 'detail') {
    const loanId = detailLoanIds[index % detailLoanIds.length];
    return captureTiming(http.get(
      `${baseUrl}/api/v1/loans/${loanId}`,
      requestParams(token, 'GET /api/v1/loans/{id}'),
    ), 'GET /api/v1/loans/{id}');
  }
  if (operation === 'issue') {
    const pairIndex = poolIndex('issue', index);
    const pair = issuePairs[pairIndex];
    if (!pair) {
      throw new Error(`Issue ID pool exhausted at global iteration ${index}`);
    }
    return captureTiming(http.post(
      `${baseUrl}/api/v1/loans`,
      JSON.stringify({ reader_id: pair.reader_id, copy_id: pair.copy_id }),
      {
        ...requestParams(token, 'POST /api/v1/loans'),
        headers: {
          ...requestParams(token, 'POST /api/v1/loans').headers,
          'Content-Type': 'application/json',
        },
      },
    ), 'POST /api/v1/loans');
  }
  if (operation === 'return') {
    const loanIndex = poolIndex('return', index);
    const loanId = returnLoanIds[loanIndex];
    if (loanId === undefined) {
      throw new Error(`Return ID pool exhausted at global iteration ${index}`);
    }
    return captureTiming(http.post(
      `${baseUrl}/api/v1/loans/${loanId}/return`,
      null,
      requestParams(token, 'POST /api/v1/loans/{id}/return'),
    ), 'POST /api/v1/loans/{id}/return');
  }
  return captureTiming(http.get(
    `${baseUrl}/api/v1/summary`,
    requestParams(token, 'GET /api/v1/summary'),
  ), 'GET /api/v1/summary');
}

export default function (data) {
  const globalIteration = offset + execution.scenario.iterationInTest;
  if (scenario === 'heavy') {
    captureTiming(http.get(
      `${baseUrl}/api/v1/summary`,
      requestParams(data.token, 'GET /api/v1/summary'),
    ), 'GET /api/v1/summary');
    return;
  }
  runMixed(data.token, globalIteration);
}
