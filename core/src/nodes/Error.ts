import { createHttpError } from "../errors.js";
import { Node } from "./Node.js";
import type { JexsNodeSchema, Methods, Options } from "../schema.js";

const schema = {
    error: {
      type: "number",
      default: 500,
      markdownDescription: "Throws an HTTP error with the given status (100-599), aborting the current step sequence. A status that resolves to nothing is 500; one that is not an HTTP status is an error of its own.\nCaught by any ancestor step with a `\"$catch\"` array, or converted to an HTTP error response by the server.",
      outputDescription: "Never resolves to a value; it always throws. Control jumps to the nearest enclosing `$catch` (which receives `error`: `{ status, message }`), or the server turns it into an HTTP error response with that status.",
      examples: [
        "{ \"$error\": 403, \"message\": \"Permission denied\" }",
      ],
      siblings: {
        message: {
          type: "string",
          description: "Human-readable error message.",
        },
      },
    },
} as const satisfies JexsNodeSchema;

export class ErrorNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  // A status that resolves to nothing is a server error (the default); any other
  // has to be one, so a mistyped status is reported rather than sent as a 500.
  error(status: number, { message }: Options<typeof schema.error>): never {
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new Error(`$error status must be an HTTP status (100-599), got ${JSON.stringify(status)}`);
    }
    throw createHttpError(status, message ?? "");
  }
}
