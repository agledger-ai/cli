import { Args, allFlags } from '../cli/index.js';
import { loadCommand } from '../cli/main.js';
import { BaseCommand, ErrorCode, ExitCode } from '../base.js';

/** Per-command JSON schema for agent consumption (~200 tokens per command). */
export default class HelpJson extends BaseCommand {
  static override description = 'Get JSON schema for a specific command (agent discovery)';
  static override args = {
    command: Args.string({ description: 'CLI command name (e.g., "api", "discover", "login")', required: true }),
  };
  static override flags = { ...BaseCommand.offlineFlags };

  async run(): Promise<void> {
    const { args } = await this.parse(HelpJson);
    const cmd = await loadCommand(args.command);
    if (!cmd) {
      this.failWith(ErrorCode.COMMAND_NOT_FOUND, `Command "${args.command}" not found`, ExitCode.USAGE_ERROR, 'Run "agledger list-commands" to see available commands');
    }
    this.output({
      name: args.command,
      description: cmd.description ?? '',
      args: Object.fromEntries(
        Object.entries(cmd.args ?? {}).map(([k, v]) => [
          k,
          { description: v.description, required: v.required, ...(v.multiple ? { multiple: true } : {}) },
        ]),
      ),
      flags: Object.fromEntries(
        Object.entries(allFlags(cmd))
          // The flags --help lists: a retired flag kept only to name its
          // replacement is hidden there and here, and --json is implied.
          .filter(([k, v]) => !v.hidden && k !== 'json')
          .map(([k, v]) => [
            k,
            {
              description: v.description,
              required: v.type === 'option' ? (v.required ?? false) : false,
              type: v.type,
              // Surface the short alias (e.g. -F for --field) so a doc that
              // shows the short form can be verified against this schema.
              ...(v.char ? { char: v.char } : {}),
            },
          ]),
      ),
      // What each exit code means on a command that gives codes a meaning of its own.
      ...(cmd.exitCodes ? { exitCodes: Object.fromEntries(cmd.exitCodes.map(([code, meaning]) => [String(code), meaning])) } : {}),
    });
  }
}
