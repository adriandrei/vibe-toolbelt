import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { pasteOnPage, useTheme } from './helpers.js';

const FILE = fileURLToPath(new URL('./fixtures/api/bookstore.yaml', import.meta.url));
const YAML = readFileSync(FILE, 'utf8');

const dialog = (page) => page.getByRole('dialog');
const url = (page) => page.getByPlaceholder(/^https:\/\/api\.example\.com\/users/);
const saved = (page) => page.getByRole('region', { name: 'History and saved requests' });

async function openFile(page) {
    await page.goto('/api-tester');
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await dialog(page).locator('input[type="file"]').setInputFiles(FILE);
    await expect(dialog(page).getByRole('heading', { name: 'Import “Bookstore”' })).toBeVisible();
}

test.describe('Importing APIs', () => {
    test('an OpenAPI file becomes saved requests that really send with their environment', async ({ page }) => {
        const seen = [];
        await page.route('https://api.bookstore.test/**', async (route) => {
            const request = route.request();
            const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
            if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
            seen.push({ method: request.method(), url: request.url(), auth: await request.headerValue('authorization'), body: request.postData() });
            return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"ok":true}' });
        });
        await openFile(page);
        await dialog(page).getByRole('button', { name: 'Import 4 requests' }).click();
        await expect(dialog(page)).toBeHidden();

        await expect(url(page)).toHaveValue('{{baseUrl}}/books?genre=fiction');
        await expect(page.getByLabel('Environment', { exact: true })).toContainText('Bookstore (3 vars)');
        await expect(saved(page).getByRole('heading', { level: 3 })).toHaveText(['Books', 'Authors']);

        await saved(page).getByRole('button', { name: /Add a book/ }).first().click();
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect(page.getByRole('region', { name: 'Response', exact: true })).toContainText('200');
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ method: 'POST', url: 'https://api.bookstore.test/v1/books' });
        expect(JSON.parse(seen[0].body)).toEqual({ title: 'Dune', published: '2025-01-31' });

        await saved(page).getByRole('button', { name: /Remove a book/ }).first().click();
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect.poll(() => seen.at(-1).url).toBe('https://api.bookstore.test/v1/books/42');

        // Everything is still there after a reload
        await page.reload();
        await saved(page).getByRole('button', { name: 'Saved (4)' }).click();
        await expect(saved(page).getByRole('button', { name: /List authors/ }).first()).toBeVisible();
    });

    test('requests can be picked, and importing again replaces them but keeps filled-in values', async ({ page }) => {
        await openFile(page);
        await dialog(page).getByRole('checkbox', { name: 'Authors', exact: true }).uncheck();
        await dialog(page).getByLabel('Include optional parameters').check();
        await dialog(page).getByRole('button', { name: 'Import 3 requests' }).click();
        await expect(url(page)).toHaveValue('{{baseUrl}}/books?genre=fiction&limit=20');

        await page.getByRole('button', { name: 'Manage environments' }).click();
        const token = dialog(page).locator('input').filter({ visible: true });
        const count = await token.count();
        for (let i = 0; i < count; i++) {
            if (await token.nth(i).inputValue() === 'bearerToken') await token.nth(i + 1).fill('my-token');
        }
        await page.keyboard.press('Escape');

        await page.getByRole('button', { name: 'Import', exact: true }).click();
        await dialog(page).locator('input[type="file"]').setInputFiles(FILE);
        await expect(dialog(page).getByLabel(/Replace the 3 requests saved under “Bookstore”/)).toBeChecked();
        await dialog(page).getByRole('button', { name: 'Import 4 requests' }).click();
        await expect(saved(page).getByRole('button', { name: 'Saved (4)' })).toBeVisible();
        const envs = await page.evaluate(() => JSON.parse(localStorage.getItem('api-envs')));
        expect(envs.filter(e => e.name === 'Bookstore')).toHaveLength(1);
        expect(envs.find(e => e.name === 'Bookstore').vars.find(v => v.key === 'bearerToken').value).toBe('my-token');

        await saved(page).getByRole('button', { name: 'Delete all requests of “Bookstore”' }).click();
        await dialog(page).getByRole('button', { name: 'Delete' }).click();
        await expect(saved(page).getByRole('button', { name: 'Saved (0)' })).toBeVisible();
    });

    test('pasted text works too: cURL replaces the request, a wrong file is explained', async ({ page }) => {
        await page.goto('/api-tester');
        await page.getByRole('button', { name: 'Import', exact: true }).click();
        const box = dialog(page).getByRole('textbox');
        await box.fill('{"hello": "world"}');
        await dialog(page).getByRole('button', { name: 'Import', exact: true }).click();
        await expect(dialog(page).getByRole('alert')).toContainText('isn’t an OpenAPI or Swagger description');
        await box.fill("curl -X DELETE 'https://x.test/items/7'");
        await box.press('Control+Enter');
        await expect(dialog(page)).toBeHidden();
        await expect(url(page)).toHaveValue('https://x.test/items/7');
    });

    test('a description pasted on any page is offered to the API Tester, which opens its preview', async ({ page }) => {
        await page.goto('/uuid');
        await expect(page.locator('main h1')).toBeVisible();
        await pasteOnPage(page, YAML);
        const offer = page.getByRole('dialog', { name: 'Smart paste suggestion' });
        await expect(offer).toContainText('Looks like OpenAPI description');
        await offer.getByRole('button', { name: 'Open' }).click();
        await expect(page).toHaveURL(/\/api-tester$/);
        await expect(dialog(page).getByRole('button', { name: 'Import 4 requests' })).toBeVisible();
    });

    test('a description dropped on any page goes to the API Tester first', async ({ page }) => {
        await page.goto('/uuid');
        await expect(page.locator('main h1')).toBeVisible();
        await page.evaluate((text) => {
            const data = new DataTransfer();
            data.items.add(new File([text], 'bookstore.yaml', { type: '' }));
            for (const type of ['dragenter', 'dragover', 'drop']) document.querySelector('main h1').dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
        }, YAML);
        const first = dialog(page).getByRole('listitem').first();
        await expect(first).toContainText('API Tester');
        await first.getByRole('button').click();
        await expect(dialog(page).getByRole('button', { name: 'Import 4 requests' })).toBeVisible();
    });

    for (const theme of ['light', 'dark']) {
        test(`the preview and the saved list are accessible (${theme})`, async ({ page }) => {
            await useTheme(page, theme);
            await openFile(page);
            const scan = async () => (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()).violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join(' | ')}`);
            expect(await scan()).toEqual([]);
            await dialog(page).getByRole('button', { name: 'Import 4 requests' }).click();
            await expect(dialog(page)).toBeHidden();
            expect(await scan()).toEqual([]);
        });
    }
});
