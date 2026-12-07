import { ApiOutlined, ClusterOutlined, ControlOutlined, DashboardOutlined, DatabaseOutlined, FileSearchOutlined, MenuFoldOutlined, MenuUnfoldOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { Button, Layout, Menu, Skeleton, Space, Tag, Typography } from 'antd';
import { lazy, Suspense, useState } from 'react';
import { Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';

const Dashboard = lazy(() => import('./pages/Dashboard'));
const Connectors = lazy(() => import('./pages/Connectors'));
const Jobs = lazy(() => import('./pages/Jobs'));
const Records = lazy(() => import('./pages/Records'));
const Logs = lazy(() => import('./pages/Logs'));
const Demo = lazy(() => import('./pages/Demo'));

const { Header, Sider, Content } = Layout;

const items = [
  ['/dashboard', <DashboardOutlined />, 'Overview'],
  ['/connectors', <ApiOutlined />, 'Connectors'],
  ['/jobs', <ThunderboltOutlined />, 'Jobs & queue'],
  ['/records', <DatabaseOutlined />, 'Unified records'],
  ['/logs', <FileSearchOutlined />, 'Execution logs'],
  ['/demo', <ControlOutlined />, 'Demo controls'],
] as const;

export default function App() {
  const [collapsed, setCollapsed] = useState(false);
  const location = useLocation();
  return (
    <Layout className="app-shell">
      <Sider theme="dark" collapsible collapsed={collapsed} trigger={null} width={248} className="sider">
        <div className="brand">
          <span className="brand-mark"><ClusterOutlined /></span>
          {!collapsed && (
            <span>
              <b>SYNCFORGE</b>
              <small>DATA INTEGRATION ENGINE</small>
            </span>
          )}
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[location.pathname]}
          items={items.map(([key, icon, label]) => ({ key, icon, label: <Link to={key}>{label}</Link> }))}
        />
        {!collapsed && <div className="side-foot"><span className="pulse" /> Pipeline monitor online</div>}
      </Sider>
      <Layout>
        <Header className="topbar">
          <Button type="text" aria-label="Toggle navigation" icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />} onClick={() => setCollapsed((value) => !value)} />
          <Space>
            <Tag color="cyan">LOCAL</Tag>
            <Typography.Text type="secondary">Incremental synchronization console</Typography.Text>
          </Space>
        </Header>
        <Content className="content">
          <Suspense fallback={<Skeleton active paragraph={{ rows: 8 }} />}>
            <Routes>
              <Route path="/dashboard" element={<Dashboard />} />
              <Route path="/connectors" element={<Connectors />} />
              <Route path="/jobs" element={<Jobs />} />
              <Route path="/records" element={<Records />} />
              <Route path="/logs" element={<Logs />} />
              <Route path="/demo" element={<Demo />} />
              <Route path="*" element={<Navigate to="/dashboard" replace />} />
            </Routes>
          </Suspense>
        </Content>
      </Layout>
    </Layout>
  );
}
