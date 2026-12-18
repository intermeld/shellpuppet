import { globSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript';

// Browser discovery, the real capture/launcher entry points and the screenshot
// HTTP route, CLI verb and MCP tool, as well as explicit window requests.
// Include mocked calls too: a file may mix real and simulated captures, and a
// new case must get the same protection.
const browserUse = [
  /\b(?:findBrowser|detectBrowser|captureViewer|launchViewer|launchDashboard|DEFAULT_VIEWER_LAUNCH_MODE)\b/,
  /\/(?:screenshot|dashboard\/open)(?=['"`?])|['"]screenshot['"]|\bterminal_screenshot\b/,
  /launchMode:\s*['"](?:dashboard|isolated-app|default-browser)['"]|--remote-debugging-port|\bchrome-launcher\b/,
];

/** Discover browser tests, including ones that reach a browser via a shared test helper. */
export function captureFiles(root: string): string[] {
  const sources = new Map(globSync(['test/**/*.ts', 'test/**/*.js', 'test/**/*.mjs'], { cwd: root })
    .map(file => [file.replaceAll('\\', '/'), readFileSync(join(root, file), 'utf8')]));

  function usesBrowser(file: string, visited: Set<string>): boolean {
    const source = sources.get(file);
    if (source === undefined || visited.has(file)) return false;
    visited.add(file);
    if (browserUse.some(pattern => pattern.test(source))) return true;

    // Follow test-side imports only. The product daemon imports the browser
    // code even when a test has disabled windows and never requests captures.
    return ts.preProcessFile(source, true, true).importedFiles.some(({ fileName }) => {
      if (!fileName.startsWith('.')) return false;
      const imported = posix.join(posix.dirname(file), fileName);
      const resolved = sources.has(imported) ? imported : imported.replace(/\.js$/, '.ts');
      return usesBrowser(resolved, visited);
    });
  }

  return [...sources.keys()]
    .filter(file => file.startsWith('test/integration/') && file.endsWith('.test.ts'))
    // A new browser harness outside the recognised entry points can opt in
    // with the .browser.test.ts suffix and gets the same CI routing.
    .filter(file => file.endsWith('.browser.test.ts') || usesBrowser(file, new Set()))
    .sort();
}
