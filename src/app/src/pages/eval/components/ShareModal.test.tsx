import { mockClipboard, mockDocumentExecCommand, mockWindowOpen } from '@app/tests/browserMocks';
import { callApi } from '@app/utils/api';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
    mockClipboard();
    mockDocumentExecCommand();
    // Mock successful domain check by default
    mockCallApi.mockResolvedValue(
      Response.json({
        domain: 'localhost:3000',
        isCloudEnabled: false,
      }),
    );
  });

  it('does not render when closed', () => {
    render(<ShareModal {...defaultProps} open={false} />);
    expect(screen.queryByText('Share Evaluation')).not.toBeInTheDocument();
  });

  it('shows loading state initially', async () => {
    mockOnShare.mockImplementation(() => new Promise(() => {})); // Never resolves
    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Generating share link...')).toBeInTheDocument();
    });
  });

  it('displays signup prompt when cloud is not enabled', async () => {
    mockCallApi.mockResolvedValue(
      Response.json({
        domain: 'promptfoo.app',
        isCloudEnabled: false,
      }),
    );

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Share Evaluation')).toBeInTheDocument();
      expect(
        screen.getByText(/You need to be logged in to your Promptfoo cloud account/),
      ).toBeInTheDocument();
      expect(screen.getByText('Take me there')).toBeInTheDocument();
    });
  });

  it('displays share URL when successfully generated', async () => {
    const testUrl = 'https://promptfoo.app/eval/test-id';
    mockOnShare.mockResolvedValue(testUrl);

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Your eval is ready to share')).toBeInTheDocument();
      expect(screen.getByDisplayValue(testUrl)).toBeInTheDocument();
    });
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

  it('handles copy to clipboard functionality', async () => {
    const testUrl = 'https://promptfoo.app/eval/test-id';
    mockOnShare.mockResolvedValue(testUrl);

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue(testUrl)).toBeInTheDocument();
    });

    const copyButton = screen.getByLabelText('Copy share URL');
    expect(copyButton).toBeInTheDocument();
    await userEvent.click(copyButton);

    expect(document.execCommand).toHaveBeenCalledWith('copy');
  });

  it('displays error when domain check fails', async () => {
    mockCallApi.mockResolvedValue(
      Response.json(
        {
          error: 'Domain check failed',
        },
        { status: 500 },
      ),
    );

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Error')).toBeInTheDocument();
      expect(screen.getByText('Domain check failed')).toBeInTheDocument();
    });
  });

  it('displays error when share URL generation fails', async () => {
    mockOnShare.mockRejectedValue(new Error('Failed to generate share URL'));

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Error')).toBeInTheDocument();
      expect(screen.getByText('Failed to generate share URL')).toBeInTheDocument();
    });
  });

  it('does not rerun the domain check after share URL generation fails', async () => {
    mockOnShare.mockRejectedValueOnce(new Error('Failed to generate share URL'));

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Failed to generate share URL')).toBeInTheDocument();
    });

    expect(mockCallApi).toHaveBeenCalledTimes(1);
    expect(mockCallApi).toHaveBeenCalledWith('/results/share/check-domain?id=test-eval-id');
  });

  it('calls onClose when close button is clicked', async () => {
    const testUrl = 'https://promptfoo.app/eval/test-id';
    mockOnShare.mockResolvedValue(testUrl);

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Your eval is ready to share')).toBeInTheDocument();
    });

    // There are two buttons with name "Close" - the visible text button and the X icon button with sr-only text
    // We want the visible text button which is the first one in the DOM
    const closeButtons = screen.getAllByRole('button', { name: 'Close' });
    await userEvent.click(closeButtons[0]);

    expect(mockOnClose).toHaveBeenCalled();
  });

  it('opens external link when "Take me there" is clicked', async () => {
    mockCallApi.mockResolvedValue(
      Response.json({
        domain: 'promptfoo.app',
        isCloudEnabled: false,
      }),
    );

    const mockOpen = mockWindowOpen();

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Take me there')).toBeInTheDocument();
    });

    const takeButton = screen.getByText('Take me there');
    await userEvent.click(takeButton);

    expect(mockOpen).toHaveBeenCalledWith('https://www.promptfoo.app', '_blank');
  });

  it('shows organization access message for shared URLs', async () => {
    const testUrl = 'https://promptfoo.app/eval/test-id';
    mockOnShare.mockResolvedValue(testUrl);

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(
        screen.getByText('This URL is accessible to users with access to your organization.'),
      ).toBeInTheDocument();
    });
  });

  it('always displays organization access message when share URL is present', async () => {
    const testUrl = 'https://promptfoo.app/eval/test-id';
    mockOnShare.mockResolvedValue(testUrl);

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Your eval is ready to share')).toBeInTheDocument();
    });

    expect(
      screen.getByText('This URL is accessible to users with access to your organization.'),
    ).toBeInTheDocument();
  });

  it('skips signup prompt when isCloudEnabled is true', async () => {
    mockCallApi.mockResolvedValue(
      Response.json({
        domain: 'any-domain.com',
        isCloudEnabled: true,
      }),
    );
    const testUrl = 'https://promptfoo.app/eval/test-id';
    mockOnShare.mockResolvedValue(testUrl);

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Your eval is ready to share')).toBeInTheDocument();
      expect(screen.getByDisplayValue(testUrl)).toBeInTheDocument();
      expect(
        screen.queryByText(/You need to be logged in to your Promptfoo cloud account/),
      ).not.toBeInTheDocument();
    });
  });

  it('handles missing domain in API response gracefully', async () => {
    mockCallApi.mockResolvedValue(
      Response.json({
        isCloudEnabled: false,
      }),
    );

    render(<ShareModal {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Error')).toBeInTheDocument();
      expect(screen.getByText('Failed to check share domain')).toBeInTheDocument();
    });
  });

  it('generates share URL for non-public domain without signup prompt', async () => {
    const testUrl = 'https://example.com/shared/test-eval-id';
    mockOnShare.mockResolvedValue(testUrl);

    render(<ShareModal {...defaultProps} />);

    expect(screen.getByText('Generating share link...')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('Your eval is ready to share')).toBeInTheDocument();
      expect(screen.getByDisplayValue(testUrl)).toBeInTheDocument();
    });

    expect(
      screen.queryByText(/You need to be logged in to your Promptfoo cloud account/),
    ).toBeNull();
  });

  it('refetches domain check and generates new share URL when evalId changes', async () => {
    const testUrl1 = 'https://promptfoo.app/eval/test-id-1';
    const testUrl2 = 'https://promptfoo.app/eval/test-id-2';

    // Must return a fresh Response for each call since Response body can only be consumed once
    mockCallApi.mockImplementation(() =>
      Promise.resolve(
        Response.json({
          domain: 'localhost:3000',
          isCloudEnabled: false,
        }),
      ),
    );

    mockOnShare.mockImplementation(async (id: string) => {
      if (id === 'test-eval-id-1') {
        return testUrl1;
      } else if (id === 'test-eval-id-2') {
        return testUrl2;
      }
      throw new Error(`Unexpected evalId: ${id}`);
    });

    const { rerender } = render(<ShareModal {...defaultProps} evalId="test-eval-id-1" />);

    await waitFor(() => {
      expect(screen.getByText('Your eval is ready to share')).toBeInTheDocument();
      expect(screen.getByDisplayValue(testUrl1)).toBeInTheDocument();
    });

    rerender(<ShareModal {...defaultProps} evalId="test-eval-id-2" />);

    await waitFor(() => {
      expect(mockOnShare).toHaveBeenCalledWith('test-eval-id-2');
    });

    await waitFor(() => {
      expect(screen.getByText('Your eval is ready to share')).toBeInTheDocument();
      expect(screen.getByDisplayValue(testUrl2)).toBeInTheDocument();
    });
  });
});
