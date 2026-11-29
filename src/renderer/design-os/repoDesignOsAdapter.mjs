import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';

import {
  adaptRepoThemeConfig,
  buildCommandKernel,
  buildRuntimeBootstrap,
  buildRuntimeProfiles,
  buildRuntimeState,
  buildWorkspaceManifests,
  derivePhase04Compatibility,
  derivePhase05Compatibility,
  mapRuntimePlatformToCapabilityPlatform,
  validatePresetSchemaAgainstCatalog,
} from './repoDesignOsCompat.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(THIS_DIR, '../../..');

export {
  adaptRepoThemeConfig,
  buildCommandKernel,
  buildRuntimeBootstrap,
  buildRuntimeProfiles,
  buildRuntimeState,
  buildWorkspaceManifests,
  derivePhase04Compatibility,
  derivePhase05Compatibility,
  mapRuntimePlatformToCapabilityPlatform,
  validatePresetSchemaAgainstCatalog,
};

export function resolveRepoRoot(options = {}) {
  const repoRoot = typeof options.repoRoot === 'string' && options.repoRoot.trim()
    ? path.resolve(options.repoRoot)
    : DEFAULT_REPO_ROOT;
  return repoRoot;
}

export function readRepoJson(relativePath, options = {}) {
  const repoRoot = resolveRepoRoot(options);
  const targetPath = path.join(repoRoot, relativePath);
  const raw = fs.readFileSync(targetPath, 'utf8');
  return JSON.parse(raw);
}

export async function readRepoCommandCatalog(options = {}) {
  const repoRoot = resolveRepoRoot(options);
  const targetPath = path.join(repoRoot, 'src', 'renderer', 'commands', 'command-catalog.v1.mjs');
  const module = await import(pathToFileURL(targetPath).href);
  if (typeof module.listCommandCatalog === 'function') {
    return module.listCommandCatalog();
  }
  throw new Error('Command catalog module does not export listCommandCatalog().');
}

export async function readRepoCapabilityPolicy(options = {}) {
  const repoRoot = resolveRepoRoot(options);
  const targetPath = path.join(repoRoot, 'src', 'renderer', 'commands', 'capabilityPolicy.mjs');
  return import(pathToFileURL(targetPath).href);
}

export async function loadRepoGroundedDesignOsRuntime(options = {}) {
  const repoRoot = resolveRepoRoot(options);
  const commandCatalogRows = await readRepoCommandCatalog({ repoRoot });
  const capabilityPolicy = await readRepoCapabilityPolicy({ repoRoot });
  const runtimeBundle = buildRuntimeBootstrap({
    repoTheme: readRepoJson('src/renderer/theme/theme-config.v1.json', { repoRoot }),
    presetSchema: readRepoJson('src/runtime-governance/renderer/profile-presets.json', { repoRoot }),
    shellPolicy: readRepoJson('src/runtime-governance/renderer/shell-policy.json', { repoRoot }),
    phase04: readRepoJson('src/runtime-governance/renderer/design-baseline.json', { repoRoot }),
    phase05: readRepoJson('src/runtime-governance/renderer/shell-recovery.json', { repoRoot }),
    safeResetArtifact: readRepoJson('src/runtime-governance/renderer/reset-recovery.json', { repoRoot }),
    commandCatalogRows,
    capabilityPolicy,
    capabilities: options.capabilities,
    platformCapabilityMap: options.platformCapabilityMap,
    productTruth: options.productTruth,
  });
  return runtimeBundle.runtime;
}
