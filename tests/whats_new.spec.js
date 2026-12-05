import { test, expect } from '@playwright/test';
import { CHANGELOG } from '../src/config/changelog.js';
import { ALL_TOOLS, NEW_TOOL_DAYS } from '../src/config/tools.js';

const LATEST = CHANGELOG[0];
const SEEN_KEY = 'pt-whats-new-seen';
const newest = ALL_TOOLS.filter((t) => t.added).sort((a, b) => b.added.localeCompare(a.added))[0];
const anOldTool = ALL_TOOLS.find((t) => !t.added && t.path !== '/' && t.categoryId !== 'settings');
const day = (date, offset) => new Date(Date.parse(`${date}T12:00:00Z`) + offset * 86_400_000);

// Seeds storage before the app starts, as a returning visitor would have it
async function returningVisitor(page, seen) {
    await page.addInitScript(([key, value]) => {
        if (sessionStorage.getItem('seeded')) return;
        sessionStorage.setItem('seeded', '1');
        localStorage.setItem('vibe-tools-recents', JSON.stringify(['/jwt']));
        if (value) localStorage.setItem(key, JSON.stringify(value));
    }, [SEEN_KEY, seen]);
}

const sidebarLink = (page, tool) => page.getByRole('complementary', { name: 'Tools' }).getByRole('link', { name: new RegExp(`^${tool.label}`) });

test.describe('New badges', () => {
    test('recently added tools are marked New in the sidebar and on Home', async ({ page }) => {
        await page.clock.setFixedTime(day(newest.added, 1));
        await page.goto('/');
        await expect(sidebarLink(page, newest).locator('.badge-new')).toHaveText('New');
        await expect(sidebarLink(page, anOldTool).locator('.badge-new')).toHaveCount(0);
    });

    test(`the badge goes away ${NEW_TOOL_DAYS} days after a tool was added`, async ({ page }) => {
        await page.clock.setFixedTime(day(newest.added, NEW_TOOL_DAYS + 1));
        await page.goto('/');
        await expect(page.locator('main h1')).toBeVisible();
        await expect(page.locator('.badge-new')).toHaveCount(0);
    });

    test('search shows New instead of the category for new tools', async ({ page }) => {
        await page.clock.setFixedTime(day(newest.added, 1));
        await page.goto('/');
        await expect(page.locator('main h1')).toBeVisible();
        await page.keyboard.press('Control+k');
        const dialog = page.getByRole('dialog', { name: 'Search tools' });
        await dialog.getByRole('combobox').fill(newest.label);
        await expect(dialog.getByRole('option').first()).toContainText(newest.label);
        await expect(dialog.getByRole('option').first()).toContainText('New');
    });
});

test.describe('What’s new', () => {
    test('a first-time visitor isn’t told about changes they never missed', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('main h1')).toBeVisible();
        await expect(page.getByRole('region', { name: /New since your last visit/ })).toHaveCount(0);
        await expect(page.locator('.whats-new-dot')).toHaveCount(0);
        expect(await page.evaluate((key) => localStorage.getItem(key), SEEN_KEY)).toBe(JSON.stringify(LATEST.date));
    });

    test('a returning visitor sees the newest changes on Home until they dismiss them', async ({ page }) => {
        await returningVisitor(page, null);
        await page.goto('/');
        const notice = page.getByRole('region', { name: /New since your last visit/ });
        await expect(notice).toContainText(LATEST.title);
        await expect(page.locator('.whats-new-dot')).toHaveCount(1);
        await notice.getByRole('button', { name: 'Dismiss what’s new' }).click();
        await expect(notice).toHaveCount(0);
        await expect(page.locator('.whats-new-dot')).toHaveCount(0);
        await page.reload();
        await expect(page.locator('main h1')).toBeVisible();
        await expect(page.getByRole('region', { name: /New since your last visit/ })).toHaveCount(0);
    });

    test('only entries newer than the last one seen are listed', async ({ page }) => {
        test.skip(CHANGELOG.length < 2, 'needs two changelog entries');
        await returningVisitor(page, CHANGELOG[1].date);
        await page.goto('/');
        const notice = page.getByRole('region', { name: /New since your last visit/ });
        await expect(notice).toContainText(LATEST.title);
        await expect(notice).not.toContainText(CHANGELOG[1].title);
    });

    test('the page lists every entry with links to the tools, and counts as seen', async ({ page }) => {
        await returningVisitor(page, null);
        await page.goto('/whats-new');
        await expect(page.getByRole('heading', { level: 1 })).toHaveText('What’s new');
        await expect(page).toHaveTitle(/What’s new/);
        for (const entry of CHANGELOG) await expect(page.getByRole('heading', { level: 2, name: entry.title })).toBeVisible();
        const firstTool = LATEST.items.find((item) => item.tool);
        await expect(page.locator('main').getByRole('link', { name: ALL_TOOLS.find((t) => t.path === firstTool.tool).label }).first()).toHaveAttribute('href', firstTool.tool);
        await expect(page.locator('.whats-new-dot')).toHaveCount(0);
        expect(await page.evaluate((key) => localStorage.getItem(key), SEEN_KEY)).toBe(JSON.stringify(LATEST.date));
        await page.goto('/');
        await expect(page.locator('main h1')).toBeVisible();
        await expect(page.getByRole('region', { name: /New since your last visit/ })).toHaveCount(0);
    });

    test('the sidebar links to it', async ({ page }) => {
        await page.goto('/uuid');
        await page.getByRole('complementary', { name: 'Tools' }).getByRole('link', { name: /What’s new/ }).click();
        await expect(page).toHaveURL(/\/whats-new$/);
    });
});
