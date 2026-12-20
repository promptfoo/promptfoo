import path from 'node:path';

import {
  type BoundaryViolationKind,
  buildArchitectureReport,
  compareEdgesToBaseline,
  computeCrossLayerEdges,
  computeStronglyConnectedComponents,
  findBackEdges,
  findForbiddenDependencyViolations,
  findUnclassifiedFiles,
  findViolations,
  readEdgeBaseline,
  readLayerConfig,
  scanArchitectureSources,
} from './architectureUtils';

const repoRoot = path.resolve(import.meta.dirname, '..');
const config = readLayerConfig(repoRoot);
const jsonMode = process.argv.includes('--json');
const reportMode = process.argv.includes('--report') || jsonMode;
const log = jsonMode ? console.error : console.log;
const sourceScan = scanArchitectureSources(repoRoot, config, { includeFacade: reportMode });
if (reportMode) {
  const entrypoints = process.argv
    .filter((arg) => arg.startsWith('--entrypoint='))
    .map((arg) => arg.slice('--entrypoint='.length));
  const report = buildArchitectureReport(
    repoRoot,
    config,
    sourceScan,
    entrypoints.length > 0 ? entrypoints : undefined,
  );
  if (jsonMode) {
    // Keep stdout machine-readable; normal checks still run and set the exit status.
    console.log(JSON.stringify(report, null, 2));
  } else {
    log('Architecture source views (syntax classification; not emitted or bundled code):');
    for (const [kind, view] of Object.entries(report.views)) {
      log(
        `- ${kind}: ${view.references} references, ${view.crossLayerReferences} cross-layer references, ${view.fileCycles.length} file cycles`,
      );
    }
    log(
      `- ${report.unresolvedInternal.length} unresolved internal references (including non-TypeScript assets); ${report.computedReferences.length} computed loaders; ${report.unscannedInternal.length} references beyond the scanned scope`,
    );
    for (const [entrypoint, reach] of Object.entries(report.entrypoints)) {
      log(
        `- ${entrypoint}: ${reach.combined.files.length} combined / ${reach.value.files.length} value / ${reach.valueAndDeferred.files.length} value plus dynamic reachable files`,
      );
    }
    log('Use --json for reference locations, cycles, and reachable files.');
  }
}
const violations = findViolations(repoRoot, config, sourceScan);

const unclassifiedFiles = findUnclassifiedFiles(repoRoot, config, sourceScan.sourceFiles);

function reportViolations(kind: BoundaryViolationKind, title: string, guidance: string) {
  const matches = violations.filter((violation) => violation.kind === kind);
  if (!matches.length) {
    return;
  }
  console.error(`${title} violations found:`);
  for (const { importer, importerLayer, imported, importedLayer, specifier } of matches) {
    const prefix = `- ${importer} (${importerLayer}) imports`;
    if (kind === 'leaf-external') {
      console.error(`${prefix} external "${specifier}"`);
    } else {
      const target = kind === 'facade' ? 'public facade' : `${imported} (${importedLayer})`;
      console.error(`${prefix} ${target} via "${specifier}"`);
    }
  }
  console.error(`\n${guidance}`);
}

reportViolations(
  'facade',
  'Architecture boundary',
  'Internal modules must import a narrower internal surface instead of src/index.ts.',
);
reportViolations(
  'leaf',
  'Leaf-layer boundary',
  'Leaf layers must not import other product layers.',
);
reportViolations(
  'leaf-external',
  'Leaf-layer external dependency',
  'Leaf layers may import only their allowlisted external packages (allowedExternal).',
);
reportViolations(
  'layer',
  'Layer dependency',
  'Layers may import only their explicitly allowed dependencies.',
);
reportViolations(
  'path',
  'Restricted layer import',
  'Restricted layers may import only their explicitly allowed internal paths.',
);

if (unclassifiedFiles.length > 0) {
  console.error('Unclassified source files found:');
  for (const sourceFile of unclassifiedFiles) {
    console.error(`- ${sourceFile}`);
  }
  console.error('\nEvery checked source file must belong to an explicit architecture layer.');
}

// ---- DAG progress checks (layer dependency graph) ----
const edges = computeCrossLayerEdges(repoRoot, config, sourceScan);

