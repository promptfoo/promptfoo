import { TooltipProvider } from '@app/components/ui/tooltip';
import { ToastContext } from '@app/contexts/ToastContextDef';
import { useStore } from '@app/stores/evalConfig';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PromptsSection from './PromptsSection';

function renderPrompts(prompts: string[] = []) {
  const showToast = vi.fn();
  useStore.getState().setConfig({ prompts });
  render(
    <ToastContext.Provider value={{ showToast }}>
      <TooltipProvider>
        <PromptsSection />
      </TooltipProvider>
    </ToastContext.Provider>,
  );
  return { user: userEvent.setup(), showToast };
}

const savedPrompts = () => useStore.getState().config.prompts;
const button = (name: string) => screen.getByRole('button', { name });
const text = () => screen.getByRole('textbox', { name: 'Prompt' });
const uploadInput = () => screen.getByLabelText('Upload prompt from file', { selector: 'input' });

afterEach(() => useStore.getState().reset());

describe('PromptsSection', () => {
  it('adds consecutive prompts and refocuses the empty field for Add Another', async () => {
    const { user } = renderPrompts();
    expect(screen.getByText('No prompts added yet.')).toBeVisible();
    await user.click(button('Add Prompt'));
    expect(screen.getByRole('dialog', { name: 'Add Prompt' })).toBeVisible();
    expect(button('Add')).toBeDisabled();
    expect(button('Add Another')).toBeDisabled();

    await user.type(text(), 'First');
    await user.click(button('Add Another'));
    expect(savedPrompts()).toEqual(['First']);
    expect(text()).toHaveFocus();
    expect(text()).toHaveValue('');

    await user.keyboard('Second');
    await user.click(button('Add'));
    expect(savedPrompts()).toEqual(['First', 'Second']);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(button('Open prompt 2 for editing')).toHaveTextContent('Second');
    expect(screen.queryByText('No prompts added yet.')).toBeNull();
  });

  it('edits the selected prompt from the keyboard', async () => {
    const { user } = renderPrompts(['Keep', 'Original']);
    button('Open prompt 2 for editing').focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Edit Prompt 2' })).toBeVisible();
    expect(text()).toHaveValue('Original');

    await user.clear(text());
    await user.type(text(), 'Updated');
    await user.click(button('Save'));
    expect(savedPrompts()).toEqual(['Keep', 'Updated']);
    expect(button('Open prompt 2 for editing')).toHaveTextContent('Updated');
  });

  it('lets users retry an edit to the first prompt after cancelling', async () => {
    const { user } = renderPrompts(['Original']);
    await user.click(screen.getByText('Original'));
    await user.type(text(), ' edit');
    await user.click(button('Cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(savedPrompts()).toEqual(['Original']);

    await user.click(screen.getByText('Original'));
    expect(text()).toHaveValue('Original');
    await user.type(text(), '!');
    await user.click(button('Save'));
    expect(savedPrompts()).toEqual(['Original!']);
  });

  it('appends a copy of the selected prompt', async () => {
    const { user } = renderPrompts(['First', 'Translate {{text}}', 'Last']);
    await user.click(button('Duplicate prompt 2'));
    expect(savedPrompts()).toEqual(['First', 'Translate {{text}}', 'Last', 'Translate {{text}}']);
    expect(button('Open prompt 4 for editing')).toHaveTextContent('Translate {{text}}');
  });

  it('removes only the selected prompt after confirmation', async () => {
    const { user } = renderPrompts(['First', 'Second', 'Third']);
    await user.click(button('Delete prompt 2'));
    expect(screen.getByRole('dialog', { name: 'Delete prompt?' })).toBeVisible();
    expect(savedPrompts()).toEqual(['First', 'Second', 'Third']);
    await user.click(button('Delete'));
    expect(savedPrompts()).toEqual(['First', 'Third']);
    expect(screen.queryByText('Second')).toBeNull();
  });

  it('imports an entire long prompt and previews incomplete variables literally', async () => {
    const { user, showToast } = renderPrompts(['Keep']);
    const content = 'Hello {{name ' + 'long prompt '.repeat(5000);
    await user.upload(uploadInput(), new File([content], 'long.txt'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/imported/i), 'success'),
    );
    expect(savedPrompts()).toEqual(['Keep', content]);
    expect(button('Open prompt 2 for editing')).toHaveTextContent('Hello {{name');
    expect(uploadInput()).toHaveValue('');
  });

  it('rejects an empty uploaded prompt and clears the file selection', async () => {
    const { user, showToast } = renderPrompts(['Keep']);
    await user.upload(uploadInput(), new File([''], 'empty.txt'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/empty/i), 'error'),
    );
    expect(savedPrompts()).toEqual(['Keep']);
    expect(uploadInput()).toHaveValue('');
  });
});
