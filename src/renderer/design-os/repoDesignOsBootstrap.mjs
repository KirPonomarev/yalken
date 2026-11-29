import themeConfig from '../theme/theme-config.v1.json' with { type: 'json' };
import phase04Packet from '../../runtime-governance/renderer/design-baseline.json' with { type: 'json' };
import phase05Packet from '../../runtime-governance/renderer/shell-recovery.json' with { type: 'json' };
import safeResetArtifact from '../../runtime-governance/renderer/reset-recovery.json' with { type: 'json' };
import presetSchema from '../../runtime-governance/renderer/profile-presets.json' with { type: 'json' };
import shellPolicy from '../../runtime-governance/renderer/shell-policy.json' with { type: 'json' };
import { listCommandCatalog } from '../commands/command-catalog.v1.mjs';
import * as capabilityPolicy from '../commands/capabilityPolicy.mjs';
import { buildRuntimeBootstrap } from './repoDesignOsCompat.mjs';

export function createRepoGroundedDesignOsBrowserRuntime(options = {}) {
  const bootstrap = buildRuntimeBootstrap({
    repoTheme: themeConfig,
    presetSchema,
    shellPolicy,
    commandCatalogRows: listCommandCatalog(),
    capabilityPolicy,
    phase04: phase04Packet,
    phase05: phase05Packet,
    safeResetArtifact,
    capabilities: options.capabilities,
    platformCapabilityMap: options.platformCapabilityMap,
    productTruth: options.productTruth,
  });
  return bootstrap;
}
