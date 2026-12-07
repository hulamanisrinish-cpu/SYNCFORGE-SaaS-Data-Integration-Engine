import { CodeOutlined, SearchOutlined } from '@ant-design/icons';
import { Button, Drawer, Input, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import type { TablePaginationConfig } from 'antd';
import dayjs from 'dayjs';
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import PageHeader from '../components/PageHeader';
import SourceTag, { sourceOptions } from '../components/SourceTag';
import type { Source, UnifiedRecord } from '../types';

const recordTypeOptions = ['contact', 'event', 'payment', 'issue'].map((value) => ({ value, label: value }));

export default function Records() {
  const [rows, setRows] = useState<UnifiedRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  // Deep-linkable filter: /records?source=github (used by the README screenshots and by operators
  // sharing a view).
  const [params, setParams] = useSearchParams();
  const [source, setSource] = useState<Source | undefined>(() => {
    const value = params.get('source');
    return sourceOptions.some((option) => option.value === value) ? (value as Source) : undefined;
  });
  const [type, setType] = useState<string>();
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [selected, setSelected] = useState<UnifiedRecord>();
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.records({ page, pageSize: 10, search: search || undefined, source, recordType: type, includeDeleted, sortBy: 'sourceUpdatedAt', sortOrder });
      setRows(result.data);
      setTotal(result.pagination.total);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to load records');
    } finally {
      setLoading(false);
    }
  }, [page, search, source, type, sortOrder, includeDeleted]);

  useEffect(() => {
    const id = setTimeout(() => void load(), 250);
    return () => clearTimeout(id);
  }, [load]);

  const pagination: TablePaginationConfig = { current: page, pageSize: 10, total, showSizeChanger: false, showTotal: (value) => `${value} records`, onChange: setPage };

  return (
    <>
      <PageHeader eyebrow="NORMALIZED DATA" title="Unified records" description="Contacts, events, payments and issues in one schema, with provenance, schema version and tombstone state." />
      {error && <Typography.Paragraph type="danger">{error}</Typography.Paragraph>}
      <div className="toolbar">
        <Input allowClear prefix={<SearchOutlined />} placeholder="Search name, email, title or source ID" value={search} onChange={(event) => { setPage(1); setSearch(event.target.value); }} />
        <Select
          allowClear
          placeholder="All sources"
          value={source}
          onChange={(value) => {
            setPage(1);
            setSource(value);
            const next = new URLSearchParams(params);
            if (value) next.set('source', value);
            else next.delete('source');
            setParams(next, { replace: true });
          }}
          options={sourceOptions}
        />
        <Select allowClear placeholder="All record types" value={type} onChange={(value) => { setPage(1); setType(value); }} options={recordTypeOptions} />
        <Space className="deleted-toggle">
          <Switch size="small" checked={includeDeleted} onChange={(value) => { setPage(1); setIncludeDeleted(value); }} />
          <Typography.Text type="secondary">Include deleted</Typography.Text>
        </Space>
      </div>
      <Table
        rowKey="id"
        loading={loading}
        dataSource={rows}
        pagination={pagination}
        scroll={{ x: 1000 }}
        columns={[
          { title: 'Source', dataIndex: 'source', render: (value: Source) => <SourceTag source={value} /> },
          { title: 'Stream', dataIndex: 'stream', render: (value: string) => <span className="mono">{value}</span> },
          {
            title: 'Identity',
            render: (_value, record) => (
              <div>
                <Typography.Text strong>{record.name || record.title || record.sourceId}</Typography.Text>
                <br />
                <Typography.Text type="secondary" className="mono small">{record.email || record.sourceId}</Typography.Text>
              </div>
            ),
          },
          { title: 'Type', dataIndex: 'recordType', render: (value: string) => <Tag>{value}</Tag> },
          {
            title: 'Status',
            dataIndex: 'status',
            render: (value: string | null, record) => (record.isDeleted ? <Tag color="red">deleted</Tag> : <Tag color={value === 'active' || value === 'succeeded' || value === 'open' ? 'green' : 'default'}>{value ?? '—'}</Tag>),
          },
          { title: 'Schema', dataIndex: 'schemaVersion', render: (value: string | null) => <span className="mono">{value ?? '—'}</span> },
          { title: 'Source updated', dataIndex: 'sourceUpdatedAt', render: (value: string) => dayjs(value).format('DD MMM YYYY · HH:mm') },
          { title: '', width: 56, render: (_value, record) => <Button type="text" icon={<CodeOutlined />} aria-label="View raw payload" onClick={() => setSelected(record)} /> },
        ]}
      />
      <Drawer open={Boolean(selected)} width={640} title={selected ? `${selected.source} / ${selected.sourceId}` : ''} onClose={() => setSelected(undefined)}>
        {selected && (
          <>
            <Typography.Paragraph type="secondary">
              Stream <code>{selected.stream}</code> · schema <code>{selected.schemaVersion ?? 'n/a'}</code> · updated {dayjs(selected.sourceUpdatedAt).format('DD MMM YYYY HH:mm:ss')}
            </Typography.Paragraph>
            <pre className="raw-json">{JSON.stringify(selected.rawData, null, 2)}</pre>
          </>
        )}
      </Drawer>
    </>
  );
}
