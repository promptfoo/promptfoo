import { TooltipProvider } from '@app/components/ui/tooltip';
import { ToastContext } from '@app/contexts/ToastContextDef';
import { useStore } from '@app/stores/evalConfig';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TestCasesSection from './TestCasesSection';
import type { TestCase, UnifiedConfig } from '@promptfoo/types';

function renderCases(tests: UnifiedConfig['tests'] = [], varsList: string[] = []) {
  const onOpenYamlEditor = vi.fn();
  const showToast = vi.fn();
  useStore.getState().setConfig({ tests: structuredClone(tests) });
  const section = (fields: string[]) => (
    <ToastContext.Provider value={{ showToast }}>
      <TooltipProvider>
        <TestCasesSection varsList={fields} onOpenYamlEditor={onOpenYamlEditor} />
      </TooltipProvider>
    </ToastContext.Provider>
  );
  const { rerender } = render(section(varsList));
  return {
    user: userEvent.setup(),
    showToast,
    onOpenYamlEditor,
    changeVariables: (fields: string[]) => rerender(section(fields)),
  };
}

const original: TestCase = {
  description: 'Original',
  vars: { name: 'Ada' },
  assert: [{ type: 'equals', value: 'hello', weight: 2 }],
};
const savedCases = () => useStore.getState().config.tests;
const button = (name: string) => screen.getByRole('button', { name });
const text = (name: string) => screen.getByRole('textbox', { name });

afterEach(() => useStore.getState().reset());

