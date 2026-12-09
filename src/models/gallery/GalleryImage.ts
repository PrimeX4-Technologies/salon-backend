import { Schema, type Types } from "mongoose";

import { getOrCreateModel, isSafeExternalHttpsUrl } from "../core/shared.js";

export interface IGalleryImage {
  imageUrl: string;
  title?: string;
  altText?: string;
  description?: string;
  tags: string[];
  sortOrder: number;
  isPublished: boolean;
  createdByUserId: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const GalleryImageSchema = new Schema<IGalleryImage>(
  {
    imageUrl: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2048,
      validate: {
        validator: isSafeExternalHttpsUrl,
        message: "Image URL must be a public HTTPS URL",
      },
    },
    title: { type: String, trim: true, maxlength: 160 },
    altText: { type: String, trim: true, maxlength: 300 },
    description: { type: String, trim: true, maxlength: 2000 },
    tags: { type: [{ type: String, trim: true, lowercase: true, maxlength: 40 }], default: [] },
    sortOrder: { type: Number, default: 0, min: 0 },
    isPublished: { type: Boolean, default: true },
    createdByUserId: { type: Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
  },
  { timestamps: true, optimisticConcurrency: true, toJSON: { versionKey: false } },
);

GalleryImageSchema.index({ imageUrl: 1 }, { unique: true });
GalleryImageSchema.index({ isPublished: 1, sortOrder: 1, createdAt: -1 });
GalleryImageSchema.index({ tags: 1, isPublished: 1, sortOrder: 1 });

GalleryImageSchema.pre("validate", function () {
  this.tags = [...new Set((this.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
  if (this.tags.length > 20) this.invalidate("tags", "Use at most 20 tags");
});

export { GalleryImageSchema };
export default getOrCreateModel<IGalleryImage>("GalleryImage", GalleryImageSchema);
