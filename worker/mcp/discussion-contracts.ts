import * as v from 'valibot';
const ref = v.pipe(v.string(), v.minLength(1), v.maxLength(2048));
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const rangeSchema = v.pipe(
  v.strictObject({ start: count, end: count }),
  v.check((range) => range.end > range.start, 'range.end must be greater than range.start.'),
);
export const discussionCitationSchema = v.strictObject({
  sourceRef: ref,
  range: v.optional(rangeSchema),
});
export type DiscussionCitation = v.InferOutput<typeof discussionCitationSchema>;
export const discussionSchema = v.pipe(
  v.strictObject({
    mode: v.picklist(['independent', 'review']),
    background: v.optional(v.array(discussionCitationSchema), []),
    files: v.optional(v.array(ref), []),
    targets: v.optional(
      v.array(
        v.strictObject({
          sourceRef: ref,
          range: v.optional(rangeSchema),
          claimId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
        }),
      ),
    ),
  }),
  v.check((s) => (s.mode === 'review' ? Boolean(s.targets?.length) : !s.targets?.length)),
);
export type Discussion = v.InferOutput<typeof discussionSchema>;
