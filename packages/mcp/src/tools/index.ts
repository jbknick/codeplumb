import type { Tool } from "../tool.js";
import { browseTool } from "./browse.js";
import { changesTool } from "./changes.js";
import { claimTool } from "./claim.js";
import { conventionsTool } from "./conventions.js";
import { describeWorkflowTool } from "./describeWorkflow.js";
import { findSimilarTool } from "./findSimilar.js";
import { healthTool } from "./health.js";
import { ignoreStatusTool } from "./ignoreStatus.js";
import { ignoreSubmitTool } from "./ignoreSubmit.js";
import { impactTool } from "./impact.js";
import { nodeTool } from "./node.js";
import { openViewTool } from "./openView.js";
import { originTool } from "./origin.js";
import { originUploadTool } from "./origin-upload.js";
import { originExplainTool } from "./originExplain.js";
import { getOverviewTool, saveOverviewTool } from "./overview.js";
import { proposeChangeTool } from "./proposeChange.js";
import { recipeClaimTool } from "./recipeClaim.js";
import { recipeReviewTool } from "./recipeReview.js";
import { recipeStatusTool } from "./recipeStatus.js";
import { recipeSubmitTool } from "./recipeSubmit.js";
import { recipeWorkflowTool } from "./recipeWorkflow.js";
import { reviewClaimTool } from "./reviewClaim.js";
import { reviewDisputeTool } from "./reviewDispute.js";
import { reviewSubmitTool } from "./reviewSubmit.js";
import { rulesAuditStatusTool } from "./rulesAuditStatus.js";
import { rulesAuditSubmitTool } from "./rulesAuditSubmit.js";
import { rulesForTool } from "./rulesFor.js";
import { rulesLintTool } from "./rulesLint.js";
import { searchTool } from "./search.js";
import { statsTool } from "./stats.js";
import { submitTool } from "./submit.js";
import { testsTool } from "./tests.js";
import { traceTool } from "./trace.js";

/**
 * Every tool the server offers. A later issue adds one file in this directory that exports a `defineTool(...)`
 * result and one line here; nothing else changes (the server wraps each tool in the lazy refresh and the envelope).
 */
export const TOOLS: Tool[] = [
  claimTool,
  submitTool,
  describeWorkflowTool,
  findSimilarTool,
  searchTool,
  browseTool,
  nodeTool,
  openViewTool,
  impactTool,
  traceTool,
  changesTool,
  getOverviewTool,
  saveOverviewTool,
  recipeStatusTool,
  recipeClaimTool,
  recipeSubmitTool,
  recipeReviewTool,
  recipeWorkflowTool,
  conventionsTool,
  originTool,
  originExplainTool,
  originUploadTool,
  rulesForTool,
  ignoreStatusTool,
  ignoreSubmitTool,
  rulesAuditStatusTool,
  rulesAuditSubmitTool,
  reviewClaimTool,
  reviewSubmitTool,
  reviewDisputeTool,
  proposeChangeTool,
  statsTool,
  healthTool,
  rulesLintTool,
  testsTool,
];
