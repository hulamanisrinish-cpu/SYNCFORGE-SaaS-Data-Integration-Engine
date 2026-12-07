import { CheckCircleOutlined, CloseCircleOutlined, LoadingOutlined } from '@ant-design/icons';
import { Select, Table, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import PageHeader from '../components/PageHeader';
import SourceTag, { sourceOptions } from '../components/SourceTag';
import type { Source, SyncLog } from '../types';

export default function Logs() {
  const [rows, setRows] = useState<SyncLog[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [source, setSource] = useState<Source>();
  const [status, setStatus] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.logs({ page, pageSize: 12, source, status });
      setRows(result.data);
      setTotal(result.pagination.total);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to load logs');
    } finally {
      setLoading(false);
    }
  }, [page, source, status]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <PageHeader eyebrow="EXECUTION HISTORY" title="Synchronization logs" description="Every run, page commit, retry, fallback, tombstone and provider failure." />
      {error && <Typography.Paragraph type="danger">{error}</Typography.Paragraph>}
      <div className="toolbar compact">
        <Select allowClear placeholder="All sources" onChange={(value) => { setPage(1); setSource(value); }} options={sourceOptions} />
        <Select allowClear placeholder="All outcomes" onChange={(value) => { setPage(1); setStatus(value); }} options={['running', 'success', 'failed'].map((value) => ({ value, label: value }))} />
      </div>
      <Table
        rowKey="id"
        loading={loading}
        dataSource={rows}
        pagination={{ current: page, pageSize: 12, total, showSizeChanger: false, onChange: setPage, showTotal: (value) => `${value} runs` }}
        scroll={{ x: 1100 }}
        expandable={{ expandedRowRender: (row) => <div className="log-detail"><code>{row.jobId}</code>{row.error ? <Typography.Text type="danger">{row.error}</Typography.Text> : <Typography.Text type="secondary">No error recorded.</Typography.Text>}</div> }}
        columns={[
          { title: 'Outcome', dataIndex: 'status', render: (value: SyncLog['status']) => <Tag icon={value === 'success' ? <CheckCircleOutlined /> : value === 'failed' ? <CloseCircleOutlined /> : <LoadingOutlined />} color={value === 'success' ? 'green' : value === 'failed' ? 'red' : 'blue'}>{value}</Tag> },
          { title: 'Source', dataIndex: 'source', render: (value: Source) => <SourceTag source={value} /> },
          { title: 'Stream', dataIndex: 'stream', render: (value: string) => <span className="mono">{value}</span> },
          { title: 'Mode', dataIndex: 'mode', render: (value: string) => <span className="mono">{value}</span> },
          { title: 'Started', dataIndex: 'startedAt', render: (value: string) => dayjs(value).format('DD MMM · HH:mm:ss') },
          { title: 'Duration', dataIndex: 'durationMs', align: 'right' as const, render: (value: number | null) => (value === null ? '—' : `${(value / 1000).toFixed(2)}s`) },
          { title: 'Fetched', dataIndex: 'recordsFetched', align: 'right' as const },
          { title: 'Inserted', dataIndex: 'recordsInserted', align: 'right' as const },
          { title: 'Updated', dataIndex: 'recordsUpdated', align: 'right' as const },
          { title: 'Deleted', dataIndex: 'recordsDeleted', align: 'right' as const },
          { title: 'Retries', dataIndex: 'retryCount', align: 'right' as const },
          { title: 'Fallback', dataIndex: 'fallbackTriggered', render: (value: boolean) => (value ? <Tag color="orange">full</Tag> : '—') },
        ]}
      />
    </>
  );
}
