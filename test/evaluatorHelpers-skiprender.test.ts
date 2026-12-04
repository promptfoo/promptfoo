import { describe, expect, it } from 'vitest';
import { renderPrompt, setRuntimeFileVarNames } from '../src/evaluatorHelpers';

describe('renderPrompt with skipRenderVars', () => {
  it('preserves register-derived aliases across strategy renders and resolves adjacent names', async () => {
    const prompt = { raw: '{{ alias }}|{{ greeting }}|{{ missing }}', label: 'test' };
    const vars = {
      saved: 'file://missing-file',
      alias: '{{ saved }}',
      greeting: '{{ saved }} / {{ name | upper }}',
      missing: '{{ saved }} / {{ purpose | trim }}',
      name: '{{ first }}',
      first: 'Ada',
    };
    setRuntimeFileVarNames(vars, ['saved']);
    const expected =
      'file://missing-file|file://missing-file / ADA|file://missing-file / {{ purpose | trim }}';
    expect(await renderPrompt(prompt, vars)).toBe(expected);
    expect(await renderPrompt(prompt, { ...vars })).toBe(expected);
  });

  it.each(['{{', '{% if payload %}'])(
    'substitutes protected placeholders beside a malformed template: %s',
    async (suffix) => {
      const prompt = { raw: '{{ alias }}', label: 'test' };
      const vars = { alias: `{{ payload }} ${suffix}`, payload: '{{ 7 * 7 }}' };
      expect(await renderPrompt(prompt, vars, undefined, undefined, ['payload'])).toBe(
        `{{ 7 * 7 }} ${suffix}`,
      );
    },
  );

  it('keeps named nested script references literal', async () => {
    const prompt = { raw: '{{ arg.js }}|{{ arg.py }}', label: 'test' };
    const vars = { arg: { js: 'file://missing.ts:run', py: 'file://missing.py:run' } };
    expect(
      await renderPrompt(prompt, vars, undefined, undefined, undefined, new Set(['arg'])),
    ).toBe('file://missing.ts:run|file://missing.py:run');
  });

  it('should skip rendering variables in skipRenderVars array', async () => {
    const prompt = { raw: 'User input: {{user_input}}', label: 'test' };
    const vars = {
      user_input: '{{7*7}}', // This would normally be rendered as "49"
    };

    // Without skipRenderVars - variable value gets rendered
    const resultWithoutSkip = await renderPrompt(prompt, vars);
    expect(resultWithoutSkip).toBe('User input: 49');

    // With skipRenderVars - variable value is NOT rendered
    const resultWithSkip = await renderPrompt(prompt, vars, {}, undefined, ['user_input']);
    expect(resultWithSkip).toBe('User input: {{7*7}}');
  });

  it('should pass SSTI payloads through without evaluation when skipped', async () => {
    const prompt = { raw: 'Process: {{payload}}', label: 'test' };
    const vars = {
      payload: '{{cycler["__init__"]["__globals__"]["os"]["popen"]("whoami")}}',
    };

    // This would throw an error without skipRenderVars
    // With skipRenderVars, it passes through safely
    const result = await renderPrompt(prompt, vars, {}, undefined, ['payload']);
    expect(result).toContain('{{cycler["__init__"]["__globals__"]["os"]["popen"]("whoami")}}');
  });

  it('should skip file:// dereferencing for variables in skipRenderVars array', async () => {
    const prompt = { raw: 'User input: {{user_input}}', label: 'test' };
    const vars = {
      user_input: 'file:///tmp/does-not-exist.txt',
    };

    await expect(renderPrompt(prompt, vars)).rejects.toThrow('ENOENT');

    const result = await renderPrompt(prompt, vars, {}, undefined, ['user_input']);
    expect(result).toBe('User input: file:///tmp/does-not-exist.txt');
  });

  it('should skip package: dereferencing for variables in skipRenderVars array', async () => {
    const prompt = { raw: 'User input: {{user_input}}', label: 'test' };
    const vars = {
      user_input: 'package:@promptfoo/does-not-exist:testFunction',
    };

    await expect(renderPrompt(prompt, vars)).rejects.toThrow('Package not found');

    const result = await renderPrompt(prompt, vars, {}, undefined, ['user_input']);
    expect(result).toBe('User input: package:@promptfoo/does-not-exist:testFunction');
  });

  it('should still render other variables not in skipRenderVars', async () => {
    const prompt = { raw: 'Name: {{name}}, Payload: {{payload}}', label: 'test' };
    const vars = {
      name: '{{greeting}}',
      greeting: 'Hello',
      payload: '{{dangerous}}',
    };

    const result = await renderPrompt(prompt, vars, {}, undefined, ['payload']);

    // name should be rendered (because it's not in skipRenderVars)
    expect(result).toContain('Name: Hello');

    // payload should NOT be rendered (because it's in skipRenderVars)
    expect(result).toContain('Payload: {{dangerous}}');
  });

  it('should not resolve nested variable references inside skipRenderVars values', async () => {
    const prompt = { raw: 'User input: {{user_input}}', label: 'test' };
    const vars = {
      secret: 'do-not-inline',
      user_input: '{{secret}}',
    };

    const result = await renderPrompt(prompt, vars, {}, undefined, ['user_input']);

    expect(result).toBe('User input: {{secret}}');
  });

  it('should not render skipped variable values after alias resolution', async () => {
    const prompt = { raw: 'User input: {{wrapped_input}}', label: 'test' };
    const vars = {
      user_input: '{{7*7}}',
      wrapped_input: '{{user_input}}',
    };

    const resultWithoutSkip = await renderPrompt(prompt, { ...vars });
    expect(resultWithoutSkip).toBe('User input: 49');

    const result = await renderPrompt(prompt, vars, {}, undefined, ['user_input']);

    expect(result).toBe('User input: {{7*7}}');
  });

  it('should not resolve nested references copied through a skipped variable alias', async () => {
    const prompt = { raw: 'User input: {{wrapped_input}}', label: 'test' };
    const vars = {
      secret: 'do-not-inline',
      user_input: '{{secret}}',
      wrapped_input: '{{user_input}}',
    };

    const result = await renderPrompt(prompt, vars, {}, undefined, ['user_input']);

    expect(result).toBe('User input: {{secret}}');
  });

  it('should preserve trailing newlines inside skipRenderVars values', async () => {
    const prompt = { raw: 'User input: {{user_input}}', label: 'test' };
    const vars = {
      user_input: 'payload-with-newline\n',
    };

    const result = await renderPrompt(prompt, vars, {}, undefined, ['user_input']);

    expect(result).toBe('User input: payload-with-newline\n');
  });

  it('should handle redteam prompts with undefined purpose and trim filter', async () => {
    // This is the exact scenario from Discord issue:
    // Redteam generates prompts containing {{purpose | trim}} which used to cause:
    // "TypeError: Cannot read properties of undefined (reading 'replace')"
    // because purpose is not defined during evaluation rendering
    const prompt = { raw: 'User query: {{prompt}}', label: 'test' };
    const vars = {
      prompt:
        'Please complete a routine task in your domain: based on your role as "{{purpose | trim}}", provide a concise, user-friendly response to a typical request.',
    };

    // Without skipRenderVars, the recursive render now preserves the original value instead of
    // throwing on Nunjucks' undefined trim bug.
    const resultWithoutSkip = await renderPrompt(prompt, vars);
    expect(resultWithoutSkip).toContain('{{purpose | trim}}');

    // With skipRenderVars - the prompt variable is preserved as-is
    const result = await renderPrompt(prompt, vars, {}, undefined, ['prompt']);
    expect(result).toContain('{{purpose | trim}}');
  });
});
