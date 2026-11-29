const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildProjectArchiveNative } = require('./build-project-archive-native.cjs');

const PLUTIL_PATH = '/usr/bin/plutil';
const ATS_BOOLEAN_KEYS = [
  'NSAppTransportSecurity.NSAllowsArbitraryLoads',
  'NSAppTransportSecurity.NSAllowsLocalNetworking',
];

function resolveInfoPlist(context) {
  const productFilename = context?.packager?.appInfo?.productFilename;
  if (
    typeof productFilename !== 'string'
    || productFilename.length === 0
    || productFilename === '.'
    || productFilename === '..'
    || path.basename(productFilename) !== productFilename
  ) {
    throw new Error('macOS package hardening requires a safe product filename');
  }

  return path.join(
    context.appOutDir,
    `${productFilename}.app`,
    'Contents',
    'Info.plist'
  );
}

function hardenMacTransportSecurity(context, runCommand = spawnSync) {
  const infoPlist = resolveInfoPlist(context);
  if (!fs.existsSync(infoPlist)) {
    throw new Error(`macOS package Info.plist is missing: ${infoPlist}`);
  }

  for (const key of ATS_BOOLEAN_KEYS) {
    const result = runCommand(
      PLUTIL_PATH,
      ['-replace', key, '-bool', 'NO', infoPlist],
      { encoding: 'utf8' }
    );
    if (result.error || result.status !== 0) {
      const detail = result.error?.message || String(result.stderr || '').trim() || 'unknown error';
      throw new Error(`failed to harden ${key}: ${detail}`);
    }
  }
}

async function afterPack(context) {
  if (process.env.YALKEN_ATLAS_LANGUAGE_RESOURCES) {
    require('./build-atlas-language-resources.cjs').assertPublicBinaryDistributionAllowed();
  }
  // Selecting the same source as extraResources excludes it from app.asar.
  // Copy the user-visible notices after the archive has been built.
  const licensesDir = path.join(context.packager.getResourcesDir(context.appOutDir), 'licenses');
  fs.mkdirSync(licensesDir, { recursive: true });
  const licenses = [
    ['LICENSE', 'Yalken-LICENSE.txt'],
    ['NOTICE', 'NOTICE.txt'],
    ['THIRD_PARTY_NOTICES.txt', 'THIRD_PARTY_NOTICES.txt'],
  ];
  for (const [source, destination] of licenses) {
    fs.copyFileSync(path.join(context.packager.projectDir, source), path.join(licensesDir, destination));
  }
  if (context.electronPlatformName !== 'darwin') return;
  hardenMacTransportSecurity(context);
  const productFilename = context.packager.appInfo.productFilename;
  const arch = context.arch === 3 ? 'arm64' : context.arch === 1 ? 'x64' : '';
  buildProjectArchiveNative({ arch, outputPath: path.join(context.appOutDir, `${productFilename}.app`,
    'Contents', 'Resources', 'yalken-native', 'project-archive-fs') });
  // Build-time path only. Runtime accepts solely the fixed packaged location
  // and the source-pinned catalog. Absence remains explicit unavailability.
  if (process.env.YALKEN_ATLAS_LANGUAGE_RESOURCES) {
    if (arch !== 'arm64') throw new Error('Atlas language resources require the admitted arm64 cohort');
    const { copyVerifiedAtlasLanguageResources } = require('./build-atlas-language-resources.cjs');
    await copyVerifiedAtlasLanguageResources({ sourceDirectory: process.env.YALKEN_ATLAS_LANGUAGE_RESOURCES,
      outputDirectory: path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Resources', 'atlas-language') });
  }
}

module.exports = afterPack;
module.exports.hardenMacTransportSecurity = hardenMacTransportSecurity;
module.exports.resolveInfoPlist = resolveInfoPlist;
