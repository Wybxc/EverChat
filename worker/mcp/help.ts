import { toJsonSchema } from '@valibot/to-json-schema';
import {
  attachmentsPrepareSchema,
  attachmentsPutSchema,
  attachmentsGetSchema,
  attachmentsDeleteSchema,
} from './attachment-contracts';
import {
  cancelSchema,
  chatSchema,
  getSchema,
  helpInputSchema,
  modelsListSchema,
  MCP_TOOL_NAMES,
  contextGetSchema,
  usageGetSchema,
  conversationListSchema,
  conversationReadSchema,
  type HelpResult,
  type McpToolName,
} from './contracts';

export const MCP_DOCS_URL = 'https://github.com/Wybxc/EverChat/blob/main/docs/features/mcp.md';
export const MCP_INSTRUCTIONS = `EverChat delegates tasks to configured AI models and saves the results as ordinary conversations.

EverChat does not automatically receive your conversation history or local files. Include relevant material in the prompt, pass small UTF-8 text files directly in chat documents, or use attachments for larger/binary files.

Use the default model directly when appropriate. List models only when model selection is necessary.

Submit with waitMs=0 to continue other work while the model generates. Use everchat_run_get to wait for and read the result. Increase maxOutputChars when a long answer would otherwise need extra pages.

Every new generation requires a fresh requestId. Retry uncertain submissions with the original requestId and original generation arguments.

Use continuation for an exact follow-up position, or conversationRef to recover a saved discussion. If a conversation has multiple branches, pass branch="latest_completed" or choose an exact continuation.

Default run results omit detailed receipts and usage evidence; use everchat_run_context_get and everchat_run_usage_get when verification is necessary.

References identify resources but do not grant access.`;

export const mcpToolInputs = {
  everchat_help: helpInputSchema,
  everchat_models_list: modelsListSchema,
  everchat_chat: chatSchema,
  everchat_run_get: getSchema,
  everchat_run_cancel: cancelSchema,
  everchat_run_context_get: contextGetSchema,
  everchat_run_usage_get: usageGetSchema,
  everchat_conversations_list: conversationListSchema,
  everchat_conversation_read: conversationReadSchema,
  everchat_conversation_export: conversationReadSchema,
  everchat_attachments_prepare: attachmentsPrepareSchema,
  everchat_attachments_put: attachmentsPutSchema,
  everchat_attachments_get: attachmentsGetSchema,
  everchat_attachments_delete: attachmentsDeleteSchema,
} as const;

