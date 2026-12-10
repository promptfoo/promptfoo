// Ship the configured recorder with the SDK. Neither should fetch executable
// scripts from the telemetry host, even if its remote settings change.
import 'posthog-js/dist/posthog-recorder.js';

export { default } from 'posthog-js/dist/module.no-external';
