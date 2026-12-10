import { Types } from "mongoose";
import { describe, expect, it } from "vitest";

import {
  packageCreateSchema,
  packageUpdateSchema,
} from "../../api/validators/catalog.validators.js";
import ServicePackage from "./ServicePackage.js";

const packageInput = {
  categoryId: new Types.ObjectId().toString(),
  code: "BRIDAL-IMAGES",
  name: "Bridal package",
  slug: "bridal-images",
  serviceComponents: [{ serviceId: new Types.ObjectId().toString(), quantity: 1 }],
  price: { mode: "quote_required" as const, currency: "LKR" },
};

const images = [
  "https://cdn.example.com/packages/cover.jpg",
  "https://cdn.example.com/packages/look-1.jpg",
  "https://cdn.example.com/packages/look-2.jpg",
  "https://cdn.example.com/packages/look-3.jpg",
  "https://cdn.example.com/packages/look-4.jpg",
];

describe("service package images", () => {
  it("accepts up to five ordered public HTTPS URLs on create and update", () => {
    expect(packageCreateSchema.safeParse({ body: { ...packageInput, imageUrls: images } }).success)
      .toBe(true);
    expect(packageUpdateSchema.safeParse({
      params: { packageId: new Types.ObjectId().toString() },
      body: { imageUrls: [] },
    }).success).toBe(true);
  });

  it("rejects too many URLs and unsafe URLs before persistence", () => {
    expect(packageCreateSchema.safeParse({
      body: { ...packageInput, imageUrls: [...images, "https://cdn.example.com/six.jpg"] },
    }).success).toBe(false);
    expect(packageCreateSchema.safeParse({
      body: { ...packageInput, imageUrls: ["http://cdn.example.com/insecure.jpg"] },
    }).success).toBe(false);
    expect(packageCreateSchema.safeParse({
      body: { ...packageInput, imageUrls: ["https://localhost/private.jpg"] },
    }).success).toBe(false);
  });

  it("stores ordered, deduplicated URLs and validates the model boundary", async () => {
    const servicePackage = new ServicePackage({
      ...packageInput,
      imageUrls: [images[0], images[1], images[0]],
    });
    await expect(servicePackage.validate()).resolves.toBeUndefined();
    expect(servicePackage.imageUrls).toEqual(images.slice(0, 2));

    servicePackage.imageUrls = [...images, "https://cdn.example.com/six.jpg"];
    await expect(servicePackage.validate()).rejects.toMatchObject({ name: "ValidationError" });

    servicePackage.imageUrls = ["http://cdn.example.com/insecure.jpg"];
    await expect(servicePackage.validate()).rejects.toMatchObject({ name: "ValidationError" });
  });
});
