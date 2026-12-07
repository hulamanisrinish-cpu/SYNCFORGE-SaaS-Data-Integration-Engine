import { CheckCircleOutlined, ClockCircleOutlined, CloseCircleOutlined, PauseCircleOutlined, RedoOutlined, SyncOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { Alert, Button, Col, Card, message, Row, Space, Statistic, Table, Tag, Typography } from 'antd';
import dayjs from '../lib/dayjs';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import PageHeader from '../components/PageHeader';
import SourceTag from '../components/SourceTag';
import type { JobStatus, QueueInfo, SyncJob } from '../types';

const statusColor: Record<JobStatus, string> = { queued: 'gold', running: 'blue', succeeded: 'green', failed: 'red', cancelled: 'default' };
const statusIcon: Record<JobStatus, ReactNode> = {
  queued: <ClockCircleOutlined />,
  running: <SyncOutlined spin />,
  succeeded: <CheckCircleOutlined />,
  failed: <CloseCircleOutlined />,
  cancelled: <PauseCircleOutlined />,
};

export default function Jobs() {
  const [rows, setRows] = useState<SyncJob[]>([]);
  const [queue, setQueue] = useState<QueueInfo | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [jobs, queueInfo] = await Promise.all([api.jobs({ page, pageSize: 10 }), api.queue()]);
      setRows(jobs.data);
      setTotal(jobs.pagination.total);
      setQueue(queueInfo.data);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to load jobs');
    } finally {
      setLoading(false);
    }
  }, [page]);

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 5_000);
    return () => clearInterval(id);
  }, [load]);

  const enqueue = async () => {
    setBusy('new');
    try {
      const result = await api.sync();
      message.success(result.deduplicated ? 'Equivalent job already active' : `Queued ${result.jobId.slice(0, 8)}`);
      await load();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : 'Unable to enqueue');
    } finally {
      setBusy('');
    }
  };

  const act = async (action: 'retry' | 'cancel', job: SyncJob) => {
    setBusy(job.id);
    try {
      if (action === 'retry') await api.retryJob(job.id);
      else await api.cancelJob(job.id);
      message.success(action === 'retry' ? 'Job re-queued' : 'Cancellation applied');
      await load();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : 'Action failed');
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="DURABLE EXECUTION"
        title="Jobs and queue"
        description="Every synchronization is a durable row, claimed with SKIP LOCKED, leased by one worker and retried with backoff."
        action={<Button type="primary" icon={<ThunderboltOutlined />} loading={busy === 'new'} onClick={enqueue}>Enqueue all sources</Button>}
      />
      {error && <Alert showIcon type="error" message={error} />}
      <Row gutter={[16, 16]} className="metric-row">
        {(['queued', 'running', 'succeeded', 'failed'] as JobStatus[]).map((status) => (
          <Col xs={12} xl={6} key={status}>
            <Card><Statistic title={status} value={queue?.depth[status] ?? 0} valueStyle={{ color: status === 'failed' ? '#ff4d4f' : undefined }} /></Card>
          </Col>
        ))}
      </Row>
      {queue && queue.locks.length > 0 && (
        <Alert
          type="info"
          showIcon
          className="section-line"
          message="Active source locks"
          description={<Space wrap>{queue.locks.map((lock) => <Tag key={lock.source}>{lock.source} · {lock.lockedBy} · expires {dayjs(lock.expiresAt).fromNow()}</Tag>)}</Space>}
        />
      )}
      <Table
        rowKey="id"
        loading={loading}
        dataSource={rows}
        scroll={{ x: 1000 }}
        pagination={{ current: page, pageSize: 10, total, showSizeChanger: false, onChange: setPage, showTotal: (value) => `${value} jobs` }}
        expandable={{ expandedRowRender: (job) => <div className="log-detail"><code>{job.id}</code><Typography.Text type={job.lastError ? 'danger' : 'secondary'}>{job.lastError ?? 'No error recorded.'}</Typography.Text></div> }}
        columns={[
          { title: 'Status', dataIndex: 'status', render: (value: JobStatus) => <Tag icon={statusIcon[value]} color={statusColor[value]}>{value}</Tag> },
          { title: 'Sources', dataIndex: 'sources', render: (values: SyncJob['sources']) => <Space wrap>{values.map((source) => <SourceTag key={source} source={source} />)}</Space> },
          { title: 'Attempts', dataIndex: 'attempts', align: 'right' as const, render: (value: number, job) => `${value} / ${job.maxAttempts}` },
          { title: 'Requested by', dataIndex: 'requestedBy', render: (value: string | null) => <span className="mono">{value ?? '—'}</span> },
          { title: 'Queued', dataIndex: 'createdAt', render: (value: string) => dayjs(value).format('DD MMM · HH:mm:ss') },
          { title: 'Started', dataIndex: 'startedAt', render: (value: string | null) => (value ? dayjs(value).format('HH:mm:ss') : '—') },
          { title: 'Completed', dataIndex: 'completedAt', render: (value: string | null) => (value ? dayjs(value).format('HH:mm:ss') : '—') },
          {
            title: 'Actions',
            render: (_value, job) => (
              <Space>
                <Button size="small" icon={<RedoOutlined />} disabled={!['failed', 'cancelled', 'succeeded'].includes(job.status)} loading={busy === job.id} onClick={() => void act('retry', job)}>Retry</Button>
                <Button size="small" danger disabled={!['queued', 'running'].includes(job.status)} loading={busy === job.id} onClick={() => void act('cancel', job)}>Cancel</Button>
              </Space>
            ),
          },
        ]}
      />
    </>
  );
}
