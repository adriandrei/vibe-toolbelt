import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const menu = (page) => page.getByRole('menu', { name: 'Send to' });
const titles = async (page) => (await menu(page).getByRole('menuitem').allTextContents()).map(t => t.trim());

async function base64Of(page, text) {
    await page.goto('/base64');
    await page.getByRole('button', { name: 'Decode', exact: true }).click();
    await page.locator('main textarea').first().fill(Buffer.from(text).toString('base64'));
    await expect(page.locator('main textarea').nth(1)).toHaveValue(text);
}

test.describe('Send to…', () => {
    test('offers the tools that fit the result and opens it there', async ({ page }) => {
        await base64Of(page, '[{"id":1,"name":"Ada"},{"id":2,"name":"Bob"}]');
        await page.getByRole('button', { name: 'Send to…' }).click();
        expect((await titles(page)).slice(0, 3)).toEqual(['CSV ↔ JSON', 'SQL Playground', 'Code Formatters']);
        await expect(menu(page)).toContainText('Open this JSON in');
        await menu(page).getByRole('menuitem', { name: 'JSON Schema Validator' }).click();
        await expect(page).toHaveURL(/\/json-schema$/);
        await expect(page.locator('main')).toContainText('"Ada"');

        // Back in the browser returns to where it came from
        await page.goBack();
        await expect(page).toHaveURL(/\/base64$/);
    });

    test('works from the keyboard and closes without losing the place', async ({ page }) => {
        await base64Of(page, 'plain words');
        const button = page.getByRole('button', { name: 'Send to…' });
        await button.focus();
        await page.keyboard.press('Enter');
        await expect(menu(page).getByRole('menuitem').first()).toBeFocused();
        await page.keyboard.press('End');
        await expect(menu(page).getByRole('menuitem', { name: /Keep in the pipeline/ })).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(menu(page).getByRole('menuitem').first()).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(menu(page)).toBeHidden();
        await expect(button).toBeFocused();

        await button.click();
        await page.locator('main h1').click();
        await expect(menu(page)).toBeHidden();
    });

    test('fits on a phone, and is accessible', async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 640 });
        await base64Of(page, '{"a":1}');
        await page.getByRole('button', { name: 'Send to…' }).click();
        const box = await menu(page).boundingBox();
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(360);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(640);
        const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
        expect(violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join(' | ')}`)).toEqual([]);
    });

    // [tool title, where the sent text must show up]
    const ARRIVES = [
        ['Text Diff', page => page.locator('main textarea').first()],
        ['QR Code Generator', page => page.locator('main textarea').first()],
        ['Privacy Scanner', page => page.locator('main textarea').first()],
        ['Hash Generator', page => page.locator('main textarea').first()],
    ];
    for (const [title, target] of ARRIVES) {
        test(`plain text arrives in ${title}`, async ({ page }) => {
            await base64Of(page, 'write to jordan@example.com today');
            await page.getByRole('button', { name: 'Send to…' }).click();
            await menu(page).getByRole('menuitem', { name: title }).click();
            await expect(page.locator('main h1')).toContainText(title.split(' ')[0]);
            await expect(target(page)).toHaveValue('write to jordan@example.com today');
        });
    }
});
