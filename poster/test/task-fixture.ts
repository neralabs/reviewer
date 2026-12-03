// Release prep's task file, shared by the task workflow's tests.

/** Release prep's task file (rerail's .github/release-prep.md), as the design gives it. */
export const RELEASE_PREP = {
  skill: "release-prep",
  target: { branch: "changeset-release/main", baseAuthor: "neralabs-ci[bot]" },
  editablePaths: ["CHANGELOG.md", "packs/*/CHANGELOG.md", "README.md", "packs/*/README.md", "context7.json", "docs/**/*.md", "!docs/rule-syntax/lib/**", "skills/**/*.md", "plugins/*/skills/**/*.md", "**/package.json"],
  packageJsonKeys: {
    keywords: { type: "string-list", maxItems: 20, itemLength: [1, 50] },
    repository: { type: "repository", repo: "neralabs/rerail" },
  },
  writable: { files: ["baseline.md", "status.md"], folders: ["findings", "edits", "undo", "stale"], subagentFolders: ["findings", "edits"] },
  commands: {
    plan: "node scripts/release/prep/plan.mjs",
    export: "node scripts/release/prep/export.mjs",
    model: [
      { run: "scripts/release/prep/apply.mjs", args: ["file-in:edits,undo", "file-in:undo?"] },
      { run: "scripts/release/prep/notes-check.mjs", args: ["sha", "out"] },
      { run: "scripts/release/core-changelog-check.mjs", args: ["sha", "work"] },
    ],
  },
  env: { full: "RELEASE_PREP_FULL", entries: "RELEASE_PREP_ENTRIES", promote: "RELEASE_PREP_PROMOTE" },
  comment: { marker: "release-prep", state: ["through", "stable", "entries-checked", "pr"] },
  commit: { subject: "Release prep through {through:10}" },
};

export const taskMarkdown = (block: unknown) => `# Release prep\n\nProse.\n\n\`\`\`json reviewer-task\n${JSON.stringify(block, null, 2)}\n\`\`\`\n`;