export const mcpToolDescriptions = {
  everchat_help:
    'Get concise EverChat MCP usage guidance, notes and examples. Pass tools to query one or more tools in one call; full input schemas are returned only when includeSchemas is true. Does not call a model or create a conversation.',
  everchat_models_list:
    'List enabled models and prompt presets. Use the exact stable model ref when calling everchat_chat; use the default model directly when no specific model is needed. Optional query filters by ref, id, name or providerName; includeDetails returns attachment limits. Same-name models from different providers remain separate candidates. Provider endpoints and credentials remain private.',
  everchat_chat:
    'Create a normal saved conversation, continue from continuation or conversationRef, or start a new independent/review discussion with an explicit source whitelist. EverChat does not inherit your host conversation history or local files; include relevant material in prompt, documents or attachments. For small UTF-8 text materials, pass documents:[{name,text,mediaType?,replaces?,versionNote?}] directly (always injected inline; total 1 MiB limit); larger/PDF/binary files use attachments. Supply a UUID requestId; transport retries MUST reuse the same requestId and original arguments (only waitMs and maxOutputChars may change). A new requestId intentionally generates again and may incur costs. Use waitMs=0 to submit asynchronously; pending generations continue in the background and results are read with everchat_run_get. maxOutputChars controls the returned text page budget (default 16384, max 65536). presetId and systemPrompt are mutually exclusive. Each document attachment accepts inputMode=auto (default), inline, or on_demand. Large auto files are available to model-side attachment_info/read/search tools; availability is not evidence of reading. Inspect run_context_get for submitted manifests and returned tool fragments.',
  everchat_run_get:
    'Get your own run and persisted partial output, optionally wait for completion or timeout (default 30 seconds, maximum 120 seconds). Use maxOutputChars (default 16384, max 65536) to read long answers in fewer pages. Follow output.nextCursor while hasMore is true; at a running tail, save resumeCursor and poll from that position. completion.truncated signals a provider length limit, independent of paging. Reasoning is opt-in and separately paginated. Default results omit detailed receipts, diagnostics and usage dimensions; use everchat_run_context_get and everchat_run_usage_get when needed. Disconnecting or ending a wait does not cancel generation.',
  everchat_run_cancel:
    'Explicitly cancel your own generation. Returns a compact cancellation status; read retained partial output with everchat_run_get. Cancellation is idempotent; completed answers are unchanged.',
  everchat_run_context_get:
    'Read durable server input receipts and provider response metadata for your own run, including selected sources, omissions, files, effective parameters and the adapted request fingerprint. Paginated manifest by default; text, metadata and exclusions are explicit views. Submission attempted does not prove provider receipt or model understanding. System prompt text requires explicit key permission; private provider continuation is never returned.',
  everchat_run_usage_get:
    'Read paginated model-step usage and cost estimates for your own answer. Returns null for unknown counters, evidence sources and immutable price-snapshot metadata. Unknown usage or price never means zero. Does not recalculate prices, call a model or expose workspace totals.',
  everchat_conversations_list:
    'List normal conversations explicitly authorized for this API key, ordered by recent update. Optional query filters titles; limit accepts 1-50 (default 16). Conversations created by this key are granted automatically, including later website additions. Other keys and unrelated website conversations are excluded.',
  everchat_conversation_read:
    'Read one authorized conversation: use view=branches to discover branch heads, then specify headId or branch="latest_completed" for ordered, structured message records. Message records include reusable sourceRef values. Large bodies and attachment metadata continue across pages; maxOutputChars tunes the page size. A changed snapshot requires restarting the read; this never calls a model.',
  everchat_conversation_export:
    'Export a fixed authorized branch (headId or branch="latest_completed") as paginated Markdown, preserving turns, model, time, attachment versions and summary boundaries. Use this instead of manually reconstructing discussion records. Default page budget is larger (65536; tunable with maxOutputChars). Concatenate text pages locally; reasoning and tools are opt-in. No original files or temporary download URLs are included.',
  everchat_attachments_prepare:
    'Prepare a batch of immutable private files in a new or explicitly continued normal conversation. Use this for large files or PDFs; small text documents can be supplied directly to everchat_chat.documents. Returns fixed-expiry R2 PUT URLs. Upload bytes with the exact signed headers, then call everchat_chat with uploadRef and selected attachmentRefs; no confirmation call is needed. Text includes HTML/XML/SVG and unknown extensions after UTF-8 validation; markup is source text, never executed. Never send your EverChat key to R2.',
  everchat_attachments_put:
    'Save small actual UTF-8 text or canonical base64 files using MCP only. Reuse uploadId and identical bytes for retries. PDF extraction must be produced by the client. Does not call a model.',
  everchat_attachments_get:
    'Inspect files owned by this key, read bounded extracted-text previews, or explicitly read remaining fixed-expiry upload URLs. Metadata reads never accept uploads or start parsing. File refs do not grant access without the key.',
  everchat_attachments_delete:
    "Delete this key's unused files. Files referenced by a message or active task are protected. Deletion is idempotent; URL slots remain subject to expiry and delayed cleanup.",
} satisfies Record<McpToolName, string>;

