import fs from 'fs';
import path from 'path';

import { Chalk } from 'chalk';
import winston from 'winston';
import cliState from './cliState';
import { getEnvBool, getEnvString } from './envars';
import { getConfigDirectoryPath } from './util/config/manage';
import { safeJsonStringify } from './util/json';
import { getLogFiles } from './util/logFiles';
import { sanitizeObject, sanitizeUrl, sanitizeUrlEncodedString } from './util/sanitizer';

// Named construction also works when the CommonJS bundle loads Chalk as an ES module.
const chalk = new Chalk();
const MAX_LOG_FILES = 50;

type LogCallback = (message: string) => void;
export let globalLogCallback: LogCallback | null = null;

export function setLogCallback(callback: LogCallback | null) {
  globalLogCallback = callback;
}

export function clearLogCallbackIfOwned(callback: LogCallback | null) {
  if (callback && globalLogCallback === callback) {
    globalLogCallback = null;
  }
}

// Global configuration for structured logging
let useStructuredLogging = false;

export function setStructuredLogging(enabled: boolean) {
  useStructuredLogging = enabled;
}

export const LOG_LEVELS = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
} as const;

type LogLevel = keyof typeof LOG_LEVELS;

function isLogLevel(level: string): level is LogLevel {
  return Object.prototype.hasOwnProperty.call(LOG_LEVELS, level);
}

function configuredLogLevel(): LogLevel {
  const level = getEnvString('LOG_LEVEL', 'info');
  return isLogLevel(level) ? level : 'info';
}

/**
 * Context object for sanitized logging
 * Allows passing structured data that will be automatically sanitized
 */
export interface SanitizedLogContext {
  url?: string;
  headers?: Record<string, string>;
  body?: unknown;
  queryParams?: Record<string, string>;
  [key: string]: unknown;
}

// Lazy source map support - only loaded when debug is enabled
let sourceMapSupportInitializationPromise: Promise<void> | null = null;

// Shutdown state tracking - prevents writes once logger closure begins
let isLoggerShuttingDown = false;

// Setter for testing purposes
export function setLoggerShuttingDown(value: boolean): void {
  isLoggerShuttingDown = value;
}

// Getter for testing purposes
export function getLoggerShuttingDown(): boolean {
  return isLoggerShuttingDown;
}

export function initializeSourceMapSupport(): Promise<void> {
  sourceMapSupportInitializationPromise ??= (async () => {
    try {
      const sourceMapSupport = await import('source-map-support');
      sourceMapSupport.install();
    } catch {
      // The optional dev dependency can be unavailable. Allow the next call to retry.
      sourceMapSupportInitializationPromise = null;
    }
  })();

  return sourceMapSupportInitializationPromise;
}

/**
 * Gets the caller location (filename and line number)
 * @returns String with file location information
 */
export function getCallerLocation(): string {
  try {
    const error = new Error('stack trace capture');
    const stack = error.stack?.split('\n') || [];

    // Skip first 3 lines (Error, getCallerLocation, and the logger method)
    const callerLine = stack[3];

    if (callerLine) {
      // Handle different stack trace formats
      const matchParens = callerLine.match(/at (?:.*) \((.+):(\d+):(\d+)\)/);
      const matchNormal = callerLine.match(/at (.+):(\d+):(\d+)/);

      const match = matchParens || matchNormal;
      if (match) {
        // matchParens has filePath at index 1, matchNormal has it at index 1 too
        const filePath = match[1];
        const line = match[2];

        // Get just the filename from the path
        const fileName = path.basename(filePath);
        return `[${fileName}:${line}]`;
      }
    }
  } catch {
    // Silently handle any errors in stack trace parsing
  }

  return '';
}

/**
 * Log input can be a simple string or a structured object with message field.
 * Structured objects are used when setStructuredLogging(true) is enabled.
 */
type LogInput = string | { message: string; [key: string]: unknown };
type StrictLogMethod = (input: LogInput) => winston.Logger;
type StrictLogger = Omit<winston.Logger, keyof typeof LOG_LEVELS> & {
  [K in keyof typeof LOG_LEVELS]: StrictLogMethod;
};

/**
 * Extracts the actual message string from potentially nested info objects
 */
function extractMessage(info: winston.Logform.TransformableInfo): string {
  if (typeof info.message === 'object' && info.message !== null && 'message' in info.message) {
    return typeof info.message.message === 'string'
      ? info.message.message
      : String(info.message.message);
  }

  return typeof info.message === 'string' ? info.message : JSON.stringify(info.message);
}

