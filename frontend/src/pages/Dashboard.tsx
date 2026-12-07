import { CheckCircleFilled, ClockCircleOutlined, ExclamationCircleFilled, ReloadOutlined, SyncOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Col, message, Progress, Row, Skeleton, Statistic, Tooltip, Typography } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import dayjs from '../lib/dayjs';
import PageHeader from '../components/PageHeader';
import SourceTag from '../components/SourceTag';
import type { QueueInfo, SourceStatus } from '../types';

const short = (value: string | null | undefined) => (value ? (value.length > 26 ? `${value.slice(0, 11)}…${value.slice(-9)}` : value) : '—');

export default function Dashboard() {
  const [sources, setSources] = useState<SourceStatus[]>([]);
  const [queue, setQueue] = useState<QueueInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [status, queueInfo] = await Promise.all([api.status(), api.queue()]);
      setSources(status.data);
      setQueue(queueInfo.data);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to load operational state');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 10_000);
    return () => clearInterval(id);
  }, [load]);

  const sync = async () => {
    setSyncing(true);
    try {
      const result = await api.sync();
      message.success(result.deduplicated ? `Job already active · ${result.jobId.slice(0, 8)}` : `Job queued · ${result.jobId.slice(0, 8)}`);
      setTimeout(() => void load(), 800);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : 'Unable to enqueue a job');
    } finally {
      setSyncing(false);
    }
  };

  const records = sources.reduce((total, source) => total + source.records, 0);
  const failures = sources.reduce((total, source) => total + source.failures, 0);
  const retries = sources.reduce((total, source) => total + source.retryCount, 0);
  const healthy = sources.filter((source) => source.status === 'success').length;
  const queued = (queue?.depth.queued ?? 0) + (queue?.depth.running ?? 0);

  return (
    <>
      <PageHeader
        eyebrow="SYSTEM OVERVIEW"
        title="Synchronization control center"
        description="Source health, queue pressure and per-stream checkpoints across every connector."
        action={<Button type="primary" size="large" icon={<SyncOutlined spin={syncing} />} loading={syncing} onClick={sync}>Run all sources</Button>}
      />
      {error && <Alert showIcon type="error" message="Backend unavailable" description={error} action={<Button icon={<ReloadOutlined />} onClick={() => void load()}>Retry</Button>} />}
      <Row gutter={[16, 16]} className="metric-row">
        <Col xs={24} sm={12} xl={6}><Card><Statistic title="Unified records" value={records} suffix={<span className="metric-unit">active</span>} /></Card></Col>
        <Col xs={24} sm={12} xl={6}><Card><Statistic title="Sources healthy" value={healthy} suffix={`/ ${sources.length || 4}`} /></Card></Col>
        <Col xs={24} sm={12} xl={6}><Card><Statistic title="Queue depth" value={queued} suffix={<span className="metric-unit">queued + running</span>} /></Card></Col>
        <Col xs={24} sm={12} xl={6}><Card><Statistic title="Failures" value={failures} valueStyle={{ color: failures ? '#ff4d4f' : undefined }} suffix={<span className="metric-unit">{retries} retries</span>} /></Card></Col>
      </Row>

      <div className="section-line">
        <Typography.Title level={4}>Source health</Typography.Title>
        <Typography.Text type="secondary">Auto-refreshes every 10 seconds</Typography.Text>
      </div>
      <Row gutter={[16, 16]}>
        {loading
          ? [1, 2, 3, 4].map((item) => <Col xs={24} lg={12} xl={6} key={item}><Card><Skeleton active /></Card></Col>)
          : sources.map((source) => {
              // Missing provider credentials are a setup state, not a pipeline failure.
              const unconfigured = Boolean(source.error && /is not configured/i.test(source.error));
              // A provider quota stop is a paused stream, not a data failure: the checkpoint is saved.
              const rateLimited = Boolean(source.error && /\b(403|429)\b|rate limit/i.test(source.error));
              return (
              <Col xs={24} lg={12} xl={6} key={source.source}>
                <Card className="source-card">
                  <div className="source-head">
                    <SourceTag source={source.source} />
                    {source.status === 'success' ? <CheckCircleFilled className="ok" /> : unconfigured || rateLimited ? <ClockCircleOutlined className="muted" /> : source.status === 'failed' ? <ExclamationCircleFilled className="bad" /> : <ClockCircleOutlined className="muted" />}
                  </div>
                  <div className="source-count">{source.records.toLocaleString()}</div>
                  <Typography.Text type="secondary">normalized records</Typography.Text>
                  <Progress
                    percent={source.status === 'success' ? 100 : source.status === 'running' ? 64 : 8}
                    showInfo={false}
                    strokeColor={source.status === 'failed' ? '#ff4d4f' : '#13c2c2'}
                    trailColor="#edf2f7"
                  />
                  <dl className="source-details">
                    <div><dt>Last sync</dt><dd>{source.lastSyncAt ? dayjs(source.lastSyncAt).fromNow() : 'Never'}</dd></div>
                    <div><dt>Retries</dt><dd>{source.retryCount}</dd></div>
                    {source.streams.map((stream) => (
                      <div key={stream.stream}>
                        <dt>{stream.stream} checkpoint</dt>
                        <dd>
                          <Tooltip title={JSON.stringify(stream.checkpoint ?? {})}>
                            <code>{short(stream.cursor ?? stream.syncToken ?? stream.watermark)}</code>
                          </Tooltip>
                        </dd>
                      </div>
                    ))}
                  </dl>
                  {source.error &&
                    (unconfigured ? (
                      <div className="source-hint">Not configured — add the provider credentials to .env, then run a sync.</div>
                    ) : rateLimited ? (
                      <div className="source-hint">Provider rate limit reached — the stream checkpoint is saved and the next run resumes from it.</div>
                    ) : (
                      <Alert type="error" message={source.error} showIcon />
                    ))}
                </Card>
              </Col>
              );
            })}
      </Row>
    </>
  );
}
