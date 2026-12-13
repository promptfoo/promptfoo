import { spawn } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { StringDecoder } from 'string_decoder';

import { Router } from 'express';
import { z } from 'zod';
import logger from '../../logger';
import ModelAudit from '../../models/modelAudit';
import telemetry from '../../telemetry';
import { ModelAuditSchemas } from '../../types/api/modelAudit';
import { getModelAuditDelegationEnv, parseModelAuditArgs } from '../../util/modelAuditCliParser';
import { checkModelAuditInstalled } from '../../util/modelAuditInstall';
import { parseCompleteModelAuditResults } from '../../util/modelAuditResults';
import { replyValidationError, sendError } from '../utils/errors';
import type { Request, Response } from 'express';

import type { ModelAuditScanResults } from '../../types/modelAudit';

export const modelAuditRouter = Router();

const LIST_SCANNERS_ARGS = parseModelAuditArgs([], {
  listScanners: true,
  format: 'json',
});

function spawnModelAuditCapture(
  args: string[],
  res: Response,
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  // Keep synchronous launch failures distinct from the child's error event.
  const child = spawn('modelaudit', args, { env: getModelAuditDelegationEnv() });
  // The request can close when its body is consumed. Only the response tells
  // us whether the client disconnected while waiting for the result.
  res.once('close', () => {
    if (!res.writableEnded && !child.killed) {
      logger.debug('Client disconnected, killing modelaudit process');
      child.kill('SIGTERM');
    }
  });

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    child.stdout?.on('data', (data) => {
      stdout += stdoutDecoder.write(data);
    });

    child.stderr?.on('data', (data) => {
      stderr += stderrDecoder.write(data);
    });

    // A failed launch can emit both events. Only the first can settle the scan.
    child.on('error', reject);
    child.once('close', (code, signal) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      resolve({ code, signal: signal ?? null, stdout, stderr });
    });
  });
}

// Check if modelaudit is installed
modelAuditRouter.get('/check-installed', async (_req: Request, res: Response): Promise<void> => {
  try {
    const { installed, version } = await checkModelAuditInstalled();
    res.json(
      ModelAuditSchemas.CheckInstalled.Response.parse({ installed, version, cwd: process.cwd() }),
    );
  } catch {
    res.json(
      ModelAuditSchemas.CheckInstalled.Response.parse({
        installed: false,
        version: null,
        cwd: process.cwd(),
      }),
    );
  }
});

modelAuditRouter.get('/scanners', async (_req: Request, res: Response): Promise<void> => {
  try {
    const { installed } = await checkModelAuditInstalled();
    if (res.destroyed) {
      return;
    }
    if (!installed) {
      res.status(400).json({
        error: 'ModelAudit is not installed. Please install it using: pip install modelaudit',
      });
      return;
    }

    const { code, signal, stdout, stderr } = await spawnModelAuditCapture(LIST_SCANNERS_ARGS, res);
    if (res.destroyed) {
      return;
    }

    if (signal !== null || code !== 0) {
      sendError(res, 500, 'Failed to list ModelAudit scanners', { code, signal, stderr });
      return;
    }

    const parsedOutput = JSON.parse(stdout);
    res.json(ModelAuditSchemas.ListScanners.Response.parse(parsedOutput));
  } catch (error) {
    if (!res.destroyed) {
      sendError(res, 500, 'Failed to list ModelAudit scanners', error);
    }
  }
});

