import { restoreTestTimers, useTestTimers } from '@app/tests/timers';
import { act, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import ChatMessages, { type Message } from './ChatMessages';

it('shows each complete message in order as a pending response arrives', () => {
  const prompt = { role: 'user', content: 'Which cities?' } as const;
  const system = { role: 'system', content: 'Use the gazetteer' } as const;
  const list = 'Glasgow, '.repeat(1000) + 'Aberdeen';
  const { container, rerender } = render(<ChatMessages messages={[]} />);
  expect(container).toBeEmptyDOMElement();
  rerender(
    <ChatMessages
      messages={[system, prompt, { role: 'assistant', loading: true, content: null }]}
    />,
  );
  expect(screen.getByTestId('loading-indicator')).toBeVisible();
  rerender(<ChatMessages messages={[system, prompt, { role: 'assistant', content: list }]} />);
  expect(screen.queryByTestId('loading-indicator')).toBeNull();
  expect(screen.getAllByRole('alert').map((message) => message.textContent)).toEqual([
    'Use the gazetteer',
    'Which cities?',
    list,
  ]);
});

it('pairs attachments with their transcripts, including messages with only one media type', () => {
  const url = 'data:image/jpeg;base64,YQ==';
  render(
    <ChatMessages
      messages={[
        { role: 'user', content: 'Listen', audio: { data: 'Yg==' } },
        { role: 'assistant', content: 'Look', image: { data: url } },
        {
          role: 'user',
          content: 'Describe both',
          audio: { data: 'Yw==', format: 'wav' },
          image: { data: 'ZA==' },
        },
      ]}
    />,
  );
  const [audio, image, both] = screen.getAllByRole('alert');
  expect(audio).toHaveTextContent('Listen');
  expect(audio.querySelector('audio[controls] source')).toHaveAttribute(
    'src',
    'data:audio/mp3;base64,Yg==',
  );
  expect(audio.querySelector('audio source')).toHaveAttribute('type', 'audio/mp3');
  expect(image).toHaveTextContent('Look');
  expect(within(image).getByRole('img', { name: 'Input' })).toHaveAttribute('src', url);
  expect(both).toHaveTextContent('Describe both');
  expect(both.querySelector('audio[controls] source')).toHaveAttribute(
    'src',
    'data:audio/wav;base64,Yw==',
  );
  expect(within(both).getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,ZA==');
});

it('plays dedicated audio and video from encoded content or a data URL', () => {
  const videoUrl = 'data:video/mp4;base64,Yw==';
  render(
    <ChatMessages
      messages={[
        { role: 'assistant', content: 'YQ==', contentType: 'audio' },
        { role: 'assistant', content: 'Yg==', contentType: 'video' },
        { role: 'assistant', content: videoUrl, contentType: 'video' },
        { role: 'assistant', content: 'data:image/png;base64,ZA==', contentType: 'image' },
      ]}
    />,
  );
  const [audio, rawVideo, video, image] = screen.getAllByRole('alert');
  expect(audio.querySelector('audio[controls] source')).toHaveAttribute(
    'src',
    'data:audio/mp3;base64,YQ==',
  );
  expect(rawVideo.querySelector('video[controls] source')).toHaveAttribute(
    'src',
    'data:video/mp4;base64,Yg==',
  );
  expect(video.querySelector('video[controls] source')).toHaveAttribute('src', videoUrl);
  expect(within(image).getByRole('img', { name: 'Assistant message image' })).toBeVisible();
});

it('resolves contentType video blob references without allowing external URLs', () => {
  const blobHash = '1'.repeat(64);
  const { rerender } = render(
    <ChatMessages
      messages={[
        {
          role: 'assistant',
          content: `promptfoo://blob/${blobHash}`,
          contentType: 'video',
        },
      ]}
    />,
  );
  expect(screen.getByTestId('video').querySelector('source')).toHaveAttribute(
    'src',
    `/api/blobs/${blobHash}`,
  );

  rerender(
    <ChatMessages
      messages={[
        {
          role: 'assistant',
          content: 'http://127.0.0.1/private-endpoint',
          contentType: 'video',
        },
      ]}
    />,
  );
  const externalSource = screen.getByTestId('video').querySelector('source');
  expect(externalSource?.getAttribute('src')).toBe(
    'data:video/mp4;base64,http://127.0.0.1/private-endpoint',
  );
  expect(externalSource?.getAttribute('src')).not.toMatch(/^https?:/);
});

it('remounts 1000 failed blob images on refresh while keeping successful media mounted', () => {
  const timers = useTestTimers();
  try {
    const messages: Message[] = Array.from({ length: 1001 }, (_, index) => ({
      role: 'user',
      content: `Image ${index}`,
      image: { blobRef: { uri: `promptfoo://blob/${index.toString(16).padStart(64, '0')}` } },
    }));
    const { rerender } = render(<ChatMessages messages={messages} mediaRefreshToken={{}} />);
    const originalImages = screen.getAllByAltText('Input');
    const failedImages = originalImages.slice(0, 1000);

    act(() => {
      for (const image of failedImages) {
        image.dispatchEvent(new Event('error'));
      }
      timers.advanceBy(250);
      for (const image of failedImages) {
        image.dispatchEvent(new Event('error'));
      }
      originalImages[1000].dispatchEvent(new Event('load'));
    });

    rerender(<ChatMessages messages={messages} mediaRefreshToken={{}} />);

    const refreshedImages = screen.getAllByAltText('Input');
    const replacedCount = failedImages.filter(
      (image, index) => refreshedImages[index] !== image,
    ).length;
    expect(replacedCount).toBe(1000);
    expect(refreshedImages[1000]).toBe(originalImages[1000]);
  } finally {
    restoreTestTimers();
  }
});

it.each([
  ['both recover', true, true, false],
  ['both recover in reverse order', true, true, true],
  ['only the second recovers', true, false, false],
  ['the second loads without retry', false, false, false],
] as const)(
  'remounts shared blob images if any retry failed: %s',
  (_, retrySecond, recover, reverse) => {
    const timers = useTestTimers();
    try {
      const messages: Message[] = ['first', 'second'].map((content) => ({
        role: 'user',
        content,
        image: { blobRef: { uri: `promptfoo://blob/${'42'.repeat(32)}` } },
      }));
      const { rerender } = render(<ChatMessages messages={messages} mediaRefreshToken={{}} />);
      const [first, second] = screen.getAllByAltText('Input');
      act(() => {
        first.dispatchEvent(new Event('error'));
        if (retrySecond) {
          second.dispatchEvent(new Event('error'));
        }
        timers.advanceBy(250);
        if (reverse) {
          second.dispatchEvent(new Event('load'));
        }
        first.dispatchEvent(new Event(recover ? 'load' : 'error'));
        if (!reverse) {
          second.dispatchEvent(new Event('load'));
        }
      });
      rerender(<ChatMessages messages={messages} mediaRefreshToken={{}} />);
      const images = screen.getAllByAltText('Input');
      expect(images[0] === first).toBe(recover);
      if (recover) {
        expect(images[1]).toBe(second);
      }
    } finally {
      restoreTestTimers();
    }
  },
);

it('keeps a successful replacement mounted through later refreshes and retries', () => {
  const messages: Message[] = [
    {
      role: 'user',
      content: 'Replacement blob',
      image: { blobRef: { uri: `promptfoo://blob/${'ab'.repeat(32)}` } },
    },
  ];
  const { rerender } = render(<ChatMessages messages={messages} mediaRefreshToken={{}} />);
  const initialImage = screen.getByAltText('Input');
  act(() => initialImage.dispatchEvent(new Event('error')));

  rerender(<ChatMessages messages={messages} mediaRefreshToken={{}} />);
  const replacement = screen.getByAltText('Input');
  expect(replacement).not.toBe(initialImage);
  act(() => replacement.dispatchEvent(new Event('load')));
  rerender(<ChatMessages messages={messages} mediaRefreshToken={{}} />);
  expect(screen.getByAltText('Input')).toBe(replacement);

  act(() => {
    replacement.dispatchEvent(new Event('error'));
    replacement.dispatchEvent(new Event('load'));
  });
  rerender(<ChatMessages messages={messages} mediaRefreshToken={{}} />);
  expect(screen.getByAltText('Input')).toBe(replacement);
});

it('does not let a pending retry overwrite a newly rendered blob source', () => {
  const timers = useTestTimers();
  try {
    const firstHash = 'e'.repeat(64);
    const secondHash = 'f'.repeat(64);
    const createMessages = (hash: string): Message[] => [
      {
        role: 'user',
        content: 'Changing blob image',
        image: { blobRef: { uri: `promptfoo://blob/${hash}` } },
      },
    ];
    const { rerender } = render(
      <ChatMessages messages={createMessages(firstHash)} mediaRefreshToken={{}} />,
    );
    const firstImage = screen.getByAltText('Input');
    act(() => {
      firstImage.dispatchEvent(new Event('error'));
    });

    rerender(<ChatMessages messages={createMessages(secondHash)} mediaRefreshToken={{}} />);
    const secondImage = screen.getByAltText('Input');
    expect(secondImage).not.toBe(firstImage);
    act(() => {
      timers.advanceBy(250);
    });

    expect(secondImage).toHaveAttribute('src', `/api/blobs/${secondHash}`);
    expect(secondImage.getAttribute('src')).not.toContain(firstHash);
  } finally {
    restoreTestTimers();
  }
});

it('scopes chat media to the displayed evaluation', () => {
  const hash = 'a'.repeat(64);
  const { container } = render(
    <ChatMessages
      evaluationId="chat-eval"
      messages={[
        { role: 'user', contentType: 'image', content: `promptfoo://blob/${hash}` },
        { role: 'assistant', contentType: 'audio', content: `/api/blobs/${hash}?evalId=other` },
        { role: 'assistant', contentType: 'video', content: `promptfoo://blob/${hash}` },
      ]}
    />,
  );
  for (const element of container.querySelectorAll('img, source')) {
    expect(element).toHaveAttribute('src', `/api/blobs/${hash}?evalId=chat-eval`);
  }
  expect(container.querySelectorAll('img, source')).toHaveLength(3);
});
