import {
  buildErrorBody,
  buildNonStreamingResponse,
  buildSseChunk,
  buildSseDone,
  makeCompletionId,
} from "../normalization/response.js";
import type { GatewayError } from "../types.js";

export {
  buildErrorBody,
  buildNonStreamingResponse,
  buildSseChunk,
  buildSseDone,
  makeCompletionId,
};

export function errorStatus(err: GatewayError): number {
  return err.status;
}
