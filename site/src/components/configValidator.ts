import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { editor } from 'monaco-editor/editor';
import 'monaco-editor/features/register.all';
import 'monaco-editor/languages/definitions/yaml/register';
import schema from '../../static/config-schema.json';
import { loadYaml } from '../utils/yaml';

const ajv = addFormats(new Ajv({ allowUnionTypes: true }));
const validate = ajv.compile(schema);

function validateInput(value: string): string {
  try {
    const config = value.trimStart().startsWith('{') ? JSON.parse(value) : loadYaml(value);
    if (validate(config)) {
      return 'Configuration is valid.';
    }
    return `Validation errors:\n\n${ajv.errorsText(validate.errors, {
      separator: '\n',
      dataVar: 'config',
    })}`;
  } catch (error) {
    return `Error parsing input: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export function mountValidator(
  element: HTMLElement,
  value: string,
  report: (result: string) => void,
) {
  const instance = editor.create(element, {
    value,
    language: 'yaml',
    ariaLabel: 'YAML or JSON configuration',
    automaticLayout: true,
    tabSize: 2,
    minimap: { enabled: false },
  });
  const update = () => report(validateInput(instance.getValue()));
  const subscription = instance.onDidChangeModelContent(update);
  update();
  return () => {
    subscription.dispose();
    instance.dispose();
  };
}
