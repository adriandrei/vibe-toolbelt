import { test, expect } from '@playwright/test';
import { readDownload } from './helpers.js';

// A 400×200 image of 1px black and white stripes with a transparent right
// quarter: any original pixel that survives shows up as pure black or white.
async function openStripes(page) {
    await page.goto('/redact');
    await expect(page.locator('main h1')).toHaveText('Screenshot Redactor');
    const png = await page.evaluate(async () => {
        const canvas = new OffscreenCanvas(400, 200);
        const ctx = canvas.getContext('2d');
        for (let x = 0; x < 300; x++) {
            ctx.fillStyle = x % 2 ? '#fff' : '#000';
            ctx.fillRect(x, 0, 1, 200);
        }
        const blob = await canvas.convertToBlob({ type: 'image/png' });
        return [...new Uint8Array(await blob.arrayBuffer())];
    });
    await page.locator('main input[type="file"]').setInputFiles({ name: 'my shot.png', mimeType: 'image/png', buffer: Buffer.from(png) });
    await expect(canvas(page)).toBeVisible();
}

const canvas = (page) => page.locator('.redact-stage canvas');
const areas = (page) => page.locator('.redact-area-body');

// Drags between two points given in image pixels
async function drag(page, from, to) {
    await canvas(page).scrollIntoViewIfNeeded();
    const box = await canvas(page).boundingBox();
    const scale = box.width / 400;
    const at = ([x, y]) => [box.x + x * scale, box.y + y * scale];
    await page.mouse.move(...at(from));
    await page.mouse.down();
    await page.mouse.move(...at([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]));
    await page.mouse.move(...at(to));
    await page.mouse.up();
}

// Pixels of an encoded image: [r, g, b, a] at each point
const pixels = (page, bytes, points) => page.evaluate(async ({ bytes, points }) => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const c = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = c.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    return { width: bitmap.width, height: bitmap.height, values: points.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]) };
}, { bytes: [...bytes], points });

async function download(page) {
    const event = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download' }).click();
    const file = await event;
    return { name: file.suggestedFilename(), bytes: await readDownload(file) };
}