// 1. Strongly-connected-component ratchet: the largest dependency cycle may
//    only shrink over time (toward a DAG, where every component has size 1).
const components = computeStronglyConnectedComponents(config, edges);
const cycles = components.filter((component) => component.length > 1);
const largestCycle = cycles[0]?.length ?? 1;
let sccRatchetFailed = false;
if (config.maxStronglyConnectedComponentSize !== undefined) {
  if (largestCycle > config.maxStronglyConnectedComponentSize) {
    sccRatchetFailed = true;
    console.error(
      `Layer dependency cycle grew: largest strongly-connected component has ${largestCycle} layers, ` +
        `but maxStronglyConnectedComponentSize is ${config.maxStronglyConnectedComponentSize}.`,
    );
    for (const cycle of cycles) {
      console.error(`- cycle: {${cycle.join(', ')}}`);
    }
    console.error(
      '\nBreaking a cross-layer cycle should lower maxStronglyConnectedComponentSize in architecture/layers.json; new cycles are not allowed.',
    );
  } else if (largestCycle < config.maxStronglyConnectedComponentSize) {
    log(
      `Note: largest dependency cycle is now ${largestCycle} layers (ratchet is ${config.maxStronglyConnectedComponentSize}). ` +
        'Lower maxStronglyConnectedComponentSize in architecture/layers.json to lock in the progress.',
    );
  }
}

// 2. Per-edge baseline ratchet: no cross-layer edge may grow, and no new
//    cross-layer edge may appear, relative to architecture/edge-baseline.json.
const baseline = readEdgeBaseline(repoRoot, config);
const { regressions, improvements } = compareEdgesToBaseline(edges, baseline);
if (regressions.length > 0) {
  console.error('Cross-layer dependency baseline regressions found:');
  for (const regression of regressions) {
    const previously = regression.allowed === 0 ? 'new edge' : `was ${regression.allowed}`;
    console.error(
      `- ${regression.from} -> ${regression.to}: ${regression.count} imports (${previously})`,
    );
  }
  console.error(
    '\nNew or widened cross-layer dependencies are not allowed. Remove the import, or if it is intentional run `npm run architecture:baseline` and justify the change in review.',
  );
}
if (improvements.length > 0) {
  log(
    `Note: ${improvements.length} cross-layer edge(s) shrank below baseline. Run \`npm run architecture:baseline\` to lock in the reduction.`,
  );
}

// 3. Explicit forbidden-dependency locks (pairs whose cycle is fully broken).
const forbiddenDependencyViolations = findForbiddenDependencyViolations(config, edges);
if (forbiddenDependencyViolations.length > 0) {
  console.error('Forbidden cross-layer dependencies found:');
  for (const violation of forbiddenDependencyViolations) {
    const layerPath = [violation.from, ...violation.path.map((edge) => edge.to)].join(' -> ');
    console.error(`- ${violation.from} depends on ${violation.to} via ${layerPath} (forbidden)`);
    for (const edge of violation.path) {
      console.error(`    ${edge.from} -> ${edge.to}: ${edge.count} imports`);
      for (const file of edge.files) {
        console.error(`      ${file}`);
      }
    }
  }
  console.error(
    '\nThese layer pairs are locked acyclic via forbiddenDependencies and must not regress directly or transitively.',
  );
}

// 4. Informational: back-edges versus the target topological order.
if (config.tierOrder !== undefined) {
  const backEdges = findBackEdges(edges, config.tierOrder);
  if (backEdges.length > 0) {
    const totalBackImports = backEdges.reduce((sum, edge) => sum + edge.count, 0);
    log(
      `\nRemaining back-edges versus target order (${backEdges.length} edges / ${totalBackImports} references; informational order violations):`,
    );
    for (const edge of [...backEdges].sort((left, right) => left.count - right.count)) {
      log(`- ${edge.from} -> ${edge.to}: ${edge.count} imports`);
    }
  }
}

const dagChecksFailed =
  sccRatchetFailed || regressions.length > 0 || forbiddenDependencyViolations.length > 0;

if (violations.length > 0 || unclassifiedFiles.length > 0 || dagChecksFailed) {
  process.exitCode = 1;
} else {
  log('Architecture boundaries passed.');
}
