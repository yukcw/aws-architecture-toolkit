import { defineConfig } from "eslint/config";
import globals from "globals";
import js from "@eslint/js";

export default defineConfig([
  js.configs.recommended,

  {
    files: ["**/*.{js,mjs,cjs}"],
    plugins: { js },
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node // Ensures 'Buffer' is recognized
      }
    },
    rules: {
      "no-unused-vars": "warn",
      "no-useless-escape": "warn",
      "no-async-promise-executor": "warn",
      "no-useless-assignment": "warn",
    }
  },
]);