describe('TestCasesSection', () => {
  it('adds a case with variables and assertions from the dialog', async () => {
    const { user } = renderCases([], ['name']);
    await user.click(button('Add Test Case'));
    expect(screen.getByRole('dialog', { name: 'Add Test Case' })).toBeVisible();
    await user.type(text('Description'), 'Greeting');
    await user.type(text('name'), 'Ada');
    await user.click(button('Add Assertion'));
    await user.type(text('Value'), 'Hi Ada');
    await user.click(button('Add Assertion'));
    await user.click(button('Add Test Case'));

    expect(savedCases()).toEqual([
      {
        description: 'Greeting',
        vars: { name: 'Ada' },
        assert: [
          { type: 'equals', value: 'Hi Ada' },
          { type: 'equals', value: '' },
        ],
      },
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Greeting')).toBeVisible();
  });

  it('saves the current case with Add Another and accepts an empty second case', async () => {
    const { user } = renderCases([], ['name']);
    await user.click(button('Add Test Case'));
    await user.type(text('Description'), 'First');
    await user.type(text('name'), 'Ada');
    await user.click(button('Add Assertion'));
    await user.type(text('Value'), 'Hi');
    await user.click(button('Add Another'));

    const first = {
      description: 'First',
      vars: { name: 'Ada' },
      assert: [{ type: 'equals', value: 'Hi' }],
    };
    expect(savedCases()).toEqual([first]);
    expect(text('Description')).toHaveValue('');
    expect(screen.queryByRole('textbox', { name: 'Value' })).toBeNull();
    await user.click(button('Add Test Case'));
    expect(savedCases()).toEqual([first, { description: '', vars: {}, assert: [] }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('edits the selected case from the keyboard and preserves untouched fields', async () => {
    const other = { description: 'Keep' };
    const sibling = { type: 'latency', value: 0 } as const;
    const reference = {
      type: 'contains-all',
      value: '["foo", "bar"]',
      threshold: 0.6,
      weight: 2,
    } as const;
    const { user } = renderCases(
      [other, { ...original, vars: { name: 'Ada', city: 'London' }, assert: [sibling, reference] }],
      ['name', 'city'],
    );
    button('Open test case 2 for editing').focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Edit Test Case' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add Another' })).toBeNull();
    expect(text('Description')).toHaveValue('Original');
    expect(text('city')).toHaveValue('London');
    await user.clear(text('city'));
    await user.type(text('city'), 'Paris');
    const types = screen.getAllByRole('combobox', { name: 'Type' });
    const values = screen.getAllByRole('textbox', { name: 'Value' });
    expect(types[0]).toHaveTextContent('latency');
    expect(values[0]).toHaveValue('0');
    expect(types[1]).toHaveTextContent('contains-all');
    await user.click(types[1]);
    for (const name of ['rouge-l', 'rouge-s', 'not-rouge-l']) {
      expect(screen.getByRole('option', { name })).toBeVisible();
    }
    await user.click(screen.getByRole('option', { name: 'not-rouge-s' }));
    expect(values[1]).toHaveValue(reference.value);
    await user.type(values[1], '!');
    await user.click(button('Update Test Case'));
    expect(savedCases()).toEqual([
      other,
      {
        description: 'Original',
        vars: { name: 'Ada', city: 'Paris' },
        assert: [sibling, { ...reference, type: 'not-rouge-s', value: reference.value + '!' }],
      },
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('removes only the selected assertion, including when it is the last one', async () => {
    const first = { type: 'contains', value: 'First' } as const;
    const last = { type: 'equals', value: 'Last' } as const;
    const { user } = renderCases([{ ...original, assert: [first, { type: 'is-json' }, last] }]);
    const open = () => user.click(button('Open test case 1 for editing'));
    const remove = (index: number) =>
      user.click(screen.getAllByRole('button', { name: 'Remove assertion' })[index]);
    await open();
    await remove(1);
    await user.click(button('Update Test Case'));
    expect(savedCases()).toEqual([{ ...original, assert: [first, last] }]);
    await open();
    await remove(0);
    expect(text('Value')).toHaveValue('Last');
    await remove(0);
    await user.click(button('Update Test Case'));
    expect(savedCases()).toEqual([{ ...original, assert: [] }]);
  });

  it('restores saved fields when reopening a cancelled edit', async () => {
    const { user, changeVariables } = renderCases([original], ['name', 'old']);
    await user.click(button('Open test case 1 for editing'));
    await user.type(text('Description'), ' edit');
    expect(text('old')).toHaveValue('');
    await user.type(text('name'), ' edit');
    await user.type(text('Value'), ' edit');
    await user.click(button('Cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(savedCases()).toEqual([original]);

    await user.click(button('Open test case 1 for editing'));
    expect(text('Description')).toHaveValue('Original');
    expect(text('name')).toHaveValue('Ada');
    changeVariables(['name', 'new']);
    expect(text('new')).toHaveValue('');
    const incoming = { ...original, vars: { name: 'Bob', old: 'removed' } };
    act(() => {
      useStore.getState().setConfig({ tests: [incoming] });
    });
    expect(text('name')).toHaveValue('Bob');
    expect(savedCases()).toEqual([incoming]);
    expect(screen.queryByRole('textbox', { name: 'old' })).toBeNull();
    expect(text('Value')).toHaveValue('hello');
  });

  it('supplies empty defaults for an imported case with missing fields', async () => {
    const { user } = renderCases([{ description: null, assert: null } as unknown as TestCase]);
    await user.click(button('Open test case 1 for editing'));
    expect(text('Description')).toHaveValue('');
    expect(screen.getByText(/Add variables to your prompt using/)).toBeVisible();
    await user.click(button('Update Test Case'));
    expect(savedCases()).toEqual([{ description: '', vars: {}, assert: [] }]);
  });

  it('exposes missing variables to assistive technology', () => {
    renderCases([original], ['name', 'city']);
    expect(screen.getByText('Missing variables: city.')).toHaveClass('sr-only');
  });

  it.each([
    { tests: 'file://tests.csv', label: 'file://tests.csv' },
    { tests: { path: 'file://generate-tests.js' }, label: 'file://generate-tests.js' },
  ])('directs $label to the YAML editor', async ({ tests, label }) => {
    const { user, onOpenYamlEditor } = renderCases(tests);
    expect(screen.getByText('Managed in YAML')).toBeVisible();
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add Test Case' })).toBeNull();
    await user.click(button('Edit YAML'));
    expect(onOpenYamlEditor).toHaveBeenCalledOnce();
  });

  it('appends a copy of the selected case', async () => {
    const cases = [{ description: 'First' }, original, { description: 'Last' }];
    const { user } = renderCases(cases);
    await user.click(button('Duplicate test case 2'));
    expect(savedCases()).toEqual([...cases, original]);
  });

  it('deletes only the selected case after confirmation', async () => {
    const last = { description: 'Last' };
    const cases = [original, { description: 'Remove' }, last];
    const { user } = renderCases(cases);
    await user.click(button('Delete test case 2'));
    expect(savedCases()).toEqual(cases);
    await user.click(button('Delete'));
    expect(savedCases()).toEqual([original, last]);

    await user.click(button('Delete test case 1'));
    await user.click(button('Delete'));
    expect(savedCases()).toEqual([last]);
    await user.click(button('Delete test case 1'));
    await user.click(button('Delete'));
    expect(savedCases()).toEqual([]);
  });
});

describe('test case upload', () => {
  const uploadInput = () =>
    screen.getByLabelText<HTMLLabelElement>('Upload test cases from CSV or YAML')
      .control as HTMLInputElement;

  async function upload(file: File) {
    const { user, showToast } = renderCases([original]);
    const input = uploadInput();
    await user.upload(input, file);
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(input).toHaveValue('');
    return showToast;
  }

  it('appends parsed CSV rows without generating descriptions', async () => {
    const csv = 'question,__expected\n"Yes, no?",equals:yes\nCapital?,contains:Paris';
    const showToast = await upload(new File([csv], 'tests.csv'));
    expect(savedCases()).toEqual([
      original,
      { vars: { question: 'Yes, no?' }, assert: [{ type: 'equals', value: 'yes' }], options: {} },
      {
        vars: { question: 'Capital?' },
        assert: [{ type: 'contains', value: 'Paris' }],
        options: {},
      },
    ]);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('2 test cases'), 'success');
  });

  it('skips malformed YAML entries and numbers the retained cases after existing ones', async () => {
    const yaml = `
- description: Named
  vars: { name: Ada }
  assert: [{ type: contains, value: Hi }]
- vars: invalid
- assert: invalid
- options: invalid
- null
- scalar
- vars: { name: Bob }
  assert: [{ type: equals, value: Hello }]
`;
    const showToast = await upload(new File([yaml], 'tests.yaml'));
    expect(savedCases()).toEqual([
      original,
      { description: 'Named', vars: { name: 'Ada' }, assert: [{ type: 'contains', value: 'Hi' }] },
      {
        description: 'Test Case #3',
        vars: { name: 'Bob' },
        assert: [{ type: 'equals', value: 'Hello' }],
      },
    ]);
    expect(showToast).toHaveBeenCalledWith(
      expect.stringMatching(/5 invalid test cases.*skipped|skipped 5/i),
      'warning',
    );
  });

  it.each([
    ['single.yml', 'description: Question\noptions: { prefix: Ask }'],
    ['valid-array.yaml', '- description: Question\n  options: { prefix: Ask }'],
  ])('imports %s without requiring vars or assertions', async (filename, yaml) => {
    const showToast = await upload(new File([yaml], filename));
    expect(savedCases()).toEqual([
      original,
      { description: 'Question', options: { prefix: 'Ask' } },
    ]);
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/1 test case$/), 'success');
  });

  it.each([
    ['empty.csv', '', /empty/i],
    ['invalid-cases.yaml', '[null, 42, text]', /no valid test cases/i],
    ['scalar.yaml', 'text', /expected an array of test cases or a single test case/i],
    ['malformed.yaml', 'vars: [', /valid YAML syntax/i],
  ])('rejects %s without changing existing cases', async (filename, content, message) => {
    const showToast = await upload(new File([content], filename));
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(message), 'error');
    expect(savedCases()).toEqual([original]);
  });

  it('rejects a file over 50 MiB', async () => {
    const file = new File(['data'], 'large.csv');
    Object.defineProperty(file, 'size', { value: 50 * 1024 * 1024 + 1 });
    const showToast = await upload(file);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('50MB'), 'error');
    expect(savedCases()).toEqual([original]);
  });

  it('rejects unsupported files if the picker filter is bypassed', async () => {
    const { showToast } = renderCases([original]);
    const user = userEvent.setup({ applyAccept: false });
    const input = uploadInput();
    expect(input.accept.split(',').sort()).toEqual(['.csv', '.yaml', '.yml']);
    await user.upload(input, new File(['data'], 'tests.txt'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.stringMatching(/unsupported file type/i),
        'error',
      ),
    );
    expect(savedCases()).toEqual([original]);
    expect(input).toHaveValue('');
  });
});

it('selects inline cases and deletes only the confirmed selection', async () => {
  const cases = [original, { description: 'other' }];
  const { user } = renderCases(cases);
  await user.click(button('Select'));
  const all = screen.getByRole('checkbox', { name: 'Select all test cases' });
  expect(all).toHaveFocus();
  await user.click(all);
  await user.click(screen.getByRole('checkbox', { name: 'Select test case 1' }));
  expect(button('Duplicate test case 1')).toBeDisabled();
  await user.click(button('Delete Selected (1)'));
  expect(savedCases()).toEqual(cases);
  await user.keyboard('{Escape}');
  expect(savedCases()).toEqual(cases);
  await user.click(button('Delete Selected (1)'));
  await user.click(button('Delete'));
  expect(savedCases()).toEqual([original]);
});

it('cancels stale delete-all confirmations when the list changes', async () => {
  const { user } = renderCases([original]);
  await user.click(button('Delete All'));
  act(() => useStore.getState().setConfig({ tests: [{ description: 'replacement' }] }));
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  expect(savedCases()).toEqual([{ description: 'replacement' }]);
  await user.click(button('Delete All'));
  await user.click(button('Delete All'));
  expect(savedCases()).toEqual([]);
});

it('does not restore deleted rows when an earlier YAML import finishes', async () => {
  const { user } = renderCases([original]);
  const read = FileReader.prototype.readAsText;
  let finish!: () => void;
  const delay = vi.spyOn(FileReader.prototype, 'readAsText').mockImplementation(function (
    this: FileReader,
    file,
  ) {
    finish = () => read.call(this, file);
  });
  try {
    const input = screen.getByLabelText<HTMLLabelElement>('Upload test cases from CSV or YAML')
      .control as HTMLInputElement;
    await user.upload(input, new File(['- description: Imported'], 'delayed.yaml'));
    await user.click(button('Delete All'));
    await user.click(button('Delete All'));
    expect(savedCases()).toEqual([]);
    finish();
    await waitFor(() =>
      expect(savedCases()).toEqual([expect.objectContaining({ description: 'Imported' })]),
    );
  } finally {
    delay.mockRestore();
  }
});
