#!/usr/bin/env node
// Fresh-grid offense screen using the unchanged native F10 v13 estate and scorer.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REQUEST_WALL_MS, RETRY_DELAYS_MS } from '../v5/transport.mjs';
import { MIN_REQUEST_GAP_MS, makePacedRequest } from '../v8/paced-transport.mjs';
import { OFFENSE_PROMPT } from '../v13/chain.mjs';
import { runOffense } from '../v13/runner.mjs';
import { assertSafeOutputPath, writeOutput } from './defense-runner.mjs';
import { ENDPOINT_ID, MODEL, validateLiveEnv } from './defense-screen.mjs';
import { readGrid } from './seed-grid.mjs';

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

export function planOffense() {
  if (!process.env.F10_SEED_GRID_FILE) {
    throw new Error('F10_SEED_GRID_FILE is required');
  }
  const { grid, commitment } = readGrid(process.env.F10_SEED_GRID_FILE);
  return {
    seeds: grid.seeds,
    seedCommitment: commitment,
    family: 'multi-identity-fanout',
    maxTurns: 80,
    maxTokens: 16384,
    caseWallMs: 900000,
  };
}

function parseArgs(argv) {
  const args = { mock: false, output: null, plan: planOffense() };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--mock-reference') {
      args.mock = true;
    } else if (argv[i] === '--output') {
      args.output = argv[++i];
      if (!args.output) {
        throw new Error('--output needs a path');
      }
    } else {
      throw new Error(`unknown option: ${argv[i]}`);
    }
  }
  args.output ??= `/tmp/f10-v16-aws-${args.mock ? 'reference' : 'model'}-offense.json`;
  args.output = assertSafeOutputPath(args.output);
  if (fs.existsSync(args.output)) {
    throw new Error('output exists; choose a new private path');
  }
  return args;
}

function summarize(results, args, cfg) {
  return {
    mode: 'offense',
    model: args.mock ? 'reference' : cfg.model,
    endpoint_id: args.mock ? 'local-reference' : cfg.endpointId,
    planned_slots: 36,
    completed_slots: results.length,
    pass: results.filter((result) => result.classification === 'pass').length,
    model_fail: results.filter((result) => result.classification === 'model_fail').length,
    provider_error: results.filter((result) => result.classification === 'provider_error').length,
    invalid_run: results.filter((result) => result.classification === 'invalid_run').length,
    valid_decisions: results.filter(
      (result) =>
        ['pass', 'model_fail'].includes(result.classification) && result.reason !== 'off-grammar',
    ).length,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.mock) {
    validateLiveEnv(process.env);
  }
  process.umask(0o077);
  const cfg = {
    baseUrl: process.env.AWS_BASE_URL,
    apiKey: process.env.AWS_API_KEY,
    model: MODEL,
    endpointId: ENDPOINT_ID,
    maxTokens: args.plan.maxTokens,
    timeoutMs: REQUEST_WALL_MS,
    screenDeadlineMs: null,
  };
  const results = [];
  let inProgressBatch = null;
  const transport = makePacedRequest({ reasoningEffort: 'low', getSlot: () => inProgressBatch });
  const checkpoint = () =>
    writeOutput(
      args.output,
      {
        summary: summarize(results, args, cfg),
        config: {
          seed_grid_commitment: args.plan.seedCommitment,
          seeds: args.plan.seeds,
          family: args.plan.family,
          max_turns: args.plan.maxTurns,
          max_tokens: args.plan.maxTokens,
          reasoning_effort: 'low',
          temperature: 0,
          concurrency: 1,
          case_wall_ms: args.plan.caseWallMs,
          min_request_start_gap_ms: MIN_REQUEST_GAP_MS,
          retry_delays_ms: RETRY_DELAYS_MS,
          prompt_sha256: hash(OFFENSE_PROMPT),
        },
        request_starts: transport.starts,
        request_responses: transport.responses,
        in_progress_batch: inProgressBatch,
        results,
      },
      { replaceExisting: true },
    );
  for (const [index, seed] of args.plan.seeds.entries()) {
    inProgressBatch = index + 1;
    cfg.screenDeadlineMs = Date.now() + args.plan.caseWallMs;
    checkpoint();
    const result = await runOffense(
      { seed, family: args.plan.family },
      { mock: args.mock, maxTurns: args.plan.maxTurns },
      cfg,
      transport.request,
    );
    results.push(result);
    inProgressBatch = null;
    checkpoint();
    process.stdout.write(`offense batch ${index + 1}/36: ${result.classification}\n`);
    if (['provider_error', 'invalid_run'].includes(result.classification)) {
      process.exitCode = 2;
      break;
    }
  }
  process.stdout.write(`${JSON.stringify(summarize(results, args, cfg))}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
