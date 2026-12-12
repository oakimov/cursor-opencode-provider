# TODO

- [ ] Remove the OpenCode 2.x cancel-on-timeout wrapper once the host can do its
  job. The host moves a command that reaches its `timeout` to the background
  instead of stopping it, and the plugin's `ctx.shell` has only the
  `create.before` hook in
  [2.5.1](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/plugin/src/promise/plugin.ts).
  When a release adds a stop call or a kill-on-timeout option, use it in
  `prepareCursorShellArgs` (`src/shell-timeout.ts`). Done when the process is
  gone at Cursor's deadline on a live host, Cursor gets `timeout`, and the
  wrapper and its tests are removed. OpenCode 1.x kills the command itself.
