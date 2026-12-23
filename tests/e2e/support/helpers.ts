import { expect, test as base } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';

export interface Creds {
  displayName: string;
  email: string;
  password: string;
}

export function makeCreds(prefix: string): Creds {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  return {
    displayName: `${prefix} Desk`,
    email: `${prefix.toLowerCase()}-${suffix}@tvultra.e2e.test`,
    password: 'InstitutionalPass!2026',
  };
}

export type ThemeName = 'dark' | 'light';

export function projectTheme(info: TestInfo): ThemeName {
  return (info.project.metadata as { theme?: ThemeName }).theme ?? 'dark';
}

/** Collected browser-side problems, asserted empty at the end of every test. */
export interface Guard {
  consoleErrors: string[];
  pageErrors: string[];
  /** Console messages matching one of these are expected for the scenario under test. */
  allowConsole: (re: RegExp) => void;
}

export const test = base.extend<{ guard: Guard }>({
  guard: async ({ page }, use) => {
    const allow: RegExp[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = `${msg.text()} @ ${msg.location().url}`;
      if (!allow.some((re) => re.test(text))) consoleErrors.push(text);
    });
    page.on('pageerror', (err) => pageErrors.push(String(err.stack ?? err)));
    await use({ consoleErrors, pageErrors, allowConsole: (re) => allow.push(re) });
    expect(pageErrors, 'uncaught page errors').toEqual([]);
    expect(consoleErrors, 'console errors').toEqual([]);
  },
});

export { expect };

export async function setTheme(page: Page, theme: ThemeName): Promise<void> {
  const current = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  if (current === theme) return;
  const toggle = page.getByTestId('theme-toggle-btn');
  if (await toggle.isVisible().catch(() => false)) await toggle.click();
  else await page.getByTestId('auth-theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

export async function register(page: Page, creds: Creds, theme: ThemeName): Promise<void> {
  await page.goto('/');
  await expect(page.getByTestId('auth-gate')).toBeVisible();
  await setTheme(page, theme);
  await page.getByTestId('auth-tab-register').click();
  await page.getByTestId('auth-name-input').fill(creds.displayName);
  await page.getByTestId('auth-email-input').fill(creds.email);
  await page.getByTestId('auth-password-input').fill(creds.password);
  await page.getByTestId('auth-submit-btn').click();
  await expect(page.getByTestId('top-toolbar')).toBeVisible({ timeout: 20_000 });
  await setTheme(page, theme);
}

export async function login(page: Page, creds: Creds, theme: ThemeName): Promise<void> {
  await page.goto('/');
  await expect(page.getByTestId('auth-gate')).toBeVisible();
  await setTheme(page, theme);
  await page.getByTestId('auth-tab-login').click();
  await page.getByTestId('auth-email-input').fill(creds.email);
  await page.getByTestId('auth-password-input').fill(creds.password);
  await page.getByTestId('auth-submit-btn').click();
  await expect(page.getByTestId('top-toolbar')).toBeVisible({ timeout: 20_000 });
}

export async function logout(page: Page): Promise<void> {
  await page.getByTestId('account-menu-btn').click();
  await page.getByTestId('account-signout-btn').click();
  await expect(page.getByTestId('auth-gate')).toBeVisible({ timeout: 15_000 });
}

/** True when the page scrolls sideways (content wider than the viewport). */
export async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const el = document.documentElement;
    return Math.max(el.scrollWidth, document.body.scrollWidth) - el.clientWidth;
  });
}

export async function expectNoOverflow(page: Page): Promise<void> {
  expect(await horizontalOverflow(page), 'horizontal overflow (px)').toBeLessThanOrEqual(0);
}

interface ContrastFailure {
  text: string;
  ratio: number;
  fg: string;
  bg: string;
  testid: string;
  size: number;
}

/**
 * WCAG AA contrast of every visible text node inside `scopeSel`:
 * 4.5:1 for normal text, 3:1 for large text (>=24px, or >=18.66px bold).
 * Effective background is composited by walking up ancestors.
 */
