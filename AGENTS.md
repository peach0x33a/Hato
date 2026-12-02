# Project Agent Guidelines

## Commit Co-authors
- Every agent that contributes to a commit must be credited in the final commit message with a separate Git trailer. Keep the human Git author and all existing contributor trailers. Carry the trailers into squash commits as well.
- For Codex (GitHub `@codex`), use `Co-authored-by: Codex <267193182+codex@users.noreply.github.com>`.
- For Gemini (GitHub `@gemini-cli`), use `Co-authored-by: Gemini <218195315+gemini-cli@users.noreply.github.com>`.
- Other agents should use their own verified identity. Include each contributing identity once, separated from the message body by a blank line.

## Private / Environment Rules
- If `agents.private.md` exists in the workspace root, read and follow it as well for environment-specific and private deployment rules.

## Migration & Version Compatibility Rule
- **Do NOT bake legacy data/schema/config migration logic into the main application runtime.** Keep `src/` clean and focused on the current version's schema and config structure.
- Any cross-version upgrade or migration (e.g., SQLite `ALTER TABLE` / backfills, config or prompt directory migrations) must be implemented as an external **sidecar** script or upgrade hook rather than inside the runtime startup path.

## Release & Changelog Rule
- **Every formal release (`vX.Y.Z`) MUST include a curated changelog in its GitHub Release notes.** Summarize user-facing features, improvements, and bug fixes since the previous release tag in clear structured sections (do not leave only empty or raw commit dumps).
- When cutting a release, create or update the GitHub Release via `gh release create` / `gh release edit` with the written changelog so `.github/workflows/release.yml` attaches the build artifacts to the curated release notes.
