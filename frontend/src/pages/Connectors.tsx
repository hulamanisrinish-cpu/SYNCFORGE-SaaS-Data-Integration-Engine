import { CheckCircleOutlined, CloseCircleOutlined, ExperimentOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Col, message, Row, Space, Table, Tag, Typography } from 'antd';
import dayjs from '../lib/dayjs';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import PageHeader from '../components/PageHeader';
import SourceTag from '../components/SourceTag';
import type { ConnectorCatalog, SchemaVersion } from '../types';

export default function Connectors() {
  const [catalog, setCatalog] = useState<ConnectorCatalog[]>([]);
  const [schemas, setSchemas] = useState<SchemaVersion[]>([]);
  const [loading, setLoading] = useState(true);
  const [discovering, setDiscovering] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async (validate: boolean) => {
    setLoading(true);
    try {
      const [connectors, history] = await Promise.all([api.connectors(validate), api.schemas()]);
      setCatalog(connectors.data);
      setSchemas(history.data);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to load connectors');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const discover = async (source: ConnectorCatalog['source'], stream: string) => {
    setDiscovering(`${source}/${stream}`);
    try {
      const result = await api.discoverSchema(source, stream);
      message.success(`Schema ${result.data.version} recorded${result.data.changed ? ' (changed)' : ''}`);
      await load(false);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : 'Schema discovery failed');
    } finally {
      setDiscovering('');
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="CONNECTOR SDK"
        title="Sources, streams and schemas"
        description="Every provider implements the same contract: validate, discover, extract with checkpoints, normalise and classify errors."
        action={<Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load(true)}>Re-check credentials</Button>}
      />
      {error && <Alert showIcon type="error" message={error} description="Provider credentials may be missing. Payments is always available; GitHub needs GITHUB_REPOSITORY." />}
      <Row gutter={[16, 16]}>
        {catalog.map((connector) => {
          const schema = schemas.find((entry) => entry.source === connector.source);
          return (
            <Col xs={24} xl={12} key={connector.source}>
              <Card
                className="source-card"
                title={<Space><SourceTag source={connector.source} />{connector.health ? (connector.health.ok ? <Tag icon={<CheckCircleOutlined />} color="green">reachable</Tag> : <Tag icon={<CloseCircleOutlined />} color="red">unavailable</Tag>) : <Tag>not checked</Tag>}</Space>}
              >
                {connector.health && <Alert type={connector.health.ok ? 'success' : 'warning'} showIcon message={connector.health.message} className="section-line" />}
                <Table
                  size="small"
                  rowKey="name"
                  pagination={false}
                  dataSource={connector.streams}
                  columns={[
                    { title: 'Stream', dataIndex: 'label' },
                    { title: 'Type', dataIndex: 'recordType', render: (value: string) => <span className="mono">{value}</span> },
                    { title: 'Incremental', dataIndex: 'supportsIncremental', render: (value: boolean) => <Tag color={value ? 'cyan' : 'default'}>{value ? 'yes' : 'no'}</Tag> },
                    { title: 'Checkpoint', dataIndex: 'checkpointStrategy', render: (value: string) => <Tag color={value === 'page' ? 'geekblue' : 'purple'}>{value === 'page' ? 'per page' : 'per run'}</Tag> },
                    {
                      title: 'Schema',
                      render: (_value, stream) => (
                        <Button size="small" icon={<ExperimentOutlined />} loading={discovering === `${connector.source}/${stream.name}`} onClick={() => void discover(connector.source, stream.name)}>
                          Discover
                        </Button>
                      ),
                    },
                  ]}
                />
                {schema ? (
                  <Typography.Paragraph type="secondary" className="schema-note">
                    Latest schema <code>{schema.version}</code> · {schema.fields.length} fields · {schema.sampleSize} sampled · {dayjs(schema.discoveredAt).fromNow()}
                  </Typography.Paragraph>
                ) : (
                  <Typography.Paragraph type="secondary" className="schema-note">No schema snapshot yet. Run a sync or discover explicitly.</Typography.Paragraph>
                )}
              </Card>
            </Col>
          );
        })}
      </Row>
    </>
  );
}