test.describe('Screenshot Redactor', () => {
    test('a covered area is gone from the full-size download, and the rest is untouched', async ({ page }) => {
        await openStripes(page);
        await expect(page.getByRole('button', { name: 'Download' })).toBeDisabled();
        await drag(page, [40, 50], [120, 90]);
        await expect(areas(page)).toHaveCount(1);
        await expect(areas(page)).toBeFocused();

        const { name, bytes } = await download(page);
        expect(name).toBe('my shot-redacted.png');
        const inside = Array.from({ length: 60 }, (_, i) => [50 + i, 70]);
        const { width, height, values } = await pixels(page, bytes, [...inside, [10, 10], [11, 10], [350, 100]]);
        expect([width, height]).toEqual([400, 200]);
        expect(new Set(values.slice(0, 60).map(String))).toEqual(new Set(['0,0,0,255']));
        expect(values.slice(60)).toEqual([[0, 0, 0, 255], [255, 255, 255, 255], [0, 0, 0, 0]]);
    });

    for (const style of ['Pixelate', 'Blur']) {
        test(`${style} leaves only averages, also next to transparent parts`, async ({ page }) => {
            await openStripes(page);
            await page.getByRole('button', { name: style, exact: true }).click();
            await expect(page.getByText('Use Cover for passwords')).toBeVisible();
            await drag(page, [40, 40], [380, 160]);
            const { bytes } = await download(page);
            const row = Array.from({ length: 200 }, (_, i) => [50 + i, 100]);
            const { values } = await pixels(page, bytes, row);
            for (const [r, g, b, a] of values) {
                expect(a).toBe(255);
                expect(Math.abs(r - 128), `${r},${g},${b}`).toBeLessThan(40);
            }
        });
    }

    test('areas can be moved, resized, restyled, removed and undone with the keyboard', async ({ page }) => {
        await openStripes(page);
        await page.getByRole('button', { name: 'Add area' }).click();
        await expect(areas(page)).toBeFocused();
        await expect(areas(page)).toHaveAccessibleName('Area 1: Cover, 120 by 20 pixels');
        const size = () => page.locator('.redact-list-item .mono').textContent();
        const left = () => page.locator('.redact-area').evaluate(el => Math.round(parseFloat(el.style.left) * 4));

        await page.keyboard.press('ArrowRight');
        await expect.poll(left).toBe(142);
        await page.keyboard.press('Alt+ArrowLeft');
        await expect.poll(left).toBe(141);
        await page.keyboard.press('Shift+ArrowDown');
        await expect.poll(size).toBe('120 × 22');
        await page.keyboard.press('Control+z');
        await expect.poll(size).toBe('120 × 20');
        await page.keyboard.press('Control+Shift+z');
        await expect.poll(size).toBe('120 × 22');

        await page.getByRole('button', { name: 'Blur', exact: true }).click();
        await expect(areas(page)).toHaveAccessibleName(/^Area 1: Blur/);
        await areas(page).focus();
        await page.keyboard.press('Delete');
        await expect(areas(page)).toHaveCount(0);
        await page.getByRole('button', { name: 'Undo' }).click();
        await expect(areas(page)).toHaveCount(1);
    });

    test('dragging moves an area and its corner resizes it', async ({ page }) => {
        await openStripes(page);
        await drag(page, [100, 50], [200, 100]);
        const box = () => page.locator('.redact-area').evaluate(el => ['left', 'top', 'width', 'height'].map((k, i) => Math.round(parseFloat(el.style[k]) * (i % 2 ? 2 : 4))));
        const near = async (expected) => (await box()).forEach((v, i) => expect(Math.abs(v - expected[i]), `${i}`).toBeLessThanOrEqual(2));
        await near([100, 50, 100, 50]);
        await drag(page, [150, 75], [170, 95]);
        await near([120, 70, 100, 50]);
        await drag(page, [220, 120], [260, 150]);
        await near([120, 70, 140, 80]);
        await expect(areas(page)).toHaveCount(1);
    });

    test('copies the redacted image, and asks before throwing work away', async ({ page, context }) => {
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await openStripes(page);
        await drag(page, [40, 50], [120, 90]);
        await page.getByRole('button', { name: 'Close image' }).click();
        const dialog = page.getByRole('dialog', { name: 'Close this image?' });
        await expect(dialog).toContainText('1 hidden area will be lost');
        await dialog.getByRole('button', { name: 'Keep it' }).click();

        await page.getByRole('button', { name: 'Copy image' }).click();
        await expect(page.getByText('Redacted image copied')).toBeVisible();
        const bytes = await page.evaluate(async () => {
            const [item] = await navigator.clipboard.read();
            return [...new Uint8Array(await (await item.getType('image/png')).arrayBuffer())];
        });
        expect((await pixels(page, bytes, [[61, 70], [71, 70]])).values).toEqual([[0, 0, 0, 255], [0, 0, 0, 255]]);

        // Copied: closing no longer needs a question
        await page.getByRole('button', { name: 'Close image' }).click();
        await expect(page.getByText('Paste a screenshot')).toBeVisible();
    });

    test('an image dropped on another page can be sent here', async ({ page }) => {
        await page.goto('/uuid');
        await expect(page.locator('main h1')).toBeVisible();
        await page.evaluate(async () => {
            const c = new OffscreenCanvas(30, 20);
            c.getContext('2d').fillRect(0, 0, 30, 20);
            const data = new DataTransfer();
            data.items.add(new File([await c.convertToBlob()], 'photo.png', { type: 'image/png' }));
            for (const type of ['dragenter', 'dragover', 'drop']) document.querySelector('main h1').dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
        });
        await page.getByRole('dialog').getByRole('button', { name: /Screenshot Redactor/ }).click();
        await expect(page).toHaveURL(/\/redact$/);
        await expect(page.getByText('30 × 20 px')).toBeVisible();
    });

    test('opens a pasted screenshot, and explains files it can’t read', async ({ page }) => {
        await page.goto('/redact');
        await page.locator('main input[type="file"]').setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not an image') });
        await expect(page.getByText('Can’t open this image')).toBeVisible();
        await page.evaluate(async () => {
            const c = new OffscreenCanvas(60, 40);
            c.getContext('2d').fillRect(0, 0, 60, 40);
            const data = new DataTransfer();
            data.items.add(new File([await c.convertToBlob()], 'image.png', { type: 'image/png' }));
            document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        await expect(page.getByText('60 × 40 px')).toBeVisible();
        await expect(page.getByText('Can’t open this image')).toBeHidden();
    });
});
