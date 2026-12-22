export { createApproval, evaluateApproval, applyEvaluation,
         applyCheckFailed, applyUnreachable, redecide,
         changedPaths, unattestedChanges, verifyAuditChain,
         auditChainFailureIndex, canonicalJson, auditCsv }
  from './engine.js';
export { evaluatePredicate, premisePaths, compare } from './predicates.js';
export { proposePremises, classifyPremise, statementFor } from './propose.js';
export { normalizeText, anchorHash, extractNumber, extractValue,
         currencyCode, parseNumberToken,
         parseSpelledNumber, canonicalizeNumbers, evidencePattern,
         NUMBER_CAPTURE } from './normalize.js';
export { sha256Hex } from './sha256.js';
