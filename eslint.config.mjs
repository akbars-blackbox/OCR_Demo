import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/out/**',
      'fixtures/**',
      'demo/**',
    ],
  },
  js.configs.recommended,

  // Build and tooling scripts run on Node, not in a browser or the extension
  // host, so they legitimately reach for `process` and `console`.
  {
    files: ['**/*.mjs', 'scripts/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        URL: 'readonly',
      },
    },
  },

  {
    files: ['packages/**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
    },
    plugins: { '@typescript-eslint': tseslint },
    rules: {
      ...tseslint.configs.recommended.rules,
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-undef': 'off',
    },
  },

  // ---------------------------------------------------------------------
  // THE BOUNDARY RULE (PHASE-1 §1.1, PLAN-00 §2)
  //
  // packages/core must never import vscode. The extension is a thin adapter
  // over core; this rule is what keeps a future CLI / JetBrains / CI mode a
  // week of work instead of a rewrite. Phase 5 depends on it holding.
  //
  // Also enforced independently by packages/core/test/boundary.test.ts so
  // the gate fails even if lint is skipped.
  // ---------------------------------------------------------------------
  {
    files: ['packages/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'vscode',
              message:
                'packages/core must not import vscode. Move host-specific code to packages/extension and pass plain data across the boundary.',
            },
          ],
          patterns: [
            {
              group: ['vscode/*', '**/vscode'],
              message: 'packages/core must not import vscode (see PLAN-00 §2).',
            },
          ],
        },
      ],
    },
  },
];
