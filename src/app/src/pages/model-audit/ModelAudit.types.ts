import type {
  ModelAuditCheck,
  ModelAuditIssue,
  ModelAuditScanConfig,
  ModelAuditScannerInfo,
  ModelAuditScanResults,
} from '@promptfoo/types/modelAudit';

/**
 * Represents a path to be scanned.
 */
export interface ScanPath {
  path: string;
  type: 'file' | 'directory';
  name: string;
}

/**
 * Represents a recently executed scan configuration (stored in localStorage).
 */
export interface RecentScan {
  id: string;
  paths: ScanPath[];
  timestamp: number;
  label?: string;
}

/**
 * Status of the modelaudit CLI installation.
 */
export interface InstallationStatus {
  checking: boolean;
  installed: boolean | null;
  error: string | null;
  cwd: string | null;
}

type ScannerOptions = ModelAuditScanConfig['options'];

export interface ScanOptions extends ScannerOptions {
  blacklist: string[];
  timeout: number;
  author?: string;
}

export type ScannerCatalogEntry = ModelAuditScannerInfo;

export interface ScanIssue extends ModelAuditIssue {
  details?: Record<string, unknown> & {
    path?: string;
    files?: string[];
  };
}

export type ScanCheck = ModelAuditCheck;

export interface ScanAsset {
  path: string;
  type?: string;
  size?: number;
}

/**
 * Frontend ScanResult type that aligns with backend ModelAuditScanResults
 * Ensures type consistency between backend and frontend while maintaining compatibility
 *
 * This type represents what the frontend actually receives from the API,
 * which is the ModelAuditScanResults plus some UI-specific required fields.
 */
export interface ScanResult extends ModelAuditScanResults {
  // Fields that are required in UI context but optional in backend
  path: string;
  success: boolean;

  // Override issues field to use frontend ScanIssue type
  issues: ScanIssue[];
}

/**
 * A historical scan record retrieved from the database.
 */
export interface HistoricalScan {
  id: string;
  createdAt: number;
  updatedAt: number;
  name?: string | null;
  author?: string | null;
  modelPath: string;
  modelType?: string | null;
  results: ScanResult;
  hasErrors: boolean;
  totalChecks?: number | null;
  passedChecks?: number | null;
  failedChecks?: number | null;
  metadata?: Record<string, unknown> | null;
  modelId?: string | null;
  revisionSha?: string | null;
  contentHash?: string | null;
  modelSource?: string | null;
  sourceLastModified?: number | null;
  scannerVersion?: string | null;
}
