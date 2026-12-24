import js from '@eslint/js';
import ts from 'typescript-eslint';
export default ts.config({ignores:['dist/**','node_modules/**','website/**','.private/**','.worktrees/**','.claude/**']}, js.configs.recommended, ...ts.configs.recommended,
  {languageOptions:{parserOptions:{tsconfigRootDir:import.meta.dirname}}});
