// backend/eslint.config.js — ESLint 9 flat config for CommonJS on Node 20.
//
// BACKEND ONLY. The frontend stays on react-scripts' bundled ESLint 8 + the
// react-app config in frontend/package.json — do NOT add a flat config there
// (it would collide with CRA's build-time eslint).
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  {
    ignores: [
      'node_modules/**',
      'migrations/**', // node-pg-migrate generated files
      'archive/**',
      'PowerShell/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs', // require / module.exports / __dirname
      globals: { ...globals.node }, // process, __dirname, console, Buffer, etc.
    },
    rules: {
      // Unused-vars stays a warning but tolerates deliberate idioms: _-prefixed
      // names, property-omit destructuring ({ drop, ...rest }), and ignored catch
      // bindings (catch (_)). Genuine dead code is removed, not ignored.
      'no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
        ignoreRestSiblings: true,
      }],
    },
  },
];
