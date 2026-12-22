const { test, expect, chromium } = require('@playwright/test');
const path = require('path');
const channel = require('./browserChannel');

const EXTENSION_PATH  = path.resolve(__dirname, '..');
const TEST_VIDEO      = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

let context;
let page;
let EXTENSION_ID      = '';
let createdRequestIds = [];

// ── beforeAll / afterAll ──────────────────────────────────────────────────

test.beforeAll(async () => {
    context = await chromium.launchPersistentContext('', {
        headless: false,
        channel,
        args: [
            `--load-extension=${EXTENSION_PATH}`,
            `--disable-extensions-except=${EXTENSION_PATH}`,
            '--no-sandbox',
        ],
    });

    let bg = context.serviceWorkers()[0];
    if (!bg) bg = await context.waitForEvent('serviceworker');
    EXTENSION_ID = new URL(bg.url()).hostname;
    console.log('Extension ID:', EXTENSION_ID);
});

test.afterAll(async () => {
    await context.close();

    try {
        const mongoose = require('mongoose');
        await mongoose.connect(
            process.env.MONGODB_URI || 'mongodb://localhost:27017/citepoint_test'
        );
        if (createdRequestIds.length > 0) {
            const { ObjectId } = mongoose.Types;
            await mongoose.connection.collection('requests').deleteMany({
                _id: { $in: createdRequestIds.map(id => new ObjectId(id)) }
            });
            console.log(`Cleaned up ${createdRequestIds.length} test requests`);
        }
        await mongoose.disconnect();
    } catch (err) {
        console.warn('Cleanup failed:', err.message);
    }
});

// ── Fresh page before every test ─────────────────────────────────────────

test.beforeEach(async () => {
    try {
        if (page && !page.isClosed()) await page.close();
    } catch (_) {}

    page = await context.newPage();
    await page.goto(TEST_VIDEO, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('ytd-watch-metadata', { timeout: 30000 });
    await _waitForAdToFinish();
    await page.waitForSelector('#citation-controls', { timeout: 30000 });
    await _expandPanel();
    await mockLogin('@testuser');
});

// ── Helpers ───────────────────────────────────────────────────────────────

// Panel loads minimized by default (tab buttons are disabled until expanded) — click
// the toggle to open it before interacting with tabs/content.
async function _expandPanel() {
    await page.locator('#toggle-extension').click();
    await page.waitForSelector('#extension-content:not([style*="display: none"])', { timeout: 5000 }).catch(() => {});
}

async function mockLogin(handle = '@testuser') {
    // content/username.js reads the cached handle from the page's localStorage
    if (page && !page.isClosed()) {
        await page.evaluate(h => localStorage.setItem('youtubeUsername', h), handle).catch(() => {});
    }
    const sw = context.serviceWorkers().find(w => w.url().includes(EXTENSION_ID));
    if (sw) {
        await sw.evaluate((h) =>
            new Promise(resolve => chrome.storage.local.set({ youtubeUsername: h }, resolve))
        , handle);
    }
}

async function _waitForAdToFinish(maxWaitMs = 60000) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
        if (!page || page.isClosed()) return;
        const adShowing = await page.evaluate(() => {
            const p = document.getElementById('movie_player');
            return p ? p.classList.contains('ad-showing') : false;
        }).catch(() => false);
        if (!adShowing) return;
        await page.waitForTimeout(8000).catch(() => {});
    }
}

async function openRequestsTab() {
    if (!page || page.isClosed()) return;
    await page.locator('#citation-requests-btn').click();
    await page.waitForSelector('#citation-requests-container', { timeout: 10000 });
    await page.waitForTimeout(1500).catch(() => {});
}

async function openAddRequestForm() {
    await page.locator('#add-item-btn').click();
    await page.waitForSelector('#add-form-container #request-form', { timeout: 10000 });
}

async function fillRequestForm({
    title  = 'Test Request',
    start  = '00:01:00',
    end    = '00:02:00',
    reason = 'Need a source for this claim',
} = {}) {
    const form = page.locator('#add-form-container #request-form');
    await form.locator('#title').fill(title);
    await form.locator('#timestampStart').fill(start);
    await form.locator('#timestampEnd').fill(end);
    await form.locator('#reason').fill(reason);
}

