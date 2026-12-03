import { Flags } from '../cli/index.js';
import { BaseCommand, ErrorCode, ExitCode } from '../base.js';
import { certCacheDir, getProfile, readConfig, writeConfig } from '../util/config.js';
import { clearCertCache } from '../oidc.js';

export default class Logout extends BaseCommand {
  static override description =
    'Remove a stored profile from ~/.agledger/config.json: the active profile, the one named by --profile, or every profile with --all. Also deletes the OIDC certs cached in ~/.agledger/oidc-certs. Exits 2 when there is no such profile to remove. Removing the active profile leaves none active: pick another with `config use`.';

  static override examples = [
    'agledger logout',
    'agledger logout --profile prod',
    'agledger logout --all',
  ];

  static override flags = {
    ...BaseCommand.offlineFlags,
    profile: Flags.string({ description: 'Profile name to remove (default: the active profile)' }),
    all: Flags.boolean({ description: 'Remove all profiles', default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(Logout);
    const config = readConfig();

    if (flags.all) {
      const removed = Object.keys(config.profiles);
      if (removed.length === 0) {
        this.failWith(
          ErrorCode.MISSING_INPUT,
          'No profiles are stored, so nothing was removed.',
          ExitCode.USAGE_ERROR,
          'Run `agledger login` to store one.',
        );
      }
      writeConfig({ profiles: {} });
      await clearCertCache(certCacheDir());
      this.output({ loggedOut: true, removedProfiles: removed });
      return;
    }

    // The profile a plain command authenticates with is the active one, so
    // that is the one a plain logout removes. Removing nothing is an error,
    // not a quiet success: the caller would otherwise stay logged in.
    const name = flags.profile ?? config.activeProfile;
    if (!name) {
      this.failWith(
        ErrorCode.MISSING_INPUT,
        'No active profile, so there is nothing to log out of.',
        ExitCode.USAGE_ERROR,
        'Run `agledger config list` to see profiles, then `agledger logout --profile <name>`.',
      );
    }
    if (!getProfile(config, name)) {
      this.failWith(
        ErrorCode.MISSING_INPUT,
        `Profile '${name}' not found, so nothing was removed.`,
        ExitCode.USAGE_ERROR,
        'Run `agledger config list` to see profiles.',
      );
    }

    config.profiles = Object.fromEntries(Object.entries(config.profiles).filter(([profileName]) => profileName !== name));
    // Logging out the active profile leaves none active. Promoting whichever
    // profile came first would quietly switch the next call to a different
    // identity (an admin key, say), so the caller picks one with `config use`.
    const wasActive = config.activeProfile === name;
    if (wasActive) delete config.activeProfile;
    writeConfig(config);
    // Cached certs are not filed by profile; dropping them all costs the next command one exchange.
    await clearCertCache(certCacheDir());
    const remaining = Object.keys(config.profiles);
    this.output({
      loggedOut: true,
      profile: name,
      activeProfile: config.activeProfile ?? null,
      ...(wasActive && remaining.length > 0
        ? { note: `No profile is active now. Run \`agledger config use <name>\` to choose one of: ${remaining.join(', ')}.` }
        : {}),
    });
  }
}
