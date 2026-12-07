import { CalendarOutlined, CreditCardOutlined, GithubOutlined, TeamOutlined } from '@ant-design/icons';
import { Tag } from 'antd';
import type { ReactNode } from 'react';
import type { Source } from '../types';

const config: Record<Source, { color: string; icon: ReactNode; label: string }> = {
  hubspot: { color: 'orange', icon: <TeamOutlined />, label: 'HubSpot' },
  calendar: { color: 'blue', icon: <CalendarOutlined />, label: 'Calendar' },
  payments: { color: 'green', icon: <CreditCardOutlined />, label: 'Payments (mock)' },
  github: { color: 'purple', icon: <GithubOutlined />, label: 'GitHub' },
};

export default function SourceTag({ source }: { source: Source }) {
  const entry = config[source] ?? { color: 'default', icon: null, label: source };
  return (
    <Tag color={entry.color} icon={entry.icon}>
      {entry.label}
    </Tag>
  );
}

export const sourceOptions = (Object.keys(config) as Source[]).map((source) => ({ value: source, label: config[source].label }));
