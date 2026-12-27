// Test worker fixture for the host-owned setup-token login pseudo-terminal route
// gate. The fixture drives the manager route state machine through
// the four typed methods (open, input, stop, close) and the output and exit
// notifications.
//
// The manager allowlists `command` to the fixed `CLAUDE_SETUP_TOKEN_COMMAND`. The
// test encodes a JSON directive in the forwarded `providerLeaseId`, so one fixture
// serves every route-gate case:
//   - `mode`: "normal" | "malformed-open" | "no-open-reply" | "duplicate-open-reply"
//   - `workerSessionId`: the worker session id the open reply returns (default "ws-1")
//   - `outputs`: an array of `{ chunk, sid? }`. The fixture emits each as an output
//     notification after the open reply. `sid` defaults to the real worker session
//     id; a test sets a wrong `sid` to prove the host drops a mismatched
//     notification.
//   - `exitCode`: when set, the fixture emits an exit notification after the outputs.
//   - `exitRepeats`: how many exit notifications to emit when `exitCode` is set
//     (default 1), so a test can prove the host bounds repeated pre-open exit frames.
//   - `outputExtraParams`: an optional object merged into every output
//     notification's params, so a test proves extra params fields are ignored.
//   - `batchWithOpenReply`: when true, the fixture writes the open reply and the
//     scripted output and exit in one stdout write. The host then reads the open
//     reply and the notifications in one batch, so a test proves the host holds
//     and replays a frame that arrives before the route binds.
//   - `closeMode`: "ack" | "bad-ack" | "no-ack" (default "ack"). It controls the
//     close reply, so a test proves the host retires the worker on an unconfirmed
//     close.
const readline = require("node:readline");

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

// The registered terminals, keyed by the host route id. Each entry records the
// bound worker session id and the close directive.
const routes = new Map();

function parseDirective(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// Serialize the scripted output and exit frames as newline-delimited lines. The
// batch mode writes these together with the open reply in one stdout write.
function scriptedFrameLines(directive, workerSessionId) {
  const outputs = Array.isArray(directive.outputs) ? directive.outputs : [];
  const extraParams =
    directive.outputExtraParams && typeof directive.outputExtraParams === "object"
      ? directive.outputExtraParams
      : {};
  let lines = "";
  for (const entry of outputs) {
    lines += `${JSON.stringify({
      jsonrpc: "2.0",
      method: "setupTokenPty.output",
      params: {
        workerSessionId: entry.sid ?? workerSessionId,
        chunk: entry.chunk,
        ...extraParams,
      },
    })}\n`;
  }
  if (typeof directive.exitCode === "number") {
    const repeats =
      typeof directive.exitRepeats === "number" && directive.exitRepeats > 1
        ? directive.exitRepeats
        : 1;
    for (let i = 0; i < repeats; i += 1) {
      lines += `${JSON.stringify({
        jsonrpc: "2.0",
        method: "setupTokenPty.exit",
        params: { workerSessionId, exitCode: directive.exitCode },
      })}\n`;
    }
  }
  return lines;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  const method = message && typeof message.method === "string" ? message.method : null;
  const params = message.params ?? {};

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        ok: true,
        supportedMethods: [
          "setupTokenPtyOpen",
          "setupTokenPtyInput",
          "setupTokenPtyStop",
          "setupTokenPtyClose",
        ],
      },
    });
    return;
  }

  if (method === "setupTokenPtyOpen") {
    const directive = parseDirective(params.providerLeaseId);
    const mode = directive.mode ?? "normal";
    const workerSessionId = directive.workerSessionId ?? "ws-1";
    const closeMode = directive.closeMode ?? "ack";
    routes.set(params.hostRouteId, { workerSessionId, closeMode });

    if (mode === "no-open-reply") {
      // Never reply, so the host open call times out.
      return;
    }
    if (mode === "malformed-open") {
      // Reply with no worker session id, so the host terminalizes the route.
      // In batch mode the scripted frames ride in the same write, so they arrive
      // before the host terminalizes the route.
      const malformedReplyLine = `${JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {},
      })}\n`;
      if (directive.batchWithOpenReply === true) {
        process.stdout.write(malformedReplyLine + scriptedFrameLines(directive, workerSessionId));
        return;
      }
      process.stdout.write(malformedReplyLine);
      return;
    }

    const openReplyLine = `${JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: { workerSessionId },
    })}\n`;

    if (directive.batchWithOpenReply === true) {
      // Write the open reply and the scripted output and exit in one stdout
      // write. The host reads them in one batch, so a notification arrives
      // before the route binds. The host must hold and replay it after the bind.
      process.stdout.write(openReplyLine + scriptedFrameLines(directive, workerSessionId));
      return;
    }

    const reply = () => process.stdout.write(openReplyLine);
    reply();
    if (mode === "duplicate-open-reply") {
      // Send a second open reply for the same request id. The host drops it.
      reply();
    }

    // Emit the scripted output and the exit after the open reply, so the host
    // binds the route first. Each frame is a separate write, like the original
    // fixture, so a test that does not opt into batching keeps its timing.
    setImmediate(() => {
      const outputs = Array.isArray(directive.outputs) ? directive.outputs : [];
      const extraParams =
        directive.outputExtraParams && typeof directive.outputExtraParams === "object"
          ? directive.outputExtraParams
          : {};
      for (const entry of outputs) {
        send({
          jsonrpc: "2.0",
          method: "setupTokenPty.output",
          params: {
            workerSessionId: entry.sid ?? workerSessionId,
            chunk: entry.chunk,
            ...extraParams,
          },
        });
      }
      if (typeof directive.exitCode === "number") {
        const repeats =
          typeof directive.exitRepeats === "number" && directive.exitRepeats > 1
            ? directive.exitRepeats
            : 1;
        for (let i = 0; i < repeats; i += 1) {
          send({
            jsonrpc: "2.0",
            method: "setupTokenPty.exit",
            params: { workerSessionId, exitCode: directive.exitCode },
          });
        }
      }
    });
    return;
  }

  if (method === "setupTokenPtyInput") {
    // Echo the input back as one output notification for the bound session, so a
    // test proves the input reaches the worker and the output routes back.
    for (const entry of routes.values()) {
      if (entry.workerSessionId === params.workerSessionId) {
        send({
          jsonrpc: "2.0",
          method: "setupTokenPty.output",
          params: { workerSessionId: entry.workerSessionId, chunk: `echo:${params.data}` },
        });
      }
    }
    send({ jsonrpc: "2.0", id: message.id, result: null });
    return;
  }

  if (method === "setupTokenPtyStop") {
    send({ jsonrpc: "2.0", id: message.id, result: null });
    return;
  }

  if (method === "setupTokenPtyClose") {
    const entry = routes.get(params.hostRouteId);
    routes.delete(params.hostRouteId);
    const closeMode = entry ? entry.closeMode : "ack";
    if (closeMode === "no-ack") {
      // Never reply, so the host close call times out and the host retires us.
      return;
    }
    if (closeMode === "bad-ack") {
      send({ jsonrpc: "2.0", id: message.id, result: { hostRouteId: "mismatched-route" } });
      return;
    }
    send({ jsonrpc: "2.0", id: message.id, result: { hostRouteId: params.hostRouteId } });
    return;
  }

  if (method === "shutdown") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    setImmediate(() => process.exit(0));
    return;
  }

  send({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: `Unhandled method: ${method}` },
  });
});
