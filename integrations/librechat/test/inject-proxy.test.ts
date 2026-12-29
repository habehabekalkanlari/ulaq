import { describe, test, expect } from 'bun:test';
import { injectIntoHtml } from '../inject-proxy.js';

describe('injectIntoHtml', () => {
  test('</body> etiketine script ekler', () => {
    const input = '<html><body>Hello</body></html>';
    const output = injectIntoHtml(input);
    expect(output).toContain('</body>');
    expect(output).toContain('<script data-ulaq-inject>');
    expect(output.indexOf('<script')).toBeLessThan(output.indexOf('</body>'));
  });

  test('</body> yoksa sonuna ekler', () => {
    const input = '<html><div>Content</div></html>';
    const output = injectIntoHtml(input);
    expect(output).toContain('<script data-ulaq-inject>');
  });
});