// Check path type
modelAuditRouter.post('/check-path', async (req: Request, res: Response): Promise<void> => {
  const bodyResult = ModelAuditSchemas.CheckPath.Request.safeParse(req.body);
  if (!bodyResult.success) {
    res.status(400).json({ error: z.prettifyError(bodyResult.error) });
    return;
  }

  try {
    const { path: inputPath } = bodyResult.data;

    // Handle home directory expansion
    let expandedPath = inputPath;
    if (expandedPath.startsWith('~/')) {
      expandedPath = path.join(os.homedir(), expandedPath.slice(2));
    }

    const absolutePath = path.isAbsolute(expandedPath)
      ? expandedPath
      : path.resolve(process.cwd(), expandedPath);

    // Treat any access failure (ENOENT, EACCES, EPERM, ELOOP, ...) as not-exists,
    // matching the historical fs.existsSync behavior the UI depends on.
    let stats;
    try {
      stats = await fs.stat(absolutePath);
    } catch {
      res.json(ModelAuditSchemas.CheckPath.Response.parse({ exists: false, type: null }));
      return;
    }

    const type = stats.isDirectory() ? 'directory' : 'file';

    res.json(
      ModelAuditSchemas.CheckPath.Response.parse({
        exists: true,
        type,
        absolutePath,
        name: path.basename(absolutePath),
      }),
    );
  } catch (error) {
    sendError(res, 500, 'Failed to check path', error);
  }
});

// Keep the scanner's raw stderr out of HTTP responses.
function scanFailure(code: number, stderr: string) {
  const message = stderr.toLowerCase();
  if (message.includes('permission denied') || message.includes('access denied')) {
    return {
      error: 'Permission denied: Unable to access the specified files or directories',
      type: 'permission_error',
      suggestion: 'Check that the files exist and you have read permissions',
    };
  }
  if (message.includes('file not found') || message.includes('no such file')) {
    return {
      error: 'Files or directories not found',
      type: 'file_not_found',
      suggestion: 'Verify the file paths are correct and the files exist',
    };
  }
  if (message.includes('memory')) {
    return {
      error: 'Insufficient memory to complete the scan',
      type: 'memory_error',
      suggestion: 'Try scanning smaller files or reducing the number of files scanned at once',
    };
  }
  if (message.includes('timeout') || message.includes('timed out')) {
    return {
      error: 'Scan operation timed out',
      type: 'timeout_error',
      suggestion: 'Try increasing the timeout value or scanning fewer files',
    };
  }
  if (message.includes('invalid') || message.includes('malformed')) {
    return {
      error: 'Invalid or malformed model files detected',
      type: 'invalid_model',
      suggestion: 'Ensure the files are valid model files and not corrupted',
    };
  }
  if (message.includes('unsupported')) {
    return {
      error: 'Unsupported model format or file type',
      type: 'unsupported_format',
      suggestion: 'Check the modelaudit documentation for supported file formats',
    };
  }
  if (message.includes('connection') || message.includes('network')) {
    return {
      error: 'Network or connection error during scan',
      type: 'network_error',
      suggestion:
        'Check your internet connection if the scan requires downloading external resources',
    };
  }
  if (message.includes('disk space') || message.includes('no space')) {
    return {
      error: 'Insufficient disk space',
      type: 'disk_space_error',
      suggestion: 'Free up disk space and try again',
    };
  }
  if (message.includes('python') && message.includes('version')) {
    return {
      error: 'Python version compatibility issue',
      type: 'python_version_error',
      suggestion: 'Check that you have a supported Python version installed',
    };
  }
  if (message.includes('no such option') || message.includes('unrecognized option')) {
    return {
      error: 'Invalid command line option provided to modelaudit',
      type: 'invalid_option_error',
      suggestion:
        'Check that all command line options are supported by the current modelaudit version',
    };
  }
  if (message.includes('usage:') && message.includes('try')) {
    return {
      error: 'Invalid command syntax or arguments',
      type: 'usage_error',
      suggestion: 'Review the command arguments. The modelaudit usage help is shown in stderr.',
    };
  }
  return { error: `Model scan failed with exit code ${code}` };
}