export async function contrastFailures(page: Page, scopeSel = 'body'): Promise<ContrastFailure[]> {
  // leave hover states and let colour transitions finish before measuring
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  return page.evaluate((sel) => {
    type RGBA = [number, number, number, number];
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const parse = (c: string): RGBA => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000';
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      const a = d[3] / 255;
      return [d[0], d[1], d[2], a];
    };
    const over = (top: RGBA, bottom: RGBA): RGBA => {
      const a = top[3] + bottom[3] * (1 - top[3]);
      if (a === 0) return [0, 0, 0, 0];
      return [
        (top[0] * top[3] + bottom[0] * bottom[3] * (1 - top[3])) / a,
        (top[1] * top[3] + bottom[1] * bottom[3] * (1 - top[3])) / a,
        (top[2] * top[3] + bottom[2] * bottom[3] * (1 - top[3])) / a,
        a,
      ];
    };
    const lum = (c: RGBA) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    const bgOf = (el: Element): RGBA => {
      const chain: RGBA[] = [];
      for (let n: Element | null = el; n; n = n.parentElement) {
        const cs = getComputedStyle(n);
        const c = parse(cs.backgroundColor);
        if (c[3] > 0) chain.push(c);
        if (c[3] >= 1) break;
      }
      let acc: RGBA = parse(
        getComputedStyle(document.documentElement).getPropertyValue('--tv-bg-canvas') || '#fff',
      );
      acc[3] = 1;
      for (let i = chain.length - 1; i >= 0; i--) acc = over(chain[i], acc);
      return acc;
    };
    const out: ContrastFailure[] = [];
    const seen = new Set<Element>();
    const root = document.querySelector(sel) ?? document.body;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = (n.textContent ?? '').trim();
      const el = n.parentElement;
      if (!text || !el || seen.has(el) || !/[\p{L}\p{N}]/u.test(text)) continue;
      seen.add(el);
      if (['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(el.tagName)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      let hidden = false;
      let op = 1;
      for (let a: Element | null = el; a; a = a.parentElement) {
        const s = getComputedStyle(a);
        op *= parseFloat(s.opacity);
        if (s.display === 'none' || s.visibility === 'hidden') hidden = true;
      }
      if (hidden || op < 0.05) continue;
      if ((el as HTMLButtonElement).disabled || el.closest('[disabled],[aria-disabled="true"]')) continue;
      const bg = bgOf(el);
      let fg = parse(cs.color);
      fg = over([fg[0], fg[1], fg[2], fg[3] * op], bg);
      const l1 = lum(fg);
      const l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const size = parseFloat(cs.fontSize);
      const bold = parseInt(cs.fontWeight, 10) >= 700;
      const large = size >= 24 || (size >= 18.66 && bold);
      const need = large ? 3 : 4.5;
      if (ratio < need) {
        out.push({
          text: text.slice(0, 40),
          ratio: Math.round(ratio * 100) / 100,
          fg: cs.color,
          bg: `rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])})`,
          testid: el.closest('[data-testid]')?.getAttribute('data-testid') ?? el.tagName,
          size,
        });
      }
    }
    return out;
  }, scopeSel);
}

export async function expectContrastAA(page: Page, scopeSel = 'body'): Promise<void> {
  const fails = await contrastFailures(page, scopeSel);
  const lines = fails.map((f) => `${f.ratio} ${f.fg} on ${f.bg} ${f.size}px [${f.testid}] ${f.text}`);
  expect(lines, `WCAG AA contrast failures in ${scopeSel}`).toEqual([]);
}

/** Opens a right-rail tab (watchlist, ai, objects, alerts) unless its panel is already showing. */
export async function openRail(page: Page, tab: 'watchlist' | 'ai' | 'objects' | 'alerts', panelId: string): Promise<void> {
  const panel = page.getByTestId(panelId);
  if (await panel.isVisible().catch(() => false)) return;
  await page.getByTestId(`rail-tab-${tab}`).click();
  await expect(panel).toBeVisible();
}