async function expectToast(text) {
    const toast = page.locator('.cp-toast');
    await expect(toast).toBeVisible({ timeout: 10000 });
    await expect(toast).toContainText(text);
}

async function submitForm() {
    await _waitForAdToFinish();
    await page.locator('#add-form-container #submit-btn').click();
}

// Seed a request directly into MongoDB — bypasses rate limiter entirely.
// Uses Node.js http module to call the API from the test process (not the browser),
// avoiding HTTPS/CORS issues with page.evaluate on YouTube pages.
async function seedRequestDirect({
    title    = 'Seeded Request',
    start    = '00:01:00',
    end      = '00:02:00',
    reason   = 'Need source',
    username = '@testuser',
} = {}) {
    // Call the API from Node.js directly (no CORS issues)
    const http = require('http');
    const id = await new Promise((resolve, reject) => {
        const body = JSON.stringify({
            title, timestampStart: start, timestampEnd: end,
            reason, username, anonymous: false,
        });
        const req = http.request({
            hostname: 'localhost', port: 3000,
            path: '/api/requests/dQw4w9WgXcQ',
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    resolve(parsed._id || parsed.id || null);
                } catch { resolve(null); }
            });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });

    if (id) {
        createdRequestIds.push(id);
        console.log(`Seeded request directly: ${id}`);
    }

    // Switch to requests tab to trigger a fresh fetch from the extension
    await page.locator('#citations-btn').click();
    await page.waitForSelector('#citations-container', { timeout: 10000 });
    await page.waitForTimeout(500);
    await page.locator('#citation-requests-btn').click();
    await page.waitForSelector('#citation-requests-container', { timeout: 10000 });
    await page.waitForTimeout(2000);

    // Wait for request to appear
    const found = await page.waitForFunction((t) => {
        const c = document.querySelector('#citation-requests-container');
        return c && c.innerText.includes(t);
    }, title, { timeout: 15000 }).then(() => true).catch(() => false);

    if (!found) {
        // Retry once more with a tab toggle
        await page.locator('#citations-btn').click();
        await page.waitForTimeout(500);
        await page.locator('#citation-requests-btn').click();
        await page.waitForSelector('#citation-requests-container', { timeout: 10000 });
        await page.waitForTimeout(4000);
        await page.waitForFunction((t) => {
            const c = document.querySelector('#citation-requests-container');
            return c && c.innerText.includes(t);
        }, title, { timeout: 15000 });
    }

    return id;
}

// Original UI-based seedRequest — used only for REQ-001 and REQ-005
// which specifically test the submission flow itself.
async function seedRequest({
    title  = 'Seeded Request',
    start  = '00:01:00',
    end    = '00:02:00',
    reason = 'Need source',
} = {}) {
    await openRequestsTab();
    await openAddRequestForm();
    await fillRequestForm({ title, start, end, reason });
    await submitForm();
    await expectToast('Citation request submitted successfully!');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await _waitForAdToFinish();
    await page.waitForSelector('#citation-controls', { timeout: 30000 });
    await _expandPanel();
    await mockLogin('@testuser');
    await openRequestsTab();
    await page.waitForTimeout(3000);

    const deleteBtns = page.locator('#citation-requests-container .delete-btn');
    const count = await deleteBtns.count();
    for (let i = 0; i < count; i++) {
        const id = await deleteBtns.nth(i).getAttribute('data-id').catch(() => null);
        if (id && !createdRequestIds.includes(id)) {
            createdRequestIds.push(id);
            console.log(`Tracked request ID: ${id}`);
            break;
        }
    }
}

// ─────────────────────────────────────────────
// REQ-001: Load Requests — list renders correctly
// ─────────────────────────────────────────────

test('REQ-001: citation requests list shows title, timestamps and vote score', async () => {
    await seedRequest({ title: 'REQ-001 Request' });

    const container = page.locator('#citation-requests-container');
    await expect(container).toBeVisible();
    await expect(container.locator('.citation-title').first()).toBeVisible({ timeout: 15000 });
    await expect(container.locator('.timestamp-btn').first()).toBeVisible();
    await expect(container.locator('.vote-score').first()).toBeVisible();
});

// ─────────────────────────────────────────────
// REQ-003: Empty State
// ─────────────────────────────────────────────

