/**
 * herdr plugin manifests for test/herdr-plugin.test.ts.
 *
 * PR_DECK is simlf/pr-deck's own manifest at 00984be, cut after its first pane.
 * The other three keep the shape of a published plugin each, not its text.
 */
export const PR_DECK = `# herdr plugin manifest for pr-deck.
# Install: herdr plugin install <owner>/<repo>  (or link a local clone)
# Field names follow herdr's bundled API schema (protocol 22). The \`prd\`
# binary must be on PATH; the build step below installs it with Go.
id = "pr-deck"
name = "pr-deck"
version = "0.1.0"
min_herdr_version = "0.9.3"
platforms = ["macos", "linux"]
description = "Open PRs grouped by topic, eng → prod merge order, review state and why each PR exists"

[[build]]
command = ["go", "install", "./cmd/prd"]

# Background loop: refresh, scheduled merges, reminders, sidebar tokens.
[[startup]]
command = ["prd", "daemon", "--detach"]

# An agent finishing a turn often just opened a PR: refresh soon.
[[events]]
on = "pane.agent_status_changed"
command = ["prd", "poke"]

[[panes]]
id = "board"
title = "pr-deck"
description = "Board: PRs by topic with pairs, review state and next action"
placement = "popup"
width = "90%"
height = "85%"
command = ["prd", "open", "--layout", "board"]
`;

const METADATA = `id = "example.plugin"
name = "Example"
version = "0.1.0"
min_herdr_version = "0.7.0"
platforms = ["linux", "macos"]
`;

/** Everything it declares waits for the user to invoke it. */
export const ACTIONS_ONLY = `${METADATA}
[[actions]]
id = "setup"
title = "Set up dev layout"
command = ["lua", "setup.lua"]
`;

export const COMPILES_ON_INSTALL = `${METADATA}
[[build]]
command = ["cargo", "build", "--release"]

[[actions]]
id = "check"
title = "Run release check"
command = ["./target/release/release-check"]
`;

export const LISTENS_TO_AGENTS = `${METADATA}
[[actions]]
id = "toggle"
title = "Toggle notifications"
command = ["node", "toggle.mjs"]

[[events]]
on = "pane.agent_status_changed"
command = ["node", "notify.mjs"]
`;

export const withMetadata = (body: string) => `${METADATA}\n${body}\n`;
