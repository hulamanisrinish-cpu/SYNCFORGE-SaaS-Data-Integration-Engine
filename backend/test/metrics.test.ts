import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMetrics, httpRequests, recordsInserted, resetMetricsForTests, syncDuration } from '../src/observability/metrics';

test('metrics render valid Prometheus exposition with labels', () => {
  resetMetricsForTests();
  httpRequests.inc({ method: 'GET', route: '/records', status: 200 });
  httpRequests.inc({ method: 'GET', route: '/records', status: 200 });
  recordsInserted.inc({ source: 'github' }, 25);
  syncDuration.observe({ source: 'github', mode: 'full', status: 'success' }, 120);
  const output = renderMetrics();
  assert.match(output, /# TYPE syncforge_http_requests_total counter/);
  assert.match(output, /syncforge_http_requests_total\{method="GET",route="\/records",status="200"\} 2/);
  assert.match(output, /syncforge_records_inserted_total\{source="github"\} 25/);
  assert.match(output, /syncforge_sync_duration_ms_sum\{mode="full",source="github",status="success"\} 120/);
  assert.match(output, /syncforge_sync_duration_ms_count\{mode="full",source="github",status="success"\} 1/);
});

test('redaction and metric registries are resettable', () => {
  resetMetricsForTests();
  assert.doesNotMatch(renderMetrics(), /syncforge_http_requests_total\{/);
});