export const consoleFormatter = winston.format.printf(
  (info: winston.Logform.TransformableInfo): string => {
    const message = extractMessage(info);

    // Call the callback if it exists
    if (globalLogCallback) {
      globalLogCallback(message);
    }

    const location = info.location ? `${info.location} ` : '';

    if (info.level === 'error') {
      return chalk.red(`${location}${message}`);
    } else if (info.level === 'warn') {
      return chalk.yellow(`${location}${message}`);
    } else if (info.level === 'info') {
      return `${location}${message}`;
    } else if (info.level === 'debug') {
      return `${chalk.cyan(location)}${message}`;
    }
    throw new Error(`Invalid log level: ${info.level}`);
  },
);

export const fileFormatter = winston.format.printf(
  (info: winston.Logform.TransformableInfo): string => {
    const timestamp = new Date().toISOString();
    const location = info.location ? ` ${info.location}` : '';
    const message = extractMessage(info);

    return `${timestamp} [${info.level.toUpperCase()}]${location}: ${message}`;
  },
);

export const winstonLogger = winston.createLogger({
  levels: LOG_LEVELS,
  transports: [
    new winston.transports.Console({
      level: configuredLogLevel(),
      // Commands that print a machine-readable payload (SARIF/JSON) to stdout
      // set PROMPTFOO_LOG_TO_STDERR so log lines are routed to stderr and
      // cannot corrupt that payload. Read via getEnvString (not getEnvBool):
      // this runs at module init, and getEnvString is the only envars export
      // logger init already depends on, so partial test mocks stay valid.
      ...(getEnvString('PROMPTFOO_LOG_TO_STDERR') === 'true'
        ? { stderrLevels: Object.keys(LOG_LEVELS) }
        : {}),
      format: winston.format.combine(winston.format.simple(), consoleFormatter),
    }),
  ],
});

export function getLogLevel(): LogLevel {
  return winstonLogger.transports[0].level as LogLevel;
}

export function setLogLevel(level: LogLevel) {
  if (isLogLevel(level)) {
    winstonLogger.transports[0].level = level;

    if (level === 'debug') {
      void initializeSourceMapSupport();
    }
  } else {
    throw new Error(`Invalid log level: ${level}`);
  }
}

export function isDebugEnabled(): boolean {
  return getLogLevel() === 'debug';
}

/**
 * Creates log directory and cleans up old log files
 * Respects PROMPTFOO_LOG_DIR environment variable to customize log location
 */
function setupLogDirectory(): string {
  const configDir = getConfigDirectoryPath(true);
  const logDir = getEnvString('PROMPTFOO_LOG_DIR')
    ? path.resolve(getEnvString('PROMPTFOO_LOG_DIR')!)
    : path.join(configDir, 'logs');

  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }

  // Clean up old log files
  try {
    const logFiles = getLogFiles(logDir);

    // Remove old files
    if (logFiles.length >= MAX_LOG_FILES) {
      logFiles.slice(MAX_LOG_FILES).forEach((file) => {
        try {
          fs.unlinkSync(file.path);
        } catch (error) {
          logger.warn(`Error removing old log file: ${file.name} ${error}`);
        }
      });
    }
  } catch (error) {
    logger.warn(`Error cleaning up old log files: ${error}`);
  }

  return logDir;
}

/**
 * Creates a new log file for the current CLI run
 */
function createRunLogFile(
  level: 'debug' | 'error',
  { date = new Date() }: { date?: Date } = {},
): string {
  const logDir = setupLogDirectory();
  const timestamp = date.toISOString().replace(/[:.]/g, '-').replace('T', '_').split('.')[0];
  const logFile = path.join(logDir, `promptfoo-${level}-${timestamp}.log`);
  return logFile;
}

/**
 * Initialize per-run logging
 */
