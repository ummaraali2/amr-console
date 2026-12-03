// @ts-check
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

/**
 * Invariant 7 boundary. Only src/engine/ may name a concrete telemetry
 * source. Everything else receives a TelemetrySource from the composition
 * root and cannot tell which implementation it is talking to.
 */
const CONCRETE_SOURCE_MESSAGE =
  'Invariant 7: outside src/engine/, depend on the TelemetrySource interface, never a concrete source.';
const CONCRETE_SOURCE_REGEX = '(^|/)(SimSource|LiveSource|simWorker)(\\.[cm]?[jt]sx?)?$';
const CONCRETE_SOURCE_WORDS = '/(SimSource|LiveSource|simWorker|mockFleet)/';

/**
 * Invariant 1 backstop. A lexical check of every useFrame callback body.
 * It cannot see into functions the callback calls; those are covered by the
 * engine's heap-delta tests. Treat a hit here as a build failure, not a hint.
 */
const FRAME = "CallExpression[callee.name='useFrame'] > :function";
const hotPath = (selector, what) => ({
  selector: `${FRAME} ${selector}`,
  message: `Invariant 1: ${what} allocates inside a useFrame callback. Hoist it to module scope or an empty-deps useMemo.`,
});
const HOT_PATH_RULES = [
  hotPath('ObjectExpression', 'an object literal'),
  hotPath('ArrayExpression', 'an array literal'),
  hotPath('ArrayPattern', 'array destructuring (iterator)'),
  hotPath('NewExpression', '`new`'),
  hotPath('TemplateLiteral', 'a template literal'),
  hotPath(':function', 'a closure created per frame'),
  hotPath("BinaryExpression[operator='+'] > Literal[raw=/^['\"]/]", 'string concatenation'),
  hotPath("AssignmentExpression[operator='+='] > Literal[raw=/^['\"]/]", 'string concatenation'),
  hotPath(
    'CallExpression[callee.property.name=/^(map|filter|slice|concat|flatMap|reduce|join|split|subarray|toFixed|toString|padStart|padEnd)$/]',
    'this array/string method',
  ),
  hotPath('MemberExpression[object.name=/^(Object|Array|JSON)$/]', 'this Object/Array/JSON helper'),
  {
    selector: `${FRAME} CallExpression[callee.name=/^set([A-Z]|$)/], ${FRAME} CallExpression[callee.property.name=/^(set|setState)$/]`,
    message:
      'Invariant 2: state updates inside useFrame re-render React at display rate. Write to a ref with textContent.',
  },
];

const BOUNDARY_SYNTAX_RULES = [
  {
    selector: `ImportExpression[source.value=${CONCRETE_SOURCE_WORDS}]`,
    message: CONCRETE_SOURCE_MESSAGE,
  },
  {
    selector: `NewExpression[callee.name=/^(URL|Worker|SharedWorker)$/] Literal[value=${CONCRETE_SOURCE_WORDS}]`,
    message: CONCRETE_SOURCE_MESSAGE,
  },
];

export default tseslint.config(
  {
    ignores: ['dist', 'coverage', 'playwright-report', 'test-results', 'node_modules'],
  },

  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'always'],
    },
  },

  {
    files: ['**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },

  {
    files: ['src/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat['recommended-latest'], reactRefresh.configs.vite],
    languageOptions: { globals: globals.browser },
  },

  // Everything in src/ except the engine: interface-only access to telemetry,
  // and zero allocation in frame callbacks.
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/engine/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: CONCRETE_SOURCE_REGEX, message: CONCRETE_SOURCE_MESSAGE },
            { regex: '(^|/)server(/|$)', message: 'server/ is dev-only and never ships.' },
          ],
        },
      ],
      'no-restricted-syntax': ['error', ...BOUNDARY_SYNTAX_RULES, ...HOT_PATH_RULES],
    },
  },

  // The engine is headless and reusable: no UI, no renderer, no UI state.
  {
    files: ['src/engine/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'react', message: 'src/engine/ is headless.' },
            { name: 'react-dom', message: 'src/engine/ is headless.' },
            { name: 'three', message: 'src/engine/ is renderer-agnostic.' },
            { name: 'zustand', message: 'src/engine/ never touches UI state.' },
          ],
          patterns: [
            { regex: '^@react-three/', message: 'src/engine/ is renderer-agnostic.' },
            {
              regex: '(^|/)(scene|components|store|design|lib)(/|$)',
              message: 'src/engine/ may not depend on UI layers.',
            },
            { regex: '(^|/)server(/|$)', message: 'server/ is dev-only and never ships.' },
          ],
        },
      ],
    },
  },

  {
    files: ['tests/**/*.ts', 'server/**/*.ts', '*.config.ts'],
    languageOptions: { globals: globals.node },
  },
);
