import { BugOutlined, DeleteOutlined, ExperimentOutlined, KeyOutlined, SendOutlined, SyncOutlined, WarningOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Col, Input, message, Modal, Row, Space, Typography } from 'antd';
import { useState } from 'react';
import { api } from '../api/client';
import PageHeader from '../components/PageHeader';

const actions = [
  { id: 'expire-hubspot-cursor', title: 'Expire HubSpot cursor', copy: 'Rewrites the stream checkpoint so the next CRM run must fall back to a full backfill.', icon: <WarningOutlined />, tone: 'amber' },
  { id: 'expire-calendar-token', title: 'Expire Calendar token', copy: 'Rewrites the stored sync token to simulate a Google HTTP 410 and verify recovery.', icon: <WarningOutlined />, tone: 'amber' },
  { id: 'expire-github-cursor', title: 'Expire GitHub cursor', copy: 'Forces GitHub pagination recovery through the same fallback path.', icon: <WarningOutlined />, tone: 'amber' },
  { id: 'duplicate-webhook', title: 'Send duplicate webhook', copy: 'Applies the same payment event twice to prove idempotent identity handling.', icon: <SendOutlined />, tone: 'blue' },
  { id: 'fail-hubspot', title: 'Fail HubSpot', copy: 'Arms one deterministic failure so retries and isolation are visible.', icon: <BugOutlined />, tone: 'red' },
  { id: 'fail-calendar', title: 'Fail Calendar', copy: 'Arms one deterministic failure for the Calendar connector.', icon: <BugOutlined />, tone: 'red' },
  { id: 'fail-payments', title: 'Fail Payments', copy: 'Arms one failure for the mock payment source while others continue.', icon: <BugOutlined />, tone: 'red' },
  { id: 'fail-github', title: 'Fail GitHub', copy: 'Arms one failure for the GitHub connector.', icon: <BugOutlined />, tone: 'red' },
];

export default function Demo() {
  const [key, setKey] = useState(localStorage.getItem('syncforge.demoKey') ?? '');
  const [busy, setBusy] = useState('');

  const run = async (id: string) => {
    if (!key) {
      message.warning('Enter the demo key first');
      return;
    }
    setBusy(id);
    try {
      await api.demo(id, key);
      localStorage.setItem('syncforge.demoKey', key);
      message.success(`${id.replaceAll('-', ' ')} completed`);
    } catch (error) {
      message.error(error instanceof Error ? error.message : 'Action failed');
    } finally {
      setBusy('');
    }
  };

  const reset = () =>
    Modal.confirm({
      title: 'Reset synchronization data?',
      content: 'This clears normalized records, logs, jobs and checkpoints. The deterministic payment seed remains available.',
      okText: 'Reset database',
      okType: 'danger',
      onOk: () => run('reset-database'),
    });

  return (
    <>
      <PageHeader
        eyebrow="FAULT INJECTION LAB"
        title="Demo controls"
        description="Deterministic failure and recovery scenarios for the pipeline. Injected faults apply to the next matching source run."
        action={<Button type="primary" icon={<SyncOutlined />} onClick={() => api.sync().then(() => message.success('Job queued')).catch((error) => message.error(error.message))}>Enqueue sync</Button>}
      />
      <Alert showIcon icon={<ExperimentOutlined />} type="info" message="Safe demonstration environment" description="Fault switches are in-memory and consumed once. Production startup refuses weak demo keys when controls are enabled." />
      <Card className="key-card">
        <Space direction="vertical" size={6}>
          <Typography.Text strong><KeyOutlined /> Demo control key</Typography.Text>
          <Typography.Text type="secondary">Matches DEMO_CONTROL_KEY on the backend and stays only in this browser.</Typography.Text>
          <Input.Password value={key} onChange={(event) => setKey(event.target.value)} placeholder="Enter X-Demo-Key" />
        </Space>
      </Card>
      <Row gutter={[16, 16]}>
        {actions.map((action) => (
          <Col xs={24} md={12} xl={8} key={action.id}>
            <Card className={`action-card ${action.tone}`}>
              <div className="action-icon">{action.icon}</div>
              <Typography.Title level={4}>{action.title}</Typography.Title>
              <Typography.Paragraph>{action.copy}</Typography.Paragraph>
              <Button loading={busy === action.id} onClick={() => void run(action.id)}>Trigger scenario</Button>
            </Card>
          </Col>
        ))}
        <Col xs={24} md={12} xl={8}>
          <Card className="action-card red">
            <div className="action-icon"><DeleteOutlined /></div>
            <Typography.Title level={4}>Reset synchronized data</Typography.Title>
            <Typography.Paragraph>Deletes normalized records, logs, jobs and checkpoints. Destructive and local only.</Typography.Paragraph>
            <Button danger loading={busy === 'reset-database'} onClick={reset}>Reset database</Button>
          </Card>
        </Col>
      </Row>
    </>
  );
}
