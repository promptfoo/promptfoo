import { editor } from 'monaco-editor/editor';
import { expect, it, vi } from 'vitest';
import { mountValidator } from './configValidator';

it('validates YAML and JSON edits with the bundled schema and releases the editor model', () => {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const report = vi.fn();
  const dispose = mountValidator(element, 'prompts: [hello]\nproviders: [echo]', report);
  const instance = editor
    .getEditors()
    .find((instance) => instance.getContainerDomNode() === element);
  const model = instance?.getModel();
  try {
    expect(report).toHaveBeenLastCalledWith('Configuration is valid.');
    expect(model?.getLanguageId()).toBe('yaml');
    expect(instance?.getAction('actions.find')).toBeTruthy();
    instance?.setValue('{"description":123,"prompts":["hi"],"providers":["echo"]}');
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining('config/description'));
    instance?.setValue('prompts: [');
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining('Error parsing input'));
    instance?.setValue('{"description":"test","prompts":["hi"],"providers":["echo"]}');
    expect(report).toHaveBeenLastCalledWith('Configuration is valid.');
  } finally {
    dispose();
    element.remove();
  }
  expect(model?.isDisposed()).toBe(true);
});
