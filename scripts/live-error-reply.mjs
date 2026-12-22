// Loaded by the temporary OpenCode wrapper for live-error.py only.
import { readFileSync } from "node:fs"

export function failReply(manager, decodeMessage, planFile) {
  const beginPump = manager.beginPump
  manager.beginPump = function (session, ...args) {
    const result = beginPump.call(this, session, ...args)
    const plan = JSON.parse(readFileSync(planFile, "utf8"))
    if (!plan.replyFailure || plan.session !== session.openCodeSessionId) return result

    // Fail only the reply to the stand-in's missing-file read. The opening
    // upload, unrelated control messages and the host's error handling run as usual.
    const { stream } = session
    const write = stream.write.bind(stream)
    stream.write = (frame) => {
      const exec = decodeMessage("AgentClientMessage", frame).exec_client_message
      if (exec?.id !== 1 || !exec.read_result?.file_not_found) return write(frame)
      if (plan.replyFailure === "write") throw new Error("reply write failed")
      stream.waitForDrain = async () => { throw new Error("reply drain failed") }
      return false
    }
    return result
  }
}