// Run model scan
modelAuditRouter.post('/scan', async (req: Request, res: Response): Promise<void> => {
  const bodyResult = ModelAuditSchemas.Scan.Request.safeParse(req.body);
  if (!bodyResult.success) {
    replyValidationError(res, bodyResult.error);
    return;
  }

  try {
    const { paths, options } = bodyResult.data;

    // Check if modelaudit is installed
    const { installed, version: scannerVersion } = await checkModelAuditInstalled();
    if (res.destroyed) {
      return;
    }
    if (!installed) {
      res.status(400).json({
        error: 'ModelAudit is not installed. Please install it using: pip install modelaudit',
      });
      return;
    }

    // Resolve paths to absolute paths
    const resolvedPaths: string[] = [];
    for (const inputPath of paths) {
      // Skip empty paths
      if (!inputPath || inputPath.trim() === '') {
        continue;
      }

      // Handle home directory expansion
      let expandedPath = inputPath;
      if (expandedPath.startsWith('~/')) {
        expandedPath = path.join(os.homedir(), expandedPath.slice(2));
      }

      const absolutePath = path.isAbsolute(expandedPath)
        ? expandedPath
        : path.resolve(process.cwd(), expandedPath);

      try {
        await fs.access(absolutePath);
      } catch (error) {
        if (res.destroyed) {
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        const message =
          code === 'ENOENT'
            ? `Path does not exist: ${inputPath} (resolved to: ${absolutePath})`
            : `Cannot access path: ${inputPath} (resolved to: ${absolutePath}, ${code ?? 'unknown error'})`;
        res.status(400).json({ error: message });
        return;
      }

      if (res.destroyed) {
        return;
      }
      resolvedPaths.push(absolutePath);
    }

    if (resolvedPaths.length === 0) {
      res.status(400).json({ error: 'No valid paths to scan' });
      return;
    }

    const normalizedOptions = {
      ...options,
      maxSize: options.maxSize ?? options.maxFileSize,
    };

    // Use the centralized CLI parser to build command arguments
    const effectiveVerbose = normalizedOptions.verbose !== false;
    const effectiveTimeout = normalizedOptions.timeout || 3600;
    const args = parseModelAuditArgs(resolvedPaths, {
      ...normalizedOptions,
      // Force JSON format for API responses (required for parsing)
      format: 'json',
      // Enable verbose mode by default for better debugging information
      verbose: effectiveVerbose, // Allow explicit false to disable
      // Set default timeout to 1 hour for large model scans
      timeout: effectiveTimeout,
      // Note: We handle persistence ourselves in this server route
    });

    logger.info(`Running model scan on: ${resolvedPaths.join(', ')}`);

    // Default to persisting results unless explicitly disabled
    const persist = normalizedOptions.persist !== false;

    // Track the scan
    telemetry.record('webui_api', {
      event: 'model_scan',
      pathCount: paths.length,
      hasBlacklist: (normalizedOptions.blacklist?.length ?? 0) > 0,
      hasScannerSelection: Boolean(
        normalizedOptions.scanners?.length || normalizedOptions.excludeScanner?.length,
      ),
      timeout: effectiveTimeout,
      verbose: effectiveVerbose,
      persist,
    });

    const safeRespond = (statusCode: 200 | 500, body: object) => {
      if (res.destroyed) {
        return;
      }
      const isSuccess = statusCode === 200;
      try {
        const parsed = isSuccess
          ? ModelAuditSchemas.Scan.Response.parse(body)
          : ModelAuditSchemas.Scan.ErrorResponse.parse(body);
        res.status(statusCode).json(parsed);
      } catch (parseError) {
        logger.error('safeRespond DTO parse failed; sending fallback envelope', {
          parseError,
          statusCode,
        });
        // An invalid success or error DTO must still produce a safe error envelope.
        const fallbackError =
          !isSuccess && 'error' in body && typeof body.error === 'string'
            ? body.error
            : 'Error processing scan results';
        res.status(500).json({ error: fallbackError });
      }
    };

    const pending = spawnModelAuditCapture(args, res);
    let result;
    try {
      result = await pending;
    } catch (error) {
      if (res.destroyed) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to start modelaudit: ${message}`);

      let errorMessage = 'Failed to start model scan';
      let suggestion = 'Make sure Python and modelaudit are installed and available in your PATH.';

      if (message.includes('ENOENT') || message.includes('not found')) {
        errorMessage = 'ModelAudit command not found';
        suggestion = 'Install modelaudit using: pip install modelaudit';
      } else if (message.includes('EACCES')) {
        errorMessage = 'Permission denied when trying to execute modelaudit';
        suggestion = 'Check that modelaudit is executable and you have the necessary permissions';
      }

      logger.error('Failed to start modelaudit', {
        error: message,
        command: 'modelaudit',
        args,
        paths: resolvedPaths,
      });
      safeRespond(500, {
        error: errorMessage,
        suggestion,
      });
      return;
    }
    if (res.destroyed) {
      return;
    }

    const { code, signal: closeSignal, stdout, stderr } = result;
    if (closeSignal !== null || code === null) {
      logger.error('Model scan process did not complete normally', {
        code,
        signal: closeSignal,
        stderr: stderr || undefined,
        command: 'modelaudit',
        args,
        paths: resolvedPaths,
      });
      safeRespond(500, {
        error:
          closeSignal === null
            ? 'Model scan process exited without an exit code'
            : `Model scan process terminated by signal ${closeSignal}`,
      });
      return;
    }
    // ModelAudit returns exit code 1 when it finds issues, which is expected
    if (code !== 0 && code !== 1) {
      logger.error(`Model scan process exited with code ${code}`);
      logger.error('Model scan failed', {
        exitCode: code,
        stderr: stderr || undefined,
        command: 'modelaudit',
        args,
        paths: resolvedPaths,
      });
      safeRespond(500, scanFailure(code, stderr));
      return;
    }

    try {
      const jsonOutput = stdout.trim();
      if (!jsonOutput) {
        logger.error('No output from model scan', {
          stderr: stderr || undefined,
          command: 'modelaudit',
          args,
          paths: resolvedPaths,
          exitCode: code,
        });
        safeRespond(500, {
          error: 'No output received from model scan',
          suggestion:
            'The scan may have failed silently. Check that the model files are valid and accessible.',
        });
        return;
      }

      let scanResults: ModelAuditScanResults;
      try {
        scanResults = parseCompleteModelAuditResults(JSON.parse(jsonOutput));
      } catch (parseError) {
        logger.error('Failed to parse model scan output', {
          parseError,
          output: jsonOutput.substring(0, 1000),
          stderr: stderr || undefined,
          command: 'modelaudit',
          args,
          paths: resolvedPaths,
          exitCode: code,
        });
        safeRespond(500, {
          error: 'Failed to parse scan results - invalid JSON output',
          suggestion:
            'The model scan may have produced invalid output. Check the raw output for error messages.',
        });
        return;
      }

      // Persist to database by default
      let auditId: string | undefined;
      if (persist) {
        try {
          const audit = await ModelAudit.create({
            name: normalizedOptions.name || `API scan ${new Date().toISOString()}`,
            author: normalizedOptions.author ?? undefined,
            modelPath: resolvedPaths.join(', '),
            results: {
              ...scanResults,
              rawOutput: jsonOutput, // Include raw output in persisted results
            },
            metadata: {
              paths: resolvedPaths,
              originalPaths: paths,
              options: {
                blacklist: normalizedOptions.blacklist,
                timeout: normalizedOptions.timeout,
                maxSize: normalizedOptions.maxSize,
                verbose: normalizedOptions.verbose,
                format: normalizedOptions.format,
                strict: normalizedOptions.strict,
                dryRun: normalizedOptions.dryRun,
                cache: normalizedOptions.cache,
                quiet: normalizedOptions.quiet,
                progress: normalizedOptions.progress,
                sbom: normalizedOptions.sbom,
                output: normalizedOptions.output,
                scanners: normalizedOptions.scanners,
                excludeScanner: normalizedOptions.excludeScanner,
              },
            },
            scannerVersion: scannerVersion ?? undefined,
            contentHash: scanResults.content_hash,
          });
          auditId = audit.id;
          logger.info(`Model scan results saved to database with ID: ${auditId}`);
        } catch (dbError) {
          logger.error(`Failed to save scan results to database: ${dbError}`);
          // Continue - we'll still return the results even if DB save failed
        }
      }

      // Return the scan results along with audit ID if saved
      safeRespond(200, {
        ...scanResults,
        rawOutput: jsonOutput, // Include the raw output from the scanner
        ...(auditId && { auditId }),
        persisted: persist && !!auditId,
      });
    } catch (error) {
      logger.error('Error processing model scan results', { error });
      safeRespond(500, {
        error: 'Error processing scan results',
      });
    }
  } catch (error) {
    if (!res.destroyed) {
      sendError(res, 500, 'Failed to start model scan', error);
    }
  }
});

// Get all model scans with pagination support
modelAuditRouter.get('/scans', async (req: Request, res: Response): Promise<void> => {
  const queryResult = ModelAuditSchemas.ListScans.Query.safeParse(req.query);
  if (!queryResult.success) {
    res.status(400).json({ error: z.prettifyError(queryResult.error) });
    return;
  }

  try {
    const { limit, offset, sort, order, search } = queryResult.data;

    const audits = await ModelAudit.getMany(limit, offset, sort, order, search);
    const total = await ModelAudit.count(search);

    res.json(
      ModelAuditSchemas.ListScans.Response.parse({
        scans: audits.map((audit) => audit.toJSON()),
        total,
        limit,
        offset,
      }),
    );
  } catch (error) {
    sendError(res, 500, 'Failed to fetch model scans', error);
  }
});

// IMPORTANT: /scans/latest must be defined BEFORE /scans/:id to prevent
// "latest" from being matched as an :id parameter
// Get the latest/most recent model scan
modelAuditRouter.get('/scans/latest', async (_req: Request, res: Response): Promise<void> => {
  try {
    const audits = await ModelAudit.getMany(1, 0, 'createdAt', 'desc');

    if (audits.length === 0) {
      res.status(404).json({ error: 'No scans found' });
      return;
    }

    res.json(ModelAuditSchemas.GetLatestScan.Response.parse(audits[0].toJSON()));
  } catch (error) {
    sendError(res, 500, 'Failed to fetch latest model scan', error);
  }
});

// Get specific model scan by ID (must be after /scans/latest)
modelAuditRouter.get('/scans/:id', async (req: Request, res: Response): Promise<void> => {
  const paramsResult = ModelAuditSchemas.GetScan.Params.safeParse(req.params);
  if (!paramsResult.success) {
    res.status(400).json({ error: z.prettifyError(paramsResult.error) });
    return;
  }

  try {
    const audit = await ModelAudit.findById(paramsResult.data.id);

    if (!audit) {
      res.status(404).json({ error: 'Model scan not found' });
      return;
    }

    res.json(ModelAuditSchemas.GetScan.Response.parse(audit.toJSON()));
  } catch (error) {
    sendError(res, 500, 'Failed to fetch model scan', error);
  }
});

// Delete model scan
modelAuditRouter.delete('/scans/:id', async (req: Request, res: Response): Promise<void> => {
  const paramsResult = ModelAuditSchemas.DeleteScan.Params.safeParse(req.params);
  if (!paramsResult.success) {
    res.status(400).json({ error: z.prettifyError(paramsResult.error) });
    return;
  }

  try {
    const audit = await ModelAudit.findById(paramsResult.data.id);

    if (!audit) {
      res.status(404).json({ error: 'Model scan not found' });
      return;
    }

    await audit.delete();
    res.json(
      ModelAuditSchemas.DeleteScan.Response.parse({
        success: true,
        message: 'Model scan deleted successfully',
      }),
    );
  } catch (error) {
    sendError(res, 500, 'Failed to delete model scan', error);
  }
});
