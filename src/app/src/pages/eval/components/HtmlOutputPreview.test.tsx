import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import HtmlOutputPreview, { buildPreviewDocument, readHtmlPreview } from './HtmlOutputPreview';

describe('HTML artifact preview', () => {
  it('requires an explicit valid HTML artifact instead of executing arbitrary text', () => {
    expect(readHtmlPreview('<html><script>alert(1)</script></html>')).toBeUndefined();
    expect(readHtmlPreview({ html: '' })).toBeUndefined();
    expect(readHtmlPreview({ html: 42 })).toBeUndefined();
    expect(readHtmlPreview({ html: '<svg></svg>', title: 'Animation' })).toEqual({
      html: '<svg></svg>',
      title: 'Animation',
    });
  });

  it('places restrictions before submitted scripts and uses an opaque-origin sandbox', () => {
    const html = '<script>window.example = 1</script><h1>Example</h1>';
    const document = buildPreviewDocument(html);
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(document.indexOf('<script>'));
    expect(document).toContain("connect-src 'none'");
    render(<HtmlOutputPreview preview={{ html, title: 'Example' }} />);
    expect(screen.getByTitle('Example')).toHaveAttribute('sandbox', 'allow-scripts');
    expect(screen.getByTitle('Example')).toHaveAttribute('referrerpolicy', 'no-referrer');
  });

  it('can restart, inspect source, play a recording and expand the page', async () => {
    const user = userEvent.setup();
    const html = '<html><body><svg></svg></body></html>';
    render(
      <HtmlOutputPreview
        preview={{ html, title: 'Pelican' }}
        video={{ src: 'data:video/webm;base64,example', type: 'video/webm' }}
      />,
    );
    const originalFrame = screen.getByTestId('html-preview-frame');
    await user.click(screen.getByRole('button', { name: 'Restart' }));
    expect(screen.getByTestId('html-preview-frame')).not.toBe(originalFrame);
    await user.click(screen.getByRole('tab', { name: 'Source' }));
    expect(screen.getByText(html)).toBeVisible();
    expect(screen.queryByTestId('html-preview-frame')).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Recording' }));
    expect(screen.getByTestId('video-player')).toHaveAttribute('controls');
    await user.click(screen.getByRole('button', { name: 'Expand' }));
    expect(screen.getByTestId('html-preview-expanded')).toHaveAttribute('sandbox', 'allow-scripts');
  });
});
