const { createLoggerModule } = await vi.hoisted(async () => import('../../factories/logger'));

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/logger', () => createLoggerModule());

import { calculateGoogleCostFromUsage } from '../../../src/providers/google/util';

const { createEmptyGlobFactory } = await vi.hoisted(() => import('../../factories/moduleMocks'));
const { readFileSync: readFixture } = await vi.importActual<typeof import('node:fs')>('node:fs');

// Create a comprehensive mock for Google Auth Library
// This prevents the real library from reading ~/.config/gcloud/ or environment
const googleAuthMock = vi.hoisted(() => {
  const mockAuthInstance = {
    getClient: vi.fn().mockResolvedValue({ name: 'mockClient' }),
    fromJSON: vi.fn().mockImplementation((credentials: any) => {
      return Promise.resolve({ name: 'mockCredentialClient', credentials });
    }),
    getProjectId: vi.fn().mockResolvedValue('google-auth-project'),
  };

  return {
    GoogleAuth: vi.fn().mockImplementation(function (this: any) {
      // Return the mock instance
      Object.assign(this, mockAuthInstance);
      return this;
    }),
    mockAuthInstance, // Export for test access
  };
});

function resetGoogleAuthMock() {
  const { GoogleAuth, mockAuthInstance } = googleAuthMock;

  mockAuthInstance.getClient.mockReset();
  mockAuthInstance.fromJSON.mockReset();
  mockAuthInstance.getProjectId.mockReset();
  GoogleAuth.mockReset();

  mockAuthInstance.getClient.mockResolvedValue({ name: 'mockClient' });
  mockAuthInstance.fromJSON.mockImplementation((credentials: any) => {
    return Promise.resolve({ name: 'mockCredentialClient', credentials });
  });
  mockAuthInstance.getProjectId.mockResolvedValue('google-auth-project');
  GoogleAuth.mockImplementation(function (this: any) {
    Object.assign(this, mockAuthInstance);
    return this;
  });
}

// Mock both the module and dynamic imports
vi.mock('google-auth-library', () => googleAuthMock);

vi.mock('glob', createEmptyGlobFactory());

vi.mock('fs', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    existsSync: vi.fn().mockImplementation(function (path) {
      // Block gcloud config directory access
      if (
        typeof path === 'string' &&
        (path.includes('.config/gcloud') || path.includes('gcloud/configurations'))
      ) {
        return false;
      }
      if (path === 'file://system_instruction.json') {
        return true;
      }
      return false;
    }),

    readFileSync: vi.fn().mockImplementation(function (path) {
      // Block gcloud config file reads
      if (
        typeof path === 'string' &&
        (path.includes('.config/gcloud') || path.includes('gcloud/configurations'))
      ) {
        throw new Error('ENOENT: no such file or directory');
      }
      if (path === 'file://system_instruction.json') {
        return 'system instruction';
      }
      throw new Error(`Mock file not found: ${path}`);
    }),

    writeFileSync: vi.fn(),
    statSync: vi.fn(),
    mkdirSync: vi.fn(),
  };
});

describe('util', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGoogleAuthMock();
  });

  describe('calculateGoogleCost', () => {
    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('prices an unlisted model with explicit rates for each reported modality', () => {
      const usage = {
        promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 20 }],
        cachedContentTokenCount: 50,
        candidatesTokensDetails: [{ modality: 'VIDEO', tokenCount: 2 }],
      };
      const config = {
        inputCost: 1e-6,
        audioInputCost: 3e-6,
        outputCost: 2e-6,
        videoOutputCost: 5e-6,
      };
      expect(
        calculateGoogleCostFromUsage('future-model', config, 100, 10, false, usage),
      ).toBeCloseTo((80 + 20 * 3 + 8 * 2 + 2 * 5) / 1e6, 12);
      expect(
        calculateGoogleCostFromUsage(
          'future-model',
          { audioInputCost: 3e-6 },
          100,
          0,
          false,
          usage,
        ),
      ).toBeUndefined();
      expect(
        calculateGoogleCostFromUsage('future-model', { audioInputCost: 3e-6 }, 20, 0, false, usage),
      ).toBeCloseTo(60e-6, 12);
    });
  });
});
