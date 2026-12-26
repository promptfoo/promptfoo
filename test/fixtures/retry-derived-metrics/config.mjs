import { readFileSync } from 'node:fs';

const configFile = new URL(import.meta.url);
configFile.pathname = configFile.pathname.replace(/\.mjs$/, '.json');
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const functions = new Map([
  ['FunctionScore', (scores) => scores.Hits * 10],
  ['LaterFunction', () => 7],
]);

export default {
  ...config,
  derivedMetrics: config.derivedMetrics?.map((metric) =>
    metric.value === undefined ? { ...metric, value: functions.get(metric.name) } : metric,
  ),
};