export function initializeRunLogging({
  structuredOutput = false,
}: {
  structuredOutput?: boolean;
} = {}): void {
  // Console configuration belongs to process startup, after argv env files load.
  // Never refresh the shared transport from individual evaluation env scopes.
  setLogLevel(structuredOutput ? 'error' : configuredLogLevel());
  Object.assign(winstonLogger.transports[0], {
    stderrLevels:
      structuredOutput || getEnvBool('PROMPTFOO_LOG_TO_STDERR')
        ? Object.fromEntries(Object.keys(LOG_LEVELS).map((level) => [level, true]))
        : {},
  });

  try {
    const date = new Date();
    if (!getEnvBool('PROMPTFOO_DISABLE_DEBUG_LOG', false)) {
      cliState.debugLogFile = createRunLogFile('debug', { date });
      const runLogTransport = new winston.transports.File({
        filename: cliState.debugLogFile,
        level: 'debug', // Capture all levels in the file
        format: winston.format.combine(winston.format.simple(), fileFormatter),
      });
      winstonLogger.add(runLogTransport);
    }

    if (!getEnvBool('PROMPTFOO_DISABLE_ERROR_LOG', false)) {
      cliState.errorLogFile = createRunLogFile('error', { date });
      const errorLogTransport = new winston.transports.File({
        filename: cliState.errorLogFile,
        level: 'error',
        format: winston.format.combine(winston.format.simple(), fileFormatter),
      });
      winstonLogger.add(errorLogTransport);
    }
  } catch (error) {
    logger.warn(`Error creating run log file: ${error}`);
  }
}

/**
 * Creates a logger method for the specified log level.
 * Accepts either a string message or a structured object with a message field.
 */
function createLogMethod(level: keyof typeof LOG_LEVELS): StrictLogMethod {
  return (input: LogInput) => {
    const location =
      level === 'debug' ? getCallerLocation() : isDebugEnabled() ? getCallerLocation() : '';

    if (level === 'debug') {
      void initializeSourceMapSupport();
    }

    // Preserve sanitized context for transports that consume structured fields.
    const info = typeof input === 'string' ? { message: input } : input;
    return winstonLogger[level]({ ...info, location });
  };
}

// Internal logger implementation
let internalLogger: StrictLogger = Object.assign({}, winstonLogger, {
  error: createLogMethod('error'),
  warn: createLogMethod('warn'),
  info: createLogMethod('info'),
  debug: createLogMethod('debug'),
  add: winstonLogger.add.bind(winstonLogger),
  remove: winstonLogger.remove.bind(winstonLogger),
  transports: winstonLogger.transports,
}) as StrictLogger & {
  add: typeof winstonLogger.add;
  remove: typeof winstonLogger.remove;
  transports: typeof winstonLogger.transports;
};

/**
 * Replace the logger instance with a custom logger
 * Useful for integrating with external logging systems
 * @param customLogger - Logger instance that implements the required interface
 * @throws Error if customLogger is missing required methods
 */
export function setLogger(customLogger: Pick<StrictLogger, 'debug' | 'info' | 'warn' | 'error'>) {
  // Validate that customLogger is not null or undefined
  if (!customLogger || typeof customLogger !== 'object') {
    throw new Error('Custom logger must be a valid object with required logging methods.');
  }

  // Runtime validation guards
  const requiredMethods = ['debug', 'info', 'warn', 'error'] as const;

  const missingMethods = requiredMethods.filter(
    (method) => typeof customLogger[method] !== 'function',
  );

  if (missingMethods.length > 0) {
    throw new Error(
      `Custom logger is missing required methods: ${missingMethods.join(', ')}. ` +
        'Logger must implement { debug: Function; info: Function; warn: Function; error: Function }',
    );
  }

  internalLogger = customLogger as StrictLogger;
}

const URL_ATTRIBUTES = new Set(['url', 'url.full', 'url.original', 'url.path', 'http.target']);

/** Keep non-secret URL components in OpenTelemetry spans and log contexts. */
export function sanitizeUrlAttribute(key: string, value: string) {
  if (key === 'url.query' || key === 'url.fragment') {
    const prefix = /^[?#]/.test(value) ? value[0] : '';
    return prefix + sanitizeUrlEncodedString(value.slice(prefix.length));
  }
  return URL_ATTRIBUTES.has(key) || key.endsWith('.url') ? sanitizeUrl(value) : value;
}

function sanitizeContext(context: SanitizedLogContext): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) {
    fields[key] =
      typeof value === 'string' ? sanitizeUrlAttribute(key.toLowerCase(), value) : value;
  }
  return sanitizeObject(fields, { context: 'log context' });
}

/**
 * Creates a log method that accepts an optional context parameter.
 * If context is provided, it will be sanitized and formatted.
 *
 * When structured logging is enabled (via setStructuredLogging(true)):
 * - Passes { ...context, message } object to the logger
 * - Ideal for cloud logging integrations that expect structured data
 *
 * When structured logging is disabled (default):
 * - Formats context as JSON string appended to message
 * - Suitable for CLI/console output
 */
