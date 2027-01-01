import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import ChatMessages from './ChatMessages';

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
