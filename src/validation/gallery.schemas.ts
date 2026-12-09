import { z } from "zod";

import { isSafeExternalHttpsUrl } from "../models/core/shared.js";
import { objectIdSchema } from "./common.schemas.js";

const imageUrl = z.string().trim().url().max(2048)
  .refine(isSafeExternalHttpsUrl, "Use a public HTTPS image URL");
const optionalText = (max: number) => z.string().trim().min(1).max(max).nullish();
const tags = z.array(z.string().trim().toLowerCase().min(1).max(40)).max(20);

export const galleryImageInputSchema = z.strictObject({
  imageUrl,
  title: optionalText(160),
  altText: optionalText(300),
  description: optionalText(2000),
  tags: tags.optional(),
  sortOrder: z.number().int().min(0).optional(),
  isPublished: z.boolean().optional(),
});

export const galleryBulkCreateSchema = z.strictObject({
  images: z.array(galleryImageInputSchema).min(1).max(100),
}).superRefine((value, context) => {
  const seen = new Set<string>();
  value.images.forEach((image, index) => {
    if (seen.has(image.imageUrl)) {
      context.addIssue({ code: "custom", path: ["images", index, "imageUrl"], message: "Duplicate image URL in this batch" });
    }
    seen.add(image.imageUrl);
  });
});

export const galleryImageUpdateSchema = galleryImageInputSchema.partial().refine(
  (value) => Object.keys(value).length > 0,
  "At least one field is required",
);

export const galleryImageIdParamsSchema = z.strictObject({ imageId: objectIdSchema });

export const publicGalleryListSchema = z.strictObject({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  tag: z.string().trim().toLowerCase().min(1).max(40).optional(),
  search: z.string().trim().min(1).max(160).optional(),
});

export const adminGalleryListSchema = publicGalleryListSchema.extend({
  isPublished: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
});

export type GalleryImageInput = z.infer<typeof galleryImageInputSchema>;
export type GalleryImageUpdate = z.infer<typeof galleryImageUpdateSchema>;
export type GalleryListQuery = z.infer<typeof adminGalleryListSchema>;
