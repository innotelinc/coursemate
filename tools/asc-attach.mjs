/**
 * Attaches the build a TestFlight run just uploaded to the app's App Store
 * version, then reads the version back. It never submits anything for review:
 * submitting is a separate, deliberate act.
 *
 *   ASC_KEY_PATH=... BUNDLE_ID=us.innotel.coursemate \
 *   VERSION_STRING=1.0 BUILD_NUMBER=42 node tools/asc-attach.mjs
 *
 * Environment:
 *   ASC_KEY_ID, ASC_ISSUER_ID   the App Store Connect key's id and issuer
 *   ASC_KEY_PATH                the .p8 on disk, or
 *   ASC_PRIVATE_KEY             its contents (literal or \n-escaped PEM)
 *   BUNDLE_ID                   the app to act on, or APP_ID to name it outright
 *   VERSION_STRING              the marketing version this run stamped
 *   BUILD_NUMBER                the build number it stamped
 *   WAIT_MINUTES                how long to wait for Apple to process it (45)
 *
 * The wait is the point. Apple accepts an upload and leaves it PROCESSING for
 * minutes, and refuses to attach a build that is not VALID, so attaching inside
 * the upload step would fail every time. Failing after the wait is deliberate
 * too: a run that uploaded a build nobody attached must not finish green while
 * the version still carries the previous build.
 *
 * The version is found by the marketing version this run stamped, not by an id
 * copied into this file, so a new version can never land on an older record.
 * There is no create-a-version fallback: this targets a record that exists, and
 * says so when Apple holds none.
 */

import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const API = 'https://api.appstoreconnect.apple.com';

const env = (name) => (process.env[name] || '').trim();
const keyId = env('ASC_KEY_ID');
const issuer = env('ASC_ISSUER_ID');
const keyPath = env('ASC_KEY_PATH');
const BUNDLE_ID = env('BUNDLE_ID');
const APP_FROM_ENV = env('APP_ID');
const VERSION_STRING = env('VERSION_STRING');
const BUILD = env('BUILD_NUMBER');
const WAIT_MINUTES = Number(env('WAIT_MINUTES') || '45');

const missing = Object.entries({
  ASC_KEY_ID: keyId,
  ASC_ISSUER_ID: issuer,
  VERSION_STRING,
  BUILD_NUMBER: BUILD,
})
  .filter(([, value]) => !value)
  .map(([name]) => name);
if (missing.length > 0) {
  console.error(`::error::${missing.join(', ')} is not set; nothing was attached.`);
  process.exit(1);
}
if (!APP_FROM_ENV && !BUNDLE_ID) {
  console.error('::error::neither APP_ID nor BUNDLE_ID is set; nothing was attached.');
  process.exit(1);
}

let pem = (process.env.ASC_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
if (keyPath) {
  try {
    pem = readFileSync(keyPath, 'utf8').trim();
  } catch (err) {
    console.error(`::error::cannot read ASC_KEY_PATH ${keyPath}: ${err.message}`);
    process.exit(1);
  }
}
if (!pem) {
  console.error('::error::neither ASC_KEY_PATH nor ASC_PRIVATE_KEY holds the App Store Connect key.');
  process.exit(1);
}

let key;
try {
  key = createPrivateKey({ key: pem, format: 'pem' });
} catch (err) {
  console.error(`::error::the App Store Connect key does not parse as a private key: ${err.message}`);
  process.exit(1);
}

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

let token = null;
function bearer() {
  if (token) return token;
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'ES256', kid: keyId, typ: 'JWT' });
  const body = b64({ iss: issuer, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' });
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  token = `${head}.${body}.${sig}`;
  return token;
}

async function call(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${bearer()}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    console.error(`::error::${init.method || 'GET'} ${path} -> ${res.status}`);
    console.error(typeof body === 'string' ? body : JSON.stringify(body?.errors ?? body, null, 2));
    process.exit(1);
  }
  return body;
}

// The app to act on: the environment's, then the one bundle id Apple holds.
// Resolving it by bundle id means no app id has to be copied into the workflow.
async function resolveAppId() {
  if (APP_FROM_ENV) return APP_FROM_ENV;
  const found = await call(
    `/v1/apps?filter[bundleId]=${encodeURIComponent(BUNDLE_ID)}&fields[apps]=bundleId,name&limit=5`
  );
  const hit = (found?.data || []).find((entry) => entry.attributes?.bundleId === BUNDLE_ID)
    || (found?.data || [])[0];
  if (!hit) {
    console.error(`::error::App Store Connect holds no app for bundle id ${BUNDLE_ID}`);
    process.exit(1);
  }
  console.log(`resolved ${BUNDLE_ID} to app ${hit.id} (${hit.attributes.name})`);
  return hit.id;
}

const APP = await resolveAppId();