function createLogMethodWithContext(
  level: keyof typeof LOG_LEVELS,
): (message: string, context?: SanitizedLogContext) => void {
  return (message: string, context?: SanitizedLogContext) => {
    // Prevent new writes once shutdown starts
    if (isLoggerShuttingDown) {
      return;
    }

    if (!context) {
      internalLogger[level](message);
      return;
    }

    const sanitized = sanitizeContext(context);

    if (useStructuredLogging) {
      // Structured mode: pass object with message field for cloud logging systems
      internalLogger[level]({ ...sanitized, message });
    } else {
      // Default mode: format as string for CLI/console output
      const contextStr = safeJsonStringify(sanitized, true);
      internalLogger[level](`${message}\n${contextStr}`);
    }
  };
}

// Wrapper that delegates to the current logger instance
const logger = {
  error: createLogMethodWithContext('error'),
  warn: createLogMethodWithContext('warn'),
  info: createLogMethodWithContext('info'),
  debug: createLogMethodWithContext('debug'),
  add: (transport: winston.transport) =>
    internalLogger.add ? internalLogger.add(transport) : undefined,
  remove: (transport: winston.transport) =>
    internalLogger.remove ? internalLogger.remove(transport) : undefined,
  get transports() {
    return internalLogger.transports || [];
  },
  get level() {
    return internalLogger.transports?.[0]?.level || 'info';
  },
  set level(newLevel: string) {
    if (internalLogger.transports?.[0]) {
      internalLogger.transports[0].level = newLevel;
    }
  },
};

/**
 * Logs request/response details in a formatted way
 * @param url - Request URL
 * @param requestBody - Request body object
 * @param response - Response object (optional)
 * @param error - Whether to log as error (true) or debug (false)
 */
export async function logRequestResponse(options: {
  url: string;
  requestBody: BodyInit | null | undefined;
  requestMethod: string;
  response?: Response | null;
  error?: boolean;
}): Promise<void> {
  const { url, requestBody, requestMethod, response, error } = options;

  const logMethod = error ? logger.error : logger.debug;

  let responseText = '';
  if (response) {
    try {
      responseText = await response.clone().text();
    } catch {
      responseText = 'Unable to read response';
    }
  }
  const logObject = {
    message: 'API request',
    url: sanitizeUrl(url),
    method: requestMethod,
    requestBody: sanitizeObject(requestBody, { context: 'request body' }),
    ...(response && {
      status: response.status,
      statusText: response.statusText,
    }),
    ...(responseText && { response: responseText }),
  };

  if (useStructuredLogging) {
    // Pass message and context separately to use the wrapper's structured logging path.
    // This ensures proper typing and consistent handling with other structured log calls.
    const { message, ...context } = logObject;
    logMethod(message, context);
  } else {
    logMethod('Api Request', logObject);
  }
}

/**
 * Close all file transports and cleanup logger resources
 * Should be called during graceful shutdown to prevent event loop hanging
 *
 * IMPORTANT: All logging should be done BEFORE calling this function
 */
export async function closeLogger(): Promise<void> {
  // Set shutdown flag FIRST to prevent new writes during cleanup
  setLoggerShuttingDown(true);
  try {
    const fileTransports = winstonLogger.transports.filter(
      (transport) => transport instanceof winston.transports.File,
    );

    if (fileTransports.length === 0) {
      return;
    }

    // Winston ends transports in _final() before its readable buffer has drained.
    // Deliver queued records first so backpressure cannot cause writes after end.
    if (winstonLogger.readableLength > 0 || winstonLogger.writableLength > 0) {
      await new Promise<void>((resolve) => {
        const checkDrained = () => {
          if (winstonLogger.readableLength === 0 && winstonLogger.writableLength === 0) {
            winstonLogger.off('data', afterWrite);
            winstonLogger.off('drain', afterWrite);
            resolve();
          }
        };
        // The transform's write callback runs after it emits data.
        const afterWrite = () => queueMicrotask(checkDrained);
        winstonLogger.on('data', afterWrite);
        winstonLogger.on('drain', afterWrite);
        afterWrite();
      });
    }

    // File transport finish waits for the underlying file stream to flush.
    await new Promise<void>((resolve) => {
      winstonLogger.once('finish', resolve);
      winstonLogger.end();
    });

    for (const transport of fileTransports) {
      winstonLogger.remove(transport);
    }
  } catch (error) {
    // Can't use logger here since we're shutting it down
    console.error(`Error closing logger: ${error}`);
  }
}

// Initialize source maps if debug is enabled at startup
if (getEnvString('LOG_LEVEL', 'info') === 'debug') {
  void initializeSourceMapSupport();
}

export default logger;
