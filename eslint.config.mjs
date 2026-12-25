import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['.spectral/**'] },
  js.configs.recommended,
  {
    rules: {
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', { ignoreRestSiblings: true, argsIgnorePattern: '^_' }],
    },
  },
  // These modules explicitly filter ASCII control bytes in input and logs.
  {
    files: [
      'core.mjs',
      'health-actions.mjs',
      'health-measure.mjs',
      'test-health-service.mjs',
      'test-health.mjs',
    ],
    rules: { 'no-control-regex': 'off' },
  },
  { files: ['**/*.mjs'], languageOptions: { globals: globals.nodeBuiltin } },
  { files: ['public/**/*.js'], languageOptions: { globals: globals.browser } },
];