const guides = {
  everchat_attachments_prepare: {
    examples: [
      {
        description: 'Prepare a Typst source file without compiling or following includes.',
        arguments: {
          uploadId: '00000000-0000-4000-8000-000000000001',
          files: [
            {
              clientFileId: '00000000-0000-4000-8000-000000000002',
              name: '1021.typ',
              mediaType: 'text/plain',
              purpose: 'document',
              size: 123,
              sha256: '0'.repeat(64),
            },
          ],
        },
      },
    ],
    notes: [
      'Normal workflow is prepare -> PUT original and optional PDF text slots -> chat. HTTP success does not prove model input readiness. File preparation does not call a model.',
      'Use exact signed headers, disable redirects, never attach EverChat/Access credentials, and do not log URLs. URL expiry is fixed and retries do not extend it. Reusing uploadId with different metadata or content is rejected.',
      'PDF pdfText declares the size/hash of the complete metadata-line + UTF-8-text stream (application/vnd.everchat.pdf-text). Client extraction uses the supported PDF.js version and source hash; Workers do not run PDF.js.',
      'Large batches return 16 file records per page. Follow nextCursor with everchat_attachments_get, the same uploadRef, and view=uploads to obtain remaining URLs. No additional confirmation is needed.',
    ],
  },
  everchat_attachments_put: {
    examples: [
      {
        description: 'Save a small actual source file with a server-computed hash.',
        arguments: {
          uploadId: '00000000-0000-4000-8000-000000000001',
          files: [
            {
              clientFileId: '00000000-0000-4000-8000-000000000002',
              name: '1021.typ',
              mediaType: 'text/plain',
              purpose: 'document',
              text: '= Background\nActual source text',
            },
          ],
        },
      },
    ],
    notes: [
      'Supply actual text or canonical padded dataBase64, never local paths or URLs. The total MCP request limit is 2 MiB; use direct PUT for larger files. PDF needs matching extraction data. Returned refs are immutable, not filename aliases.',
    ],
  },
  everchat_attachments_get: {
    examples: [
      {
        description: 'Inspect a batch without accepting or parsing files.',
        arguments: { uploadRef: '<prepare.uploadRef>' },
      },
      {
        description: 'Read an extracted-text preview.',
        arguments: { attachmentRef: '<file.attachmentRef>', view: 'text' },
      },
    ],
    notes: [
      'Metadata and text views are read-only. view=uploads explicitly signs already registered fixed-expiry slots without extending their lease. Text pages use UTF-8-byte cursors. Download original bytes with Bearer authentication at /mcp/attachments/<attachmentRef>; never send keys in query strings.',
    ],
  },
  everchat_attachments_delete: {
    examples: [
      {
        description: 'Delete unused files.',
        arguments: { attachmentRefs: ['<file.attachmentRef>'] },
      },
    ],
    notes: [
      'Used files return ATTACHMENT_IN_USE. Deleting a key immediately stops new use; already accepted normal messages remain. R2 PUT URLs cannot be immediately revoked, and late unused objects are cleaned after expiry plus grace.',
    ],
  },
  everchat_conversations_list: {
    examples: [
      { description: 'Discover discussions this API key can read.', arguments: {} },
      {
        description: 'Find a discussion by title.',
        arguments: { query: 'proof review', limit: 10 },
      },
    ],
    notes: [
      'Conversations are ordered by recent update. query filters titles using a bounded SQL scan; limit accepts 1–50 (default 16). Follow nextCursor with the same query.',
      'A conversationRef is an address, not a capability. Every page checks authorization; revoking the API key stops subsequent access.',
    ],
  },
  everchat_conversation_read: {
    examples: [
      {
        description: 'Discover branch heads.',
        arguments: { conversationRef: '<conversation.ref>', view: 'branches' },
      },
      {
        description: 'Read an explicit branch.',
        arguments: {
          conversationRef: '<conversation.ref>',
          headId: '00000000-0000-4000-8000-000000000001',
        },
      },
      {
        description: 'Select the latest completed branch without discovering heads first.',
        arguments: {
          conversationRef: '<conversation.ref>',
          branch: 'latest_completed',
        },
      },
    ],
    notes: [
      'Specify headId or branch="latest_completed". Follow nextCursor with exactly the same resolved branch and options. Records include message headers (with sourceRef), text fragments, JSON attachment fragments, summary coverage and optional public tools. Group fragments by messageId/channel (or attachment index), preserving order.',
      'BRANCH_ACTIVE requires waiting or includeActive=true; partial pages are durable watermarks, not complete answers. SNAPSHOT_CHANGED means restart without a cursor. The initial implementation conservatively invalidates on any conversation revision.',
      'Attachment JSON uses code-point offsets; message body offsets use UTF-16. Treat cursors as opaque. Deleted messages are tombstones, with no old text. Sibling answers never enter this branch.',
    ],
  },
  everchat_conversation_export: {
    examples: [
      {
        description: 'Export a branch by turns.',
        arguments: {
          conversationRef: '<conversation.ref>',
          headId: '00000000-0000-4000-8000-000000000001',
          fromRound: 1,
          toRound: 3,
        },
      },
      {
        description: 'Export the latest completed branch with a larger single-page budget.',
        arguments: {
          conversationRef: '<conversation.ref>',
          branch: 'latest_completed',
          maxOutputChars: 65536,
        },
      },
    ],
    notes: [
      'Concatenate text from all pages verbatim. Read with the same head/branch and options; do not append pages after SNAPSHOT_CHANGED. Export is read-only and never summarizes with a model.',
      'Export uses a larger default page budget (65536 bytes, up to 65536) and larger text fragments to reduce pages. maxOutputChars tunes the budget.',
      'Only attachment metadata is exported. No API keys, presigned URLs, binary objects or provider private continuation are returned.',
    ],
  },
  everchat_run_usage_get: {
    examples: [
      {
        description: 'Read model-step token usage and cost estimates.',
        arguments: { runRef: '<result.runRef>' },
      },
      {
        description:
          'Sum model steps exactly by currency and list linked web-service costs separately.',
        arguments: { runRef: '<result.runRef>', view: 'costs' },
      },
    ],
    notes: [
      'Amounts are decimal currency strings with up to 12 decimal places, calculated from the recorded price snapshot. They are estimates, not supplier invoices; never add different currencies.',
      'view=costs sums across steps by kind and currency using integer arithmetic. amount is null unless its scope is fully priced; knownSubtotal preserves only known amounts. Chat is included in the answer total; web_search/read_webpage are related fees, separately listed. Title and summary exclusions are explicit. Follow cost pages with the same view; a changed ledger requires restarting.',
      'Scope is answer model steps. Automatic titles, summaries and web-service fees are excluded. Follow nextCursor to inspect every step; accounting may lag generation completion.',
      'Unknown token values are null. knownSubtotal is not a complete total when reportedSteps is less than expectedSteps. finalized means the task ended, independent of usage completeness.',
      'provider_reported preserves explicit zeros and native totals. derived identifies protocol normalization (Anthropic input components, Gemini prompt plus tool input or text plus thoughts, input minus cache, and output minus reasoning). A conflicting native total is preserved with inconsistent_usage.',
    ],
  },
  everchat_run_context_get: {
    examples: [
      {
        description: 'Read the first input step manifest.',
        arguments: { runRef: '<result.runRef>' },
      },
      {
        description: 'Read a message input item.',
        arguments: { runRef: '<result.runRef>', view: 'text', step: 0, item: 1 },
      },
      {
        description: 'Read omitted and summarized source IDs.',
        arguments: { runRef: '<result.runRef>', view: 'exclusions' },
      },
    ],
    notes: [
      'Follow nextCursor with the same runRef, view and item. Manifest pagination advances across model steps. Later steps inherit previousStepId and contain only new tool context.',
      'The receipt describes logical inputs and a fingerprint of the final serialized request; it never returns the HTTP body, credentials, images as base64 or private encrypted reasoning.',
      'System prompts are redacted by default. A website owner may grant readSystemPrompts to this key; only new requests retain effective prompt text, and disabling the permission immediately blocks reads. Old prompts are never reconstructed. New document inputs keep deduplicated private snapshots of the exact injected logical text; images expose verification metadata, not base64.',
      'Large item metadata is replaced by details=metadata_view. Read view=metadata with step/item to concatenate the exact JSON in bounded pages. textUnit identifies UTF-16 message text, Unicode-code-point metadata or UTF-8-byte document offsets; cursors remain opaque. Missing or deleted file snapshots return content_unavailable and are never rebuilt during a read.',
      'No receipt is invented for historical requests. pending means a selected request has not reached the submission boundary. Reads do not call a model or force checkpoints.',
    ],
  },
  everchat_help: {
    examples: [
      { description: 'Read the concise guide for all tools.', arguments: {} },
      {
        description: 'Read several tool guides in one call.',
        arguments: { tools: ['everchat_chat', 'everchat_run_get'] },
      },
      {
        description: 'Include full input schemas only when needed.',
        arguments: { tools: ['everchat_chat'], includeSchemas: true },
      },
    ],
    notes: [
      'Only implemented tools are documented. Tool schemas are the authoritative input contract. Full schemas are opt-in with includeSchemas=true.',
      `Authoritative documentation: ${MCP_DOCS_URL}`,
    ],
  },
  everchat_models_list: {
    examples: [
      { description: 'Discover callable models and presets.', arguments: {} },
      { description: 'Filter models by name or provider.', arguments: { query: 'gemini' } },
    ],
    notes: [
      'Use models[].ref as modelRef; a model name or provider model ID is not a substitute. Same-name models from different providers remain separate candidates.',
      'query filters by ref, id, name or providerName; includeDetails=true returns attachment limits and media types.',
      'Presets expose IDs and names, not system prompt contents. Provider credentials and endpoints are never returned.',
      'defaultModelRef is present only when an automation default model is configured and matches the result.',
    ],
  },
  everchat_chat: {
    examples: [
      {
        description: 'Append a continuation as a new answer version, preserving the source.',
        arguments: {
          requestId: '00000000-0000-4000-8000-000000000001',
          continuation: '<run.continuation>',
          continueAnswer: true,
        },
      },
      {
        description: 'Start a saved conversation. Replace the model ref and generate a fresh UUID.',
        arguments: {
          requestId: 'b60fbbac-edcf-43c6-9bf1-d1f1881ab2d5',
          modelRef: '<models[].ref>',
          prompt: 'List three implementation suggestions.',
          waitMs: 10000,
        },
      },
      {
        description: 'Continue from a returned answer position using a new request UUID.',
        arguments: {
          requestId: '58141c29-555e-410c-9d01-a33ca5dceae2',
          continuation: '<previous result.continuation>',
          prompt: 'Expand the second suggestion.',
          waitMs: 0,
        },
      },
      {
        description: 'Submit small source documents inline with the request.',
        arguments: {
          requestId: '00000000-0000-4000-8000-000000000004',
          prompt: 'Review the proof in the attached manuscript.',
          documents: [
            {
              name: '1021.typ',
              text: '= Background\nDraft source text',
              mediaType: 'text/plain',
            },
          ],
          waitMs: 0,
        },
      },
      {
        description: 'Recover a saved discussion from a new host turn.',
        arguments: {
          requestId: '00000000-0000-4000-8000-000000000005',
          conversationRef: '<previous result.conversationRef>',
          branch: 'latest_completed',
          prompt: 'Continue reviewing the latest fix.',
          waitMs: 0,
        },
      },
      {
        description:
          'Start an independent proposal from one verified user background, without prior answers.',
        arguments: {
          requestId: '00000000-0000-4000-8000-000000000003',
          modelRef: '<models[].ref>',
          prompt: 'Propose an independent solution.',
          discussion: {
            mode: 'independent',
            background: [{ sourceRef: '<record.sourceRef>' }],
          },
          waitMs: 0,
        },
      },
    ],
    notes: [
      'continuation normally selects the parent for a new user prompt. Set continueAnswer=true with no prompt or attachments to send 继续 and append new output in a sibling version. Output contains the composed answer; usage belongs to this execution. Later normal prompts use one composed assistant message. Inspect input receipts for the actual request.',
      'For transport failures or an unknown outcome, retry the same requestId and original input. Only waitMs and maxOutputChars may change. A new requestId intentionally starts another potentially paid generation.',
      'Without continuation or conversationRef, this creates a normal saved conversation. Continuation identifies an exact answer position; conversationRef recovers any authorized conversation and fixes the chosen continuation position on first acceptance. Use branch="latest_completed" when multiple branches are possible. Wait for a usable answer before continuing.',
      'documents are always injected inline and reuse normal attachments/versions/input receipts; use replaces=<old attachmentRef> on an explicit continuation or conversationRef to replace an active document version. For larger files use attachments_put or attachments_prepare.',
      'The first call needs modelRef unless an automation default is configured. A continuation inherits its prior model unless modelRef is supplied.',
      'presetId and systemPrompt are mutually exclusive. Each document attachment accepts inputMode=auto (default), inline, or on_demand. Large auto files are available to model-side attachment_info/read/search tools; availability is not evidence of reading. Inspect run_context_get for submitted manifests and returned tool fragments. webSearch enables both search and page reading when a web service is configured. Capability-dependent parameters may be rejected by the selected model.',
      'waitMs defaults to 10000 and accepts 0–20000; maxOutputChars defaults to 16384 (max 65536) and only changes the returned page size. Use waitMs=0 to submit asynchronously, then wait with everchat_run_get using runRef. accepted/running means generation continues in the background; avoid tight polling.',
      'If the result error is SUBMISSION_UNCONFIRMED, retry everchat_chat with the same requestId and original input to finish admission; polling alone may not submit the generation.',
      'Every chat result includes conversationRef for this saved conversation; continuation identifies an exact answer position. Use conversationRef (optionally with branch="latest_completed") to resume from a later host turn; exact continuation remains preferred when known.',
      'Only one generation may run in a conversation at a time. Temporary conversations and model JSON Schema output are not supported.',
      'Files: prepare -> R2 PUT -> chat, or attachments_put for small actual bytes. Pass uploadRef on the first request, attachments[{attachmentRef,mode}] to activate exact versions; a batch does not implicitly attach every file. PDF pageRanges are 1-based inclusive; text ranges are UTF-16 half-open.',
      'New replacements declare replaces=<old attachmentRef> when uploading to the same explicit continuation. mode=replace removes old material blocks only in this branch; include_both intentionally compares versions; reuse never silently switches an already active document version. Old answers may still discuss old material. Active files remain pinned across history trimming and summaries; oversized materials reject admission instead of being clipped.',
      'discussion starts a new normal conversation and is mutually exclusive with continuation, conversationRef, uploadRef, attachments and documents. background accepts completed user message sources only. review additionally requires explicit completed answer targets. No parent chain, reasoning or derived summary is inherited. files contains already parsed, key-owned text attachmentRefs; exact bytes and version metadata are saved once as visible background text. Large backgrounds must fit the single-message/context budget; no silent clipping or automatic file compilation.',
      'Use the server-issued sourceRef returned in chat terminal results (sources.prompt/sources.answer) or conversation_read message records. Optional UTF-16 half-open range selects a quote; validation runs server-side. Review targets may also carry claimId. Changed revision or invalid range fails before generation. Quotes are evidence, not system instructions; selection cannot prove semantic independence or correctness.',
    ],
  },
  everchat_run_get: {
    examples: [
      {
        description: 'Wait up to two minutes for an existing run and request a larger result page.',
        arguments: {
          runRef: '<result.runRef>',
          waitMs: 120000,
          maxOutputChars: 32768,
          includeReasoning: true,
        },
      },
      {
        description: 'Read the next body page without generating again.',
        arguments: {
          runRef: '<result.runRef>',
          outputCursor: '<result.output.nextCursor>',
          waitMs: 0,
        },
      },
      {
        description: 'Resume at a running tail after waiting for more saved content.',
        arguments: {
          runRef: '<result.runRef>',
          outputCursor: '<result.output.resumeCursor>',
          waitMs: 30000,
        },
      },
      {
        description: 'Read the next reasoning page using its independent cursor.',
        arguments: {
          runRef: '<result.runRef>',
          includeReasoning: true,
          reasoningCursor: '<result.reasoning.nextCursor>',
          waitMs: 0,
        },
      },
    ],
    notes: [
      'Querying a run never starts a new model request. Disconnecting or ending a wait does not cancel the generation.',
      'waitMs defaults to 30000 and accepts 0–120000; host tool timeouts may be shorter. maxOutputChars defaults to 16384 and accepts 1–65536 per requested channel.',
      'Append output.text and follow output.nextCursor as outputCursor while output.hasMore is true. Reasoning is opt-in and has its own hasMore/nextCursor and reasoningCursor.',
      'When hasMore is false and contentFinal is false, save resumeCursor and use it on a later poll to read only newly persisted text. Partial output may lag the live stream; polling never forces a checkpoint.',
      'A completed status does not mean the current page contains the whole answer. Read all remaining pages, including for interrupted, failed or cancelled runs with retained output.',
      'completion is null while running. completion.truncated=true means a provider length limit: finish reading the saved pages, then use a new requestId and explicit continuation if you want the model to continue. Re-reading the run never generates more. Unknown finish reasons and interrupted streams do not imply a length limit.',
      'Run statuses are accepted, running, completed, interrupted, failed and cancelled. Use a returned continuation only when it is available. Completed results may include sources.prompt and sources.answer sourceRefs for discussion citations.',
      'Default results contain a compact usage summary and progress phase. Detailed input receipts, provider response metadata and usage dimensions are available from everchat_run_context_get and everchat_run_usage_get.',
      'Errors include code, stage, retryable and optional hint. OUTCOME_UNKNOWN does not prove a model request was never sent; retry the original chat requestId and input rather than starting a new paid request.',
    ],
  },
  everchat_run_cancel: {
    examples: [{ description: 'Stop your own run.', arguments: { runRef: '<result.runRef>' } }],
    notes: [
      'Returns status, identity and a cancellation outcome instead of a full run result. Use everchat_run_get to read retained partial output.',
      'Cancelling is explicit and idempotent. It does not delete the conversation or saved partial output, and it does not change a completed answer.',
      'Deleting an API key is not a cancellation request; already accepted generations can continue. Cancellation does not undo provider charges already incurred.',
    ],
  },
} satisfies Record<McpToolName, Pick<HelpResult['tools'][number], 'examples' | 'notes'>>;

