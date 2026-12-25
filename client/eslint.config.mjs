import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";
import localRules from "./eslint-rules/no-untranslated-jsx.mjs";
import requireAssertOk from "./eslint-rules/require-assert-ok.mjs";
import noLiteralUserText from "./eslint-rules/no-literal-user-text.mjs";

const browserGlobals = {
  AbortController: "readonly",
  Blob: "readonly",
  CustomEvent: "readonly",
  Event: "readonly",
  EventSource: "readonly",
  File: "readonly",
  FormData: "readonly",
  HTMLAnchorElement: "readonly",
  HTMLElement: "readonly",
  Image: "readonly",
  KeyboardEvent: "readonly",
  MouseEvent: "readonly",
  RequestInit: "readonly",
  Response: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  console: "readonly",
  crypto: "readonly",
  document: "readonly",
  fetch: "readonly",
  localStorage: "readonly",
  navigator: "readonly",
  setInterval: "readonly",
  setTimeout: "readonly",
  clearInterval: "readonly",
  clearTimeout: "readonly",
  window: "readonly",
};

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "dist-console/**",
      "dist-pad/**",
      "dist-join/**",
      "dist-rooms/**",
      "dist-play/**",
      "node_modules/**",
      "src-tauri/**",
      "coverage/**",
      "vite.config.ts",
      // Build-time scripts run in Node, not the browser, so the
      // browser-globals config here gives false positives ("console"
      // unknown). They're tooling, not shipped code.
      "scripts/**",
      // The website's screenshot tooling (Node), same reason.
      "site-shots/*.mjs",
      // Plain-ES5 boot guard served as-is, outside the TS/ESM toolchain.
      "public/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: browserGlobals,
    },
    plugins: {
      "react-hooks": reactHooks,
      local: {
        rules: { ...localRules.rules, ...requireAssertOk.rules, ...noLiteralUserText.rules },
      },
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-hooks/immutability": "off",
      "react-hooks/set-state-in-effect": "off",
      // No BigInt literals. The build targets safari13 (see vite.config.ts)
      // so the app survives old Android System WebViews, and BigInt is ES2020
      // that — unlike `?.` or `??=` — CANNOT be down-levelled. Rolldown emits
      // the literal as-is with a TOLERATED_TRANSFORM warning, which is easy to
      // miss because the build still succeeds; on a WebView without BigInt it
      // is a parse-time SyntaxError for the whole chunk, so it takes out the
      // entire bundle rather than the one feature that used it.
      //
      // This has been walked into twice (lib/wakeState.ts, then
      // screens/Profile). Both times the fix was exact string arithmetic,
      // which is what this rule points you at.
      "no-restricted-syntax": [
        "error",
        {
          selector: "Literal[bigint]",
          message:
            "BigInt literals cannot be down-levelled for the safari13 build target and will break the whole bundle on old WebViews. Use string arithmetic instead (see decimalToHex in screens/Profile, or lib/wakeState).",
        },
        // No lookbehind in a regular expression, also not in one built from text: Safari before
        // 16.4 (macOS 11 to 13, iOS 15) throws a SyntaxError, and at the top of a module that
        // stops the whole app: 14.0.0 opened as a black window there (#1332).
        ...["Literal[regex.pattern=/\\(\\?<[=!]/]", "Literal[value=/\\(\\?<[=!]/]", "TemplateElement[value.raw=/\\(\\?<[=!]/]"].map((selector) => ({
          selector,
          message:
            "Safari before 16.4 has no lookbehind, (?<=…) or (?<!…): the app would not start there (#1332). Keep the text before it in a group and put it back with $1.",
        })),
      ],
      // Enforcement gate: every user-visible string must go through
      // useTr()/tr(). The locale-parity gate (scripts/i18n-coverage.mjs)
      // can only see keys that already exist — this catches strings
      // before they ever become (missing) keys. See
      // eslint-rules/no-untranslated-jsx.mjs. "error" because the
      // existing backlog (178 strings) has been fully extracted — a
      // new hardcoded string is now a build failure, not a warning.
      "local/no-untranslated-jsx": "error",
      // A refused action must not read as success — see the rule header.
      "local/require-assert-ok": "error",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    // Text stores and helpers hand to the notification center, Tasks, Activity and toasts.
    files: [
      "src/state/**/*.{ts,tsx}",
      "src/lib/**/*.{ts,tsx}",
      "src/layout/**/*.{ts,tsx}",
      "src/screens/**/*.{ts,tsx}",
      "src/components/**/*.{ts,tsx}",
    ],
    ignores: ["src/**/*.test.{ts,tsx}"],
    rules: { "local/no-literal-user-text": "error" },
  },
  {
    // The browser's address is ahead of the page while a change of screen is being drawn: a
    // screen that reads it mixes two pages. A forgotten useLocation() looks just the same.
    files: ["src/App.tsx", "src/layout/**/*.{ts,tsx}", "src/screens/**/*.{ts,tsx}"],
    ignores: ["src/**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "location", message: "Use useLocation(), or window.location if the browser's own address is meant." },
      ],
    },
  },
  {
    files: ["src/**/*.test.{ts,tsx}"],
    languageOptions: {
      globals: {
        ...browserGlobals,
      },
    },
  },
);
