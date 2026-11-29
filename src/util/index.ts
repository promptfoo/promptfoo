// Barrel file re-exporting from specialized modules for backwards compatibility

// Test case comparison
export {
  deduplicateTestCases,
  filterRuntimeVars,
  getTestCaseDeduplicationKey,
  isRuntimeVar,
  resultIsForTestCase,
  varsMatch,
} from './comparison';
// Environment setup
export { setupEnv } from './env';
// File operations
export {
  mapVarFileReferences,
  maybeLoadFromExternalFileWithVars,
  maybeLoadResponseFormatFromExternalFile,
  maybeLoadToolsFromExternalFile,
  nestedTextPath,
  parsePathOrGlob,
  readFilters,
  readOutput,
  setLoadedFileMimeTypes,
} from './file';
// Output operations
export {
  createOutputMetadata,
  warnOnDegradedJsonlRecovery,
  writeMultipleOutputs,
  writeOutput,
} from './output';
// Provider utilities
export { providerToIdentifier } from './provider';
// Template rendering
export { renderEnvOnlyInObject, renderVarsInObject } from './render';
// Runtime utilities
export { printBorder } from './runtime';
