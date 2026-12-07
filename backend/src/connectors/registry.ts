import type { Source } from '../types/domain';
import { CalendarConnector } from './calendar.connector';
import { GitHubConnector } from './github.connector';
import { HubSpotConnector } from './hubspot.connector';
import { PaymentConnector } from './payment.connector';
import type { Connector } from './sdk';

type Factory = () => Connector<never>;

/**
 * Single registration point. Adding a provider means implementing `Connector` and adding one entry
 * here; the engine, orchestrator, API and schema endpoints stay unchanged.
 */
const factories: Record<Source, Factory> = {
  hubspot: () => new HubSpotConnector() as unknown as Connector<never>,
  calendar: () => new CalendarConnector() as unknown as Connector<never>,
  payments: () => new PaymentConnector() as unknown as Connector<never>,
  github: () => new GitHubConnector() as unknown as Connector<never>,
};

export function createConnector(source: Source): Connector<never> {
  return factories[source]();
}

export function connectorCatalog(): Array<{ source: Source; streams: Array<{ name: string; label: string; recordType: string; supportsIncremental: boolean; checkpointStrategy: string }> }> {
  return (Object.keys(factories) as Source[]).map((source) => {
    const connector = factories[source]();
    return {
      source,
      streams: connector.streams.map((stream) => ({
        name: stream.name,
        label: stream.label,
        recordType: stream.recordType,
        supportsIncremental: stream.supportsIncremental,
        checkpointStrategy: stream.checkpointStrategy,
      })),
    };
  });
}
