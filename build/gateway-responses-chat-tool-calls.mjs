import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/** Applies the tool-call fix to the bundled ai-gateway relay that omits it. */
export function gatewayResponsesChatToolCallsPlugin(packageRoot, helperPath) {
  const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const entry = path.resolve(packageRoot, manifest.main || "dist/index.js");
  return {
    name: "ccr-gateway-responses-chat-tool-calls",
    setup(build) {
      build.onLoad({ filter: /\.js$/ }, ({ path: file }) => {
        if (file !== entry || manifest.version !== "1.0.21") return;
        const contents = readFileSync(file, "utf8");
        const source = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        // The npm bundle is minified. Identify the relay by its event handlers and state fields.
        const relays = source.statements.filter(statement => {
          if (!ts.isFunctionDeclaration(statement) || statement.parameters.length !== 2 || !statement.body) return false;
          const body = statement.body.getText(source);
          return body.includes("response.output_text.done") && body.includes("response.completed") &&
            body.includes("emittedTextDelta") && body.includes("finishReason");
        });
        if (relays.length !== 1 || !relays[0].parameters.every(parameter => ts.isIdentifier(parameter.name))) {
          throw new Error("Could not locate the ai-gateway 1.0.21 Responses-to-Chat stream relay");
        }
        const relay = relays[0];
        const body = relay.body.getText(source);
        if (body.includes("response.output_item.done") || body.includes("response.function_call_arguments")) return;
        const [state, payload] = relay.parameters.map(parameter => parameter.name.getText(source));
        const start = relay.body.getStart(source);
        const patched = contents.slice(0, start) +
          `{ return require(${JSON.stringify(helperPath)}).forwardResponsesChatToolCalls(${state}, ${payload}, (${payload}) => ${body}); }` +
          contents.slice(relay.body.end);
        return { contents: patched, loader: "js", resolveDir: path.dirname(file) };
      });
    }
  };
}
