import { renderToString } from 'react-dom/server';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Home from './index';

function navigate(hash: string) {
  window.history.replaceState(null, '', `/${hash}`);
  fireEvent(window, new HashChangeEvent('hashchange'));
}

function expectStep(name: string, destination: string) {
  expect(screen.getByRole('button', { name, pressed: true })).toBeInTheDocument();
  expect(screen.getByRole('img', { name }).closest('a')).toHaveAttribute('href', destination);
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

it('hydrates hash-free markup before displaying the deep-linked walkthrough', () => {
  const container = document.createElement('div');
  container.innerHTML = renderToString(<Home />);
  document.body.appendChild(container);
  expectStep('Red Teaming', '/red-teaming');

  navigate('#evals');
  const onRecoverableError = vi.fn();
  const log = vi.spyOn(console, 'error');
  render(<Home />, { container, hydrate: true, onRecoverableError });
  expect(onRecoverableError).not.toHaveBeenCalled();
  expect(log.mock.calls.flat().join(' ')).not.toMatch(/hydrat|did not match/i);
  expectStep('Evaluations', '/docs/intro');
});

it.each([
  ['#guardrails', 'Guardrails', '/guardrails'],
  ['#mcp', 'MCP', '/mcp'],
  ['#codescanning', 'Code Scanning', '/code-scanning'],
  ['#modelsecurity', 'Model Security', '/model-security'],
])('initially selects the walkthrough for %s', (hash, name, destination) => {
  navigate(hash);
  render(<Home />);
  expectStep(name, destination);
});

it('follows hash changes and resets when the hash is unknown or cleared', () => {
  const add = vi.spyOn(window, 'addEventListener');
  const remove = vi.spyOn(window, 'removeEventListener');
  const { unmount } = render(<Home />);
  const registration = add.mock.calls.find(([event]) => event === 'hashchange');
  expect(registration).toBeDefined();
  expectStep('Red Teaming', '/red-teaming');
  navigate('#evals');
  expectStep('Evaluations', '/docs/intro');
  navigate('#guardrails');
  expectStep('Guardrails', '/guardrails');
  navigate('#unknown');
  expectStep('Red Teaming', '/red-teaming');
  navigate('#evals');
  expectStep('Evaluations', '/docs/intro');
  navigate('');
  expectStep('Red Teaming', '/red-teaming');
  unmount();
  expect(remove).toHaveBeenCalledWith('hashchange', registration![1]);
});
