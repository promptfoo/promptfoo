const { createDefaultEsmPreset } = require('ts-jest');

module.exports = createDefaultEsmPreset({
  tsconfig: {
    module: 'ESNext',
    moduleResolution: 'Bundler',
    isolatedModules: true,
    esModuleInterop: true,
  },
});
