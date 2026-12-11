import { expect, test, type Page } from '@playwright/test';

test.beforeEach(async ({ page }, info) => {
	test.skip(info.project.name === 'Desktop Chrome', 'Phone drawer only');
	await page.route('**/api/events', (route) => route.fulfill({ status: 204 }));
});

async function openMap(page: Page, size = { width: 420, height: 716 }) {
	await page.setViewportSize(size);
	await page.goto('/');
	await expect(page.locator('.leaflet-marker-icon').first()).toBeVisible({ timeout: 30_000 });
	await expect(page.locator('.sheet-summary')).toContainText(/^[1-9]/);
}

const heightOfMap = (page: Page) =>
	page.locator('.map-pane').evaluate((el) => Math.round(el.getBoundingClientRect().height));

test('scrolling the drawer shrinks the map without changing the area', async ({ page }) => {
	await openMap(page);
	const scroller = page.locator('.list-pane.sheet .list-scroll');
	const grabber = page.locator('.sheet-grabber');
	const count = await page.locator('.sheet-summary').innerText();
	const tallMap = await heightOfMap(page);

	await scroller.evaluate((el) => { el.scrollTop = 40; });
	await expect.poll(() => heightOfMap(page)).toBe(tallMap - 40);
	await grabber.click();
	await expect(grabber).toHaveAccessibleName('Collapse list');
	const shortMap = await heightOfMap(page);
	expect(shortMap).toBeLessThan(tallMap - 40);
	expect(shortMap).toBeGreaterThanOrEqual(110);
	await expect(page.locator('.area-fade')).toBeVisible();
	await expect(page.locator('.sheet-summary')).toHaveText(count);

	await page.getByRole('button', { name: 'Collapse list', exact: true }).click();
	await expect.poll(() => heightOfMap(page)).toBe(tallMap);
});

test('continued scrolling moves the results below the sticky drawer header', async ({ page }) => {
	await page.route('**/api/r/*.json', (route) => route.fulfill({ json: [{
		comment_id: 'drawer-fixture', thread_id: 'orangecounty-e2e1', permalink: null,
		author: 'fixture', score: 12, role: 'primary', classification: 'dish_rec',
		body: 'A detailed restaurant recommendation for sizing the drawer. '.repeat(60)
	}] }));
	await openMap(page, { width: 390, height: 600 });
	await page.getByRole('button', { name: 'Expand list', exact: true }).click();
	await expect(page.getByRole('button', { name: 'Collapse list', exact: true })).toBeVisible();
	await page.locator('.row-toggle').first().click();
	await expect(page.locator('.primary-comment').first()).toBeVisible();

	const minHeight = await heightOfMap(page);
	const scroller = page.locator('.list-pane.sheet .list-scroll');
	const header = page.locator('.drawer-heading');
	const headerTop = (await header.boundingBox())!.y;
	const before = await scroller.evaluate((el) => el.scrollTop);
	await scroller.evaluate((el) => { el.scrollTop += 100; });
	await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(before + 20);
	expect(Math.abs(await heightOfMap(page) - minHeight)).toBeLessThanOrEqual(1);
	expect(Math.abs((await header.boundingBox())!.y - headerTop)).toBeLessThanOrEqual(1);

	await scroller.evaluate((el) => { el.scrollTop = 0; });
	await expect.poll(() => heightOfMap(page)).toBeGreaterThan(minHeight);
});

test('keyboard expansion honors reduced motion and leaves map controls reachable', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await openMap(page, { width: 320, height: 568 });
	const grabber = page.locator('.sheet-grabber');
	await grabber.focus();
	await grabber.press('ArrowUp');
	await expect(grabber).toHaveAccessibleName('Collapse list');
	for (const name of ['Zoom in', 'Zoom out', 'Jump to my current location']) {
		const button = page.getByRole('button', { name, exact: true });
		await expect(button).toBeVisible();
		const hit = await button.evaluate((el) => {
			const box = el.getBoundingClientRect();
			return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
		});
		expect(hit, name).toBe(true);
	}
	await grabber.press('ArrowDown');
	await expect(grabber).toHaveAccessibleName('Expand list');
});

test('a pin previews its restaurant at the top and the row opens its details', async ({ page }) => {
	await openMap(page);
	await page.locator('.rec-marker[title="Ramen House"]').click();
	const firstRow = page.locator('.list-pane.sheet .row').first();
	await expect(firstRow).toHaveAttribute('id', 'restaurant-ramen-house');
	await expect(firstRow).toHaveClass(/previewed/);
	await expect(firstRow.getByText('Ramen House', { exact: true })).toBeInViewport();
	await expect(page.locator('.rec-tooltip')).toHaveCount(0);
	const areaCount = await page.locator('.sheet-summary').innerText();
	await page.getByRole('button', { name: 'List', exact: true }).click();
	await expect(page.locator('.result-count')).toHaveText(areaCount);
	const listPreview = page.locator('.list-pane .row').first();
	await expect(listPreview).toHaveAttribute('id', 'restaurant-ramen-house');
	await expect(listPreview.locator('.row-toggle')).toHaveAttribute('aria-expanded', 'false');
	await page.getByRole('button', { name: 'Open map', exact: true }).click();
	await expect(page.locator('.sheet-summary')).toHaveText(areaCount);
	await firstRow.locator('.row-toggle').click();
	await expect(firstRow).toHaveClass(/expanded/);
});

test('panning scopes Map and List to the same restaurants and survives reopening', async ({ page }) => {
	await openMap(page);
	const mapPanel = page.locator('.map-pane');
	const box = (await mapPanel.boundingBox())!;
	for (let i = 0; i < 4; i++) {
		const y = box.y + box.height * 0.48;
		await page.mouse.move(95, y);
		await page.mouse.down();
		await page.mouse.move(365, y, { steps: 6 });
		await page.mouse.up();
	}
	await expect(page.locator('.sheet-summary')).toHaveText('0 places in this area');
	await page.getByRole('button', { name: 'List', exact: true }).click();
	await expect(mapPanel).toBeHidden();
	await expect(page.locator('.result-count')).toHaveText('0 places in this area');
	await expect(page.getByText('Nothing in this map area')).toBeVisible();
	await page.getByRole('button', { name: 'Open map', exact: true }).click();
	await expect(page.locator('.sheet-summary')).toHaveText('0 places in this area');
});

test('city is directly reachable while the map is open and the count stays scoped', async ({ page }) => {
	await openMap(page);
	await page.getByRole('button', { name: /^Filters/ }).click();
	await page.getByRole('button', { name: 'City Any' }).click();
	await page.getByRole('searchbox', { name: 'Find city' }).fill('Irvine');
	const options = page.getByRole('listbox', { name: 'Filter by city' });
	await expect(options.getByRole('option')).toHaveCount(1);
	await options.getByRole('option', { name: /Irvine/ }).click();
	await page.getByRole('button', { name: 'Show 1 place', exact: true }).click();
	await expect(page.locator('.sheet-summary')).toHaveText('1 place in this area');
	await page.getByRole('button', { name: 'List', exact: true }).click();
	await expect(page.locator('.result-count')).toHaveText('1 place in this area');
	await expect(page.locator('.row-name')).toHaveText('Ramen House');
});
