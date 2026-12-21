import { callApi } from '@app/utils/api';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ShareModal from './ShareModal';

// Mock the API utility
vi.mock('@app/utils/api', () => ({
  callApi: vi.fn(),
}));

describe('ShareModal', () => {
  const mockOnClose = vi.fn();
  const mockOnShare = vi.fn();
  const mockCallApi = vi.mocked(callApi);

  const defaultProps = {
    open: true,
    onClose: mockOnClose,
    evalId: 'test-eval-id',
    onShare: mockOnShare,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock successful domain check by default
    mockCallApi.mockResolvedValue(
      Response.json({
        domain: 'localhost:3000',
        isCloudEnabled: false,
      }),
    );
  });

  it.each(['success', 'error'])(
    'keeps the current evaluation link when the previous request finishes with %s',
    async (outcome) => {
      mockCallApi.mockImplementation(async () =>
        Response.json({ domain: 'localhost:3000', isCloudEnabled: false }),
      );
      const previousUrl = 'https://app.example/eval/previous';
      const currentUrl = 'https://app.example/eval/current';
      let settlePreviousRequest!: () => void;
      const previousRequest = new Promise<string>((resolve, reject) => {
        settlePreviousRequest =
          outcome === 'success'
            ? () => resolve(previousUrl)
            : () => reject(new Error('Previous request failed'));
      });
      mockOnShare.mockImplementation(async (id) =>
        id === 'previous' ? previousRequest : currentUrl,
      );
      const { rerender } = render(<ShareModal {...defaultProps} evalId="previous" />);
      await waitFor(() => expect(mockOnShare).toHaveBeenCalledWith('previous'));

      rerender(<ShareModal {...defaultProps} evalId="current" />);
      await waitFor(() => expect(mockOnShare).toHaveBeenCalledWith('current'));
      expect(await screen.findByDisplayValue(currentUrl)).toBeInTheDocument();

      await act(async () => settlePreviousRequest());

      expect(screen.getByDisplayValue(currentUrl)).toBeInTheDocument();
      expect(screen.queryByDisplayValue(previousUrl)).not.toBeInTheDocument();
      expect(screen.queryByText('Failed to generate share URL')).not.toBeInTheDocument();
    },
  );

  it('keeps one share request when the same evaluation rerenders with a new callback', async () => {
    mockCallApi.mockImplementation(async () =>
      Response.json({ domain: 'localhost:3000', isCloudEnabled: false }),
    );
    const link = 'https://app.example/eval/test-eval-id';
    let finishRequest!: (url: string) => void;
    mockOnShare.mockImplementation(
      () => new Promise<string>((resolve) => (finishRequest = resolve)),
    );
    const updatedOnShare = vi.fn().mockResolvedValue(link);
    const { rerender } = render(<ShareModal {...defaultProps} />);
    await waitFor(() => expect(mockOnShare).toHaveBeenCalledTimes(1));

    rerender(<ShareModal {...defaultProps} onShare={updatedOnShare} />);
    await act(async () => finishRequest(link));

    expect(await screen.findByDisplayValue(link)).toBeInTheDocument();
    expect(mockCallApi).toHaveBeenCalledTimes(1);
    expect(updatedOnShare).not.toHaveBeenCalled();
  });
});
