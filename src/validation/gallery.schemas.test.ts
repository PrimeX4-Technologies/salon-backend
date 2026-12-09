import { describe, expect, it } from "vitest";

import {
  galleryBulkCreateSchema,
  galleryImageInputSchema,
  galleryImageUpdateSchema,
  publicGalleryListSchema,
} from "./gallery.schemas.js";

describe("gallery request validation", () => {
  it("requires a public HTTPS URL and permits URL-only creation", () => {
    expect(galleryImageInputSchema.parse({ imageUrl: "https://cdn.example.com/salon.jpg" }))
      .toMatchObject({ imageUrl: "https://cdn.example.com/salon.jpg" });
    expect(galleryImageInputSchema.safeParse({ imageUrl: "http://localhost/image.jpg" }).success).toBe(false);
    expect(galleryImageInputSchema.safeParse({ imageUrl: "javascript:alert(1)" }).success).toBe(false);
    expect(galleryImageInputSchema.safeParse({}).success).toBe(false);
  });

  it("rejects duplicate URLs within a bulk request and limits batch size", () => {
    const image = { imageUrl: "https://cdn.example.com/a.jpg" };
    expect(galleryBulkCreateSchema.safeParse({ images: [image, image] }).success).toBe(false);
    expect(galleryBulkCreateSchema.safeParse({ images: [] }).success).toBe(false);
    expect(galleryBulkCreateSchema.safeParse({ images: Array.from({ length: 101 }, (_, index) => ({ imageUrl: `https://cdn.example.com/${index}.jpg` })) }).success).toBe(false);
  });

  it("rejects empty updates and unexpected public filters", () => {
    expect(galleryImageUpdateSchema.safeParse({}).success).toBe(false);
    expect(publicGalleryListSchema.safeParse({ isPublished: "false" }).success).toBe(false);
  });
});
