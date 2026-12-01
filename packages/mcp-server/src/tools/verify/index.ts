export {
  CheckArchitectureInputSchema,
  CheckArchitectureDataSchema,
  checkArchitecture,
} from "./check-architecture.js";
export {
  VerifyChangeInputSchema,
  VerifyChangeDataSchema,
  verificationErrorToToolError,
  VERIFICATION_TOOL_ERROR_CODES_USED,
} from "./verify-schemas.js";
export { verifyChangeTool } from "./verify-change.js";
export type { VerificationServiceDeps } from "../shared/service-deps.js";
