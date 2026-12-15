import telemetry from '../telemetry';

export { default as logger } from '../logger';

export function recordCommandUsage(properties: { name: string; configKey?: string }) {
  telemetry.record('command_used', properties);
}
