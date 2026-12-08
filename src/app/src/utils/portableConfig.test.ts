import { validateYamlConfigDraft } from '@app/pages/eval-creator/components/yamlConfigValidation';
import { describe, expect, it } from 'vitest';
import { toPortableConfig } from './portableConfig';

describe('toPortableConfig', () => {
  const expectedConfig = {
    description: 'saved eval',
    prompts: ['file:///home/user/project/prompt.txt'],
    providers: ['echo'],
    tests: [{ vars: { topic: 'portable configs' } }],
  };

  it('returns configs without a base path unchanged', () => {
    const config = { prompts: ['hello'], providers: ['echo'] };

    expect(toPortableConfig(config)).toEqual(config);
    expect(toPortableConfig(null)).toBeNull();
    expect(toPortableConfig(undefined)).toBeUndefined();
  });

  it('produces a config that the eval creator accepts', () => {
    const savedConfig = { ...expectedConfig, basePath: '/home/user/project' };
    expect(validateYamlConfigDraft(savedConfig)).toMatchObject({
      success: false,
      error: expect.stringContaining('basePath'),
    });
    const portable = toPortableConfig(savedConfig);
    // @ts-expect-error basePath is removed from the type as well as from the value
    expect(portable.basePath).toBeUndefined();
    expect(portable).toEqual(expectedConfig);
    expect(savedConfig.basePath).toBe('/home/user/project');
    expect(validateYamlConfigDraft(portable)).toMatchObject({ success: true });
  });
});