async function resolveVersionId() {
  const found = await call(
    `/v1/apps/${APP}/appStoreVersions?filter[platform]=IOS` +
      `&filter[versionString]=${encodeURIComponent(VERSION_STRING)}` +
      '&fields[appStoreVersions]=versionString,appStoreState,platform&limit=5'
  );
  const hit = (found?.data || []).find((entry) => entry.attributes?.versionString === VERSION_STRING);
  if (!hit) {
    console.error(
      `::error::${BUNDLE_ID} has no ${VERSION_STRING} version on App Store Connect, so build ${BUILD} has nothing to attach to.`
    );
    console.error(
      '::error::Create the version under My Apps > the app > iOS App (+), then re-run this job.'
    );
    process.exit(1);
  }
  console.log(`resolved ${VERSION_STRING} to ${hit.id} (${hit.attributes.appStoreState})`);
  return hit.id;
}

const versionId = await resolveVersionId();

async function readVersion() {
  return call(
    `/v1/appStoreVersions/${versionId}?include=build` +
      '&fields[appStoreVersions]=versionString,appStoreState,platform' +
      '&fields[builds]=version,processingState,expired'
  );
}

const before = await readVersion();
const version = before.data;
const attached = before.included?.find((i) => i.type === 'builds');
console.log(
  `version ${version.attributes.versionString} on ${version.attributes.platform}: ${version.attributes.appStoreState}`
);
console.log(`attached build: ${attached ? attached.attributes.version : 'none'}`);

// States in which Apple holds the version and refuses every write to it. Stop
// before the refused write, and say where to look, rather than failing a release
// whose upload was fine.
const LOCKED_STATES = [
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'PENDING_DEVELOPER_RELEASE',
  'PENDING_APPLE_RELEASE',
  'PROCESSING_FOR_DISTRIBUTION',
  'READY_FOR_SALE',
  'REPLACED_WITH_NEW_VERSION',
];

if (LOCKED_STATES.includes(version.attributes.appStoreState)) {
  console.log(
    `::notice::${version.attributes.versionString} is ${version.attributes.appStoreState}; ` +
      'Apple holds this version, so build ' + BUILD + ' cannot be attached'
  );
  console.log(`https://appstoreconnect.apple.com/apps/${APP}/distribution/ios/version/inflight`);
  console.log('nothing was submitted for review');
  process.exit(0);
}

// An upload is PROCESSING for minutes after Apple accepts it, and Apple refuses
// to attach anything that is not VALID. Wait for it, reporting each change of
// state once so a slow run says what it is waiting on.
async function waitForBuild() {
  const deadline = Date.now() + WAIT_MINUTES * 60_000;
  let reported = '';
  for (;;) {
    const builds = await call(
      `/v1/builds?filter[app]=${APP}&filter[version]=${encodeURIComponent(BUILD)}&limit=10` +
        '&fields[builds]=version,processingState,expired,usesNonExemptEncryption'
    );
    const build = (builds?.data || []).find((b) => b.attributes.version === BUILD) || (builds?.data || [])[0];
    const state = build?.attributes.processingState || 'not listed yet';
    if (state !== reported) {
      console.log(`build ${BUILD}: ${state}`);
      reported = state;
    }
    if (build && state === 'VALID') {
      console.log(
        `build ${BUILD}: expired=${build.attributes.expired}, ` +
          `compliance=${build.attributes.usesNonExemptEncryption}`
      );
      return build;
    }
    if (build && (state === 'INVALID' || state === 'FAILED')) {
      console.error(`::error::build ${BUILD} is ${state}; it cannot be attached.`);
      process.exit(1);
    }
    if (build && build.attributes.expired) {
      console.error(`::error::build ${BUILD} has expired; it cannot be attached.`);
      process.exit(1);
    }
    if (Date.now() > deadline) {
      console.error(
        `::error::build ${BUILD} is still ${state} after ${WAIT_MINUTES} minutes; nothing was attached.`
      );
      console.error('::error::Re-run this job once TestFlight finishes processing the build.');
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 20_000));
  }
}

const build = await waitForBuild();

if (attached && attached.id === build.id) {
  console.log(`build ${BUILD} is already attached; nothing to write`);
} else {
  await call(`/v1/appStoreVersions/${versionId}/relationships/build`, {
    method: 'PATCH',
    body: JSON.stringify({ data: { type: 'builds', id: build.id } }),
  });
  console.log(`attached build ${BUILD} (${build.id})`);
}

// Read it back rather than trusting the write: what is printed here is what App
// Store Connect holds.
const after = await readVersion();
const now = after.included?.find((i) => i.type === 'builds');
if (!now || now.attributes.version !== BUILD) {
  console.error(
    `::error::App Store Connect still shows build ${now ? now.attributes.version : 'none'} ` +
      `on ${VERSION_STRING}, not ${BUILD}.`
  );
  process.exit(1);
}

console.log(
  `::notice::${after.data.attributes.versionString} is ${after.data.attributes.appStoreState} ` +
    `with build ${now.attributes.version} attached`
);
console.log('nothing was submitted for review');