const helpSchemas = Object.fromEntries(
  MCP_TOOL_NAMES.map((name) => [
    name,
    {
      ...toJsonSchema(mcpToolInputs[name], {
        target: 'draft-2020-12',
        typeMode: 'input',
        errorMode: 'ignore',
      }),
    },
  ]),
) as Record<McpToolName, Record<string, unknown>>;

export function mcpHelp(
  input: { tools?: readonly McpToolName[]; includeSchemas?: boolean } = {},
): HelpResult {
  const selected = input.tools?.length ? [...new Set(input.tools)] : [...MCP_TOOL_NAMES];
  const detailed = Boolean(input.tools?.length) || Boolean(input.includeSchemas);
  return {
    workflow: [
      'Use the default model directly when appropriate; call everchat_models_list only when choosing a specific model.',
      'Call everchat_chat with a fresh UUID requestId, prompt and a modelRef or configured default. Pass small UTF-8 text files in documents when relevant, or use waitMs=0 to continue other work while the model generates.',
      'For accepted/running results, wait with everchat_run_get using runRef (default 30 seconds, up to 120 seconds) and read all body and requested reasoning pages.',
      'Continue with a new requestId using the returned continuation for an exact position, or conversationRef to recover a saved discussion from a later host turn.',
      'Use everchat_run_cancel only when you intend to stop generation; read retained output with everchat_run_get.',
    ],
    notes: [
      'All tools require an EverChat MCP Bearer API key. References locate objects but do not grant access. Each key can operate only on its own runs and continuation positions.',
      'Pass tools to read detailed examples and notes for specific tools. Full input schemas are returned only when includeSchemas=true.',
      'Tool examples show arguments, not complete JSON-RPC requests. Replace reference placeholders with returned values and generate fresh UUIDs for new chat requests; do not reuse the illustrative UUIDs.',
      'Results are returned as structuredContent with a text JSON representation. Tool errors set isError and include an error object with optional hint; run failures may instead appear in status and error.',
      'Help is read-only: it does not access provider settings, call a model or create a conversation.',
    ],
    docsUrl: MCP_DOCS_URL,
    tools: selected.map((name) => ({
      name,
      description: mcpToolDescriptions[name],
      ...(input.includeSchemas ? { inputSchema: helpSchemas[name] } : {}),
      ...(detailed ? guides[name] : { examples: [], notes: [] }),
    })),
  };
}
