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

  it('checks the exact evaluation ID and allows a custom share host', async () => {
    const id = 'eval&other#copy';
    const link = 'https://team.example/promptfoo.app';
    mockCallApi.mockResolvedValueOnce(Response.json({ domain: link, isCloudEnabled: false }));
    mockOnShare.mockResolvedValueOnce(link);
    render(<ShareModal {...defaultProps} evalId={id} />);
    expect(await screen.findByDisplayValue(link)).toBeInTheDocument();
    expect(mockCallApi).toHaveBeenCalledWith('/results/share/check-domain?id=eval%26other%23copy');
    expect(mockOnShare).toHaveBeenCalledWith(id);
  });

  it('requires login for a public host with a trailing DNS dot', async () => {
    mockCallApi.mockResolvedValueOnce(
      Response.json({ domain: 'https://www.promptfoo.app.:443', isCloudEnabled: false }),
    );
    render(<ShareModal {...defaultProps} />);
    expect(await screen.findByText(/logged in to your Promptfoo cloud account/)).toBeVisible();
    expect(mockOnShare).not.toHaveBeenCalled();
  });

  it('shows an error instead of waiting indefinitely for an empty link', async () => {
    mockOnShare.mockResolvedValueOnce('');
    render(<ShareModal {...defaultProps} />);
    expect(await screen.findByText('Failed to generate share URL')).toBeInTheDocument();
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
