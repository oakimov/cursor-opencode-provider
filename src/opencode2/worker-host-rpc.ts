/**
 * Passive `cursor.worker.host` RPC. The OpenCode 2.x server exposes it; the
 * standalone worker calls it. Nothing here opens a Cursor connection.
 */

const errorResult = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    kind: { type: "string" },
    message: { type: "string" },
    output: {},
    content: {},
    metadata: {},
  },
  required: ["ok"],
} as const

export const cursorWorkerHostRpc = {
  id: "cursor.worker.host",
  methods: {
    ping: {
      input: { type: "object", properties: {} },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          workspaceDir: { type: "string" },
          tools: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "workspaceDir", "tools"],
      },
    },
    claimOpen: {
      input: { type: "object" },
      output: { type: "object" },
    },
    claimClose: {
      input: { type: "object" },
      output: { type: "object" },
    },
    execTool: {
      input: { type: "object" },
      output: errorResult,
    },
    control: {
      input: { type: "object" },
      output: { type: "object" },
    },
    shell: {
      input: { type: "object" },
      output: { type: "object" },
    },
    shellOpen: {
      input: { type: "object" },
      output: { type: "object" },
    },
    shellPoll: {
      input: { type: "object" },
      output: { type: "object" },
    },
    shellCancel: {
      input: { type: "object" },
      output: { type: "object" },
    },
    readFile: {
      input: { type: "object" },
      output: { type: "object" },
    },
  },
  events: {
    shellChunk: { schema: { type: "object" } },
    shellDone: { schema: { type: "object" } },
  },
} as const

export default cursorWorkerHostRpc
