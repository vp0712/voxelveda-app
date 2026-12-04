'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.VV_BROWSER_MODULE_PATH || 'playwright');
const root = path.join(__dirname, '..', 'public');
const app = 'https://app.voxelveda.com';
const google = 'https://accounts.google.com/o/oauth2/v2/auth';
const pages = new Map([['/login', 'login.html'], ['/register', 'register.html'], ['/profile', 'profile.html'], ['/auth/google/continue', 'google-auth-continue.html']]);

async function run() {
  const executablePath = process.env.CHROMIUM_PATH;
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  try {
    async function scenario(options, verify) {
      const context = await browser.newContext({ viewport: options.mobile ? { width: 375, height: 740 } : { width: 1280, height: 800 } });
      const requests = [];
      if (options.native) await context.addInitScript(platform => { window.Capacitor = { isNativePlatform: () => true, getPlatform: () => platform }; }, options.native);
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        const local = url.origin === app;
        if (!local) {
          if (url.href.startsWith(google + '?')) return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Simulated Google account selector</title>' });
          return route.abort();
        }
        const basename = pages.get(url.pathname);
        if (basename) return route.fulfill({ status: 200, contentType: 'text/html', body: fs.readFileSync(path.join(root, basename), 'utf8') });
        if (['/google-auth.js', '/google-auth.css', '/auth-entry.css', '/app-entry-design.css', '/public-pages.css'].includes(url.pathname)) {
          return route.fulfill({ status: 200, path: path.join(root, url.pathname.slice(1)) });
        }
        if (url.pathname.startsWith('/api/auth/google/')) {
          const part = url.pathname.slice('/api/auth/google'.length);
          const data = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
          requests.push({ part, data });
          const defaults = {
            '/configuration': { sign_in_available: true, signup_available: true },
            '/connection': { linked: false, link_available: true },
            '/pending': { intent: 'link', email: 'synthetic-user@example.invalid' },
            '/finish': { redirect_to: '/profile?google=connected' },
            '/disconnect': { redirect_to: '/login?message=Disconnected' },
            '/login/start': { authorization_url: `${google}?state=synthetic` },
            '/signup/start': { authorization_url: `${google}?state=synthetic` },
            '/link/start': { authorization_url: `${google}?state=synthetic` }
          };
          return route.fulfill({ status: 200, json: options[part] || defaults[part] || {} });
        }
        return route.fulfill({ status: 204, body: '' });
      });
      try { await verify(await context.newPage(), requests); }
      finally { await context.close(); }
    }

    await scenario({}, async (page, requests) => {
      await page.goto(`${app}/login?returnTo=%2Fprofile`);
      const button = page.getByRole('button', { name: 'Continue with Google' });
      await button.waitFor();
      await button.focus();
      await page.keyboard.press('Enter');
      await page.waitForURL(`${google}?state=synthetic`);
      assert(requests.some(item => item.part === '/login/start' && item.data.returnTo === '/profile'));
    });

    await scenario({ mobile: true }, async (page, requests) => {
      await page.goto(`${app}/register`);
      const button = page.getByRole('button', { name: 'Continue with Google' });
      await button.click();
      assert.equal(await page.locator('#privacyAccepted').evaluate(control => document.activeElement === control), true);
      assert(!requests.some(item => item.part === '/signup/start'));
      await page.locator('#privacyAccepted').check();
      await button.click();
      await page.waitForURL(`${google}?state=synthetic`);
      assert(requests.some(item => item.part === '/signup/start' && item.data.confirm_privacy === true));
    });

    await scenario({ mobile: true, '/connection': { linked: true, link_available: true } }, async (page, requests) => {
      await page.goto(`${app}/auth/google/continue`);
      await page.getByText('Connect synthetic-user@example.invalid to your signed-in Voxel Veda account?').waitFor();
      assert(!requests.some(item => item.part === '/finish'));
      await page.getByRole('button', { name: 'Connect Google' }).click();
      await page.getByText('Google account connected.').waitFor();
      assert.equal(new URL(page.url()).pathname, '/profile');
      assert(requests.some(item => item.part === '/finish' && item.data.confirm_link === true));
    });

    await scenario({}, async (page, requests) => {
      await page.goto(`${app}/auth/google/continue?result=cancelled&flow=signup`);
      await page.getByText('Google sign-in was cancelled.').waitFor();
      assert.equal(await page.getByRole('link', { name: 'Return to registration' }).getAttribute('href'), '/register');
      assert.deepEqual(requests, []);
    });

    for (const native of ['ios', 'android']) {
      await scenario({ native }, async (page, requests) => {
        await page.goto(`${app}/login`);
        assert.equal(await page.getByRole('button', { name: 'Continue with Google' }).count(), 0);
        assert.deepEqual(requests, []);
      });
    }
    console.log('GOOGLE_OAUTH_BROWSER_OK desktop keyboard, narrow signup privacy, explicit account confirmation, cancellation and native suppression. Provider and server replies simulated.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
