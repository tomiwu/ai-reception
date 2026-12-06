// Shared Gemini JSON schema for zone counting. Used by the live labeler and replay.
export const responseSchemaForApi = {
  type: "object",
  properties: {
    zones: {
      type: "array",
      items: {
        type: "object",
        properties: {
          zone: { type: "string", enum: ["guest", "staff"] },
          persons: { type: "integer" },
          confidence: { type: "number" },
        },
        required: ["zone", "persons", "confidence"],
      },
    },
  },
  required: ["zones"],
} as const;