test('REQ-003: empty state message shown when video has no citation requests', async () => {
    await page.goto('https://www.youtube.com/watch?v=jNQXAC9IVRw', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('ytd-watch-metadata', { timeout: 30000 });
    await _waitForAdToFinish();
    await page.waitForSelector('#citation-controls', { timeout: 30000 });
    await _expandPanel();
    await mockLogin('@testuser');
    await openRequestsTab();
    await page.waitForTimeout(3000);
    await expect(page.locator('#citation-requests-container')).toContainText(
        'No citation requests found for this video.', { timeout: 10000 }
    );
});

// ─────────────────────────────────────────────
// REQ-005: Add Request — valid submission
// ─────────────────────────────────────────────

test('REQ-005: submitting a valid request shows success toast and form closes', async () => {
    await openRequestsTab();
    await openAddRequestForm();
    await fillRequestForm({
        title:  'Valid Request Test',
        start:  '00:01:00',
        end:    '00:02:00',
        reason: 'Need source',
    });
    await submitForm();

    await expectToast('Citation request submitted successfully!');
    await expect(page.locator('#add-form-container')).toBeHidden();
    await expect(page.locator('#add-item-btn')).toHaveText('+ Add Request');

    // Track for cleanup
    await page.reload({ waitUntil: 'domcontentloaded' });
    await _waitForAdToFinish();
    await page.waitForSelector('#citation-controls', { timeout: 30000 });
    await _expandPanel();
    await mockLogin('@testuser');
    await openRequestsTab();
    await page.waitForTimeout(3000);
    const deleteBtns = page.locator('#citation-requests-container .delete-btn');
    const count = await deleteBtns.count();
    for (let i = 0; i < count; i++) {
        const id = await deleteBtns.nth(i).getAttribute('data-id').catch(() => null);
        if (id && !createdRequestIds.includes(id)) {
            createdRequestIds.push(id);
            break;
        }
    }
});

// ─────────────────────────────────────────────
// REQ-007: Add Request — missing title blocked
// ─────────────────────────────────────────────

test('REQ-007: submitting a request without a title is blocked by required field validation', async () => {
    await openRequestsTab();
    await page.waitForTimeout(2000);
    await openAddRequestForm();

    const form = page.locator('#add-form-container #request-form');
    await form.locator('#title').fill('');
    await form.locator('#timestampStart').fill('00:01:00');
    await form.locator('#timestampEnd').fill('00:02:00');
    await form.locator('#reason').fill('Need source');
    await submitForm();

    await expect(form).toBeVisible();
    const toast = page.locator('.cp-toast');
    const toastVisible = await toast.isVisible().catch(() => false);
    if (toastVisible) {
        await expect(toast).not.toContainText('Citation request submitted successfully!');
    }
});

// ─────────────────────────────────────────────
// REQ-008: Add Request — invalid timestamps
// ─────────────────────────────────────────────

test('REQ-008: submitting request with start > end shows timestamp error toast', async () => {
    await openRequestsTab();
    await page.waitForTimeout(2000);
    await openAddRequestForm();
    await fillRequestForm({ start: '00:05:00', end: '00:01:00' });
    await submitForm();

    await expectToast('Start timestamp must be less than end timestamp');
    await expect(page.locator('#add-form-container #request-form')).toBeVisible();
});

// ─────────────────────────────────────────────
// REQ-009: Anonymous Checkbox Hidden
// ─────────────────────────────────────────────

test('REQ-009: anonymous checkbox is hidden in the request form', async () => {
    await openRequestsTab();
    await page.waitForTimeout(2000);
    await openAddRequestForm();

    const anonGroup = page.locator('#add-form-container #anonymous-group');
    await expect(anonGroup).toBeHidden();
});

// ─────────────────────────────────────────────
// REQ-010: Respond to Request — form opens pre-filled
// ─────────────────────────────────────────────

test('REQ-010: clicking Respond opens citation form pre-filled with request timestamps', async () => {
    // Seed directly as @otheruserxyz so @testuser sees a Respond button
    await seedRequestDirect({
        title: 'REQ-010 Respond Test', start: '00:01:00', end: '00:02:00',
        username: '@otheruserxyz',
    });

    await mockLogin('@testuser');
    await page.locator('#citations-btn').click();
    await page.waitForTimeout(500);
    await openRequestsTab();
    await page.waitForTimeout(2000);

    // Scope to this test's own seeded card by title, rather than `.respond-btn`
    // .first() on the page — the shared test video can have other spec files'
    // concurrently-seeded requests present, and .first() isn't guaranteed to
    // resolve to this test's own element (see citepoint.delete.spec.js's
    // DEL-007 for an example of the kind of stray card that can appear).
    const ownTitle = page.locator('#citation-requests-container .citation-title')
        .filter({ hasText: 'REQ-010 Respond Test' }).first();
    await expect(ownTitle).toBeVisible({ timeout: 15000 });
    const ownCard = ownTitle.locator('xpath=ancestor::div[2]');

    const respondBtn = ownCard.locator('.respond-btn');
    await expect(respondBtn).toBeVisible({ timeout: 15000 });
    await respondBtn.click();

    await page.waitForSelector('#add-form-container #citation-form', { timeout: 10000 });
    const form = page.locator('#add-form-container #citation-form');
    await expect(form).toBeVisible();

    await expect(form.locator('#timestampStart')).not.toHaveValue('', { timeout: 10000 });
    await expect(form.locator('#timestampStart')).toHaveValue('00:01:00');
    await expect(form.locator('#timestampEnd')).toHaveValue('00:02:00');
});

// ─────────────────────────────────────────────
// REQ-012: Respond — locked fields are read-only
// ─────────────────────────────────────────────

test('REQ-012: title and timestamp fields are read-only in the response form', async () => {
    await seedRequestDirect({
        title: 'REQ-012 Lock Test', start: '00:01:00', end: '00:02:00',
        username: '@otheruserxyz',
    });

    await mockLogin('@testuser');
    await page.locator('#citations-btn').click();
    await page.waitForTimeout(500);
    await openRequestsTab();
    await page.waitForTimeout(2000);

    // Scope to this test's own seeded card — see REQ-010's comment for why
    // `.respond-btn` .first() on the whole page isn't reliable here.
    const ownTitle = page.locator('#citation-requests-container .citation-title')
        .filter({ hasText: 'REQ-012 Lock Test' }).first();
    await expect(ownTitle).toBeVisible({ timeout: 15000 });
    const ownCard = ownTitle.locator('xpath=ancestor::div[2]');

    const respondBtn = ownCard.locator('.respond-btn');
    await expect(respondBtn).toBeVisible({ timeout: 15000 });
    await respondBtn.click();

    await page.waitForSelector('#add-form-container #citation-form', { timeout: 10000 });
    const form = page.locator('#add-form-container #citation-form');

    await expect(form.locator('#timestampStart')).not.toHaveValue('', { timeout: 10000 });

    const titleReadOnly = await form.locator('#citationTitle').getAttribute('readonly');
    const startReadOnly = await form.locator('#timestampStart').getAttribute('readonly');
    const endReadOnly   = await form.locator('#timestampEnd').getAttribute('readonly');

    expect(titleReadOnly).not.toBeNull();
    expect(startReadOnly).not.toBeNull();
    expect(endReadOnly).not.toBeNull();
});

// ─────────────────────────────────────────────
// REQ-013: Respond — own request has no Respond button
// ─────────────────────────────────────────────

test('REQ-013: Respond button does not appear on own requests', async () => {
    await seedRequestDirect({ title: 'REQ-013 Own Request', username: '@testuser' });

    const ownTitle = page.locator('#citation-requests-container .citation-title')
        .filter({ hasText: 'REQ-013 Own Request' }).first();
    await expect(ownTitle).toBeVisible({ timeout: 15000 });

    const ownCard = ownTitle.locator('xpath=ancestor::div[2]');
    await expect(ownCard.locator('.respond-btn')).toHaveCount(0);
    await expect(ownCard.locator('.delete-btn')).toHaveCount(1);
});

// ─────────────────────────────────────────────
// REQ-014: Counter Badge shows request count
// ─────────────────────────────────────────────

test('REQ-014: Citation Requests tab counter shows a count greater than zero', async () => {
    await seedRequestDirect({ title: 'REQ-014 Counter Test', username: '@testuser' });

    const counter = page.locator('#requests-counter');
    await expect(counter).toBeVisible();

    const countText = await counter.textContent();
    const count = parseInt(countText.trim());
    expect(count).toBeGreaterThan(0);
});