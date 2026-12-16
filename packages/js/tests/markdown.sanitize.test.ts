import { describe, it, expect } from 'vitest';
import { renderMarkdown } from '../src/widget/markdown';

const el = (md: string) => {
  const d = document.createElement('div');
  d.innerHTML = renderMarkdown(md);
  return d;
};

describe('markdown sanitizer: URL allowlist', () => {
  const badHrefs = [
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'java&#x09;script:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
  ];
  for (const h of badHrefs) {
    it(`strips href ${JSON.stringify(h)}`, () => {
      const d = el(`<a href="${h}">x</a>`);
      expect(d.querySelector('a')?.hasAttribute('href')).toBe(false);
    });
  }

  it('strips unsafe src / poster / formaction / action / srcset / xlink:href', () => {
    const d = el(
      '<img src=" javascript:alert(1)" srcset="javascript:alert(1) 1x">' +
        '<video poster="data:text/html,x"></video>' +
        '<button formaction="javascript:alert(1)">b</button>' +
        '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>',
    );
    expect(d.querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(d.querySelector('img')?.hasAttribute('srcset')).toBe(false);
    expect(d.querySelector('video')?.hasAttribute('poster')).toBe(false);
    expect(d.querySelector('button')?.hasAttribute('formaction')).toBe(false);
    expect(d.innerHTML).not.toMatch(/javascript:/i);
  });

  it('removes form/base/meta/link/style/svg/math elements', () => {
    const d = el(
      '<form action="https://evil.example"><input></form><base href="https://evil.example">' +
        '<meta http-equiv="refresh" content="0;url=https://evil.example"><link rel="stylesheet" href="https://evil.example/x.css">' +
        '<style>body{}</style><svg><a xlink:href="javascript:1"></a></svg><math></math>',
    );
    expect(d.querySelector('form, base, meta, link, style, svg, math')).toBeNull();
  });

  it('still removes script/iframe/on* handlers', () => {
    const d = el('<script>1</script><iframe src="https://x.example"></iframe><b onclick="1">b</b>');
    expect(d.querySelector('script, iframe')).toBeNull();
    expect(d.querySelector('b')?.hasAttribute('onclick')).toBe(false);
  });
});

describe('markdown sanitizer: normal content unchanged', () => {
  it('keeps https, mailto, tel, relative and fragment links', () => {
    for (const u of ['https://example.com/a?b=1', 'http://example.com', 'mailto:a@b.co', 'tel:+123', '/path', 'rel/path', '#frag']) {
      expect(el(`[t](${u})`).querySelector('a')?.getAttribute('href')).toBe(u);
    }
  });
  it('keeps https image', () => {
    expect(el('![alt](https://example.com/i.png)').querySelector('img')?.getAttribute('src')).toBe('https://example.com/i.png');
  });
  it('renders inline formatting, code, lists and tables', () => {
    expect(renderMarkdown('**b** *i* `c`')).toBe('<p><strong>b</strong> <em>i</em> <code>c</code></p>\n');
    const d = el('- a\n- b\n\n| h1 | h2 |\n|---|---|\n| 1 | 2 |\n\n```js\nlet x = 1;\n```');
    expect(d.querySelectorAll('ul li').length).toBe(2);
    expect(d.querySelectorAll('table th').length).toBe(2);
    expect(d.querySelector('pre code')?.textContent).toContain('let x = 1;');
  });
});
